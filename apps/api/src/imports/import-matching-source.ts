/** 把 S2 快照和 S3 頁面讀成配對需要的來源線索。 */
import type { AccountType, CategoryType, InstitutionId } from '@ledger/shared';
import { isReceiptPaidSource, money } from './import-reconciliation-amounts';
import type {
  BatchScope,
  DraftValues,
  ImportPage,
  MatchRole,
  ProposalInput,
  SourceRow,
} from './import-staging.types';

export type MatchingRole = Exclude<MatchRole, 'TRANSACTION'>;
export type MatchingDirection = CategoryType | 'TRANSFER';
type StagedRow = SourceRow & { documentId: string };
type StagedProposal = ProposalInput & { id: string; expiresAt: number };

export interface StagedMatch {
  role: MatchRole;
  targetKind: 'ACCOUNT' | 'CATEGORY' | 'TRANSACTION' | 'PROPOSAL';
  targetId: string;
  selected: boolean;
}

export interface StagedDraft extends DraftValues {
  id: string;
  documentId: string;
  expiresAt: number;
  sourceOrdinals: readonly number[];
  issueCodes: readonly string[];
  matches: readonly StagedMatch[];
  recognized?: DraftValues;
  correction?: DraftValues;
  status?: string;
}

export interface AccountHint {
  name?: string;
  type?: AccountType;
  institution?: string;
  institutionId?: InstitutionId;
  sourceKey?: string;
}

/** 文件若無配對欄位，由離線呼叫端提供已核對的文件或逐筆線索。 */
interface MatchingHint {
  documentId: string;
  draftId?: string;
  account?: AccountHint;
  transferAccount?: AccountHint;
  direction?: MatchingDirection;
  categoryName?: string;
}

export interface ImportMatchingSnapshot {
  scope: BatchScope;
  version: number;
  drafts: readonly StagedDraft[];
  sourceRows: readonly StagedRow[];
  proposals: readonly StagedProposal[];
  hints?: readonly MatchingHint[];
  /** 直接讀入的來源可有獨立期限，包含沒有草稿的文件。 */
  sourceExpiries?: readonly number[];
}

/** 混測可直接傳入 S3 頁面。S2 快照則沿用已保存的草稿與提案識別碼。 */
export function matchingPage(
  documentId: string,
  page: ImportPage,
  expiresAt: number,
): Pick<ImportMatchingSnapshot, 'drafts' | 'sourceRows' | 'proposals'> {
  const proposals = (page.proposals ?? []).map((proposal, index) => ({
    ...proposal,
    id: JSON.stringify([documentId, page.page, index]),
    expiresAt,
  }));
  const drafts = (page.drafts ?? []).map(
    ({ draftId, rowOrdinals, matches, candidateGroups, ...values }, index): StagedDraft => ({
      ...values,
      recognized: values,
      documentId,
      expiresAt,
      id: draftId ?? JSON.stringify([documentId, page.page, rowOrdinals, index]),
      sourceOrdinals: rowOrdinals,
      matches: [
        ...(matches ?? []).flatMap(({ role, proposalIndex }) => {
          const proposal = proposals[proposalIndex];
          return proposal
            ? [{ role, targetKind: 'PROPOSAL' as const, targetId: proposal.id, selected: true }]
            : [];
        }),
        ...(candidateGroups ?? []).flatMap(({ role, candidates, selection }) =>
          candidates.flatMap<StagedMatch>(({ target }, candidateIndex) => {
            const selected = candidateIndex === selection?.candidateIndex;
            if ('kind' in target)
              return [{ role, targetKind: target.kind, targetId: target.id, selected }];
            const targetId =
              'proposalId' in target ? target.proposalId : proposals[target.proposalIndex]?.id;
            return targetId ? [{ role, targetKind: 'PROPOSAL' as const, targetId, selected }] : [];
          }),
        ),
      ],
    }),
  );
  return {
    drafts,
    proposals,
    sourceRows: page.rows.map((row) => ({ ...row, documentId })),
  };
}

export type MatchEvidence = (
  | { role: 'CATEGORY'; name?: string; type?: CategoryType }
  | ({ role: 'ACCOUNT' | 'TRANSFER_ACCOUNT' } & AccountHint)
) & { conflictingNames?: string[] };

export interface MatchingSource {
  draft: StagedDraft;
  expiresAt: number;
  sources: StagedRow[];
  evidence: MatchEvidence[];
  selected: Map<MatchingRole, string | null>;
}

function sourceKey(documentId: string, ordinal: number): string {
  return JSON.stringify([documentId, ordinal]);
}

function direction(
  draft: StagedDraft,
  sources: readonly StagedRow[],
  hint: MatchingHint | undefined,
  hasDestination: boolean,
  receiptDocument: boolean,
): MatchingDirection | undefined {
  if (hint?.direction) return hint.direction;
  if (
    draft.issueCodes.some((code) =>
      ['TABLE_DIRECTION_UNKNOWN', 'TABLE_DIRECTION_CONFLICT'].includes(code),
    )
  )
    return;
  if (hasDestination) return 'TRANSFER';
  const amount = draft.amountMinor;
  if (amount === undefined || !/^-?\d+$/.test(amount) || BigInt(amount) === 0n) return;
  if (receiptDocument && amount.startsWith('-')) {
    const paidRows = sources.filter(isReceiptPaidSource);
    const paid = paidRows[0];
    if (
      paidRows.length === 1 &&
      paid &&
      paid.currency === draft.currency &&
      money(paid) === -BigInt(amount)
    )
      return 'EXPENSE';
  }
  // 文件辨識也會保存帶方向的金額。來源列與草稿方向一致時，才可用來限制分類。
  if (
    !sources.some(
      ({ positions, currency, amountMinor }) =>
        positions.some((position) => 'sheet' in position) ||
        (currency === draft.currency &&
          amountMinor !== undefined &&
          /^-?\d+$/.test(amountMinor) &&
          BigInt(amountMinor) !== 0n &&
          amountMinor.startsWith('-') === amount.startsWith('-')),
    )
  )
    return;
  return amount.startsWith('-') ? 'EXPENSE' : 'INCOME';
}

/** 來源標籤可提示名稱。機構與帳戶種類只能來自明確線索。 */
export function matchingSources(snapshot: ImportMatchingSnapshot, now: number): MatchingSource[] {
  const proposals = new Map(
    snapshot.proposals.filter(({ expiresAt }) => expiresAt > now).map((p) => [p.id, p]),
  );
  const sourceRows = new Map(
    snapshot.sourceRows.map((row) => [sourceKey(row.documentId, row.ordinal), row]),
  );
  const receiptDocuments = new Set(
    snapshot.sourceRows.flatMap(({ documentId, disposition }) =>
      ['receipt-paid', 'receipt-item', 'receipt-component'].includes(disposition)
        ? [documentId]
        : [],
    ),
  );
  const documentHints = new Map<string, MatchingHint>();
  const draftHints = new Map<string, MatchingHint>();
  for (const hint of snapshot.hints ?? []) {
    if (hint.draftId === undefined) documentHints.set(hint.documentId, hint);
    else draftHints.set(hint.draftId, hint);
  }

  return snapshot.drafts
    .filter(({ expiresAt }) => expiresAt > now)
    .map((draft) => {
      const sources = draft.sourceOrdinals.flatMap((ordinal) => {
        const row = sourceRows.get(sourceKey(draft.documentId, ordinal));
        return row ? [row] : [];
      });
      const documentHint = documentHints.get(draft.documentId);
      const draftHint = draftHints.get(draft.id);
      const rowHint = draftHint?.documentId === draft.documentId ? draftHint : undefined;
      const hint = rowHint ? { ...documentHint, ...rowHint } : documentHint;
      const labels = new Map<MatchingRole, Set<string>>();
      const selected = new Map<MatchingRole, string | null>();
      let expiresAt = draft.expiresAt;
      let hasDestination =
        Boolean(hint?.transferAccount) ||
        draft.issueCodes.some(
          (code) => code === 'TABLE_TRANSFER_REVIEW' || code === 'TABLE_TRANSFER_ACCOUNT_INVALID',
        );
      for (const { role, targetKind, targetId, selected: isSelected } of draft.matches) {
        if (role === 'TRANSACTION') continue;
        if (role === 'TRANSFER_ACCOUNT') hasDestination = true;
        const kind = role === 'CATEGORY' ? 'CATEGORY' : 'ACCOUNT';
        if (isSelected && targetKind === kind) {
          const previous = selected.get(role);
          selected.set(role, previous === undefined || previous === targetId ? targetId : null);
        }
        const proposal = targetKind === 'PROPOSAL' ? proposals.get(targetId) : undefined;
        if (proposal?.kind !== kind) continue;
        expiresAt = Math.min(expiresAt, proposal.expiresAt);
        const names = labels.get(role) ?? new Set<string>();
        names.add(proposal.name.trim());
        labels.set(role, names);
      }
      const naming = (
        role: MatchingRole,
        supplied?: string,
      ): Pick<MatchEvidence, 'name' | 'conflictingNames'> => {
        if (supplied?.trim()) return { name: supplied.trim() };
        const names = [...(labels.get(role) ?? [])].sort();
        if (names.length > 1) return { conflictingNames: names };
        return { name: names[0] };
      };
      const account = hint?.account;
      const transferAccount = hint?.transferAccount;
      const draftDirection = direction(
        draft,
        sources,
        hint,
        hasDestination,
        receiptDocuments.has(draft.documentId),
      );
      const evidence: MatchEvidence[] = [
        { role: 'ACCOUNT', ...account, ...naming('ACCOUNT', account?.name) },
      ];
      if (draftDirection === 'TRANSFER' || hasDestination) {
        evidence.push({
          role: 'TRANSFER_ACCOUNT',
          ...transferAccount,
          ...naming('TRANSFER_ACCOUNT', transferAccount?.name),
        });
      }
      if (draftDirection !== 'TRANSFER' && !hasDestination) {
        evidence.push({
          role: 'CATEGORY',
          ...naming('CATEGORY', hint?.categoryName),
          type: draftDirection,
        });
      }
      return { draft, expiresAt, sources, evidence, selected };
    });
}
