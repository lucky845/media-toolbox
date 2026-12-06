// 文档结构化转换端到端：真实 Chromium 上传 docx → 结构化 → 下载中间产物。
// 走统一 Backend（getBackend().run），验证 Web 结构化路径没有因 Backend 重构而回归。
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';

const base = process.argv[2] ?? 'http://localhost:4173';
const fixture = process.argv[3] ?? 'tests/fixtures/sample.docx';

const browser = await chromium.launch();
const page = await browser.newPage({ acceptDownloads: true });

const errors = [];
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
page.on('console', (m) => {
  if (m.type() === 'error') errors.push(`console: ${m.text()}`);
});

// 第一次取消保存；下一次禁用 picker，以有下载事件的真实回退路径验证重试。
await page.addInitScript(() => {
  Object.defineProperty(globalThis, 'showSaveFilePicker', {
    value: async () => {
      Object.defineProperty(globalThis, 'showSaveFilePicker', { value: undefined, configurable: true });
      throw new DOMException('Save cancelled', 'AbortError');
    },
    configurable: true,
  });
  const readArrayBuffer = File.prototype.arrayBuffer;
  File.prototype.arrayBuffer = async function () {
    if (window.pauseDocxRead && this.name.endsWith('.docx')) {
      window.pauseDocxRead = false;
      await new Promise((resolve) => { window.releaseDocxRead = resolve; });
      throw new Error('Cancelled read failed after release');
    }
    return readArrayBuffer.call(this);
  };
  const BrowserWorker = Worker;
  globalThis.Worker = class extends BrowserWorker {
    constructor(url, options) {
      super(url, options);
      this.docx = options?.name === 'media-docx';
      if (this.docx) window.docxWorkers = (window.docxWorkers ?? 0) + 1;
    }
    postMessage(...args) {
      if (this.docx && window.pauseDocxWorker) {
        window.pauseDocxWorker = false;
        window.docxWorkerPaused = this;
        return;
      }
      return super.postMessage(...args);
    }
    terminate() {
      if (this === window.docxWorkerPaused) window.cancelledDocxWorker = true;
      super.terminate();
    }
  };
});

await page.goto(`${base}/#/documents`, { waitUntil: 'networkidle' });
await page.waitForSelector('.dropzone', { timeout: 20_000 });
await page.locator('input[type="file"]').setInputFiles(fixture);
await page.waitForSelector('.mono:has-text("sample.docx")', { timeout: 10_000 });

// 取消后显示未保存，不应出现下载或成功提示。
let downloads = 0;
page.on('download', () => downloads++);
await page.getByRole('button', { name: '开始结构化转换' }).click();
const notice = page.getByRole('status').filter({ hasText: '已取消保存' });
await notice.waitFor({ timeout: 40_000 });
const cancelled = await notice.innerText();
const cancelledOnly = downloads === 0 && cancelled.includes('文件未保存') && !cancelled.includes('已发起下载');

// 不重新转换，直接保存已生成的文件；真实 <a download> 下载中间 JSON。
const downloadPromise = page.waitForEvent('download', { timeout: 10_000 });
await page.getByRole('button', { name: '重新保存' }).click();
const download = await downloadPromise;
const name = download.suggestedFilename();
const success = page.getByRole('status').filter({ hasText: '已发起下载' });
await success.waitFor({ timeout: 10_000 });
const result = await success.innerText();

try {
  assert.ok(cancelledOnly);
  assert.match(name, /\.json$/);
  assert.match(result, /结构化结果已生成/);
  const paragraphs = JSON.parse(await readFile(await download.path(), 'utf8'));
  assert.ok(paragraphs.length > 0 && paragraphs.every(({ text, headingLevel }) => text && [0, 1].includes(headingLevel)));
  assert.equal(await page.evaluate(() => window.docxWorkers), 1, 'Parsing uses a dedicated Worker');
  assert.equal(await notice.count(), 0);
  await page.getByRole('link', { name: '任务中心' }).click();
  await page.getByRole('heading', { name: '已完成 · 1 项' }).waitFor();
  assert.equal(await page.getByRole('button', { name: '保存', exact: true }).count(), 0);
  await page.getByRole('button', { name: '清除已完成' }).click();
  await page.getByRole('heading', { name: '队列中暂无任务' }).waitFor();

  await page.goto(`${base}/#/documents`);
  await page.locator('input[type="file"]').setInputFiles(fixture);
  await page.evaluate(() => { window.pauseDocxRead = true; });
  await page.getByRole('button', { name: '开始结构化转换' }).click();
  await page.waitForFunction(() => typeof window.releaseDocxRead === 'function');
  await page.getByRole('link', { name: '任务中心' }).click();
  const task = page.locator('.task');
  await page.evaluate(() => { window.pauseDocxWorker = true; });
  await task.getByRole('button', { name: '取消', exact: true }).click();
  await task.getByText(/已取消/).waitFor({ timeout: 5_000 });
  await task.getByRole('button', { name: '重试', exact: true }).click();
  await page.waitForFunction(() => Boolean(window.docxWorkerPaused));
  await task.getByRole('button', { name: '取消', exact: true }).click();
  await task.getByText(/已取消/).waitFor({ timeout: 5_000 });
  assert.equal(await page.evaluate(() => window.cancelledDocxWorker), true);
  await task.getByRole('button', { name: /^重试/ }).click();
  await task.getByRole('button', { name: '保存', exact: true }).waitFor({ timeout: 5_000 });
  await page.evaluate(() => window.releaseDocxRead());
  await task.getByText(/待保存/).waitFor();
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ pass: true, name, cancelled, result }, null, 2));
} finally {
  await browser.close();
}
