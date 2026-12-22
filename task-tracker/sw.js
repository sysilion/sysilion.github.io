/*
 * 오프라인 열기 전용 서비스 워커.
 * 온라인이면 항상 새 파일을 쓰고, 실패하거나 느리면 마지막으로 받아 둔 파일로 연다.
 * 알람은 페이지가 열려 있을 때 app.js 가 처리한다.
 */
const CACHE = 'task-tracker-shell';
const TIMEOUT_MS = 3000;
const SHELL = [
    './',
    'style.css',
    'app.js',
    'schedule.js',
    'data.js',
    'store.js',
    'alarm-worker.js',
    'manifest.json',
    'icon.svg',
    'icon-512.png',
    '../favicon.svg',
    '../favicon-flame.js'
].map(path => new URL(path, self.registration.scope).href);

self.addEventListener('install', event => {
    event.waitUntil(
        caches.open(CACHE)
            .then(cache => cache.addAll(SHELL.map(url => new Request(url, { cache: 'reload' }))))
            .then(() => self.skipWaiting())
    );
});

self.addEventListener('activate', event => {
    event.waitUntil(self.clients.claim());
});

async function respond(url, event) {
    const cache = await caches.open(CACHE);
    // no-cache: HTTP 캐시에 남은 이전 배포 파일과 섞이지 않도록 서버에 다시 확인한다
    const network = fetch(url, { cache: 'no-cache' }).then(async response => {
        if (response.ok) await cache.put(url, response.clone());
        return response;
    });
    event.waitUntil(network.catch(() => {}));

    const cached = await cache.match(url);
    if (!cached) return network;
    const timeout = new Promise(resolve => setTimeout(resolve, TIMEOUT_MS, cached));
    return Promise.race([network.then(response => (response.ok ? response : cached), () => cached), timeout]);
}

self.addEventListener('fetch', event => {
    if (event.request.method !== 'GET') return;
    const url = new URL(event.request.url);
    url.search = '';
    url.hash = '';
    if (url.href === `${SHELL[0]}index.html`) url.href = SHELL[0];
    if (SHELL.includes(url.href)) event.respondWith(respond(url.href, event));
});

self.addEventListener('notificationclick', event => {
    event.notification.close();
    event.waitUntil(
        self.clients.matchAll({ type: 'window' })
            .then(clients => (clients[0] ? clients[0].focus() : self.clients.openWindow('./')))
    );
});
