import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { DropZone } from '@/components/DropZone';
import { ErrorBanner } from '@/components/ErrorBanner';
import { LimitNotice } from '@/components/LimitNotice';
import { ProgressBar } from '@/components/tasks/ProgressBar';
import { getBackend } from '@/backend';
import { submitTask, taskOutputs, useQueue, useTaskProgress } from '@/state/queue';
import { useCapabilities } from '@/state/capabilities';
import { PdfPreview } from './PdfPreview';
import { formatBytes, isToolError } from '@/shared/errors';
import { outputSize } from '@/shared/byteBuffers';
import type { InputRef, PageRange, PdfMeta, TaskPayload, ToolError } from '@/backend/types';

function pdfError(error: unknown): ToolError {
  if (isToolError(error)) return error;
  return { code: 'IO', message: error instanceof Error ? error.message : String(error), retryable: true, desktopHint: false };
}

const ACCEPT = '.pdf';

type PdfAction = 'rotate' | 'split' | 'extractPages' | 'extractText' | 'extractImages' | 'merge' | 'render' | 'reorder' | 'encrypt' | 'decrypt';

export function PdfPage({ action }: { action: PdfAction }) {
  const [files, setFiles] = useState<InputRef[]>([]);
  const [meta, setMeta] = useState<PdfMeta | null>(null);

  const [runAction, setRunAction] = useState<PdfAction | null>(null);
  const [password, setPassword] = useState('');
  const [order, setOrder] = useState<number[]>([]);
  const passwordAction = action === 'encrypt' || action === 'decrypt';
  const useRanges = action === 'rotate' || action === 'split' || action.startsWith('extract');
  const multiple = action === 'merge' || action === 'render' || passwordAction;
  const [degrees, setDegrees] = useState(90);
  const [rangeText, setRangeText] = useState('');
  const [error, setError] = useState<ToolError | null>(null);
  const [result, setResult] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [outputStatus, setOutputStatus] = useState('');
  const [pdfTask, setTaskId] = useTaskProgress();
  const extractedText = pdfTask?.result?.text;
  const [probing, setProbing] = useState(false);
  const [probeError, setProbeError] = useState<ToolError | null>(null);
  const selectionVersion = useRef(0);
  const selectionProbe = useRef<AbortController | null>(null);
  const nativePicker = useCapabilities((state) => state.caps?.fileSystem.nativeFilePicker);
  const needsPreview = action === 'render' || action === 'reorder';
  const [localPreview, setLocalPreview] = useState<{ input: InputRef; file?: File }>();

  const runHintId = useId();

  useEffect(() => () => selectionProbe.current?.abort(), []);

  const onFiles = useCallback(async (refs: InputRef[], keepPassword = false) => {
    selectionVersion.current++;
    selectionProbe.current?.abort();
    selectionProbe.current = null;
    setRunAction(null);
    setTaskId(null);
    setOrder([]);
    if (!keepPassword || refs.length === 0) setPassword('');
    setError(null);
    setProbeError(null);
    setMeta(null);
    setLocalPreview(undefined);
    setResult(null);
    setOutputStatus('');
    setFiles(refs);
    const first = refs[0];
    setProbing(!!first);
    if (!first) return;
    const request = new AbortController();
    selectionProbe.current = request;
    const { signal } = request;
    try {
      const backend = await getBackend();
      if (signal.aborted) return;
      if (!backend.probePdf) throw new Error('当前后端不支持 PDF 探测');
      const preview = needsPreview && first.path && backend.probePdfWithPreview
        ? await backend.probePdfWithPreview(first, signal)
        : undefined;
      const nextMeta = preview?.meta ?? await backend.probePdf(first, signal);
      if (!signal.aborted) {
        if (preview) {
          setLocalPreview({ input: first, file: preview.file });
          if (!preview.file && !nextMeta.encrypted) {
            setError({ code: 'INPUT_TOO_LARGE', message: 'PDF 超过 64 MiB，无法在桌面版预览', retryable: false, desktopHint: false });
          }
        }
        setMeta(nextMeta);
        setOrder(Array.from({ length: nextMeta.pages }, (_, index) => index + 1));
      }
    } catch (e) {
      if (!signal.aborted) setProbeError(pdfError(e));
    } finally {
      if (selectionProbe.current === request) selectionProbe.current = null;
      if (!signal.aborted) setProbing(false);
    }
  }, [needsPreview, setTaskId]);

  function moveFile(index: number, offset: number) {
    const ordered = [...files];
    const file = ordered[index];
    const target = ordered[index + offset];
    if (!file || !target) return;
    ordered[index] = target;
    ordered[index + offset] = file;
    void onFiles(ordered);
  }

  const pick = useCallback(async () => {
    try {
      const refs = await (await getBackend()).pickFiles(ACCEPT, multiple);
      if (refs.length) await onFiles(refs);
    } catch (e) {
      setError(pdfError(e));
    }
  }, [onFiles, multiple]);

  const first = files[0];
  useEffect(() => {
    if (!needsPreview || !first?.path || !meta || meta.encrypted || localPreview?.input === first) return;
    let current = true;
    void (async () => {
      try {
        const backend = await getBackend();
        if (!backend.readPdf) throw new Error('当前后端不支持 PDF 预览');
        const bytes = await backend.readPdf(first);
        if (current) setLocalPreview({ input: first, file: new File([bytes], first.name, { type: 'application/pdf' }) });
      } catch (e) {
        if (current) setError(pdfError(e));
      }
    })();
    return () => { current = false; };
  }, [needsPreview, first, meta, localPreview]);
  const previewFile = first?.file ?? (localPreview?.input === first ? localPreview?.file : undefined);
  const previewBatch = action === 'render' && files.length > 1 ? files : undefined;

  const parseRanges = (): PageRange[] | null => {
    if (!rangeText.trim()) return action === 'split' ? null : [];
    const ranges: PageRange[] = [];
    for (const segment of rangeText.split(',')) {
      const match = /^(\d+)(?:\s*-\s*(\d+))?$/.exec(segment.trim());
      if (!match) return null;
      const from = Number(match[1]);
      const toInclusive = Number(match[2] ?? match[1]);
      if (from < 1 || toInclusive < from || toInclusive > (meta?.pages ?? 0)) return null;
      ranges.push({ from, toInclusive });
    }
    return ranges;
  };

  async function downloadText() {
    if (!pdfTask?.result || !extractedText) return;
    setOutputStatus('');
    setError(null);
    try {
      const outcome = await useQueue.getState().saveOutput(pdfTask.id, 0, { directDownload: true, saveAgain: true });
      if (outcome !== 'cancelled') setOutputStatus(`已导出 ${pdfTask.result.outputName}`);
    } catch {
      setError({ code: 'IO', message: '无法导出 TXT，请重试', retryable: true, desktopHint: false });
    }
  }

  const passwordBatch = passwordAction && files.length > 1;
  const ranges = useRanges ? parseRanges() : [];
  let cannotRun: string | null = null;
  if (busy) cannotRun = '正在处理 PDF，请稍候。';
  else if (!first) cannotRun = '请先选择 PDF 文件。';
  else if (probing) cannotRun = '正在读取 PDF 信息，请稍候。';
  else if (!meta && !(passwordBatch && probeError)) cannotRun = '无法读取此 PDF，请重新选择文件。';
  else if (action === 'encrypt' && !password.trim()) cannotRun = '请输入打开密码。';
  else if (action === 'encrypt' && new TextEncoder().encode(password).length > 127) cannotRun = '打开密码不能超过 127 字节。';
  else if (!passwordBatch && meta?.encrypted && action !== 'decrypt') {
    cannotRun = action === 'encrypt' ? '此 PDF 已加密，请先移除原密码。' : '请先使用「移除密码」解密此文件。';
  } else if (!passwordBatch && meta && !meta.encrypted && action === 'decrypt') {
    cannotRun = '此 PDF 未加密，无需移除密码。';
  } else if (action === 'merge' && files.length < 2) cannotRun = '合并至少需要 2 个 PDF。';
  else if (action === 'reorder' && !order.some((page, index) => page !== index + 1)) cannotRun = '请先调整页面顺序。';
  else if (action === 'split' && !rangeText.trim()) cannotRun = '请填写要拆分的页码范围。';
  else if (!ranges) cannotRun = '页码范围无效，请使用如 1-3,5 的格式，并且不能超过 PDF 页数。';

  async function run() {
    if (action === 'render' || !first || cannotRun || !ranges) return;
    setRunAction(action);
    setTaskId(null);
    setOutputStatus('');
    setBusy(true);
    setError(null);
    setResult(null);
    const selector = { ranges, oddOnly: false, evenOnly: false };

    let task: TaskPayload;
    switch (action) {
      case 'reorder':
        task = { kind: 'pdf.reorder', input: first, order };
        break;
      case 'encrypt':
      case 'decrypt':
        task = { kind: action === 'encrypt' ? 'pdf.encrypt' : 'pdf.decrypt', input: first, password };
        setPassword('');
        break;
      case 'rotate':
        task = { kind: 'pdf.rotate' as const, input: first, pages: selector, degrees };
        break;
      case 'split':
        task = { kind: 'pdf.split' as const, input: first, ranges };
        break;
      case 'extractPages':
        task = { kind: 'pdf.extract' as const, input: first, pages: selector, what: 'pages' as const };
        break;
      case 'extractText':
        task = { kind: 'pdf.extract' as const, input: first, pages: selector, what: 'text' as const };
        break;
      case 'extractImages':
        task = { kind: 'pdf.extract' as const, input: first, pages: selector, what: 'images' as const };
        break;
      case 'merge':
        task = { kind: 'pdf.merge' as const, inputs: files };
        break;
    }

    try {
      if ((task.kind === 'pdf.encrypt' || task.kind === 'pdf.decrypt') && files.length > 1) {
        const operation = task;
        const results = await Promise.allSettled(files.map(async (input, index) => {
          const stem = input.name.replace(/\.pdf$/i, '');
          const { id, result: out } = await submitTask({ ...operation, input }, { outputNamePrefix: `${stem}-${index + 1}-` });
          if (taskOutputs(out).length && await useQueue.getState().saveOutput(id, 0, { directDownload: true }) === 'cancelled') {
            throw new Error('未保存，可在任务中心重试');
          }
        }));
        const failures = results.flatMap((entry, index) => entry.status === 'rejected'
          ? [`${files[index]?.name}：${pdfError(entry.reason).message}`] : []);
        setResult(`已处理 ${files.length - failures.length} / ${files.length} 份 PDF${failures.length ? `。${failures.join('；')}` : ''}`);
        return;
      }
      const { id, result: out } = await submitTask(task, { onQueued: setTaskId });
      if (action === 'extractText') {
        setResult(`已提取 ${out.bytes.length} 字节文本`);
      } else if (out.savedOutputs?.length) {
        const firstOutput = out.savedOutputs[0]!;
        setResult(`已生成 ${firstOutput.path}${out.savedOutputs.length > 1 ? `（共 ${out.savedOutputs.length} 个文件）` : ''}`);
      } else {
        const outputs = taskOutputs(out);
        if (!outputs.some((output) => outputSize(output.bytes) > 0)) {
          setResult('选定页面没有可提取的嵌入图片');
          return;
        }
        const { saveOutput } = useQueue.getState();
        let saved = 0;
        for (const index of outputs.keys()) {
          if (await saveOutput(id, index, { directDownload: true }) !== 'cancelled') saved++;
        }
        if (outputs.length === 1 && saved) setResult(`已生成 ${out.outputName}（${formatBytes(out.bytes.length)}）`);
        else setResult(`已导出 ${saved} / ${outputs.length} 个文件${saved < outputs.length ? '，可在任务中心保存其余文件。' : ''}`);
      }
    } catch (e) {
      setError(pdfError(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="col" style={{ gap: 16 }}>
      <div className="card">
        <h2>导入 PDF</h2>
        <DropZone
          accept={ACCEPT}
          onFiles={(items) => void onFiles(items.map((file) => ({ file, name: file.name, size: file.size })))}
          onNativeFiles={nativePicker ? onFiles : undefined}
          onPick={pick}
          multiple={multiple}
          disabled={busy}
        />
        {action === 'merge' && files.length > 1 && (
          <ol aria-label="PDF 合并顺序" style={{ margin: '12px 0 0', paddingLeft: 22 }}>
            {files.map((file, index) => (
              <li key={index}>
                <span className="mono">{file.name}</span>{' '}
                <button type="button" className="ghost" onClick={() => moveFile(index, -1)}
                  disabled={busy || index === 0} aria-label={`上移第 ${index + 1} 个文件 ${file.name}`}>上移</button>{' '}
                <button type="button" className="ghost" onClick={() => moveFile(index, 1)}
                  disabled={busy || index === files.length - 1} aria-label={`下移第 ${index + 1} 个文件 ${file.name}`}>下移</button>
              </li>
            ))}
          </ol>
        )}
        {probing && action === 'render' && <p className="hint" role="status">正在读取 PDF 信息…</p>}
        {probeError && first && (
          <ErrorBanner error={{ ...probeError, message: `${first.name}：${probeError.message}` }} />
        )}
        {probeError && passwordBatch && <p className="hint">可移除无法读取的文件，或继续处理；批次会分别报告每份文件的结果。</p>}
        {meta && (
          <dl className="kv" style={{ marginTop: 12 }}>
            <dt>页数</dt><dd className="mono">{meta.pages}</dd>
            <dt>大小</dt><dd className="mono">{formatBytes(meta.bytes)}</dd>
            <dt>加密</dt><dd>{meta.encrypted ? '是' : '否'}</dd>
            <dt>版本</dt><dd className="mono">{meta.version}</dd>
          </dl>
        )}
      </div>

      <div className="card">
        <h2>{action === 'render' ? '渲染设置' : '处理设置'}</h2>

        {passwordAction && (
          <label className="row" style={{ gap: 8 }}>
            <span>打开密码</span>
            <input type="password" autoComplete={action === 'encrypt' ? 'new-password' : 'off'}
              value={password} onChange={(event) => setPassword(event.target.value)} disabled={busy} />
            <span className="hint">{action === 'encrypt' ? 'AES-256，最多 127 字节' : '仅限制编辑、打开时无需密码的 PDF 可留空'}</span>
          </label>
        )}
        {passwordAction && files.length > 0 && (
          <ul aria-label="批处理文件">{files.map((file, index) => (
            <li key={index}>
              <span className="mono">{file.name}</span>{' '}
              <button type="button" className="ghost" disabled={busy} aria-label={`移除第 ${index + 1} 个文件 ${file.name}`}
                onClick={() => void onFiles(files.filter((_, i) => i !== index), true)}>移除</button>
            </li>
          ))}</ul>
        )}
        {files.length > 1 && action === 'render' && (
          <ul aria-label="批处理文件">{files.map((file, index) => <li key={index}>{file.name}</li>)}</ul>
        )}
        {meta?.encrypted && action === 'render' && <p className="hint">请先使用「移除密码」解密此文件。</p>}
        {useRanges && (
          <div className="row" style={{ marginTop: 14, gap: 14 }}>
            <label className="row" style={{ gap: 8 }}>
              <span className="hint">页码范围</span>
              <input type="text" value={rangeText} disabled={busy} aria-describedby="pdf-range-help"
                onChange={(e) => setRangeText(e.target.value)} style={{ width: 160 }} />
            </label>
            <span className="hint" id="pdf-range-help">
              如 1-3,5 或 2{action !== 'split' && '，留空处理全部页面'}
            </span>
          </div>
        )}

        {action === 'rotate' && (
          <label className="row" style={{ marginTop: 10, gap: 8 }}>
            <span className="hint">角度</span>
            <select value={degrees} onChange={(e) => setDegrees(Number(e.target.value))}>
              <option value={90}>顺时针 90°</option>
              <option value={180}>180°</option>
              <option value={270}>逆时针 90°</option>
            </select>
          </label>
        )}

        {action !== 'render' && (
          <div className="row" style={{ marginTop: 16 }}>
            <button type="button" className="primary" onClick={run} disabled={cannotRun !== null}
              aria-describedby={cannotRun ? runHintId : undefined}>
              {busy ? '处理中…' : '执行'}
            </button>
            <span className="hint" id={runHintId} role="status">{cannotRun}</span>
          </div>
        )}
        {action !== 'render' && runAction === action && pdfTask && (
          <ProgressBar item={pdfTask} style={{ marginTop: 12 }} />
        )}
        {action === 'render' && (
          <div className="notice info" style={{ marginTop: 14 }}>
            <span>↓</span><div>渲染在下方「页面预览与图片导出」区完成：支持按需预览、DPI/格式选择、页码范围与长图拼接。</div>
          </div>
        )}
      </div>

      {(action === 'render' || action === 'reorder') && previewFile && meta && !meta.encrypted && (
        <PdfPreview key={selectionVersion.current} file={previewFile} pageCount={meta.pages} onError={setError}
          reorder={action === 'reorder' ? { order, setOrder, disabled: busy } : undefined}
          batch={previewBatch} />
      )}
      {action === 'render' && !previewFile && !error && !meta?.encrypted && (
        <div className="card"><span className="hint">{first ? '正在读取 PDF…' : '请选择 PDF 文件'}</span></div>
      )}

      <div role="status" hidden={runAction !== action || (!outputStatus && !result)}>
        {(outputStatus || result) && <div className="notice info">{outputStatus || result}</div>}
      </div>
      {error && (runAction === null || runAction === action) && <ErrorBanner error={error} />}
      {runAction === action && action === 'extractText' && extractedText !== undefined && (
        <div className="card">
          <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
            <h2 style={{ margin: 0 }}>提取的文本</h2>
            <button
              className="ghost"
              type="button"
              onClick={() => void downloadText()}
              disabled={!extractedText || pdfTask?.outputSaveStates?.[0] === 'saving'}
            >
              下载 TXT
            </button>
          </div>
          {extractedText.length > 0 && (
            <pre style={{ maxHeight: 320, overflow: 'auto' }} tabIndex={0} aria-label="PDF 提取文本">
              {extractedText}
            </pre>
          )}
          <LimitNotice kind="fidelity" title="文本提取说明">
            扫描件（纯图片 PDF）没有文本层，提取结果为空。复杂排版、分栏与表格的文本顺序可能错乱。
          </LimitNotice>
        </div>
      )}

      <LimitNotice kind="fidelity" title="PDF 处理说明">
        旋转、拆分、合并、提取和图片导出均在本机完成。
        {nativePicker && ' 编辑后的 PDF 保存到列表首份文件所在目录。'}
      </LimitNotice>
    </div>
  );
}
