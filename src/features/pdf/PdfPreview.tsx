// PDF 预览只为视口附近的页面分配画布像素，页框保留尺寸供滚动定位。

import { useCallback, useEffect, useRef, useState } from 'react';
import { ProgressBar } from '@/components/tasks/ProgressBar';
import { getBackend } from '@/backend';
import { PdfRenderBackend } from '@/backend/web/pdfRenderBackend';
import { saveOutputBatch, submitTask, taskOutputs, useTaskProgress } from '@/state/queue';
import { useCapabilities } from '@/state/capabilities';
import { isToolError, messageOf } from '@/shared/errors';
import type { InputRef, PageRange, ToolError } from '@/backend/types';

interface PdfPreviewProps {
  file: File;
  pageCount: number;
  batch?: InputRef[];
  reorder?: { order: number[]; setOrder: (order: number[]) => void; disabled: boolean };
  onError: (error: ToolError) => void;
}

function parseRanges(text: string, pageCount: number): PageRange[] {
  if (!text.trim()) return [{ from: 1, toInclusive: pageCount }];
  const ranges: PageRange[] = [];
  for (const part of text.split(',')) {
    const match = /^(\d+)(?:\s*-\s*(\d+))?$/.exec(part.trim());
    if (!match) return [];
    const from = Number(match[1]);
    const toInclusive = Number(match[2] ?? match[1]);
    if (from < 1 || toInclusive < from || !Number.isSafeInteger(toInclusive)) return [];
    ranges.push({ from, toInclusive });
  }
  return ranges;
}

export function PdfPreview({ file, pageCount, onError, reorder, batch }: PdfPreviewProps) {
  // 阈值来自 capabilities，不在渲染层/UI 硬编码（规格 D10）。
  const { caps } = useCapabilities();
  const isReorder = !!reorder;
  const maxPages = caps?.pdf.maxPages ?? 100;
  const maxDpi = caps?.pdf.maxDpi ?? 200;
  const dpiOptions = [72, 120, 150, 200, 300, 400].filter((d) => d <= maxDpi);
  const [dpi, setDpi] = useState(120);
  const [format, setFormat] = useState<'png' | 'jpeg' | 'webp'>('png');
  const [quality, setQuality] = useState(0.9);
  const [rangeText, setRangeText] = useState(`1-${Math.min(pageCount, 3)}`);
  const [longImage, setLongImage] = useState(false);
  const [exportTask, setTaskId] = useTaskProgress();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const draggedPage = useRef<number | null>(null);
  function movePage(from: number, to: number) {
    if (!reorder || reorder.disabled || from === to || from < 0 || to < 0 || to >= reorder.order.length) return;
    const next = [...reorder.order];
    const [page] = next.splice(from, 1);
    next.splice(to, 0, page!);
    reorder.setOrder(next);
  }

  const rootRef = useRef<HTMLDivElement | null>(null);
  const canvasRefs = useRef(new Map<number, HTMLCanvasElement>());
  const rendererRef = useRef<PdfRenderBackend | null>(null);
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  useEffect(() => {
    const renderer = new PdfRenderBackend(file);
    rendererRef.current = renderer;
    return () => renderer.dispose();
  }, [file]);

  const setCanvasRef = useCallback((canvas: HTMLCanvasElement | null) => {
    if (!canvas) return;
    const number = Number(canvas.closest<HTMLElement>('[data-page]')?.dataset.page);
    canvasRefs.current.set(number, canvas);
    return () => {
      canvas.width = 0;
      canvasRefs.current.delete(number);
    };
  }, []);

  useEffect(() => {
    const root = rootRef.current;
    const renderer = rendererRef.current;
    if (!root || !renderer) return;

    // Scrolling only changes the pending pages and does not rerender the React page list.
    const visible = new Set<number>();
    const pending = new Set<number>();
    let width = 0;
    let disposed = false;
    let active: { number: number; controller: AbortController } | undefined;

    function clearCanvas(number: number) {
      const canvas = canvasRefs.current.get(number);
      if (canvas?.width) canvas.width = 0;
    }

    const renderPending = async () => {
      if (active || !width) return;
      for (const number of pending) {
        if (disposed || !width) return;
        pending.delete(number);
        const canvas = canvasRefs.current.get(number);
        if (!canvas || canvas.width || !canvas.clientWidth) continue;
        const controller = new AbortController();
        const { signal } = controller;
        active = { number, controller };
        try {
          const backingWidth = Math.ceil(canvas.clientWidth * window.devicePixelRatio);
          const source = await renderer.renderPreviewPage(number, dpi, backingWidth, signal);
          try {
            if (signal.aborted) continue;
            canvas.width = source.width;
            canvas.height = source.height;
            canvas.parentElement!.style.aspectRatio = `${source.width} / ${source.height}`;
            canvas.getContext('2d')?.drawImage(source, 0, 0);
          } finally {
            source.width = 0;
          }
        } catch (e) {
          if (!signal.aborted) onErrorRef.current(e as ToolError);
        } finally {
          active = undefined;
        }
      }
    };

    const intersection = new IntersectionObserver((entries) => {
      if (disposed) return;
      for (const { target, isIntersecting } of entries) {
        const number = Number((target as HTMLElement).dataset.page);
        if (isIntersecting) {
          if (!visible.has(number)) pending.add(number);
          visible.add(number);
        } else {
          visible.delete(number);
          pending.delete(number);
          if (active?.number === number) active.controller.abort();
          clearCanvas(number);
        }
      }
      void renderPending();
    }, { root, rootMargin: '300px 0px' });
    for (const el of root.querySelectorAll('[data-page]')) intersection.observe(el);

    const resize = new ResizeObserver(([entry]) => {
      if (disposed) return;
      const nextWidth = Math.round(entry!.contentRect.width);
      if (nextWidth === width) return;
      width = nextWidth;
      active?.controller.abort();
      for (const number of visible) {
        clearCanvas(number);
        pending.add(number);
      }
      void renderPending();
    });
    resize.observe(root);
    return () => {
      disposed = true;
      intersection.disconnect();
      resize.disconnect();
      active?.controller.abort();
      for (const number of visible) clearCanvas(number);
    };
  }, [file, dpi, pageCount, isReorder]);

  const exportImages = useCallback(async (toDirectory = false) => {
    const ranges = parseRanges(rangeText, pageCount);
    if (!ranges.length) {
      onErrorRef.current({ code: 'INVALID_PARAMS', message: '请填写有效的页码范围', retryable: false, desktopHint: false });
      return;
    }
    setBusy(true);
    setTaskId(null);
    setNotice(null);
    try {
      const backend = await getBackend();
      const directory = toDirectory ? await backend.pickOutputDirectory?.() : undefined;
      if (toDirectory && !directory) return;
      const sources = batch ?? [{ file, name: file.name, size: file.size }];
      const outcomes = await Promise.allSettled(sources.map(async (input, index) => {
        const stem = input.name.replace(/\.pdf$/i, '');
        const { id, result } = await submitTask({
          kind: 'pdf.render', input,
          params: { dpi, pages: rangeText.trim() ? ranges : [], format, quality, background: '#ffffff', longImage },
        }, batch ? { outputNamePrefix: `${stem}-${index + 1}-` } : { onQueued: setTaskId }, async (payload, options) => {
          if (payload.kind !== 'pdf.render') throw new Error('Expected PDF render task');
          const source = (index === 0 ? file : payload.input.file) ?? (backend.readPdf
            ? new File([await backend.readPdf(payload.input)], payload.input.name, { type: 'application/pdf' })
            : undefined);
          if (!source) throw new Error('无法读取 PDF');
          // Each queued export owns its document/cache, independent of preview and other jobs.
          const renderer = new PdfRenderBackend(source);
          try {
            return await renderer.render(payload.params, options, maxPages);
          } finally {
            renderer.dispose();
          }
        });
        return saveOutputBatch(taskOutputs(result).map(({ name }, index) => ({ id, index, name })), {
          directDownload: true, directory: directory ?? undefined,
        });
      }));
      const failures = outcomes.flatMap((outcome, index) => outcome.status === 'rejected'
        ? [`${sources[index]?.name}：${outcome.reason?.message ?? String(outcome.reason)}`] : outcome.value.errors);
      if (!batch && outcomes[0]?.status === 'rejected') throw outcomes[0].reason;
      const totals = outcomes.reduce((sum, outcome) => outcome.status === 'fulfilled'
        ? { done: sum.done + outcome.value.saved + outcome.value.downloaded, total: sum.total + outcome.value.total } : sum, { done: 0, total: 0 });
      const pending = totals.done < totals.total ? '。未保存的图片可在任务中心重新保存' : '';
      const action = toDirectory ? '已保存' : caps?.fileSystem.nativeFilePicker ? '已导出' : '已发起下载';
      setNotice(`${action} ${totals.done} / ${totals.total} 张图片${failures.length ? `。${failures.join('；')}` : ''}${pending}`);
    } catch (e) {
      onErrorRef.current(isToolError(e) ? e : { code: 'IO', message: messageOf(e), retryable: true, desktopHint: false });
    } finally {
      setBusy(false);
    }
  }, [file, pageCount, dpi, format, quality, rangeText, longImage, batch, maxPages, setTaskId, caps?.fileSystem.nativeFilePicker]);

  const pageNumbers = reorder?.order ?? Array.from({ length: pageCount }, (_, i) => i + 1);

  return (
    <div className="card" style={{ marginTop: 16 }}>
      <h2>{reorder ? '拖动缩略图调整顺序' : '页面预览与图片导出'}</h2>
      {!reorder && <>
      <div className="row" style={{ gap: 14, flexWrap: 'wrap' }}>
        <label className="row" style={{ gap: 8 }}>
          <span className="hint">DPI</span>
          <select value={dpi} onChange={(e) => setDpi(Number(e.target.value))} disabled={busy}>
            {dpiOptions.map((d) => (
              <option key={d} value={d}>{d}{d === 120 ? '（默认）' : d >= 300 ? '（高，慢）' : ''}</option>
            ))}
          </select>
        </label>
        <label className="row" style={{ gap: 8 }}>
          <span className="hint">格式</span>
          <select value={format} onChange={(e) => setFormat(e.target.value as typeof format)} disabled={busy}>
            <option value="png">PNG（无损）</option>
            <option value="jpeg">JPEG</option>
            <option value="webp">WebP</option>
          </select>
        </label>
        {format !== 'png' && (
          <label className="row" style={{ gap: 8 }}>
            <span className="hint">质量</span>
            <input type="range" min={0.5} max={1} step={0.05} value={quality} onChange={(e) => setQuality(Number(e.target.value))} disabled={busy} />
            <span className="mono">{quality.toFixed(2)}</span>
          </label>
        )}
        <label className="row" style={{ gap: 8 }}>
          <span className="hint">导出范围</span>
          <input type="text" value={rangeText} placeholder="留空导出全部" onChange={(e) => setRangeText(e.target.value)} style={{ width: 140 }} disabled={busy} />
        </label>
        <label className="row" style={{ gap: 8 }}>
          <input type="checkbox" checked={longImage} onChange={(e) => setLongImage(e.target.checked)} disabled={busy} />
          <span className="hint">拼成长图</span>
        </label>
      </div>

      <div className="row" style={{ marginTop: 12, gap: 10 }}>
        <button className="primary" onClick={() => void exportImages()} disabled={busy}>
          {busy ? '导出中…' : batch ? `批量导出 ${batch.length} 份 PDF` : '导出为图片'}
        </button>
        {caps?.fileSystem.directoryPicker && (
          <button type="button" onClick={() => void exportImages(true)} disabled={busy}>导出到目录</button>
        )}
        <span className="hint">仅渲染视口附近的页；导出范围{maxPages > 0 ? `最多 ${maxPages} 页` : '不限页数'}</span>
      </div>
      {exportTask && <ProgressBar item={exportTask} style={{ marginTop: 10 }} />}
      {notice && <div className="notice info" style={{ marginTop: 10 }}><span>✓</span><div>{notice}</div></div>}

      </>}
      <div
        aria-label={reorder ? '页面顺序' : undefined}
        ref={rootRef}
        style={{
          marginTop: 14,
          maxHeight: 620,
          overflowY: 'auto',
          border: '1px solid var(--line)',
          background: '#0a1014',
          padding: 12,
          display: reorder ? 'grid' : 'flex',
          gridTemplateColumns: reorder ? 'repeat(auto-fit, minmax(140px, 1fr))' : undefined,
          flexDirection: 'column',
          alignItems: 'center',
          gap: 12,
        }}
      >
        {pageNumbers.map((n, index) => (
          <div
            key={n}
            data-page={n}
            draggable={!!reorder && !reorder.disabled}
            onDragStart={reorder ? (event) => {
              draggedPage.current = n;
              event.dataTransfer.setData('text/plain', String(n));
              event.dataTransfer.effectAllowed = 'move';
            } : undefined}
            onDragEnd={reorder ? () => { draggedPage.current = null; } : undefined}
            onDragOver={reorder ? (event) => { if (draggedPage.current !== null) event.preventDefault(); } : undefined}
            onDrop={reorder ? (event) => {
              if (draggedPage.current === null) return;
              event.preventDefault();
              movePage(pageNumbers.indexOf(draggedPage.current), index);
              draggedPage.current = null;
            } : undefined}
            style={{ width: '100%', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 4 }}
          >
            <span className="hint mono" style={{ fontSize: 11 }}>{reorder ? `第 ${index + 1} 项 · 原第 ${n} 页` : `PAGE ${String(n).padStart(3, '0')}`}</span>
            {reorder && <div className="row" style={{ gap: 4 }}>
              <button type="button" disabled={reorder.disabled || index === 0}
                aria-label={`前移原第 ${n} 页`} onClick={() => movePage(index, index - 1)}>前移</button>
              <button type="button" disabled={reorder.disabled || index === pageNumbers.length - 1}
                aria-label={`后移原第 ${n} 页`} onClick={() => movePage(index, index + 1)}>后移</button>
            </div>}
            <div style={{ width: '100%', maxWidth: reorder ? undefined : 860, aspectRatio: '3 / 4', position: 'relative' }}>
              <canvas
                ref={setCanvasRef}
                width={0}
                height={0}
                style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', background: '#fff', border: '1px solid var(--line)' }}
              />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
