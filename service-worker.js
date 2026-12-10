/*
 * v67.1.8 Service Worker
 * 更新時は起動に必要なコアだけを先に準備し、
 * アイコン・撮影音などは利用時にキャッシュする。
 */
const APP_CACHE = "electronic-board-camera-v67.1.7-stable";
const APP_CACHE_PREFIX = "electronic-board-camera-";

const CORE_FILES = [
  "./",
  "./index.html",
  "./styles/app.css",
  "./manifest.json",
  "./version.json",
  "./js/app-version.js",
  "./js/microsoft-config.js",
  "./js/graph-session.js",
  "./js/microsoft-auth-ui.js",
  "./js/onedrive-client.js",
  "./js/openxml-workbook-reader.js",
  "./js/onedrive-project-file.js",
  "./js/onedrive-root.js",
  "./js/onedrive-connection.js",
  "./js/onedrive-status-ui.js",
  "./assets/microsoft-symbol.svg",
  "./js/ui-dialog.js",
  "./js/help.js",
  "./js/tutorial.js",
  "./js/photo-store.js",
  "./js/photo-state.js",
  "./js/case-session.js",
  "./js/photo-record.js",
  "./js/photo-onedrive-sync.js",
  "./js/settings.js",
  "./js/shared-state.js",
  "./js/board-persistence.js",
  "./js/board-sampling.js",
  "./js/app.js",
  "./js/photo-utils.js",
  "./js/board.js",
  "./js/shutter-sound.js",
  "./js/camera.js",
  "./js/photo-import.js",
  "./js/photo-album.js",
  "./js/photo-viewer.js",
  "./js/storage-manager.js",
  "./js/case-cleanup.js",
  "./js/pwa-controller.js"
];

function appCacheKey(request) {
  const url = new URL(request.url);
  url.search = "";
  return new Request(url.toString(), { method: "GET" });
}

async function precacheCoreFiles() {
  const cache = await caches.open(APP_CACHE);
  await Promise.all(CORE_FILES.map(async (path) => {
    const request = new Request(path, { cache: "reload" });
    const response = await fetch(request);
    if (!response.ok) {
      throw new Error(`precache failed: ${path} (${response.status})`);
    }
    await cache.put(appCacheKey(request), response);
  }));
}

function shouldUseNetworkFirst(request, url) {
  if (request.mode === "navigate") return true;
  return url.pathname.endsWith("/version.json")
    || url.pathname.endsWith("/manifest.json")
    || url.pathname.endsWith("/index.html");
}

async function networkFirstAppRequest(request) {
  const cache = await caches.open(APP_CACHE);
  const cacheKey = appCacheKey(request);

  try {
    const response = await fetch(request);
    if (response && response.ok) await cache.put(cacheKey, response.clone());
    return response;
  } catch (error) {
    const cached = await cache.match(cacheKey);
    if (cached) return cached;
    if (request.mode === "navigate") {
      return (await cache.match("./index.html")) || (await cache.match("./"));
    }
    throw error;
  }
}

async function cacheFirstAppRequest(request) {
  const cache = await caches.open(APP_CACHE);
  const cacheKey = appCacheKey(request);
  const cached = await cache.match(cacheKey);
  if (cached) return cached;

  const response = await fetch(request);
  if (response && response.ok) await cache.put(cacheKey, response.clone());
  return response;
}

self.addEventListener("install", (event) => {
  event.waitUntil(precacheCoreFiles());
});

self.addEventListener("message", (event) => {
  if (event.data?.type === "SKIP_WAITING") self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys
          .filter((key) => key.startsWith(APP_CACHE_PREFIX) && key !== APP_CACHE)
          .map((key) => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  event.respondWith(
    shouldUseNetworkFirst(request, url)
      ? networkFirstAppRequest(request)
      : cacheFirstAppRequest(request)
  );
});
