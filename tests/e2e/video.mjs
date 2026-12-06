// Web 视频转码端到端测试：真实 Chromium 上传 MP4 → 探测 → WebCodecs 转码 → 下载。
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';

const base = process.argv[2] ?? 'http://localhost:4173';
const fixture = process.argv[3] ?? 'tests/fixtures/sample.mp4';

const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL });
const page = await browser.newPage({ acceptDownloads: true, serviceWorkers: 'block' });

const errors = [];
let videoChunkRequests = 0;
page.on('request', (request) => {
  if (/\/assets\/videoBackend-[^/]+\.js$/.test(new URL(request.url()).pathname)) videoChunkRequests++;
});
page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
page.on('console', (m) => {
  if (m.type() === 'error') errors.push(`console: ${m.text()}`);
});

// 无头浏览器里 FSA 选择器无法交互；强制走 <a download> 以便断言下载事件。
await page.addInitScript(() => {
  Object.defineProperty(globalThis, 'showSaveFilePicker', { value: undefined, configurable: true });
  const slice = File.prototype.slice;
  const arrayBuffer = File.prototype.arrayBuffer;
  window.fullVideoReads = 0;
  File.prototype.arrayBuffer = function () {
    if (this.name.endsWith('.mp4')) window.fullVideoReads++;
    return arrayBuffer.call(this);
  };
  window.oldVideoChunks = 0;
  File.prototype.slice = function (...args) {
    const chunk = slice.apply(this, args);
    if (this.name === 'slow-video.mp4' && ++window.oldVideoChunks === 1) {
      const read = chunk.arrayBuffer.bind(chunk);
      chunk.arrayBuffer = async () => {
        const bytes = await read();
        await new Promise((resolve) => { window.releaseSlowVideoProbe = resolve; });
        return bytes;
      };
    }
    return chunk;
  };
});

await page.goto(base, { waitUntil: 'networkidle' });
await page.waitForSelector('.dropzone:not([disabled])', { timeout: 20_000 });
assert.equal(videoChunkRequests, 0, '图片首页不应加载视频容器模块');
await page.getByRole('button', { name: '视频', exact: true }).filter({ visible: true }).click();
await page.getByRole('link', { name: '转码', exact: true }).click();
await page.getByRole('button', { name: '开始转码', exact: true }).waitFor();
assert.equal(videoChunkRequests, 0, '打开视频页时应等待用户选择文件');

// Playwright intercepts the dialog, so simulate the browser's cancel event without a window focus event.
const picker = page.getByRole('button', { name: '选择文件', exact: true });
const cancelledChooser = page.waitForEvent('filechooser');
await picker.click();
const cancelledInput = (await cancelledChooser).element();
const cancelled = await cancelledInput.evaluate((input) => {
  input.dispatchEvent(new Event('cancel', { bubbles: true }));
  return !input.isConnected;
});
assert.equal(cancelled, true, '取消选档后应清理临时文件输入框');

// Hold the earlier file's metadata read until a valid replacement has finished probing.
await page.locator('input[type="file"]').setInputFiles({
  name: 'slow-video.mp4', mimeType: 'video/mp4', buffer: await readFile(fixture),
});
await page.waitForFunction(() => window.releaseSlowVideoProbe);
assert.equal(await picker.isEnabled(), true, '探测期间应允许重新选择文件');

const nextChooser = page.waitForEvent('filechooser');
await picker.click();
await (await nextChooser).setFiles(fixture);
const source = page.locator('.card').filter({ has: page.getByRole('heading', { name: '源文件', exact: true }) });
const sourceMeta = source.locator('dl.kv');
await sourceMeta.waitFor({ timeout: 30_000 });
assert.equal(videoChunkRequests, 1, '选择视频时应按需加载一次容器模块');
const meta = (await sourceMeta.innerText()).replace(/\n+/g, ' | ');
await page.evaluate(async () => {
  window.releaseSlowVideoProbe();
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
});
assert.equal(await page.getByText('MP4 解析失败', { exact: true }).count(), 0, '旧探测错误不能覆盖新文件状态');
assert.equal(await page.evaluate(() => window.oldVideoChunks), 1, '替换文件后不继续读取旧视频的下一块');
assert.equal(await sourceMeta.isVisible(), true);

// 在任务中心暂停后返回视频页，排队时就应能取消，无需等转码进度。
const pauseQueue = async () => {
  await page.getByRole('link', { name: '任务中心' }).click();
  await page.getByRole('button', { name: '暂停队列（不取新任务）', exact: true }).click();
  await page.evaluate(() => history.back());
  await page.locator('input[type="file"]').setInputFiles(fixture);
};
await pauseQueue();
const runBtn = page.getByRole('button', { name: '开始转码', exact: true });
await runBtn.click();
await page.getByText('已排队：队列已暂停', { exact: true }).waitFor({ timeout: 5_000 });
await page.getByRole('button', { name: '取消', exact: true }).click();
await page.getByText('任务已取消', { exact: true }).waitFor();

// 再次提交，从视频原页恢复队列，等待正常下载。
await runBtn.click();
await page.getByText('已排队：队列已暂停', { exact: true }).waitFor({ timeout: 5_000 });
const downloadPromise = page.waitForEvent('download', { timeout: 60_000 });
await page.getByRole('button', { name: '继续队列', exact: true }).click();
const download = await downloadPromise;
const downloadName = download.suggestedFilename();
assert.equal(await page.evaluate(() => window.fullVideoReads), 0, 'Probing and transcoding should use file slices');

// 等结果提示（成功文案）
await page.waitForSelector('.hint:has-text("已生成")', { timeout: 20_000 }).catch(() => {});
const result = await page.locator('.hint').allInnerTexts();
const resultText = result.filter((t) => t.includes('已生成')).join(' | ');

await page.getByRole('link', { name: '任务中心' }).click();
await page.getByRole('heading', { name: '已完成 · 2 项' }).waitFor();
assert.equal(await page.getByRole('button', { name: '保存', exact: true }).count(), 0);
await page.getByRole('button', { name: '清除已完成' }).click();
await page.getByRole('heading', { name: '队列中暂无任务' }).waitFor();

const pass =
  errors.length === 0 &&
  /avc|h\.264|avc1/i.test(meta) &&
  /^video-\d+\.mp4$/.test(downloadName) &&
  resultText.includes('已生成');

console.log(JSON.stringify({ pass, meta, downloadName, resultText, errors }, null, 2));
await browser.close();
process.exit(pass ? 0 : 1);
