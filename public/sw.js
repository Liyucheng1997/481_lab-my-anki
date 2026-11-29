/* 应用外壳缓存：页面、样式、脚本、单词数据都存一份在手机里。
   网络正常时用最新的；网络 2.5 秒内没响应（比如刚从后台切回来、信号不好）就先用缓存，
   这样打开应用不会卡在启动页。接口（/api）和音频图片（/media）不经过这里。 */
const CACHE = 'shell-v1';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/media/')) return;
  e.respondWith(networkFirst(e.request));
});

async function networkFirst(request) {
  const cache = await caches.open(CACHE);
  const cached = await cache.match(request);
  const network = fetch(request).then((res) => {
    if (res.ok) cache.put(request, res.clone());
    return res;
  });
  if (!cached) return network;
  network.catch(() => {});
  const timeout = new Promise((resolve) => setTimeout(() => resolve(null), 2500));
  try {
    return (await Promise.race([network, timeout])) || cached;
  } catch (err) {
    return cached;
  }
}
