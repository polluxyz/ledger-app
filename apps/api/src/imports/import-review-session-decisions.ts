/** 將人工決定還原成核對選項，保留重辨識後需要重核的紀錄。 */
import { z } from 'zod';
import { AppException } from '../common/exceptions/app.exception';
import type { MatchingReview, ImportMatchingSnapshot } from './import-matching.service';
import { currencyDigits, money } from './import-reconciliation-amounts';
import { editableTransactionKinds } from './import-reconciliation.types';
import type {
  ReconciliationOptions,
  ReconciliationReview,
  RowPointer,
} from './import-reconciliation.types';
import type { ImportReviewSnapshot } from './import-review-integration';
import { reviewDigest } from './import-review-session-digest';
import type { ReviewDecision, SavedReviewDecision } from './import-review-session.types';
import type { DraftValues } from './import-staging.types';

const ordinal = z.number().int().positive();
const id = z.string().min(1).max(512);
const reason = z.string().trim().min(1).max(300);
const amount = z.string().regex(/^-?\d{1,64}$/);
const currency = z.string().refine((value) => currencyDigits(value) !== undefined);
const precision = z.number().int().min(0).max(4);
const amountSchema = z.object({
  currency,
  amountMinor: amount,
  minorUnitDigits: precision.optional(),
});
const draftValues = amountSchema.partial().extend({
  date: z.string().max(10).optional(),
  purchaseDate: z.string().max(10).optional(),
  postingDate: z.string().max(10).optional(),
  dateBasis: z.enum(['PURCHASE', 'POSTING']).optional(),
});
const controlKind = z.enum(['BANK', 'CARD']);
const sourceControl = z.union([
  z.object({ kind: z.literal('NET'), currency, subtotalOrdinals: z.array(ordinal).min(1) }),
  z.object({ kind: controlKind, currency, openingOrdinal: ordinal, closingOrdinal: ordinal }),
]);
const manualControl = z.union([
  z.object({ kind: z.literal('NET'), currency, expectedMinor: amount }),
  z.object({ kind: controlKind, currency, openingMinor: amount, closingMinor: amount }),
]);
const document = { documentId: id };
const draft = { ...document, draftId: id };
const sourceRow = { ...document, ordinal };
const decisionSchema = z.union([
  z.object({ ...draft, kind: z.literal('CORRECTION'), values: draftValues }),
  z.object({
    ...draft,
    kind: z.literal('DETAIL'),
    detail: z
      .object({
        merchant: z.string().max(300).optional(),
        kind: z.enum(['TRANSFER', ...editableTransactionKinds]).optional(),
        transferAccountId: id.optional(),
        linkedTransferId: id.optional(),
        installment: z
          .object({ current: ordinal, total: ordinal, currentAmountMinor: amount })
          .optional(),
        original: amountSchema.optional(),
        settlement: amountSchema.optional(),
        fee: amountSchema.extend({ included: z.boolean(), draftId: id.optional() }).optional(),
      })
      .refine(
        ({ kind, transferAccountId, linkedTransferId }) =>
          transferAccountId === undefined ||
          (kind === 'TRANSFER' && linkedTransferId === undefined),
      ),
  }),
  z
    .object({ ...draft, kind: z.literal('SKIP'), skipped: z.boolean(), existingId: id.optional() })
    .refine(({ skipped, existingId }) => skipped || existingId === undefined),
  z.object({ ...draft, kind: z.literal('DUPLICATE'), keep: z.boolean() }),
  z.object({ ...draft, kind: z.literal('TRANSFER'), toDraftId: id, existingId: id.optional() }),
  z.object({ ...draft, kind: z.literal('SINGLE_TRANSFER') }),
  z.object({ ...draft, kind: z.literal('REVIEWED') }),
  z.object({
    ...document,
    kind: z.literal('RECEIPT'),
    receipt: z.object({
      draftId: id,
      mode: z.enum(['TOTAL', 'ITEMS', 'CATEGORY']).optional(),
      paidOrdinal: ordinal,
      items: z.array(z.object({ ordinal, categoryId: id.optional() })),
      adjustments: z
        .array(z.object({ ordinal, itemOrdinal: ordinal, kind: z.enum(['DISCOUNT', 'TAX']) }))
        .optional(),
    }),
  }),
  z.object({
    ...sourceRow,
    kind: z.literal('ROW_CORRECTION'),
    values: amountSchema.partial(),
    reason,
  }),
  z.object({ ...sourceRow, kind: z.literal('ROW_SKIP'), skipped: z.boolean() }),
  z.object({
    ...document,
    kind: z.literal('CONTROL'),
    origin: z.literal('SOURCE'),
    control: sourceControl,
  }),
  z.object({
    ...document,
    kind: z.literal('CONTROL'),
    origin: z.literal('MANUAL'),
    control: manualControl,
    reason,
  }),
]);

export function invalidReviewDecision(): AppException {
  return new AppException(
    400,
    'IMPORT_REVIEW_DECISION_INVALID',
    '此審核決定缺少有效的同批來源或資料',
  );
}

export function parseReviewDecision(decision: ReviewDecision): ReviewDecision {
  const checked = decisionSchema.safeParse(decision);
  if (!checked.success) throw invalidReviewDecision();
  return checked.data;
}

export function reviewRowKey({ documentId, ordinal }: RowPointer): string {
  return JSON.stringify([documentId, ordinal]);
}

export function decisionKey(decision: ReviewDecision): string {
  const subject =
    'draftId' in decision
      ? decision.draftId
      : 'ordinal' in decision
        ? decision.ordinal
        : decision.kind === 'CONTROL'
          ? decision.control.currency
          : null;
  return JSON.stringify([decision.documentId, decision.kind, subject]);
}

type ReviewDraft = ImportMatchingSnapshot['drafts'][number];
type ReviewDocument = ImportReviewSnapshot['documents'][number];

interface DocumentBasis {
  source: ReviewDocument;
  draftIds: string[];
  rows: Map<number, ReviewDocument['rows'][number]>;
  expiresAt: number;
}

interface DecisionBasis {
  digest: string;
  expiresAt: number;
}

/** 每次讀取重建依據。只在來源仍吻合時套用人工修正。 */
export class ReviewDecisionBasis {
  private readonly documents: Map<string, DocumentBasis>;
  private readonly drafts: Map<string, ReviewDraft>;

  constructor(
    snapshot: ImportReviewSnapshot,
    private readonly expiries: ReadonlyMap<string, number>,
    now: number,
  ) {
    this.documents = new Map(
      snapshot.documents.flatMap((doc) => {
        if (doc.sourceExpiresAt !== undefined && doc.sourceExpiresAt <= now) return [];
        const draftIds = doc.drafts.filter(({ id }) => expiries.has(id)).map(({ id }) => id);
        const expiresAt = Math.min(
          ...draftIds.map((id) => expiries.get(id)!),
          ...Object.values(doc.sourceRowExpiries ?? {}),
          doc.sourceExpiresAt ?? Infinity,
        );
        return [
          [
            doc.documentId,
            {
              source: doc,
              draftIds,
              rows: new Map(doc.rows.map((row) => [row.ordinal, row])),
              expiresAt,
            },
          ],
        ];
      }),
    );
    this.drafts = new Map(
      snapshot.drafts.filter(({ id }) => expiries.has(id)).map((item) => [item.id, item]),
    );
  }

  affected(decision: ReviewDecision): readonly string[] {
    const doc = this.documents.get(decision.documentId);
    const ids = doc?.draftIds ?? [];
    if ('draftId' in decision) {
      // 重辨識可能重新給識別碼。舊決定未處理前，不能猜測它原本對應哪一列。
      if (this.drafts.get(decision.draftId)?.documentId !== decision.documentId) return ids;
      return decision.kind === 'TRANSFER'
        ? [decision.draftId, decision.toDraftId]
        : [decision.draftId];
    }
    if ('ordinal' in decision && doc?.rows.has(decision.ordinal))
      return ids.filter((id) => this.drafts.get(id)?.sourceOrdinals.includes(decision.ordinal));
    return ids;
  }

  get(decision: ReviewDecision): DecisionBasis | undefined {
    const doc = this.documents.get(decision.documentId);
    if (!doc) return;
    if ('draftId' in decision) {
      const draft = this.drafts.get(decision.draftId);
      if (draft?.documentId !== decision.documentId) return;
      const partner =
        decision.kind === 'TRANSFER'
          ? decision.toDraftId
          : decision.kind === 'DETAIL'
            ? decision.detail.fee?.draftId
            : undefined;
      const other = partner && this.drafts.get(partner);
      if (partner && (!other || partner === draft.id)) return;
      const expiries = [
        this.expiries.get(draft.id)!,
        ...(other ? [this.expiries.get(other.id)!] : []),
      ];
      const values = [this.draftData(draft), ...(other ? [this.draftData(other)] : [])];
      return { digest: reviewDigest(values), expiresAt: Math.min(...expiries) };
    }
    if (!Number.isFinite(doc.expiresAt)) return;
    if ('ordinal' in decision) {
      const row = doc.rows.get(decision.ordinal);
      if (!row) return;
      return {
        digest: reviewDigest(row),
        expiresAt: doc.source.sourceRowExpiries?.[decision.ordinal] ?? doc.expiresAt,
      };
    }
    if (decision.kind === 'CONTROL' && decision.origin === 'SOURCE') {
      const { control } = decision;
      const ordinals =
        control.kind === 'NET'
          ? control.subtotalOrdinals
          : [control.openingOrdinal, control.closingOrdinal];
      const disposition = control.kind === 'NET' ? 'subtotal' : 'balance';
      const rows = ordinals.map((ordinal) => doc.rows.get(ordinal));
      if (
        new Set(ordinals).size !== ordinals.length ||
        rows.some(
          (row) =>
            row?.disposition !== disposition ||
            row.currency !== control.currency ||
            money(row) === undefined,
        )
      )
        return;
      return {
        digest: reviewDigest(rows),
        expiresAt: Math.min(
          ...ordinals.map((ordinal) => doc.source.sourceRowExpiries?.[ordinal] ?? doc.expiresAt),
        ),
      };
    }
    if (decision.kind === 'RECEIPT') {
      const { draftId, paidOrdinal, items, adjustments } = decision.receipt;
      const itemOrdinals = items.map(({ ordinal }) => ordinal);
      const ordinals = [
        paidOrdinal,
        ...itemOrdinals,
        ...(adjustments ?? []).map(({ ordinal }) => ordinal),
      ];
      if (
        !doc.draftIds.includes(draftId) ||
        new Set(ordinals).size !== ordinals.length ||
        ordinals.some((ordinal) => !doc.rows.has(ordinal)) ||
        adjustments?.some(({ itemOrdinal }) => !itemOrdinals.includes(itemOrdinal))
      )
        return;
    }
    // 人工總額未綁定單列，文件的辨識內容變更後要重核。
    return {
      digest: reviewDigest([doc.source.rows, doc.source.drafts]),
      expiresAt: doc.expiresAt,
    };
  }

  attestation(
    decision: ReviewDecision & { draftId: string },
    related: readonly SavedReviewDecision[],
    matched: MatchingReview['drafts'][number] | undefined,
  ): string | undefined {
    const basis = this.get(decision);
    if (!basis) return;
    return reviewDigest([basis.digest, matched, related.map(({ decision }) => decision)]);
  }

  private draftData(draft: ReviewDraft): unknown {
    const doc = this.documents.get(draft.documentId);
    return [draft, draft.sourceOrdinals.map((ordinal) => doc?.rows.get(ordinal))];
  }
}

export function duplicateBasis(
  attestation: string,
  draftId: string,
  review: ReconciliationReview,
  transferDetails = transferCandidateDetails(review),
): string {
  const candidates = review.rows.flatMap((row) =>
    row.draftIds.includes(draftId) ? row.duplicates : [],
  );
  // 顯示資料不參與舊決定的比對。對象或理由改變時仍須重選。
  const digests = candidates.map(({ id, documentId, origin, reasons }) =>
    reviewDigest({ id, ...(documentId !== undefined && { documentId }), origin, reasons }),
  );
  const transfers = new Set(
    review.rows.flatMap((row) => (row.draftIds.includes(draftId) ? row.transferCandidates : [])),
  );
  for (const id of transfers) digests.push(transferDetails.get(id)!);
  for (const { details } of candidates)
    if (details.transferMatch) digests.push(reviewDigest(details));
  return reviewDigest([attestation, [...new Set(digests)].sort()]);
}

/** 顯示內容變動時，保留兩筆的決定須重新確認。 */
export function transferCandidateDetails(review: ReconciliationReview): Map<string, string> {
  const ids = new Set(review.rows.flatMap(({ transferCandidates }) => transferCandidates));
  const details = new Map<string, string>();
  for (const row of review.rows) {
    for (const draft of row.drafts) {
      const { id, date, purchaseDate, postingDate, accountId, amountMinor, currency, merchant } =
        draft;
      if (ids.has(id) && !details.has(id))
        details.set(
          id,
          reviewDigest([
            id,
            date,
            purchaseDate,
            postingDate,
            merchant ?? row.title,
            accountId,
            amountMinor,
            currency,
          ]),
        );
    }
  }
  return details;
}

export function applyReviewDecisions(active: readonly ReviewDecision[]): ReconciliationOptions {
  const details = new Map<string, NonNullable<ReconciliationOptions['details']>[string]>();
  const corrections = new Map<string, DraftValues>();
  const receipts = new Map<string, NonNullable<ReconciliationOptions['receipts']>[string]>();
  const controls = new Map<string, NonNullable<ReconciliationOptions['controls']>[string]>();
  const decisions = new Map<string, 'KEEP' | 'SKIP'>();
  const transferLinks = new Map<string, string>();
  const duplicateTransferSkips = new Map<string, string>();
  const transfers: NonNullable<ReconciliationOptions['transfers']>[number][] = [];
  const rowCorrections: NonNullable<ReconciliationOptions['rowCorrections']>[number][] = [];
  const skippedRows: RowPointer[] = [];
  const reviewedDraftIds: string[] = [];
  const singleTransferDraftIds: string[] = [];
  for (const decision of active) {
    const { documentId } = decision;
    switch (decision.kind) {
      case 'CORRECTION':
        corrections.set(decision.draftId, decision.values);
        break;
      case 'DETAIL':
        {
          const { linkedTransferId, ...detail } = decision.detail;
          details.set(decision.draftId, detail);
          if (linkedTransferId) transferLinks.set(decision.draftId, linkedTransferId);
        }
        break;
      case 'SKIP':
        if (decision.existingId) duplicateTransferSkips.set(decision.draftId, decision.existingId);
        else if (decision.skipped) decisions.set(decision.draftId, 'SKIP');
        break;
      case 'DUPLICATE':
        if (!decision.keep) decisions.set(decision.draftId, 'SKIP');
        else if (decisions.get(decision.draftId) !== 'SKIP')
          decisions.set(decision.draftId, 'KEEP');
        break;
      case 'REVIEWED':
        reviewedDraftIds.push(decision.draftId);
        break;
      case 'SINGLE_TRANSFER':
        singleTransferDraftIds.push(decision.draftId);
        break;
      case 'TRANSFER':
        transfers.push({
          fromDraftId: decision.draftId,
          toDraftId: decision.toDraftId,
          existingId: decision.existingId,
        });
        break;
      case 'RECEIPT':
        receipts.set(documentId, decision.receipt);
        break;
      case 'CONTROL':
        controls.set(documentId, [...(controls.get(documentId) ?? []), decision.control]);
        break;
      case 'ROW_CORRECTION':
        rowCorrections.push({ documentId, ordinal: decision.ordinal, ...decision.values });
        break;
      case 'ROW_SKIP':
        if (decision.skipped) skippedRows.push({ documentId, ordinal: decision.ordinal });
        break;
    }
  }
  return {
    details: Object.fromEntries(details),
    corrections: Object.fromEntries(corrections),
    controls: Object.fromEntries(controls),
    receipts: Object.fromEntries(receipts),
    decisions: Object.fromEntries(decisions),
    transfers,
    rowCorrections,
    skippedRows,
    reviewedDraftIds,
    singleTransferDraftIds,
    ...(transferLinks.size && { transferLinks: Object.fromEntries(transferLinks) }),
    ...(duplicateTransferSkips.size && {
      duplicateTransferSkips: Object.fromEntries(duplicateTransferSkips),
    }),
  };
}
