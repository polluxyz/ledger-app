/** 一般交易的匯入來源。只有目前帳本及登入身分取得的回應能顯示。 */
import { useContext, useLayoutEffect, useState } from 'react';
import type { LedgerSummary } from '@ledger/shared';
import { RightPanelContext } from '../../app/right-panel-context';
import { sourceLabel } from './import-history-display';
import type { ImportSource } from './import-accounting';
import { importSources } from './production-review-service';
import { useImportCapability } from './use-import-capability';
import styles from './ImportReview.module.css';

export function TransactionImportSources({
  ledger,
  transactionId,
  onRecord,
}: {
  ledger: LedgerSummary;
  transactionId: string;
  onRecord?: (batchId: string, confirmationId: string) => void;
}) {
  const { status, token } = useImportCapability(ledger);
  if ((status !== 'open' && status !== 'not-open') || !token) return null;
  return (
    <SourceList
      key={JSON.stringify([token, ledger.id, transactionId])}
      ledgerId={ledger.id}
      transactionId={transactionId}
      onRecord={onRecord}
    />
  );
}

function SourceList({
  ledgerId,
  transactionId,
  onRecord,
}: {
  ledgerId: string;
  transactionId: string;
  onRecord?: (batchId: string, confirmationId: string) => void;
}) {
  const open = useContext(RightPanelContext)?.openAssistantRecord;
  const [sources, setSources] = useState<ImportSource[]>([]);
  useLayoutEffect(() => {
    const request = new AbortController();
    void importSources(ledgerId, transactionId, request.signal)
      .then((data) => {
        if (!request.signal.aborted) setSources(data);
      })
      .catch(() => {
        // 來源查不到時保留既有的交易操作。
        if (!request.signal.aborted) setSources([]);
      });
    return () => request.abort();
  }, [ledgerId, transactionId]);
  if (!sources.length) return null;
  return (
    <details className={styles.sourceLinks}>
      <summary>匯入來源</summary>
      <ul>
        {sources.map(({ batchId, confirmationId, source }) => (
          <li key={`${batchId}:${source.documentId}:${source.ordinal}`}>
            {sourceLabel(source)} ·{' '}
            <button
              type="button"
              disabled={!onRecord && !open}
              onClick={() => {
                if (onRecord) onRecord(batchId, confirmationId);
                else open?.({ ledgerId, batchId, confirmationId });
              }}
            >
              回查匯入紀錄
            </button>
          </li>
        ))}
      </ul>
    </details>
  );
}
