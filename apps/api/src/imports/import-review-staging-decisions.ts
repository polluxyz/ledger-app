/** 對應審核服務的決定與 SQLite 已核可的欄位。 */
import { reviewDigest } from './import-review-session-digest';
import type { ReviewDecision } from './import-review-session.types';
import type { ReviewDecision as StagedDecision, ReviewDecisionKey } from './import-staging.types';

type Ordinary = Exclude<StagedDecision, { decisionKind: 'MATCH' | 'PROPOSAL' }>;

export function stageReviewDecision(decision: ReviewDecision): Ordinary {
  const { documentId, kind } = decision;
  const base = { documentId };
  if ('draftId' in decision) {
    const subject = { ...base, subjectKind: 'DRAFT' as const, subjectId: decision.draftId };
    switch (kind) {
      case 'CORRECTION':
        return { ...subject, decisionKind: kind, value: decision.values };
      case 'DETAIL':
        return { ...subject, decisionKind: kind, value: decision.detail };
      case 'SKIP':
        return {
          ...subject,
          decisionKind: kind,
          value: decision.existingId ? { transactionId: decision.existingId } : decision.skipped,
        };
      case 'DUPLICATE':
        return { ...subject, decisionKind: kind, value: decision.keep ? 'KEEP' : 'SKIP' };
      case 'TRANSFER':
        return {
          ...subject,
          decisionKind: kind,
          value: { toDraftId: decision.toDraftId, existingId: decision.existingId },
        };
      case 'SINGLE_TRANSFER':
      case 'REVIEWED':
        return { ...subject, decisionKind: kind, value: true };
    }
  }
  if ('ordinal' in decision) {
    const subject = { ...base, subjectKind: 'SOURCE_ROW' as const, subjectId: decision.ordinal };
    return kind === 'ROW_CORRECTION'
      ? { ...subject, decisionKind: kind, value: { ...decision.values, reason: decision.reason } }
      : { ...subject, decisionKind: 'SKIP', value: decision.skipped };
  }
  if (decision.kind === 'RECEIPT') {
    const { draftId, ...value } = decision.receipt;
    return { ...base, subjectKind: 'DRAFT', subjectId: draftId, decisionKind: 'RECEIPT', value };
  }
  return {
    ...base,
    subjectKind: 'DOCUMENT',
    // 同一份帳單可以有多種幣別的控制值。
    subjectId: reviewDigest([documentId, decision.control.currency]),
    decisionKind: 'STATEMENT_CONTROL',
    value:
      decision.origin === 'MANUAL'
        ? { ...decision.control, reason: decision.reason }
        : decision.control,
  };
}

export function restoreReviewDecision(record: Ordinary): ReviewDecision | undefined {
  const { documentId, subjectId, decisionKind: kind, value } = record;
  const base = { documentId };
  switch (kind) {
    case 'CORRECTION':
      return { ...base, kind, draftId: subjectId, values: value };
    case 'DETAIL':
      return { ...base, kind, draftId: subjectId, detail: value };
    case 'SKIP':
      return record.subjectKind === 'DRAFT'
        ? {
            ...base,
            kind: 'SKIP',
            draftId: record.subjectId,
            ...(typeof record.value === 'boolean'
              ? { skipped: record.value }
              : { skipped: true, existingId: record.value.transactionId }),
          }
        : { ...base, kind: 'ROW_SKIP', ordinal: record.subjectId, skipped: record.value };
    case 'DUPLICATE':
      return { ...base, kind, draftId: subjectId, keep: value === 'KEEP' };
    case 'TRANSFER':
      return { ...base, kind, draftId: subjectId, ...value };
    case 'SINGLE_TRANSFER':
    case 'REVIEWED':
      return value ? { ...base, kind, draftId: subjectId } : undefined;
    case 'ROW_CORRECTION': {
      const { reason, ...values } = value;
      return { ...base, kind, ordinal: subjectId, values, reason };
    }
    case 'RECEIPT':
      return { ...base, kind, receipt: { draftId: subjectId, ...value } };
    case 'STATEMENT_CONTROL': {
      if ('expectedMinor' in value || 'openingMinor' in value) {
        const { reason, ...control } = value;
        return { ...base, kind: 'CONTROL', origin: 'MANUAL', control, reason };
      }
      return { ...base, kind: 'CONTROL', origin: 'SOURCE', control: value };
    }
  }
}

export function stagedDecisionKey(record: StagedDecision): ReviewDecisionKey {
  const { documentId, decisionKind, subjectKind, subjectId } = record;
  const key = { documentId, decisionKind, subjectKind, subjectId };
  return record.decisionKind === 'MATCH'
    ? ({ ...key, role: record.role } as ReviewDecisionKey)
    : (key as ReviewDecisionKey);
}
