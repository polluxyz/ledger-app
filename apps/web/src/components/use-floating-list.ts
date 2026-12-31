import { useLayoutEffect, useRef } from 'react';
import { useMobileViewport } from '../app/use-mobile-viewport';
import { revealListOption, touchPopupPosition } from './touch-popup-position';

/** 手機清單依欄位定位，只在展開時追蹤捲動、點外與可見高度。 */
export function useFloatingList<T extends HTMLElement>(
  open: boolean,
  count: number,
  close: () => void,
) {
  const mobile = useMobileViewport();
  const menuRef = useRef<T>(null);
  const closeRef = useRef(close);
  useLayoutEffect(() => {
    closeRef.current = close;
  }, [close]);

  useLayoutEffect(() => {
    const menu = menuRef.current;
    const root = menu?.parentElement;
    const trigger = root?.querySelector<HTMLElement>('[role="combobox"]');
    if (!mobile || !open || !count || !menu || !root || !trigger) return;

    const viewport = window.visualViewport;
    menu.dataset.floatPicker = '';
    const place = () => {
      const { rect, gap, opensAbove, height, visible } = touchPopupPosition(
        trigger,
        menu.scrollHeight + 2,
      );
      if (rect.width === 0 || rect.height === 0) return;
      if (!visible || height < gap * 2) {
        closeRef.current();
        return;
      }
      menu.dataset.side = opensAbove ? 'above' : 'below';
      menu.style.maxHeight = `${height}px`;
      menu.style.insetBlockStart = opensAbove ? 'auto' : `${rect.bottom + gap}px`;
      menu.style.insetBlockEnd = opensAbove ? `${window.innerHeight - rect.top + gap}px` : 'auto';
      menu.style.left = `${rect.left}px`;
      menu.style.width = `${rect.width}px`;
    };
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !root?.contains(event.target)) closeRef.current();
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      closeRef.current();
      trigger?.focus({ preventScroll: true });
    }
    function onScroll(event: Event) {
      if (event.target !== menu) place();
    }

    place();
    const selected = menu.querySelector<HTMLElement>(
      '[data-committed="true"], [aria-selected="true"]:not([data-committed])',
    );
    if (selected) revealListOption(menu, selected);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(place);
    observer?.observe(trigger);
    observer?.observe(menu);
    root.addEventListener('keydown', escape, true);
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', place);
    viewport?.addEventListener('resize', place);
    viewport?.addEventListener('scroll', place);
    return () => {
      observer?.disconnect();
      root.removeEventListener('keydown', escape, true);
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', place);
      viewport?.removeEventListener('resize', place);
      viewport?.removeEventListener('scroll', place);
      delete menu.dataset.floatPicker;
      delete menu.dataset.side;
      for (const property of [
        'max-height',
        'inset-block-start',
        'inset-block-end',
        'left',
        'width',
      ]) {
        menu.style.removeProperty(property);
      }
    };
  }, [mobile, open, count]);

  return menuRef;
}
