/*
 * photo-store.js - 写真情報、画像Blob、送信状態のIndexedDB正本。
 * 新規写真は画像本体をphotoBlobsへ、写真情報をphotosへ、
 * OneDrive状態をphotoSyncへ同一transactionで確定する。
 * 未移行の旧Base64行は識別して保護する（自動削除・書換えはしない）。
 */
(function () {
  "use strict";
  const DB_NAME = "electronic-board-camera-prototype";
  const DB_VERSION = 4;
  const PHOTO_STORE_NAME = "photos";
  const BLOB_STORE_NAME = "photoBlobs";
  const PHOTO_SYNC_STORE_NAME = "photoSync";
  const IMPORT_SESSION_STORE_NAME = "importSessions";
  const ACTIVE_IMPORT_SESSION_ID = "active";
  const SYNC_FIELDS = Object.freeze([
    "oneDriveDriveId", "originalRequired", "originalFileName", "originalUploadStatus",
    "originalUploadedAt", "originalItemId", "originalPath", "originalPendingFileName",
    "originalPendingItemId", "completedFileName", "completedUploadStatus",
    "completedUploadedAt", "completedItemId", "completedPath", "completedPendingFileName",
    "completedPendingItemId", "originalUploadError", "completedUploadError",
    "originalRevision", "completedRevision", "originalVerifiedRevision", "completedVerifiedRevision"
  ]);
  let dbInstance = null;
  function openDB() {
    return new Promise((resolve, reject) => {
      if (!("indexedDB" in window)) return reject(new Error("IndexedDBを利用できません"));
      if (dbInstance) return resolve(dbInstance);
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = (event) => {
        const db = event.target.result;
        const store = db.objectStoreNames.contains(PHOTO_STORE_NAME)
          ? event.target.transaction.objectStore(PHOTO_STORE_NAME)
          : db.createObjectStore(PHOTO_STORE_NAME, { keyPath: "id" });
        if (!store.indexNames.contains("caseId")) store.createIndex("caseId", "caseId", { unique: false });
        if (!db.objectStoreNames.contains(PHOTO_SYNC_STORE_NAME)) db.createObjectStore(PHOTO_SYNC_STORE_NAME, { keyPath: "id" });
        if (!db.objectStoreNames.contains(BLOB_STORE_NAME)) db.createObjectStore(BLOB_STORE_NAME, { keyPath: "key" });
        if (!db.objectStoreNames.contains(IMPORT_SESSION_STORE_NAME)) db.createObjectStore(IMPORT_SESSION_STORE_NAME, { keyPath: "id" });
        // 既存レコードとBlobはスキーマ更新時に変更しない。
      };
      request.onsuccess = () => {
        dbInstance = request.result;
        dbInstance.onversionchange = () => { dbInstance.close(); dbInstance = null; };
        resolve(dbInstance);
      };
      request.onerror = () => reject(request.error || new Error("IndexedDBを開けませんでした"));
    });
  }
  function blobKey(id, variant) { return String(id) + ":" + variant; }
  function dataUrlToBlob(value) {
    if (typeof value !== "string" || !value.startsWith("data:")) return null;
    const comma = value.indexOf(",");
    if (comma < 0) throw new Error("画像DataURLが不正です");
    const head = value.slice(0, comma);
    if (!head.includes(";base64")) throw new Error("Base64画像形式を判定できません");
    const binary = atob(value.slice(comma + 1));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    const mime = head.match(/^data:([^;,]+)/)?.[1] || "image/jpeg";
    return new Blob([bytes], { type: mime });
  }
  function defaultSyncState(photo = {}) {
    const originalRequired = photo.originalRequired !== undefined
      ? Boolean(photo.originalRequired) : Boolean(photo.originalItemId || photo.baseDataUrl);
    return {
      id: String(photo.id || ""), oneDriveDriveId: String(photo.oneDriveDriveId || ""),
      originalRequired, originalFileName: String(photo.originalFileName || photo.fileName || ""),
      originalUploadStatus: String(photo.originalUploadStatus || (originalRequired ? "pending" : "not-applicable")),
      originalUploadedAt: String(photo.originalUploadedAt || ""), originalItemId: String(photo.originalItemId || ""),
      originalPath: String(photo.originalPath || ""), originalPendingFileName: String(photo.originalPendingFileName || ""),
      originalPendingItemId: String(photo.originalPendingItemId || ""),
      completedFileName: String(photo.completedFileName || photo.fileName || ""),
      completedUploadStatus: String(photo.completedUploadStatus || "pending"),
      completedUploadedAt: String(photo.completedUploadedAt || ""), completedItemId: String(photo.completedItemId || ""),
      completedPath: String(photo.completedPath || ""),
      completedPendingFileName: String(photo.completedPendingFileName || ""),
      completedPendingItemId: String(photo.completedPendingItemId || ""),
      originalUploadError: String(photo.originalUploadError || ""),
      completedUploadError: String(photo.completedUploadError || ""),
      originalRevision: Number(photo.originalRevision || 0),
      completedRevision: Number(photo.completedRevision || 0),
      originalVerifiedRevision: Number(photo.originalVerifiedRevision || 0),
      completedVerifiedRevision: Number(photo.completedVerifiedRevision || 0)
    };
  }
  function extractSyncState(photo = {}) {
    const state = defaultSyncState(photo);
    for (const field of SYNC_FIELDS) if (Object.prototype.hasOwnProperty.call(photo, field)) state[field] = photo[field];
    state.id = String(photo.id || state.id);
    return state;
  }
  function metadataOnly(photo = {}) {
    const record = { ...photo, imageFormat: "blob-v1" };
    delete record.dataUrl; delete record.baseDataUrl;
    delete record.completedBlob; delete record.originalBlob;
    delete record.selected;
    // Old aggregate OneDrive fields may still exist in a previously saved row.
    // Drop them from new writes; only original/completed sync fields are authoritative.
    delete record.uploadStatus; delete record.uploadedAt; delete record.oneDriveItemId;
    for (const field of SYNC_FIELDS) delete record[field];
    return record;
  }
  function merge(photo, sync) {
    if (!photo) return null;
    const result = { ...photo, ...(sync || extractSyncState(photo)), selected: false };
    delete result.dataUrl; delete result.baseDataUrl; // Image bodies stay in photoBlobs, not the in-memory list.
    return result;
  }
  async function getAllFromStore(name) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(name, "readonly");
      const request = tx.objectStore(name).getAll();
      request.onsuccess = () => resolve(request.result || []);
      request.onerror = () => reject(request.error);
      tx.onabort = () => reject(tx.error || new Error("読込中断"));
    });
  }
  async function getRawFromStore(name, key) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(name, "readonly");
      const request = tx.objectStore(name).get(key);
      request.onsuccess = () => resolve(request.result || null);
      request.onerror = () => reject(request.error);
      tx.onabort = () => reject(tx.error || new Error("読込中断"));
    });
  }
  async function getAllPhotos() {
    const [photos, sync] = await Promise.all([
      getAllFromStore(PHOTO_STORE_NAME), getAllFromStore(PHOTO_SYNC_STORE_NAME)
    ]);
    const map = new Map(sync.map(row => [String(row.id), row]));
    return photos.map(row => merge(row, map.get(String(row.id))));
  }
  async function getPhotosByCaseId(caseId) {
    const id = String(caseId || "");
    if (!id) return [];
    const db = await openDB();
    const photos = await new Promise((resolve, reject) => {
      const tx = db.transaction(PHOTO_STORE_NAME, "readonly");
      const request = tx.objectStore(PHOTO_STORE_NAME).index("caseId").getAll(IDBKeyRange.only(id));
      request.onsuccess = () => resolve(request.result || []);
      request.onerror = () => reject(request.error);
      tx.onabort = () => reject(tx.error || new Error("案件写真読込中断"));
    });
    const states = await getAllFromStore(PHOTO_SYNC_STORE_NAME);
    const map = new Map(states.map(row => [String(row.id), row]));
    return photos.map(row => merge(row, map.get(String(row.id))));
  }
  async function getPhoto(id) {
    const [photo, sync] = await Promise.all([
      getRawFromStore(PHOTO_STORE_NAME, String(id)),
      getRawFromStore(PHOTO_SYNC_STORE_NAME, String(id))
    ]);
    return merge(photo, sync);
  }
  async function getPhotoBlobEntry(id, variant = "completed") {
    if (!["original", "completed"].includes(variant)) throw new Error("画像の種別が不正です");
    return getRawFromStore(BLOB_STORE_NAME, blobKey(id, variant));
  }
  async function getPhotoBlob(id, variant = "completed") {
    return (await getPhotoBlobEntry(id, variant))?.blob || null;
  }
  // 保存領域の実体を読み取り専用で検査する。画像のBlob自体は呼出元へ保持しない。
  async function inspectBlobInventory() {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const rows = [];
      const tx = db.transaction(BLOB_STORE_NAME, "readonly");
      const cursor = tx.objectStore(BLOB_STORE_NAME).openCursor();
      cursor.onsuccess = () => {
        const item = cursor.result;
        if (!item) return;
        const row = item.value || {};
        const key = String(row.key || "");
        const cut = key.lastIndexOf(":");
        const variant = cut >= 0 ? key.slice(cut + 1) : "";
        rows.push({
          key, id: cut >= 0 ? key.slice(0, cut) : "",
          caseId: String(row.caseId || ""), variant,
          bytes: row.blob instanceof Blob ? row.blob.size : null,
          revision: Number(row.revision || 0),
          validBlob: row.blob instanceof Blob
        });
        item.continue();
      };
      cursor.onerror = () => reject(cursor.error || new Error("画像データ検査に失敗しました"));
      tx.oncomplete = () => resolve(rows);
      tx.onabort = tx.onerror = () => reject(tx.error || new Error("画像データ検査が中断されました"));
    });
  }
  function estimatePhotoBytes(photo) {
    return Number(photo?.completedBytes || 0) + Number(photo?.originalBytes || 0)
      + (photo?.completedBlob instanceof Blob ? photo.completedBlob.size : 0);
  }
  function storageError(error) {
    return { name: String(error?.name || "Error"), message: String(error?.message || error || "不明なエラー") };
  }
  async function savePhoto(photo) {
    let estimatedBytes = 0;
    try {
      if (!photo?.id) throw new Error("写真IDがありません");
      const completedBlob = photo.completedBlob instanceof Blob ? photo.completedBlob : dataUrlToBlob(photo.dataUrl);
      const originalBlob = photo.originalBlob instanceof Blob ? photo.originalBlob : dataUrlToBlob(photo.baseDataUrl);
      estimatedBytes = (completedBlob?.size || 0) + (originalBlob?.size || 0);
      const db = await openDB();
      await new Promise((resolve, reject) => {
        const tx = db.transaction([PHOTO_STORE_NAME, BLOB_STORE_NAME, PHOTO_SYNC_STORE_NAME], "readwrite");
        const pStore = tx.objectStore(PHOTO_STORE_NAME);
        const bStore = tx.objectStore(BLOB_STORE_NAME);
        const sStore = tx.objectStore(PHOTO_SYNC_STORE_NAME);
        const request = pStore.get(photo.id);
        request.onsuccess = () => {
          const previous = request.result;
          if (!previous && !(completedBlob instanceof Blob)) {
            tx.abort(); reject(new Error("完成画像がありません")); return;
          }
          const writePhoto = () => {
          const currentReq = sStore.get(photo.id);
          currentReq.onsuccess = () => {
            const prior = currentReq.result || {};
            const state = extractSyncState({ ...prior, ...photo });
            if (completedBlob) {
              state.completedRevision = Number(prior.completedRevision || 0) + 1;
              state.completedVerifiedRevision = 0;
              bStore.put({ key: blobKey(photo.id, "completed"), blob: completedBlob, revision: state.completedRevision,
                caseId: String(photo.caseId || ""), size: completedBlob.size });
            }
            if (originalBlob) {
              state.originalRevision = Number(prior.originalRevision || 0) + 1;
              state.originalVerifiedRevision = 0;
              bStore.put({ key: blobKey(photo.id, "original"), blob: originalBlob, revision: state.originalRevision,
                caseId: String(photo.caseId || ""), size: originalBlob.size });
            }
            const metadata = metadataOnly({ ...(previous || {}), ...photo });
            if (completedBlob) metadata.completedBytes = completedBlob.size;
            if (originalBlob) metadata.originalBytes = originalBlob.size;
            pStore.put(metadata);
            sStore.put(state);
          };
          currentReq.onerror = () => reject(currentReq.error);
          };
          if (!previous) { writePhoto(); return; }
          // Validate existing Blob before any rewrite; an incomplete record must not be silently replaced.
          const blobRequest = bStore.get(blobKey(photo.id, "completed"));
          blobRequest.onsuccess = () => {
            if (!(blobRequest.result?.blob instanceof Blob)) {
              tx.abort(); reject(new Error("保存済みの完成画像がありません。上書きを中止しました。")); return;
            }
            writePhoto();
          };
          blobRequest.onerror = () => reject(blobRequest.error);
        };
        request.onerror = () => reject(request.error);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error("写真保存に失敗しました"));
        tx.onabort = () => reject(tx.error || new Error("写真保存を中断しました"));
      });
      const saved = await getPhoto(photo.id);
      const completed = await getPhotoBlobEntry(photo.id, "completed");
      if (!saved || !(completed?.blob instanceof Blob))
        throw new Error("保存直後の読み返しで完成画像がありません");
      if (originalBlob && !(await getPhotoBlob(photo.id, "original")))
        throw new Error("保存直後の読み返しで元画像がありません");
      return { ok: true, estimatedBytes, errorName: "", errorMessage: "" };
    } catch (error) {
      const detail = storageError(error);
      console.error("写真の端末内保存に失敗しました", { photoId: photo?.id, ...detail, estimatedBytes });
      return { ok: false, errorName: detail.name, errorMessage: detail.message, estimatedBytes };
    }
  }
  async function patchSyncState(photoId, patch, expected = null) {
    const id = String(photoId || "");
    if (!id || !patch || typeof patch !== "object") return { ok: false, errorName:"InvalidPatch", errorMessage:"送信情報が不正です" };
    try {
      const db = await openDB();
      let committedState = null;
      await new Promise((resolve, reject) => {
        const tx = db.transaction([PHOTO_STORE_NAME, PHOTO_SYNC_STORE_NAME], "readwrite");
        const pReq = tx.objectStore(PHOTO_STORE_NAME).get(id);
        pReq.onsuccess = () => {
          if (!pReq.result) { tx.abort(); reject(new Error("写真がありません")); return; }
          const req = tx.objectStore(PHOTO_SYNC_STORE_NAME).get(id);
          req.onsuccess = () => {
            const before = req.result || extractSyncState(pReq.result);
            if (expected && (Number(before[expected.variant + "Revision"] || 0) !== Number(expected.revision))) {
              tx.abort(); reject(new Error("送信中に画像が更新されました")); return;
            }
            committedState = extractSyncState({ ...before, ...patch, id });
            tx.objectStore(PHOTO_SYNC_STORE_NAME).put(committedState);
          };
          req.onerror = () => reject(req.error);
        };
        pReq.onerror = () => reject(pReq.error);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error("送信情報保存中断"));
      });
      return { ok: true, syncState: committedState };
    } catch (error) {
      const detail = storageError(error);
      return { ok: false, errorName: detail.name, errorMessage: detail.message };
    }
  }
  async function releaseOriginalIfUploaded(photoId) {
    const id = String(photoId || "");
    const state = await getRawFromStore(PHOTO_SYNC_STORE_NAME, id);
    if (!state || state.originalUploadStatus !== "uploaded" || state.completedUploadStatus !== "uploaded"
      || !state.originalItemId || !state.completedItemId
      || Number(state.originalVerifiedRevision || 0) !== Number(state.originalRevision || 0)
      || Number(state.completedVerifiedRevision || 0) !== Number(state.completedRevision || 0)) return false;
    const db = await openDB();
    await new Promise((resolve, reject) => {
      const tx = db.transaction([BLOB_STORE_NAME, PHOTO_STORE_NAME, PHOTO_SYNC_STORE_NAME], "readwrite");
      const request = tx.objectStore(PHOTO_SYNC_STORE_NAME).get(id);
      request.onsuccess = () => {
        const live = request.result || {};
        if (live.originalUploadStatus !== "uploaded" || live.completedUploadStatus !== "uploaded"
          || !live.originalItemId || !live.completedItemId
          || Number(live.originalVerifiedRevision || 0) !== Number(live.originalRevision || 0)
          || Number(live.completedVerifiedRevision || 0) !== Number(live.completedRevision || 0)) {
          tx.abort(); reject(new Error("元画像の解放条件が変わりました")); return;
        }
        tx.objectStore(BLOB_STORE_NAME).delete(blobKey(id, "original"));
        const pReq = tx.objectStore(PHOTO_STORE_NAME).get(id);
        pReq.onsuccess = () => {
          if (pReq.result) tx.objectStore(PHOTO_STORE_NAME).put({ ...pReq.result, originalBytes: 0 });
        };
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error("元画像解放を中断しました"));
    });
    return true;
  }
  async function deletePhoto(photoId) {
    const id = String(photoId || "");
    const db = await openDB();
    await new Promise((resolve, reject) => {
      const tx = db.transaction([PHOTO_STORE_NAME, BLOB_STORE_NAME, PHOTO_SYNC_STORE_NAME], "readwrite");
      tx.objectStore(PHOTO_STORE_NAME).delete(id);
      tx.objectStore(PHOTO_SYNC_STORE_NAME).delete(id);
      tx.objectStore(BLOB_STORE_NAME).delete(blobKey(id, "original"));
      tx.objectStore(BLOB_STORE_NAME).delete(blobKey(id, "completed"));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error("写真削除を中断しました"));
    });
  }
  async function saveImportSession(session) {
    const db = await openDB();
    const storedSession = { ...(session || {}), id: ACTIVE_IMPORT_SESSION_ID };
    await new Promise((resolve, reject) => {
      const tx = db.transaction(IMPORT_SESSION_STORE_NAME, "readwrite");
      tx.objectStore(IMPORT_SESSION_STORE_NAME).put(storedSession);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error("一時保存を中断しました"));
    });
  }

  async function loadImportSession() {
    try {
      const db = await openDB();
      if (!db.objectStoreNames.contains(IMPORT_SESSION_STORE_NAME)) return null;
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(IMPORT_SESSION_STORE_NAME, "readonly");
        const req = tx.objectStore(IMPORT_SESSION_STORE_NAME).get(ACTIVE_IMPORT_SESSION_ID);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => reject(req.error);
        tx.onabort = () => reject(tx.error || new Error("一時データ読込を中断しました"));
      });
    } catch (error) {
      console.error("編集中写真の読込に失敗しました", error);
      return null;
    }
  }

  async function deleteImportSession() {
    try {
      const db = await openDB();
      if (!db.objectStoreNames.contains(IMPORT_SESSION_STORE_NAME)) return;
      await new Promise((resolve, reject) => {
        const tx = db.transaction(IMPORT_SESSION_STORE_NAME, "readwrite");
        const req = tx.objectStore(IMPORT_SESSION_STORE_NAME).delete(ACTIVE_IMPORT_SESSION_ID);
        tx.oncomplete = () => resolve();
        req.onerror = () => reject(req.error);
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error || new Error("一時データ削除を中断しました"));
      });
    } catch (error) {
      console.error("編集中写真の削除に失敗しました", error);
    }
  }


  window.PhotoStore = Object.freeze({
    getAllPhotos, getPhotosByCaseId, getPhoto, getPhotoBlob, getPhotoBlobEntry, inspectBlobInventory,
    savePhoto, patchSyncState, releaseOriginalIfUploaded, deletePhoto,
    saveImportSession, loadImportSession, deleteImportSession, estimatePhotoBytes
  });
})();
