import { useLayoutEffect, type RefObject } from 'react';

/** 將手機原生視窗限制在鍵盤上方的可見區域。 */
export function useTouchViewport(ref: RefObject<HTMLDialogElement | null>, enabled: boolean) {
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!enabled || !dialog) return;
    const viewport = window.visualViewport;
    function update() {
      const top = viewport?.offsetTop ?? 0;
      const height = viewport?.height ?? window.innerHeight;
      dialog?.style.setProperty('--touch-top', `${top}px`);
      dialog?.style.setProperty('--touch-height', `${height}px`);
      dialog?.style.setProperty(
        '--touch-bottom',
        `${Math.max(0, window.innerHeight - height - top)}px`,
      );
    }
    update();
    viewport?.addEventListener('resize', update);
    viewport?.addEventListener('scroll', update);
    window.addEventListener('resize', update);
    return () => {
      viewport?.removeEventListener('resize', update);
      viewport?.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
      for (const key of ['--touch-top', '--touch-height', '--touch-bottom']) {
        dialog.style.removeProperty(key);
      }
    };
  }, [enabled, ref]);
}
