import { useEffect, useMemo, useRef, useState } from 'react';
import type { LedgerSummary } from '@ledger/shared';
import { useMobileViewport } from '../../app/use-mobile-viewport';
import { Button } from '../../components/Button';
import { Dialog } from '../../components/Dialog';
import { FormError } from '../../components/FormError';
import { createIdempotencyKey } from '../../lib/idempotency-key';
import { getAvatarLabels } from '../../lib/avatar-labels';
import { AnimatedDisclosure } from './AnimatedDisclosure';
import { DebtEntriesList } from './DebtEntriesList';
import { DebtEntryForm } from './DebtEntryForm';
import {
  counterpartyKey,
  entryPagesKey,
  mergeDebtEntryPages,
  useCounterparty,
  useCounterpartyEntryPages,
  useForgiveCounterparty,
} from './use-debts';
import { LedgerSourceList } from './LedgerSourceList';
import { isLedgerWritable, useLedgers } from '../ledgers/use-ledgers';
import styles from './CounterpartyDetail.module.css';

interface CounterpartyDetailProps {
  ledger: LedgerSummary;
  counterpartyId: string;
  mode: 'overview' | 'personal';
  /** 對象列已算好的頭貼字；展開區沿用它，列上與展開後才會是同一個字。 */
  counterpartyLabel?: string;
  onEditSplit?: (splitId: string) => void;
}

/**
 * 對象列展開後的明細。
 *
 * ## 為什麼不再顯示重複的箭頭與標題（debts-tabs2）
 *
 * 外層列已經有對象名稱與借貸箭頭，展開後直接進入共享帳本來源或未還清紀錄，
 * 避免視覺重複。歷史紀錄已統整到「歷史」子分頁，明細底部不再提供歷史展開。
 */
export function CounterpartyDetail({
  ledger,
  counterpartyId,
  mode,
  counterpartyLabel,
  onEditSplit,
}: CounterpartyDetailProps) {
  const mobile = useMobileViewport();
  const counterparty = useCounterparty(counterpartyId);
  const entries = useCounterpartyEntryPages(counterpartyId, 'outstanding');
  const ledgers = useLedgers(true);
  const forgive = useForgiveCounterparty();
  const { reset: resetForgive } = forgive;
  const writableLedgerIds = useMemo(
    () => new Set((ledgers.data ?? []).filter(isLedgerWritable).map((item) => item.id)),
    [ledgers.data],
  );

  const [forgiveKey, setForgiveKey] = useState<string | null>(null);
  const [forgiveDismissed, setForgiveDismissed] = useState(false);
  const [entryFormOpen, setEntryFormOpen] = useState(false);
  const forgiveSubmitting = useRef(false);
  const person = counterparty.data;
  const canWrite = mode === 'personal' && isLedgerWritable(ledger);
  const canForgive = canWrite && person !== undefined && person.balance > 0;
  const balanceUnavailable = counterparty.fetchStatus !== 'idle' || counterparty.isError;
  const undoReading = counterparty.fetchStatus !== 'idle' || entries.fetchStatus !== 'idle';
  const forgiveInvalid = forgiveKey !== null && !canForgive && !forgive.isPending;

  useEffect(() => {
    if (forgiveInvalid) {
      // 免除資格失效就結束這次操作，下次手動開窗會拿到新鍵。
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setForgiveKey(null);
      resetForgive();
    }
  }, [forgiveInvalid, resetForgive]);

  function clearForgive() {
    setForgiveKey(null);
    resetForgive();
  }

  function closeForgive() {
    if (forgiveSubmitting.current) {
      setForgiveDismissed(true);
    } else {
      clearForgive();
    }
  }

  async function confirmForgive() {
    if (!forgiveKey || !canForgive || balanceUnavailable || forgiveSubmitting.current) {
      return;
    }
    forgiveSubmitting.current = true;
    try {
      await forgive.mutateAsync({
        counterpartyId,
        ledgerId: ledger.id,
        idempotencyKey: forgiveKey,
      });
      clearForgive();
    } catch {
      // 保留這次的鍵，讓重試延續同一次免除操作。
      setForgiveDismissed(false);
    } finally {
      forgiveSubmitting.current = false;
    }
  }

  if (counterparty.isLoading) {
    return <p className={styles.status}>載入中…</p>;
  }
  if (!person) {
    return counterparty.error ? <FormError error={counterparty.error} /> : null;
  }

  const { ledgerParts } = person;
  const entryFormId = `counterparty-entry-form-${counterpartyId}`;
  const outstandingEntries = mergeDebtEntryPages(entries.data?.pages ?? []);
  const computedLabels = getAvatarLabels([
    '我',
    person.displayName,
    ...ledgerParts.map((source) => source.personName),
  ]);
  const avatarLabels =
    counterpartyLabel === undefined
      ? computedLabels
      : new Map([...computedLabels, [person.displayName, counterpartyLabel]]);

  return (
    <div className={styles.detail}>
      {counterparty.error && <FormError error={counterparty.error} />}
      <section className={styles.entries}>
        {counterparty.isError ? null : entries.isLoading ? (
          <p className={styles.status}>載入中…</p>
        ) : entries.error ? (
          <FormError error={entries.error} />
        ) : outstandingEntries.length === 0 ? (
          <p className={styles.empty}>目前沒有未還清紀錄。</p>
        ) : null}
        <DebtEntriesList
          entries={outstandingEntries}
          balance={person.balance}
          undoReads={[
            { queryKey: counterpartyKey(counterpartyId), data: counterparty.data },
            { queryKey: entryPagesKey(counterpartyId, 'outstanding'), data: entries.data },
          ]}
          editable={mode === 'personal'}
          fallbackEditable={canWrite}
          writableLedgerIds={writableLedgerIds}
          displayName={person.displayName}
          avatarLabels={avatarLabels}
          onEditSplit={onEditSplit}
        />
        {!counterparty.isError && entries.hasNextPage && (
          <div className={styles.loadMore}>
            <Button
              type="button"
              variant="secondary"
              disabled={undoReading}
              onClick={() => void entries.fetchNextPage({ cancelRefetch: false })}
            >
              {entries.isFetchingNextPage ? '載入中…' : '載入更多'}
            </Button>
          </div>
        )}
      </section>

      {!counterparty.isError && mode === 'overview' && ledgerParts.length > 0 && (
        <section className={styles.sharedLedgers}>
          <LedgerSourceList
            sources={ledgerParts}
            readOnly
            reserveActionColumn={canWrite}
            avatarLabels={avatarLabels}
          />
        </section>
      )}

      {/* 操作放在最下面靠右：先看完紀錄再決定要不要記一筆（開發者 2026-10-09）。 */}
      {canWrite && !counterparty.isError && (
        <div className={styles.actions}>
          <Button
            type="button"
            variant="secondary"
            aria-expanded={entryFormOpen}
            aria-controls={entryFormId}
            onClick={() => setEntryFormOpen((open) => !open)}
          >
            記一筆
          </Button>
          {(canForgive || forgive.isPending) && (
            <Button
              type="button"
              variant="secondary"
              onClick={() => {
                setForgiveDismissed(false);
                if (!forgiveSubmitting.current) {
                  setForgiveKey(createIdempotencyKey());
                }
              }}
            >
              免除剩餘
            </Button>
          )}
        </div>
      )}

      {canWrite && !counterparty.isError && (
        <AnimatedDisclosure
          id={entryFormId}
          open={entryFormOpen}
          className={styles.entryFormDisclosure}
        >
          <DebtEntryForm
            ledger={ledger}
            standalone={mobile && entryFormOpen}
            submitVariant={mobile ? 'primary' : 'secondary'}
            initialCounterpartyName={person.displayName}
            onCancel={() => setEntryFormOpen(false)}
            onSaved={() => setEntryFormOpen(false)}
          />
        </AnimatedDisclosure>
      )}

      <Dialog
        open={forgiveKey !== null && !forgiveDismissed && !forgiveInvalid}
        title="免除剩餘"
        onClose={closeForgive}
      >
        <div className={styles.entries}>
          <FormError error={forgive.error} />
          <div className={styles.actions}>
            <Button
              type="button"
              variant="secondary"
              disabled={forgive.isPending}
              onClick={closeForgive}
            >
              取消
            </Button>
            <Button
              type="button"
              disabled={forgive.isPending || balanceUnavailable || !canForgive}
              onClick={() => void confirmForgive()}
            >
              {forgive.isPending ? '處理中…' : '免除'}
            </Button>
          </div>
        </div>
      </Dialog>
    </div>
  );
}
