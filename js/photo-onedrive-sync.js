/*
 * ============================================================
 * photo-onedrive-sync.js - 写真本体のOneDrive送信
 * ============================================================
 * - 現在案件のpendingだけを1件ずつ直列送信する
 * - 仮案件は案件フォルダ直下、正式案件は「採取写真」へcompletedを保存し、originalは各保存先配下の「元画像」へ保存する
 * - yellow(uploading/verifying)はメモリ上だけ。DBはpending/uploadedを保持する
 * - upload後にitemIdで実在確認してからuploadedへ進める
 * - original/completed両方の版一致を確認後、端末内の元画像Blobだけ解放する
 * - 完成画像の新しい版はOneDrive上の既存名を見て枝番を決定し、上書きしない
 * - 案件切替 / 写真保存 / 接続復帰 / online復帰で現在案件を再判定する
 * ============================================================
 */
(function () {
  "use strict";

  let initialized = false;
  let running = false;
  let cleanupLocked = false;
  let scheduleTimer = null;
  const liveStates = new Map();

  function liveKey(photoId, variant) {
    return `${String(photoId || "")}:${variant}`;
  }

  function getLiveState(photoId, variant = "") {
    if (variant) return liveStates.get(liveKey(photoId, variant)) || "";
    const original = liveStates.get(liveKey(photoId, "original")) || "";
    const completed = liveStates.get(liveKey(photoId, "completed")) || "";
    return original || completed;
  }

  function setLiveState(photoId, variant, state = "") {
    const key = liveKey(photoId, variant);
    if (state) liveStates.set(key, state);
    else liveStates.delete(key);
    window.dispatchEvent(new CustomEvent("photo-upload-state-changed", {
      detail: { photoId: String(photoId || "") }
    }));
  }

  function persistedStatus(photo, variant) {
    const raw = variant === "original"
      ? String(photo.originalUploadStatus || (photo.originalRequired ? "pending" : "not-applicable"))
      : String(photo.completedUploadStatus || "pending");
    return raw === "uploaded" || raw === "not-applicable" ? raw : "pending";
  }

  async function saveUploadPatch(photo, patch, plan = null) {
    const expected = plan ? { variant: plan.variant, revision: plan.revision } : null;
    const result = await PhotoState.patchSyncById(photo.id, patch, { notify: false, expected });
    if (!result?.ok) {
      const error = new Error(result?.errorMessage || "OneDrive送信結果を端末へ保存できませんでした。");
      error.code = "UPLOAD_METADATA_SAVE_FAILED";
      throw error;
    }
    Object.assign(photo, patch);
    window.dispatchEvent(new CustomEvent("photo-upload-state-changed", {
      detail: { photoId: photo.id }
    }));
  }

  function baseFileParts(fileName) {
    const value = String(fileName || "").trim() || "photo.jpg";
    const dot = value.lastIndexOf(".");
    const ext = dot >= 0 ? value.slice(dot) : ".jpg";
    const stem = dot >= 0 ? value.slice(0, dot) : value;
    return { stem: stem.replace(/_\d{2,}$/, ""), ext };
  }

  async function nextRemoteFileName(folder, desiredFileName) {
    const desired = String(desiredFileName || "").trim() || "photo.jpg";
    const children = await OneDriveClient.listDriveChildren(folder);
    const names = new Set(
      children.filter((item) => item?.file).map((item) => String(item.name || "").trim())
    );
    if (!names.has(desired)) return desired;

    const parts = baseFileParts(desired);
    let index = 2;
    let candidate = "";
    do {
      candidate = `${parts.stem}_${String(index).padStart(2, "0")}${parts.ext}`;
      index += 1;
    } while (names.has(candidate));
    return candidate;
  }

  function variantFields(variant) {
    const prefix = variant === "original" ? "original" : "completed";
    return {
      statusField: `${prefix}UploadStatus`,
      uploadedAtField: `${prefix}UploadedAt`,
      itemIdField: `${prefix}ItemId`,
      pathField: `${prefix}Path`,
      errorField: `${prefix}UploadError`,
      pendingFileNameField: `${prefix}PendingFileName`,
      pendingItemIdField: `${prefix}PendingItemId`,
      fileNameField: `${prefix}FileName`
    };
  }

  async function buildVariantPlan(photo, folders) {
    const plans = [];
    for (const variant of ["original", "completed"]) {
      if (variant === "original" && photo.originalRequired === false) continue;
      const revision = Number(photo[variant + "Revision"] || 0);
      const verified = Number(photo[variant + "VerifiedRevision"] || 0);
      if (persistedStatus(photo, variant) === "uploaded" && revision === verified) continue;
      const entry = await PhotoStore.getPhotoBlobEntry(photo.id, variant);
      if (!(entry?.blob instanceof Blob) || Number(entry.revision) !== revision) {
        throw new Error(`${photo.id} の${variant}画像と保存版が一致しません。安全のため送信を停止しました。`);
      }
      plans.push({
        variant, blob: entry.blob, revision,
        folder: folders[variant],
        desiredFileName: variant === "original" ? photo.originalFileName || photo.fileName : photo.fileName,
        ...variantFields(variant)
      });
    }
    return plans;
  }

  async function finalizeVerifiedVariant(photo, plan, verified) {
    const now = new Date().toISOString();
    const patch = {
      oneDriveDriveId: verified.driveId || photo.oneDriveDriveId || "",
      [plan.statusField]: "uploaded",
      [plan.variant + "VerifiedRevision"]: plan.revision,
      [plan.uploadedAtField]: now,
      [plan.itemIdField]: verified.itemId,
      [plan.pathField]: verified.webUrl || "",
      [plan.errorField]: "",
      [plan.pendingFileNameField]: "",
      [plan.pendingItemIdField]: "",
      [plan.fileNameField]: verified.name || photo[plan.fileNameField] || plan.desiredFileName
    };
    await saveUploadPatch(photo, patch, plan);
    if (plan.variant === "completed" && verified.name && verified.name !== photo.fileName) {
      const renamed = await PhotoState.patchById(photo.id, { fileName: verified.name }, { notify: false });
      if (!renamed?.ok) console.warn("送信済みだが写真表示名の更新に失敗しました", renamed);
      else photo.fileName = verified.name;
    }
  }

  async function recoverPendingUploadedItem(photo, plan) {
    const itemId = String(photo[plan.pendingItemIdField] || "");
    if (!itemId) return false;
    try {
      setLiveState(photo.id, plan.variant, "verifying");
      const verified = await OneDriveClient.getDriveItem({
        driveId: photo.oneDriveDriveId || plan.folder?.driveId || "",
        itemId
      });
      if (verified?.file && verified?.itemId) {
        await finalizeVerifiedVariant(photo, plan, verified);
        return true;
      }
    } catch (error) {
      if (error?.status !== 404 && error?.code !== "GRAPH_NOT_FOUND") throw error;
    }
    await saveUploadPatch(photo, {
      [plan.pendingItemIdField]: "",
      [plan.pendingFileNameField]: ""
    }, plan);
    return false;
  }

  // Compare actual bytes, not only file name or size: a name collision must never
  // turn a different remote photo into a verified upload. Read in bounded chunks.
  async function sameBlobContents(local, remote) {
    if (!(local instanceof Blob) || !(remote instanceof Blob) || local.size !== remote.size) return false;
    const chunkSize = 256 * 1024;
    for (let offset = 0; offset < local.size; offset += chunkSize) {
      const [a, b] = await Promise.all([
        local.slice(offset, offset + chunkSize).arrayBuffer(),
        remote.slice(offset, offset + chunkSize).arrayBuffer()
      ]);
      const left = new Uint8Array(a), right = new Uint8Array(b);
      if (left.length !== right.length) return false;
      for (let i = 0; i < left.length; i++) if (left[i] !== right[i]) return false;
    }
    return true;
  }

  async function reconcilePendingFileName(photo, plan) {
    const name = String(photo[plan.pendingFileNameField] || "").trim();
    if (!name) return false;
    setLiveState(photo.id, plan.variant, "verifying");
    // A successful directory listing is required before treating a missing name as
    // safe to retry. Network failures leave the pending receipt untouched.
    const existing = await OneDriveClient.findChildFile(plan.folder, name);
    if (!existing) {
      await saveUploadPatch(photo, {
        [plan.pendingFileNameField]: "",
        [plan.pendingItemIdField]: ""
      }, plan);
      return false;
    }
    if (!existing.file || !existing.itemId) {
      throw new Error("OneDrive上の写真を照合できません。端末の写真を保持しました。");
    }
    const remoteBlob = await OneDriveClient.downloadDriveFile(existing);
    if (!(await sameBlobContents(plan.blob, remoteBlob))) {
      throw new Error("OneDriveに同名の別画像があります。上書き・重複送信を防ぐため停止しました。");
    }
    await finalizeVerifiedVariant(photo, plan, existing);
    return true;
  }

  async function uploadVariant(photo, plan) {
    try {
      if (await recoverPendingUploadedItem(photo, plan)) {
        setLiveState(photo.id, plan.variant, "");
        return { ok:true, uploaded:true };
      }

      const blob = plan.blob;
      if (await reconcilePendingFileName(photo, plan)) {
        setLiveState(photo.id, plan.variant, "");
        return { ok:true, uploaded:true };
      }
      let candidate = "";
      let attempt = 0;

      while (attempt < 8) {
        attempt += 1;
        if (!candidate) candidate = await nextRemoteFileName(plan.folder, plan.desiredFileName);

        await saveUploadPatch(photo, {
          [plan.pendingFileNameField]: candidate,
          [plan.errorField]: ""
        }, plan);

        setLiveState(photo.id, plan.variant, "uploading");

        let uploaded;
        try {
          uploaded = await OneDriveClient.uploadDriveFile(
            plan.folder,
            candidate,
            blob,
            blob.type || "image/jpeg",
            { conflictBehavior: "fail" }
          );
        } catch (error) {
          if (error?.status === 409 || error?.code === "GRAPH_CONFLICT") {
            // The previous request may have succeeded despite a lost response.
            // Reconcile the exact candidate before considering another name.
            if (await reconcilePendingFileName(photo, plan)) {
              setLiveState(photo.id, plan.variant, "");
              return { ok:true, uploaded:true };
            }
            candidate = "";
            continue;
          }
          throw error;
        }

        const uploadedRef = {
          driveId: String(uploaded?.driveId || plan.folder?.driveId || ""),
          itemId: String(uploaded?.itemId || uploaded?.id || "")
        };
        if (!uploadedRef.driveId || !uploadedRef.itemId) {
          throw new Error("OneDrive保存後のitemIdを確認できませんでした。");
        }

        await saveUploadPatch(photo, {
          oneDriveDriveId: uploadedRef.driveId,
          [plan.pendingItemIdField]: uploadedRef.itemId
        }, plan);

        setLiveState(photo.id, plan.variant, "verifying");
        const verified = await OneDriveClient.getDriveItem(uploadedRef);
        if (!verified?.file || !verified?.itemId) {
          throw new Error("OneDrive保存後のファイル実在確認に失敗しました。");
        }

        await finalizeVerifiedVariant(photo, plan, verified);
        setLiveState(photo.id, plan.variant, "");
        return { ok:true, uploaded:true };
      }

      throw new Error("OneDrive上の空きファイル名を確保できませんでした。");
    } catch (error) {
      setLiveState(photo.id, plan.variant, "");
      try {
        await saveUploadPatch(photo, {
          [plan.statusField]: "pending",
          [plan.errorField]: error?.message || String(error)
        }, plan);
      } catch (metadataError) {
        console.warn("写真送信エラー情報の保存にも失敗しました", metadataError);
      }
      console.warn(`OneDrive ${plan.variant} 送信失敗`, {
        photoId: photo.id,
        fileName: plan.desiredFileName,
        error
      });
      return { ok:false, error };
    }
  }

  async function releaseLocalOriginalIfSafe(photo) {
    const originalDone = photo.originalRequired === false || persistedStatus(photo, "original") === "uploaded";
    const completedDone = persistedStatus(photo, "completed") === "uploaded";
    if (!originalDone || !completedDone || photo.originalRequired === false) return;
    try {
      await PhotoStore.releaseOriginalIfUploaded(photo.id);
    } catch (error) {
      console.warn("OneDrive確認済み元画像の端末解放に失敗しました", error);
    }
  }

  async function runCaseSync(caseId = "", photoIds = null) {
    if (navigator.onLine === false) return { ok:false, reason:"offline", uploaded:0 };
    const connection = OneDriveConnection.getState();
    if (!connection?.connected) return { ok:false, reason:"onedrive-unavailable", uploaded:0 };

    const session = caseId
      ? CaseSession.getSessionById?.(caseId)
      : CaseSession.getCurrentSession();
    if (!session?.id) return { ok:false, reason:"no-case", uploaded:0 };

    const sessionFolder = session.kind === "formal"
      ? await CaseSession.ensureFormalSessionFolder(session)
      : await CaseSession.ensureTemporarySessionFolder(session);
    if (!sessionFolder?.driveId || !sessionFolder?.itemId || !sessionFolder?.originalFolder?.itemId) {
      return { ok:false, reason:"case-folder-unavailable", uploaded:0 };
    }

    const selection = Array.isArray(photoIds) ? new Set(photoIds.map(String)) : null;
    const photos = (await PhotoStore.getPhotosByCaseId(session.id))
      .filter(photo => !selection || selection.has(String(photo.id)))
      .sort((a,b) => new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime());

    const folders = {
      completed: { driveId: sessionFolder.driveId, itemId: sessionFolder.itemId },
      original: {
        driveId: sessionFolder.originalFolder.driveId || sessionFolder.driveId,
        itemId: sessionFolder.originalFolder.itemId
      }
    };

    let uploaded = 0;
    let failed = 0;
    let succeededPhotos = 0;
    let failedPhotos = 0;
    const details = [];
    for (const photo of photos) {
      let photoError = "";
      let variantUploads = 0;
      try {
        const plans = await buildVariantPlan(photo, folders);
        for (const plan of plans) {
          const result = await uploadVariant(photo, plan);
          if (result?.ok) {
            variantUploads += 1;
            uploaded += 1;
          } else {
            failed += 1;
            photoError ||= String(result?.error?.message || "OneDrive送信に失敗しました。");
          }
        }
        if (!photoError) await releaseLocalOriginalIfSafe(photo);
      } catch (error) {
        failed += 1;
        photoError = String(error?.message || error);
      }
      if (photoError) failedPhotos += 1;
      else succeededPhotos += 1;
      details.push({
        photoId: String(photo.id),
        fileName: String(photo.fileName || ""),
        ok: !photoError,
        error: photoError,
        uploaded: variantUploads
      });
    }
    return { ok: failedPhotos === 0, uploaded, failed, succeededPhotos, failedPhotos, details, caseId: session.id };
  }

  // Auto and manual sync share one serial queue. A manual request resolves only
  // after its selected photos have actually been processed.
  let operationTail = Promise.resolve();
  let queuedOperations = 0;
  function drain(caseId = "", photoIds = null) {
    if (cleanupLocked) return Promise.resolve({ ok:false, reason:"local-cleanup", uploaded:0 });
    queuedOperations += 1;
    const run = operationTail.catch(() => {}).then(async () => {
      if (cleanupLocked) return { ok:false, reason:"local-cleanup", uploaded:0 };
      running = true;
      try {
        return await runCaseSync(caseId, photoIds);
      } catch (error) {
        console.warn("写真同期を安全に中断しました", error);
        return { ok:false, reason:"sync-error", error:String(error?.message || error), uploaded:0 };
      } finally {
        running = false;
      }
    }).finally(() => { queuedOperations -= 1; });
    operationTail = run;
    return run;
  }

  function requestSync() {
    if (cleanupLocked || scheduleTimer) return;
    scheduleTimer = window.setTimeout(() => {
      scheduleTimer = null;
      void drain();
    }, 0);
  }

  async function initialize() {
    if (initialized) return;
    initialized = true;
    PhotoState.subscribe((change) => {
      if (change?.persisted === false) return;
      requestSync();
    });
    CaseSession.subscribe(requestSync);
    OneDriveConnection.subscribe((state) => {
      if (state?.connected) requestSync();
    });
    window.addEventListener("online", requestSync);
    requestSync();
  }

  document.addEventListener("DOMContentLoaded", () => void initialize());

  window.PhotoOneDriveSync = Object.freeze({
    initialize,
    getLiveState,
    beginLocalCleanup: () => {
      if (running || queuedOperations || cleanupLocked) return null;
      cleanupLocked = true;
      if (scheduleTimer) { clearTimeout(scheduleTimer); scheduleTimer = null; }
      return () => { cleanupLocked = false; requestSync(); };
    },
    requestSync,
    syncCurrentCaseNow: () => drain(""),
    syncCaseNow: (caseId) => drain(caseId),
    syncSelectedPhotos: (caseId, photoIds) => drain(String(caseId || ""), Array.isArray(photoIds) ? photoIds.slice() : []),
    getLiveState
  });
})();
