import { spawnSync } from 'node:child_process';
import { chmod, copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';

const targets = {
  'darwin/arm64': 'aarch64-apple-darwin',
  'win32/x64': 'x86_64-pc-windows-msvc',
  'linux/x64': 'x86_64-unknown-linux-gnu',
};
const hostTarget = targets[`${process.platform}/${process.arch}`];
const [target = hostTarget, ...cargoOptions] = process.argv.slice(2);
if (!hostTarget || target !== hostTarget) throw new Error(`桌面回归需要在目标系统运行（当前 ${process.platform}/${process.arch}，目标 ${target}）`);

const repo = resolve(import.meta.dirname, '../..');
const sidecars = await mkdtemp(join(tmpdir(), 'media-toolbox-sidecars-'));
try {
  const extension = process.platform === 'win32' ? '.exe' : '';
  for (const program of ['ffmpeg', 'ffprobe']) {
    const destination = join(sidecars, program + extension);
    await copyFile(join(repo, 'src-tauri', 'sidecar', `${program}-${target}${extension}`), destination);
    if (process.platform !== 'win32') await chmod(destination, 0o755);
  }
  const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === 'path') ?? 'PATH';
  const env = {
    ...process.env,
    [pathKey]: [sidecars, process.env[pathKey]].filter(Boolean).join(delimiter),
    MEDIA_TOOLBOX_TEST_SIDECAR_DIR: sidecars,
  };
  const result = spawnSync('cargo', [
    'test', '--locked', '--manifest-path', 'src-tauri/Cargo.toml', '--target', target, ...cargoOptions, '--', '--nocapture',
  ], { cwd: repo, env, stdio: 'inherit' });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  await rm(sidecars, { recursive: true, force: true });
}
