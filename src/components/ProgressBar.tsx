import type { CSSProperties } from 'react';
import type { Progress } from '../lib/backend/types';
import type { QueueItem } from '../store/queue';

const PHASE_LABEL: Record<Progress['phase'], string> = {
  queued: '排队中',
  decoding: '解码',
  transforming: '变换',
  encoding: '编码',
  writing: '写入',
  optimizing: '优化',
  finalizing: '收尾',
};

export function runningPercent(progress: Progress | null): number {
  if (!progress || progress.total <= 0) return 0;
  return Math.min(99, Math.max(0, (progress.done / progress.total) * 100));
}

export function ProgressBar({ item, style }: { item: QueueItem; style?: CSSProperties }) {
  const { status, progress, progressEstimated, progressBeforeCompletion } = item;
  if (status === 'queued') return <div className="hint" style={style}>排队中…</div>;
  if (!progress || (status !== 'running' && !progressBeforeCompletion)) return null;
  const completing = status === 'succeeded';
  const estimated = !completing && progressEstimated;
  const pct = completing ? 100 : runningPercent(progress);
  const label = estimated ? `估算 ${Math.round(pct)}%` : `${Math.round(pct)}%`;
  const phase = estimated ? '处理中' : PHASE_LABEL[progress.phase];
  const pageCount = !completing && !estimated && progress.unit === 'pages'
    ? ` · ${progress.done}/${progress.total} 页` : '';
  return (
    <div style={style}>
      <div className="row" style={{ justifyContent: 'space-between', marginBottom: 5 }}>
        <span className="hint">{phase}{pageCount}</span>
        <span className="hint mono">{label}</span>
      </div>
      <div
        className="progress"
        role="progressbar"
        aria-valuenow={Math.round(pct)}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label={estimated ? '任务估算进度' : '任务进度'}
        aria-valuetext={label}
      >
        <div
          className={completing ? 'progress-complete' : undefined}
          style={{
            width: `${pct}%`,
            '--progress-from': `${runningPercent(progressBeforeCompletion ?? null)}%`,
          } as CSSProperties}
        />
      </div>
    </div>
  );
}
