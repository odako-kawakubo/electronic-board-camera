/*
 * ============================================================
 * photo-state.js - 画面側写真状態 / PhotoStore更新窓口
 * ============================================================
 * 責務:
 * - capturedPhotosを所有する
 * - 画像本体の永続更新とOneDrive同期情報の軽量更新を分離する
 * - selectedはUI一時状態としてメモリだけで管理する
 * ============================================================
 */

const capturedPhotos = [];

(function () {
  "use strict";

  const listeners = [];

  function publish(change) {
    listeners.slice().forEach((callback) => {
      try { callback(change || {}); } catch (error) { console.warn("写真状態購読処理に失敗しました", error); }
    });
  }

  function subscribe(callback) {
    if (typeof callback !== "function") return () => {};
    listeners.push(callback);
    return () => {
      const index = listeners.indexOf(callback);
      if (index >= 0) listeners.splice(index, 1);
    };
  }

  function restoreObject(target, snapshot) {
    Object.keys(target).forEach((key) => {
      if (!(key in snapshot)) delete target[key];
    });
    Object.assign(target, snapshot);
  }

  async function reload() {
    const photos = await PhotoStore.getAllPhotos();
    photos.sort((a, b) => new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime());
    photos.forEach((photo) => { photo.selected = false; });
    capturedPhotos.splice(0, capturedPhotos.length, ...photos);
    publish({ type: "reload", persisted: true });
    return capturedPhotos;
  }

  async function addNew(photo) {
    const result = await PhotoStore.savePhoto(photo);
    if (!result || !result.ok) return result || { ok: false, errorName: "UnknownError", errorMessage: "保存できませんでした" };
    photo.selected = false;
    capturedPhotos.push(photo);
    publish({ type: "add", photoId: photo.id, persisted: true });
    return result;
  }

  async function update(photo, mutator) {
    if (!photo || typeof mutator !== "function") {
      return { ok: false, errorName: "InvalidPhotoUpdate", errorMessage: "更新対象が不正です" };
    }
    const previous = { ...photo };
    mutator(photo);
    const result = await PhotoStore.savePhoto(photo);
    if (!result || !result.ok) {
      restoreObject(photo, previous);
      return result || { ok: false, errorName: "UnknownError", errorMessage: "保存できませんでした" };
    }
    publish({ type: "update", photoId: photo.id, persisted: true });
    return result;
  }

  async function patchById(photoId, patch, { notify = true } = {}) {
    const id = String(photoId || "");
    if (!id || !patch || typeof patch !== "object") {
      return { ok: false, errorName: "InvalidPhotoPatch", errorMessage: "更新内容が不正です" };
    }

    let photo = capturedPhotos.find((item) => item.id === id) || null;
    const isLiveObject = Boolean(photo);
    if (!photo) photo = await PhotoStore.getPhoto(id);
    if (!photo) return { ok: false, errorName: "PhotoNotFound", errorMessage: "写真が見つかりません" };

    const previous = { ...photo };
    Object.assign(photo, patch);
    const result = await PhotoStore.savePhoto(photo);
    if (!result || !result.ok) {
      if (isLiveObject) restoreObject(photo, previous);
      return result || { ok: false, errorName: "UnknownError", errorMessage: "保存できませんでした" };
    }
    if (notify) publish({ type: "patch", photoId: id, persisted: true });
    return result;
  }

  async function patchSyncById(photoId, patch, { notify = true } = {}) {
    const id = String(photoId || "");
    if (!id || !patch || typeof patch !== "object") {
      return { ok: false, errorName: "InvalidPhotoSyncPatch", errorMessage: "同期情報が不正です" };
    }

    const result = await PhotoStore.patchSyncState(id, patch);
    if (!result?.ok) return result || { ok: false, errorName: "UnknownError", errorMessage: "同期情報を保存できませんでした" };

    const photo = capturedPhotos.find((item) => item.id === id) || null;
    if (photo && result.syncState) Object.assign(photo, result.syncState);
    if (notify) publish({ type: "sync", photoId: id, persisted: true });
    return result;
  }

  function setSelected(photo, selected, { notify = true } = {}) {
    if (!photo) return { ok: false, errorName: "PhotoNotFound", errorMessage: "写真が見つかりません" };
    photo.selected = Boolean(selected);
    if (notify) publish({ type: "selection", photoId: photo.id, persisted: false });
    return { ok: true };
  }

  function setManySelected(photos, selected) {
    const targets = Array.from(photos || []).filter(Boolean);
    const value = Boolean(selected);
    targets.forEach((photo) => { photo.selected = value; });
    publish({ type: "selection-many", photoIds: targets.map((photo) => photo.id), persisted: false });
    return { ok: true, count: targets.length };
  }

  async function deleteMany(photos) {
    const targets = Array.from(photos || []).filter(Boolean);
    const deletedIds = new Set();
    const failed = [];

    for (const photo of targets) {
      try {
        await PhotoStore.deletePhoto(photo.id);
        deletedIds.add(photo.id);
      } catch (error) {
        failed.push({ photo, error });
      }
    }

    if (deletedIds.size) {
      for (let i = capturedPhotos.length - 1; i >= 0; i--) {
        if (deletedIds.has(capturedPhotos[i].id)) capturedPhotos.splice(i, 1);
      }
      publish({ type: "delete", photoIds: Array.from(deletedIds), persisted: true });
    }

    return { ok: failed.length === 0, deletedIds, failed };
  }

  window.PhotoState = Object.freeze({
    items: capturedPhotos,
    reload,
    addNew,
    update,
    patchById,
    patchSyncById,
    setSelected,
    setManySelected,
    deleteMany,
    subscribe
  });
})();
