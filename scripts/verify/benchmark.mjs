import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { cpus, release, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const repo = resolve(import.meta.dirname, '../..');
const nativeBin = join(repo, 'target/release/examples', process.platform === 'win32' ? 'conformance.exe' : 'conformance');
const wasmPkg = join(repo, 'crates/wasm/pkg');
const ffmpeg = process.env.FFMPEG ?? 'ffmpeg';
const iterations = 3;
const output = resolve(process.env.MT_CORE_BENCHMARK_OUTPUT ?? join(repo, 'docs/benchmark-results.json'));

function run(cmd, args) {
  return execFileSync(cmd, args, { cwd: repo, encoding: 'utf8' }).trim();
}

function summarize(samples) {
  const samplesMs = samples.map(({ elapsedMs }) => elapsedMs);
  const { elapsedMs, ...details } = samples[0];
  return { medianMs: samplesMs.toSorted((first, second) => first - second)[1], samplesMs, ...details };
}

for (const path of [nativeBin, join(wasmPkg, 'core_image.js'), join(wasmPkg, 'core_image_bg.wasm')]) {
  await access(path).catch(() => {
    throw new Error(`缺少 ${path}。请先构建 native conformance 示例与 image WASM。`);
  });
}

const work = await mkdtemp(join(tmpdir(), 'mt-bench-'));
try {
  const input = join(work, '12mp.png');
  run(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=4000x3000:rate=1', '-frames:v', '1', input]);
  const params = join(work, 'params.json');
  const encode = join(work, 'encode.json');
  await writeFile(params, JSON.stringify({
    crop: null, rotate: 'none', flip: 'none',
    resize: { width: 1600, height: null, mode: 'fit', filter: 'lanczos3', allowUpscale: false },
    adjust: { brightness: 0, contrast: 1, saturation: 1 }, applyExifOrientation: true,
  }));
  await writeFile(encode, JSON.stringify({ format: 'png', quality: 80, lossless: true, keepMetadata: false, pngOptimize: false }));

  const nativeOutput = join(work, 'native.png');
  const wasmOutput = join(work, 'wasm.png');
  const nativeRuns = [];
  const wasmRuns = [];
  for (let iteration = 0; iteration < iterations; iteration += 1) {
    const native = JSON.parse(run(nativeBin, [input, params, encode, nativeOutput, '4']));
    const wasm = JSON.parse(run(process.execPath, ['scripts/verify/wasm-harness.mjs', wasmPkg, input, params, encode, wasmOutput]));
    assert.equal(native.hash, wasm.hash, `B1 sample ${iteration + 1}: output hash mismatch`);
    assert.equal(native.hash, nativeRuns[0]?.hash ?? native.hash, 'B1 output changed between samples');
    assert.ok((await readFile(nativeOutput)).equals(await readFile(wasmOutput)), 'B1 output differs byte for byte');
    nativeRuns.push(native);
    wasmRuns.push(wasm);
  }
  const native = summarize(nativeRuns);
  const wasm = summarize(wasmRuns);
  const image = { native, wasm, byteIdentical: true, ratioWasmToNative: Number((wasm.medianMs / native.medianMs).toFixed(2)) };
  const result = {
    environment: {
      generatedAt: new Date().toISOString(), platform: process.platform, osRelease: release(),
      arch: process.arch, cpu: cpus()[0]?.model, node: process.version, rust: run('rustc', ['--version']),
      ffmpeg: run(ffmpeg, ['-version']).split('\n')[0], iterations,
    },
    cases: { 'b1-lanczos-12mp': { input: '4000×3000 testsrc2 PNG → 1600×1200 Lanczos3 PNG', ...image } },
  };
  await writeFile(output, JSON.stringify(result, null, 2) + '\n');
  console.log(`B1 Lanczos3: native ${native.medianMs} ms, WASM ${wasm.medianMs} ms (${image.ratioWasmToNative}×), all outputs identical`);
} finally {
  await rm(work, { recursive: true, force: true });
}
