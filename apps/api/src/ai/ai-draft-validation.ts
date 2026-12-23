import {
  AI_MAX_DRAFTS,
  CATEGORY_NAME_MAX_LENGTH,
  MAX_AMOUNT_CENTS,
  parseMoneyInput,
  matchesInstitutionText,
  type ManualTransactionType,
  type ParseTransactionResponse,
  type TransactionDraft,
} from '@ledger/shared';
import type { AiCatalog, CatalogAccount } from './ai-catalog';

/** 純函式建立可信任的草稿；模型多出的欄位不會穿過此投影邊界。 */
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 直接檢查日曆日，避免 Date 自動把不存在的日期進位。 */
export function isRealDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return year >= 1 && month >= 1 && month <= 12 && day >= 1 && day <= days[month - 1]!;
}

/** 依決策 496 處理單一帳戶欄位，兩端互不影響。 */
export function resolveAccountSlot(
  code: unknown,
  type: unknown,
  institution: unknown,
  catalog: AiCatalog,
  defaultId: string | null,
): { id: string | null; candidates: string[] } {
  const empty = { id: null, candidates: [] };
  const hasType = type != null;
  const hasInstitution = institution != null;
  if (
    hasType &&
    (typeof type !== 'string' || !['CASH', 'BANK', 'CREDIT_CARD', 'STORED_VALUE'].includes(type))
  )
    return empty;
  if (
    hasInstitution &&
    (typeof institution !== 'string' || !institution.trim() || Array.from(institution).length > 50)
  )
    return empty;
  const matches = (row: CatalogAccount) =>
    (!hasType || row.type === type) &&
    (!hasInstitution ||
      (typeof institution === 'string' &&
        matchesInstitutionText(row.institutionId, institution, row.type)));
  const selected = typeof code === 'string' ? catalog.accounts.get(code) : undefined;
  if (selected) return matches(selected) ? { id: selected.id, candidates: [] } : empty;
  if (!hasType && !hasInstitution) return { id: code === null ? defaultId : null, candidates: [] };
  const candidates = [
    ...new Set([...catalog.accounts.values()].filter(matches).map((row) => row.id)),
  ];
  return candidates.length === 1
    ? { id: candidates[0]!, candidates: [] }
    : { id: null, candidates };
}

export function validateAiDrafts(
  content: unknown,
  catalog: AiCatalog,
  defaults: ReadonlyMap<string, string | null>,
  today: string,
  requestedType?: ManualTransactionType,
): ParseTransactionResponse {
  if (!record(content) || !Array.isArray(content.drafts)) return { drafts: [] };
  const drafts: TransactionDraft[] = [];
  for (const item of content.drafts.slice(0, AI_MAX_DRAFTS)) {
    if (
      !record(item) ||
      (item.type !== 'EXPENSE' && item.type !== 'INCOME' && item.type !== 'TRANSFER')
    )
      continue;
    if (requestedType !== undefined && item.type !== requestedType) continue;
    const requestedLedger =
      typeof item.ledger === 'string' ? catalog.ledgers.get(item.ledger) : undefined;
    const ledgerId = requestedLedger?.id ?? catalog.currentLedgerId;
    const unresolvedLedger = typeof item.ledger === 'string' && requestedLedger === undefined;
    const defaultAccount = defaults.get(ledgerId) ?? null;
    // 預設帳戶也必須仍在本次清單中，不能藉預設值繞過非臨時帳戶邊界。
    const validDefault = [...catalog.accounts.values()].some((row) => row.id === defaultAccount)
      ? defaultAccount
      : null;
    const amount =
      typeof item.amountYuan === 'string' && /^\d+(\.\d{1,2})?$/.test(item.amountYuan)
        ? parseMoneyInput(item.amountYuan)
        : null;
    const date = item.date === null ? today : isRealDate(item.date) ? item.date : null;
    const title = typeof item.title === 'string' ? item.title.trim() : '';
    const category =
      typeof item.category === 'string' ? catalog.categories.get(item.category) : undefined;
    const categoryIsValid =
      category?.ledgerId === ledgerId && category.type === item.type && item.type !== 'TRANSFER';
    let categoryId: string | null = null;
    let newCategoryName: string | null = null;
    if (item.type !== 'TRANSFER' && !unresolvedLedger) {
      if (categoryIsValid) {
        categoryId = category.id;
      } else if (item.category === null && typeof item.newCategory === 'string') {
        const proposedName = item.newCategory.trim();
        if (
          proposedName.length > 0 &&
          Array.from(proposedName).length <= CATEGORY_NAME_MAX_LENGTH
        ) {
          const existingCategory = [...catalog.categories.values()].find(
            (row) =>
              row.ledgerId === ledgerId && row.type === item.type && row.name === proposedName,
          );
          if (existingCategory) categoryId = existingCategory.id;
          else newCategoryName = proposedName;
        }
      }
    }
    const account = resolveAccountSlot(
      item.account,
      item.accountType,
      item.accountInstitution,
      catalog,
      validDefault,
    );
    const toAccount =
      item.type === 'TRANSFER'
        ? resolveAccountSlot(
            item.toAccount,
            item.toAccountType,
            item.toAccountInstitution,
            catalog,
            null,
          )
        : { id: null, candidates: [] };
    drafts.push({
      ledgerId,
      type: item.type,
      amount: amount !== null && amount > 0 && amount <= MAX_AMOUNT_CENTS ? amount : null,
      date,
      title: title.length > 0 && Array.from(title).length <= 100 ? title : null,
      categoryId,
      newCategoryName,
      accountId: account.id,
      accountCandidateIds: account.candidates,
      toAccountId: toAccount.id,
      toAccountCandidateIds: toAccount.candidates,
    });
  }
  return { drafts };
}
