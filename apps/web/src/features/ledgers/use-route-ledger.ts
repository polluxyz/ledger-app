/** 每次導覽只採用一次網址的帳本。取消切換時取代當前網址。 */
import { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useConfirmImportDiscard } from '../import-review/import-review-context';
import { useActiveLedger } from './use-active-ledger';

export function useRouteLedger() {
  const location = useLocation();
  const navigate = useNavigate();
  const { ledger, ledgers, isLoading, isFetching, error, setActiveLedgerId } = useActiveLedger();
  const confirmDiscard = useConfirmImportDiscard();
  const requestedId = new URLSearchParams(location.search).get('ledger')?.trim() || undefined;
  const requested = ledgers.find(({ id }) => id === requestedId);
  const [handledKey, setHandledKey] = useState<string | null>(null);
  const promptedKey = useRef<string | null>(null);
  const pending = handledKey !== location.key;
  const waitingForRequestedLedger =
    pending && requestedId !== undefined && !requested && Boolean(isLoading || isFetching || error);
  const switching = pending && Boolean(requested && requested.id !== ledger?.id);
  const replacingMissingLedger =
    pending &&
    requestedId !== undefined &&
    !requested &&
    !waitingForRequestedLedger &&
    Boolean(ledger);

  useEffect(() => {
    if (!pending || waitingForRequestedLedger || promptedKey.current === location.key) return;
    promptedKey.current = location.key;
    if (switching && requested && confirmDiscard()) setActiveLedgerId(requested.id);
    else if ((switching || replacingMissingLedger) && ledger) {
      const search = new URLSearchParams(location.search);
      search.set('ledger', ledger.id);
      void navigate(
        { pathname: location.pathname, search: search.toString(), hash: location.hash },
        { replace: true, state: location.state as unknown },
      );
    }
    setHandledKey(location.key);
  }, [
    pending,
    waitingForRequestedLedger,
    replacingMissingLedger,
    switching,
    location,
    requested,
    confirmDiscard,
    setActiveLedgerId,
    ledger,
    navigate,
  ]);

  return {
    settling: switching || waitingForRequestedLedger || replacingMissingLedger,
    waitingForRequestedLedger,
  };
}
