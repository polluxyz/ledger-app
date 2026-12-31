/** 依可見畫面和固定操作列，計算浮動清單可用的垂直空間。 */
const popupGap = 6;
const popupMaxHeight = 240;

export function touchPopupPosition(trigger: HTMLElement, preferredHeight: number) {
  const rect = trigger.getBoundingClientRect();
  const view = window.visualViewport;
  const viewportTop = view?.offsetTop ?? 0;
  const viewportBottom = viewportTop + (view?.height ?? window.innerHeight);
  const dialog = trigger.closest('dialog:modal');
  const header = dialog
    ? [...dialog.querySelectorAll('[data-touch-header]')].find(
        (element) => element.getClientRects().length > 0,
      )
    : document.querySelector('[data-touch-topbar]');
  const footer = dialog
    ? [...dialog.querySelectorAll<HTMLElement>('[data-touch-actions]')].find(
        (element) =>
          element.getClientRects().length > 0 && getComputedStyle(element).position === 'fixed',
      )
    : document.querySelector('[data-mobile-navigation]');
  const topLimit = Math.max(viewportTop, header?.getBoundingClientRect().bottom ?? viewportTop);
  const bottomLimit = Math.min(
    viewportBottom,
    footer?.getBoundingClientRect().top ?? viewportBottom,
  );
  const above = rect.top - topLimit - popupGap * 2;
  const below = bottomLimit - rect.bottom - popupGap * 2;
  const opensAbove = below < Math.min(preferredHeight, popupMaxHeight) && above > below;
  return {
    rect,
    gap: popupGap,
    opensAbove,
    height: Math.max(0, Math.min(popupMaxHeight, opensAbove ? above : below)),
    visible: rect.bottom > topLimit && rect.top < bottomLimit,
  };
}

/** 捲動清單的作用中選項，保留外層表單的捲動位置。 */
export function revealListOption(list: HTMLElement, option: HTMLElement) {
  // 清單展開動畫會縮放畫面座標。捲動量要用清單內未縮放的位置。
  const top = option.offsetTop;
  const bottom = top + option.offsetHeight;
  if (top < list.scrollTop) list.scrollTop = top;
  else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
}
