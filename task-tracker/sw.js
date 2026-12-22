/*
 * 오프라인 열기 전용 서비스 워커.
 * 열 때마다 파일 묶음을 새로 확인하고, 실패하거나 느리면 마지막으로 받아 둔 묶음으로 연다.
 * 알람은 페이지가 열려 있을 때 app.js 가 처리한다.
 */
const CACHE = 'task-tracker-shell';
const OPEN_TIMEOUT_MS = 3000;     // 페이지가 기다리고 있으므로 짧게
const INSTALL_TIMEOUT_MS = 60000; // 뒤에서 받으므로 느린 회선도 기다린다
const SHELL = [
    './',
    'style.css',
    'app.js',
    'schedule.js',
    'data.js',
    'store.js',
    'merge.js',
    'sync.js',
    'sync-config.js',
    'sync-firebase.js',
    'sync-gist.js',
    'sync-ui.js',
    'alarm-worker.js',
    'manifest.json',
    'icon.svg',
    'icon-512.png',
    '../favicon.svg',
    '../favicon-flame.js'
].map(path => new URL(path, self.registration.scope).href);

self.addEventListener('install', event => {
    event.waitUntil(refreshShell(INSTALL_TIMEOUT_MS).then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
    event.waitUntil(self.clients.claim());
});

/**
 * 파일을 전부 받았을 때만 한꺼번에 바꾼다. 일부만 바뀌면 새 파일과 옛 파일이 섞여 앱이 열리지 않을 수 있다.
 */
async function refreshShell(timeoutMs) {
    const signal = AbortSignal.timeout(timeoutMs);
    const files = await Promise.all(SHELL.map(async url => {
        const response = await fetch(url, { cache: 'no-cache', signal });
        if (!response.ok) throw new Error(`${response.status} ${url}`);
        // max-age 가 남아 있으면 브라우저 메모리 캐시가 서비스 워커를 건너뛰고 옛 파일을 다시 쓴다
        const headers = { 'Content-Type': response.headers.get('Content-Type'), 'Cache-Control': 'no-cache' };
        return [url, new Response(await response.arrayBuffer(), { headers })];
    }));
    const cache = await caches.open(CACHE);
    await Promise.all(files.map(([url, response]) => cache.put(url, response)));
}

async function respond(url, isNavigation) {
    // 페이지를 열 때만 갱신하고, 그 페이지가 부르는 파일은 같은 묶음에서 꺼낸다
    if (isNavigation) await refreshShell(OPEN_TIMEOUT_MS).catch(() => {});
    const cache = await caches.open(CACHE);
    return (await cache.match(url)) ?? fetch(url);
}

self.addEventListener('fetch', event => {
    if (event.request.method !== 'GET') return;
    const url = new URL(event.request.url);
    url.search = '';
    url.hash = '';
    if (url.href === `${SHELL[0]}index.html`) url.href = SHELL[0];
    if (SHELL.includes(url.href)) event.respondWith(respond(url.href, event.request.mode === 'navigate'));
});

self.addEventListener('notificationclick', event => {
    event.notification.close();
    event.waitUntil(
        self.clients.matchAll({ type: 'window' })
            .then(clients => (clients[0] ? clients[0].focus() : self.clients.openWindow('./')))
    );
});
