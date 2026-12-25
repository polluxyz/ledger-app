/**
 * 把模型輸出變成可信任的助手回應（4e 規格 §4.1）。
 *
 * 模型輸出一律當 `unknown`。種類、代號、日期、方向與帳本權限都由這裡判定，
 * 回應只用檢查過的值重新組裝，模型多寫的文字沒有任何路徑可以到達前端。
 * 不合格就回 `UNCLEAR`，不猜使用者的意思：猜錯的帳本或期間會讓數字看起來正確但其實不是。
 */
import {
  AI_ENTRY_ACTIONS,
  AI_HELP_CODES,
  AI_MAX_DRAFTS,
  AI_NOT_FOUND_TARGETS,
  AI_UNSUPPORTED_CODES,
  type AssistantQuery,
  type AssistantTurnResponse,
  type TransactionDraft,
} from '@ledger/shared';
import type { AssistantCatalog, AssistantLedger } from './ai-assistant-catalog';
import { AI_UNCATEGORIZED_CODE } from './ai-assistant-wire-format';
import { isRealDate, validateAiDrafts } from './ai-draft-validation';

export interface AssistantInterpretation {
  response: AssistantTurnResponse;
  /** 用量日誌的結果分類。 */
  outcome: 'success' | 'invalid' | 'empty';
}

const UNCLEAR: AssistantTurnResponse = { kind: 'UNCLEAR' };
const invalid: AssistantInterpretation = { response: UNCLEAR, outcome: 'invalid' };
const success = (response: AssistantTurnResponse): AssistantInterpretation => ({
  response,
  outcome: 'success',
});

const MAX_RANGE_DAYS = 366;
const MAX_QUERY_CATEGORIES = 50;
const MAX_TERM_LENGTH = 50;
const DAY_MS = 86_400_000;

/** `validateAiDrafts` 把缺欄位和 `null` 視為不同，先補齊成舊格式的完整形狀。 */
const EMPTY_DRAFT = {
  ledger: null,
  amountYuan: null,
  date: null,
  title: null,
  category: null,
  newCategory: null,
  account: null,
  toAccount: null,
  accountType: null,
  accountInstitution: null,
  toAccountType: null,
  toAccountInstitution: null,
};

const QUERY_FIELDS = ['ledger', 'from', 'to', 'perspective', 'direction', 'categories'];
const QUERY_KEYS = ['kind', ...QUERY_FIELDS];
/** 只屬於其他種類的欄位；和草稿一起出現代表這句混了別的要求。 */
const NON_DRAFT_FIELDS = ['from', 'to', 'perspective', 'direction', 'categories', 'code', 'term'];
const ALLOWED_KEYS: Record<string, readonly string[]> = {
  QUERY: QUERY_KEYS,
  FOLLOW_UP: QUERY_KEYS,
  HELP: ['kind', 'code'],
  ENTRY_ACTION: ['kind', 'code'],
  UNSUPPORTED: ['kind', 'code'],
  NOT_FOUND: ['kind', 'code', 'term'],
  OUT_OF_SCOPE: ['kind'],
  UNCLEAR: ['kind'],
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function oneOf<T extends string>(list: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && (list as readonly string[]).includes(value);
}

/** `null` 與省略同義，先拿掉讓後面只需判斷有沒有值。 */
function withoutNulls(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item != null));
}

const ledgerKey = (name: string) => name.trim().toLowerCase();

/** 比對「找不到的詞」用：模型或語音可能在名稱中間多放空白。 */
const compactName = (name: string) => name.replace(/\s+/g, '').toLowerCase();

/**
 * 名稱是否單獨出現在句子裡。落在更長帳本名稱內的位置不算，
 * 例如「家庭旅行」不代表提到「家庭」。`name` 不可為空字串。
 */
function mentions(text: string, name: string, names: string[]): boolean {
  const positions = (needle: string) => {
    const found: number[] = [];
    for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + 1)) {
      found.push(at);
    }
    return found;
  };
  const longer = names
    .filter((other) => other.length > name.length)
    .flatMap((other) => positions(other).map((at) => ({ start: at, end: at + other.length })));
  return positions(name).some(
    (at) => !longer.some(({ start, end }) => start <= at && at + name.length <= end),
  );
}

/**
 * 同名帳本由程式判斷（決策 568）。模型只能挑到其中 1 個代號，無法代表使用者的意思，
 * 所以只有目前帳本也叫這個名字時才採用，否則請使用者切換。
 */
function resolveLedger(
  code: unknown,
  catalog: AssistantCatalog,
  sentence: string,
): AssistantLedger | { ambiguous: string } | undefined {
  const all = [...catalog.ledgers.values()];
  const current = all.find((ledger) => ledger.id === catalog.currentLedgerId);
  const shared = (key: string) => all.filter((ledger) => ledgerKey(ledger.name) === key);
  if (code !== undefined) {
    if (typeof code !== 'string') return undefined;
    const chosen = catalog.ledgers.get(code);
    if (!chosen || shared(ledgerKey(chosen.name)).length < 2) return chosen;
    if (current && ledgerKey(current.name) === ledgerKey(chosen.name)) return current;
    return { ambiguous: chosen.name.trim() };
  }
  const text = sentence.toLowerCase();
  const names = all.map((ledger) => ledgerKey(ledger.name)).filter((name) => name !== '');
  const mentioned = all.find((ledger) => {
    const key = ledgerKey(ledger.name);
    return (
      key !== '' &&
      shared(key).length > 1 &&
      (!current || ledgerKey(current.name) !== key) &&
      mentions(text, key, names)
    );
  });
  return mentioned ? { ambiguous: mentioned.name.trim() } : current;
}

const ambiguousLedger = (ledgerName: string): AssistantInterpretation =>
  success({ kind: 'REJECTED', reason: 'LEDGER_AMBIGUOUS', ledgerName });

/** 草稿逐筆決定帳本：不存在的代號讓整句作廢，不能寫入的帳本只略過該筆。 */
function interpretDrafts(
  content: Record<string, unknown>,
  catalog: AssistantCatalog,
  defaults: ReadonlyMap<string, string | null>,
  today: string,
  sentence: string,
): AssistantInterpretation {
  const rows = content.drafts;
  if (!Array.isArray(rows)) return invalid;
  // 最外層的帳本代號不存在時整句作廢，即使草稿各自寫了帳本。
  const top = content.ledger;
  if (top !== undefined && !(typeof top === 'string' && catalog.ledgers.has(top))) return invalid;
  const items: Record<string, unknown>[] = [];
  const codes = new Map([...catalog.ledgers].map(([code, ledger]) => [ledger.id, code]));
  for (const row of rows.slice(0, AI_MAX_DRAFTS)) {
    if (!isRecord(row)) continue;
    // 扁平格式讓模型可能把帳本寫在最外層，忽略它會默默記進目前帳本。
    const resolved = resolveLedger(row.ledger ?? content.ledger, catalog, sentence);
    if (!resolved) return invalid;
    if ('ambiguous' in resolved) return ambiguousLedger(resolved.ambiguous);
    items.push({ ...EMPTY_DRAFT, ...withoutNulls(row), ledger: codes.get(resolved.id) });
  }
  const { drafts } = validateAiDrafts({ drafts: items }, catalog, defaults, today);
  if (drafts.length === 0) return { response: UNCLEAR, outcome: 'empty' };
  const ledgerOf = (draft: TransactionDraft) =>
    [...catalog.ledgers.values()].find((ledger) => ledger.id === draft.ledgerId)!;
  const writable = drafts.filter((draft) => ledgerOf(draft).writable);
  if (writable.length === 0) {
    const ledger = ledgerOf(drafts[0]!);
    return success({
      kind: 'REJECTED',
      reason: ledger.archived ? 'LEDGER_ARCHIVED' : 'LEDGER_READ_ONLY',
      ledgerName: ledger.name,
    });
  }
  return success({
    kind: 'DRAFTS',
    drafts: writable,
    hasOtherRequest: content.hasOtherRequest === true,
    skippedReadOnlyCount: drafts.length - writable.length,
  });
}

/** `YYYY-MM` 由程式換成月初或月底；不存在的日期回 `undefined`。 */
function periodDate(value: unknown, edge: 'first' | 'last'): string | undefined {
  if (typeof value !== 'string') return undefined;
  if (!/^\d{4}-\d{2}$/.test(value)) return isRealDate(value) ? value : undefined;
  const days = edge === 'first' ? ['01'] : ['31', '30', '29', '28'];
  return days.map((day) => `${value}-${day}`).find(isRealDate);
}

/** 分類代號換成真正的 id；代號不存在或不屬於查詢的帳本就整份作廢。 */
function resolveCategories(
  codes: unknown,
  catalog: AssistantCatalog,
  ledgerId: string,
): { categoryIds: string[]; includeUncategorized: boolean } | undefined {
  if (!Array.isArray(codes)) return undefined;
  const ids = new Set<string>();
  let includeUncategorized = false;
  for (const code of codes) {
    if (code === AI_UNCATEGORIZED_CODE) {
      includeUncategorized = true;
      continue;
    }
    const category = typeof code === 'string' ? catalog.categories.get(code) : undefined;
    if (!category || category.ledgerId !== ledgerId) return undefined;
    ids.add(category.id);
  }
  return { categoryIds: [...ids], includeUncategorized };
}

/**
 * 接續提問只覆蓋模型有寫的欄位，其餘沿用上一個查詢（決策 566）。
 * 合併後的整份條件再檢查一次，避免沿用的分類和新的方向或帳本對不起來。
 */
function interpretQuery(
  content: Record<string, unknown>,
  catalog: AssistantCatalog,
  today: string,
  sentence: string,
  base: AssistantQuery | undefined,
): AssistantInterpretation {
  const resolved = resolveLedger(content.ledger, catalog, sentence);
  if (!resolved) return invalid;
  if ('ambiguous' in resolved) return ambiguousLedger(resolved.ambiguous);
  // 模型沒指定帳本時，接續提問沿用上一本；同名檢查仍然要做。
  const ledgerId = content.ledger === undefined && base ? base.ledgerId : resolved.id;

  let from = base?.from ?? periodDate(today.slice(0, 7), 'first');
  let to = base?.to ?? periodDate(today.slice(0, 7), 'last');
  if (content.from !== undefined || content.to !== undefined) {
    from = periodDate(content.from, 'first');
    to = periodDate(content.to, 'last');
  }
  if (from === undefined || to === undefined || from > to) return invalid;

  const perspective = content.perspective ?? base?.perspective ?? 'LEDGER';
  if (perspective !== 'LEDGER' && perspective !== 'MINE') return invalid;
  const requested = content.direction ?? base?.direction;
  // "ALL" 只用來清掉沿用的方向；回應以不帶 `direction` 表示收支都看。
  const direction = requested === 'ALL' ? undefined : requested;
  if (direction !== undefined && direction !== 'EXPENSE' && direction !== 'INCOME') return invalid;

  let filter: { categoryIds: string[]; includeUncategorized: boolean } = {
    categoryIds: [],
    includeUncategorized: false,
  };
  if (content.categories !== undefined) {
    const resolved = resolveCategories(content.categories, catalog, ledgerId);
    if (!resolved) return invalid;
    filter = resolved;
  } else if (base) {
    // 換了帳本，舊帳本的分類條件無法沿用，也不能默默拿掉。
    if (ledgerId !== base.ledgerId && (base.categoryIds.length || base.includeUncategorized)) {
      return invalid;
    }
    filter = {
      categoryIds: base.categoryIds,
      includeUncategorized: base.includeUncategorized,
    };
  }
  if (filter.categoryIds.length > MAX_QUERY_CATEGORIES) return invalid;
  if (
    direction !== undefined &&
    [...catalog.categories.values()].some(
      (row) => filter.categoryIds.includes(row.id) && row.type !== direction,
    )
  ) {
    return invalid;
  }
  if ((Date.parse(to) - Date.parse(from)) / DAY_MS + 1 > MAX_RANGE_DAYS) {
    return success({ kind: 'REJECTED', reason: 'RANGE_TOO_LONG' });
  }
  return success({
    kind: 'QUERY',
    ledgerId,
    from,
    to,
    perspective,
    ...(direction === undefined ? {} : { direction }),
    ...filter,
  });
}

export function interpretAssistantTurn(
  content: unknown,
  catalog: AssistantCatalog,
  defaults: ReadonlyMap<string, string | null>,
  today: string,
  sentence: string,
): AssistantInterpretation {
  if (!isRecord(content)) return invalid;
  const values = withoutNulls(content);
  const kind = values.kind;
  // 沒有內容的記帳欄位等同沒寫。
  if (values.hasOtherRequest === false) delete values.hasOtherRequest;
  if (Array.isArray(values.drafts) && values.drafts.length === 0) delete values.drafts;
  const known = typeof kind === 'string' && Object.hasOwn(ALLOWED_KEYS, kind);
  if (kind !== undefined && !known) return invalid;
  if (values.drafts !== undefined) {
    // 記帳混了其他要求時只列草稿（決策 558）。整句作廢會讓這筆帳記不下來。
    const mixed = known || NON_DRAFT_FIELDS.some((key) => values[key] !== undefined);
    const draftContent = mixed ? { ...values, hasOtherRequest: true } : values;
    return interpretDrafts(draftContent, catalog, defaults, today, sentence);
  }
  if (!known) return invalid;
  if (Object.keys(values).some((key) => !ALLOWED_KEYS[kind]!.includes(key))) return invalid;

  switch (kind) {
    case 'QUERY':
      return interpretQuery(values, catalog, today, sentence, undefined);
    case 'FOLLOW_UP':
      // 什麼都沒改就照抄上一個查詢，會讓使用者以為要求有生效。
      return catalog.previous && QUERY_FIELDS.some((key) => values[key] !== undefined)
        ? interpretQuery(values, catalog, today, sentence, catalog.previous)
        : invalid;
    case 'HELP':
      return oneOf(AI_HELP_CODES, values.code) ? success({ kind, code: values.code }) : invalid;
    case 'UNSUPPORTED':
      return oneOf(AI_UNSUPPORTED_CODES, values.code)
        ? success({ kind, code: values.code })
        : invalid;
    case 'ENTRY_ACTION':
      return oneOf(AI_ENTRY_ACTIONS, values.code)
        ? success({ kind, action: values.code })
        : invalid;
    case 'NOT_FOUND': {
      const term = typeof values.term === 'string' ? values.term.trim() : '';
      // 帳本其實存在時，不能告訴使用者找不到。分類不比對：可能只是目前帳本沒有。
      if (
        values.code === 'LEDGER' &&
        [...catalog.ledgers.values()].some(
          (ledger) => compactName(ledger.name) === compactName(term),
        )
      ) {
        return invalid;
      }
      // 只回使用者自己打過的詞，模型無法藉這個欄位放進任何文字。
      return oneOf(AI_NOT_FOUND_TARGETS, values.code) &&
        term !== '' &&
        Array.from(term).length <= MAX_TERM_LENGTH &&
        sentence.includes(term)
        ? success({ kind, target: values.code, term })
        : invalid;
    }
    case 'OUT_OF_SCOPE':
      return success({ kind });
    default:
      return success(UNCLEAR);
  }
}
