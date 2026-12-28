/** 模擬測試服務。僅於登入期間在記憶體保留虛構回應。 */
import {
  EXAMPLE_ACCOUNT,
  EXAMPLE_ACCOUNTS,
  EXAMPLE_CATEGORIES,
  EXAMPLE_CATEGORY,
  exampleBatch,
  money,
  uploadedBatch,
  type FixtureBatch,
  type FixtureDocument,
  type FixtureRow,
} from './fixture-review-data';
import {
  REVIEW_FILTERS,
  type ColumnFields,
  type ConfirmationPreview,
  type CreateReviewService,
  type CurrencyTotals,
  type DocumentRequest,
  type DraftFields,
  type MatchingPreview,
  type ReviewAction,
  type ReviewBatch,
  type ReviewCategory,
  type ReviewDraft,
  type ReviewScope,
  type ReviewView,
  type VersionedReviewRequest,
} from './review-service';
import { REVIEW_CATEGORY_TYPES } from './review-form-fields';

const PAGE_SIZE = 12;
const ACCOUNT_OPTIONS = EXAMPLE_ACCOUNTS.map((name, index) => ({
  id: `demo-account-${index + 1}`,
  name,
}));
const DEMO_PRIOR_ID = 'demo-existing-transfer';

function demoPrior(row: FixtureRow) {
  const other = ACCOUNT_OPTIONS.find(({ name }) => name !== row.account);
  return row.duplicateReference &&
    row.account &&
    row.money?.currency === 'TWD' &&
    Math.abs(Number(row.money.minor)) === 15500
    ? other
    : undefined;
}

function pairedPrior(row: FixtureRow, other: FixtureRow): FixtureRow | undefined {
  if (row.pairedWith !== other.id || other.pairedWith !== row.id) return;
  if (
    row.money?.currency !== other.money?.currency ||
    Number(row.money?.minor) !== -Number(other.money?.minor)
  )
    return;
  if (demoPrior(row)?.name === other.account) return row;
  if (demoPrior(other)?.name === row.account) return other;
}
const CATEGORY_OPTIONS: ReviewCategory[] = EXAMPLE_CATEGORIES.map((name, index) => ({
  id: `demo-category-${index + 1}`,
  name,
  type: name === '其他收入' ? 'INCOME' : 'EXPENSE',
}));
const HEADERS = ['交易日期', '原摘要', '交易說明', '收支方向', '交易金額', '貨幣', '對應帳戶'];
const TABLE_ROWS = [
  ['2026-11-14', '午後工作坊', '服務收入', '收入', '1800', 'TWD', '已遮蔽'],
  ['2026-11-14', '小徑花店', '花材採買', '支出', '', 'TWD', '已遮蔽'],
];
const DEFAULT_FIELDS: ColumnFields = {
  date: '交易日期',
  title: '原摘要',
  direction: '收支方向',
  amount: '交易金額',
  currency: '貨幣',
  transfer: '',
};

function stagedRows(batch: FixtureBatch): FixtureRow[] {
  const visibleDocuments = new Set(
    batch.documents.filter((doc) => doc.state === 'ready').map((doc) => doc.id),
  );
  return batch.rows.filter((row) => visibleDocuments.has(row.documentId));
}

function classify(row: FixtureRow): { status: ReviewDraft['status']; reasons: string[] } {
  const missing = [!row.date ? '缺少日期。' : '', row.money === null ? '缺少金額。' : ''].filter(
    Boolean,
  );
  const duplicate =
    row.duplicateReference && !row.keepDuplicate && !row.linkedTransferId
      ? ['有相似的既有紀錄。']
      : [];
  const match = [
    !row.account ? '尚未指定帳戶。' : '',
    row.type === 'TRANSFER' || row.direction === '轉帳'
      ? !row.pairedWith && !row.transferAccountId && !row.linkedTransferId
        ? '請配對轉帳兩端'
        : ''
      : !row.category
        ? '尚未指定分類。'
        : '',
  ].filter(Boolean);
  const issues = [
    row.sourceMoney !== null && row.money?.minor !== row.sourceMoney.minor
      ? '草稿金額與來源不同。'
      : '',
    row.receipt && !row.receipt.mode ? '請核對收據與記法' : '',
    row.explicitOnly && row.type !== 'TRANSFER' && !row.reviewed
      ? '來源缺少總額，須逐筆複核。'
      : '',
  ].filter(Boolean);
  const statuses = [
    { status: 'booked', reasons: row.booked ? ['來源已入帳。'] : [] },
    { status: 'skipped', reasons: row.skipped ? ['已從本次確認範圍排除。'] : [] },
    { status: 'missing', reasons: missing },
    { status: 'duplicate', reasons: duplicate },
    { status: 'match', reasons: match },
    { status: 'issue', reasons: issues },
  ] as const;
  return {
    status: statuses.find(({ reasons }) => reasons.length > 0)?.status ?? 'ready',
    reasons: statuses.flatMap(({ reasons }) => reasons),
  };
}

function fixturePairGap(row: FixtureRow, other: FixtureRow): number | undefined {
  const amount = Number(row.money?.minor);
  if (
    row === other ||
    row.receipt ||
    other.receipt ||
    row.booked ||
    other.booked ||
    row.skipped ||
    other.skipped ||
    row.transferAccountId ||
    other.transferAccountId ||
    row.pairedWith ||
    other.pairedWith ||
    row.linkedTransferId ||
    other.linkedTransferId ||
    row.keepDuplicate ||
    other.keepDuplicate ||
    (row.direction !== '轉帳' && other.direction !== '轉帳') ||
    !amount ||
    amount !== -Number(other.money?.minor) ||
    !row.account ||
    !other.account ||
    row.account === other.account ||
    row.money?.currency !== other.money?.currency
  )
    return;
  const gap = Math.abs(Date.parse(row.date) - Date.parse(other.date)) / 86_400_000;
  if (Number.isFinite(gap) && gap <= 5) return gap;
}

function demoTransfer(row: FixtureRow, other?: FixtureRow) {
  const opposite =
    other?.account ?? ACCOUNT_OPTIONS.find(({ id }) => id === row.transferAccountId)?.name;
  if (!opposite) return;
  const minor = Number(row.money?.minor ?? 0);
  return {
    kind: row.linkedTransferId
      ? ('LINK' as const)
      : other
        ? ('PAIR' as const)
        : ('ACCOUNT' as const),
    from: minor === 0 ? '' : minor < 0 ? row.account : opposite,
    to: minor === 0 ? '' : minor < 0 ? opposite : row.account,
    otherDraftId: other?.id,
  };
}

function describeBatch(batch: FixtureBatch): ReviewBatch {
  return {
    id: batch.id,
    title: batch.title,
    expiryNotice: batch.expiryNotice,
    pending: stagedRows(batch).filter((row) => !row.booked).length,
  };
}

function buildReview(batch: FixtureBatch, scope: ReviewScope): ReviewView {
  const staged = stagedRows(batch);
  const drafts = staged.map((row): ReviewDraft => {
    const { status, reasons } = classify(row);
    const partner = staged.find(({ id }) => id === row.pairedWith);
    const type =
      row.type ??
      (row.direction === '轉帳' ? 'TRANSFER' : row.direction === '收入' ? 'INCOME' : 'EXPENSE');
    const minor = Number(row.money?.minor ?? 0);
    const groupOutside =
      partner &&
      ((scope.documentId && scope.documentId !== partner.documentId) ||
        (scope.filter !== 'all' && scope.filter !== classify(partner).status));
    const selection =
      status !== 'ready' || groupOutside || (partner && classify(partner).status !== 'ready')
        ? 'none'
        : row.explicitOnly || type === 'TRANSFER' || row.linkedTransferId
          ? 'explicit'
          : 'bulk';
    const candidates = staged
      .flatMap((other) => {
        const dayGap = fixturePairGap(row, other);
        return dayGap === undefined
          ? []
          : [
              {
                kind: 'PAIR' as const,
                id: other.id,
                documentId: other.documentId,
                title: other.title,
                date: other.date,
                account: other.account,
                money: other.money,
                dayGap,
                canLink: false,
                canSkipDuplicate: false,
              },
            ];
      })
      .sort((a, b) => a.dayGap - b.dayGap || a.id.localeCompare(b.id));
    const priorRow = partner ? pairedPrior(row, partner) : demoPrior(row) ? row : undefined;
    const prior = priorRow && demoPrior(priorRow);
    const transferCandidates = [
      ...candidates,
      ...(priorRow && prior
        ? [
            {
              kind: 'EXISTING' as const,
              id: DEMO_PRIOR_ID,
              title: priorRow.duplicateReference ?? '',
              date: priorRow.date,
              account:
                Number(priorRow.money?.minor) < 0
                  ? `${priorRow.account} → ${prior.name}`
                  : `${prior.name} → ${priorRow.account}`,
              money: priorRow.money,
              dayGap: 0,
              canLink:
                !row.transferAccountId &&
                !batch.rows.some(({ linkedTransferId }) => linkedTransferId === DEMO_PRIOR_ID),
              canSkipDuplicate: false,
            },
          ]
        : []),
    ];
    return {
      ...row,
      settlement: row.settlement?.replace(/^-/, ''),
      type,
      flow:
        type === 'TRANSFER'
          ? minor === 0
            ? null
            : minor < 0
              ? 'OUT'
              : 'IN'
          : row.direction === '收入'
            ? 'IN'
            : 'OUT',
      canSetType: !row.receipt && !row.booked && !row.skipped,
      accountId: ACCOUNT_OPTIONS.find(({ name }) => row.account === name)?.id,
      transfer: demoTransfer(row, partner),
      transferCandidates,
      groupMembers: partner
        ? [row, partner].map(({ id, documentId, title }) => ({ id, documentId, title }))
        : undefined,
      canSelectGroup: !!partner && selection !== 'none',
      ...(row.receipt && {
        draftId: row.id,
        receipt: {
          ...row.receipt,
          canEdit: row.receipt.canEdit && !row.booked && !row.skipped,
          plannedEntries: status === 'ready' ? 1 : 0,
        },
      }),
      status,
      reasons,
      selection,
      selected: selection !== 'none' && batch.selected.has(row.id),
      canEdit: !row.receipt && !row.booked && !row.skipped,
      canSkip: !row.booked,
      canReviewIndividually: row.explicitOnly && !row.reviewed && !row.skipped && !row.booked,
    };
  });
  const byDocument = drafts.filter(
    (row) => !scope.documentId || row.documentId === scope.documentId,
  );
  const counts = {
    all: byDocument.length,
    ready: 0,
    missing: 0,
    duplicate: 0,
    match: 0,
    issue: 0,
    skipped: 0,
    booked: 0,
    undone: 0,
  };
  for (const row of byDocument) counts[row.status] += 1;
  const filtered = byDocument.filter(
    (row) => scope.filter === 'all' || row.status === scope.filter,
  );
  const selected = filtered.filter((row) => row.selected);
  const selectedIds = new Set(selected.map((row) => row.id));
  const groups = new Set(selected.flatMap(({ group }) => (group ? [group] : [])));
  const notices = [...groups].flatMap((group) => {
    const missing = drafts.filter((row) => row.group === group && !selectedIds.has(row.id)).length;
    return missing ? [`請整組核對，仍有 ${missing} 筆未選。`] : [];
  });
  const pages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const page = Math.max(1, Math.min(scope.page, pages));
  const booked = drafts.filter((row) => row.status === 'booked').length;
  const selectedGroups = selected.filter(
    ({ id, transfer }) => !transfer?.otherDraftId || id < transfer.otherDraftId,
  );
  const planned = selectedGroups.filter(({ transfer }) => transfer?.kind !== 'LINK');
  return {
    batch: describeBatch(batch),
    version: String(batch.revision),
    scope: { ...scope, page },
    documents: batch.documents.map(({ id, name, state, pageCount, exclusion, error }) => ({
      id,
      name,
      state,
      pageCount,
      exclusion,
      error,
      draftCount: drafts.filter((row) => row.documentId === id).length,
    })),
    batchTotals: {
      sourceRows: drafts.length + batch.documents.filter((doc) => doc.exclusion !== null).length,
      drafts: drafts.length,
      booked,
      undone: 0,
    },
    counts,
    rows: filtered.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE),
    pages,
    bulkCount: filtered.filter((row) => row.selection === 'bulk').length,
    canMatch: drafts.some((row) => row.status === 'match'),
    accounts: EXAMPLE_ACCOUNTS,
    accountOptions: ACCOUNT_OPTIONS,
    categories: EXAMPLE_CATEGORIES,
    categoryOptions: CATEGORY_OPTIONS,
    selection: {
      selected: selected.length,
      remaining: drafts.length - booked - selected.length,
      expected: notices.length === 0 ? planned.length : 0,
      links: selectedGroups.filter(({ transfer }) => transfer?.kind === 'LINK').length,
      notices,
      canSummarize: selected.length > 0 && notices.length === 0,
      totals: fixtureTotals(planned),
    },
  };
}

function buildMatching(batch: FixtureBatch): MatchingPreview {
  const candidates = stagedRows(batch).filter((row) => classify(row).status === 'match');
  return {
    revision: String(batch.revision),
    account: { name: EXAMPLE_ACCOUNT, kind: '信用卡', institution: '霧峰銀行' },
    category: EXAMPLE_CATEGORY,
    categoryId: CATEGORY_OPTIONS.find(({ name }) => name === EXAMPLE_CATEGORY)?.id,
    candidates: candidates.map(({ id, title, positions, exception }) => ({
      id,
      title,
      source: positions.join('、'),
      exception,
    })),
    suggestedIds: candidates.filter((row) => row.exception === null).map((row) => row.id),
  };
}

function parseFixtureAmount(input: string): number | null {
  const value = input.trim();
  if (value === '') return null;
  if (!/^\d{1,12}(?:\.\d{1,2})?$/.test(value)) throw new Error('請輸入最多 2 位小數的有效金額。');
  const [whole, fraction = ''] = value.split('.');
  return Number(whole + fraction.padEnd(2, '0'));
}

function mappedColumns(batch: FixtureBatch, doc: FixtureDocument, fields: ColumnFields) {
  const patches = batch.rows
    .filter((row) => row.documentId === doc.id)
    .map((row, index) => {
      const sample = TABLE_ROWS[index];
      const readColumn = (column: string) => sample?.[HEADERS.indexOf(column)] ?? '';
      const title = readColumn(fields.title) || row.title;
      const date = readColumn(fields.date);
      const amount = readColumn(fields.amount);
      const direction = readColumn(fields.direction);
      const minor = parseFixtureAmount(amount);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('請指定包含日期的欄。');
      const nextMoney = minor === null ? null : money(minor, readColumn(fields.currency) || 'TWD');
      return { row, title, date, amount, direction, nextMoney };
    });
  for (const { row, title, date, amount, direction, nextMoney } of patches) {
    Object.assign(row, { title, date, amount, money: nextMoney });
    if (direction === '支出' || direction === '收入' || direction === '轉帳')
      row.direction = direction;
  }
}

function editRow(batch: FixtureBatch, action: ReviewAction, scope: ReviewScope): void {
  if (!('id' in action)) return;
  const row = stagedRows(batch).find(({ id }) => id === action.id);
  if (!row || row.booked) throw new Error('找不到可處理的草稿。');
  if (action.kind === 'pairTransfer') {
    const other = stagedRows(batch).find(({ id }) => id === action.otherDraftId);
    if (action.existingId) {
      if (
        action.existingId !== DEMO_PRIOR_ID ||
        !other ||
        other.booked ||
        row.skipped ||
        other.skipped ||
        !pairedPrior(row, other) ||
        batch.rows.some(({ linkedTransferId }) => linkedTransferId === action.existingId)
      )
        throw new Error('找不到可連結的轉帳。');
      row.linkedTransferId = other.linkedTransferId = action.existingId;
      batch.selected.clear();
      return;
    }
    if (!other || fixturePairGap(row, other) === undefined) throw new Error('請選擇可配對的轉帳。');
    for (const [source, target] of [
      [row, other],
      [other, row],
    ] as const) {
      source.type = 'TRANSFER';
      source.direction = '轉帳';
      source.category = '';
      source.pairedWith = target.id;
      source.group = [source.id, target.id].sort().join('-');
    }
    batch.selected.clear();
    return;
  }
  if (action.kind === 'unlinkTransfer') {
    if (!row.pairedWith && !row.transferAccountId && !row.linkedTransferId)
      throw new Error('請選擇已核對的轉帳。');
    clearDemoTransfer(batch, row);
    return;
  }
  if (action.kind === 'linkTransfer') {
    const prior = demoPrior(row);
    if (
      !prior ||
      row.skipped ||
      row.pairedWith ||
      row.transferAccountId ||
      action.existingId !== DEMO_PRIOR_ID ||
      batch.rows.some(({ linkedTransferId }) => linkedTransferId === DEMO_PRIOR_ID)
    )
      throw new Error('找不到可連結的轉帳。');
    row.linkedTransferId = action.existingId;
    row.transferAccountId = prior.id;
    batch.selected.clear();
    return;
  }
  if (action.kind === 'select' || action.kind === 'selectGroup') {
    const { status } = classify(row);
    if (
      status !== 'ready' ||
      (scope.documentId && row.documentId !== scope.documentId) ||
      (scope.filter !== 'all' && status !== scope.filter)
    ) {
      throw new Error('草稿不在本次選取範圍。');
    }
    if (action.kind === 'select' && row.pairedWith) throw new Error('請明選整組。');
    const target = buildReview(batch, scope).rows.find(({ id }) => id === row.id);
    if (action.kind === 'selectGroup' && !target?.canSelectGroup) throw new Error('請明選整組。');
    for (const id of action.kind === 'selectGroup' ? [row.id, row.pairedWith!] : [row.id]) {
      if (action.selected) batch.selected.add(id);
      else batch.selected.delete(id);
    }
    return;
  }
  if (action.kind === 'receiptDetails' || action.kind === 'receipt') {
    const receipt = row.receipt;
    if (!receipt?.canEdit || row.skipped) throw new Error('請選擇可修改的收據。');
    if (action.kind === 'receiptDetails') {
      if (action.date === undefined && action.merchant === undefined)
        throw new Error('請填寫日期或店名。');
      if (action.date !== undefined) row.date = receipt.date = action.date;
      if (action.merchant !== undefined)
        row.title = receipt.merchant = action.merchant.trim().slice(0, 100);
    } else {
      if (
        action.mode !== 'TOTAL' ||
        action.items.length ||
        action.adjustments.length ||
        action.paid !== receipt.paid?.id
      )
        throw new Error('請核對收據來源與記法。');
      receipt.mode = 'TOTAL';
      receipt.difference = money(0);
    }
    batch.selected.delete(row.id);
    return;
  }
  if (row.receipt && (action.kind === 'edit' || action.kind === 'setType'))
    throw new Error('請使用收據核對方式更正。');
  if (action.kind === 'edit') {
    if (action.fields.direction !== row.direction) throw new Error('請先確認交易種類與流向。');
    const priorMinor = Number(row.money?.minor ?? 0);
    const transferWithoutFlow = row.direction === '轉帳' && !priorMinor;
    const amount = transferWithoutFlow && !action.fields.amount ? row.amount : action.fields.amount;
    const parsed = parseFixtureAmount(amount);
    if (transferWithoutFlow && parsed) throw new Error('請先改成支出或收入，再儲存金額。');
    const direction =
      row.type === 'TRANSFER'
        ? '轉帳'
        : row.type
          ? REVIEW_CATEGORY_TYPES[row.type] === 'INCOME'
            ? '收入'
            : '支出'
          : action.fields.direction;
    const nextMoney =
      parsed === null
        ? null
        : money(
            row.type && (direction === '支出' || (direction === '轉帳' && priorMinor < 0))
              ? -parsed
              : parsed,
            row.money?.currency ?? row.sourceMoney?.currency,
          );
    const enteredSettlement = transferWithoutFlow
      ? parseFixtureAmount(action.fields.settlement ?? '')
      : null;
    const preserveSettlement =
      transferWithoutFlow &&
      (enteredSettlement === null ||
        enteredSettlement === parseFixtureAmount(row.settlement?.replace(/^-/, '') ?? ''));
    if (transferWithoutFlow && !preserveSettlement && enteredSettlement)
      throw new Error('請先改成支出或收入，再儲存金額。');
    const settlement = preserveSettlement
      ? row.settlement
      : action.fields.settlement
        ? fixtureSettlement(action.fields.settlement, direction)
        : action.fields.settlement;
    if (row.money?.minor !== nextMoney?.minor || row.date !== action.fields.date)
      row.reviewed = false;
    Object.assign(row, action.fields, { amount, direction, money: nextMoney, settlement });
  }
  if (action.kind === 'setType') {
    const type = REVIEW_CATEGORY_TYPES[action.type];
    const category = CATEGORY_OPTIONS.find(
      (item) => item.id === action.categoryId && item.type === type,
    );
    const transfer = action.type === 'TRANSFER';
    const opposite = ACCOUNT_OPTIONS.find(({ id }) => id === action.transferAccountId);
    if (
      row.skipped ||
      (transfer
        ? !Number(row.money?.minor) ||
          !!action.categoryId ||
          (action.transferAccountId !== undefined &&
            (!row.account || !opposite || opposite.name === row.account))
        : !!action.transferAccountId ||
          action.flow !== (type === 'INCOME' ? 'IN' : 'OUT') ||
          (action.categoryId && !category))
    )
      throw new Error('請選擇適用的種類與分類。');
    const direction = transfer ? '轉帳' : action.flow === 'IN' ? '收入' : '支出';
    // 舊示範列以絕對值存來源金額。首次確認種類時依原流向補上符號。
    if (row.sourceMoney && !row.type)
      row.sourceMoney = {
        ...row.sourceMoney,
        minor: Math.abs(Number(row.sourceMoney.minor)) * (row.direction === '支出' ? -1 : 1),
      };
    clearDemoTransfer(batch, row);
    row.category = transfer
      ? ''
      : (category?.name ?? (row.direction === direction ? row.category : ''));
    row.type = action.type;
    row.direction = direction;
    row.transferAccountId = action.transferAccountId;
    if (row.money)
      row.money = {
        ...row.money,
        minor: Math.abs(Number(row.money.minor)) * (action.flow === 'OUT' ? -1 : 1),
      };
    if (row.settlement)
      row.settlement = fixtureSettlement(row.settlement, action.flow === 'OUT' ? '支出' : '收入');
    row.keepDuplicate = false;
    row.reviewed = false;
    batch.selected.clear();
  }
  if (action.kind === 'skip') {
    if (action.skipped) clearDemoTransfer(batch, row);
    row.skipped = action.skipped;
  }
  if (action.kind === 'reviewIndividually') row.reviewed = true;
  if (classify(row).status !== 'ready') batch.selected.delete(row.id);
}

function clearDemoTransfer(batch: FixtureBatch, row: FixtureRow): void {
  const other = stagedRows(batch).find(({ id }) => id === row.pairedWith);
  for (const end of other ? [row, other] : [row]) {
    end.pairedWith = undefined;
    end.transferAccountId = undefined;
    end.linkedTransferId = undefined;
    end.group = null;
    end.reviewed = false;
    end.keepDuplicate = false;
    batch.selected.delete(end.id);
  }
}

function fixtureSettlement(amount: string, direction: DraftFields['direction']): string {
  const magnitude = amount.replace(/^-/, '');
  return direction === '支出' && parseFixtureAmount(magnitude) ? `-${magnitude}` : magnitude;
}

function applyAction(batch: FixtureBatch, scope: ReviewScope, action: ReviewAction): void {
  if (action.kind === 'selectPage') {
    for (const row of buildReview(batch, scope).rows.filter((row) => row.selection === 'bulk')) {
      if (action.selected) batch.selected.add(row.id);
      else batch.selected.delete(row.id);
    }
    return;
  }
  if (action.kind === 'selectScope' || action.kind === 'clearScope') {
    for (const row of stagedRows(batch)) {
      if (scope.documentId && scope.documentId !== row.documentId) continue;
      const { status } = classify(row);
      if (scope.filter !== 'all' && scope.filter !== status) continue;
      if (action.kind === 'clearScope') batch.selected.delete(row.id);
      else if (
        status === 'ready' &&
        !row.explicitOnly &&
        row.type !== 'TRANSFER' &&
        !row.linkedTransferId
      )
        batch.selected.add(row.id);
    }
    return;
  }
  if (action.kind === 'match') {
    const plan = buildMatching(batch);
    const ids = new Set(action.ids);
    const category =
      action.categoryId === undefined
        ? action.category
        : CATEGORY_OPTIONS.find(({ id }) => id === action.categoryId)?.name;
    if (
      action.revision !== plan.revision ||
      [...ids].some((id) => !plan.candidates.some((candidate) => candidate.id === id)) ||
      !EXAMPLE_ACCOUNTS.includes(action.account) ||
      !category ||
      !EXAMPLE_CATEGORIES.includes(category)
    ) {
      throw new Error('配對內容已變更，請重新預覽。');
    }
    for (const row of batch.rows.filter(({ id }) => ids.has(id))) {
      row.account = action.account;
      row.category = category;
    }
    return;
  }
  if ('documentId' in action) {
    const doc = findDocument(batch, action.documentId);
    if (String(doc.revision) !== action.revision) throw new Error('文件內容已變更，請重新預覽。');
    if (action.kind === 'applyColumns') {
      if (doc.state !== 'columns' || !action.fields.date || !action.fields.amount) {
        throw new Error('請指定日期及金額欄。');
      }
      mappedColumns(batch, doc, action.fields);
      doc.state = 'ready';
    } else {
      if (
        !['preview', 'declined'].includes(doc.state) ||
        !doc.checked.every(Boolean) ||
        !doc.masked.every(Boolean)
      ) {
        throw new Error('請逐頁檢查後再送出辨識。');
      }
      doc.state = action.kind === 'consent' ? 'ready' : 'declined';
    }
    doc.revision += 1;
    return;
  }
  editRow(batch, action, scope);
}

function findDocument(batch: FixtureBatch, id: string): FixtureDocument {
  const doc = batch.documents.find((doc) => doc.id === id);
  if (!doc) throw new Error('找不到這份文件。');
  return doc;
}

function fixtureTotals(rows: Pick<FixtureRow, 'money' | 'direction'>[]): CurrencyTotals[] {
  const totals = new Map<string, CurrencyTotals>();
  for (const row of rows) {
    if (row.money === null) continue;
    const { currency, minor } = row.money;
    const total = totals.get(currency) ?? {
      currency,
      count: 0,
      income: money(0, currency),
      expense: money(0, currency),
      transfer: money(0, currency),
    };
    const key =
      row.direction === '收入' ? 'income' : row.direction === '轉帳' ? 'transfer' : 'expense';
    total[key].minor = Number(total[key].minor) + Math.abs(Number(minor));
    total.count += 1;
    totals.set(currency, total);
  }
  return [...totals.values()].sort((a, b) => a.currency.localeCompare(b.currency));
}

function buildConfirmation(batch: FixtureBatch, scope: ReviewScope): ConfirmationPreview {
  const view = buildReview(batch, scope);
  if (!view.selection.canSummarize) throw new Error('請重新核對本次選取。');
  const rows = stagedRows(batch).filter((row) => {
    const { status } = classify(row);
    return (
      status === 'ready' &&
      batch.selected.has(row.id) &&
      (!scope.documentId || row.documentId === scope.documentId) &&
      (scope.filter === 'all' || scope.filter === status)
    );
  });
  const documentLabel =
    batch.documents.find(({ id }) => id === scope.documentId)?.name ?? '全部文件';
  return {
    scope: `${REVIEW_FILTERS[scope.filter]} · ${documentLabel}`,
    selected: view.selection.selected,
    remaining: view.selection.remaining,
    sourceRows: rows.length,
    drafts: rows.length,
    expected: view.selection.expected,
    links: view.selection.links,
    totals: view.selection.totals,
    accounts: rows.some((row) => row.account === EXAMPLE_ACCOUNT) ? [EXAMPLE_ACCOUNT] : [],
    categories: rows.some((row) => row.category === EXAMPLE_CATEGORY) ? [EXAMPLE_CATEGORY] : [],
  };
}

function respond<T>(signal: AbortSignal, operation: () => T): Promise<T> {
  return Promise.resolve().then(() => {
    signal.throwIfAborted();
    return operation();
  });
}

export const createFixtureReviewService: CreateReviewService = () => {
  const batches = new Map<string, FixtureBatch>();
  function read(id: string, version?: string): FixtureBatch {
    const batch = batches.get(id);
    if (!batch) throw new Error('找不到可續辦的批次。');
    if (version !== undefined && version !== String(batch.revision)) {
      throw new Error('審核內容已變更，請重新開啟批次。');
    }
    return batch;
  }
  function readVersion(request: VersionedReviewRequest): FixtureBatch {
    return read(request.batchId, request.version);
  }
  function readDocument(request: DocumentRequest) {
    const batch = readVersion(request);
    return { batch, doc: findDocument(batch, request.documentId) };
  }
  function save(batch: FixtureBatch): ReviewBatch {
    batches.set(batch.id, batch);
    return describeBatch(batch);
  }
  return {
    list(signal) {
      return respond(signal, () => [...batches.values()].reverse().map(describeBatch));
    },
    upload(files, signal) {
      return respond(signal, () => {
        if (files.length === 0) throw new Error('請選擇附件。');
        return save(uploadedBatch(String(batches.size + 1), files));
      });
    },
    seedExample(signal) {
      return respond(signal, () => save(exampleBatch(String(batches.size + 1))));
    },
    review({ batchId, scope, signal }) {
      return respond(signal, () => buildReview(read(batchId), scope));
    },
    apply(request, action) {
      return respond(request.signal, () => {
        const batch = readVersion(request);
        applyAction(batch, request.scope, action);
        batch.revision += 1;
        return buildReview(batch, request.scope);
      });
    },
    preview(request, page, change) {
      return respond(request.signal, () => {
        const { batch, doc } = readDocument(request);
        const index = page - 1;
        if (!Number.isInteger(page) || index < 0 || index >= doc.pageCount) {
          throw new Error('找不到這一頁。');
        }
        if (change) {
          if (
            !['preview', 'declined'].includes(doc.state) ||
            String(doc.revision) !== change.revision
          ) {
            throw new Error('預覽副本已變更，請重新開啟。');
          }
          if (change.kind === 'mask') {
            doc.masked[index] = change.value;
            doc.checked[index] = false;
          } else {
            if (change.value && !doc.masked[index]) throw new Error('請先遮蔽這一頁的帳號。');
            doc.checked[index] = change.value;
          }
          doc.revision += 1;
        }
        return {
          page,
          pageCount: doc.pageCount,
          revision: String(doc.revision),
          checked: doc.checked[index] === true,
          masked: doc.masked[index] === true,
          allChecked: doc.checked.every(Boolean),
          accountText: doc.masked[index] ? '帳號已遮蔽' : '虛構帳號 0000-1234',
          lines: batch.rows
            .filter((row) => row.documentId === doc.id && row.page === page)
            .map((row) => ({
              date: row.date,
              title: row.title,
              amount: row.sourceMoney,
            })),
          disclosure: {
            recipient: '離線辨識替身',
            purpose: '辨識交易明細',
            fields: '你已檢查的遮蔽副本，共 ' + doc.pageCount + ' 頁',
            retention: '副本僅在這次測試工作期間使用。',
          },
        };
      });
    },
    columns(request, suggestRevision) {
      return respond(request.signal, () => {
        const { doc } = readDocument(request);
        if (doc.state !== 'columns') throw new Error('這份表格沒有待處理的欄位。');
        if (suggestRevision !== undefined) {
          if (suggestRevision !== String(doc.revision)) throw new Error('表格樣本已變更。');
          doc.suggested = true;
          doc.revision += 1;
        }
        return {
          revision: String(doc.revision),
          columns: HEADERS,
          suggested: doc.suggested,
          sample: TABLE_ROWS.slice(0, 1),
          fields: doc.suggested
            ? { ...DEFAULT_FIELDS, transfer: '對應帳戶' }
            : { ...DEFAULT_FIELDS },
        };
      });
    },
    matching(request) {
      return respond(request.signal, () => buildMatching(readVersion(request)));
    },
    confirmation(request) {
      return respond(request.signal, () => buildConfirmation(readVersion(request), request.scope));
    },
  };
};
