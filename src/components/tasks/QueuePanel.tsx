import { useCallback, useId, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { TaskPayload } from '@/backend/types';
import { getBackend } from '@/backend';
import { messageOf } from '@/shared/errors';
import { useCapabilities } from '@/state/capabilities';
import { canClearItem, hasPendingOutputs, isActive, pendingOutputRefs, saveOutputBatch, useQueue, type QueueItem } from '@/state/queue';
import { TaskCard } from './TaskCard';
import { runningPercent } from './ProgressBar';

/** 批量队列面板：单任务进度 + 总进度 + 队列级暂停 */
export function QueuePanel({ kind, prioritizePending = false }: { kind?: TaskPayload['kind']; prioritizePending?: boolean }) {
  const [selection, setSelection] = useState<QueueItem | null>(null);
  const [feedback, setFeedback] = useState('');
  const confirmation = useRef<HTMLDialogElement>(null);
  const status = useRef<HTMLParagraphElement>(null);
  const dialogTitle = useId();
  const dialogDescription = useId();
  const showResultsFirst = useQueue((state) => prioritizePending && state.items.some(hasPendingOutputs));

  const remove = useCallback((item: QueueItem) => {
    if (useQueue.getState().remove(item.id)) {
      setFeedback(hasPendingOutputs(item) ? '已移除任务，并丢弃未保存的结果。' : '已从队列移除任务。');
      status.current?.focus({ preventScroll: true });
    }
  }, []);

  const requestRemoval = useCallback((item: QueueItem) => {
    if (!hasPendingOutputs(item)) {
      remove(item);
      return;
    }
    setSelection(item);
    confirmation.current?.showModal();
  }, [remove]);

  const active = <ActiveTasks key="active" kind={kind} onRemove={requestRemoval} />;
  const finished = <FinishedTasks key="finished" kind={kind} onRemove={requestRemoval} />;

  return (
    <>
      <p className="hint queue-feedback" role="status" ref={status} tabIndex={-1}>{feedback}</p>
      <dialog
        ref={confirmation}
        className="queue-remove-dialog"
        aria-labelledby={dialogTitle}
        aria-describedby={dialogDescription}
        onClose={() => setSelection(null)}
      >
        <h2 id={dialogTitle}>移除任务并丢弃结果？</h2>
        <p id={dialogDescription}>尚未保存的结果将被丢弃，移除后无法恢复。</p>
        <form method="dialog" className="row" onSubmit={(event) => {
          if ((event.nativeEvent as SubmitEvent).submitter?.getAttribute('value') !== 'remove' || !selection) return;
          event.preventDefault();
          confirmation.current?.close();
          remove(selection);
        }}>
          <button type="submit" value="cancel" autoFocus>取消</button>
          <button type="submit" value="remove" className="danger">丢弃并移除</button>
        </form>
      </dialog>
      {showResultsFirst ? [finished, active] : [active, finished]}
    </>
  );
}

type TaskListProps = { kind?: TaskPayload['kind']; onRemove: (item: QueueItem) => void };

function ActiveTasks({ kind, onRemove }: TaskListProps) {
  const active = useQueue(useShallow((state) => state.items.filter((item) => isActive(item) && (!kind || item.task.kind === kind))));
  const paused = useQueue((state) => state.paused);
  const setPaused = useQueue((state) => state.setPaused);
  if (!active.length) return null;

  const runningCount = active.filter((item) => item.status === 'running').length;
  const overall = active.reduce((sum, { progress }) => sum + runningPercent(progress), 0) / active.length;
  const hasEstimate = active.some((item) => item.status === 'running' && item.progressEstimated);

  return (
    <div className="card">
      <h2>队列 · {active.length} 项</h2>
      <div className="row" style={{ marginBottom: 12 }}>
        <span className="hint mono">
          总进度{hasEstimate ? '（含估算）' : ''} {overall.toFixed(0)}% · 运行中 {runningCount}
        </span>
        <span className="grow" />
        <button onClick={() => setPaused(!paused)} className="ghost">
          {paused ? '继续队列' : '暂停队列（不取新任务）'}
        </button>
      </div>
      <div className="progress" style={{ marginBottom: 14 }}>
        <div style={{ width: `${overall}%` }} />
      </div>
      {active.map((item) => (
        <TaskCard key={item.id} item={item} onRemove={onRemove} />
      ))}
    </div>
  );
}

function FinishedTasks({ kind, onRemove }: TaskListProps) {
  const finished = useQueue(useShallow((state) => state.items.filter((item) => !isActive(item) && (!kind || item.task.kind === kind))));
  const clearFinished = useQueue((state) => state.clearFinished);
  const canPickDirectory = useCapabilities((state) => state.caps?.fileSystem.directoryPicker);
  const [savingBatch, setSavingBatch] = useState(false);
  const [saveNotice, setSaveNotice] = useState('');
  const batchLock = useRef(false);
  if (!finished.length) return null;

  const clearable = finished.filter(canClearItem).length;
  const pending = finished.length - clearable;
  const pendingFiles = finished.flatMap(pendingOutputRefs);

  async function saveToDirectory() {
    if (batchLock.current) return;
    batchLock.current = true;
    setSavingBatch(true);
    setSaveNotice('');
    try {
      const directory = await (await getBackend()).pickOutputDirectory?.();
      if (!directory) return;
      const { saved, total, errors } = await saveOutputBatch(pendingFiles, { directory });
      setSaveNotice(`已保存 ${saved} / ${total} 个文件${errors.length ? `。${errors.join('；')}` : ''}`);
    } catch (error) {
      setSaveNotice(`无法选择输出目录。${messageOf(error)}`);
    } finally {
      batchLock.current = false;
      setSavingBatch(false);
    }
  }

  return (
    <div className="card finished-tasks" data-pending={pending > 0}>
      <div className="finished-tasks-header">
        <div>
          <h2>{pending > 0 ? `待保存 · ${pending} 项` : `已完成 · ${finished.length} 项`}</h2>
          {pending > 0 && <p className="hint">共 {finished.length} 项已结束，清理会保留待保存结果。</p>}
        </div>
        <div className="row">
          {canPickDirectory && (pendingFiles.length > 1 || savingBatch) && (
            <button type="button" className="primary" onClick={() => void saveToDirectory()} disabled={savingBatch}>
              {savingBatch ? '正在批量保存…' : `保存 ${pendingFiles.length} 个文件到目录`}
            </button>
          )}
          <button type="button" onClick={() => clearFinished(kind)} disabled={clearable === 0}>清除已完成</button>
        </div>
      </div>
      {saveNotice && <p className="hint" role="status">{saveNotice}</p>}
      {finished.map((item) => (
        <TaskCard key={item.id} item={item} onRemove={onRemove} />
      ))}
    </div>
  );
}
