import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium, firefox, webkit } from 'playwright';

const base = process.argv[2] ?? 'http://localhost:4173';
const engine = process.env.PLAYWRIGHT_BROWSER ?? 'chromium';
const engines = { chromium, firefox, webkit };
assert.ok(Object.hasOwn(engines, engine), `Unsupported Playwright browser: ${engine}`);

const browser = await engines[engine].launch();
const context = await browser.newContext({ acceptDownloads: true });
const page = await context.newPage();
page.setDefaultTimeout(20_000);
const errors = [];
const externalRequests = [];
page.on('pageerror', (error) => errors.push(error.message));
context.on('request', (request) => {
  const url = new URL(request.url());
  if (/^https?:$/.test(url.protocol) && url.origin !== new URL(base).origin) externalRequests.push(url.origin);
});
await page.addInitScript(() => {
  Object.defineProperty(globalThis, 'showSaveFilePicker', { value: undefined, configurable: true });
});

async function choose(fixture) {
  await page.locator('input[type=file]').setInputFiles(`tests/fixtures/${fixture}`);
}

async function download(button, name) {
  const [file] = await Promise.all([page.waitForEvent('download'), button.click()]);
  assert.match(file.suggestedFilename(), name);
  return readFile(await file.path());
}

try {
  await page.goto(`${base}/#/help`);
  await page.getByText('已缓存，可离线使用', { exact: true }).waitFor();
  await context.setOffline(true);
  await page.reload();
  await page.getByText('已缓存，可离线使用', { exact: true }).waitFor();
  assert.equal(await page.evaluate(async () => {
    try {
      await fetch('/api/compatibility-network-probe', { cache: 'no-store' });
      return false;
    } catch {
      return true;
    }
  }), true, 'The network must actually be offline');

  await page.goto(`${base}/#/image`);
  await choose('gradient.png');
  await page.locator('.source-details').waitFor();
  await page.getByRole('combobox', { name: '格式', exact: true }).selectOption('png');
  await page.getByRole('button', { name: '开始处理', exact: true }).click();
  const image = page.locator('.task.succeeded');
  await image.getByText(/待保存/).waitFor();
  const png = await download(image.getByRole('button', { name: '保存', exact: true }), /\.png$/);
  assert.equal(png.toString('ascii', 12, 16), 'IHDR');
  await image.getByText(/已发起下载/).waitFor();

  await page.goto(`${base}/#/pdf/render`);
  await choose('sample.pdf');
  await page.getByRole('heading', { name: '页面预览与图片导出' }).waitFor();
  await page.waitForFunction(() => {
    const canvas = document.querySelector('[data-page="1"] canvas');
    const pixels = canvas?.width && canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
    return pixels && pixels.some((value, index) => index % 4 !== 3 && value < 255);
  });
  await page.getByLabel('导出范围').fill('1');
  const rendered = await download(page.getByRole('button', { name: '导出为图片', exact: true }), /^page-001\.png$/);
  assert.equal(rendered.toString('ascii', 12, 16), 'IHDR');

  await page.goto(`${base}/#/documents`);
  await choose('sample.docx');
  const structured = await download(page.getByRole('button', { name: '开始结构化转换' }), /^structured\.json$/);
  assert.ok(JSON.parse(structured.toString()).some(({ text }) => typeof text === 'string' && text.length));

  await page.goto(`${base}/#/video/transcode`);
  await choose('sample.mp4');
  await page.getByText('320 × 240', { exact: true }).waitFor();
  const codecNames = (await page.locator('.card').filter({ has: page.getByRole('heading', { name: '探测到的编解码器' }) })
    .locator('dd').allTextContents()).slice(0, 3);
  const [videoEngine, decoders, encoders] = codecNames;
  let video = `MP4 探测，${videoEngine}（${decoders} → ${encoders}）`;
  if (decoders?.includes('avc1') && encoders?.includes('avc1')) {
    const mp4 = await download(page.getByRole('button', { name: '开始转码', exact: true }), /\.mp4$/);
    assert.equal(mp4.toString('ascii', 4, 8), 'ftyp');
    video = 'MP4 转码与下载';
  } else if (decoders?.includes('avc1') && /vp09|vp8/.test(encoders ?? '')) {
    await page.getByLabel('输出容器').selectOption('webm');
    const webm = await download(page.getByRole('button', { name: '开始转码', exact: true }), /\.webm$/);
    assert.equal(webm.readUInt32BE(0), 0x1a45dfa3);
    video = 'WebM 转码与下载';
  }

  assert.deepEqual(errors, []);
  assert.deepEqual(externalRequests, []);
  console.log(`${process.platform} ${engine} ${browser.version()}：离线 PNG、PDF 预览与导出、DOCX 结构化、${video}`);
} catch (error) {
  console.error(await page.locator('main').innerText().catch(() => ''), { errors, externalRequests });
  throw error;
} finally {
  await browser.close();
}
