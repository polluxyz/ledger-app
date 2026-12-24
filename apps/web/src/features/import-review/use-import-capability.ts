/** 只在桌機已登入的可編輯帳本檢查正式匯入能力。 */
import {
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from 'react';
import type { LedgerSummary } from '@ledger/shared';
import { AuthContext } from '../auth/auth-context';
import { isLedgerWritable } from '../ledgers/use-ledgers';
import { probeImport, type ImportCapability } from './production-review-service';

const mobileQuery = '(max-width: 900px)';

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
export function useImportCapability(
  ledger: LedgerSummary | undefined,
  rejected = 0,
  getAccessGeneration?: () => number,
) {
  const token = useContext(AuthContext)?.token ?? null;
  const desktop = useImportDesktop();
  const ledgerId = desktop && token && isLedgerWritable(ledger) ? ledger?.id : undefined;
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((count) => count + 1), []);
  const context = useMemo(
    () => (token && ledgerId ? { token, ledgerId, attempt, rejected } : null),
    [token, ledgerId, attempt, rejected],
  );
  const [result, setResult] = useState<{
    context: NonNullable<typeof context>;
    status: ImportCapability;
    generation?: number;
  }>();
  useLayoutEffect(() => {
    if (!context) return;
    const request = new AbortController();
    const generation = getAccessGeneration?.();
    void probeImport(context.ledgerId, request.signal).then((status) => {
      if (!request.signal.aborted) setResult({ context, status, generation });
    });
    return () => request.abort();
  }, [context, getAccessGeneration]);
  const status = context
    ? result?.context === context
      ? result.status
      : undefined
    : token
      ? 'ledger-unavailable'
      : 'login-required';
  return {
    desktop,
    token,
    status,
    observed: context && result?.context === context ? result.status : undefined,
    generation: context && result?.context === context ? result.generation : undefined,
    available: status === undefined ? undefined : status === 'open',
    failed: status === 'unreachable',
    retry,
  };
}
