/** 從 T09 完整組凍結金額、目標與可回查的來源位置。 */
import { AppException } from '../common/exceptions/app.exception';
import type { Prisma } from '../generated/prisma/client';
import type { ImportMatchingCatalog } from './import-matching.service';
import { currencyDigits, exactTransactionAmount, money } from './import-reconciliation-amounts';
import { reconciliationDates } from './import-reconciliation-candidates';
import { reviewSnapshotConflict } from './import-reconciliation.service';
import type { EntryPreview, MoneyAmount, RowPointer } from './import-reconciliation.types';
import type { ImportReviewSession } from './import-review-session';
import { reviewRowKey } from './import-review-session-decisions';
import { sourceUnit } from './import-review-session-digest';
import type { SessionSelectionSummary } from './import-review-session.types';
import type { SourcePosition, SourceType } from './import-staging.types';
import { transferProbe, type TransferProbe } from './import-transfer-probes';

type Selection = Awaited<ReturnType<ImportReviewSession['postingSelection']>>;
type Proposal = SessionSelectionSummary['proposals'][number];
type Target = { id: string; proposal: false } | { id: string; proposal: true };

export interface PostingEntry {
  type: EntryPreview['kind'];
  date: string;
  title?: string;
  amount: number;
  account: Target;
  toAccount?: Target;
  category?: Target;
  sources: string[];
}

export interface PostingSource extends RowPointer {
  unitId: string;
  values: Pick<
    Prisma.ImportSourceRowUncheckedCreateInput,
    'sourceType' | 'dateBasis' | 'acceptedAmount'
  > & { purchaseDate?: string; postingDate?: string; acceptedDate?: string };
  positions: Pick<
    Prisma.ImportSourcePositionUncheckedCreateInput,
    | 'ordinal'
    | 'page'
    | 'row'
    | 'sheetOrdinal'
    | 'regionX'
    | 'regionY'
    | 'regionWidth'
    | 'regionHeight'
  >[];
}

export interface PostingGroup {
  id: string;
  entries: PostingEntry[];
  links: { id: string; sources: string[] }[];
  sources: PostingSource[];
  proposals: Proposal[];
  draftDates: string[];
  transferProbes?: TransferProbe[];
}

export const matchConflict = () =>
  new AppException(409, 'IMPORT_MATCH_CONFLICT', '配對資料已變更，請重新核對');

/** 歷史查詢與正式入帳共用資料庫可接受的日期。 */
export function parsePostingDay(value: string): Date | undefined {
  const date = new Date(value + 'T00:00:00.000Z');
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
    value.startsWith('0000') ||
    !Number.isFinite(date.getTime()) ||
    date.toISOString().slice(0, 10) !== value
  )
    return;
  return date;
}

export function postingDate(value: string): Date {
  const date = parsePostingDay(value);
  if (!date) throw reviewSnapshotConflict();
  return date;
}

function cents(value: Partial<MoneyAmount>, currency: string): number | undefined {
  const minor = money(value);
  const digits = currencyDigits(currency);
  if (
    value.currency === currency &&
    digits !== undefined &&
    minor !== undefined &&
    exactTransactionAmount(minor, currency)
  )
    return Number((minor * 100n) / 10n ** BigInt(digits));
}

function movementTarget(movement: EntryPreview['movements'][number]): Target {
  return 'accountId' in movement
    ? { id: movement.accountId, proposal: false }
    : { id: movement.accountProposalId, proposal: true };
}

function postingEntry(entry: EntryPreview, currency: string): PostingEntry {
  const amount = cents(entry.settlement ?? entry, currency);
  const [from, to] = entry.movements;
  const magnitude = money(entry);
  const direction = entry.kind === 'INCOME' ? 1n : -1n;
  if (
    !amount ||
    amount < 0 ||
    !from ||
    !magnitude ||
    money({ ...entry, amountMinor: from.amountMinor }) !== direction * magnitude ||
    (entry.kind === 'TRANSFER'
      ? !to ||
        entry.movements.length !== 2 ||
        entry.categoryId ||
        entry.categoryProposalId ||
        money({ ...entry, amountMinor: to.amountMinor }) !== magnitude
      : entry.movements.length !== 1 ||
        Boolean(entry.categoryId) === Boolean(entry.categoryProposalId))
  )
    throw reviewSnapshotConflict();
  const category = entry.categoryId
    ? ({ id: entry.categoryId, proposal: false } as const)
    : entry.categoryProposalId
      ? ({ id: entry.categoryProposalId, proposal: true } as const)
      : undefined;
  postingDate(entry.date);
  return {
    type: entry.kind,
    date: entry.date,
    ...(entry.title ? { title: entry.title } : {}),
    amount,
    account: movementTarget(from),
    toAccount: to && movementTarget(to),
    category,
    sources: [...new Set(entry.sources.map(reviewRowKey))],
  };
}

export { sourceUnit } from './import-review-session-digest';

function formalPosition(position: SourcePosition, index: number, sourceType: SourceType) {
  const ordinal = index + 1;
  if ('sheet' in position && ['CSV', 'JSON', 'XLSX'].includes(sourceType)) {
    // 舊 Excel 暫存只有工作表名稱，無法從名稱還原原工作簿順序。
    const sheetOrdinal = sourceType === 'XLSX' ? position.sheetOrdinal : 1;
    return { ordinal, row: position.row, sheetOrdinal };
  }
  if ('page' in position && 'row' in position && sourceType === 'PDF')
    return { ordinal, page: position.page, row: position.row };
  if ('region' in position && sourceType === 'IMAGE') {
    const { x, y, width, height } = position.region;
    return {
      ordinal,
      page: position.page,
      regionX: x,
      regionY: y,
      regionWidth: width,
      regionHeight: height,
    };
  }
  throw reviewSnapshotConflict();
}

export function postingGroups(selection: Selection): PostingGroup[] {
  const rows = new Map(selection.rows.map((row) => [reviewRowKey(row), row]));
  const documents = new Map(selection.documents.map((doc) => [doc.documentId, doc]));
  const sourceOwners = new Set<string>();
  return selection.groups.map(({ id, rows: selected, summary }) => {
    const entries = summary.entries.map((entry) => postingEntry(entry, selection.ledgerCurrency));
    const links = summary.links.map(({ transactionId, sources }) => ({
      id: transactionId,
      sources: [...new Set(sources.map(reviewRowKey))],
    }));
    if (!entries.length && !links.length) throw reviewSnapshotConflict();
    const selectedDocs = new Set(selected.map(({ documentId }) => documentId));
    const claimed = new Set([
      ...selected.map(reviewRowKey),
      ...entries.flatMap(({ sources }) => sources),
      ...links.flatMap(({ sources }) => sources),
    ]);
    const draftDates = new Set<string>();
    const probes = new Map<string, TransferProbe>();
    const sources = [...claimed].map((key): PostingSource => {
      const row = rows.get(key);
      if (!row || !selectedDocs.has(row.documentId) || sourceOwners.has(key))
        throw reviewSnapshotConflict();
      sourceOwners.add(key);
      const { documentId, ordinal, source, drafts } = row;
      const sourceType = documents.get(documentId)?.sourceType;
      if (!sourceType || source.positions.length === 0) throw reviewSnapshotConflict();
      for (const draft of drafts) {
        for (const date of reconciliationDates(draft)) {
          postingDate(date);
          draftDates.add(date);
        }
        const probe = transferProbe(draft, selection.ledgerCurrency);
        if (probe) probes.set(draft.id, probe);
      }
      const draft = drafts.length === 1 ? drafts[0] : undefined;
      // 收據品項或跨頁續列使用同一草稿。只在結算額可歸到單列時存值。
      const acceptedAmount =
        draft?.sourceOrdinals.length === 1 && draft.sourceOrdinals[0] === ordinal
          ? cents(draft.settlement ?? draft, selection.ledgerCurrency)
          : undefined;
      return {
        documentId,
        ordinal,
        unitId: sourceUnit(row),
        values: {
          sourceType,
          purchaseDate: draft?.purchaseDate,
          postingDate: draft?.postingDate,
          acceptedDate: draft?.date,
          dateBasis: draft?.dateBasis,
          acceptedAmount,
        },
        positions: source.positions.map((position, index) =>
          formalPosition(position, index, sourceType),
        ),
      };
    });
    return {
      id,
      entries,
      links,
      sources,
      proposals: summary.proposals,
      draftDates: [...draftDates],
      ...(probes.size && { transferProbes: [...probes.values()] }),
    };
  });
}

export function catalogTargets(group: PostingGroup, catalog: ImportMatchingCatalog) {
  const accountIds = new Set(
    group.entries.flatMap(({ account, toAccount }) =>
      [account, toAccount].flatMap((target) => (target && !target.proposal ? [target.id] : [])),
    ),
  );
  const categoryIds = new Set(
    group.entries.flatMap(({ category }) => (category && !category.proposal ? [category.id] : [])),
  );
  return {
    accounts: catalog.accounts.filter(({ id }) => accountIds.has(id)),
    categories: catalog.categories.filter(({ id }) => categoryIds.has(id)),
  };
}
