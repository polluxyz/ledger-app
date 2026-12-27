/** 串接離線來源、集中配對及逐列核對。預覽階段沒有帳務寫入入口。 */
import { AppException } from '../common/exceptions/app.exception';
import {
  ImportMatchingService,
  type ImportMatchingCatalog,
  type ApplyMatching,
  type ApplyResult,
  type ImportMatchingInputs,
  type ImportMatchingSnapshot,
  type MatchingPreview,
  type MatchingReview,
} from './import-matching.service';
import {
  ImportReconciliationService,
  documentFromImportPages,
  readStagedSnapshot,
  reviewSnapshotConflict,
} from './import-reconciliation.service';
import { reviewDraftValues } from './import-reconciliation-drafts';
import type {
  ReconciliationOptions,
  ReconciliationReference,
  ReconciliationReview,
  ReviewedDraft,
} from './import-reconciliation.types';
import type { ReviewReason } from './import-review-reasons';
import type { ImportStagingService } from './import-staging.service';
import type { BatchScope, ImportPage } from './import-staging.types';

type ReviewDocument = Omit<ReturnType<typeof documentFromImportPages>, 'proposals'> & {
  sourceExpiresAt?: number;
  sourceType?: import('./import-staging.types').SourceType;
  sourceRowExpiries?: Readonly<Record<number, number>>;
};
type Hints = ImportMatchingSnapshot['hints'];
type SnapshotReader = ImportMatchingInputs<ImportReviewSnapshot>['readSnapshot'];

export interface ImportReviewSnapshot extends ImportMatchingSnapshot {
  documents: readonly ReviewDocument[];
}

export interface ReviewInputs extends ImportMatchingInputs<ImportReviewSnapshot> {
  references?: (
    scope: BatchScope,
    drafts: readonly ReviewedDraft[],
  ) => readonly ReconciliationReference[] | Promise<readonly ReconciliationReference[]>;
}

interface SourcePages {
  documentId: string;
  pages: readonly ImportPage[];
  pageCount: number;
  expiresAt: number;
}

function reviewSnapshot(
  scope: BatchScope,
  version: number,
  documents: readonly ReviewDocument[],
  proposals: ImportMatchingSnapshot['proposals'],
  hints: Hints,
): ImportReviewSnapshot {
  return {
    scope,
    version,
    documents,
    drafts: documents.flatMap(({ drafts }) => drafts),
    sourceRows: documents.flatMap(({ rows }) => rows),
    proposals,
    hints,
    sourceExpiries: documents.flatMap(({ sourceExpiresAt, sourceRowExpiries }) => [
      ...(sourceExpiresAt === undefined ? [] : [sourceExpiresAt]),
      ...Object.values(sourceRowExpiries ?? {}),
    ]),
  };
}

/** 直接接收 S3 真實讀表或離線辨識的頁面。 */
export function reviewPages(
  scope: BatchScope,
  version: number,
  sources: readonly SourcePages[],
  hints?: Hints,
): ImportReviewSnapshot {
  const documents = sources.map(({ documentId, pages, pageCount, expiresAt }) => ({
    ...documentFromImportPages(documentId, pages, pageCount, expiresAt),
    sourceExpiresAt: expiresAt,
  }));
  return reviewSnapshot(
    scope,
    version,
    documents,
    documents.flatMap(({ proposals }) => proposals),
    hints,
  );
}

/** 透過 S2 的驗權及分頁讀取。保留暫存的草稿識別碼、原值及修正。 */
export function stagedReviewSource(
  staging: Pick<ImportStagingService, 'reviewCollection'>,
  hints?: (scope: BatchScope, documents: readonly ReviewDocument[]) => Hints,
): SnapshotReader {
  return async (scope) => {
    const snapshot = await readStagedSnapshot(
      { collection: staging.reviewCollection.bind(staging) },
      scope,
      true,
    );
    if (snapshot.version === undefined) throw reviewSnapshotConflict();
    const documents = snapshot.documents
      .filter(({ status }) => status !== 'CANCELLED')
      .map((doc) => {
        const sourceRowExpiries: Record<number, number> = {};
        const rows = doc.rows.map(
          ({
            reviewExpiresAt,
            ...source
          }: (typeof doc.rows)[number] & {
            reviewExpiresAt?: number;
          }) => {
            if (reviewExpiresAt !== undefined) sourceRowExpiries[source.ordinal] = reviewExpiresAt;
            return source;
          },
        );
        return { ...doc, rows, sourceRowExpiries };
      });
    return reviewSnapshot(
      scope,
      snapshot.version,
      documents,
      snapshot.proposals,
      hints?.(scope, documents),
    );
  };
}

/** 供內部呼叫。取消批次後釋放配對，關閉時清除所有程序內選擇。 */
export class ImportReviewIntegration {
  private readonly matching: ImportMatchingService<ImportReviewSnapshot>;

  constructor(private readonly inputs: ReviewInputs) {
    this.matching = new ImportMatchingService(inputs);
  }

  preview(scope: BatchScope): Promise<MatchingPreview> {
    return this.matching.preview(scope);
  }

  apply(scope: BatchScope, command: ApplyMatching): Promise<ApplyResult> {
    return this.matching.apply(scope, command);
  }

  cancel(scope: BatchScope): void {
    this.matching.cancel(scope);
  }

  close(): void {
    this.matching.close();
  }

  review(
    input: BatchScope,
    options: ReconciliationOptions = {},
  ): Promise<{ matching: MatchingReview; reconciliation: ReconciliationReview }> {
    const scope = { ...input };
    const command = structuredClone(options);
    return this.matching.reviewWithSnapshot(scope, async (matching, snapshot, catalog, now) => ({
      matching,
      reconciliation: await reconcileImportReview(
        this.inputs,
        snapshot,
        matching,
        catalog,
        now,
        command,
      ),
    }));
  }
}

/** 配對與核對共用同一份來源及清單。T09 另傳入帳本幣別及待重核決定。 */
export async function reconcileImportReview(
  inputs: Pick<ReviewInputs, 'canEdit' | 'references'>,
  snapshot: ImportReviewSnapshot,
  matching: MatchingReview,
  catalog: ImportMatchingCatalog,
  now: number,
  command: ReconciliationOptions,
  ledgerCurrency?: string,
  conflictingDecisions?: ReadonlySet<string>,
): Promise<ReconciliationReview> {
  const scope = snapshot.scope;
  const decisions = new Map(matching.drafts.map((draft) => [draft.draftId, draft]));
  const pending = new Set(matching.pendingDraftIds);
  const conflicts = new Set(matching.conflictingDraftIds);
  const details: NonNullable<ReconciliationOptions['details']> = Object.fromEntries(
    matching.drafts.map(({ draftId }) => {
      // 人工修正可補交易性質。帳戶與分類一律取自已驗過的配對。
      const detail = { ...command.details?.[draftId] };
      delete detail.accountId;
      if (detail.kind !== 'TRANSFER') delete detail.transferAccountId;
      delete detail.categoryId;
      return [draftId, detail];
    }),
  );
  const documents = snapshot.documents.flatMap((doc) => {
    if (doc.sourceExpiresAt !== undefined && doc.sourceExpiresAt <= now) return [];
    const receipt = command.receipts?.[doc.documentId];
    const expiredOrdinals = new Set<number>();
    const activeOrdinals = new Set<number>();
    const drafts = doc.drafts.flatMap((draft) => {
      const result = decisions.get(draft.id);
      if (!result) {
        for (const ordinal of draft.sourceOrdinals) expiredOrdinals.add(ordinal);
        return [];
      }
      for (const ordinal of draft.sourceOrdinals) activeOrdinals.add(ordinal);
      const issueCodes: ReviewReason[] = [];
      if (conflictingDecisions?.has(draft.id)) issueCodes.push('IMPORT_DECISION_REVIEW_REQUIRED');
      if (conflicts.has(draft.id)) issueCodes.push('IMPORT_MATCH_CONFLICT');
      else if (
        pending.has(draft.id) &&
        !(
          receipt?.draftId === draft.id &&
          (receipt.mode === 'ITEMS' || receipt.mode === 'CATEGORY')
        )
      )
        issueCodes.push('IMPORT_MATCH_REQUIRED');
      return [
        {
          ...draft,
          issueCodes: [...draft.issueCodes, ...issueCodes],
          ...(result.transfer && { matchingTransfer: true as const }),
          matches: result.matches.map(({ role, selection }) => ({
            role,
            selected: true,
            ...('proposalId' in selection
              ? { targetKind: 'PROPOSAL', targetId: selection.proposalId }
              : { targetKind: selection.kind, targetId: selection.id }),
          })),
        },
      ];
    });
    // 共用來源列須保留到最後一份引用它的草稿到期。
    const rows = doc.rows.filter(
      ({ ordinal }) => !expiredOrdinals.has(ordinal) || activeOrdinals.has(ordinal),
    );
    return [{ ...doc, rows, drafts }];
  });
  const options = { ...command, details };
  const { references } = inputs;
  return new ImportReconciliationService(
    async (requested) => {
      if (!(await inputs.canEdit(requested)))
        throw new AppException(403, 'FORBIDDEN', '目前沒有帳本編輯權限');
      return {
        ledgerCurrency,
        ownedAccountIds: catalog.accounts.map(({ id }) => id),
        categoryIds: catalog.categories.map(({ id }) => id),
        categoryTypes: new Map(catalog.categories.map(({ id, type }) => [id, type])),
        accountProposalIds: matching.proposals.flatMap(({ kind, id }) =>
          kind === 'ACCOUNT' ? [id] : [],
        ),
        categoryProposalTypes: new Map(
          matching.proposals.flatMap(({ kind, id, type }) =>
            kind === 'CATEGORY' ? [[id, type]] : [],
          ),
        ),
      };
    },
    references &&
      ((requested) => {
        const reviewed = documents.flatMap(({ drafts }) =>
          drafts.map((draft) => reviewDraftValues(draft, options)),
        );
        const byId = new Map(reviewed.map((draft) => [draft.id, draft]));
        const paired = (options.transfers ?? []).flatMap(({ fromDraftId, toDraftId }) => {
          const from = byId.get(fromDraftId);
          const to = byId.get(toDraftId);
          if (!from?.accountId || !to?.accountId) return [];
          return [
            { ...from, transferAccountId: to.accountId, pairedTransfer: true as const },
            { ...to, transferAccountId: from.accountId, pairedTransfer: true as const },
          ];
        });
        return references(requested, [...reviewed, ...paired]);
      }),
  ).review(scope, { scope, version: snapshot.version, documents }, options);
}
