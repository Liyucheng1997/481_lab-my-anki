/* 应用外壳缓存：页面、样式、脚本、图标、单词数据都存一份在手机里。

   打开应用时一律先用本地这份，立刻显示，不等网络；同时在后台去拿最新的，
   拿到的内容有变化就通知页面刷新。这样网络卡住（切换 Wi-Fi/流量、刚从后台回来）
   也不会停在启动页。接口（/api）和音频图片（/media）不经过这里。 */
const CACHE = 'shell-v2';
const SHELL = ['/', '/style.css', '/app.js', '/manifest.webmanifest', '/icon-192.png', '/icon-180.png'];
const CODE = new Set(['/', '/style.css', '/app.js']);

// 带超时的网络请求；绕过浏览器自己的 HTTP 缓存，保证拿到的是最新内容
async function fetchFresh(path, ms, etag) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms);
  try {
    return await fetch(path, {
      cache: 'no-store', credentials: 'same-origin', signal: ctl.signal,
      headers: etag ? { 'If-None-Match': etag } : {},
    });
  } finally {
    clearTimeout(timer);
  }
}

// 第一次失败（超时或断开）再试一次：新的请求通常会换一条连接
async function fetchRetry(path, etag) {
  try {
    return await fetchFresh(path, 8000, etag);
  } catch (e) {
    return fetchFresh(path, 20000, etag);
  }
}

async function precache() {
  const cache = await caches.open(CACHE);
  // 把上一版缓存里已有的文件搬过来，升级时不依赖网络
  const old = await caches.open('shell-v1');
  for (const req of await old.keys()) {
    const path = new URL(req.url).pathname;
    if (!(await cache.match(path))) {
      const res = await old.match(req);
      if (res) await cache.put(path, res);
    }
  }
  await Promise.all(SHELL.map(async (path) => {
    try {
      const res = await fetchFresh(path, 10000);
      if (res.ok) await cache.put(path, res);
    } catch (e) { /* 网络不好就留到下次 */ }
  }));
}

self.addEventListener('install', (e) => {
  self.skipWaiting();
  // 最多等 4 秒，网络卡住也不拖住安装
  e.waitUntil(Promise.race([precache(), new Promise((r) => setTimeout(r, 4000))]));
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    await caches.delete('shell-v1');
    await self.clients.claim();
  })());
});

async function refresh(path, cached) {
  // 单词数据有 ETag：没变化时服务器只回 304，不重复下载近 1MB 的内容
  const res = await fetchRetry(path, cached && cached.headers.get('ETag'));
  if (res.status === 304 && cached) return cached;
  if (!res.ok) return res;
  const cache = await caches.open(CACHE);
  let changed = false;
  if (cached && CODE.has(path)) {
    const [a, b] = await Promise.all([cached.clone().text(), res.clone().text()]);
    changed = a !== b;
  }
  await cache.put(path, res.clone());
  if (changed) {
    const clients = await self.clients.matchAll({ type: 'window' });
    clients.forEach((c) => c.postMessage({ type: 'updated' }));
  }
  return res;
}

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/media/') || url.pathname === '/sw.js') return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const cached = await cache.match(url.pathname); // 按路径存取，忽略 ?v= 版本号
    if (cached) {
      e.waitUntil(refresh(url.pathname, cached).catch(() => {}));
      return cached.clone();
    }
    return refresh(url.pathname, null);
  })());
});
