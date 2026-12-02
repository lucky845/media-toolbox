// 反馈用诊断信息：把一次「能力探测」的结果拼成一段可直接粘贴进 issue 的文本。
//
// 为什么单独抽成纯函数：
//   1. 要能被单测覆盖 —— 拼字符串很容易在边界（缺失字段、空数组）上出错；
//   2. v0.2.5–v0.2.8 的几个线上 bug（wasm 版本漂移、离线缓存过期、编解码器缺失）
//      都和「当前环境的真实能力」强相关，这段文本就是最有用的排查材料；
//   3. 纯函数不做 Date.now / navigator 读取，时间与机型由调用方传入，结果稳定可断言。

import type { Capabilities, Limits } from './backend/types';
import type { CapabilitySummary } from './backend/summary';
import { wasmPairUrls } from './backend/web/wasmPairUrls';

// 构建期由 vite.config.ts 的 versionWasmPairs 插件注入（`__MT_APP_VERSION__`），
// 测试环境不存在该全局，因此给一个兜底值。
declare const __MT_APP_VERSION__: string | undefined;

/** 当前应用版本号（构建期注入，测试环境返回 'dev'）。 */
export function appVersion(): string {
  return typeof __MT_APP_VERSION__ === 'undefined' ? 'dev' : __MT_APP_VERSION__;
}

export interface DiagnosticsInput {
  /** 版本号，如 0.2.8（package.json 的 version，主页面注入） */
  version: string;
  caps: Capabilities | null;
  limits: Limits | null;
  summary: CapabilitySummary | null;
  /** 用户代理，来自调用方（navigator.userAgent），不在此处读取以便测试 */
  userAgent: string;
  /** 当前页面地址，来自调用方（location.href） */
  location: string;
  /** 采集时间，由调用方用 Date 生成 */
  capturedAt: string;
}

/** 把能力探测结果拼成多行文本，字段缺失时给出明确的「未知」而不是留空。 */
export function buildDiagnostics(input: DiagnosticsInput): string {
  const { version, caps, limits, summary, userAgent, location, capturedAt } = input;
  const lines: string[] = [];

  lines.push(`media-toolbox 诊断信息（v${version}）`);
  lines.push(`采集时间: ${capturedAt}`);
  lines.push(`页面地址: ${location || '未知'}`);
  lines.push(`用户代理: ${userAgent || '未知'}`);

  if (caps) {
    lines.push('');
    lines.push(
      `形态: ${summary?.formDescription ?? (caps.kind === 'desktop' ? '桌面版' : '在线版')}`,
    );
    lines.push(`契约版本: v${caps.contractVersion}`);
    lines.push(`用户代理主版本: ${caps.env.userAgentMajor}`);
    lines.push(`跨源隔离: ${caps.env.crossOriginIsolated ? '是' : '否'}`);
    lines.push(
      `离线能力: ${summary?.offlineDescription ?? '未知'}（SW: ${caps.offline.serviceWorker ? '支持' : '不支持'}, 已装: ${caps.offline.installed ? '是' : '否'}）`,
    );
    lines.push(`取消方式: ${caps.cancel.hard ? '硬取消（terminate）' : '软取消'}`);
    lines.push(
      `文件系统: 目录选择器 ${caps.fileSystem.directoryPicker ? '可用' : '不可用'}, 保存选择器 ${caps.fileSystem.savePicker ? '可用' : '不可用'}`,
    );
    lines.push(
      `图片格式: ${caps.image.formats.length > 0 ? caps.image.formats.join(', ') : '无'}（AVIF ${caps.image.avif ? '支持' : '不支持'}, ${caps.image.maxPixels} MP, ${caps.image.parallel} 线程）`,
    );
    lines.push(
      `视频引擎: ${caps.video.engines.length > 0 ? caps.video.engines.join(', ') : '无'}（可用 ${caps.video.available ? '是' : '否'}）`,
    );
    if (caps.video.encoders.length > 0) {
      lines.push(`视频编码器: ${caps.video.encoders.join(', ')}`);
    }
    lines.push(
      `Office: Word→PDF ${caps.office.wordToPdf}, PDF→Word ${caps.office.pdfToWord}`,
    );
  } else {
    lines.push('');
    lines.push('形态: 未知（能力探测失败）');
  }

  if (limits) {
    lines.push('');
    lines.push(`限制: 图片 ${limits.maxPixels / 1e6} MP / ${limits.maxBytes} B`);
    lines.push(`批量: ${limits.maxBatch} 个 / 视频 ${limits.maxDurationSec}s / PDF ${limits.maxPages} 页`);
    lines.push(`内存预算: ${limits.maxMemoryBytes} B / 并发: ${limits.maxConcurrent}`);
    lines.push(`受限模式: ${limits.isRestricted ? '是' : '否'}`);
  }

  lines.push('');
  lines.push('wasm 版本戳:');
  for (const kind of ['image', 'doc'] as const) {
    const { glue, wasm } = wasmPairUrls(kind);
    lines.push(`  ${kind}: glue=${glue} wasm=${wasm}`);
  }

  return lines.join('\n');
}

/** 复制到剪贴板；不支持时返回 false，由调用方给出降级提示（不静默失败）。 */
export async function copyDiagnostics(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 落到下面的兜底
  }
  // 兜底：部分环境（非安全上下文 / 桌面内嵌）没有 clipboard API。
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}
