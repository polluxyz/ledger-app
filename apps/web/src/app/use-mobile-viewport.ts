import { useSyncExternalStore } from 'react';

const mobileQuery = '(max-width: 900px)';

function subscribe(notify: () => void): () => void {
  const viewport = window.matchMedia?.(mobileQuery);
  viewport?.addEventListener?.('change', notify);
  return () => viewport?.removeEventListener?.('change', notify);
}

function matches(): boolean {
  return window.matchMedia?.(mobileQuery).matches ?? false;
}

/** 圓鈕、桌機助手和匯入使用相同的 900px 分界。 */
export function useMobileViewport(): boolean {
  return useSyncExternalStore(subscribe, matches);
}
