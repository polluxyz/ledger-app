/** 依帳戶、機構及分類規則，組成集中配對所需的候選與提案。 */
import {
  ACCOUNT_TYPES,
  CATEGORY_NAME_MAX_LENGTH,
  INSTITUTIONS,
  TEMPORARY_ACCOUNT_NAME,
  getInstitution,
  isInstitutionAllowed,
  isInstitutionRequired,
  matchesInstitutionText,
  type Account,
  type Category,
  type CreateAccountRequest,
  type CreateCategoryRequest,
} from '@ledger/shared';
import type { AccountHint, MatchEvidence } from './import-matching-source';
import type { BatchScope, MatchTarget, ProposalInput } from './import-staging.types';

type MatchingAccount = Pick<Account, 'id' | 'name' | 'type' | 'institutionId' | 'isTemporary'> & {
  ownerId: string;
};
type MatchingCategory = Pick<Category, 'id' | 'name' | 'type'> & { ledgerId: string };

export interface ImportMatchingCatalog {
  accounts: readonly MatchingAccount[];
  categories: readonly MatchingCategory[];
}

export type ExistingMatch = Extract<MatchTarget, { kind: 'ACCOUNT' | 'CATEGORY' }>;
export type MatchingProposalInput =
  | (ExtractProposal<'ACCOUNT'> & Pick<CreateAccountRequest, 'type' | 'institutionId'>)
  | (ExtractProposal<'CATEGORY'> & Pick<CreateCategoryRequest, 'type'>);
type ExtractProposal<Kind extends ProposalInput['kind']> = ProposalInput & { kind: Kind };

type MatchingIssue =
  | 'AMBIGUOUS'
  | 'CONFLICT'
  | 'MISSING_NAME'
  | 'MISSING_ACCOUNT_TYPE'
  | 'MISSING_CATEGORY_TYPE'
  | 'MISSING_INSTITUTION'
  | 'INVALID_INSTITUTION';

interface Candidate {
  id: string;
  name: string;
  reason: 'NAME' | 'INSTITUTION' | 'ACCOUNT_TYPE';
}

export interface MatchingOptions {
  candidates: Candidate[];
  recommendedId?: string;
  proposal?: MatchingProposalInput;
  issue?: MatchingIssue;
}

export function scopedCatalog(
  scope: BatchScope,
  catalog: ImportMatchingCatalog,
): ImportMatchingCatalog {
  const byId = (left: { id: string }, right: { id: string }): number =>
    left.id.localeCompare(right.id);
  return {
    accounts: catalog.accounts
      .filter(({ ownerId, isTemporary }) => ownerId === scope.uploaderId && !isTemporary)
      .map(({ id, name, type, institutionId, ownerId, isTemporary }) => ({
        id,
        name,
        type,
        institutionId,
        ownerId,
        isTemporary,
      }))
      .sort(byId),
    categories: catalog.categories
      .filter(({ ledgerId }) => ledgerId === scope.ledgerId)
      .map(({ id, name, type, ledgerId }) => ({ id, name, type, ledgerId }))
      .sort(byId),
  };
}

/** 明確改選可用帳戶，但分類只能從草稿的收支方向選。 */
export function existingTarget(
  evidence: MatchEvidence,
  id: string,
  catalog: ImportMatchingCatalog,
): ExistingMatch | undefined {
  if (evidence.role === 'CATEGORY') {
    const category = catalog.categories.find(
      (entry) => entry.id === id && entry.type === evidence.type,
    );
    return category && { kind: 'CATEGORY', id, ledgerId: category.ledgerId };
  }
  const account = catalog.accounts.find((entry) => entry.id === id);
  return account && { kind: 'ACCOUNT', id, ownerId: account.ownerId };
}

function sameInstitution(account: MatchingAccount, hint: AccountHint): boolean {
  if (hint.institutionId && account.institutionId !== hint.institutionId) return false;
  return (
    !hint.institution ||
    matchesInstitutionText(account.institutionId, hint.institution, account.type)
  );
}

function options(candidates: Candidate[]): MatchingOptions {
  return candidates.length === 1
    ? { candidates, recommendedId: candidates[0]!.id }
    : { candidates, issue: 'AMBIGUOUS' };
}

function proposalCollision(
  proposal: MatchingProposalInput,
  catalog: ImportMatchingCatalog,
): boolean {
  if (proposal.kind === 'ACCOUNT')
    return catalog.accounts.some(({ name }) => name.trim() === proposal.name);
  return catalog.categories.some(
    ({ name, type }) => name.trim() === proposal.name && type === proposal.type,
  );
}

/** 建立用的提案必須符合正式資料的必要欄位，但只保存在匯入暫存。 */
export function validProposal(
  evidence: MatchEvidence,
  input: MatchingProposalInput,
  catalog: ImportMatchingCatalog,
): MatchingProposalInput | undefined {
  const name = input.name.trim();
  if (!name || Array.from(name).length > (input.kind === 'ACCOUNT' ? 50 : CATEGORY_NAME_MAX_LENGTH))
    return;
  if (input.kind === 'CATEGORY') {
    if (evidence.role !== 'CATEGORY' || !evidence.type || input.type !== evidence.type) return;
    const proposal: MatchingProposalInput = { kind: 'CATEGORY', name, type: input.type };
    return proposalCollision(proposal, catalog) ? undefined : proposal;
  }
  if (evidence.role === 'CATEGORY' || !ACCOUNT_TYPES.includes(input.type)) return;
  if (name === TEMPORARY_ACCOUNT_NAME) return;
  const institutionId = input.institutionId ?? null;
  if (institutionId === null && isInstitutionRequired(input.type)) return;
  if (
    institutionId !== null &&
    (!isInstitutionAllowed(institutionId, input.type) || getInstitution(institutionId)?.retired)
  )
    return;
  const proposal: MatchingProposalInput = {
    kind: 'ACCOUNT',
    name,
    type: input.type,
    institutionId,
  };
  return proposalCollision(proposal, catalog) ? undefined : proposal;
}

function accountProposal(
  evidence: Extract<MatchEvidence, { role: 'ACCOUNT' | 'TRANSFER_ACCOUNT' }>,
  catalog: ImportMatchingCatalog,
): MatchingOptions {
  const { name, type, institution } = evidence;
  if (!name) return { candidates: [], issue: 'MISSING_NAME' };
  if (!type) return { candidates: [], issue: 'MISSING_ACCOUNT_TYPE' };
  const institutions = institution
    ? INSTITUTIONS.filter(
        ({ id }) => isInstitutionAllowed(id, type) && matchesInstitutionText(id, institution, type),
      )
    : [];
  if (
    evidence.institutionId &&
    institution &&
    !institutions.some(({ id }) => id === evidence.institutionId)
  )
    return { candidates: [], issue: 'INVALID_INSTITUTION' };
  const institutionId =
    evidence.institutionId ?? (institutions.length === 1 ? institutions[0]!.id : null);
  if (institution && !institutionId)
    return { candidates: [], issue: institutions.length > 1 ? 'AMBIGUOUS' : 'INVALID_INSTITUTION' };
  if (!institutionId && isInstitutionRequired(type))
    return { candidates: [], issue: 'MISSING_INSTITUTION' };
  const proposal = validProposal(evidence, { kind: 'ACCOUNT', name, type, institutionId }, catalog);
  return proposal ? { candidates: [], proposal } : { candidates: [], issue: 'CONFLICT' };
}

export function matchingOptions(
  evidence: MatchEvidence,
  catalog: ImportMatchingCatalog,
): MatchingOptions {
  if (evidence.conflictingNames) return { candidates: [], issue: 'CONFLICT' };
  if (evidence.role === 'CATEGORY') {
    const { name, type } = evidence;
    if (!type) return { candidates: [], issue: 'MISSING_CATEGORY_TYPE' };
    if (!name) return { candidates: [], issue: 'MISSING_NAME' };
    const candidates = catalog.categories.filter(
      (entry) => entry.type === type && entry.name.trim() === name,
    );
    if (candidates.length)
      return options(candidates.map(({ id, name }) => ({ id, name, reason: 'NAME' })));
    const proposal = validProposal(evidence, { kind: 'CATEGORY', name, type }, catalog);
    return proposal ? { candidates: [], proposal } : { candidates: [], issue: 'CONFLICT' };
  }

  const { name, type } = evidence;
  const named = name ? catalog.accounts.filter((entry) => entry.name.trim() === name) : [];
  const hasInstitution = Boolean(evidence.institution || evidence.institutionId);
  const hasCriteria = Boolean(type || name || hasInstitution);
  const compatible = (account: MatchingAccount): boolean =>
    hasCriteria && (!type || account.type === type) && sameInstitution(account, evidence);
  const matching = (name ? named : catalog.accounts).filter(compatible);
  if (matching.length) {
    return options(
      matching.map(({ id, name: accountName }) => ({
        id,
        name: accountName,
        reason: name ? 'NAME' : hasInstitution ? 'INSTITUTION' : 'ACCOUNT_TYPE',
      })),
    );
  }
  if (named.length) return { candidates: [], issue: 'CONFLICT' };
  const sameInstitutionCandidates: Candidate[] =
    name && hasInstitution
      ? catalog.accounts
          .filter(compatible)
          .map(({ id, name }) => ({ id, name, reason: 'INSTITUTION' }))
      : [];
  if (sameInstitutionCandidates.length > 1)
    return { candidates: sameInstitutionCandidates, issue: 'AMBIGUOUS' };
  return { ...accountProposal(evidence, catalog), candidates: sameInstitutionCandidates };
}
