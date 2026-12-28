/** 描述帳務核心回傳的安全欄位及日期與金額格式。 */
import type { ApiResponseSchemaHost } from '@nestjs/swagger';
import { importDigestPattern, importReviewFilters } from './import-accounting.dto';
import { IMPORT_SOURCE_TYPES } from './import-staging.types';

type Schema = ApiResponseSchemaHost['schema'];
const uuid: Schema = { type: 'string', format: 'uuid' };
const digest: Schema = { type: 'string', pattern: importDigestPattern };
const label: Schema = { type: 'string' };
const integer: Schema = { type: 'integer' };
const boolean: Schema = { type: 'boolean' };
const timestamp: Schema = { type: 'string', format: 'date-time' };
const amount: Schema = { type: 'string', pattern: '^-?[0-9]+$', description: '最小貨幣單位' };
const dateBasis: Schema = { type: 'string', enum: ['PURCHASE', 'POSTING'] };
const sourceType: Schema = { type: 'string', enum: [...IMPORT_SOURCE_TYPES] };

function record(properties: Record<string, Schema>, optional: readonly string[] = []): Schema {
  return {
    type: 'object',
    properties,
    required: Object.keys(properties).filter((name) => !optional.includes(name)),
  };
}

function array(items: Schema): Schema {
  return { type: 'array', items };
}

const review = record(
  { filter: { type: 'string', enum: [...importReviewFilters] }, documentId: uuid, version: digest },
  ['documentId'],
);
const rowPointer = record({ documentId: uuid, ordinal: integer });
const moneyFields = { currency: label, amountMinor: amount, minorUnitDigits: integer };
const amountView = record(moneyFields, ['minorUnitDigits']);
const totals = array(
  record({
    currency: label,
    incomeMinor: amount,
    expenseMinor: amount,
    transferMinor: { ...amount, pattern: '^[0-9]+$' },
  }),
);

export const importConfirmationPreviewSchema: Schema = record({
  approval: record({ review, previewId: digest, groupIds: array(digest) }),
  summary: record({
    counts: record({
      sourceRows: integer,
      plannedEntries: integer,
      linkOnly: integer,
      drafts: integer,
      remainingDrafts: integer,
      alreadyPostedDrafts: integer,
    }),
    totals,
    settlementTotals: totals,
    entries: array(
      record(
        {
          ...moneyFields,
          kind: { type: 'string', enum: ['INCOME', 'EXPENSE', 'TRANSFER'] },
          date: { type: 'string', format: 'date' },
          dateBasis,
          categoryId: uuid,
          categoryProposalId: digest,
          settlement: amountView,
          draftIds: array(uuid),
          sources: array(rowPointer),
          movements: array({
            oneOf: [
              record({ accountId: uuid, amountMinor: amount }),
              record({ accountProposalId: digest, amountMinor: amount }),
            ],
          }),
        },
        ['minorUnitDigits', 'dateBasis', 'categoryId', 'categoryProposalId', 'settlement'],
      ),
    ),
    links: array(record({ transactionId: uuid, sources: array(rowPointer) })),
    proposals: array(
      record(
        {
          id: digest,
          kind: { type: 'string', enum: ['ACCOUNT', 'CATEGORY'] },
          name: label,
          type: label,
          institutionId: label,
        },
        ['institutionId'],
      ),
    ),
  }),
});

export const importConfirmationResultSchema: Schema = record(
  {
    confirmationId: uuid,
    progressSynced: boolean,
    groups: array({
      oneOf: [
        record({
          groupId: digest,
          status: { type: 'string', enum: ['POSTED'] },
          transactionIds: array(uuid),
        }),
        record({ groupId: digest, status: { type: 'string', enum: ['PENDING'] } }),
        record({ groupId: digest, status: { type: 'string', enum: ['FAILED'] }, code: label }),
      ],
    }),
  },
  ['confirmationId', 'progressSynced'],
);

export const importConfirmationPageSchema: Schema = record({
  page: integer,
  limit: integer,
  total: integer,
  items: array(
    record({
      batchId: uuid,
      confirmationId: uuid,
      createdAt: timestamp,
      groupCount: integer,
      undoneGroupCount: integer,
      transactionCount: integer,
      sourceTypes: array(sourceType),
    }),
  ),
});

const positions = array(
  record(
    {
      page: integer,
      row: integer,
      sheetOrdinal: integer,
      region: record({ x: integer, y: integer, width: integer, height: integer }),
    },
    ['page', 'row', 'sheetOrdinal', 'region'],
  ),
);
const source = {
  documentId: uuid,
  sourceType,
  ordinal: integer,
  purchaseDate: { ...timestamp, nullable: true },
  postingDate: { ...timestamp, nullable: true },
  dateBasis: { ...dateBasis, nullable: true },
  acceptedDate: { ...timestamp, nullable: true },
  acceptedAmount: { ...integer, nullable: true, description: '帳本幣別的分' },
  positions,
};

export const importSourcesSchema: Schema = array(
  record({ batchId: uuid, confirmationId: uuid, source: record(source) }),
);

export const importConfirmationDetailSchema: Schema = record({
  id: uuid,
  acceptedVersion: integer,
  createdAt: timestamp,
  groups: array(
    record({
      groupId: digest,
      expectedTransactionCount: integer,
      protectedAt: { ...timestamp, nullable: true },
      undo: { ...record({ id: uuid, createdAt: timestamp }), nullable: true },
      sources: array(record({ ...source, transactionIds: array(uuid) })),
      transactions: array(
        record({
          transactionId: uuid,
          disposition: { type: 'string', enum: ['CREATED', 'MATCHED'] },
          deleted: boolean,
        }),
      ),
    }),
  ),
});

const reason: Schema = {
  type: 'string',
  enum: [
    'ELIGIBLE',
    'ALREADY_UNDONE',
    'UNAVAILABLE',
    'MOVED',
    'DELETED',
    'MATCHED',
    'EDITED',
    'MARKED',
    'DEBT',
    'SPLIT',
    'SETTLEMENT',
    'MERGED',
    'DIFFERENCE',
    'OTHER_IMPORT',
    'GROUP_PROTECTED',
  ],
};
const approvedGroup = { groupId: digest, version: digest, eligible: boolean };

export const importUndoPreviewSchema: Schema = record({
  approval: record({
    confirmationId: uuid,
    groups: array(record(approvedGroup)),
    previewId: digest,
  }),
  groups: array(
    record({
      ...approvedGroup,
      expectedTransactionCount: integer,
      reason,
      members: array(record({ transactionId: uuid, reason })),
    }),
  ),
});

export const importUndoResultSchema: Schema = record({
  groups: array(
    record({ id: uuid, groupId: digest, createdAt: timestamp, transactionIds: array(uuid) }),
  ),
});

export const importAccountingErrorSchema: Schema = record(
  { statusCode: integer, errorCode: label, message: label, details: array(label) },
  ['details'],
);
