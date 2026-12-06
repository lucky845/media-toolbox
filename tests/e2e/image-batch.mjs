import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';

const base = process.argv[2] ?? 'http://localhost:4173';
const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL });
try {
  const page = await browser.newPage();
  page.on('dialog', (dialog) => dialog.accept());
  // Exercise the download fallback without opening a native save dialog.
  await page.addInitScript(() => {
    Object.defineProperty(window, 'showSaveFilePicker', { value: undefined });
    const readArrayBuffer = File.prototype.arrayBuffer;
    const delayedProbe = new Promise((resolve) => { window.releaseDelayedImageProbe = resolve; });
    const delayedProcessingRead = new Promise((resolve) => { window.releaseProcessingRead = resolve; });
    let cancellableFileReads = 0;
    window.canvasImageReads = 0;
    window.batchImageReads = {};
    window.cancelledRunsPosted = 0;
    File.prototype.arrayBuffer = async function () {
      if (this.name === 'canvas-second.png') window.canvasImageReads++;
      if (this.name.startsWith('batch-')) {
        window.batchImageReads[this.name] = (window.batchImageReads[this.name] ?? 0) + 1;
      }
      if (this.name === 'slow-oversized.png') {
        window.delayedImageProbeStarted = true;
        await delayedProbe;
      }
      if (this.name === 'cancel-read.png' && ++cancellableFileReads === 2) {
        window.processingReadStarted = true;
        await delayedProcessingRead;
        const bytes = await readArrayBuffer.call(this);
        window.processingReadFinished = true;
        return bytes;
      }
      return readArrayBuffer.call(this);
    };
    const postMessage = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (message, ...args) {
      if (message?.type === 'run' && message.inputName === 'cancel-read.png') window.cancelledRunsPosted++;
      return postMessage.call(this, message, ...args);
    };
  });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${base}/#/image`);
  const source = await readFile(new URL('../fixtures/gradient.png', import.meta.url));
  const input = page.locator('input[type=file]');
  await input.setInputFiles([
    { name: 'broken.png', mimeType: 'image/png', buffer: Buffer.from('broken') },
    { name: 'second.png', mimeType: 'image/png', buffer: source },
    { name: 'third.png', mimeType: 'image/png', buffer: source },
  ]);
  const run = page.getByRole('button', { name: '批量处理 3 张' });
  await run.waitFor();
  assert.equal(await page.locator('.task').count(), 0);
  await page.getByLabel(/滤镜预设/).selectOption('grayscale');
  await page.getByRole('combobox', { name: /^旋转/ }).selectOption('cw90');
  const crop = page.getByRole('checkbox', { name: /启用裁剪/ });
  await crop.check();
  await page.getByRole('slider', { name: /^w\b/ }).fill('80');
  const format = page.getByRole('combobox', { name: '格式', exact: true });
  await format.selectOption('qoi');
  await run.click();
  await page.getByText('broken.png：无法读取图片尺寸，已跳过。', { exact: true }).waitFor();
  await page.waitForFunction(() => document.querySelectorAll('.task.succeeded').length === 2);
  assert.equal(await page.locator('.task').filter({ hasText: 'broken.png' }).count(), 0);

  async function download(task, extension) {
    const [file] = await Promise.all([
      page.waitForEvent('download'),
      task.getByRole('button', { name: '保存', exact: true }).click(),
    ]);
    assert.equal(file.suggestedFilename().split('.').pop(), extension);
    return readFile(await file.path());
  }

  const qoi = await download(page.locator('.task.succeeded').first(), 'qoi');
  assert.equal(qoi.toString('ascii', 0, 4), 'qoif');
  assert.equal(qoi.readUInt32BE(4), 300);
  assert.equal(qoi.readUInt32BE(8), 320); // 400px × 80% crop width
  await input.setInputFiles({ name: 'converted.qoi', mimeType: 'image/qoi', buffer: qoi });
  await page.locator('.source-details').getByText('QOI', { exact: true }).waitFor();
  await format.selectOption('ico');
  await page.getByLabel(/缩放/).fill('50');
  await page.getByRole('button', { name: '开始处理' }).click();
  const ico = await download(page.locator('.task.succeeded').filter({ hasText: 'converted.qoi' }), 'ico');
  assert.deepEqual([...ico.subarray(0, 8)], [0, 0, 1, 0, 1, 0, 160, 120]); // crop 80% then scale 50%
  await format.selectOption('jpeg');
  await page.getByLabel(/^预设/).selectOption('compact');
  assert.equal(await page.getByRole('slider', { name: /质量/ }).inputValue(), '68');

  await page.reload();
  const small = await readFile(new URL('../fixtures/solid.png', import.meta.url));
  await input.setInputFiles([
    { name: 'original.png', mimeType: 'image/png', buffer: small },
    { name: 'slow-oversized.png', mimeType: 'image/png', buffer: source },
  ]);
  await page.locator('.source-details').getByText('PNG', { exact: true }).waitFor();
  await format.selectOption('ico');
  await page.getByRole('button', { name: '批量处理 2 张' }).click();
  await page.waitForFunction(() => window.delayedImageProbeStarted);
  await input.setInputFiles({ name: 'replacement.png', mimeType: 'image/png', buffer: source });
  await page.locator('.source-details').getByText('PNG', { exact: true }).waitFor();
  await page.getByLabel(/缩放/).fill('50');
  const preparing = page.getByRole('button', { name: '正在准备批量任务…' });
  assert.ok(await preparing.isDisabled());
  await page.getByRole('form', { name: '输出' }).evaluate((form) => form.requestSubmit());
  assert.equal(await page.locator('.task').count(), 0, '批量预检期间不能通过表单提交单张任务');
  await page.evaluate(() => window.releaseDelayedImageProbe());
  const runSingle = page.getByRole('button', { name: '开始处理' });
  await runSingle.waitFor();
  assert.equal(await page.getByText(/以下 \d+ 张图片未提交/).count(), 0, '新文件界面不应显示上一批的 ICO 校验错误');
  const originalIco = await download(page.locator('.task.succeeded').filter({ hasText: 'original.png' }), 'ico');
  assert.deepEqual([...originalIco.subarray(6, 8)], [200, 150]);
  await runSingle.click();
  const replacementIco = await download(page.locator('.task.succeeded').filter({ hasText: 'replacement.png' }), 'ico');
  assert.deepEqual([...replacementIco.subarray(6, 8)], [200, 150]);

  await page.reload();
  await input.setInputFiles([
    { name: 'canvas-first.png', mimeType: 'image/png', buffer: small },
    { name: 'canvas-second.png', mimeType: 'image/png', buffer: small },
  ]);
  await page.locator('.source-details').getByText('PNG', { exact: true }).waitFor();
  await page.getByRole('checkbox', { name: '扩展画布' }).check();
  await page.getByLabel(/画布宽度/).fill('220');
  await page.getByLabel(/画布高度/).fill('170');
  await format.selectOption('ico');
  await page.getByRole('button', { name: '批量处理 2 张' }).click();
  await page.waitForFunction(() => document.querySelectorAll('.task.succeeded').length === 2);
  const canvasIco = await download(page.locator('.task.succeeded').filter({ hasText: 'canvas-second.png' }), 'ico');
  assert.deepEqual([...canvasIco.subarray(6, 8)], [220, 170]);
  assert.equal(await page.evaluate(() => window.canvasImageReads), 1, '固定画布尺寸的 ICO 只需在处理时读取文件');

  await page.reload();
  await input.setInputFiles([
    { name: 'batch-first.png', mimeType: 'image/png', buffer: small },
    { name: 'batch-middle.png', mimeType: 'image/png', buffer: source },
    { name: 'batch-last.png', mimeType: 'image/png', buffer: small },
  ]);
  await page.locator('.source-details').getByText('PNG', { exact: true }).waitFor();
  await format.selectOption('ico');
  await page.getByRole('button', { name: '批量处理 3 张' }).click();
  await page.getByText('batch-middle.png：预计输出 400 × 300 像素。', { exact: false }).waitFor();
  await page.waitForFunction(() => document.querySelectorAll('.task.succeeded').length === 2);
  assert.deepEqual(await page.evaluate(() => window.batchImageReads), {
    'batch-first.png': 2,
    'batch-middle.png': 1,
    'batch-last.png': 2,
  }, '每个文件探测一次，有效文件在队列处理时再读取一次');
  const batchTasks = await page.locator('.task.succeeded').allTextContents();
  assert.equal(batchTasks.length, 2);
  assert.match(batchTasks[0], /batch-first\.png/);
  assert.match(batchTasks[1], /batch-last\.png/);

  await page.reload();
  const png = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 2400;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#3974a9';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/png').split(',')[1];
  });
  const webInputLimit = 20 * 1024 * 1024;
  const pngBytes = Buffer.from(png, 'base64');
  assert.ok(pngBytes.length < webInputLimit);
  await input.setInputFiles({ name: 'large-output.png', mimeType: 'image/png', buffer: pngBytes });
  await page.locator('.source-details').getByText('PNG', { exact: true }).waitFor();
  await format.selectOption('tiff');
  await page.getByRole('button', { name: '开始处理' }).click();
  const finished = page.locator('.task:is(.succeeded, .failed)').filter({ hasText: 'large-output.png' });
  await finished.waitFor();
  assert.match(await finished.getAttribute('class'), /\bsucceeded\b/, await finished.innerText());
  const tiff = await download(finished, 'tiff');
  assert.ok(tiff.length > webInputLimit);
  assert.deepEqual([...tiff.subarray(0, 4)], [0x49, 0x49, 42, 0]);

  await page.reload();
  await input.setInputFiles([
    { name: 'cancel-read.png', mimeType: 'image/png', buffer: small },
    { name: 'after-cancel.png', mimeType: 'image/png', buffer: small },
  ]);
  await page.locator('.source-details').getByText('PNG', { exact: true }).waitFor();
  await format.selectOption('png');
  await page.getByRole('button', { name: '批量处理 2 张' }).click();
  await page.waitForFunction(() => window.processingReadStarted);
  const interrupted = page.locator('.task', { hasText: 'cancel-read.png' });
  await interrupted.getByRole('button', { name: '取消', exact: true }).click();
  await interrupted.getByText(/已取消/).waitFor({ timeout: 5_000 });
  await page.locator('.task.succeeded', { hasText: 'after-cancel.png' }).waitFor({ timeout: 5_000 });
  await page.evaluate(() => window.releaseProcessingRead());
  await page.waitForFunction(() => window.processingReadFinished);
  assert.equal(await page.evaluate(() => window.cancelledRunsPosted), 0);

  assert.deepEqual(errors, []);
  console.log('Batch: 2 successes, 1 skipped during preflight. QOI 300×320 reimported to ICO 160×120. JPEG preset 68.');
  console.log('ICO: replacing files hides stale validation and preserves submitted parameters. Batch probing reads remaining files once.');
  console.log(`TIFF download: ${tiff.length} bytes.`);
} finally {
  await browser.close();
}
