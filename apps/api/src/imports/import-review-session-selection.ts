/** 從全批核對結果建立完整組別，再依目前篩選計算選取摘要。 */
import { AppException } from '../common/exceptions/app.exception';
import { requiresIndividualReview } from './import-individual-review';
import type { MatchingReview } from './import-matching.service';
import { reconciliationIncomeExpenseTotals } from './import-reconciliation.service';
import type {
  ReconciliationOptions,
  ReconciliationReview,
  ReviewRow,
  RowPointer,
} from './import-reconciliation.types';
import type { ReviewReason } from './import-review-reasons';
import { reviewRowKey } from './import-review-session-decisions';
import { reviewDigest } from './import-review-session-digest';
import type {
  ReviewFilter,
  ReviewSelection,
  SavedReviewSelection,
  SessionReviewRow,
  SessionSelectionSummary,
} from './import-review-session.types';

interface Group {
  id: string;
  draftIds: string[];
  rows: ReviewRow[];
  explicitOnly: boolean;
  eligible: boolean;
  expiresAt: number;
}

const invalidSelection = () =>
  new AppException(400, 'IMPORT_REVIEW_SELECTION_INVALID', '選取含未知、隱藏或不可確認的列');
const incompleteGroup = () =>
  new AppException(400, 'IMPORT_REVIEW_GROUP_REQUIRED', '請在可見範圍內核對並明選整組');

function groups(
  review: ReconciliationReview,
  options: ReconciliationOptions,
  expiries: ReadonlyMap<string, number>,
): Group[] {
  const parents = new Map<string, string>();
  function root(draftId: string): string {
    let id = draftId;
    while (parents.has(id)) id = parents.get(id)!;
    return id;
  }
  function join(ids: readonly string[]): void {
    const head = ids[0];
    if (head === undefined) return;
    const parent = root(head);
    for (const id of ids.slice(1)) {
      const member = root(id);
      if (parent !== member) parents.set(member, parent);
    }
  }

  const rowByKey = new Map(review.rows.map((row) => [reviewRowKey(row), row]));
  const linkMembers = (sources: readonly RowPointer[]) =>
    sources.flatMap((row) => rowByKey.get(reviewRowKey(row))?.draftIds ?? []);
  for (const row of review.rows) join(row.draftIds);
  for (const { fromDraftId, toDraftId } of options.transfers ?? []) join([fromDraftId, toDraftId]);
  for (const [id, detail] of Object.entries(options.details ?? {})) {
    if (!detail.fee?.included && detail.fee?.draftId) join([id, detail.fee.draftId]);
  }
  for (const entry of review.entries) join(entry.draftIds);
  for (const link of review.links) join(linkMembers(link.sources));

  const eligible = new Set([
    ...review.entries.flatMap(({ draftIds }) => draftIds),
    ...review.links.flatMap(({ sources }) => linkMembers(sources)),
  ]);
  const byRoot = new Map<string, ReviewRow[]>();
  for (const row of review.rows) {
    if (row.draftIds.length === 0) continue;
    const key = root(row.draftIds[0]!);
    const group = byRoot.get(key) ?? [];
    group.push(row);
    byRoot.set(key, group);
  }
  const singleTransfers = new Set(options.singleTransferDraftIds);
  const pairedTransfers = new Set(
    (options.transfers ?? []).flatMap(({ fromDraftId, toDraftId }) => [fromDraftId, toDraftId]),
  );
  return [...byRoot.values()].map((rows) => {
    const draftIds = [...new Set(rows.flatMap(({ draftIds }) => draftIds))].sort();
    return {
      id: reviewDigest(draftIds),
      draftIds,
      rows,
      explicitOnly:
        draftIds.some(
          (id) =>
            singleTransfers.has(id) ||
            pairedTransfers.has(id) ||
            !!options.details?.[id]?.transferAccountId ||
            !!options.transferLinks?.[id],
        ) || rows.some(({ issues }) => issues.some(requiresIndividualReview)),
      eligible: draftIds.every((id) => eligible.has(id)),
      expiresAt: Math.min(...draftIds.map((id) => expiries.get(id) ?? 0)),
    };
  });
}

export function prepareSelection(
  review: ReconciliationReview,
  matching: MatchingReview,
  options: ReconciliationOptions,
  expiries: ReadonlyMap<string, number>,
  filter: ReviewFilter,
  documentId?: string,
) {
  const visible = (row: ReviewRow) =>
    (!documentId || row.documentId === documentId) &&
    (filter === 'ALL' || row.statuses.includes(filter));
  const allGroups = groups(review, options, expiries);
  const visibleGroups = new Set(allGroups.filter(({ rows }) => rows.every(visible)));
  const byRow = new Map(
    allGroups.flatMap((group) => group.rows.map((row) => [reviewRowKey(row), group] as const)),
  );
  const postedDraftIds = new Set(
    review.rows.flatMap(({ drafts }) =>
      drafts
        .filter(({ status }) => ['POSTED', 'IMPORTED', 'UNDONE'].includes(status ?? ''))
        .map(({ id }) => id),
    ),
  );

  function choose(command: ReviewSelection): Group[] {
    if (command.mode === 'ALL_FILTERED')
      return [...visibleGroups].filter((group) => group.eligible && !group.explicitOnly);
    if (command.mode !== 'EXPLICIT') throw invalidSelection();
    const chosenRows = command.rows.map(reviewRowKey);
    const chosen = new Set(chosenRows);
    if (chosen.size !== chosenRows.length) throw invalidSelection();
    const byKey = new Map(review.rows.filter(visible).map((row) => [reviewRowKey(row), row]));
    const selected = new Set<Group>();
    for (const key of chosen) {
      const group = byRow.get(key);
      if (!byKey.has(key) || !group) throw invalidSelection();
      if (!visibleGroups.has(group) || group.rows.some((row) => !chosen.has(reviewRowKey(row))))
        throw incompleteGroup();
      if (!group.eligible) throw invalidSelection();
      selected.add(group);
    }
    return [...selected];
  }

  function restore(
    records: readonly SavedReviewSelection[],
    decisionVersion: number,
    basisDigest: string,
    now: number,
  ): Group[] {
    const saved = new Map(
      records.flatMap((record) =>
        !record.requiresReview &&
        record.expiresAt > now &&
        record.basisDigest === basisDigest &&
        record.decisionVersion === decisionVersion &&
        record.filter === filter
          ? [[record.draftId, record] as const]
          : [],
      ),
    );
    return [...visibleGroups].filter(
      (group) =>
        group.eligible &&
        group.draftIds.every((id) => {
          const record = saved.get(id);
          return (
            record?.groupId === group.id && (!group.explicitOnly || record.mode === 'EXPLICIT')
          );
        }),
    );
  }

  function view(selected: readonly Group[]): SessionReviewRow[] {
    const selectedGroups = new Set(selected);
    return review.rows.filter(visible).map((row) => {
      const group = byRow.get(reviewRowKey(row));
      const explicit = Boolean(group?.eligible && visibleGroups.has(group));
      return {
        ...row,
        groupId: group?.id,
        groupSize: group?.rows.length,
        issues:
          group?.eligible && !visibleGroups.has(group)
            ? [...row.issues, 'GROUP_SELECTION_INCOMPLETE' satisfies ReviewReason]
            : row.issues,
        selectable: { explicit, allFiltered: explicit && !group?.explicitOnly },
        selected: group !== undefined && selectedGroups.has(group),
      };
    });
  }

  function members(row: ReviewRow): readonly ReviewRow[] {
    return byRow.get(reviewRowKey(row))?.rows ?? [];
  }

  function summarize(selected: readonly Group[]): SessionSelectionSummary {
    const draftIds = new Set(selected.flatMap(({ draftIds }) => draftIds));
    const rowKeys = new Set(selected.flatMap(({ rows }) => rows.map(reviewRowKey)));
    const entries = review.entries.filter((entry) =>
      entry.draftIds.every((id) => draftIds.has(id)),
    );
    const links = review.links.filter((link) =>
      link.sources.every((row) => rowKeys.has(reviewRowKey(row))),
    );
    const proposalIds = new Set(
      entries.flatMap(({ categoryProposalId, movements }) => [
        categoryProposalId,
        ...movements.flatMap((movement) =>
          'accountProposalId' in movement ? [movement.accountProposalId] : [],
        ),
      ]),
    );
    return {
      counts: {
        sourceRows: rowKeys.size,
        drafts: draftIds.size,
        plannedEntries: entries.length,
        linkOnly: links.length,
        remainingDrafts: review.counts.drafts - postedDraftIds.size - draftIds.size,
      },
      totals: reconciliationIncomeExpenseTotals(entries),
      settlementTotals: reconciliationIncomeExpenseTotals(
        entries.map((entry) => ({ ...entry, ...entry.settlement })),
      ),
      entries,
      links,
      proposals: matching.proposals.filter(({ id }) => proposalIds.has(id)),
    };
  }

  return { choose, restore, view, summarize, postedDraftIds, members };
}
