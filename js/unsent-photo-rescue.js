/*
 * unsent-photo-rescue.js - current-case pending-photo rescue UI.
 * Uses the existing red-dot status rule and the shared OneDrive/export paths.
 */
(function () {
  "use strict";
  const overlay = document.getElementById("unsentPhotoOverlay");
  const list = document.getElementById("unsentPhotoList");
  const count = document.getElementById("unsentPhotoCount");
  const summary = document.getElementById("unsentPhotoResult");
  const sendButton = document.getElementById("unsentPhotoSend");
  const saveButton = document.getElementById("unsentPhotoSave");
  const selectAllButton = document.getElementById("unsentPhotoSelectAll");
  let activeCaseId = "";
  let visiblePhotos = [];
  let selectedIds = new Set();
  let thumbnailUrls = new Map();
  let busy = false;

  function releaseThumbnails() {
    thumbnailUrls.forEach(url => URL.revokeObjectURL(url));
    thumbnailUrls.clear();
  }

  function render() {
    if (!overlay?.classList.contains("show")) return;
    count.textContent = `未送信 ${visiblePhotos.length}枚 / 選択 ${selectedIds.size}枚`;
    list.replaceChildren();
    if (!visiblePhotos.length) {
      const empty = document.createElement("p");
      empty.className = "unsent-empty";
      empty.textContent = "この案件に未送信の写真はありません。";
      list.appendChild(empty);
    }
    visiblePhotos.forEach(photo => {
      const id = String(photo.id);
      const item = document.createElement("button");
      item.type = "button";
      item.className = "unsent-photo-item";
      item.classList.toggle("selected", selectedIds.has(id));
      item.disabled = busy;
      const image = document.createElement("img");
      image.alt = photo.fileName || "未送信写真";
      if (thumbnailUrls.has(id)) image.src = thumbnailUrls.get(id);
      const name = document.createElement("span");
      name.className = "unsent-photo-name";
      name.textContent = photo.fileName || "写真";
      const status = document.createElement("span");
      status.className = "unsent-photo-status";
      status.textContent = "● 未送信";
      const check = document.createElement("span");
      check.className = "unsent-photo-check";
      check.textContent = selectedIds.has(id) ? "☑" : "☐";
      item.append(image, name, status, check);
      item.addEventListener("click", () => {
        if (busy) return;
        if (selectedIds.has(id)) selectedIds.delete(id);
        else selectedIds.add(id);
        render();
      });
      list.appendChild(item);
    });
    selectAllButton.textContent = visiblePhotos.length && selectedIds.size === visiblePhotos.length ? "全解除" : "全選択";
    selectAllButton.disabled = busy || !visiblePhotos.length;
    sendButton.disabled = busy || !selectedIds.size;
    saveButton.disabled = busy || !selectedIds.size;
  }

  async function loadPhotos({ resetSelection = false } = {}) {
    const current = String(CaseSession.getCurrentSession()?.id || "");
    if (!activeCaseId || current !== activeCaseId) throw new Error("案件が切り替わりました。開き直してください。");
    const records = await PhotoStore.getPhotosByCaseId(activeCaseId);
    const pending = records.filter(photo => getPhotoOneDriveIndicatorState(photo) === "pending")
      .sort((a,b) => new Date(a.createdAt || 0) - new Date(b.createdAt || 0));
    const nextIds = new Set(pending.map(p => String(p.id)));
    if (resetSelection) selectedIds = new Set(nextIds);
    else selectedIds = new Set([...selectedIds].filter(id => nextIds.has(id)));
    visiblePhotos = pending;
    releaseThumbnails();
    render();
    await Promise.all(pending.map(async photo => {
      try {
        const blob = await PhotoStore.getPhotoBlob(photo.id, "completed");
        if (blob instanceof Blob && overlay.classList.contains("show") && activeCaseId === current) {
          thumbnailUrls.set(String(photo.id), URL.createObjectURL(blob));
        }
      } catch (error) {
        console.warn("未送信写真のサムネイル読込失敗", photo.id, error);
      }
    }));
    render();
  }

  async function open() {
    const session = CaseSession.getCurrentSession();
    if (!session?.id) {
      showErrorToast("現在の案件を選択してください");
      return;
    }
    const landscapeSettings = document.getElementById("settingsOverlay")?.classList.contains("app-oriented-modal");
    if (typeof closeSettings === "function") closeSettings();
    overlay.classList.toggle("app-oriented-modal", Boolean(landscapeSettings));
    activeCaseId = String(session.id);
    selectedIds.clear();
    summary.textContent = "";
    overlay.classList.add("show");
    try {
      await loadPhotos({ resetSelection: true });
    } catch (error) {
      summary.textContent = String(error?.message || error);
    }
  }

  function close() {
    if (busy) return;
    overlay.classList.remove("show", "app-oriented-modal");
    activeCaseId = "";
    selectedIds.clear();
    visiblePhotos = [];
    releaseThumbnails();
    list.replaceChildren();
  }

  async function perform(action) {
    if (busy || !selectedIds.size) return;
    const caseId = activeCaseId;
    const ids = [...selectedIds];
    busy = true;
    summary.textContent = action === "send" ? "OneDriveへ再送しています…" : "写真を保存・共有する準備中…";
    render();
    try {
      const records = await PhotoStore.getPhotosByCaseId(caseId);
      const chosen = records.filter(photo => ids.includes(String(photo.id)) && getPhotoOneDriveIndicatorState(photo) === "pending");
      if (CaseSession.getCurrentSession()?.id !== caseId) throw new Error("案件が切り替わりました。");
      if (!chosen.length) {
        summary.textContent = "選択した写真は現在、未送信ではありません。";
      } else if (action === "send") {
        if (!OneDriveConnection.getState().connected) await OneDriveConnection.refresh({ force: true });
        const result = await PhotoOneDriveSync.syncSelectedPhotos(caseId, chosen.map(p => p.id));
        if (result?.details) {
          const failed = result.details.filter(item => !item.ok);
          summary.textContent = `確認完了 ${result.succeededPhotos}枚 / 失敗 ${failed.length}枚` +
            (failed.length ? "\n" + failed.map(item => `${item.fileName}：${item.error}`).join("\n") : "");
        } else {
          summary.textContent = "再送できませんでした：" + (result?.error || result?.reason || "接続を確認してください");
        }
      } else {
        if (typeof window.saveCameraPhotos !== "function") throw new Error("写真保存機能を使用できません。");
        const saved = await window.saveCameraPhotos(chosen);
        summary.textContent = saved ? `${chosen.length}枚の保存・共有操作を実行しました。OneDrive送信状態は変わりません。` :
          "保存・共有を完了できませんでした。";
      }
    } catch (error) {
      summary.textContent = String(error?.message || error);
    } finally {
      busy = false;
      try { await loadPhotos(); } catch (error) { summary.textContent += "\n" + String(error?.message || error); }
      render();
    }
  }

  selectAllButton?.addEventListener("click", () => {
    if (busy) return;
    selectedIds = selectedIds.size === visiblePhotos.length ? new Set() :
      new Set(visiblePhotos.map(photo => String(photo.id)));
    render();
  });
  sendButton?.addEventListener("click", () => void perform("send"));
  saveButton?.addEventListener("click", () => void perform("save"));
  document.getElementById("unsentPhotoClose")?.addEventListener("click", close);
  overlay?.addEventListener("click", event => { if (event.target === overlay) close(); });
  window.openUnsentPhotoRescue = () => void open();
})();
