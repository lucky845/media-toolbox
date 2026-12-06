// PDF→图片渲染端到端测试（真实 Chromium）：
// 校验预览资源回收、按选页导出，以及缩小后的长图保留末页和页间空隙。
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { pdfFromObjects, tallPdf } from '../fixtures/pdf.mjs';

const base = process.argv[2] ?? 'http://localhost:4173';
const fixture = process.argv[3] ?? 'tests/fixtures/sample.pdf';

const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL });
const page = await browser.newPage({ acceptDownloads: true, viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });

const errors = [];
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
page.on('console', (m) => {
  if (m.type() === 'error') errors.push(`console: ${m.text()}`);
});

await page.goto(`${base}/#/pdf`, { waitUntil: 'networkidle' });
await page.waitForSelector('.dropzone', { timeout: 20_000 });
await page.locator('input[type="file"]').setInputFiles(fixture);
await page.waitForSelector('dl.kv', { timeout: 30_000 });

// 切到渲染页
await page.getByRole('link', { name: '渲染图片' }).click();
await page.waitForSelector('h2:has-text("页面预览与图片导出")', { timeout: 20_000 });

// 等待第一页画布画出真实像素（width>0 + canvas 非全白）
await page.waitForFunction(() => {
  const canvas = document.querySelector('canvas[data-page], [data-page] canvas');
  // 默认空 canvas 是 300×150，必须大于它才算真正渲染过
  if (!canvas || canvas.width <= 300 || canvas.height <= 150) return false;
  const ctx = canvas.getContext('2d');
  if (!ctx) return false;
  const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
  for (let i = 0; i < data.length; i += 4) {
    if (data[i] !== 255 || data[i + 1] !== 255 || data[i + 2] !== 255) return true;
  }
  return false;
}, null, { timeout: 60_000 });

const canvasInfo = await page.evaluate(() => {
  const canvas = document.querySelector('[data-page] canvas');
  return canvas ? { width: canvas.width, height: canvas.height } : { width: 0, height: 0 };
});

// 导出 PNG（默认范围 1-3，默认 longImage=false → 逐页输出多个文件）
const dlPromise = page.waitForEvent('download', { timeout: 60_000 });
const exportWorkerClosed = waitForExportWorkerClose(page);
await page.getByRole('button', { name: /导出为图片/ }).click();
const download = await dlPromise;
const downloadName = download.suggestedFilename();

try {
  assert.match(downloadName, /page-\d+\.png$/);
  const singlePage = await readFile(await download.path());
  assert.equal(singlePage.toString('ascii', 12, 16), 'IHDR');
  assert.ok(singlePage.readUInt32BE(16) > 0 && singlePage.readUInt32BE(20) > 0);
  await exportWorkerClosed;

  const pageCount = 12;
  const previewWorker = () => {
    const workers = page.workers().filter((worker) => worker.url().startsWith('blob:'));
    assert.equal(workers.length, 1, 'one pdf.js worker for the active preview');
    return workers[0];
  };
  const previousWorkerClosed = previewWorker().waitForEvent('close');
  await page.locator('input[type="file"]').setInputFiles({
    name: 'tall.pdf', mimeType: 'application/pdf', buffer: tallPdf(pageCount),
  });
  await previousWorkerClosed;
  let preview = await waitForPreview(page, 1, [255, 0, 0]);
  assert.ok(preview.width <= Math.ceil(preview.displayWidth * preview.dpr));
  const worker = previewWorker();

  await page.locator(`[data-page="${pageCount}"]`).evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await waitForPreview(page, pageCount, [0, 0, 255]);
  assert.equal(await page.locator('[data-page="1"] canvas').evaluate((canvas) => canvas.width), 0);
  await page.locator('[data-page="1"]').evaluate((el) => el.scrollIntoView({ block: 'start' }));
  await waitForPreview(page, 1, [255, 0, 0]);
  assert.equal(await page.locator(`[data-page="${pageCount}"] canvas`).evaluate((canvas) => canvas.width), 0);

  await page.getByLabel('DPI').selectOption('72');
  preview = await waitForPreview(page, 1, [255, 0, 0], 720);
  assert.ok(preview.width <= 720);
  assert.equal(previewWorker(), worker);
  await page.getByLabel('DPI').selectOption('120');
  await page.waitForFunction(() => document.querySelector('[data-page="1"] canvas')?.width > 720);
  const widePreview = await waitForPreview(page, 1, [255, 0, 0]);
  const viewport = page.viewportSize();
  await page.setViewportSize({ ...viewport, width: 800 });
  await waitForPreview(page, 1, [255, 0, 0], widePreview.width - 1);
  assert.equal(previewWorker(), worker);
  await page.setViewportSize(viewport);
  await page.getByLabel('导出范围').fill(`1-${pageCount}`);
  await page.getByLabel('拼成长图').check();
  const longDownload = page.waitForEvent('download', { timeout: 60_000 });
  const longExportWorkerClosed = waitForExportWorkerClose(page);
  await page.getByRole('button', { name: '导出为图片' }).click();
  const longImage = await longDownload;
  assert.equal(longImage.suggestedFilename(), `pages-1-${pageCount}-long.png`);
  const png = await readFile(await longImage.path());
  const { width, height, pixels } = await page.evaluate(async (base64) => {
    const blob = await (await fetch(`data:image/png;base64,${base64}`)).blob();
    const image = await createImageBitmap(blob);
    try {
      const { width, height } = image;
      const canvas = new OffscreenCanvas(4, 1);
      const ctx = canvas.getContext('2d');
      const points = [[10, 10], [10, 1362], [10, height - 10], [width - 10, height - 10]];
      for (const [index, [x, y]] of points.entries()) ctx.drawImage(image, x, y, 1, 1, index, 0, 1, 1);
      return { width, height, pixels: Array.from(ctx.getImageData(0, 0, 4, 1).data) };
    } finally {
      image.close();
    }
  }, png.toString('base64'));
  assert.deepEqual({ width, height }, { width: 863, height: 16_384 });
  assert.deepEqual(pixels, [255, 0, 0, 255, 255, 255, 255, 255, 0, 0, 255, 255, 255, 255, 255, 255]);
  await longExportWorkerClosed;
  const workerClosed = worker.waitForEvent('close');
  await page.getByRole('link', { name: '旋转', exact: true }).click();
  await workerClosed;
  assert.equal(page.workers().filter((worker) => worker.url().startsWith('blob:')).length, 0);
  assert.deepEqual(errors, []);
  await verifyInFlightPreview(browser);
  await verifyCancelWhileOpeningPdf(browser);
  await verifyBatchPageSelection(browser);
  await verifyPartialSaveFailure(browser);
  await verifyDirectoryExport(browser);
  await verifyStandardFontOffline(browser);
  console.log(JSON.stringify({ canvasInfo, downloadName, longImage: { width, height } }, null, 2));
} finally {
  await browser.close();
}

// Downloads can start while pdf.js is still tearing down the export's document.
async function waitForExportWorkerClose(page) {
  const worker = await page.waitForEvent('worker', (worker) => worker.url().startsWith('blob:'));
  await worker.waitForEvent('close');
}

async function verifyInFlightPreview(browser) {
  const page = await browser.newPage();
  try {
    await page.addInitScript(() => {
      const probe = { allocations: 0 };
      window.previewProbe = probe;
      const NativeObserver = window.IntersectionObserver;
      window.IntersectionObserver = class {
        targets = [];

        constructor(callback, options) {
          if (options?.rootMargin !== '300px 0px') return new NativeObserver(callback, options);
          probe.notify = (pages) => callback(this.targets.map((target) => ({
            target, isIntersecting: pages.includes(Number(target.dataset.page)),
          })));
        }

        observe(target) { this.targets.push(target); }
        disconnect() { this.targets = []; }
      };
      const getContext = OffscreenCanvas.prototype.getContext;
      OffscreenCanvas.prototype.getContext = function(type, attributes) {
        // pdf.js also creates internal canvases with an explicit readback option.
        if (type === '2d' && attributes?.alpha === false && attributes.willReadFrequently === undefined) {
          probe.allocations++;
        }
        return getContext.call(this, type, attributes);
      };
      const postMessage = Worker.prototype.postMessage;
      Worker.prototype.postMessage = function(...args) {
        const [message] = args;
        if (message?.action === 'GetOperatorList' && message.data?.pageIndex === 0 && !probe.release) {
          probe.release = () => postMessage.apply(this, args);
          return;
        }
        if (message?.action === 'GetPage' && message.data?.pageIndex === 2) {
          probe.thirdPagePaused = true;
          return;
        }
        return postMessage.apply(this, args);
      };
    });
    await page.goto(`${base}/#/pdf`);
    await page.getByRole('link', { name: '渲染图片', exact: true }).click();
    await page.locator('input[type="file"]').setInputFiles({
      name: 'in-flight.pdf', mimeType: 'application/pdf', buffer: tallPdf(3),
    });
    await page.waitForFunction(() => window.previewProbe.notify && document.querySelectorAll('[data-page]').length === 3);
    await page.evaluate(() => window.previewProbe.notify([1]));
    await page.waitForFunction(() => Boolean(window.previewProbe.release));
    assert.equal(await page.evaluate(() => window.previewProbe.allocations), 1);

    // Page 2 enters while page 1 waits for the real PDF worker's operator list.
    await page.evaluate(async () => {
      window.previewProbe.notify([1, 2]);
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      window.previewProbe.release();
    });
    await waitForPreview(page, 1, [255, 0, 0]);
    await waitForPreview(page, 2, [255, 0, 0]);
    assert.equal(await page.evaluate(() => window.previewProbe.allocations), 2, 'each visible page allocates one render canvas');

    await page.evaluate(() => window.previewProbe.notify([3]));
    await page.waitForFunction(() => window.previewProbe.thirdPagePaused);
    assert.equal(await page.locator('[data-page="2"] canvas').evaluate((canvas) => canvas.width), 0);
    await page.evaluate(() => window.previewProbe.notify([2]));
    await waitForPreview(page, 2, [255, 0, 0]);
  } finally {
    await page.close();
  }
}

async function verifyCancelWhileOpeningPdf(browser) {
  const page = await browser.newPage({ acceptDownloads: true });
  try {
    await page.addInitScript(() => {
      Object.defineProperty(window, 'showSaveFilePicker', { value: undefined });
      const postMessage = Worker.prototype.postMessage;
      Worker.prototype.postMessage = function (...args) {
        if (window.pausePdfOpen && args[0]?.action === 'Ready') {
          // The PDF worker has set up its document, but hasn't been told to parse it yet.
          window.pausePdfOpen = false;
          window.pdfOpenPaused = true;
          return;
        }
        return postMessage.apply(this, args);
      };
    });
    await page.goto(`${base}/#/pdf`);
    await page.getByRole('link', { name: '渲染图片', exact: true }).click();
    await page.locator('input[type="file"]').setInputFiles({
      name: 'cancel-open.pdf', mimeType: 'application/pdf', buffer: tallPdf(1),
    });
    await waitForPreview(page, 1, [0, 0, 255]);
    await page.evaluate(() => { window.pausePdfOpen = true; });
    const exportStarted = page.waitForEvent('worker', { predicate: (worker) => worker.url().startsWith('blob:') });
    await page.getByRole('button', { name: '导出为图片', exact: true }).click();
    const worker = await exportStarted;
    await page.waitForFunction(() => window.pdfOpenPaused);
    const workerClosed = worker.waitForEvent('close', { timeout: 5_000 });
    await page.getByRole('link', { name: '任务中心' }).click();
    const task = page.locator('.task', { hasText: 'cancel-open.pdf' });
    await task.getByRole('button', { name: '取消', exact: true }).click();
    await Promise.all([workerClosed, task.getByText(/已取消/).waitFor({ timeout: 5_000 })]);

    await task.getByRole('button', { name: '重试', exact: true }).click();
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      task.getByRole('button', { name: '保存', exact: true }).click(),
    ]);
    const png = await readFile(await download.path());
    assert.equal(png.toString('ascii', 12, 16), 'IHDR');
    console.log('PDF export cancelled during document loading, released the worker, and downloaded after retry.');
  } finally {
    await page.close();
  }
}

async function verifyBatchPageSelection(browser) {
  const page = await browser.newPage({ acceptDownloads: true });
  try {
    await page.addInitScript(() => {
      Object.defineProperty(window, 'showSaveFilePicker', { value: undefined });
    });
    const downloads = [];
    page.on('download', (download) => downloads.push(download.suggestedFilename()));
    await page.goto(`${base}/#/pdf`);
    await page.getByRole('link', { name: '渲染图片', exact: true }).click();
    await page.locator('input[type="file"][multiple]').setInputFiles([
      { name: 'long.pdf', mimeType: 'application/pdf', buffer: tallPdf(5) },
      { name: 'short.pdf', mimeType: 'application/pdf', buffer: tallPdf(2) },
    ]);
    await page.getByRole('textbox', { name: '导出范围' }).fill('5, 3-4, 4-6, 7-9');
    await page.getByRole('button', { name: '批量导出 2 份 PDF', exact: true }).click();
    const notice = page.getByText(/^已发起下载 .* 张图片/);
    await notice.waitFor();
    assert.match(await notice.innerText(), /^已发起下载 3 \/ 3 张图片。short\.pdf：页码范围内没有页面$/);
    assert.deepEqual(downloads, ['long-1-page-003.png', 'long-1-page-004.png', 'long-1-page-005.png']);
  } finally {
    await page.close();
  }
}

async function verifyPartialSaveFailure(browser) {
  const page = await browser.newPage({ acceptDownloads: true });
  try {
    await page.addInitScript(() => {
      Object.defineProperty(window, 'showSaveFilePicker', { value: undefined });
      const createObjectURL = URL.createObjectURL;
      let downloads = 0;
      URL.createObjectURL = (blob) => {
        if (blob.type === 'application/octet-stream' && ++downloads === 2) throw new Error('模拟保存失败');
        return createObjectURL(blob);
      };
    });
    const filenames = [];
    page.on('download', (download) => filenames.push(download.suggestedFilename()));
    await page.goto(`${base}/#/pdf`);
    await page.getByRole('link', { name: '渲染图片', exact: true }).click();
    await page.locator('input[type="file"]').setInputFiles({
      name: 'partial-save.pdf', mimeType: 'application/pdf', buffer: tallPdf(3),
    });
    await Promise.all([
      page.waitForEvent('download', { predicate: (download) => download.suggestedFilename() === 'page-003.png' }),
      page.getByRole('button', { name: '导出为图片', exact: true }).click(),
    ]);
    const notice = page.getByText(/^已发起下载 2 \/ 3 张图片/);
    assert.match(await notice.innerText(), /page-002\.png：模拟保存失败。未保存的图片可在任务中心重新保存/);
    assert.deepEqual(filenames, ['page-001.png', 'page-003.png']);

    await page.getByRole('link', { name: '任务中心' }).click();
    const task = page.locator('.task', { hasText: 'partial-save.pdf' });
    const save = task.getByRole('button', { name: '保存 page-002.png', exact: true });
    await save.waitFor();
    assert.equal(await task.getByRole('button', { name: /^保存 / }).count(), 1);
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      save.click(),
    ]);
    assert.equal(download.suggestedFilename(), 'page-002.png');
    const png = await readFile(await download.path());
    assert.equal(png.toString('ascii', 12, 16), 'IHDR');
  } finally {
    await page.close();
  }
}

async function verifyDirectoryExport(browser) {
  const page = await browser.newPage({ acceptDownloads: true });
  try {
    await page.addInitScript(() => {
      window.directoryPicks = 0;
      window.showDirectoryPicker = async ({ mode }) => {
        if (mode !== 'readwrite' || !navigator.userActivation.isActive) throw new Error('选择目录需要用户手势');
        const attempt = ++window.directoryPicks;
        if (attempt === 1) throw new DOMException('Picker dismissed', 'AbortError');
        const directory = await navigator.storage.getDirectory();
        return {
          getFileHandle(name, options) {
            if (attempt === 2 && options?.create && /page-00[23]\.png$/.test(name)) {
              throw new Error('模拟写入失败');
            }
            return directory.getFileHandle(name, options);
          },
        };
      };
    });
    const downloads = [];
    page.on('download', (download) => downloads.push(download.suggestedFilename()));
    await page.goto(`${base}/#/pdf`);
    await page.getByRole('link', { name: '渲染图片', exact: true }).click();
    await page.locator('input[type="file"]').setInputFiles({
      name: 'directory.pdf', mimeType: 'application/pdf', buffer: tallPdf(3),
    });
    await page.evaluate(async () => {
      const directory = await navigator.storage.getDirectory();
      const handle = await directory.getFileHandle('page-001.png', { create: true });
      const stream = await handle.createWritable();
      await stream.write('original');
      await stream.close();
    });
    const exportButton = page.getByRole('button', { name: '导出到目录', exact: true });
    await exportButton.click();
    await page.waitForFunction(() => window.directoryPicks === 1);
    await page.getByRole('link', { name: '任务中心', exact: true }).click();
    await page.getByRole('heading', { name: '队列中暂无任务' }).waitFor();
    await page.getByRole('link', { name: '渲染图片', exact: true }).click();
    await page.locator('input[type="file"]').setInputFiles({
      name: 'directory.pdf', mimeType: 'application/pdf', buffer: tallPdf(3),
    });
    await exportButton.click();
    const partial = page.getByText(/^已保存 1 \/ 3 张图片/);
    assert.match(await partial.innerText(), /page-002\.png：模拟写入失败；page-003\.png：模拟写入失败/);
    assert.equal(await page.evaluate(() => window.directoryPicks), 2);

    await page.getByRole('link', { name: '任务中心', exact: true }).click();
    await page.getByText('page-001-1.png', { exact: true }).waitFor();
    await page.getByRole('button', { name: '保存 2 个文件到目录', exact: true }).click();
    await page.getByRole('status').filter({ hasText: '已保存 2 / 2 个文件' }).waitFor();
    assert.equal(await page.evaluate(() => window.directoryPicks), 3);
    assert.deepEqual(downloads, []);
    const files = await page.evaluate(async () => {
      const directory = await navigator.storage.getDirectory();
      const original = await (await directory.getFileHandle('page-001.png')).getFile();
      const signatures = await Promise.all(['page-001-1.png', 'page-002.png', 'page-003.png'].map(async (name) => {
        const file = await (await directory.getFileHandle(name)).getFile();
        return Array.from(new Uint8Array(await file.slice(0, 4).arrayBuffer()));
      }));
      return { original: await original.text(), signatures };
    });
    assert.deepEqual(files, { original: 'original', signatures: Array.from({ length: 3 }, () => [137, 80, 78, 71]) });
  } finally {
    await page.close();
  }
}

async function verifyStandardFontOffline(browser) {
  const page = await browser.newPage({ acceptDownloads: true });
  try {
    await page.goto(`${base}/#/pdf`);
    await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
    await page.context().setOffline(true);
    await page.reload();
    await page.getByRole('link', { name: '渲染图片', exact: true }).click();

    const stream = 'BT /F1 64 Tf 20 80 Td (ABC) Tj ET\n';
    const font = page.waitForResponse((response) => response.url().endsWith('/standard_fonts/FoxitSymbol.pfb'), {
      timeout: 8_000,
    });
    await page.locator('input[type="file"]').setInputFiles({
      name: 'standard-font.pdf', mimeType: 'application/pdf', buffer: pdfFromObjects([
        '<< /Type /Catalog /Pages 2 0 R >>',
        '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 220 160] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
        '<< /Type /Font /Subtype /Type1 /BaseFont /Symbol >>',
        `<< /Length ${stream.length} >>\nstream\n${stream}endstream`,
      ]),
    });
    const response = await font;
    assert.ok(response.ok() && response.fromServiceWorker());
    await page.waitForFunction(() => {
      const canvas = document.querySelector('[data-page="1"] canvas');
      if (!canvas?.width) return false;
      const { data } = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
      return data.some((value, index) => index % 4 === 0 && value < 128);
    });

    await page.evaluate(() => {
      const convertToBlob = OffscreenCanvas.prototype.convertToBlob;
      OffscreenCanvas.prototype.convertToBlob = function (options) {
        return convertToBlob.call(this, options?.type === 'image/webp' ? { type: 'image/png' } : options);
      };
    });
    await page.getByLabel('格式').selectOption('webp');
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: '导出为图片', exact: true }).click(),
    ]);
    assert.equal(download.suggestedFilename(), 'page-001.png');
    const png = await readFile(await download.path());
    assert.equal(png.toString('ascii', 12, 16), 'IHDR');
  } finally {
    await page.close();
  }
}

async function waitForPreview(page, number, rgb, maxWidth = Infinity) {
  await page.waitForFunction(({ number, rgb, maxWidth }) => {
    const canvas = document.querySelector(`[data-page="${number}"] canvas`);
    if (!canvas?.width || canvas.width > maxWidth) return false;
    const [r, g, b] = canvas.getContext('2d').getImageData(10, 10, 1, 1).data;
    return r === rgb[0] && g === rgb[1] && b === rgb[2];
  }, { number, rgb, maxWidth });
  return page.locator(`[data-page="${number}"] canvas`).evaluate((canvas) => ({
    width: canvas.width, displayWidth: canvas.clientWidth, dpr: window.devicePixelRatio,
  }));
}
