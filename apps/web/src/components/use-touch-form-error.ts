import { useLayoutEffect, type RefObject } from 'react';

/** 手機送出失敗時，捲回表單錯誤並把焦點移到訊息。 */
export function useTouchFormError(ref: RefObject<HTMLElement | null>, error: unknown) {
  useLayoutEffect(() => {
    if (!error) return;
    const dialog = ref.current?.closest<HTMLDialogElement>(
      'dialog:is([data-touch-panel], [data-touch-standalone]):modal',
    );
    if (!dialog || dialog.querySelector('dialog:modal')) return;
    const frame = window.requestAnimationFrame(() => {
      const message = ref.current?.querySelector<HTMLElement>('[role="alert"]');
      if (!message) return;
      dialog.scrollTop = 0;
      message.tabIndex = -1;
      message.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [error, ref]);
}
