/** 送出失敗時，將鍵盤焦點放回原控制項或表單錯誤。 */
import { useLayoutEffect, useRef, type FormEvent } from 'react';

export function useFormSubmitFocus(saving: boolean, error: unknown) {
  const submission = useRef<{ form: HTMLFormElement; control: HTMLElement | null } | null>(null);

  useLayoutEffect(() => {
    const saved = submission.current;
    if (!saved || saving || !error) return;
    // 外層右欄也會解鎖。等瀏覽器準備繪製時，內外層控制項才都可聚焦。
    const frame = window.requestAnimationFrame(() => {
      submission.current = null;
      if (!saved.form.isConnected || saved.form.closest('[hidden], [inert]')) return;
      if (saved.control?.isConnected && !saved.control.matches(':disabled')) {
        saved.control.focus();
        if (document.activeElement === saved.control) return;
      }
      const previous = saved.form.previousElementSibling;
      const message =
        saved.form.querySelector<HTMLElement>('[role="alert"]') ??
        (previous instanceof HTMLElement && previous.matches('[role="alert"]') ? previous : null);
      if (message) {
        message.tabIndex = -1;
        message.focus();
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [saving, error]);

  return (event: FormEvent<HTMLFormElement>) => {
    const form = event.currentTarget;
    const active = document.activeElement;
    const submitter = (event.nativeEvent as SubmitEvent).submitter;
    const control =
      active instanceof HTMLElement && form.contains(active)
        ? active
        : submitter instanceof HTMLElement
          ? submitter
          : null;
    submission.current = { form, control };
  };
}
