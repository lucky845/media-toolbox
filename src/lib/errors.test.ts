import { describe, expect, it } from 'vitest';
import type { ToolError } from './backend/types';
import {
  DESKTOP_RELEASE_URL,
  codeOf,
  fallbackMessage,
  formatBytes,
  formatPercent,
  isToolError,
  messageOf,
} from './errors';

const toolError: ToolError = {
  code: 'DIMENSION_LIMIT',
  message: '图片像素数超过在线版上限',
  retryable: false,
  desktopHint: true,
};

describe('messageOf', () => {
  it('returns the message field of an error-like object', () => {
    expect(messageOf(toolError)).toBe('图片像素数超过在线版上限');
    expect(messageOf({ message: '自定义' })).toBe('自定义');
  });

  it('falls back for non-objects, missing or empty messages', () => {
    expect(messageOf(new Error('boom'))).toBe('boom');
    expect(messageOf({ message: '' })).toBe('发生未知错误');
    expect(messageOf(null)).toBe('发生未知错误');
    expect(messageOf('plain string')).toBe('发生未知错误');
  });
});

describe('codeOf', () => {
  it('returns a known code, otherwise INTERNAL', () => {
    expect(codeOf(toolError)).toBe('DIMENSION_LIMIT');
    expect(codeOf({ code: 'CANCELLED' })).toBe('CANCELLED');
    expect(codeOf({ code: 'NOT_A_CODE' })).toBe('INTERNAL');
    expect(codeOf(null)).toBe('INTERNAL');
  });
});

describe('fallbackMessage', () => {
  it('maps every known code to a non-empty Chinese message', () => {
    const codes = [
      'INPUT_TOO_LARGE',
      'DIMENSION_LIMIT',
      'PAGE_LIMIT',
      'DURATION_LIMIT',
      'MEMORY_LIMIT',
      'UNSUPPORTED_FORMAT',
      'DECODE_FAILED',
      'ENCODE_FAILED',
      'CODEC_UNSUPPORTED',
      'CANCELLED',
      'TIMEOUT',
      'OUT_OF_MEMORY',
      'IO',
      'PERMISSION_DENIED',
      'INVALID_PARAMS',
      'INTERNAL',
      'WASM_LOAD_FAILED',
      'WASM_MIME_MISMATCH',
      'BINARY_MISSING',
      'BINARY_VERSION',
      'LIBREOFFICE_MISSING',
    ] as const;
    for (const code of codes) {
      expect(fallbackMessage(code).length).toBeGreaterThan(0);
    }
    expect(fallbackMessage('CANCELLED')).toBe('已取消');
    expect(fallbackMessage('WASM_LOAD_FAILED')).toContain('刷新');
  });
});

describe('isToolError', () => {
  it('requires all four ToolError fields', () => {
    expect(isToolError(toolError)).toBe(true);
    expect(isToolError({ code: 'CANCELLED', message: 'x', retryable: false })).toBe(false);
    expect(isToolError('not an object')).toBe(false);
  });
});

describe('DESKTOP_RELEASE_URL', () => {
  it('points at the GitHub latest release', () => {
    expect(DESKTOP_RELEASE_URL).toBe('https://github.com/lucky845/media-toolbox/releases/latest');
  });
});

describe('formatBytes', () => {
  it('formats bytes and each binary unit', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1024)).toBe('1.0 KB');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(1024 * 1024)).toBe('1.0 MB');
    expect(formatBytes(2.5 * 1024 * 1024 * 1024)).toBe('2.5 GB');
  });

  it('returns a dash for invalid or negative values', () => {
    expect(formatBytes(-1)).toBe('—');
    expect(formatBytes(Number.NaN)).toBe('—');
    expect(formatBytes(Number.POSITIVE_INFINITY)).toBe('—');
  });
});

describe('formatPercent', () => {
  it('formats a 0..1 ratio as a whole percent', () => {
    expect(formatPercent(0)).toBe('0%');
    expect(formatPercent(0.5)).toBe('50%');
    expect(formatPercent(0.826)).toBe('83%');
    expect(formatPercent(1)).toBe('100%');
  });

  it('returns a dash for non-finite ratios', () => {
    expect(formatPercent(Number.NaN)).toBe('—');
    expect(formatPercent(Number.POSITIVE_INFINITY)).toBe('—');
  });
});
