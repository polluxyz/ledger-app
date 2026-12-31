/** 正式匯入的審核、配對及文件回應結構。 */
import { desktopFilters, receiptAdjustmentKinds, receiptModes } from './import-review-view.types';
import { editableTransactionKinds, transactionFlows } from './import-reconciliation.types';
import { record, type ImportResponseSchema } from './import-staging.responses';

type Schema = ImportResponseSchema;
const string: Schema = { type: 'string' };
const optionalText: Schema = { ...string, nullable: true };
const integer: Schema = { type: 'integer' };
const boolean: Schema = { type: 'boolean' };
const uuid: Schema = { type: 'string', format: 'uuid' };
const array = (items: Schema): Schema => ({ type: 'array', items });
const money = record({
  currency: string,
  minor: { type: 'string', pattern: '^-?[0-9]+$' },
  decimalPlaces: integer,
});
const receiptSource = {
  id: string,
  title: string,
  positions: array(string),
  money: { ...money, nullable: true },
} satisfies Record<string, Schema>;
const receipt = record({
  date: string,
  merchant: string,
  mode: { type: 'string', enum: [...receiptModes, null], nullable: true },
  paid: { ...record(receiptSource), nullable: true },
  items: array(record({ ...receiptSource, categoryId: { ...uuid, nullable: true } })),
  adjustments: array(
    record({
      ...receiptSource,
      itemId: optionalText,
      kind: { type: 'string', enum: [...receiptAdjustmentKinds] },
    }),
  ),
  categories: array(record({ id: uuid, name: string })),
  difference: { ...money, nullable: true },
  plannedEntries: integer,
  canEdit: boolean,
  issues: array(string),
});
const scope = record({
  filter: { type: 'string', enum: [...desktopFilters] },
  documentId: string,
  page: integer,
});
const reviewVersion = record(
  {
    filter: {
      type: 'string',
      enum: [
        'ALL',
        'READY',
        'NEEDS_DATA',
        'DUPLICATE',
        'NEEDS_MATCH',
        'RECONCILIATION_ISSUE',
        'SKIPPED',
        'POSTED',
        'UNDONE',
      ],
    },
    documentId: uuid,
    version: string,
  },
  ['documentId'],
);
const drafts = record(
  {
    id: string,
    documentId: uuid,
    title: string,
    status: { type: 'string', enum: desktopFilters.slice(1) },
    date: string,
    amount: string,
    direction: string,
    type: { type: 'string', enum: [...editableTransactionKinds, 'TRANSFER', null], nullable: true },
    flow: { type: 'string', enum: [...transactionFlows, null], nullable: true },
    canSetType: boolean,
    typeConfirmationRequired: boolean,
    refundReferences: array(
      record(
        { id: uuid, extent: { type: 'string', enum: ['FULL', 'PARTIAL'] }, reference: string },
        ['reference'],
      ),
    ),
    account: string,
    accountId: uuid,
    transferAccountId: uuid,
    transfer: record(
      {
        kind: { type: 'string', enum: ['PAIR', 'ACCOUNT', 'LINK'] },
        from: string,
        to: string,
        otherDraftId: uuid,
      },
      ['otherDraftId'],
    ),
    transferCandidates: array(
      record(
        {
          id: uuid,
          kind: { type: 'string', enum: ['PAIR', 'EXISTING', 'DUPLICATE'] },
          documentId: uuid,
          date: string,
          title: string,
          account: string,
          money: { ...money, nullable: true },
          dayGap: { ...integer, nullable: true },
          canLink: boolean,
          canSkipDuplicate: boolean,
        },
        ['documentId'],
      ),
    ),
    groupMembers: array(record({ id: string, documentId: uuid, title: string })),
    category: string,
    money: { ...money, nullable: true },
    sourceMoney: { ...money, nullable: true },
    positions: array(string),
    reasons: array(string),
    selection: { type: 'string', enum: ['none', 'explicit', 'bulk'] },
    selected: boolean,
    canEdit: boolean,
    canSkip: boolean,
    canReviewIndividually: boolean,
    canSelectGroup: boolean,
    duplicateReference: optionalText,
    keepDuplicate: boolean,
    group: optionalText,
    staged: boolean,
    settlement: string,
    settlementCurrency: string,
    statementTotal: string,
    statementReason: string,
    draftId: uuid,
    receipt,
  },
  [
    'settlementCurrency',
    'draftId',
    'receipt',
    'type',
    'flow',
    'canSetType',
    'typeConfirmationRequired',
    'refundReferences',
    'accountId',
    'transferAccountId',
    'transfer',
    'transferCandidates',
    'groupMembers',
  ],
);

export const reviewResponse: Schema = record(
  {
    batch: record({ id: uuid, title: string, pending: integer, expiryNotice: optionalText }),
    version: string,
    reviewVersion,
    scope,
    pages: integer,
    documents: array(
      record({
        id: uuid,
        name: string,
        state: {
          type: 'string',
          enum: [
            'preview',
            'declined',
            'columns',
            'ready',
            'failed',
            'paused',
            'queued',
            'reading',
          ],
        },
        pageCount: integer,
        pagesDone: integer,
        contentVersion: integer,
        draftCount: integer,
        exclusion: { ...record({ position: string, reason: string }), nullable: true },
        error: optionalText,
      }),
    ),
    rows: array(drafts),
    counts: record(Object.fromEntries(desktopFilters.map((key) => [key, integer]))),
    statusCounts: record(
      Object.fromEntries(
        [
          'READY',
          'NEEDS_DATA',
          'DUPLICATE',
          'NEEDS_MATCH',
          'RECONCILIATION_ISSUE',
          'SKIPPED',
          'POSTED',
          'UNDONE',
        ].map((key) => [key, integer]),
      ),
    ),
    batchTotals: record({ sourceRows: integer, drafts: integer, booked: integer, undone: integer }),
    bulkCount: integer,
    canMatch: boolean,
    accounts: array(string),
    accountOptions: array(record({ id: uuid, name: string })),
    categories: array(string),
    categoryOptions: array(
      record({ id: uuid, name: string, type: { type: 'string', enum: ['EXPENSE', 'INCOME'] } }),
    ),
    selection: record({
      scope: string,
      selected: integer,
      remaining: integer,
      sourceRows: integer,
      drafts: integer,
      expected: integer,
      links: integer,
      totals: array(
        record({
          currency: string,
          count: integer,
          income: money,
          expense: money,
          transfer: money,
        }),
      ),
      accounts: array(string),
      categories: array(string),
      notices: array(string),
      canSummarize: boolean,
    }),
  },
  ['categoryOptions', 'accountOptions'],
);

const proposal = record({ kind: string, name: string, type: string, institutionId: optionalText }, [
  'institutionId',
]);
const candidate = record({ id: uuid, name: string, reason: string });
export const matchingResponse: Schema = record({
  revision: string,
  account: record({ name: string, kind: string, institution: string }),
  category: string,
  categoryId: { ...uuid, nullable: true },
  candidates: array(record({ id: uuid, title: string, source: string, exception: optionalText })),
  suggestedIds: array(uuid),
  accountOptions: array(
    record({ id: uuid, name: string, type: string, institutionId: optionalText }),
  ),
  categoryOptions: array(record({ id: uuid, name: string, type: string })),
  groups: array(
    record(
      {
        id: string,
        role: string,
        candidates: array(candidate),
        recommendedId: uuid,
        proposal,
        issue: string,
        drafts: array(record({ draftId: uuid, documentId: uuid, issue: string }, ['issue'])),
      },
      ['recommendedId', 'proposal', 'issue'],
    ),
  ),
});

const disclosure = record({
  recipient: string,
  purpose: string,
  fields: string,
  retention: string,
});
export const pageResponse: Schema = record({
  page: integer,
  sourcePage: integer,
  pageCount: integer,
  revision: uuid,
  checked: boolean,
  allChecked: boolean,
  masked: boolean,
  accountText: string,
  canConsent: boolean,
  lines: array(record({ date: string, title: string, amount: { ...money, nullable: true } })),
  image: record({ pngBase64: { type: 'string', format: 'byte' }, alt: string }),
  disclosure,
});

export const consentResponse: Schema = record({ consent: boolean });
export const publishedResponse: Schema = record({ published: boolean });
export const columnsResponse: Schema = record(
  {
    columns: array(string),
    revision: uuid,
    suggested: boolean,
    canSuggest: boolean,
    sample: array(array(string)),
    sampleHeaders: array(string),
    fields: record(
      {
        date: string,
        title: string,
        direction: string,
        amount: string,
        currency: string,
        transfer: string,
        account: string,
        category: string,
      },
      ['account', 'category'],
    ),
    sheet: string,
    headerRow: integer,
    sheets: array(string),
    disclosure,
  },
  ['sheet', 'sheets', 'disclosure'],
);
