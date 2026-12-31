/** 將同批與帳本的轉帳比對整理成桌機候選及已保存的兩端。 */
import type { ImportMatchingCatalog } from './import-matching.service';
import { transferDayGap, transferDays } from './import-reconciliation-candidates';
import { transferDateValues } from './import-reconciliation-drafts';
import { integer } from './import-reconciliation-amounts';
import type { ReconciliationOptions, ReviewRow } from './import-reconciliation.types';
import { displayMoney, rowId } from './import-review-view';
import { taiwanDay } from './import-recognition-day';

function candidateDate(date = ''): string {
  if (!date.includes('T')) return date;
  const time = Date.parse(date);
  return Number.isFinite(time)
    ? new Date(taiwanDay(time) * 86_400_000).toISOString().slice(0, 10)
    : '';
}

export function desktopTransfers(
  page: readonly ReviewRow[],
  rows: readonly ReviewRow[],
  options: ReconciliationOptions,
  accounts: ImportMatchingCatalog['accounts'],
) {
  const rowByDraft = new Map(rows.flatMap((row) => row.draftIds.map((id) => [id, row] as const)));
  const accountNames = new Map(accounts.map(({ id, name }) => [id, name]));
  const account = (id?: string) => (id ? (accountNames.get(id) ?? '') : '');
  const pairs = new Map(
    (options.transfers ?? []).flatMap(
      (pair) =>
        [
          [pair.fromDraftId, pair],
          [pair.toDraftId, pair],
        ] as const,
    ),
  );
  const singles = new Set(options.singleTransferDraftIds);
  const accountsFor = (id: string) =>
    rowByDraft.get(id)?.drafts.find((draft) => draft.id === id)?.accountId;
  return new Map(
    page.flatMap((row) => {
      const draft = row.drafts[0];
      if (!draft || row.drafts.length !== 1) return [];
      const { id, accountId } = draft;
      const pair = pairs.get(id);
      const counterpart =
        row.resolvedCounterpartDraftIds?.includes(id) &&
        row.duplicates.find(
          ({ id: otherId }) => options.details?.[otherId]?.transferAccountId === accountId,
        );
      const single =
        options.details?.[id]?.transferAccountId ||
        (singles.has(id) ? draft.transferAccountId : undefined) ||
        (counterpart ? accountsFor(counterpart.id) : undefined);
      const link = pair?.existingId ?? options.transferLinks?.[id];
      const linked = row.duplicates.find((item) => item.id === link)?.details.transferMatch;
      const signed = integer(draft.amountMinor);
      const [sourceAccount, destinationAccount] = signed
        ? signed > 0n
          ? [single, accountId]
          : [accountId, single]
        : [];
      const state = link ? 'LINK' : pair ? 'PAIR' : single ? 'ACCOUNT' : undefined;
      const otherDraftId = pair && (pair.fromDraftId === id ? pair.toDraftId : pair.fromDraftId);
      const from = pair ? accountsFor(pair.fromDraftId) : (linked?.accountId ?? sourceAccount);
      const to = pair
        ? accountsFor(pair.toDraftId)
        : (linked?.transferAccountId ?? destinationAccount);
      const days = transferDays(transferDateValues(draft));
      const gap = (other: Parameters<typeof transferDays>[0]) => {
        const value = transferDayGap(days, transferDays(other));
        return Number.isFinite(value) ? value : null;
      };
      const candidates = row.transferCandidates.flatMap((otherId) => {
        const other = rowByDraft.get(otherId);
        const value = other?.drafts.find((item) => item.id === otherId);
        if (!other || !value) return [];
        return [
          {
            id: otherId,
            kind: 'PAIR' as const,
            documentId: other.documentId,
            date: value.date ?? '',
            title: other.title,
            account: account(value.accountId),
            money: displayMoney(value),
            dayGap: gap(transferDateValues(value)),
            canLink: false,
            canSkipDuplicate: false,
          },
        ];
      });
      const duplicates = row.duplicates.flatMap(({ id: candidateId, details, documentId }) => {
        const evidence = details.transferMatch;
        if (!evidence) return [];
        const formal = row.existingTransferCandidates.includes(candidateId);
        const names = [account(evidence.accountId), account(evidence.transferAccountId)].filter(
          Boolean,
        );
        return [
          {
            id: candidateId,
            kind: formal ? ('EXISTING' as const) : ('DUPLICATE' as const),
            documentId,
            date: candidateDate(details.date ?? details.purchaseDate ?? details.postingDate),
            title: details.merchant ?? '',
            account: names.join(' → '),
            money: displayMoney(details),
            dayGap: gap({
              ...details,
              purchaseDate: evidence.purchaseDate ?? details.purchaseDate,
              postingDate: evidence.postingDate ?? details.postingDate,
            }),
            canLink:
              formal &&
              !link &&
              !evidence.batchDisposition &&
              (!state ||
                (pair &&
                  evidence.accountId === from &&
                  evidence.transferAccountId === to &&
                  !!otherDraftId &&
                  rowByDraft
                    .get(otherDraftId)
                    ?.duplicates.some((item) => item.id === candidateId))) === true,
            canSkipDuplicate: formal && evidence.batchDisposition === 'CREATED',
          },
        ];
      });
      return [
        [
          rowId(row),
          {
            ...(state && {
              transfer: { kind: state, from: account(from), to: account(to), otherDraftId },
            }),
            ...((candidates.length || duplicates.length) && {
              transferCandidates: [...candidates, ...duplicates],
            }),
          },
        ] as const,
      ];
    }),
  );
}
