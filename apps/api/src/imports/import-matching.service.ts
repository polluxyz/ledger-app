/** 離線匯入配對。使用 S2 快照，只更新目前程序內的匯入暫存。 */
import { createHash } from 'node:crypto';
import type { CategoryType } from '@ledger/shared';
import { AppException } from '../common/exceptions/app.exception';
import {
  existingTarget,
  matchingOptions,
  scopedCatalog,
  validProposal,
  type ExistingMatch,
  type ImportMatchingCatalog,
  type MatchingOptions,
  type MatchingProposalInput,
} from './import-matching-candidates';
import {
  matchingSources,
  type ImportMatchingSnapshot,
  type MatchEvidence,
  type MatchingRole,
  type MatchingSource,
} from './import-matching-source';
import { DAY, type BatchScope, type MatchTarget } from './import-staging.types';
import { reviewDigest } from './import-review-session-digest';

export type { ImportMatchingCatalog, MatchingProposalInput } from './import-matching-candidates';
export { matchingPage, type ImportMatchingSnapshot } from './import-matching-source';

export interface ImportMatchingInputs<Snapshot extends ImportMatchingSnapshot> {
  /** scope.uploaderId 必須由呼叫端從登入身分取得。 */
  canEdit(scope: BatchScope): boolean | Promise<boolean>;
  readSnapshot(scope: BatchScope): Snapshot | undefined | Promise<Snapshot | undefined>;
  readCatalog(scope: BatchScope): ImportMatchingCatalog | Promise<ImportMatchingCatalog>;
  clock?: () => number;
}

type StagedSelection = ExistingMatch | Extract<MatchTarget, { proposalId: string }>;
type DraftChoice =
  | { kind: 'EXISTING'; id: string }
  | { kind: 'PROPOSAL'; proposal?: MatchingProposalInput }
  | { kind: 'DEFER' };

export interface ApplyMatching {
  version: string;
  selections: readonly { groupId: string; draftIds: readonly string[]; choice: DraftChoice }[];
}

type StagedMatchingProposal = MatchingProposalInput & { id: string };

interface MatchingGroupDraft {
  draftId: string;
  documentId: string;
  sources: MatchingSource['sources'];
  selection?: StagedSelection;
  issue?: 'CONFLICT';
}

interface MatchingGroup extends MatchingOptions {
  id: string;
  role: MatchingRole;
  evidence: MatchEvidence;
  drafts: MatchingGroupDraft[];
}

export interface MatchingPreview {
  version: string;
  groups: MatchingGroup[];
  accountOptions: ImportMatchingCatalog['accounts'];
  categoryOptions: ImportMatchingCatalog['categories'];
  pendingDraftIds: string[];
}

export interface MatchingReview {
  status: 'MATCHED' | 'NEEDS_MATCHING';
  drafts: {
    draftId: string;
    transfer?: true;
    matches: { role: MatchingRole; selection: StagedSelection }[];
  }[];
  pendingDraftIds: string[];
  conflictingDraftIds: string[];
  proposals: StagedMatchingProposal[];
}

export type ApplyResult = { preview: MatchingPreview } & (
  | { status: 'APPLIED' }
  | { status: 'NEEDS_MATCHING'; reason: 'INVALID_SELECTION' | 'STALE' | 'CONFLICT' }
);

type Choice = { groupId: string } & (
  | { kind: 'EXISTING'; target: ExistingMatch }
  | { kind: 'PROPOSAL'; proposal: StagedMatchingProposal }
  | { kind: 'DEFER' }
  | { kind: 'CONFLICT' }
);

type SavedChoice = Choice & { expiresAt: number; basisDigest?: string };

export interface SavedMatchingDecision {
  documentId: string;
  draftId: string;
  role: MatchingRole;
  value: Exclude<Choice, { kind: 'CONFLICT' }> | { kind: 'UNRESOLVED'; groupId: string };
  basisDigest: string;
  expiresAt: number;
  requiresReview?: boolean;
}

function matchBasis(source: MatchingSource): string {
  return reviewDigest([source.draft, source.sources]);
}

interface SavedBatch {
  choices: Map<string, SavedChoice>;
  timer: NodeJS.Timeout;
}

interface BatchQueue {
  tail: Promise<void>;
}

interface WorkGroup {
  id: string;
  evidence: MatchEvidence;
  options: MatchingOptions;
  entries: Map<string, MatchingSource>;
}

interface MatchingBatch {
  catalog: ImportMatchingCatalog;
  scopeKey: string;
  basis: string;
  groups: Map<string, WorkGroup>;
  draftIds: string[];
  choices: Map<string, SavedChoice>;
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function scopeKey({ uploaderId, ledgerId, batchId }: BatchScope): string {
  return JSON.stringify([uploaderId, ledgerId, batchId]);
}

function choiceKey(role: MatchingRole, draftId: string): string {
  return JSON.stringify([role, draftId]);
}

function groupId(evidence: MatchEvidence, documentId: string): string {
  const { role, name, type, conflictingNames } = evidence;
  if (role === 'CATEGORY') return digest([role, name, type, conflictingNames]);
  // 只有機構相同不能識別帳戶。卡片跨文件合併須有明確的來源識別。
  const identity = evidence.sourceKey ?? (!name || type === 'CREDIT_CARD' ? documentId : name);
  return digest([
    role,
    name,
    type,
    evidence.institutionId,
    evidence.institution,
    identity,
    conflictingNames,
  ]);
}

function groupSources(
  sources: MatchingSource[],
  catalog: ImportMatchingCatalog,
): Map<string, WorkGroup> {
  const groups = new Map<string, WorkGroup>();
  for (const source of sources) {
    for (const evidence of source.evidence) {
      const id = groupId(evidence, source.draft.documentId);
      const group = groups.get(id) ?? {
        id,
        evidence,
        entries: new Map(),
        options: matchingOptions(evidence, catalog),
      };
      group.entries.set(source.draft.id, source);
      groups.set(id, group);
    }
  }
  return groups;
}

function retainChoices(batch: MatchingBatch, now: number): Map<string, SavedChoice> {
  const current = new Map<string, SavedChoice>();
  for (const group of batch.groups.values()) {
    for (const [draftId, source] of group.entries) {
      const key = choiceKey(group.evidence.role, draftId);
      const saved = batch.choices.get(key);
      if (!saved || saved.expiresAt <= now) continue;
      const valid =
        saved.kind !== 'CONFLICT' &&
        saved.groupId === group.id &&
        (!saved.basisDigest || saved.basisDigest === matchBasis(source)) &&
        (saved.kind === 'EXISTING'
          ? existingTarget(group.evidence, saved.target.id, batch.catalog)
          : saved.kind === 'PROPOSAL'
            ? currentProposal(batch, group, saved.proposal)
            : true);
      const expiresAt = Math.min(
        saved.basisDigest ? source.expiresAt : source.draft.expiresAt,
        saved.expiresAt,
      );
      current.set(
        key,
        valid ? { ...saved, expiresAt } : { groupId: group.id, kind: 'CONFLICT', expiresAt },
      );
    }
  }
  return current;
}

function selectedTarget(
  batch: MatchingBatch,
  group: WorkGroup,
  source: MatchingSource,
): Pick<MatchingGroupDraft, 'selection' | 'issue'> {
  const saved = batch.choices.get(choiceKey(group.evidence.role, source.draft.id));
  if (saved?.kind === 'EXISTING') return { selection: saved.target };
  if (saved?.kind === 'PROPOSAL') return { selection: { proposalId: saved.proposal.id } };
  if (saved?.kind === 'CONFLICT') return { issue: 'CONFLICT' };
  if (saved?.kind === 'DEFER') return {};
  const stagedId = source.selected.get(group.evidence.role);
  if (stagedId === null) return { issue: 'CONFLICT' };
  if (!stagedId) return {};
  const selection = existingTarget(group.evidence, stagedId, batch.catalog);
  return selection ? { selection } : { issue: 'CONFLICT' };
}

/** 驗證兩端的實際選擇，包含 S2 已保存的選擇。 */
function transferConflicts(batch: MatchingBatch, draftIds?: ReadonlySet<string>): Set<string> {
  const accounts = new Map<string, string>();
  const conflicts = new Set<string>();
  for (const group of batch.groups.values()) {
    if (group.evidence.role === 'CATEGORY') continue;
    for (const [id, source] of group.entries) {
      if (draftIds && !draftIds.has(id)) continue;
      const { selection } = selectedTarget(batch, group, source);
      if (!selection) continue;
      const target =
        'proposalId' in selection ? `proposal:${selection.proposalId}` : `account:${selection.id}`;
      if (accounts.get(id) === target) conflicts.add(id);
      accounts.set(id, target);
    }
  }
  return conflicts;
}

function previewBatch(batch: MatchingBatch): MatchingPreview {
  const pending = new Set<string>();
  const conflicts = transferConflicts(batch);
  const groups = [...batch.groups.values()].map(({ id, evidence, options, entries }) => {
    const group = { id, evidence, options, entries };
    const drafts = [...entries.values()].map((source): MatchingGroupDraft => {
      const { draft, sources } = source;
      const state =
        conflicts.has(draft.id) && evidence.role !== 'CATEGORY'
          ? { issue: 'CONFLICT' as const }
          : selectedTarget(batch, group, source);
      if (!state.selection) pending.add(draft.id);
      return { draftId: draft.id, documentId: draft.documentId, sources, ...state };
    });
    return { id, role: evidence.role, evidence, ...options, drafts };
  });
  return {
    version: reviewDigest([batch.basis, [...batch.choices].sort(([a], [b]) => a.localeCompare(b))]),
    groups,
    accountOptions: batch.catalog.accounts,
    categoryOptions: batch.catalog.categories,
    pendingDraftIds: batch.draftIds.filter((id) => pending.has(id)),
  };
}

function currentProposal(
  batch: MatchingBatch,
  group: WorkGroup,
  input: MatchingProposalInput,
): MatchingProposalInput | undefined {
  if (group.options.candidates.length > 1) return;
  return validProposal(group.evidence, input, batch.catalog);
}

function resolveChoice(
  batch: MatchingBatch,
  group: WorkGroup,
  choice: DraftChoice,
): Choice | undefined {
  const groupId = group.id;
  if (choice.kind === 'DEFER') return { groupId, kind: 'DEFER' };
  if (choice.kind === 'EXISTING') {
    const target = existingTarget(group.evidence, choice.id, batch.catalog);
    return target && { groupId, kind: choice.kind, target };
  }
  const input = choice.proposal ?? group.options.proposal;
  const valid = input && currentProposal(batch, group, input);
  if (!valid) return;
  // 同方向同名分類共用提案。帳戶提案還要對應同一份來源線索。
  const id = digest([batch.scopeKey, valid, valid.kind === 'ACCOUNT' ? group.id : null]);
  return { groupId, kind: choice.kind, proposal: { ...valid, id } };
}

function stagedAccountCollision(choices: Iterable<SavedChoice>): boolean {
  const identifiers = new Map<string, string>();
  for (const choice of choices) {
    if (choice.kind !== 'PROPOSAL' || choice.proposal.kind !== 'ACCOUNT') continue;
    const { name, id } = choice.proposal;
    const previous = identifiers.get(name);
    if (previous && previous !== id) return true;
    identifiers.set(name, id);
  }
  return false;
}

function reviewBatch(batch: MatchingBatch, selected: ReadonlySet<string>): MatchingReview {
  const drafts = new Map<string, MatchingReview['drafts'][number]>();
  const pending = new Set(selected);
  const conflicts = new Set<string>();
  const sameAccount = transferConflicts(batch, selected);
  for (const id of batch.draftIds) {
    if (!selected.has(id)) continue;
    drafts.set(id, { draftId: id, matches: [] });
    pending.delete(id);
  }
  const proposals = new Map<string, StagedMatchingProposal>();
  for (const group of batch.groups.values()) {
    const role = group.evidence.role;
    for (const [id, source] of group.entries) {
      const draft = drafts.get(id);
      if (!draft) continue;
      if (role === 'TRANSFER_ACCOUNT') draft.transfer = true;
      const { selection, issue } =
        sameAccount.has(id) && role !== 'CATEGORY'
          ? { issue: 'CONFLICT' as const }
          : selectedTarget(batch, group, source);
      if (!selection) {
        pending.add(id);
        if (issue === 'CONFLICT') conflicts.add(id);
        continue;
      }
      draft.matches.push({ role, selection });
      const saved = batch.choices.get(choiceKey(role, id));
      if (saved?.kind === 'PROPOSAL') proposals.set(saved.proposal.id, saved.proposal);
    }
  }
  return {
    status: pending.size ? 'NEEDS_MATCHING' : 'MATCHED',
    drafts: [...drafts.values()],
    pendingDraftIds: [...pending],
    conflictingDraftIds: [...conflicts],
    proposals: [...proposals.values()],
  };
}

function applyBatch(batch: MatchingBatch, command: ApplyMatching, persistent = false): ApplyResult {
  const preview = previewBatch(batch);
  const rejected: ApplyResult = {
    status: 'NEEDS_MATCHING',
    reason: 'INVALID_SELECTION',
    preview,
  };
  if (!command.selections.length) return rejected;
  const next = new Map(batch.choices);
  const touched = new Set<string>();
  const affected = new Set<string>();
  let changed = false;
  for (const { groupId, draftIds, choice } of command.selections) {
    const group = batch.groups.get(groupId);
    if (!group || !draftIds.length) return rejected;
    const resolved = resolveChoice(batch, group, choice);
    if (!resolved) return rejected;
    for (const id of draftIds) {
      const key = choiceKey(group.evidence.role, id);
      const source = group.entries.get(id);
      if (!source || touched.has(key)) return rejected;
      touched.add(key);
      affected.add(id);
      const prior = next.get(key);
      const expiresAt = Math.min(
        persistent ? source.expiresAt : source.draft.expiresAt,
        prior?.expiresAt ?? Infinity,
      );
      const timed = persistent
        ? { ...resolved, expiresAt, basisDigest: matchBasis(source) }
        : { ...resolved, expiresAt };
      if (JSON.stringify(timed) !== JSON.stringify(prior)) changed = true;
      next.set(key, timed);
    }
  }
  if (transferConflicts({ ...batch, choices: next }, affected).size)
    return { ...rejected, reason: 'CONFLICT' };
  if (!changed) return { status: 'APPLIED', preview };
  if (command.version !== preview.version) return { ...rejected, reason: 'STALE' };
  if (stagedAccountCollision(next.values())) return { ...rejected, reason: 'CONFLICT' };
  batch.choices = next;
  return { status: 'APPLIED', preview: previewBatch(batch) };
}

/** T09 從同一次讀取的快照還原配對。呼叫端將回傳的決定原子保存。 */
export function restoreMatching(
  snapshot: ImportMatchingSnapshot,
  catalog: ImportMatchingCatalog,
  records: readonly SavedMatchingDecision[],
  now: number,
  sources: MatchingSource[],
  categoryTypes: ReadonlyMap<string, CategoryType | null>,
) {
  const effective = sources.map((source) => {
    const type = categoryTypes.get(source.draft.id);
    if (type === undefined) return source;
    // 人工種類與單列轉帳帳戶由核對決定保存，來源的另一端不再要求配對。
    const evidence = source.evidence.flatMap<MatchEvidence>((item) => {
      if (item.role === 'TRANSFER_ACCOUNT') return [];
      if (item.role !== 'CATEGORY') return [item];
      return type === null ? [] : [{ ...item, type }];
    });
    if (type !== null && !evidence.some(({ role }) => role === 'CATEGORY'))
      evidence.push({ role: 'CATEGORY', type });
    const selected = new Map(source.selected);
    const category = selected.get('CATEGORY');
    if (
      category &&
      !catalog.categories.some(({ id, type: optionType }) => id === category && optionType === type)
    )
      selected.delete('CATEGORY');
    return { ...source, evidence, selected };
  });
  const key = scopeKey(snapshot.scope);
  const choices = new Map<string, SavedChoice>(
    records.map(({ draftId, role, value, basisDigest, expiresAt, requiresReview }) => [
      choiceKey(role, draftId),
      requiresReview || value.kind === 'UNRESOLVED'
        ? { kind: 'CONFLICT', groupId: value.groupId, basisDigest, expiresAt }
        : { ...value, basisDigest, expiresAt },
    ]),
  );
  const batch = matchingBatch(snapshot, catalog, effective, key, choices, now);
  const preview = previewBatch(batch);
  const review = reviewBatch(batch, new Set(batch.draftIds));

  function apply(selections: ApplyMatching['selections']) {
    const updated = { ...batch };
    const result = applyBatch(updated, { version: preview.version, selections }, true);
    if (result.status !== 'APPLIED') return { result };
    const next = new Map(records.map((record) => [choiceKey(record.role, record.draftId), record]));
    for (const { groupId, draftIds } of selections) {
      const group = batch.groups.get(groupId)!;
      const role = group.evidence.role;
      for (const draftId of draftIds) {
        const key = choiceKey(role, draftId);
        const { expiresAt, basisDigest, ...value } = updated.choices.get(key)!;
        if (value.kind === 'CONFLICT' || !basisDigest) throw reviewInvariant();
        const documentId = group.entries.get(draftId)!.draft.documentId;
        next.set(key, { documentId, draftId, role, value, basisDigest, expiresAt });
      }
    }
    return { result, matching: [...next.values()] };
  }

  return { preview, review, apply };
}

function reviewInvariant(): AppException {
  return new AppException(409, 'IMPORT_SNAPSHOT_CHANGED', '匯入核對資料已變更');
}

function matchingBatch(
  snapshot: ImportMatchingSnapshot,
  catalog: ImportMatchingCatalog,
  sources: MatchingSource[],
  key: string,
  choices: Map<string, SavedChoice>,
  now: number,
): MatchingBatch {
  const draftIds = sources.map(({ draft }) => draft.id);
  if (new Set(draftIds).size !== draftIds.length) throw reviewInvariant();
  const batch: MatchingBatch = {
    catalog,
    scopeKey: key,
    basis: digest([
      key,
      snapshot.version,
      sources.map(({ draft, evidence, selected }) => [
        draft.id,
        draft.expiresAt,
        evidence,
        [...selected],
      ]),
      catalog,
    ]),
    groups: groupSources(sources, catalog),
    draftIds,
    choices,
  };
  batch.choices = retainChoices(batch, now);
  return batch;
}

/** 讀取及套用均重驗當下權限。回傳結果與呼叫端的快照資料互相獨立。 */
export class ImportMatchingService<
  Snapshot extends ImportMatchingSnapshot = ImportMatchingSnapshot,
> {
  private readonly saved = new Map<string, SavedBatch>();
  private readonly queue = new Map<string, BatchQueue>();
  private closed = false;

  constructor(private readonly inputs: ImportMatchingInputs<Snapshot>) {}

  /** S2 授權取消後呼叫，立即清除這批配對並作廢尚未完成的操作。 */
  cancel(scope: BatchScope): void {
    const key = scopeKey(scope);
    this.queue.delete(key);
    this.clearSaved(key);
  }

  /** 釋放目前服務保留的資料及計時器。 */
  close(): void {
    this.closed = true;
    this.queue.clear();
    for (const key of this.saved.keys()) this.clearSaved(key);
  }

  preview(scope: BatchScope): Promise<MatchingPreview> {
    return this.withBatch(scope, previewBatch);
  }

  apply(scope: BatchScope, request: ApplyMatching): Promise<ApplyResult> {
    const command = structuredClone(request);
    return this.withBatch(scope, (batch) => applyBatch(batch, command));
  }

  /** 確認前重查選取範圍。只列出本次草稿會用到的暫存提案。 */
  review(scope: BatchScope, draftIds: readonly string[]): Promise<MatchingReview> {
    const selected = new Set(draftIds);
    return this.withBatch(scope, (batch) => reviewBatch(batch, selected));
  }

  /** 核對與配對使用同一次讀取。未選草稿也參與查重。 */
  reviewWithSnapshot<Result>(
    scope: BatchScope,
    review: (
      matching: MatchingReview,
      snapshot: Snapshot,
      catalog: ImportMatchingCatalog,
      startedAt: number,
    ) => Promise<Result>,
  ): Promise<Result> {
    return this.withBatch(scope, (batch, snapshot, startedAt) =>
      review(reviewBatch(batch, new Set(batch.draftIds)), snapshot, batch.catalog, startedAt),
    );
  }

  private async assertAccess(scope: BatchScope): Promise<void> {
    if (!(await this.inputs.canEdit(scope)))
      throw new AppException(403, 'FORBIDDEN', '目前沒有帳本編輯權限');
  }

  private now(): number {
    return this.inputs.clock?.() ?? Date.now();
  }

  private clearSaved(key: string): void {
    const saved = this.saved.get(key);
    if (!saved) return;
    clearTimeout(saved.timer);
    this.saved.delete(key);
  }

  private saveChoices(key: string, choices: Map<string, SavedChoice>, now: number): void {
    this.clearSaved(key);
    let earliest = Infinity;
    for (const [id, { expiresAt }] of choices) {
      if (expiresAt <= now) choices.delete(id);
      else earliest = Math.min(earliest, expiresAt);
    }
    if (!choices.size) return;
    // 30 天超過 Node 計時器能直接設定的期限，分段等待最近的到期日。
    const timer = setTimeout(
      () => {
        if (this.saved.get(key)?.timer !== timer) return;
        this.saveChoices(key, choices, this.now());
      },
      Math.min(earliest - now, DAY),
    ).unref();
    this.saved.set(key, { choices, timer });
  }

  private assertCurrent(key: string, queue?: BatchQueue): void {
    if (this.closed) throw new AppException(409, 'IMPORT_MATCHING_CLOSED', '配對服務已關閉');
    if (queue && this.queue.get(key) !== queue)
      throw new AppException(409, 'IMPORT_MATCHING_CANCELLED', '此批次的配對已取消');
  }

  /** 同批作業依序讀取快照。等待核對後再確認權限及快照期限。 */
  private async withBatch<Result>(
    input: BatchScope,
    run: (batch: MatchingBatch, snapshot: Snapshot, startedAt: number) => Result | Promise<Result>,
  ): Promise<Result> {
    const scope = { ...input };
    const key = scopeKey(scope);
    this.assertCurrent(key);
    const queue = this.queue.get(key) ?? { tail: Promise.resolve() };
    this.queue.set(key, queue);
    const result = queue.tail.then(async () => {
      this.assertCurrent(key, queue);
      await this.assertAccess(scope);
      this.assertCurrent(key, queue);
      const snapshot = structuredClone(await this.inputs.readSnapshot(scope));
      this.assertCurrent(key, queue);
      if (!snapshot || scopeKey(snapshot.scope) !== key) {
        this.clearSaved(key);
        throw new AppException(404, 'NOT_FOUND', '找不到匯入批次');
      }
      await this.assertAccess(scope);
      this.assertCurrent(key, queue);
      const catalog = scopedCatalog(scope, structuredClone(await this.inputs.readCatalog(scope)));
      this.assertCurrent(key, queue);
      await this.assertAccess(scope);
      this.assertCurrent(key, queue);
      const now = this.now();
      const sources = matchingSources(snapshot, now);
      const batch = matchingBatch(
        snapshot,
        catalog,
        sources,
        key,
        this.saved.get(key)?.choices ?? new Map<string, SavedChoice>(),
        now,
      );
      let choices = this.saved.get(key)?.choices;
      let finishedAt: number | undefined;
      try {
        const output = run(batch, snapshot, now);
        const asynchronous = output instanceof Promise;
        const resolved = asynchronous ? await output : output;
        this.assertCurrent(key, queue);
        if (asynchronous) {
          await this.assertAccess(scope);
          this.assertCurrent(key, queue);
        }
        const cloned = structuredClone(resolved);
        const checkedAt = this.now();
        finishedAt = checkedAt;
        choices = batch.choices;
        if (
          asynchronous &&
          (sources.some(({ expiresAt }) => expiresAt <= checkedAt) ||
            [...choices.values()].some(({ expiresAt }) => expiresAt <= checkedAt) ||
            snapshot.sourceExpiries?.some((expiry) => now < expiry && expiry <= checkedAt))
        )
          throw new AppException(409, 'IMPORT_SNAPSHOT_CHANGED', '匯入核對資料已變更');
        return cloned;
      } finally {
        // 供應端失敗也清除到期選擇。取消或關閉後不可復原舊批次。
        if (choices && this.queue.get(key) === queue)
          this.saveChoices(key, choices, finishedAt ?? this.now());
      }
    });
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    queue.tail = tail;
    try {
      return await result;
    } finally {
      if (this.queue.get(key) === queue && queue.tail === tail) this.queue.delete(key);
    }
  }
}
