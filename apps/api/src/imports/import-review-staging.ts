/** 將審核決定與選取接到 S2 隔離暫存。入口由呼叫端明確建立。 */
import { AppException } from '../common/exceptions/app.exception';
import type { SavedMatchingDecision } from './import-matching.service';
import { reviewSnapshotConflict } from './import-reconciliation.service';
import { stagedReviewSource } from './import-review-integration';
import {
  restoreReviewDecision,
  stagedDecisionKey,
  stageReviewDecision,
} from './import-review-staging-decisions';
import { ImportReviewSession, type ReviewSessionInputs } from './import-review-session';
import { decisionKey } from './import-review-session-decisions';
import { reviewDigest } from './import-review-session-digest';
import type { ReviewSessionStore, SavedReviewDecision } from './import-review-session.types';
import type { ImportStagingService } from './import-staging.service';
import type {
  BatchScope,
  ReviewDecision,
  ReviewDecisionKey,
  ReviewState,
  ReviewWriteBasis,
} from './import-staging.types';

type Staging = Pick<
  ImportStagingService,
  'reviewCollection' | 'readReviewState' | 'saveReviewState' | 'serializeWithPosting'
>;
export interface StagedReviewSessionInputs extends Omit<
  ReviewSessionInputs,
  'store' | 'readSnapshot' | 'serializeWithPosting'
> {
  hints?: Parameters<typeof stagedReviewSource>[1];
}
type StoredDecision = ReviewState['decisions'][number];
type Match = Extract<StoredDecision, { decisionKind: 'MATCH' }>;
type Proposal = Extract<ReviewDecision, { decisionKind: 'PROPOSAL' }>;
type Write = ReviewDecision & ReviewWriteBasis;

function idOf(record: ReviewDecisionKey): string {
  return JSON.stringify([
    record.documentId,
    record.subjectKind,
    record.subjectId,
    record.decisionKind,
    'role' in record ? record.role : '',
  ]);
}

function proposalKey(documentId: string, id: string): string {
  return JSON.stringify([documentId, id]);
}

function restoreMatch(
  scope: BatchScope,
  { documentId, subjectId: draftId, role, value, basisDigest, expiresAt, requiresReview }: Match,
  proposals: ReadonlyMap<string, Extract<StoredDecision, { decisionKind: 'PROPOSAL' }>>,
): SavedMatchingDecision {
  const groupId = value.groupId ?? '';
  const base = { documentId, draftId, role, basisDigest, expiresAt, requiresReview };
  switch (value.kind) {
    case 'DEFER':
      return { ...base, value: { groupId, kind: 'DEFER' } };
    case 'EXISTING':
      return {
        ...base,
        value: {
          groupId,
          kind: 'EXISTING',
          target:
            role === 'CATEGORY'
              ? { kind: 'CATEGORY', id: value.id, ledgerId: scope.ledgerId }
              : { kind: 'ACCOUNT', id: value.id, ownerId: scope.uploaderId },
        },
      };
    case 'PROPOSAL': {
      const record = proposals.get(proposalKey(documentId, value.id));
      if (!record) break;
      const { kind, name, type } = record.value;
      const proposal =
        kind === 'ACCOUNT'
          ? { kind, name, type, institutionId: record.value.institutionId ?? null }
          : { kind, name, type };
      return {
        ...base,
        expiresAt: Math.min(expiresAt, record.expiresAt),
        value: { groupId, kind: 'PROPOSAL', proposal: { ...proposal, id: value.id } },
      };
    }
  }
  // S2 的名稱提案缺少審核要求的種類。先標示衝突並請使用者重選。
  return { ...base, value: { groupId, kind: 'UNRESOLVED' } };
}

function restoreDecisions(scope: BatchScope, records: readonly StoredDecision[]) {
  const proposals = new Map(
    records.flatMap((record) =>
      record.decisionKind === 'PROPOSAL'
        ? [[proposalKey(record.documentId, record.subjectId), record] as const]
        : [],
    ),
  );
  const decisions: SavedReviewDecision[] = [];
  const matching: SavedMatchingDecision[] = [];
  for (const record of records) {
    if (record.decisionKind === 'MATCH') matching.push(restoreMatch(scope, record, proposals));
    else if (record.decisionKind !== 'PROPOSAL') {
      const decision = restoreReviewDecision(record);
      if (decision) {
        const { basisDigest, expiresAt, requiresReview } = record;
        decisions.push({ decision, basisDigest, expiresAt, requiresReview });
      }
    }
  }
  return { decisions, matching };
}

function matchingWrites(
  records: readonly SavedMatchingDecision[],
  previous: ReadonlyMap<string, StoredDecision>,
) {
  const proposals = new Map<
    string,
    Proposal & { value: { draftIds: string[] }; expiresAt: number }
  >();
  const matches: Write[] = records.map(
    ({ documentId, draftId, role, value, basisDigest, expiresAt }) => {
      const key = {
        documentId,
        subjectKind: 'DRAFT',
        subjectId: draftId,
        decisionKind: 'MATCH',
        role,
      } as const;
      const { groupId } = value;
      if (value.kind === 'UNRESOLVED') {
        const record = previous.get(idOf(key));
        if (!record || record.decisionKind !== 'MATCH') throw reviewSnapshotConflict();
        return { ...key, value: record.value, basisDigest, expiresAt };
      }
      if (value.kind === 'PROPOSAL') {
        const { id, ...fields } = value.proposal;
        const sameDocument = proposalKey(documentId, id);
        const prior = proposals.get(sameDocument);
        if (prior) {
          if (!prior.value.draftIds.includes(draftId)) prior.value.draftIds.push(draftId);
          prior.expiresAt = Math.min(prior.expiresAt, expiresAt);
        } else {
          proposals.set(sameDocument, {
            documentId,
            subjectKind: 'PROPOSAL',
            subjectId: id,
            decisionKind: 'PROPOSAL',
            value: { ...fields, draftIds: [draftId] },
            expiresAt,
          });
        }
      }
      return {
        ...key,
        basisDigest,
        expiresAt,
        value:
          value.kind === 'DEFER'
            ? { kind: 'DEFER', groupId: groupId || undefined }
            : {
                kind: value.kind,
                id: value.kind === 'EXISTING' ? value.target.id : value.proposal.id,
                groupId: groupId || undefined,
              },
      };
    },
  );
  for (const proposal of proposals.values()) proposal.value.draftIds.sort();
  return [...proposals.values(), ...matches];
}

function sameWrite(write: Write, record: StoredDecision): boolean {
  return (
    write.expiresAt === record.expiresAt &&
    (write.basisDigest === undefined || write.basisDigest === record.basisDigest) &&
    reviewDigest(write.value) === reviewDigest(record.value)
  );
}

function storeFor(staging: Staging): ReviewSessionStore {
  return {
    async read(scope) {
      const { version, decisions, selections } = await staging.readReviewState(scope);
      return {
        scope,
        ...version,
        ...restoreDecisions(scope, decisions),
        selections: selections.map((record) => ({ ...record, filter: record.filter ?? 'ALL' })),
      };
    },
    async compareAndSwap(scope, expected, changes) {
      const current = await staging.readReviewState(scope);
      const { generation, sourceVersion, decisionVersion } = current.version;
      if (
        expected.generation !== generation ||
        expected.sourceVersion !== sourceVersion ||
        expected.decisionVersion !== decisionVersion
      )
        return false;
      const prior = new Map(current.decisions.map((record) => [idOf(record), record]));
      // 只寫不同的欄位。保留未重核的決定原本綁定的來源摘要。
      const decisions: Write[] = [];
      const removeDecisions: ReviewDecisionKey[] = [];
      const update = (
        records: readonly StoredDecision[],
        writes: readonly Write[],
        confirmed: ReadonlySet<string>,
      ) => {
        const next = new Set(writes.map(idOf));
        for (const record of records) {
          if (!next.has(idOf(record))) removeDecisions.push(stagedDecisionKey(record));
        }
        for (const write of writes) {
          const record = prior.get(idOf(write));
          if (
            !record ||
            !sameWrite(write, record) ||
            (record.requiresReview && confirmed.has(idOf(write)))
          )
            decisions.push(write);
        }
      };
      if (changes.decisions) {
        const ordinary = current.decisions.filter(
          (record) =>
            record.decisionKind !== 'MATCH' &&
            record.decisionKind !== 'PROPOSAL' &&
            restoreReviewDecision(record) !== undefined,
        );
        // T09a 可依文件識別碼保存控制值。更新時沿用已有的鍵。
        const identifiers = new Map<string, string>();
        for (const record of ordinary) {
          if (record.decisionKind !== 'STATEMENT_CONTROL') continue;
          const decision = restoreReviewDecision(record)!;
          identifiers.set(decisionKey(decision), record.subjectId);
        }
        const confirmed = new Set<string>();
        const writes = changes.decisions.map(
          ({ decision, basisDigest, expiresAt, requiresReview }) => {
            const write = stageReviewDecision(decision);
            if (write.decisionKind === 'STATEMENT_CONTROL') {
              write.subjectId = identifiers.get(decisionKey(decision)) ?? write.subjectId;
            }
            if (requiresReview === undefined) confirmed.add(idOf(write));
            return { ...write, basisDigest, expiresAt };
          },
        );
        update(ordinary, writes, confirmed);
      }
      if (changes.matching) {
        const linkedProposals = new Set(
          current.decisions.flatMap(({ documentId, decisionKind, value }) =>
            decisionKind === 'MATCH' && value.kind === 'PROPOSAL'
              ? [proposalKey(documentId, value.id)]
              : [],
          ),
        );
        const confirmed = new Set(
          changes.matching.flatMap(({ documentId, draftId, role, requiresReview }) =>
            requiresReview === undefined
              ? [
                  idOf({
                    documentId,
                    subjectKind: 'DRAFT',
                    subjectId: draftId,
                    role,
                    decisionKind: 'MATCH',
                  }),
                ]
              : [],
          ),
        );
        update(
          current.decisions.filter(
            (record) =>
              record.decisionKind === 'MATCH' ||
              (record.decisionKind === 'PROPOSAL' &&
                linkedProposals.has(proposalKey(record.documentId, record.subjectId))),
          ),
          matchingWrites(changes.matching, prior),
          confirmed,
        );
      }
      const selections = changes.selections?.map(
        ({ draftId, groupId, mode, filter, basisDigest, expiresAt }) => ({
          draftId,
          groupId,
          mode,
          filter,
          basisDigest,
          expiresAt,
        }),
      );
      try {
        await staging.saveReviewState(scope, {
          expected: { ...current.version, validUntil: expected.validUntil },
          decisions,
          removeDecisions,
          selections,
        });
      } catch (error) {
        if (error instanceof AppException && error.errorCode === 'IMPORT_VERSION_CONFLICT')
          return false;
        throw error;
      }
      return true;
    },
  };
}

/** 供正式匯入、入帳及隔離測試使用。每次操作重讀當下清單、暫存及權限。 */
export function createStagedReviewSession(
  staging: Staging,
  { hints, ...inputs }: StagedReviewSessionInputs,
): ImportReviewSession {
  return new ImportReviewSession({
    ...inputs,
    readSnapshot: stagedReviewSource(staging, hints),
    store: storeFor(staging),
    serializeWithPosting: (scope, run) => staging.serializeWithPosting(scope, run),
  });
}
