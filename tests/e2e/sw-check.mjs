import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFile, cp, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const pdfPath = '/pdfjs/pdf.min.mjs';
const updateMarker = '\n/* offline cache update fixture */\n';
const dist = new URL('../../dist/', import.meta.url);
const buildScript = fileURLToPath(new URL('../../scripts/build/build-sw.mjs', import.meta.url));
const deploy = await mkdtemp(join(tmpdir(), 'media-toolbox-sw-'));
const contentTypes = {
  '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css',
  '.svg': 'image/svg+xml', '.wasm': 'application/wasm', '.webmanifest': 'application/manifest+json',
};
let failPdfDownload = false;
let replacementIndex;
const requests = new Map();
const server = createServer(async (request, response) => {
  const { pathname } = new URL(request.url, 'http://localhost');
  requests.set(pathname, (requests.get(pathname) ?? 0) + 1);
  if (failPdfDownload && pathname === pdfPath) {
    response.writeHead(503).end();
    return;
  }
  const file = join(deploy, pathname === '/' ? 'index.html' : pathname);
  try {
    const data = pathname === '/index.html' && replacementIndex ? replacementIndex : await readFile(file);
    response.writeHead(200, {
      'Content-Type': contentTypes[extname(file)] ?? 'application/octet-stream',
      'Cache-Control': 'no-store',
    }).end(data);
  } catch {
    response.writeHead(404).end();
  }
});

async function buildWorker() {
  execFileSync(process.execPath, [buildScript, deploy]);
  return readFile(join(deploy, 'sw.js'), 'utf8');
}

async function waitForUpdate(page) {
  await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.getRegistration();
    window.nextWorker = undefined;
    registration.addEventListener('updatefound', () => {
      window.nextWorker = registration.installing;
    }, { once: true });
    await registration.update();
  });
  await page.waitForFunction(() => ['installed', 'activated', 'redundant'].includes(window.nextWorker?.state), null, { timeout: 10_000 });
  return page.evaluate(() => window.nextWorker.state);
}

function readPdfMarker(page) {
  return page.evaluate(async ({ pdfPath, updateMarker }) => {
    const response = await fetch(pdfPath);
    if (!response.ok) throw new Error(`PDF.js request failed (${response.status})`);
    return (await response.text()).endsWith(updateMarker);
  }, { pdfPath, updateMarker });
}

let browser;
try {
  await cp(dist, deploy, { recursive: true });
  const originalWorker = await buildWorker();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  browser = await chromium.launch();
  const context = await browser.newContext();
  const page = await context.newPage();
  const base = `http://127.0.0.1:${server.address().port}`;
  const help = `${base}/#/help`;
  await page.goto(help);
  await page.getByText('已缓存，可离线使用', { exact: true }).waitFor();
  const otherTab = await context.newPage();
  await otherTab.goto(help);
  await otherTab.getByText('已缓存，可离线使用', { exact: true }).waitFor();
  const originalCaches = await page.evaluate(() => caches.keys());
  assert.equal(await readPdfMarker(page), false);

  await appendFile(join(deploy, pdfPath), updateMarker);
  const updatedWorker = await buildWorker();
  assert.ok(updatedWorker !== originalWorker, 'changes to PDF.js bytes must invalidate the cache');
  assert.equal(await buildWorker(), updatedWorker);

  const indexPath = join(deploy, 'index.html');
  const originalIndex = await readFile(indexPath, 'utf8');
  const entryPath = originalIndex.match(/src="\/assets\/(index-[^"]+\.js)"/)[1];
  const originalEntry = await readFile(join(deploy, 'assets', entryPath), 'utf8');
  const videoPath = originalEntry.match(/videoBackend-[\w-]+\.js/)[0];
  await rename(join(deploy, 'assets', videoPath), join(deploy, 'assets/videoBackend-next.js'));
  await rename(join(deploy, 'assets', entryPath), join(deploy, 'assets/index-next.js'));
  await writeFile(join(deploy, 'assets/index-next.js'), originalEntry.replaceAll(videoPath, 'videoBackend-next.js'));
  await writeFile(indexPath, originalIndex.replace(entryPath, 'index-next.js').replace('<html ', '<html data-release="next" '));
  const nextWorkerSource = await buildWorker();

  replacementIndex = originalIndex;
  assert.equal(await waitForUpdate(page), 'redundant');
  replacementIndex = undefined;

  failPdfDownload = true;
  assert.equal(await waitForUpdate(page), 'redundant');
  assert.deepEqual(await page.evaluate(() => caches.keys()), originalCaches);
  await context.setOffline(true);
  assert.equal(await readPdfMarker(page), false);

  await context.setOffline(false);
  failPdfDownload = false;
  requests.clear();
  assert.equal(await waitForUpdate(page), 'installed');
  assert.equal(requests.get(pdfPath), 1, 'Changed PDF.js is downloaded once');
  assert.equal(requests.get('/assets/index-next.js'), 1);
  assert.equal(requests.get('/assets/videoBackend-next.js'), 1);
  assert.equal(requests.has('/pdfjs/pdf.worker.min.mjs'), false, 'Unchanged PDF worker is copied from cache');
  assert.equal([...requests.keys()].some((path) => path.endsWith('.wasm')), false, 'Unchanged WASM never goes to the network');
  const updateNotice = '新版已下载。保存结果后，关闭所有工具箱标签页再重新打开即可更新。';
  await otherTab.getByText(updateNotice, { exact: true }).waitFor();
  await page.reload();
  await page.getByText(updateNotice, { exact: true }).waitFor();
  assert.equal(await page.locator('html').getAttribute('data-release'), null);

  await context.setOffline(true);
  assert.equal(await readPdfMarker(page), false);
  await page.evaluate(() => { location.hash = '/video/transcode'; });
  const videoChunk = page.waitForResponse((response) => new URL(response.url()).pathname === `/assets/${videoPath}`);
  await page.locator('input[type="file"]').setInputFiles('tests/fixtures/sample.mp4');
  await page.locator('dl.kv').waitFor();
  assert.ok((await videoChunk).fromServiceWorker());

  await page.close();
  assert.equal(await readPdfMarker(otherTab), false);
  const nextVersion = nextWorkerSource.match(/__MT_CACHE_VERSION__="([a-f\d]+)"/)[1];
  const workers = context.serviceWorkers();
  const versions = await Promise.all(workers.map((worker) => worker.evaluate(() => self.__MT_CACHE_VERSION__)));
  const nextWorker = workers[versions.indexOf(nextVersion)];
  assert.ok(nextWorker);
  const activated = nextWorker.evaluate(async () => {
    const deadline = Date.now() + 5_000;
    while (self.registration.active?.state !== 'activated' || self.registration.waiting) {
      if (Date.now() >= deadline) throw new Error('Updated worker did not activate');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  });
  await otherTab.close();
  await activated;
  const newTab = await context.newPage();
  await newTab.goto(help);
  await newTab.getByText('已缓存，可离线使用', { exact: true }).waitFor();
  assert.equal(await newTab.locator('html').getAttribute('data-release'), 'next');
  assert.equal(await readPdfMarker(newTab), true);
  const updatedCaches = await newTab.evaluate(() => caches.keys());
  assert.ok(originalCaches.every((cache) => !updatedCaches.includes(cache)));
  console.log('Open tabs keep the old app and lazy tools offline; the next visit sees the new release.');
} finally {
  await browser?.close();
  if (server.listening) await new Promise((resolve) => server.close(resolve));
  await rm(deploy, { recursive: true, force: true });
}
