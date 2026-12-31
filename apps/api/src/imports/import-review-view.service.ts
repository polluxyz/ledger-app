/** 將 T09 核對與選取轉成畫面資料。所有決定交由共用審核服務保存。 */
import type { StagedReviewDocument } from './import-document-review';
import type { ApplyMatching } from './import-matching.service';
import {
  absolute,
  currencyDigits,
  exactTransactionAmount,
  integer,
} from './import-reconciliation-amounts';
import { categoryTypeByKind } from './import-reconciliation.types';
import { postedSourceConflict } from './import-reconciliation.service';
import type { ReviewDecision, SessionReviewRow } from './import-review-session.types';
import type { ImportReviewSession } from './import-review-session';
import type { ImportStagingService } from './import-staging.service';
import type { BatchScope, DocumentScope } from './import-staging.types';
import type {
  CorrectRowAction,
  DraftFields,
  ReceiptAction,
  ReviewViewAction,
  ReviewViewScope,
} from './import-review-view.types';
import {
  batchLabel,
  decimalAmount,
  reviewRowView,
  reviewRowTitle,
  filterCounts,
  filters,
  invalidDesktop,
  PAGE_SIZE,
  reviewPage,
  rowId,
  rowType,
  sourceTitle,
  staleDesktop,
  summaryView,
  type DesktopReview,
} from './import-review-view';

type Scope = ReviewViewScope;
type Match = Extract<ReviewViewAction, { kind: 'match' }>;

export function matchingView(review: DesktopReview) {
  const { matching } = review;
  const groups = matching.groups.filter(({ role }) => role === 'ACCOUNT');
  const selected = groups.find(({ recommendedId }) => recommendedId !== undefined) ?? groups[0];
  const account =
    matching.accountOptions.find(({ id }) => id === selected?.recommendedId) ??
    matching.accountOptions[0];
  const primary = matching.groups.find(
    ({ role, recommendedId }) => role === 'CATEGORY' && recommendedId,
  );
  const category =
    matching.categoryOptions.find(({ id }) => id === primary?.recommendedId) ??
    matching.categoryOptions[0];
  const candidates = groups.flatMap((group) =>
    group.drafts.map((draft) => {
      const source = draft.sources[0];
      const transfer = matching.groups.some(
        ({ role, drafts }) =>
          role === 'TRANSFER_ACCOUNT' && drafts.some(({ draftId }) => draftId === draft.draftId),
      );
      return {
        id: draft.draftId,
        title: source ? sourceTitle(source) : '待核對草稿',
        source: source ? desktopRowPosition(source.positions[0]) : '',
        exception: transfer ? '轉帳須核對兩端帳戶' : draft.issue ? '配對衝突，請另外核對' : null,
      };
    }),
  );
  return {
    revision: matching.version,
    account: {
      name: account?.name ?? '',
      kind: account?.type ?? '',
      institution: account?.institutionId ?? '',
    },
    category: category?.name ?? '',
    categoryId: category?.id ?? null,
    candidates,
    suggestedIds: candidates.filter(({ exception }) => !exception).map(({ id }) => id),
  };
}

function desktopRowPosition(position: SessionReviewRow['source']['positions'][number] | undefined) {
  if (!position) return '';
  if ('sheet' in position) return `${position.sheet}・第 ${position.row} 列`;
  return `第 ${position.page} 頁`;
}

function uniqueNamedOption(
  options: readonly { id: string; name: string }[],
  name: string,
): { id: string; name: string } | undefined {
  const matches = options.filter((option) => option.name === name);
  if (matches.length === 1) return matches[0];
}

function choices(review: DesktopReview, action: Match): ApplyMatching['selections'] {
  const { matching } = review;
  if (action.revision !== matching.version) throw staleDesktop();
  const account = uniqueNamedOption(matching.accountOptions, action.account);
  const category =
    action.categoryId !== undefined
      ? matching.categoryOptions.find(({ id }) => id === action.categoryId)
      : uniqueNamedOption(matching.categoryOptions, action.category ?? '');
  const ids = new Set(action.ids);
  const allowed = new Set(
    matchingView(review)
      .candidates.filter(({ exception }) => !exception)
      .map(({ id }) => id),
  );
  if (
    !account ||
    !category ||
    ids.size !== action.ids.length ||
    action.ids.some((id) => !allowed.has(id))
  )
    throw invalidDesktop('請選擇可配對的草稿、帳戶與分類');
  return matching.groups.flatMap(({ id, role, drafts }) => {
    const draftIds = drafts.filter(({ draftId }) => ids.has(draftId)).map(({ draftId }) => draftId);
    if (draftIds.length === 0 || role === 'TRANSFER_ACCOUNT') return [];
    return [
      {
        groupId: id,
        draftIds,
        choice: { kind: 'EXISTING', id: role === 'CATEGORY' ? category.id : account.id },
      },
    ];
  });
}

function editDecisions(
  row: SessionReviewRow,
  review: DesktopReview,
  fields: DraftFields,
): ReviewDecision[] {
  const draft = row.drafts[0]!;
  const base = { documentId: row.documentId, draftId: draft.id };
  const currency = draft.currency ?? row.source.currency ?? review.ledgerCurrency;
  const minorUnitDigits = currencyDigits(currency);
  const previousAmount = integer(draft.amountMinor);
  const negative =
    fields.direction === '支出' ||
    (fields.direction === '轉帳' && previousAmount !== undefined && previousAmount < 0n);
  const amountMinor = fields.amount
    ? decimalAmount(currency, fields.amount, negative)
    : draft.amountMinor;
  const type = rowType(draft);
  const transferWithoutFlow = type === 'TRANSFER' && !previousAmount;
  const nextAmount = integer(amountMinor);
  if ((type === 'TRANSFER') !== (fields.direction === '轉帳'))
    throw invalidDesktop('請使用種類欄位更改轉帳流向');
  if (transferWithoutFlow && nextAmount) throw invalidDesktop('請先改成支出或收入，再儲存金額');
  if (type && type !== 'TRANSFER') {
    const expected = categoryTypeByKind[type] === 'EXPENSE' ? '支出' : '收入';
    if (
      fields.direction !== expected ||
      (amountMinor !== undefined && amountMinor !== '0' && amountMinor.startsWith('-') !== negative)
    )
      throw invalidDesktop('交易種類與金額流向不符');
  }
  if (!type && previousAmount && previousAmount < 0n !== negative)
    throw invalidDesktop('請先確認交易種類與流向');
  const decisions: ReviewDecision[] = [];
  const dateChanged = draft.date !== (fields.date || undefined);
  // 只缺精度時會使用幣別預設值，不必更正。缺幣別或精度錯誤時，重填金額就寫入更正。
  const savedDigits =
    draft.correction?.minorUnitDigits ?? (draft.recognized ?? draft).minorUnitDigits;
  const amountMetadataChanged =
    fields.amount &&
    (draft.currency !== currency || (savedDigits !== undefined && savedDigits !== minorUnitDigits));
  if (previousAmount !== nextAmount || dateChanged || amountMetadataChanged) {
    // 日期順序待查時，只保留使用者先前的日期更正。
    const dateValues =
      !dateChanged && draft.issueCodes.includes('TABLE_DATE_ORDER_REVIEW')
        ? {
            date: draft.correction?.date,
            dateBasis: draft.correction?.dateBasis,
            purchaseDate: draft.correction?.purchaseDate,
            postingDate: draft.correction?.postingDate,
          }
        : { date: fields.date || undefined };
    decisions.push({
      ...base,
      kind: 'CORRECTION',
      values: {
        ...dateValues,
        currency,
        amountMinor,
        minorUnitDigits,
      },
    });
  }
  const title = fields.title.trim();
  const titleChanged =
    title !==
    reviewRowTitle(row, !!review.transferRows.get(rowId(row))?.transfer?.otherDraftId).trim();
  const settlementCurrency = review.ledgerCurrency;
  const settlementAmount = fields.settlement
    ? decimalAmount(settlementCurrency, fields.settlement, negative)
    : undefined;
  const savedSettlement = integer(draft.settlement?.amountMinor);
  const comparableSettlement =
    transferWithoutFlow && savedSettlement !== undefined
      ? absolute(savedSettlement)
      : savedSettlement;
  const nextSettlement = integer(settlementAmount);
  // 舊結算可能沒有小數位欄位。沒有流向的轉帳以絕對值辨識原本的結算。
  const settlementChanged =
    settlementAmount !== undefined &&
    (draft.settlement?.currency !== settlementCurrency || comparableSettlement !== nextSettlement);
  if (transferWithoutFlow && settlementChanged && nextSettlement)
    throw invalidDesktop('請先改成支出或收入，再儲存金額');
  if (settlementChanged || titleChanged) {
    decisions.push({
      ...base,
      kind: 'DETAIL',
      detail: {
        merchant: titleChanged ? title : draft.merchant,
        kind: review.confirmedKinds.get(draft.id),
        installment: draft.installment,
        original: draft.original,
        fee: draft.fee,
        settlement: settlementChanged
          ? {
              currency: settlementCurrency,
              amountMinor: settlementAmount,
              minorUnitDigits: currencyDigits(settlementCurrency),
            }
          : draft.settlement,
      },
    });
  }
  if (fields.statementTotal) {
    const reason = fields.statementReason?.trim();
    if (!reason) throw invalidDesktop('請填寫帳單總額的更正原因');
    const isNegative = fields.statementTotal.startsWith('-');
    decisions.push({
      documentId: row.documentId,
      kind: 'CONTROL',
      origin: 'MANUAL',
      reason,
      control: {
        kind: 'NET',
        currency,
        expectedMinor: decimalAmount(currency, fields.statementTotal.replace(/^-/, ''), isNegative),
      },
    });
  }
  if (fields.keepDuplicate) decisions.push({ ...base, kind: 'DUPLICATE', keep: true });
  return decisions;
}

function editMatching(
  review: DesktopReview,
  row: SessionReviewRow,
  fields: DraftFields,
): ApplyMatching['selections'] {
  const { account, category } = reviewRowView(review, row);
  const { matching } = review;
  const draftId = row.drafts[0]!.id;
  return matching.groups.flatMap((group) => {
    if (
      group.role === 'TRANSFER_ACCOUNT' ||
      !group.drafts.some((draft) => draft.draftId === draftId)
    )
      return [];
    const isAccount = group.role === 'ACCOUNT';
    const requested = isAccount ? fields.account : fields.category;
    if (requested === (isAccount ? account : category)) return [];
    const options = isAccount
      ? matching.accountOptions
      : matching.categoryOptions.filter(({ type }) => group.evidence.type === type);
    const target = uniqueNamedOption(options, requested);
    if (requested && !target) throw invalidDesktop('請從目前的清單選擇配對項目');
    return [
      {
        groupId: group.id,
        draftIds: [draftId],
        choice: target ? { kind: 'EXISTING' as const, id: target.id } : { kind: 'DEFER' as const },
      },
    ];
  });
}

function editableReceipt(review: DesktopReview, id: string) {
  const row = review.rows.find(({ documentId, ordinal }) => {
    const receipt = review.receipts.get(documentId);
    return receipt?.draftId === id && receipt.anchor === ordinal;
  });
  if (!row) throw invalidDesktop('請選擇目前頁面的收據草稿');
  const { documentId } = row;
  const receipt = review.receipts.get(documentId)!;
  if (receipt.claimed) throw postedSourceConflict();
  if (!receipt.canEdit || !receipt.paid) throw invalidDesktop('請先核對收據來源');
  return { documentId, receipt, paid: receipt.paid };
}

function receiptDecision(
  review: DesktopReview,
  action: ReceiptAction | CorrectRowAction,
): ReviewDecision {
  const { documentId, receipt, paid } = editableReceipt(review, action.id);
  const sourceId = (ordinal: number) => rowId({ documentId, ordinal });
  const items = new Map(receipt.items.map((item) => [sourceId(item.ordinal), item]));
  if (action.kind === 'correctRow') {
    const item = items.get(action.itemId);
    const currency = item?.currency;
    if (!item || !currency || currency !== paid.currency)
      throw invalidDesktop('請選擇幣別可確認的同張收據品項');
    const amountMinor = decimalAmount(currency, action.amount, false);
    if (!exactTransactionAmount(BigInt(amountMinor), currency))
      throw invalidDesktop('請輸入可入帳的品項金額');
    return {
      documentId,
      kind: 'ROW_CORRECTION',
      ordinal: item.ordinal,
      values: { amountMinor, currency, minorUnitDigits: currencyDigits(currency) },
      reason: action.reason,
    };
  }
  if (receipt.items.length === 0 && action.mode !== 'TOTAL')
    throw invalidDesktop('沒有品項的收據只能記總額');
  const adjustments = new Map(receipt.adjustments.map((row) => [sourceId(row.ordinal), row]));
  if (
    action.paid !== sourceId(paid.ordinal) ||
    action.items.length !== items.size ||
    new Set(action.items.map(({ id }) => id)).size !== items.size ||
    action.adjustments.length !== adjustments.size ||
    new Set(action.adjustments.map(({ id }) => id)).size !== adjustments.size
  )
    throw invalidDesktop('實付、品項與調整須完整且各列只出現一次');
  const categories = new Set(
    review.matching.categoryOptions.filter(({ type }) => type === 'EXPENSE').map(({ id }) => id),
  );
  return {
    documentId,
    kind: 'RECEIPT',
    receipt: {
      draftId: action.id,
      mode: action.mode,
      paidOrdinal: paid.ordinal,
      items: action.items
        .map(({ id, categoryId }) => {
          const item = items.get(id);
          if (!item || (categoryId !== null && !categories.has(categoryId)))
            throw invalidDesktop('請使用同張收據的品項及此帳本的支出分類');
          return { ordinal: item.ordinal, categoryId: categoryId ?? undefined };
        })
        .sort((left, right) => left.ordinal - right.ordinal),
      adjustments: action.adjustments
        .flatMap(({ id, itemId, kind }) => {
          const adjustment = adjustments.get(id);
          const item = itemId === null ? undefined : items.get(itemId);
          if (
            !adjustment ||
            adjustment.kind !== kind ||
            (itemId !== null && !item) ||
            (adjustment.sourceItemOrdinal !== undefined &&
              adjustment.sourceItemOrdinal !== item?.ordinal)
          )
            throw invalidDesktop('請核對同張收據的折扣、稅額與所屬品項');
          // 無歸屬的調整保留原始列。既有核對會在所有來源列都納入後才允許入帳。
          return item ? [{ ordinal: adjustment.ordinal, itemOrdinal: item.ordinal, kind }] : [];
        })
        .sort((left, right) => left.ordinal - right.ordinal),
    },
  };
}

/** 取得目前的版本和資料，並限定修改範圍在有效的審核頁。 */
export class ImportReviewViewService {
  constructor(
    private readonly staging: ImportStagingService,
    readonly review: ImportReviewSession,
    private readonly declined: (scope: DocumentScope) => boolean,
  ) {}

  async documents(scope: BatchScope, expectedVersion?: number) {
    const query = { limit: 100, page: 1 };
    const read = (page: number) =>
      this.staging.collection(scope, 'documents', { ...query, page }) as Promise<{
        version: number;
        total: number;
        items: StagedReviewDocument[];
      }>;
    const first = await read(1);
    if (expectedVersion !== undefined && first.version !== expectedVersion) throw staleDesktop();
    const items = [...first.items];
    for (let page = 2; items.length < first.total; page++) {
      const next = await read(page);
      if (next.version !== first.version || !next.items.length) throw staleDesktop();
      items.push(...next.items);
    }
    return items;
  }

  async view(scope: BatchScope, requested: Scope, provided?: DesktopReview) {
    let current =
      provided ??
      (await this.review.preview(scope, reviewPage(requested), { refunds: true, transfers: true }));
    const pages = Math.max(1, Math.ceil(current.total / PAGE_SIZE));
    const query = { ...requested, page: Math.min(requested.page, pages) };
    if (query.page !== requested.page)
      current = await this.review.preview(scope, reviewPage(query), {
        refunds: true,
        transfers: true,
      });
    const docs = await this.documents(scope, current.sourceVersion);
    const summary = summaryView(current.selection, query);
    const documents = docs
      .filter(({ status }) => status !== 'CANCELLED')
      .map((doc, index) => {
        const table = doc.sourceType !== 'PDF' && doc.sourceType !== 'IMAGE';
        const count = current.matching.groups
          .filter(({ role }) => role === 'ACCOUNT')
          .flatMap(({ drafts }) => drafts)
          .filter(({ documentId }) => documentId === doc.documentId).length;
        const state =
          doc.status === 'REVIEW_READY'
            ? 'ready'
            : doc.status === 'FAILED'
              ? 'failed'
              : doc.status === 'PROCESSING'
                ? 'reading'
                : doc.failureCode === 'IMPORT_DOCUMENT_REQUIRED'
                  ? 'paused'
                  : doc.status === 'QUEUED'
                    ? 'queued'
                    : table
                      ? 'columns'
                      : this.declined({ ...scope, documentId: doc.documentId })
                        ? 'declined'
                        : 'preview';
        return {
          id: doc.documentId,
          name: `${doc.sourceType === 'IMAGE' ? '圖片' : doc.sourceType} 文件 ${index + 1}`,
          state,
          pageCount: doc.pageCount,
          pagesDone: doc.pagesDone,
          contentVersion: doc.contentVersion,
          draftCount: count,
          exclusion: null,
          error: doc.failureCode ?? null,
        };
      });
    const rows = current.rows.map((row) => ({
      ...reviewRowView(current, row),
      canSelectGroup: this.visibleGroup(current, row).length > 0,
    }));
    return {
      batch: {
        id: scope.batchId,
        title: batchLabel(scope.batchId),
        pending: current.selection.counts.remainingDrafts + current.selection.counts.drafts,
        expiryNotice: null,
      },
      version: current.version,
      reviewVersion: {
        filter: filters[query.filter],
        version: current.version,
        ...(query.documentId ? { documentId: query.documentId } : {}),
      },
      scope: query,
      pages,
      documents,
      rows,
      counts: filterCounts(current),
      statusCounts: current.statusCounts,
      batchTotals: {
        ...current.batch,
        booked: current.statusCounts.POSTED,
        undone: current.statusCounts.UNDONE,
      },
      bulkCount: current.bulkCount,
      canMatch: current.matching.groups.length > 0,
      accounts: current.matching.accountOptions.map(({ name }) => name),
      accountOptions: current.matching.accountOptions.map(({ id, name }) => ({ id, name })),
      categories: current.matching.categoryOptions.map(({ name }) => name),
      categoryOptions: current.matching.categoryOptions.map(({ id, name, type }) => ({
        id,
        name,
        type,
      })),
      selection: { ...summary, notices: [], canSummarize: summary.expected + summary.links > 0 },
    };
  }

  private visibleGroup(review: DesktopReview, row: SessionReviewRow) {
    const key = rowId(row);
    const members = review.groupMembers.get(key);
    if (!row.selectable.explicit || !members) return [];
    if (review.transferRows.get(key)?.transfer?.otherDraftId) return members;
    return members.every((member) =>
      review.rows.some(
        (visible) => rowId(visible) === rowId(member) && visible.selectable.explicit,
      ),
    )
      ? members
      : [];
  }

  async current(scope: BatchScope, query: Scope, version: string, editRowId?: string) {
    const snapshot = await this.review.preview(scope, reviewPage(query), {
      editRowId,
      transfers: true,
    });
    if (version !== snapshot.version) throw staleDesktop();
    return snapshot;
  }

  async apply(scope: BatchScope, query: Scope, version: string, action: ReviewViewAction) {
    const current = await this.current(
      scope,
      query,
      version,
      action.kind === 'edit' ? action.id : undefined,
    );
    const request = { ...reviewPage(query), version: current.version };
    switch (action.kind) {
      case 'selectScope':
        await this.review.select(scope, { ...request, mode: 'ALL_FILTERED' });
        break;
      case 'clearScope':
        await this.review.select(scope, { ...request, mode: 'EXPLICIT', rows: [] });
        break;
      case 'select':
      case 'selectGroup':
      case 'selectPage': {
        const visibleRows =
          action.kind === 'selectPage'
            ? current.rows.filter((row) => row.selectable.allFiltered)
            : current.rows.filter((row) => rowId(row) === action.id);
        const targets =
          action.kind === 'selectGroup'
            ? visibleRows.flatMap((row) => this.visibleGroup(current, row))
            : visibleRows;
        if (!targets.length) throw invalidDesktop('請選取目前頁面的草稿');
        const selected = new Map(current.selectedRows.map((row) => [rowId(row), row]));
        for (const row of targets) {
          if (action.selected)
            selected.set(rowId(row), { documentId: row.documentId, ordinal: row.ordinal });
          else selected.delete(rowId(row));
        }
        await this.review.select(scope, {
          ...request,
          mode: 'EXPLICIT',
          rows: [...selected.values()],
        });
        break;
      }
      case 'match':
        await this.review.applyMatching(scope, {
          ...request,
          selections: choices(current, action),
        });
        break;
      case 'receiptDetails': {
        const { documentId } = editableReceipt(current, action.id);
        await this.review.setReceiptDetails(scope, request, {
          documentId,
          draftId: action.id,
          date: action.date,
          merchant: action.merchant,
        });
        break;
      }
      case 'receipt':
      case 'correctRow':
        await this.review.setDecision(scope, {
          ...request,
          decision: receiptDecision(current, action),
        });
        break;
      case 'edit':
      case 'setType':
      case 'pairTransfer':
      case 'linkTransfer':
      case 'unlinkTransfer':
      case 'skip':
      case 'reviewIndividually': {
        const visible = current.rows.find((item) => rowId(item) === action.id);
        const row = visible ?? current.editRow;
        const receipt = row && current.receipts.get(row.documentId);
        if (receipt && action.kind !== 'skip') throw invalidDesktop('請使用收據核對方式更正品項');
        const receiptSkip =
          receipt &&
          receipt.anchor === row?.ordinal &&
          receipt.draftId === row.drafts[0]?.id &&
          !receipt.claimed;
        if (
          !row ||
          row.drafts.length !== 1 ||
          (row.exclusion && !receiptSkip) ||
          row.status === 'POSTED' ||
          row.status === 'UNDONE' ||
          (receipt && !receiptSkip)
        )
          throw invalidDesktop('請選擇目前頁面可修正的草稿');
        const base = { documentId: row.documentId, draftId: row.drafts[0]!.id };
        if (action.kind === 'setType') {
          if (!reviewRowView(current, row).canSetType)
            throw invalidDesktop('請選擇可更改種類的草稿');
          await this.review.setType(scope, request, {
            ...base,
            type: action.type,
            flow: action.flow,
            categoryId: action.categoryId,
            transferAccountId: action.transferAccountId,
          });
          break;
        }
        if (action.kind === 'pairTransfer') {
          await this.review.pairTransfer(scope, request, {
            ...base,
            otherDraftId: action.otherDraftId,
            existingId: action.existingId,
          });
          break;
        }
        if (action.kind === 'linkTransfer') {
          await this.review.linkTransfer(scope, request, {
            ...base,
            existingId: action.existingId,
          });
          break;
        }
        if (action.kind === 'unlinkTransfer') {
          await this.review.unlinkTransfer(scope, request, base);
          break;
        }
        if (action.kind === 'edit' && !visible) {
          const { account, category } = reviewRowView(current, row);
          if (action.fields.account !== account || action.fields.category !== category)
            throw invalidDesktop('請開啟目前的草稿再修改帳戶或分類');
        }
        // 離開篩選時沿用剛存下的配對。
        const matching =
          action.kind === 'edit' && visible ? editMatching(current, row, action.fields) : [];
        const decisions: ReviewDecision[] =
          action.kind === 'edit'
            ? editDecisions(row, current, action.fields)
            : action.kind === 'skip'
              ? [{ ...base, kind: 'SKIP', skipped: action.skipped, existingId: action.existingId }]
              : [{ ...base, kind: 'REVIEWED' }];
        if (!decisions.length && !matching.length) throw invalidDesktop('請填寫至少一項修正');
        await this.review.setDecisions(
          scope,
          request,
          decisions.map((decision) => ({ decision })),
          matching,
        );
        break;
      }
      default:
        throw invalidDesktop('無法辨識匯入操作');
    }
    return this.view(scope, query);
  }
}
