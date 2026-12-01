/*
 * ============================================================
 * photo-store.js - IndexedDB 永続保存層
 * ============================================================
 * 責務:
 * - 写真画像/撮影情報を photos に保存する
 * - OneDrive同期状態を photoSync に分離して軽量保存する
 * - 既存v2レコードは読込時に同期情報を互換復元する
 * - 既存写真取込セッションを importSessions に保存する
 *
 * 保守上の注意:
 * - selected はUI一時状態のため永続化しない。
 * - 同期状態だけの変更で photos の画像本体を書き直さない。
 * - DB構造変更時は既存写真を失わないことを最優先する。
 * ============================================================
 */

(function () {
  "use strict";

  const DB_NAME = "electronic-board-camera-prototype";
  const DB_VERSION = 3;
  const PHOTO_STORE_NAME = "photos";
  const PHOTO_SYNC_STORE_NAME = "photoSync";
  const IMPORT_SESSION_STORE_NAME = "importSessions";
  const ACTIVE_IMPORT_SESSION_ID = "active";

  const SYNC_FIELDS = Object.freeze([
    "oneDriveDriveId",
    "originalRequired",
    "originalFileName",
    "originalUploadStatus",
    "originalUploadedAt",
    "originalItemId",
    "originalPath",
    "originalPendingFileName",
    "originalPendingItemId",
    "completedFileName",
    "completedUploadStatus",
    "completedUploadedAt",
    "completedItemId",
    "completedPath",
    "completedPendingFileName",
    "completedPendingItemId",
    "originalUploadError",
    "completedUploadError",
    "uploadStatus",
    "uploadedAt",
    "oneDriveItemId"
  ]);

  let dbInstance = null;

  function openDB() {
    return new Promise((resolve, reject) => {
      if (!("indexedDB" in window)) {
        reject(new Error("IndexedDBを利用できません"));
        return;
      }
      if (dbInstance) {
        resolve(dbInstance);
        return;
      }

      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = (event) => {
        const db = event.target.result;
        let photoStore;
        if (!db.objectStoreNames.contains(PHOTO_STORE_NAME)) {
          photoStore = db.createObjectStore(PHOTO_STORE_NAME, { keyPath: "id" });
        } else {
          photoStore = event.target.transaction.objectStore(PHOTO_STORE_NAME);
        }
        if (!photoStore.indexNames.contains("caseId")) {
          photoStore.createIndex("caseId", "caseId", { unique: false });
        }
        if (!db.objectStoreNames.contains(PHOTO_SYNC_STORE_NAME)) {
          db.createObjectStore(PHOTO_SYNC_STORE_NAME, { keyPath: "id" });
        }
        if (!db.objectStoreNames.contains(IMPORT_SESSION_STORE_NAME)) {
          db.createObjectStore(IMPORT_SESSION_STORE_NAME, { keyPath: "id" });
        }
      };
      request.onsuccess = () => {
        dbInstance = request.result;
        dbInstance.onversionchange = () => {
          dbInstance.close();
          dbInstance = null;
        };
        resolve(dbInstance);
      };
      request.onerror = () => reject(request.error || new Error("IndexedDBを開けませんでした"));
    });
  }

  function defaultSyncState(photo = {}) {
    const hasOriginal = photo.originalRequired !== undefined
      ? Boolean(photo.originalRequired)
      : Boolean(photo.baseDataUrl || photo.originalItemId || photo.originalUploadStatus === "uploaded");

    return {
      id: String(photo.id || ""),
      oneDriveDriveId: String(photo.oneDriveDriveId || ""),
      originalRequired: hasOriginal,
      originalFileName: String(photo.originalFileName || photo.fileName || ""),
      originalUploadStatus: String(photo.originalUploadStatus || (hasOriginal ? "pending" : "not-applicable")),
      originalUploadedAt: String(photo.originalUploadedAt || ""),
      originalItemId: String(photo.originalItemId || ""),
      originalPath: String(photo.originalPath || ""),
      originalPendingFileName: String(photo.originalPendingFileName || ""),
      originalPendingItemId: String(photo.originalPendingItemId || ""),
      completedFileName: String(photo.completedFileName || photo.fileName || ""),
      completedUploadStatus: String(photo.completedUploadStatus || "pending"),
      completedUploadedAt: String(photo.completedUploadedAt || ""),
      completedItemId: String(photo.completedItemId || ""),
      completedPath: String(photo.completedPath || ""),
      completedPendingFileName: String(photo.completedPendingFileName || ""),
      completedPendingItemId: String(photo.completedPendingItemId || ""),
      originalUploadError: String(photo.originalUploadError || ""),
      completedUploadError: String(photo.completedUploadError || ""),
      uploadStatus: String(photo.uploadStatus || "pending"),
      uploadedAt: String(photo.uploadedAt || ""),
      oneDriveItemId: String(photo.oneDriveItemId || "")
    };
  }

  function extractSyncState(photo = {}) {
    const base = defaultSyncState(photo);
    for (const key of SYNC_FIELDS) {
      if (Object.prototype.hasOwnProperty.call(photo, key)) base[key] = photo[key];
    }
    base.id = String(photo.id || base.id || "");
    return base;
  }

  function stripTransientAndSyncFields(photo = {}) {
    const stored = { ...photo };
    delete stored.selected;
    for (const key of SYNC_FIELDS) delete stored[key];
    return stored;
  }

  function mergePhotoRecord(photo, syncState = null) {
    if (!photo) return null;
    const sync = syncState || extractSyncState(photo);
    return {
      ...photo,
      ...sync,
      selected: false
    };
  }

  async function getAllFromStore(storeName) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, "readonly");
      const req = tx.objectStore(storeName).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error("IndexedDB読込を中断しました"));
    });
  }

  async function getRawFromStore(storeName, id) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, "readonly");
      const req = tx.objectStore(storeName).get(id);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error("IndexedDB読込を中断しました"));
    });
  }

  async function getAllPhotos() {
    const [photos, syncStates] = await Promise.all([
      getAllFromStore(PHOTO_STORE_NAME),
      getAllFromStore(PHOTO_SYNC_STORE_NAME)
    ]);
    const syncMap = new Map(syncStates.map((state) => [String(state.id || ""), state]));
    return photos.map((photo) => mergePhotoRecord(photo, syncMap.get(String(photo.id || "")) || null));
  }

  async function getPhotosByCaseId(caseId) {
    const id = String(caseId || "");
    if (!id) return [];

    const db = await openDB();
    const photos = await new Promise((resolve, reject) => {
      const tx = db.transaction(PHOTO_STORE_NAME, "readonly");
      const store = tx.objectStore(PHOTO_STORE_NAME);
      const req = store.index("caseId").getAll(IDBKeyRange.only(id));
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error("案件写真読込を中断しました"));
    });

    const syncStates = await getAllFromStore(PHOTO_SYNC_STORE_NAME);
    const syncMap = new Map(syncStates.map((state) => [String(state.id || ""), state]));
    return photos.map((photo) => mergePhotoRecord(photo, syncMap.get(String(photo.id || "")) || null));
  }

  async function getPhoto(photoId) {
    const id = String(photoId || "");
    if (!id) return null;
    const [photo, syncState] = await Promise.all([
      getRawFromStore(PHOTO_STORE_NAME, id),
      getRawFromStore(PHOTO_SYNC_STORE_NAME, id)
    ]);
    return mergePhotoRecord(photo, syncState);
  }

  function estimatePhotoBytes(photo) {
    const dataUrlChars = String(photo && photo.dataUrl || "").length;
    const baseDataUrlChars = String(photo && photo.baseDataUrl || "").length;
    return Math.round((dataUrlChars + baseDataUrlChars) * 0.75);
  }

  function normalizeStorageError(error) {
    return {
      name: String(error && error.name || "Error"),
      message: String(error && error.message || error || "不明なエラー")
    };
  }

  async function savePhoto(photo) {
    const estimatedBytes = estimatePhotoBytes(photo);
    try {
      if (!photo || !photo.id) throw new Error("写真IDがありません");

      const db = await openDB();
      const storedPhoto = stripTransientAndSyncFields(photo);
      const syncState = extractSyncState(photo);

      await new Promise((resolve, reject) => {
        const tx = db.transaction([PHOTO_STORE_NAME, PHOTO_SYNC_STORE_NAME], "readwrite");
        const photoReq = tx.objectStore(PHOTO_STORE_NAME).put(storedPhoto);
        const syncReq = tx.objectStore(PHOTO_SYNC_STORE_NAME).put(syncState);
        tx.oncomplete = () => resolve();
        photoReq.onerror = () => reject(photoReq.error || new Error("写真putに失敗しました"));
        syncReq.onerror = () => reject(syncReq.error || new Error("同期情報putに失敗しました"));
        tx.onerror = () => reject(tx.error || new Error("写真保存transactionでエラーが発生しました"));
        tx.onabort = () => reject(tx.error || new Error("IndexedDB transaction aborted"));
      });

      const stored = await getPhoto(photo.id);
      if (!stored) throw new Error("保存直後の読み返しで写真が見つかりません");
      if (stored.id !== photo.id) throw new Error("保存直後の読み返しで写真IDが一致しません");
      if (!stored.dataUrl) throw new Error("保存直後の読み返しで完成画像が不足しています");
      if (photo.baseDataUrl && !stored.baseDataUrl) {
        throw new Error("保存直後の読み返しで元画像が不足しています");
      }

      return { ok: true, errorName: "", errorMessage: "", estimatedBytes };
    } catch (error) {
      const detail = normalizeStorageError(error);
      console.error("写真の端末内保存に失敗しました", {
        ...detail,
        estimatedBytes,
        photoId: photo && photo.id
      });
      return { ok: false, errorName: detail.name, errorMessage: detail.message, estimatedBytes };
    }
  }

  async function patchSyncState(photoId, patch) {
    const id = String(photoId || "");
    if (!id || !patch || typeof patch !== "object") {
      return { ok: false, errorName: "InvalidPhotoSyncPatch", errorMessage: "同期情報が不正です" };
    }

    try {
      let current = await getRawFromStore(PHOTO_SYNC_STORE_NAME, id);
      if (!current) {
        const legacyPhoto = await getRawFromStore(PHOTO_STORE_NAME, id);
        if (!legacyPhoto) {
          return { ok: false, errorName: "PhotoNotFound", errorMessage: "写真が見つかりません" };
        }
        current = extractSyncState(legacyPhoto);
      }

      const next = extractSyncState({ ...current, ...patch, id });
      const db = await openDB();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(PHOTO_SYNC_STORE_NAME, "readwrite");
        const req = tx.objectStore(PHOTO_SYNC_STORE_NAME).put(next);
        tx.oncomplete = () => resolve();
        req.onerror = () => reject(req.error || new Error("同期情報putに失敗しました"));
        tx.onerror = () => reject(tx.error || new Error("同期情報transactionでエラーが発生しました"));
        tx.onabort = () => reject(tx.error || new Error("同期情報transactionを中断しました"));
      });

      return { ok: true, syncState: next, errorName: "", errorMessage: "" };
    } catch (error) {
      const detail = normalizeStorageError(error);
      console.error("写真同期情報の保存に失敗しました", { ...detail, photoId: id });
      return { ok: false, errorName: detail.name, errorMessage: detail.message };
    }
  }

  async function deletePhoto(photoId) {
    const id = String(photoId || "");
    const db = await openDB();
    await new Promise((resolve, reject) => {
      const tx = db.transaction([PHOTO_STORE_NAME, PHOTO_SYNC_STORE_NAME], "readwrite");
      const photoReq = tx.objectStore(PHOTO_STORE_NAME).delete(id);
      tx.objectStore(PHOTO_SYNC_STORE_NAME).delete(id);
      tx.oncomplete = () => resolve();
      photoReq.onerror = () => reject(photoReq.error);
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
    getAllPhotos,
    getPhotosByCaseId,
    getPhoto,
    savePhoto,
    patchSyncState,
    deletePhoto,
    saveImportSession,
    loadImportSession,
    deleteImportSession
  });
})();
