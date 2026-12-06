import { getCurrentWindow } from '@tauri-apps/api/window';
import { confirm } from '@tauri-apps/plugin-dialog';

export function confirmDesktopClose(hasUnsavedResults: () => boolean): Promise<() => void> {
  let confirming = false;
  return getCurrentWindow().onCloseRequested(async (event) => {
    if (confirming) {
      event.preventDefault();
      return;
    }
    if (!hasUnsavedResults()) return;

    confirming = true;
    try {
      const discard = await confirm('还有未保存的结果。关闭窗口将丢弃这些结果。', {
        title: '关闭工具箱？', kind: 'warning', okLabel: '丢弃并关闭', cancelLabel: '继续保存',
      });
      if (!discard) event.preventDefault();
    } catch {
      event.preventDefault();
    } finally {
      confirming = false;
    }
  });
}
