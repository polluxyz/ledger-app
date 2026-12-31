import { useEffect, useState } from 'react';
import { useMobileViewport } from '../app/use-mobile-viewport';
import { touchPopupPosition } from './touch-popup-position';

/** 支援自訂外觀時只調整原生單選選單的位置及高度。 */
export function useTouchSelect() {
  const mobile = useMobileViewport();
  const enhanced =
    mobile && typeof CSS !== 'undefined' && CSS.supports('appearance', 'base-select');
  const [focused, setFocused] = useState<HTMLSelectElement | null>(null);

  useEffect(() => {
    if (!enhanced || !focused) return;
    const update = () => place(focused);
    const viewport = window.visualViewport;
    window.addEventListener('resize', update);
    viewport?.addEventListener('resize', update);
    viewport?.addEventListener('scroll', update);
    return () => {
      window.removeEventListener('resize', update);
      viewport?.removeEventListener('resize', update);
      viewport?.removeEventListener('scroll', update);
    };
  }, [enhanced, focused]);

  return {
    focus: (field: HTMLSelectElement) => {
      if (enhanced) place(field);
      setFocused(field);
    },
    blur: () => setFocused(null),
    position: (field: HTMLSelectElement) => {
      if (enhanced) place(field);
    },
  };
}

function place(field: HTMLSelectElement) {
  if (field.multiple || field.size > 1 || field.disabled) return;
  const { opensAbove, height } = touchPopupPosition(field, field.options.length * 44 + 10);
  field.style.setProperty(
    '--dropdown-edge',
    opensAbove ? 'self-start span-self-end' : 'self-end span-self-end',
  );
  field.style.setProperty('--dropdown-height', `${height}px`);
}
