/*
 * pwa-controller.js - カメラPWAの起動・更新・復帰
 * Service Workerの準備・切替を確認してからreloadし、
 * 再起動後の実行版と更新要求時の公開版で成否を判定する。
 * 写真 / IndexedDB / localStorage / Cache Storage の一括削除はしない。
 */
(function () {
  "use strict";
  const FIRST_CONTROL_RELOAD_KEY = "boardCameraPwaFirstControlReloaded";
  const UPDATE_VERIFY_KEY = "boardCameraExpectedRevisionAfterReload";
  const UPDATE_TIMEOUT_MS = 12000;
  const ACTIVATE_TIMEOUT_MS = 12000;
  let registrationPromise = null;
  let reopenSettingsAfterUpdatePrompt = false;

  const settingsVersionText = document.getElementById("settingsVersionText");
  const updateModal = document.getElementById("updateModal");
  const updateMessage = document.getElementById("updateMessage");
  const closeUpdateButton = document.getElementById("closeAppUpdateButton");
  const confirmUpdateButton = document.getElementById("confirmAppUpdateButton");

  function normalizeVersionInfo(info = {}) {
    return { version: String(info.version || "").trim(), revision: String(info.revision || "").trim() };
  }
  function currentVersionInfo() {
    return normalizeVersionInfo(window.AppVersion);
  }
  function sameBuild(left, right) {
    const a = normalizeVersionInfo(left);
    const b = normalizeVersionInfo(right);
    return Boolean(a.version && b.version && a.version === b.version && a.revision === b.revision);
  }
  function buildLabel(info) {
    const value = normalizeVersionInfo(info);
    return value.revision ? "v" + value.version + "（" + value.revision + "）" : "v" + value.version;
  }
  function renderAppVersion() {
    if (settingsVersionText) settingsVersionText.textContent = buildLabel(currentVersionInfo());
  }
  function bindFirstControlReload() {
    if (!("serviceWorker" in navigator)) return;
    if (navigator.serviceWorker.controller) {
      sessionStorage.removeItem(FIRST_CONTROL_RELOAD_KEY);
      return;
    }
    const changed = () => {
      navigator.serviceWorker.removeEventListener("controllerchange", changed);
      if (sessionStorage.getItem(FIRST_CONTROL_RELOAD_KEY) === "1") return;
      sessionStorage.setItem(FIRST_CONTROL_RELOAD_KEY, "1");
      location.reload();
    };
    navigator.serviceWorker.addEventListener("controllerchange", changed);
  }
  function initializePwa() {
    if (!("serviceWorker" in navigator)) return Promise.resolve(null);
    if (registrationPromise) return registrationPromise;
    bindFirstControlReload();
    registrationPromise = navigator.serviceWorker
      .register("./service-worker.js", { scope: "./", updateViaCache: "none" })
      .then((registration) => {
        if (navigator.serviceWorker.controller) sessionStorage.removeItem(FIRST_CONTROL_RELOAD_KEY);
        return registration;
      })
      .catch((error) => {
        console.warn("Service Worker登録失敗", error);
        return null;
      });
    return registrationPromise;
  }
  function waitForPreparedWorker(registration, originalController) {
    if (registration.waiting) return Promise.resolve(registration.waiting);
    return new Promise((resolve) => {
      let done = false;
      const watched = new Set();
      const check = () => {
        watch(registration.installing);
        if (registration.waiting) return finish(registration.waiting);
        if (registration.installing?.state === "installed") return finish(registration.installing);
        // update中にSWが直接activeになり、新しいcontrollerへ切り替わったケース
        if (navigator.serviceWorker.controller &&
          navigator.serviceWorker.controller !== originalController &&
          navigator.serviceWorker.controller === registration.active) return finish(null);
      };
      const watch = (worker) => {
        if (!worker || watched.has(worker)) return;
        watched.add(worker);
        worker.addEventListener("statechange", check);
      };
      const finish = (worker) => {
        if (done) return;
        done = true;
        registration.removeEventListener("updatefound", check);
        navigator.serviceWorker.removeEventListener("controllerchange", check);
        for (const worker of watched) worker.removeEventListener("statechange", check);
        window.clearInterval(poll);
        window.clearTimeout(timer);
        resolve(worker);
      };
      registration.addEventListener("updatefound", check);
      navigator.serviceWorker.addEventListener("controllerchange", check);
      const poll = window.setInterval(check, 200);
      const timer = window.setTimeout(() => finish(null), UPDATE_TIMEOUT_MS);
      check();
    });
  }
  async function preparePwaUpdate() {
    const registration = await initializePwa();
    if (!registration) throw new Error("Service Workerを登録できませんでした。");
    if (registration.waiting) return registration.waiting;
    const previous = navigator.serviceWorker.controller;
    let updateError = null;
    try { await registration.update(); }
    catch (error) { updateError = error; console.warn("Worker更新要求が失敗", error); }
    if (registration.waiting) return registration.waiting;
    const worker = await waitForPreparedWorker(registration, previous);
    if (updateError && !worker && navigator.serviceWorker.controller === previous) {
      throw new Error("更新要求が失敗しました: " + (updateError.message || String(updateError)));
    }
    if (!worker && navigator.serviceWorker.controller === previous) {
      throw new Error("最新版の準備が完了しませんでした。通信状態を確認して再度お試しください。");
    }
    return worker;
  }
  async function activatePreparedPwaUpdate(worker) {
    if (!worker) return false;
    if (navigator.serviceWorker.controller === worker) return true;
    if (worker.state === "redundant") return false;
    return new Promise((resolve) => {
      let done = false;
      const finish = (result) => {
        if (done) return;
        done = true;
        navigator.serviceWorker.removeEventListener("controllerchange", check);
        worker.removeEventListener("statechange", check);
        window.clearInterval(poll);
        window.clearTimeout(timer);
        resolve(result);
      };
      const check = () => {
        if (navigator.serviceWorker.controller === worker) return finish(true);
        if (worker.state === "redundant") return finish(false);
      };
      navigator.serviceWorker.addEventListener("controllerchange", check);
      worker.addEventListener("statechange", check);
      const poll = window.setInterval(check, 200);
      const timer = window.setTimeout(() => finish(false), ACTIVATE_TIMEOUT_MS);
      check();
      if (!done) {
        try { worker.postMessage({ type: "SKIP_WAITING" }); }
        catch (error) { console.warn("Worker切替要求が失敗", error); finish(false); }
      }
    });
  }
  async function fetchLatestVersionInfo() {
    try {
      const response = await fetch("./version.json?ts=" + Date.now(), { cache: "no-store" });
      if (!response.ok) throw new Error("version.json HTTP " + response.status);
      return normalizeVersionInfo(await response.json());
    } catch (error) {
      console.warn("最新版の取得失敗", error);
      return { ...currentVersionInfo(), fetchFailed: true };
    }
  }
  function renderUpdateActions(canUpdate) {
    if (closeUpdateButton) closeUpdateButton.textContent = canUpdate ? "キャンセル" : "閉じる";
    if (confirmUpdateButton) {
      confirmUpdateButton.hidden = !canUpdate;
      confirmUpdateButton.disabled = false;
    }
  }
  function openUpdatePrompt() {
    const settingsOverlay = document.getElementById("settingsOverlay");
    if (settingsOverlay?.classList.contains("show")) {
      reopenSettingsAfterUpdatePrompt = true;
      if (typeof closeSettings === "function") closeSettings();
      else settingsOverlay.classList.remove("show");
    }
    updateModal?.classList.add("show");
  }
  function closeUpdatePrompt() {
    updateModal?.classList.remove("show");
    if (reopenSettingsAfterUpdatePrompt) {
      reopenSettingsAfterUpdatePrompt = false;
      if (typeof openSettings === "function") openSettings();
    }
  }
  async function showUpdatePrompt() {
    const current = currentVersionInfo();
    if (updateMessage) updateMessage.textContent = "現在：" + buildLabel(current) + "／最新版を確認しています…";
    renderUpdateActions(false);
    openUpdatePrompt();
    const latest = await fetchLatestVersionInfo();
    if (!updateMessage) return;
    if (latest.fetchFailed) {
      updateMessage.textContent = "現在：" + buildLabel(current) + "／最新版を確認できませんでした。";
      renderUpdateActions(false);
    } else if (sameBuild(latest, current)) {
      updateMessage.textContent = "現在：" + buildLabel(current) + "／最新の状態です。";
      renderUpdateActions(false);
    } else {
      updateMessage.textContent = "現在：" + buildLabel(current) + "／最新：" + buildLabel(latest) + "　アップデートできます。";
      renderUpdateActions(true);
    }
  }
  async function applyAppUpdate() {
    if (confirmUpdateButton) confirmUpdateButton.disabled = true;
    try {
      const latest = await fetchLatestVersionInfo();
      if (latest.fetchFailed) throw new Error("最新版を確認できませんでした。");
      sessionStorage.setItem(UPDATE_VERIFY_KEY, JSON.stringify(latest));
      if (updateMessage) updateMessage.textContent = "最新版を準備しています…";
      const worker = await preparePwaUpdate();
      if (updateMessage) updateMessage.textContent = "アップデートを適用しています…";
      const switched = worker
        ? await activatePreparedPwaUpdate(worker)
        : Boolean(navigator.serviceWorker.controller && navigator.serviceWorker.controller ===
            (await initializePwa())?.active);
      if (!switched) throw new Error("最新版への切替を確認できませんでした。通信状態を確認して再度お試しください。");
      // 成功判定は必ず再起動後の実行版で行う。自動再試行ループは作らない。
      location.reload();
    } catch (error) {
      sessionStorage.removeItem(UPDATE_VERIFY_KEY);
      console.error("アップデート失敗", error);
      if (updateMessage) updateMessage.textContent = "アップデートできませんでした。原因：" +
        (error?.message || String(error)) + " 写真や案件データは保持されています。";
      renderUpdateActions(false);
    }
  }
  async function verifyPendingAppUpdate() {
    const raw = sessionStorage.getItem(UPDATE_VERIFY_KEY);
    if (!raw) return;
    sessionStorage.removeItem(UPDATE_VERIFY_KEY);
    let expected;
    try { expected = normalizeVersionInfo(JSON.parse(raw)); }
    catch { expected = { version: String(raw), revision: "" }; }
    if (sameBuild(currentVersionInfo(), expected)) return;
    const latest = await fetchLatestVersionInfo();
    const target = latest.fetchFailed ? expected : latest;
    if (updateMessage) updateMessage.textContent =
      "更新後も旧バージョンです。現在：" + buildLabel(currentVersionInfo()) +
      "／最新：" + buildLabel(target) +
      "。Safariでこのアプリの公開URLを開き直してください。写真や案件データの削除は不要です。";
    renderUpdateActions(false);
    openUpdatePrompt();
  }
  function resumeCameraIfNeeded() {
    if (typeof currentStream === "undefined" || !currentStream) return;
    if (typeof previewOverlay !== "undefined" && previewOverlay?.classList.contains("show")) return;
    if (typeof resumeCameraAfterPreview === "function") void resumeCameraAfterPreview();
  }
  function setupPwaResumeHandlers() {
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) resumeCameraIfNeeded();
    });
    window.addEventListener("pageshow", resumeCameraIfNeeded);
  }
  document.addEventListener("DOMContentLoaded", () => {
    renderAppVersion();
    setupPwaResumeHandlers();
    void initializePwa();
    void verifyPendingAppUpdate();
  });
  window.showUpdatePrompt = showUpdatePrompt;
  window.closeUpdatePrompt = closeUpdatePrompt;
  window.applyAppUpdate = applyAppUpdate;
  window.forceAppUpdate = showUpdatePrompt;
})();