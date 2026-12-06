import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';

const here = dirname(fileURLToPath(import.meta.url));

// base 由构建期变量注入（规格 §16）：
//   - 自定义域 / 根路径：VITE_BASE=/ 或不设
//   - 项目页 <user>.github.io/<repo>/：VITE_BASE=/<repo>/
// 任何资源引用都必须走 import.meta.env.BASE_URL，禁止硬编码 "/foo.wasm"。
function versionWasmPairs(): Plugin {
  const versions: Record<string, string> = {};
  const assets = new Map<string, Buffer>();
  const unversionedFiles: string[] = [];
  // 应用版本来自 package.json，只读一次。
  const pkgVersion = JSON.parse(readFileSync(resolve(here, 'package.json'), 'utf8')).version;
  return {
    name: 'version-wasm-pairs',
    apply: 'build' as const,
    config() {
      for (const kind of ['image', 'doc']) {
        const names = [`core_${kind}.js`, `core_${kind}_bg.wasm`];
        const paths = names.map((name) => resolve(here, 'public/wasm', name));
        // Desktop CI uses native commands and does not build WASM.
        if (!existsSync(paths[1]!)) continue;
        const contents = paths.map((path) => readFileSync(path));
        const digest = createHash('sha256');
        for (const bytes of contents) digest.update(bytes);
        const version = digest.digest('hex').slice(0, 16);
        versions[kind] = version;
        names.forEach((name, i) => assets.set(`wasm/${version}/${name}`, contents[i]!));
        unversionedFiles.push(...names);
      }
      return {
        define: {
          __MT_WASM_VERSIONS__: JSON.stringify(versions),
          // 应用版本号：诊断信息里要能一眼看出用户跑的是哪个版本。
          __MT_APP_VERSION__: JSON.stringify(pkgVersion),
        },
      };
    },
    generateBundle() {
      for (const [fileName, source] of assets) this.emitFile({ type: 'asset', fileName, source });
    },
    async writeBundle({ dir }) {
      if (!dir) return;
      // Vite also copies public/ into the output. Drop only the files emitted under a hash.
      await Promise.all(unversionedFiles.map((name) => rm(resolve(here, dir, 'wasm', name), { force: true })));
    },
  };
}

export default defineConfig(({ mode }) => ({
  base: process.env.VITE_BASE ?? '/',

  plugins: [react(), versionWasmPairs()],

  test: {
    exclude: ['**/node_modules/**', '**/.agents/**', '**/.git/**'],
  },

  resolve: {
    alias: {
      '@': resolve(here, 'src'),
    },
  },

  server: {
    port: 5173,
    // 开发期也需要正确的 wasm MIME（Vite 自带处理）
    headers: {
      // 注意：这里刻意**不加** COOP/COEP。
      // 生产环境（GitHub Pages）无法设置，加了会让开发期与线上行为不一致。
    },
  },

  preview: {
    port: 4173,
  },

  build: {
    target: 'es2022',
    outDir: 'dist',
    assetsDir: 'assets',
    sourcemap: mode === 'development',
    // 体积预算里首屏 ≤ 300 KB br，这里用 chunk 拆分来保证
    rollupOptions: {
      output: {
        manualChunks(id) {
          // React 运行时单独一个 chunk：版本不变时浏览器可长期复用
          if (id.includes('node_modules/react') || id.includes('node_modules/scheduler')) {
            return 'react';
          }
          return undefined;
        },
        // 内容寻址：文件名带 hash，配合 SW 的 cache-first 实现「回头客零流量」
        entryFileNames: 'assets/[name]-[hash].js',
        chunkFileNames: 'assets/[name]-[hash].js',
        assetFileNames: 'assets/[name]-[hash][extname]',
      },
    },
    // wasm 不进模块图（由 fetch 加载），但要确保体积报告能看到
    assetsInlineLimit: 4096,
  },

  worker: {
    // Firefox 114 才支持 module worker；用 iife 兼容更多浏览器
    format: 'iife',
  },

  // wasm 由 runtime fetch 加载，不需要 Vite 的 wasm 插件
  optimizeDeps: {
    exclude: [],
  },
}));
