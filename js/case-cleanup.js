/*
 * case-cleanup.js - この端末に保存された過去案件の安全な整理
 * しらべの「候補判定→再確認→端末だけ削除」をカメラ用に適用する。
 * OneDriveへの削除や案件番号カウンタの変更は一切行わない。
 */
(function () {
  "use strict";
  const SESSION_MAP_KEY = "electronic-board-camera-case-session-map-v1";
  const BOARD_PREFIX = "electronic-board-camera-board-form-v2:";
  const HISTORY_KEY = "electronic-board-camera-sampling-name-history-v2";
  const modal = document.getElementById("caseCleanupModal");
  const list = document.getElementById("caseCleanupList");
  const feedback = document.getElementById("caseCleanupFeedback");
  const deleteButton = document.getElementById("caseCleanupDeleteButton");
  const selected = new Set();
  let running = false;
  let latest = [];
  const readableBytes = (bytes) => {
    const value = Math.max(0, Number(bytes) || 0);
    return value >= 1048576 ? (value / 1048576).toFixed(1) + " MB"
      : value >= 1024 ? (value / 1024).toFixed(1) + " KB" : Math.round(value) + " B";
  };
  const when = (value) => {
    const time = Date.parse(String(value || ""));
    return Number.isFinite(time) ? time : 0;
  };
  function readSessions() {
    const data = JSON.parse(localStorage.getItem(SESSION_MAP_KEY) || "{}");
    if (!data || Array.isArray(data) || typeof data !== "object") {
      throw new Error("端末案件情報を読み取れません");
    }
    return data;
  }
  function readHistory() {
    const data = JSON.parse(localStorage.getItem(HISTORY_KEY) || "{}");
    if (!data || Array.isArray(data) || typeof data !== "object") {
      throw new Error("採取箇所履歴を読み取れません");
    }
    return data;
  }
  function uploaded(photo) {
    const originalRequired = photo.originalRequired !== false;
    const originalDone = !originalRequired ||
      (photo.originalUploadStatus === "uploaded" && Boolean(photo.originalItemId));
    const completedDone = photo.completedUploadStatus === "uploaded" && Boolean(photo.completedItemId);
    const pendingTransfer = Boolean(photo.originalPendingItemId || photo.completedPendingItemId ||
      photo.originalPendingFileName || photo.completedPendingFileName);
    return originalDone && completedDone && !pendingTransfer;
  }
  async function inspectCandidates() {
    const sessions = readSessions();
    const [photos, blobRows] = await Promise.all([
      PhotoStore.getAllPhotos(), PhotoStore.inspectBlobInventory()
    ]);
    const blobByKey = new Map(blobRows.map(row => [row.key, row]));
    const knownPhotos = new Map(photos.map(photo => [String(photo.id), photo]));
    const currentId = String(CaseSession.getCurrentSession()?.id || "");
    const grouped = new Map();
    for (const [id, session] of Object.entries(sessions)) {
      if (!id || id.startsWith("TUTORIAL_") || !session?.id || String(session.id) !== id) continue;
      grouped.set(id, { id, session, photos: [] });
    }
    for (const photo of photos) {
      const id = String(photo.caseId || "");
      if (!id || id.startsWith("TUTORIAL_")) continue; // 旧写真の件名による推測削除は禁止
      if (!grouped.has(id)) grouped.set(id, { id, session: null, photos: [] });
      grouped.get(id).photos.push(photo);
    }
    return [...grouped.values()].map((item) => {
      const photoTimes = item.photos.map(p => when(p.createdAt));
      const lastChangedAt = Math.max(when(item.session?.createdAt), ...photoTimes, 0);
      // メタデータに保存した推定値ではなく、IndexedDBの画像実体で算出。
      const relatedBlobs = blobRows.filter(row =>
        String(row.caseId) === item.id ||
        String(knownPhotos.get(row.id)?.caseId || "") === item.id
      );
      const bytes = relatedBlobs.reduce((sum, row) => sum + (row.validBlob ? Number(row.bytes || 0) : 0), 0);
      const badBlobs = relatedBlobs.filter(row =>
        !row.validBlob || !["completed", "original"].includes(row.variant) ||
        !knownPhotos.has(row.id) ||
        String(knownPhotos.get(row.id)?.caseId || "") !== item.id ||
        String(row.caseId || "") !== item.id
      );
      const missingBlobs = item.photos.filter(photo => !photo.legacyStorage &&
        (!blobByKey.has(String(photo.id) + ":completed") ||
         (Number(photo.originalBytes || 0) > 0 && !blobByKey.has(String(photo.id) + ":original")))
      );
      const blocked = [];
      if (badBlobs.length || missingBlobs.length) blocked.push("端末内画像の保存状態に不整合あり");
      if (item.id === currentId) blocked.push("現在作業中の案件");
      if (!item.session) blocked.push("案件情報を確認できません");
      // 旧形式は送信照合できないため、明示的な端末手動削除に限り許容する。
      // 新形式の送信・版一致チェックは維持し、未紐付け写真は推測で削除しない。
      const legacyCount = item.photos.filter(p => p.legacyStorage).length;
      if (item.photos.some(p => !p.legacyStorage && (!uploaded(p) ||
        Number(p.completedRevision || 0) !== Number(p.completedVerifiedRevision || 0) ||
        (p.originalRequired !== false &&
          Number(p.originalRevision || 0) !== Number(p.originalVerifiedRevision || 0))
      ))) blocked.push("未送信または送信先未確認の写真あり");
      if (item.photos.some(p => Boolean(PhotoOneDriveSync.getLiveState?.(p.id)))) blocked.push("送信処理中");
      const subject = item.session?.projectName || item.photos.at(-1)?.subjectName ||
        item.photos.at(-1)?.subject || "案件名未設定";
      return { ...item, subject, lastChangedAt, bytes, legacyCount, blocked, canDelete: blocked.length === 0 };
    }).sort((a, b) => (a.lastChangedAt || Number.MAX_SAFE_INTEGER) -
      (b.lastChangedAt || Number.MAX_SAFE_INTEGER) || b.bytes - a.bytes || a.id.localeCompare(b.id));
  }
  function setFeedback(text) {
    if (feedback) feedback.textContent = text;
  }
  function render() {
    if (!list) return;
    list.replaceChildren();
    for (const item of latest) {
      const row = document.createElement("label");
      row.className = "case-cleanup-row";
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.disabled = !item.canDelete || running;
      checkbox.checked = selected.has(item.id) && item.canDelete;
      checkbox.addEventListener("change", () => {
        if (checkbox.checked) selected.add(item.id);
        else selected.delete(item.id);
        updateButton();
      });
      const body = document.createElement("span");
      const name = document.createElement("strong");
      name.textContent = item.id + "　" + item.subject;
      const details = document.createElement("small");
      const date = item.lastChangedAt ? new Date(item.lastChangedAt).toLocaleDateString("ja-JP") : "不明";
      details.textContent = "最終撮影等: " + date + " ・写真" + item.photos.length +
        "枚 ・約" + readableBytes(item.bytes);
      const status = document.createElement("small");
      status.textContent = item.canDelete
        ? (item.legacyCount ? "旧形式" + item.legacyCount + "枚を含む・端末から手動削除可能（送信状況は未確認）" : "端末内を整理可能")
        : item.blocked.join("／");
      if (!item.canDelete) status.className = "case-cleanup-blocked";
      body.append(name, details, status);
      row.append(checkbox, body);
      list.appendChild(row);
    }
    if (!latest.length) setFeedback("整理対象の端末案件はありません。");
    updateButton();
  }
  function updateButton() {
    if (deleteButton) deleteButton.disabled = running ||
      !latest.some(item => selected.has(item.id) && item.canDelete);
  }
  async function refresh() {
    setFeedback("端末内の案件と写真を確認しています…");
    try {
      latest = await inspectCandidates();
      for (const id of [...selected]) if (!latest.some(item => item.id === id && item.canDelete)) selected.delete(id);
      setFeedback("");
      render();
    } catch (error) {
      latest = [];
      selected.clear();
      render();
      setFeedback("案件情報を確認できません: " + (error?.message || String(error)));
    }
  }
  async function open() {
    if (!modal || running) return;
    modal.classList.add("show");
    selected.clear();
    await refresh();
  }
  function close() {
    if (!running) modal?.classList.remove("show");
  }
  function removeCaseMetadata(id) {
    const sessions = readSessions();
    const history = readHistory();
    if (!sessions[id]) throw new Error("案件情報が更新されました");
    const updatedSessions = { ...sessions };
    delete updatedSessions[id];
    const updatedHistory = { ...history };
    delete updatedHistory[id];
    // 写真を先に削除し、失敗時は案件を残して再試行可能にする。
    localStorage.setItem(SESSION_MAP_KEY, JSON.stringify(updatedSessions));
    localStorage.removeItem(BOARD_PREFIX + id);
    localStorage.setItem(HISTORY_KEY, JSON.stringify(updatedHistory));
  }
  async function deleteOne(id) {
    // 送信処理との競合を止めてから削除直前の状態を再検査する。
    const release = PhotoOneDriveSync.beginLocalCleanup?.();
    if (!release) throw new Error("OneDrive送信処理中です。送信完了後に再試行してください");
    try {
      const entry = (await inspectCandidates()).find(item => item.id === id);
      if (!entry || !entry.canDelete) throw new Error(entry?.blocked.join("／") || "削除条件を確認できません");
      const result = await PhotoState.deleteMany(entry.photos, { allowLegacyCaseCleanup: true });
      if (!result.ok) throw new Error("写真" + result.failed.length + "枚を削除できませんでした。残りは保持しています");
      removeCaseMetadata(id);
    } finally {
      release();
    }
  }
  async function deleteSelected() {
    if (running) return;
    const ids = latest.filter(item => selected.has(item.id) && item.canDelete).map(item => item.id);
    if (!ids.length) return;
    const targets = latest.filter(item => ids.includes(item.id));
    const count = targets.reduce((n, item) => n + item.photos.length, 0);
    const legacyCount = targets.reduce((n, item) => n + item.legacyCount, 0);
    const ok = await AppDialog.confirm({
      title: "端末内の過去案件を整理",
      message: "選択した" + ids.length + "案件・写真" + count + "枚を、この端末から削除します。\n" +
        "OneDriveの写真やフォルダは削除しません。\n" +
        "端末内の写真と案件情報は復元できません。続けますか？",
      okLabel: "端末から削除",
      cancelLabel: "キャンセル"
    });
    if (!ok) return;
    running = true;
    updateButton();
    let done = 0;
    const failures = [];
    try {
      for (const id of ids) {
        setFeedback("削除しています… " + (done + failures.length + 1) + " / " + ids.length + "案件");
        try {
          await deleteOne(id);
          selected.delete(id);
          done++;
        } catch (error) {
          failures.push(id + ": " + (error?.message || String(error)));
        }
      }
    } finally {
      running = false;
      await refresh();
      setFeedback("削除済み: " + done + "案件" +
        (failures.length ? "／削除できなかった案件: " + failures.join("、") : ""));
      if (typeof refreshStorageStatusUI === "function") void refreshStorageStatusUI();
    }
  }
  deleteButton?.addEventListener("click", () => void deleteSelected());
  document.getElementById("caseCleanupCloseButton")?.addEventListener("click", close);
  window.CaseCleanup = Object.freeze({ inspectCandidates, deleteOne, open, close });
  window.openCaseCleanup = open;
})();