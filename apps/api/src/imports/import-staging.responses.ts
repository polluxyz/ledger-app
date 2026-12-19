/** 描述測試介面的回應欄位，與公開 API 無接線。 */
import type { ApiResponseSchemaHost } from '@nestjs/swagger';
import { IMPORT_SOURCE_TYPES } from './import-staging.types';

export type ImportResponseSchema = ApiResponseSchemaHost['schema'];
type Schema = ImportResponseSchema;
const uuid: Schema = { type: 'string', format: 'uuid' };
const integer: Schema = { type: 'integer' };
const timestamp: Schema = {
  type: 'integer',
  format: 'int64',
  description: 'UTC epoch milliseconds',
};
const label: Schema = { type: 'string' };
const amount: Schema = {
  type: 'string',
  pattern: '^-?[0-9]+$',
  description: 'Integer minor units',
};

export function record(properties: Record<string, Schema>, optional: string[] = []): Schema {
  return {
    type: 'object',
    properties,
    required: Object.keys(properties).filter((name) => !optional.includes(name)),
  };
}

export function paginated(item: Schema, versioned = true): Schema {
  return record({
    ...(versioned ? { version: integer } : {}),
    page: integer,
    limit: integer,
    total: integer,
    items: { type: 'array', items: item },
  });
}

const batchFields = {
  id: uuid,
  ledgerId: uuid,
  version: integer,
  status: { type: 'string', enum: ['OPEN', 'REVIEW_READY'] },
  createdAt: timestamp,
};

export const batchSummary: Schema = record(batchFields);
export const batchDetail: Schema = record({
  ...batchFields,
  counts: record({ documents: integer, sourceRows: integer, drafts: integer, proposals: integer }),
  nextDraftExpiryAt: { ...timestamp, nullable: true },
  expiringDraftCount: integer,
});

const documentState = {
  documentId: uuid,
  contentVersion: integer,
  status: {
    type: 'string',
    enum: ['QUEUED', 'PROCESSING', 'REVIEW_READY', 'PAUSED', 'FAILED', 'CANCELLED'],
  },
};

export const queuedDocument: Schema = record({ ...documentState, version: integer });
export const uploadedDocument: Schema = record({
  ...documentState,
  version: integer,
  uploadedAt: timestamp,
  expiresAt: timestamp,
});
export const documentProgress: Schema = record({
  ...documentState,
  sourceType: { type: 'string', enum: [...IMPORT_SOURCE_TYPES] },
  uploadedAt: timestamp,
  expiresAt: timestamp,
  pageCount: integer,
  pagesDone: integer,
  progressVersion: integer,
  failureCode: { ...label, nullable: true },
});
export const sourceRow: Schema = record(
  {
    documentId: uuid,
    ordinal: integer,
    disposition: label,
    reference: label,
    currency: label,
    amountMinor: amount,
    minorUnitDigits: integer,
    positions: {
      type: 'array',
      items: {
        oneOf: [
          record({ page: integer, row: integer }),
          record({ sheet: label, row: integer }),
          record({
            page: integer,
            region: record({ x: integer, y: integer, width: integer, height: integer }),
          }),
        ],
      },
    },
  },
  ['currency', 'amountMinor', 'minorUnitDigits'],
);

const stagedItem = { id: uuid, documentId: uuid, status: label, expiresAt: timestamp };
const date: Schema = { type: 'string', format: 'date' };
const draftValues = {
  date,
  purchaseDate: date,
  postingDate: date,
  dateBasis: { type: 'string', enum: ['PURCHASE', 'POSTING'] },
  currency: label,
  amountMinor: amount,
  minorUnitDigits: integer,
};
const optionalValues = Object.keys(draftValues);
export const transactionDraft: Schema = record(
  {
    ...stagedItem,
    ...draftValues,
    groupId: uuid,
    createdAt: timestamp,
    recognized: record(draftValues, optionalValues),
    correction: record(draftValues, optionalValues),
    issueCodes: { type: 'array', items: label },
    sourceOrdinals: { type: 'array', items: integer },
    matches: {
      type: 'array',
      items: record(
        {
          role: label,
          targetKind: label,
          targetId: uuid,
          proposalId: uuid,
          reason: label,
          selected: { type: 'boolean' },
          selectionReason: { ...label, nullable: true },
        },
        ['proposalId'],
      ),
    },
  },
  optionalValues,
);
export const proposal: Schema = record({
  ...stagedItem,
  kind: { type: 'string', enum: ['ACCOUNT', 'CATEGORY'] },
  name: label,
});
export const importErrorResponse: Schema = record(
  {
    statusCode: integer,
    errorCode: label,
    message: label,
    details: { type: 'array', items: label },
  },
  ['details'],
);
