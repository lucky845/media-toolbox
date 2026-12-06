import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const repo = new URL('../../', import.meta.url);
const read = (file) => readFile(new URL(file, repo), 'utf8');
const [app, npmLock, config, manifest, cargoLock, changelog] = await Promise.all([
  read('package.json').then(JSON.parse), read('package-lock.json').then(JSON.parse),
  read('src-tauri/tauri.conf.json').then(JSON.parse), read('src-tauri/Cargo.toml'),
  read('src-tauri/Cargo.lock'), read('CHANGELOG.md'),
]);
const version = app.version;
assert.match(version, /^\d+\.\d+\.\d+$/, 'package.json must specify a release version');

const cargoVersion = (section) => section?.match(/^version\s*=\s*"([^"]+)"/m)?.[1];
const packageSection = manifest.split(/^\[/m).find((section) => section.startsWith('package]'));
const desktopLock = cargoLock.split(/^\[\[package\]\]\r?$/m)
  .find((section) => /^name = "media-toolbox-desktop"\r?$/m.test(section));
const latestHeading = changelog.match(/^## (v[^\s]+)\s*$/m)?.[1];
const expectedTag = process.argv[2] ?? (process.env.GITHUB_REF_TYPE === 'tag' ? process.env.GITHUB_REF_NAME : undefined);

for (const [file, actual] of [
  ['package-lock.json', npmLock.version],
  ['package-lock.json (root package)', npmLock.packages?.['']?.version],
  ['src-tauri/tauri.conf.json', config.version],
  ['src-tauri/Cargo.toml', cargoVersion(packageSection)],
  ['src-tauri/Cargo.lock', cargoVersion(desktopLock)],
  ['CHANGELOG.md', latestHeading?.slice(1)],
]) {
  assert.equal(actual, version, `${file} must use ${version}`);
}
if (expectedTag !== undefined) assert.equal(expectedTag, `v${version}`, 'Release tag does not match package.json');
console.log(`✓ Web、桌面、锁文件与更新日志版本一致（v${version}）`);
