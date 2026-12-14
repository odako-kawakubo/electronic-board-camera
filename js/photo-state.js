/*
 * photo-state.js - 画面用メタ情報と現在案件の完成画像URLだけ保持する。
 * 全案件の画像Blobは常駐させない。URL解放は端末の保存データを削除しない。
 */
const capturedPhotos = [];
(function () {
  "use strict";
  const listeners = [];
  const localUrls = new Map();
  let loadedCaseId = null;
  let loading = null;
  let imageSession = 0;

  function publish(change) {
    listeners.slice().forEach(fn => {
      try { fn(change || {}); } catch (e) { console.warn("写真状態購読処理に失敗しました", e); }
    });
  }
  function subscribe(fn) {
    if (typeof fn !== "function") return () => {};
    listeners.push(fn);
    return () => { const index = listeners.indexOf(fn); if (index >= 0) listeners.splice(index, 1); };
  }
  function revoke(id) {
    const url = localUrls.get(id);
    if (url) URL.revokeObjectURL(url);
    localUrls.delete(id);
  }
  function clearImages() {
    for (const id of [...localUrls.keys()]) revoke(id);
    capturedPhotos.forEach(p => { delete p.dataUrl; delete p.baseDataUrl; });
  }
  function forCase(photo, caseId) { return String(photo.caseId || "") === String(caseId || ""); }
  function isCaseLoaded(caseId) { return loadedCaseId === String(caseId || "") && !loading; }
  async function loadCaseImages(caseId) {
    const id = String(caseId || "");
    if (loadedCaseId === id && !loading) return;
    if (loading?.id === id) return loading.promise;
    const serial = ++imageSession;
    loadedCaseId = null;
    clearImages();
    const promise = (async () => {
      for (const photo of capturedPhotos) {
        if (serial !== imageSession) return;
        if (!forCase(photo, id) || photo.legacyStorage) continue;
        const blob = await PhotoStore.getPhotoBlob(photo.id, "completed");
        if (serial !== imageSession) return;
        if (blob instanceof Blob) {
          const url = URL.createObjectURL(blob);
          localUrls.set(photo.id, url);
          photo.dataUrl = url; // UI一時参照。IndexedDBへは保存しない
        }
      }
      if (serial === imageSession) {
        loadedCaseId = id;
        publish({ type: "images", caseId: id, persisted: false });
      }
    })();
    loading = { id, promise };
    try { await promise; } finally { if (loading?.promise === promise) loading = null; }
  }
  async function reload() {
    ++imageSession;
    clearImages();
    loadedCaseId = null;
    const photos = await PhotoStore.getAllPhotos();
    photos.sort((a, b) => Date.parse(a.createdAt || "") - Date.parse(b.createdAt || ""));
    capturedPhotos.splice(0, capturedPhotos.length, ...photos);
    const current = String(window.CaseSession?.getCurrentSession?.()?.id || "");
    if (current) await loadCaseImages(current);
    publish({ type: "reload", persisted: false });
    return capturedPhotos;
  }
  async function addNew(photo) {
    // PhotoStoreで原子的保存と読み戻しが完了して初めて保存成功扱いにする。
    const result = await PhotoStore.savePhoto(photo);
    if (!result?.ok) return result;
    try {
      const stored = await PhotoStore.getPhoto(photo.id);
      if (!stored) throw new Error("保存後の一覧用メタ情報が見つかりません");
      stored.selected = false;
      const existingIndex = capturedPhotos.findIndex(item => item.id === stored.id);
      if (existingIndex >= 0) capturedPhotos.splice(existingIndex, 1, stored);
      else capturedPhotos.push(stored);
      if (loadedCaseId === String(stored.caseId || "")) {
        const blob = await PhotoStore.getPhotoBlob(stored.id, "completed");
        if (blob) {
          revoke(stored.id);
          const url = URL.createObjectURL(blob);
          localUrls.set(stored.id, url);
          stored.dataUrl = url;
        }
      }
      publish({ type: "add", photoId: photo.id, persisted: true });
      return result;
    } catch (error) {
      // IndexedDBの確定をUI例外で取り消したと誤報しない。
      console.warn("写真保存は成功したが画面への反映に失敗しました", error);
      try { await reload(); } catch (reloadError) {
        console.warn("写真一覧の復元に失敗しました", reloadError);
      }
      // UIの復元に失敗しても、永続化済み写真のOneDrive送信は再判定させる。
      publish({ type: "add", photoId: photo.id, persisted: true, uiPending: true });
      return { ...result, uiPending: true };
    }
  }
  function updateVisibleRecord(photo, saved) {
    const selected = photo.selected;
    const url = localUrls.get(photo.id);
    for (const field of Object.keys(photo)) delete photo[field];
    Object.assign(photo, saved, { selected });
    if (url) photo.dataUrl = url;
  }
  async function update(photo, mutator) {
    if (!photo || typeof mutator !== "function") return { ok: false, errorMessage: "更新対象が不正です" };
    const draft = { ...photo };
    mutator(draft);
    const changedCompleted = typeof draft.dataUrl === "string" && draft.dataUrl.startsWith("data:");
    const result = await PhotoStore.savePhoto(draft);
    if (!result?.ok) return result;
    updateVisibleRecord(photo, await PhotoStore.getPhoto(photo.id));
    if (changedCompleted && localUrls.has(photo.id)) {
      revoke(photo.id);
      const blob = await PhotoStore.getPhotoBlob(photo.id, "completed");
      if (blob) {
        const url = URL.createObjectURL(blob);
        localUrls.set(photo.id, url);
        photo.dataUrl = url;
      }
    }
    publish({ type: "update", photoId: photo.id, persisted: true });
    return result;
  }
  async function patchById(photoId, patch, { notify = true } = {}) {
    const id = String(photoId || "");
    if (!id || !patch || typeof patch !== "object") return { ok: false, errorMessage: "更新内容が不正です" };
    const live = capturedPhotos.find(p => p.id === id) || null;
    const base = live || await PhotoStore.getPhoto(id);
    if (!base) return { ok: false, errorMessage: "写真がありません" };
    const result = await PhotoStore.savePhoto({ ...base, ...patch });
    if (!result?.ok) return result;
    if (live) updateVisibleRecord(live, await PhotoStore.getPhoto(id));
    if (notify) publish({ type: "patch", photoId: id, persisted: true });
    return result;
  }
  async function patchSyncById(photoId, patch, { notify = true, expected = null } = {}) {
    const result = await PhotoStore.patchSyncState(photoId, patch, expected);
    if (!result?.ok) return result;
    const photo = capturedPhotos.find(p => p.id === String(photoId)) || null;
    if (photo) Object.assign(photo, result.syncState);
    if (notify) publish({ type: "sync", photoId: String(photoId), persisted: true });
    return result;
  }
  function setSelected(photo, selected, { notify = true } = {}) {
    if (!photo) return { ok: false };
    photo.selected = Boolean(selected);
    if (notify) publish({ type: "selection", photoId: photo.id, persisted: false });
    return { ok: true };
  }
  function setManySelected(photos, selected) {
    const targets = Array.from(photos || []).filter(Boolean);
    targets.forEach(photo => { photo.selected = Boolean(selected); });
    publish({ type: "selection-many", photoIds: targets.map(p => p.id), persisted: false });
    return { ok: true, count: targets.length };
  }
  async function deleteMany(photos, { allowLegacyCaseCleanup = false } = {}) {
    const failed = [], deletedIds = new Set();
    for (const photo of Array.from(photos || []).filter(Boolean)) {
      try {
        if (photo.legacyStorage && !allowLegacyCaseCleanup) throw new Error("旧形式の写真は案件整理からのみ削除できます");
        await PhotoStore.deletePhoto(photo.id);
        revoke(photo.id);
        deletedIds.add(photo.id);
      } catch (error) { failed.push({ photo, error }); }
    }
    if (deletedIds.size) {
      for (let i = capturedPhotos.length - 1; i >= 0; i--) {
        if (deletedIds.has(capturedPhotos[i].id)) capturedPhotos.splice(i, 1);
      }
      publish({ type: "delete", photoIds: [...deletedIds], persisted: true });
    }
    return { ok: failed.length === 0, deletedIds, failed };
  }
  window.PhotoState = Object.freeze({
    items: capturedPhotos, reload, addNew, update, patchById, patchSyncById,
    loadCaseImages, isCaseLoaded, setSelected, setManySelected, deleteMany, subscribe
  });
})();
