/// <reference lib="webworker" />

// Service Worker：应用外壳 + 按功能分包缓存（规格 §18）。
//
// 设计要点：
// 1. 只缓存本站资源。install 时预缓存版本化 wasm，以支持首次断网后使用各功能。
// 2. 已控制的页面使用同一版本的入口和静态资源。
// 3. **绝不缓存 URL 含 ffmpeg 的资源** —— 那是用户点击才下载的 GPL 可选分包，
//    缓存它会让它变成「默认分发」，违背许可与流量预算。
// 4. 新 Worker 等旧页面关闭后激活，再清理旧缓存。
// 5. GitHub Pages 全站 cache-control: max-age=600 —— 回头客零流量只能靠这里。

// 由 scripts/build/build-sw.mjs 注入 JS/CSS、版本化 wasm 和 PDF.js 的预缓存清单。
declare const self: ServiceWorkerGlobalScope & {
  __MT_ASSETS__: Record<string, string>;
  __MT_CACHE_VERSION__?: string;
};

const CACHE_VERSION = self.__MT_CACHE_VERSION__ ?? 'dev';
const SHELL_CACHE = `mt-shell-${CACHE_VERSION}`;
const RUNTIME_CACHE = `mt-runtime-${CACHE_VERSION}`;

const sw = self as unknown as ServiceWorkerGlobalScope;
// 自定义域 → '/'；项目页 → '/<repo>/'
const BASE = new URL(sw.registration.scope);
const SHELL_ENTRY = new URL('index.html', BASE);

function isCacheable(url: URL): boolean {
  return url.origin === BASE.origin && url.pathname.startsWith(BASE.pathname) &&
    !/ffmpeg/i.test(url.href) && !url.pathname.includes('/api/');
}

async function matches(response: Response, expected: string): Promise<boolean> {
  if (!response.ok || response.status !== 200 || response.type === 'opaque') return false;
  const digest = await crypto.subtle.digest('SHA-256', await response.clone().arrayBuffer());
  const hash = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
  return hash === expected;
}

async function precache(): Promise<void> {
  const entries = Object.entries(self.__MT_ASSETS__);
  const previous = (await caches.keys()).filter((key) => key.startsWith('mt-shell-') && key !== SHELL_CACHE).reverse();
  const cache = await caches.open(SHELL_CACHE);
  async function store(path: string, hash: string): Promise<void> {
    const url = new URL(path, BASE);
    if (!isCacheable(url)) return;
    for (const cacheName of previous) {
      const cached = await caches.match(url.href, { cacheName });
      if (cached && await matches(cached, hash)) {
        await cache.put(url.href, cached);
        return;
      }
    }
    const response = await fetch(url, { cache: 'reload' });
    if (!await matches(response, hash)) throw new Error(`离线资源与当前版本不一致：${path}（HTTP ${response.status}）`);
    await cache.put(url.href, response);
  }
  const [shell, ...assets] = entries;
  if (!shell || shell[0] !== 'index.html') throw new Error('离线资源清单缺少应用入口');
  await store(...shell);
  for (let offset = 0; offset < assets.length; offset += 4) {
    const batch = await Promise.allSettled(assets.slice(offset, offset + 4).map(([path, hash]) => store(path, hash)));
    const failed = batch.find((entry) => entry.status === 'rejected');
    if (failed) throw failed.reason;
  }
}
sw.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      try {
        await precache();
      } catch (error) {
        await caches.delete(SHELL_CACHE);
        throw error;
      }
    })(),
  );
});

sw.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((k) => k.startsWith('mt-') && k !== SHELL_CACHE && k !== RUNTIME_CACHE)
          .map((k) => caches.delete(k)),
      );
      await sw.clients.claim();
    })(),
  );
});

sw.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  if (!isCacheable(url)) return;

  if (req.mode === 'navigate') {
    if (url.pathname !== BASE.pathname && url.pathname !== SHELL_ENTRY.pathname) return;
    event.respondWith(
      caches.match(SHELL_ENTRY.href, { cacheName: SHELL_CACHE }).then((cached) => cached ?? fetch(req)),
    );
    return;
  }

  // 静态资源（js/css/wasm/svg/字体）：cache-first
  // 用 URL 字符串显式匹配而不是 caches.match(req)：
  // 离线 reload 后，同一资源的 Request 可能带不同的 mode/destination，
  // 严格 Request 匹配会漏掉，导致本该命中的缓存变成 ERR_FAILED（实测踩过）。
  event.respondWith(
    (async () => {
      const cached =
        (await caches.match(req.url, { cacheName: SHELL_CACHE })) ??
        (await caches.match(req.url, { cacheName: RUNTIME_CACHE }));
      if (cached) return cached;

      try {
        const network = await fetch(req);
        if (network.ok && network.type === 'basic') {
          const cache = await caches.open(RUNTIME_CACHE);
          // 必须 await cache.put：如果只 `void cache.put(...)` 就返回，
          // 主线程会立刻读取 network.body，导致 clone 出的流被一起消费，
          // 缓存里留下一个 body 长度为 0 的空壳（实测 glue.js bodyLen=0，
          // 离线时动态 import 报 "Failed to fetch dynamically imported module"）。
          await cache.put(req, network.clone());
        }
        return network;
      } catch {
        return Response.error();
      }
    })(),
  );
});

// 让 TypeScript 认识 addEventListener 的类型
export {};
