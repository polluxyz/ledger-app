/** 只在桌機已登入的可編輯帳本檢查正式匯入能力。 */
import { useContext, useLayoutEffect, useMemo, useState, useSyncExternalStore } from 'react';
import type { LedgerSummary } from '@ledger/shared';
import { AuthContext } from '../auth/auth-context';
import { isLedgerWritable } from '../ledgers/use-ledgers';
import { probeImport } from './production-review-service';

const mobileQuery = '(max-width: 899px)';

function subscribe(notify: () => void) {
  const viewport = window.matchMedia?.(mobileQuery);
  viewport?.addEventListener?.('change', notify);
  return () => viewport?.removeEventListener?.('change', notify);
}

function isDesktop() {
  return !window.matchMedia?.(mobileQuery).matches;
}

export function useImportDesktop() {
  return useSyncExternalStore(subscribe, isDesktop);
}

/** 帳本或登入憑證改變後，上一個探測結果立即失效。 */
export function useImportCapability(ledger: LedgerSummary | undefined) {
  const token = useContext(AuthContext)?.token ?? null;
  const desktop = useImportDesktop();
  const ledgerId = desktop && token && isLedgerWritable(ledger) ? ledger?.id : undefined;
  const context = useMemo(
    () => (token && ledgerId ? { token, ledgerId } : null),
    [token, ledgerId],
  );
  const [result, setResult] = useState<{
    context: NonNullable<typeof context>;
    available: boolean;
  }>();
  useLayoutEffect(() => {
    if (!context) return;
    const request = new AbortController();
    void probeImport(context.ledgerId, request.signal).then((available) => {
      if (!request.signal.aborted) setResult({ context, available });
    });
    return () => request.abort();
  }, [context]);
  const available = context ? (result?.context === context ? result.available : undefined) : false;
  return { desktop, token, available };
}
