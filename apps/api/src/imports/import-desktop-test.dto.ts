/** 驗證隔離桌機的頁次、版本與各種人工操作。 */
import { ApiProperty, getSchemaPath } from '@nestjs/swagger';
import { IsObject } from 'class-validator';
import { z } from 'zod';

import {
  compatibleTypeFields,
  desktopFilters,
  receiptAdjustmentKinds,
  receiptModes,
} from './import-review-view.types';
import { parsePostingDay } from './import-posting-plan';
import { transactionFlows } from './import-reconciliation.types';
import {
  CorrectRowActionDto,
  ReceiptActionDto,
  receiptDetailsActionSchema,
  SetTypeActionDto,
  MatchingActionDto,
  reviewTransactionKinds,
  SkipActionDto,
  transferActionModels,
} from './import-intake.dto';

const id = z.uuid();
const rowId = z.string().regex(/^[0-9a-f-]{36}:[1-9]\d*$/i);
const revision = z.string().min(1).max(128);
const name = z.string().max(200);
const amount = z.string().max(32);
const page = z.number().int().min(1).max(2000);
const versioned = { version: revision };
const document = { ...versioned, documentId: id };
const column = z.string().max(256);
const fields = z.strictObject({
  date: column,
  title: column,
  direction: column,
  amount: column,
  currency: column,
  transfer: column,
  account: column.optional(),
  category: column.optional(),
});
const rect = z.strictObject({
  left: z.number().int().nonnegative(),
  top: z.number().int().nonnegative(),
  right: z.number().int().positive(),
  bottom: z.number().int().positive(),
});
const action = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('select'), id: name, selected: z.boolean() }),
  z.strictObject({ kind: z.literal('selectGroup'), id: name, selected: z.boolean() }),
  z.strictObject({ kind: z.literal('selectPage'), selected: z.boolean() }),
  z.strictObject({ kind: z.enum(['selectScope', 'clearScope']) }),
  z.strictObject({
    kind: z.literal('skip'),
    id: rowId,
    skipped: z.boolean(),
    existingId: id.optional(),
  }),
  z.strictObject({ kind: z.literal('reviewIndividually'), id: name }),
  z
    .strictObject({
      kind: z.literal('setType'),
      id: z.string().regex(/^[0-9a-f-]{36}:[1-9]\d*$/i),
      type: z.enum(reviewTransactionKinds),
      flow: z.enum(transactionFlows),
      categoryId: id.optional(),
      transferAccountId: id.optional(),
    })
    .refine(compatibleTypeFields),
  z.strictObject({
    kind: z.literal('pairTransfer'),
    id: rowId,
    otherDraftId: id,
    existingId: id.optional(),
  }),
  z.strictObject({ kind: z.literal('linkTransfer'), id: rowId, existingId: id }),
  z.strictObject({ kind: z.literal('unlinkTransfer'), id: rowId }),
  z.strictObject({
    kind: z.literal('edit'),
    id: name,
    fields: z.strictObject({
      title: name,
      date: z.iso.date().or(z.literal('')),
      amount,
      direction: z.enum(['支出', '收入', '轉帳']),
      account: name,
      category: name,
      keepDuplicate: z.boolean(),
      settlement: amount.optional(),
      statementTotal: amount.optional(),
      statementReason: name.optional(),
    }),
  }),
  z.strictObject({
    kind: z.literal('receipt'),
    id,
    mode: z.enum(receiptModes),
    paid: rowId,
    items: z.array(z.strictObject({ id: rowId, categoryId: id.nullable() })).max(2000),
    adjustments: z
      .array(
        z.strictObject({
          id: rowId,
          itemId: rowId.nullable(),
          kind: z.enum(receiptAdjustmentKinds),
        }),
      )
      .max(2000),
  }),
  z
    .strictObject({
      kind: z.literal('receiptDetails'),
      id,
      date: z
        .string()
        .refine((date) => parsePostingDay(date) !== undefined)
        .optional(),
      merchant: z.string().max(300).optional(),
    })
    .refine(({ date, merchant }) => date !== undefined || merchant !== undefined),
  z.strictObject({
    kind: z.literal('correctRow'),
    id,
    itemId: rowId,
    amount: z.string().regex(/^\d{1,15}(?:\.\d{1,6})?$/),
    reason: z.string().regex(/\S/u).max(300),
  }),
  z
    .strictObject({
      kind: z.literal('match'),
      revision,
      ids: z.array(id).min(1).max(2000),
      account: name,
      category: name.min(1).optional(),
      categoryId: id.optional(),
    })
    .refine(({ category, categoryId }) => category !== undefined || categoryId !== undefined),
  z.strictObject({ kind: z.enum(['consent', 'decline']), documentId: id, revision }),
  z.strictObject({ kind: z.literal('applyColumns'), documentId: id, revision, fields }),
]);

export const desktopCommand = z.strictObject({
  scope: z.strictObject({ filter: z.enum(desktopFilters), documentId: id.or(z.literal('')), page }),
  viewer: id,
  operation: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('review') }),
    z.strictObject({ kind: z.literal('resume') }),
    z.strictObject({ kind: z.literal('process') }),
    z.strictObject({ kind: z.enum(['matching', 'confirmation']), ...versioned }),
    z.strictObject({ kind: z.literal('apply'), ...versioned, action }),
    z.strictObject({
      kind: z.literal('preview'),
      ...document,
      page: page.max(64),
      change: z
        .discriminatedUnion('kind', [
          z.strictObject({
            kind: z.literal('mask'),
            value: z.boolean(),
            revision,
            rectangle: rect.optional(),
          }),
          z.strictObject({ kind: z.literal('check'), value: z.boolean(), revision }),
        ])
        .optional(),
    }),
    z.strictObject({
      kind: z.literal('columns'),
      ...document,
      suggestRevision: revision.optional(),
      sheet: z.string().min(1).max(128).optional(),
      headerRow: page.optional(),
    }),
  ]),
});

export type DesktopCommand = z.infer<typeof desktopCommand>;
export type DesktopAction = z.infer<typeof action>;
export type DesktopFields = z.infer<typeof fields>;

/** 外層使用專案的驗證管線，內層依操作種類拒絕未知欄位。 */
export class DesktopReviewBody {
  @ApiProperty({
    type: 'object',
    additionalProperties: true,
    properties: {
      operation: {
        type: 'object',
        additionalProperties: true,
        properties: {
          action: {
            oneOf: [
              { $ref: getSchemaPath(SetTypeActionDto) },
              { $ref: getSchemaPath(SkipActionDto) },
              ...transferActionModels.map((model) => ({ $ref: getSchemaPath(model) })),
              { $ref: getSchemaPath(ReceiptActionDto) },
              receiptDetailsActionSchema,
              { $ref: getSchemaPath(CorrectRowActionDto) },
              { $ref: getSchemaPath(MatchingActionDto) },
              {
                type: 'object',
                not: {
                  properties: {
                    kind: {
                      enum: [
                        'setType',
                        'skip',
                        'pairTransfer',
                        'linkTransfer',
                        'unlinkTransfer',
                        'receipt',
                        'receiptDetails',
                        'correctRow',
                        'match',
                      ],
                    },
                  },
                },
                additionalProperties: true,
              },
            ],
          },
        },
      },
    },
  })
  @IsObject()
  command!: object;
}
