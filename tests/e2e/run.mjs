// 端到端测试统一入口：自动起 vite preview（若未运行），串行跑全部 e2e 脚本，汇总结果。
//
// 为什么需要它：各 e2e 脚本都假设 localhost:4173 上已有构建产物（dist/），
// 之前只能手动先起 preview 再逐个跑，CI 里一直没有可复用的一步式入口。
// 本 runner 让「npm run test:e2e」在任何环境都自洽：检测端口 → 起服务 → 跑脚本 → 关服务。
//
// 用法：npm run test:e2e                 （全部脚本）
//       npm run test:e2e -- smoke video  （只跑指定脚本）

import { spawn, spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = resolve(import.meta.dirname, '../..');
const base = 'http://localhost:4173';
const selected = process.argv.slice(2);

const allScripts = [
  'smoke',
  'video',
  'pdf',
  'pdf-batch',
  'pdf-render',
  'image-batch',
  'image-gif',
  'documents',
  'offline',
  'mime-fallback',
  'sw-check',
  'compatibility',
];
const scripts = selected.length ? selected : allScripts;

const unknown = scripts.filter((s) => !allScripts.includes(s));
if (unknown.length) {
  console.error(`未知的 e2e 脚本: ${unknown.join(', ')}\n可选: ${allScripts.join(', ')}`);
  process.exit(2);
}

// ---- 1. 准备 server：端口已占用则复用，否则启动 vite preview ----
async function isUp() {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 1000);
    const res = await fetch(base, { signal: ctrl.signal });
    clearTimeout(timer);
    return res.ok;
  } catch {
    return false;
  }
}

let server = null;

function stopPreview() {
  server?.kill();
}

if (await isUp()) {
  console.log(`复用已有服务 ${base}`);
} else {
  console.log(`启动 vite preview @ ${base} ...`);
  const vite = fileURLToPath(new URL('./bin/vite.js', import.meta.resolve('vite/package.json')));
  server = spawn(process.execPath, [vite, 'preview', '--port', '4173', '--strictPort'], {
    cwd: repo,
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  let up = false;
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 500));
    if (server.exitCode !== null || server.signalCode !== null) break;
    if (await isUp()) {
      up = true;
      break;
    }
  }
  if (!up) {
    console.error('vite preview 启动失败，请确认端口可用并先运行 npm run build。');
    stopPreview();
    process.exit(1);
  }
  console.log('服务就绪');
}

// ---- 2. 串行跑脚本，逐个检查退出码（任何非 0 都是失败）----
const results = [];
for (const name of scripts) {
  const started = Date.now();
  process.stdout.write(`▶ ${name} ... `);
  const r = spawnSync(process.execPath, [join(import.meta.dirname, `${name}.mjs`), base], {
    cwd: repo,
    encoding: 'utf8',
    timeout: 180_000,
  });
  const ms = Date.now() - started;
  const pass = r.status === 0;
  results.push({ name, pass, ms, output: [r.stdout, r.stderr, r.error?.message].filter(Boolean).join('\n').trim() });
  console.log(pass ? `PASS (${(ms / 1000).toFixed(1)}s)` : `FAIL (${(ms / 1000).toFixed(1)}s, exit=${r.status})`);
  if (!pass) {
    // 失败的脚本输出完整贴出，便于定位（CI 日志里也能看到）
    console.log(`--- ${name} 输出 ---\n${results.at(-1).output}\n--- 结束 ---`);
  } else if (name === 'compatibility') {
    console.log(results.at(-1).output);
  }
}

// ---- 3. 清理 ----
stopPreview();

// ---- 4. 汇总 ----
console.log('\n=== E2E 结果 ===');
for (const r of results) {
  console.log(`${r.pass ? '✅' : '❌'} ${r.name.padEnd(16)} ${(r.ms / 1000).toFixed(1)}s`);
}
const failed = results.filter((r) => !r.pass).map((r) => r.name);
if (failed.length) {
  console.error(`\n失败脚本: ${failed.join(', ')}`);
  process.exit(1);
}
console.log(`\n全部 ${results.length} 个 e2e 脚本通过`);
