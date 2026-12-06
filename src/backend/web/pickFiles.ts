import type { InputRef } from '../types';

export function pickWebFiles(accept: string, multiple: boolean): Promise<InputRef[]> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.multiple = multiple;
    input.hidden = true;

    let focusTimer: ReturnType<typeof setTimeout> | undefined;
    const onFocus = () => {
      // Older browsers may only return focus when the picker is dismissed.
      focusTimer = setTimeout(() => {
        if (!input.files?.length) finish([]);
      }, 300);
    };
    const finish = (files: InputRef[]) => {
      window.removeEventListener('focus', onFocus);
      clearTimeout(focusTimer);
      input.remove();
      resolve(files);
    };
    input.addEventListener('change', () => {
      finish(Array.from(input.files ?? [], (file) => ({ file, name: file.name, size: file.size })));
    }, { once: true });
    input.addEventListener('cancel', () => finish([]), { once: true });
    window.addEventListener('focus', onFocus, { once: true });
    document.body.appendChild(input);
    input.click();
  });
}
