/*
 * ============================================================
 * pwa-controller.js - PWA起動 / 更新 / 復帰制御
 * ============================================================
 * しらべと同じ更新思想:
 * - version.json の version + revision で最新版を判定
 * - 利用者が「アップデート」を押した時だけwaiting SWへ切替要求
 * - Service Worker全解除 / Cache Storage全削除は行わない
 * - localStorage / IndexedDB / 写真データには触れない
 * ============================================================
 */
(function () {
  "use strict";

  const FIRST_CONTROL_RELOAD_KEY = "boardCameraPwaFirstControlReloaded";
  const UPDATE_VERIFY_KEY = "boardCameraExpectedRevisionAfterReload";
  let registrationPromise = null;
  let reopenSettingsAfterUpdatePrompt = false;

  const settingsVersionText = document.getElementById("settingsVersionText");
  const updateModal = document.getElementById("updateModal");
  const updateMessage = document.getElementById("updateMessage");
  const closeUpdateButton = document.getElementById("closeAppUpdateButton");
  const confirmUpdateButton = document.getElementById("confirmAppUpdateButton");

  function currentVersionInfo() {
    return {
      version: String(window.AppVersion?.version || "").trim(),
      revision: String(window.AppVersion?.revision || "").trim()
    };
  }

  function normalizeVersionInfo(info = {}) {
    return {
      version: String(info.version || "").trim(),
      revision: String(info.revision || "").trim()
    };
  }

  function sameBuild(left, right) {
    const a = normalizeVersionInfo(left);
    const b = normalizeVersionInfo(right);
    return Boolean(a.version && b.version)
      && a.version === b.version
      && a.revision === b.revision;
  }

  function buildLabel(info) {
    const value = normalizeVersionInfo(info);
    return value.revision ? `v${value.version}（${value.revision}）` : `v${value.version}`;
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

    const onControllerChange = () => {
      navigator.serviceWorker.removeEventListener("controllerchange", onControllerChange);
      if (sessionStorage.getItem(FIRST_CONTROL_RELOAD_KEY) === "1") return;
      sessionStorage.setItem(FIRST_CONTROL_RELOAD_KEY, "1");
      location.reload();
    };

    navigator.serviceWorker.addEventListener("controllerchange", onControllerChange);
  }

  function initializePwa() {
    if (!("serviceWorker" in navigator)) return Promise.resolve(null);
    if (registrationPromise) return registrationPromise;

    bindFirstControlReload();
    registrationPromise = navigator.serviceWorker
      .register("./service-worker.js", { scope: "./", updateViaCache: "none" })
      .then((registration) => {
        if (navigator.serviceWorker.controller) {
          sessionStorage.removeItem(FIRST_CONTROL_RELOAD_KEY);
        }
        return registration;
      })
      .catch((error) => {
        console.warn("Service Workerを登録できませんでした", error);
        return null;
      });

    return registrationPromise;
  }

  const REGISTRATION_TIMEOUT_MS = 8000;
  const UPDATE_REQUEST_TIMEOUT_MS = 10000;
  const WORKER_PREPARE_TIMEOUT_MS = 15000;
  const WORKER_ACTIVATE_TIMEOUT_MS = 8000;

  function withTimeout(promise, timeoutMs, label) {
    return Promise.race([
      promise,
      new Promise((_, reject) => {
        window.setTimeout(() => reject(new Error(`${label} timeout`)), timeoutMs);
      })
    ]);
  }


  // SW が waiting を経ずに active になった場合も検出する。
  // active が元から存在するだけでは更新完了とは見なさない。
  function waitForPreparedWorker(registration, originalController, timeoutMs = WORKER_PREPARE_TIMEOUT_MS) {
    if (registration.waiting) return Promise.resolve({ worker: registration.waiting });
    return new Promise((resolve) => {
      let settled = false;
      const watched = new Set();
      const watch = (worker) => {
        if (!worker || watched.has(worker)) return;
        watched.add(worker);
        worker.addEventListener("statechange", check);
      };
      const check = () => {
        watch(registration.installing);
        if (registration.waiting) finish({ worker: registration.waiting });
        else if (registration.installing?.state === "installed") {
          finish({ worker: registration.waiting || registration.installing });
        } else if (navigator.serviceWorker.controller &&
          navigator.serviceWorker.controller !== originalController &&
          navigator.serviceWorker.controller === registration.active) {
          finish({ alreadyActive: true });
        }
      };
      const finish = (result) => {
        if (settled) return;
        settled = true;
        registration.removeEventListener("updatefound", check);
        navigator.serviceWorker.removeEventListener("controllerchange", check);
        for (const w of watched) w.removeEventListener("statechange", check);
        window.clearInterval(interval);
        window.clearTimeout(timer);
        resolve(result);
      };
      registration.addEventListener("updatefound", check);
      navigator.serviceWorker.addEventListener("controllerchange", check);
      const interval = window.setInterval(check, 200);
      const timer = window.setTimeout(() => finish(null), timeoutMs);
      check();
    });
  }

  async function preparePwaUpdate() {
    const registration = await withTimeout(
      initializePwa(), REGISTRATION_TIMEOUT_MS, "Service Worker登録"
    );
    if (!registration) throw new Error("Service Workerを登録できませんでした。");
    if (registration.waiting) return { worker: registration.waiting };

    const originalController = navigator.serviceWorker.controller;
    let updateError = null;
    try {
      await withTimeout(registration.update(), UPDATE_REQUEST_TIMEOUT_MS, "更新要求");
    } catch (error) {
      updateError = error;
      console.warn("更新要求が完了しませんでした。準備状態を再確認します。", error);
    }
    if (registration.waiting) return { worker: registration.waiting };
    // update() 後に installing / waiting / controller を監視。
    const prepared = await waitForPreparedWorker(registration, originalController);
    if (prepared) return prepared;
    if (updateError) throw new Error("更新要求が完了しませんでした（通信または時間切れ）。");
    throw new Error("更新データの準備が完了しませんでした（Service Workerのインストール待ち）。");
  }

  async function activatePreparedPwaUpdate(worker) {
    if (!worker || !("serviceWorker" in navigator)) return false;
    if (navigator.serviceWorker.controller === worker) return true;
    if (worker.state === "redundant") return false;
    return new Promise((resolve) => {
      let finished = false;
      const check = () => {
        if (navigator.serviceWorker.controller === worker) finish(true);
        else if (worker.state === "redundant") finish(false);
      };
      const finish = (ok) => {
        if (finished) return;
        finished = true;
        navigator.serviceWorker.removeEventListener("controllerchange", check);
        worker.removeEventListener("statechange", check);
        window.clearInterval(interval);
        window.clearTimeout(timer);
        resolve(ok);
      };
      navigator.serviceWorker.addEventListener("controllerchange", check);
      worker.addEventListener("statechange", check);
      // iOSで controllerchange が欠落しても制御元の変化を確認する。
      const interval = window.setInterval(check, 200);
      const timer = window.setTimeout(() => { check(); if (!finished) finish(false); }, WORKER_ACTIVATE_TIMEOUT_MS);
      check();
      if (!finished) {
        try { worker.postMessage({ type: "SKIP_WAITING" }); }
        catch (error) { console.warn("切替要求に失敗しました", error); finish(false); }
      }
    });
  }

  async function fetchLatestVersionInfo() {
    try {
      const response = await fetch(`./version.json?ts=${Date.now()}`, { cache: "no-store" });
      if (!response.ok) throw new Error(`version.json fetch failed: ${response.status}`);
      return normalizeVersionInfo(await response.json());
    } catch (error) {
      console.warn("最新バージョンを取得できませんでした", error);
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

    if (updateMessage) {
      updateMessage.innerHTML =
        `現在：${buildLabel(current)}<br>` +
        "最新バージョンを確認しています...";
    }

    renderUpdateActions(false);
    openUpdatePrompt();

    const latest = await fetchLatestVersionInfo();
    if (!updateMessage) return;

    if (latest.fetchFailed) {
      updateMessage.innerHTML =
        `現在：${buildLabel(current)}<br><br>` +
        "最新バージョンを確認できませんでした。<br>" +
        "通信状態を確認して、もう一度お試しください。";
      renderUpdateActions(false);
      return;
    }

    if (sameBuild(latest, current)) {
      updateMessage.innerHTML =
        `現在：${buildLabel(current)}<br>` +
        `最新：${buildLabel(latest)}<br><br>` +
        "<b>最新の状態です。</b>";
      renderUpdateActions(false);
      return;
    }

    updateMessage.innerHTML =
      `現在：${buildLabel(current)}<br>` +
      `最新：${buildLabel(latest)}<br><br>` +
      "<b>アップデートできます。</b>";
    renderUpdateActions(true);
  }

  async function applyAppUpdate() {
    if (confirmUpdateButton) confirmUpdateButton.disabled = true;

    try {
      const latest = await fetchLatestVersionInfo();
      if (latest.fetchFailed) throw new Error("最新バージョンを確認できませんでした。");

      sessionStorage.setItem(UPDATE_VERIFY_KEY, JSON.stringify(latest));

      if (updateMessage) updateMessage.textContent = "アップデートをダウンロードしています…";
      const prepared = await preparePwaUpdate();

      if (updateMessage) updateMessage.textContent = "アップデートを適用しています…";
      if (!prepared.alreadyActive) {
        const switched = await activatePreparedPwaUpdate(prepared.worker);
        if (!switched) throw new Error("Service Workerの切替を確認できませんでした。");
      }
      // 実際の成功判定は再読み込み後のバージョン照合で行う。
      location.reload();
    } catch (error) {
      sessionStorage.removeItem(UPDATE_VERIFY_KEY);
      console.error("アプリをアップデートできませんでした", error);
      if (updateMessage) {
        updateMessage.textContent =
          "アップデートできませんでした。原因：" +
          (error instanceof Error ? error.message : "不明なエラー") +
          " Safariでレビュー版を開き直して再度お試しください。";
      }
      renderUpdateActions(false);
    }
  }

  async function verifyPendingAppUpdate() {
    const raw = sessionStorage.getItem(UPDATE_VERIFY_KEY);
    if (!raw) return;
    sessionStorage.removeItem(UPDATE_VERIFY_KEY);

    let expected;
    try {
      expected = normalizeVersionInfo(JSON.parse(raw));
    } catch (error) {
      expected = { version: String(raw || ""), revision: "" };
    }

    const latest = await fetchLatestVersionInfo();
    const target = latest.fetchFailed ? expected : latest;
    if (sameBuild(currentVersionInfo(), target)) return;

    if (updateMessage) {
      updateMessage.innerHTML =
        "更新後も旧バージョンです。<br><br>" +
        "Safariでレビュー版を直接開いて再読み込みしてください。<br>" +
        "端末内の写真や案件データを削除する必要はありません。";
    }
    renderUpdateActions(false);
    openUpdatePrompt();
  }

  function setupPwaResumeHandlers() {
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) resumeCameraIfNeeded();
    });
    window.addEventListener("pageshow", resumeCameraIfNeeded);
  }

  function resumeCameraIfNeeded() {
    if (typeof currentStream === "undefined" || !currentStream) return;
    if (typeof previewOverlay !== "undefined" && previewOverlay?.classList.contains("show")) return;
    if (typeof resumeCameraAfterPreview === "function") void resumeCameraAfterPreview();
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
