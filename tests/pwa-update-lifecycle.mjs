import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const source = fs.readFileSync(new URL("../js/pwa-controller.js", import.meta.url), "utf8");

function emitter(target = {}) {
  const handlers = new Map();
  target.addEventListener = (type, fn) => {
    if (!handlers.has(type)) handlers.set(type, new Set());
    handlers.get(type).add(fn);
  };
  target.removeEventListener = (type, fn) => handlers.get(type)?.delete(fn);
  target.emit = (type) => { for (const fn of [...(handlers.get(type) || [])]) fn(); };
  return target;
}

function scenario(kind) {
  const updateMessage = { textContent: "", innerHTML: "" };
  const confirmButton = { hidden: false, disabled: false };
  const modal = { classList: { add() {}, remove() {} } };
  const elems = {
    updateMessage,
    confirmAppUpdateButton: confirmButton,
    updateModal: modal,
    closeAppUpdateButton: { textContent: "" },
    settingsVersionText: { textContent: "" }
  };
  const oldWorker = emitter({ state: "activated" });
  const nextWorker = emitter({
    state: "installed",
    postMessage(message) {
      assert.equal(message.type, "SKIP_WAITING");
      if (kind === "stalled") return;
      serviceWorker.controller = nextWorker;
      registration.active = nextWorker;
      nextWorker.state = "activated";
      nextWorker.emit("statechange");
      serviceWorker.emit("controllerchange");
    }
  });
  const serviceWorker = emitter({
    controller: oldWorker,
    async register() { return registration; }
  });
  const registration = emitter({
    waiting: ["already", "no-worker"].includes(kind) ? null : nextWorker,
    installing: null,
    active: oldWorker,
    async update() {
      if (kind === "already") {
        serviceWorker.controller = nextWorker;
        registration.active = nextWorker;
        nextWorker.state = "activated";
        serviceWorker.emit("controllerchange");
      }
    }
  });
  const store = new Map();
  let domReady = null;
  let reloads = 0;
  const timers = new Map();
  let id = 1;
  const ctx = {
    console: { warn() {}, error() {} },
    Error, WeakSet, Set, Promise, Date,
    window: {
      AppVersion: { version: "67.1.6", revision: "" },
      addEventListener() {},
      setTimeout(fn, ms) {
        const key = id++;
        timers.set(key, setTimeout(() => { timers.delete(key); fn(); }, Math.min(ms, 25)));
        return key;
      },
      clearTimeout(key) { clearTimeout(timers.get(key)); timers.delete(key); },
      setInterval(fn) {
        const key = id++;
        timers.set(key, setInterval(fn, 4));
        return key;
      },
      clearInterval(key) { clearInterval(timers.get(key)); timers.delete(key); }
    },
    document: {
      getElementById(id) { return elems[id] || null; },
      addEventListener(name, callback) { if (name === "DOMContentLoaded") domReady = callback; }
    },
    navigator: { serviceWorker },
    location: { reload() { reloads++; } },
    sessionStorage: {
      setItem(key, val) { store.set(key, val); },
      getItem(key) { return store.get(key) ?? null; },
      removeItem(key) { store.delete(key); }
    },
    async fetch() { return { ok: true, json: async () => ({ version: "67.1.7", revision: "" }) }; }
  };
  ctx.window.window = ctx.window;
  vm.runInNewContext(source, ctx, { filename: "pwa-controller.js" });
  return { ctx, updateMessage, store, runOnLoad: () => domReady?.(), get reloads() { return reloads; }, cleanup() {
    for (const timer of timers.values()) { clearTimeout(timer); clearInterval(timer); }
  } };
}

for (const kind of ["waiting", "already", "stalled", "no-worker"]) {
  const s = scenario(kind);
  try {
    await s.ctx.window.applyAppUpdate();
    if (kind === "waiting" || kind === "already") {
      assert.equal(s.reloads, 1, kind + " should reload only after worker activation");
      assert.ok(s.store.has("boardCameraExpectedRevisionAfterReload"));
      // Reload simulation keeps the previous JS build: verification must report failure.
      s.runOnLoad();
      await new Promise(resolve => setTimeout(resolve, 3));
      assert.match(s.updateMessage.textContent, /更新後も旧バージョン/);
      assert.doesNotMatch(s.updateMessage.textContent, /レビュー版を直接/);
      assert.equal(s.store.size, 0, "pending verification cleared on next startup");
    } else {
      assert.equal(s.reloads, 0, kind + " must not reload with an unconfirmed worker");
      assert.equal(s.store.size, 0, "failed update must clear pending verification");
      assert.match(s.updateMessage.textContent, /アップデートできませんでした/);
      assert.match(s.updateMessage.textContent, /通信状態を確認して/);
    }
    assert.equal(s.reloads, kind === "waiting" || kind === "already" ? 1 : 0,
      "verification must not enter a reload loop");
    console.log("PASS", kind);
  } finally { s.cleanup(); }
}
