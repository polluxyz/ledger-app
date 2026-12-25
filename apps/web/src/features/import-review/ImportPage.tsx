/** 正式桌機路由。帳本與登入狀態決定審核工作區的生命週期。 */
import { useEffect, useLayoutEffect, useMemo } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useLocation, useSearchParams } from 'react-router-dom';
import { PageContent } from '../../components/PageContent';
import { PageHeader } from '../../components/PageHeader';
import { invalidateAfterMoneyWrite } from '../../lib/invalidate-after-money-write';
import { categoriesKey } from '../categories/use-categories';
import { LedgerSwitcher } from '../ledgers/LedgerSwitcher';
import { useActiveLedger } from '../ledgers/use-active-ledger';
import { discardImportIntake, importIntakeId, readImportIntake } from './import-intake';
import { ImportReviewApp } from './ImportReviewApp';
import { createProductionReviewService } from './production-review-service';
import { useImportCapability } from './use-import-capability';

export default function ImportPage() {
  const { ledger, isLoading } = useActiveLedger();
  const { available, status, token, desktop } = useImportCapability(ledger ?? undefined);
  const checking = isLoading || available === undefined;
  const importClosed = status === 'not-open';
  const queryClient = useQueryClient();
  const [params, setParams] = useSearchParams();
  const intakeId = importIntakeId(useLocation().state);
  const ledgerId = ledger?.id;
  const routeLedger = params.get('ledger');
  useLayoutEffect(() => {
    if (available === false || !readImportIntake(intakeId, ledgerId, token))
      discardImportIntake(intakeId);
  }, [available, intakeId, ledgerId, token]);
  useEffect(() => {
    if (ledgerId && routeLedger && routeLedger !== ledgerId) {
      setParams({}, { replace: true });
    }
  }, [ledgerId, routeLedger, setParams]);
  const service = useMemo(
    () =>
      token && ledgerId && (available || importClosed)
        ? createProductionReviewService(ledgerId)
        : null,
    [token, ledgerId, available, importClosed],
  );
  const batchId = routeLedger === ledgerId ? params.get('batch') : null;
  if (!service || !ledger || !token) {
    return (
      <PageContent>
        <PageHeader title="交易匯入" />
        {/* 工作區掛載時會換掉這個選單。等檢查完成，避免打開的選單突然消失。 */}
        {desktop && !checking && <LedgerSwitcher />}
        <p role="status">
          {!desktop
            ? '請使用桌機開啟匯入審核。'
            : checking
              ? '讀取匯入服務中。'
              : '這本帳本目前無法使用交易匯入。'}
        </p>
      </PageContent>
    );
  }
  return (
    <ImportReviewApp
      identity={token}
      production={{
        ledgerId: ledger.id,
        ledgerName: ledger.name,
        ledgerControl: <LedgerSwitcher />,
        service,
        intakeId: importClosed ? undefined : intakeId,
        importClosed,
        historyTarget: batchId
          ? { batchId, confirmationId: params.get('confirmation') ?? undefined }
          : undefined,
        onMoneyWrite: () => {
          invalidateAfterMoneyWrite(queryClient);
          void queryClient.invalidateQueries({ queryKey: categoriesKey(ledger.id) });
        },
      }}
    />
  );
}
