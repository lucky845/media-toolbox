import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { access, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { cpus, release, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { preview } from 'vite';
import { tallPdf } from '../../tests/fixtures/pdf.mjs';

const repo = resolve(import.meta.dirname, '../..');
const output = resolve(process.env.MT_WEB_BENCHMARK_OUTPUT ?? join(repo, 'docs/web-benchmark-results.json'));
const ffmpeg = process.env.FFMPEG ?? 'ffmpeg';
const iterations = 3;
const imageCount = 8;
const pageCount = 30;
const sampleIntervalMs = 50;

async function measure(page, operation) {
  const session = await page.context().newCDPSession(page);
  const readHeap = () => session.send('Runtime.getHeapUsage');
  const initial = await readHeap();
  let peakHeap = initial.usedSize;
  let peakBacking = initial.backingStorageSize;
  let running = true;
  const sample = async () => {
    const { usedSize, backingStorageSize } = await readHeap();
    peakHeap = Math.max(peakHeap, usedSize);
    peakBacking = Math.max(peakBacking, backingStorageSize);
  };
  const monitor = (async () => {
    while (running) {
      await delay(sampleIntervalMs);
      if (running) await sample();
    }
  })();
  const start = performance.now();
  try {
    const details = await operation();
    const elapsedMs = Math.round(performance.now() - start);
    await sample();
    return {
      elapsedMs,
      pageHeapGrowthBytes: peakHeap - initial.usedSize,
      pageBackingStorageGrowthBytes: peakBacking - initial.backingStorageSize,
      ...details,
    };
  } finally {
    running = false;
    await monitor;
    await session.detach();
  }
}

async function withPage(browser, serviceWorkers, run) {
  const context = await browser.newContext({ serviceWorkers, acceptDownloads: true });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(45_000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.addInitScript(() => {
      Object.defineProperty(globalThis, 'showSaveFilePicker', { value: undefined, configurable: true });
    });
    const result = await run(page);
    assert.deepEqual(errors, []);
    return result;
  } catch (error) {
    console.error(await context.pages()[0]?.locator('main').innerText({ timeout: 1000 }).catch(() => ''), error);
    throw error;
  } finally {
    await context.close();
  }
}

function summarize(input, samples) {
  const timings = samples.map(({ elapsedMs }) => elapsedMs).toSorted((first, second) => first - second);
  return { input, medianMs: timings[Math.floor(timings.length / 2)], samples };
}

await access(join(repo, 'dist/sw.js'));
const work = await mkdtemp(join(tmpdir(), 'mt-web-bench-'));
let server;
let browser;
try {
  const image = join(work, 'batch.jpg');
  const video = join(work, 'baseline.mp4');
  execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=2400x1600:r=1', '-frames:v', '1', '-q:v', '2', image]);
  execFileSync(ffmpeg, [
    '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=1920x1080:r=30:d=12',
    '-an', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p', video,
  ]);
  const imageBytes = await readFile(image);
  const pdf = tallPdf(pageCount);
  server = await preview({ root: repo, preview: { host: '127.0.0.1', port: 0, strictPort: true }, logLevel: 'silent' });
  const base = `http://127.0.0.1:${server.httpServer.address().port}`;
  browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL });
  const cases = {};

  async function record(name, input, run) {
    const samples = [];
    for (let index = 0; index < iterations; index += 1) samples.push(await run());
    cases[name] = summarize(input, samples);
    console.log(`${name}: ${cases[name].medianMs} ms (${samples.map(({ elapsedMs }) => elapsedMs).join(', ')})`);
  }

  await record('image-batch', { count: imageCount, width: 2400, height: 1600, bytes: imageBytes.length * imageCount }, () => withPage(browser, 'block', async (page) => {
    await page.goto(`${base}/#/image`);
    await page.locator('input[type=file]').setInputFiles(Array.from({ length: imageCount }, (_, index) => ({
      name: `batch-${index + 1}.jpg`, mimeType: 'image/jpeg', buffer: imageBytes,
    })));
    await page.locator('.source-details').waitFor();
    await page.getByRole('combobox', { name: '格式', exact: true }).selectOption('png');
    return measure(page, async () => {
      await page.getByRole('button', { name: `批量处理 ${imageCount} 张`, exact: true }).click();
      await page.waitForFunction((count) => document.querySelectorAll('.task.succeeded').length === count, imageCount);
      assert.equal(await page.locator('.task.succeeded').filter({ hasText: '待保存' }).count(), imageCount);
      return { outputs: imageCount };
    });
  }));

  await record('pdf-export', { pages: pageCount, dpi: 120, bytes: pdf.length, format: 'png', destination: 'OPFS' }, () => withPage(browser, 'block', async (page) => {
    await page.addInitScript(() => {
      globalThis.showDirectoryPicker = () => navigator.storage.getDirectory();
    });
    await page.goto(`${base}/#/pdf/render`);
    await page.locator('input[type=file]').setInputFiles({ name: 'baseline.pdf', mimeType: 'application/pdf', buffer: pdf });
    await page.getByRole('heading', { name: '页面预览与图片导出' }).waitFor();
    await page.getByLabel('导出范围').fill(`1-${pageCount}`);
    await page.waitForFunction(() => document.querySelector('[data-page="1"] canvas')?.width > 0);
    return measure(page, async () => {
      await page.getByRole('button', { name: '导出到目录', exact: true }).click();
      await page.getByText(`已保存 ${pageCount} / ${pageCount} 张图片`, { exact: true }).waitFor();
      const { count, bytes, signature } = await page.evaluate(async () => {
        const directory = await navigator.storage.getDirectory();
        let count = 0;
        let bytes = 0;
        for await (const handle of directory.values()) {
          if (handle.kind !== 'file') continue;
          count += 1;
          bytes += (await handle.getFile()).size;
        }
        const first = await (await directory.getFileHandle('page-001.png')).getFile();
        return { count, bytes, signature: await first.slice(12, 16).text() };
      });
      assert.equal(count, pageCount);
      assert.equal(signature, 'IHDR');
      return { outputBytes: bytes };
    });
  }));

  await record('video-transcode', { width: 1920, height: 1080, seconds: 12, fps: 30, bytes: (await stat(video)).size, output: '960×540 WebM' }, () => withPage(browser, 'block', async (page) => {
    await page.addInitScript(() => {
      const slice = File.prototype.slice;
      const read = File.prototype.arrayBuffer;
      window.videoReads = { wholeFileReads: 0, sliceBytes: 0, largestSliceBytes: 0 };
      File.prototype.slice = function (...args) {
        const part = slice.apply(this, args);
        if (this.name === 'baseline.mp4') {
          window.videoReads.sliceBytes += part.size;
          window.videoReads.largestSliceBytes = Math.max(window.videoReads.largestSliceBytes, part.size);
        }
        return part;
      };
      File.prototype.arrayBuffer = function () {
        if (this.name === 'baseline.mp4') window.videoReads.wholeFileReads += 1;
        return read.call(this);
      };
    });
    await page.goto(`${base}/#/video/transcode`);
    await page.locator('.dropzone:not([disabled])').waitFor();
    const probeStarted = performance.now();
    await page.locator('input[type=file]').setInputFiles(video);
    await page.getByText('1920 × 1080', { exact: true }).waitFor();
    const probeMs = Math.round(performance.now() - probeStarted);
    await page.getByLabel('输出容器').selectOption('webm');
    await page.getByLabel('尺寸缩放（%）').fill('50');
    return measure(page, async () => {
      const [download] = await Promise.all([
        page.waitForEvent('download'), page.getByRole('button', { name: '开始转码', exact: true }).click(),
      ]);
      const file = await readFile(await download.path());
      assert.equal(file.readUInt32BE(0), 0x1a45dfa3);
      const reads = await page.evaluate(() => window.videoReads);
      assert.equal(reads.wholeFileReads, 0);
      return { probeMs, outputBytes: file.length, ...reads };
    });
  }));

  const warmReloadSamples = [];
  await record('offline-install', { origin: 'IPv4 loopback', context: 'fresh browser context' }, () => withPage(browser, 'allow', async (page) => {
    const ready = page.getByText('已缓存，可离线使用', { exact: true });
    const cold = await measure(page, async () => {
      await page.goto(`${base}/#/help`);
      await ready.waitFor();
    });
    await page.context().setOffline(true);
    warmReloadSamples.push(await measure(page, async () => {
      await page.reload();
      await ready.waitFor();
    }));
    return cold;
  }));
  cases['offline-reload'] = summarize({ network: 'offline', context: 'after install' }, warmReloadSamples);
  console.log(`offline-reload: ${cases['offline-reload'].medianMs} ms`);

  await writeFile(output, JSON.stringify({
    environment: {
      generatedAt: new Date().toISOString(), platform: process.platform, osRelease: release(), arch: process.arch,
      cpu: cpus()[0]?.model, node: process.version, chromium: browser.version(),
      ffmpeg: execFileSync(ffmpeg, ['-version'], { encoding: 'utf8' }).split('\n')[0], iterations, sampleIntervalMs,
    },
    cases,
  }, null, 2) + '\n');
} finally {
  await browser?.close();
  await server?.close();
  await rm(work, { recursive: true, force: true });
}
