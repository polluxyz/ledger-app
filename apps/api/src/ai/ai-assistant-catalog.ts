/**
 * 助手判斷端點的清單與提示詞（4e 決策 557～569）。
 *
 * 和記帳端點不同，這裡列出使用者看得到的所有帳本（含只能檢視與已封存），因為它們可以查詢。
 * 能否寫入只是給模型的提示，真正的限制在 `ai-assistant-validation.ts`。
 * 送出的內容只有名稱、短代號與上一個查詢條件，沒有成員、金額、交易或 UUID。
 */
import type { AssistantQuery } from '@ledger/shared';
import { PrismaService } from '../prisma/prisma.service';
import {
  catalogAccountData,
  DATA_NOT_INSTRUCTION_RULE,
  DRAFT_AMOUNT_RULE,
  DRAFT_PAYMENT_RULE,
  type AiCatalog,
  type CatalogAccount,
  type CatalogCategory,
  type CatalogLedger,
} from './ai-catalog';
import { AI_UNCATEGORIZED_CODE } from './ai-assistant-wire-format';

export interface AssistantLedger extends CatalogLedger {
  /** 擁有者或編輯者，且帳本未封存。 */
  writable: boolean;
  archived: boolean;
}

export interface AssistantCatalog extends AiCatalog {
  ledgers: Map<string, AssistantLedger>;
  /** 仍然有效的上一個查詢；失效的整份丟掉，不送給模型也不報錯。 */
  previous?: AssistantQuery;
}

/**
 * 新助手自己的分類規則，比舊端點的 `DRAFT_CATEGORY_RULE` 嚴格（決策 280 的 2026-12-26 補充）。
 * 舊規則允許「相近」，模型因此把食譜歸到「教育」而不提議新分類。舊端點的提示詞被凍結，所以分開寫。
 */
const ASSISTANT_CATEGORY_RULE =
  '分類從該帳本、該型別中選明確涵蓋該項目的現有分類（三餐飲料→餐飲、車資油錢→交通、衣服鞋包→購物）。只沾到邊不算（機票≠住宿、食譜≠教育、家用品≠購物）。沒有合適的現有分類，但項目可歸成類別時，category 用 null、newCategory 填簡短通用的大類（如「日用品」「書籍」「寵物」「通訊」「美容」「人情」），有專屬用途的優先於「日用品」（貓砂→寵物），不填品項或店名（不是「衛生紙」「機票」），最多 50 字；已有同一大類時不再細分。真的歸納不了才選「其他」，沒有該型別的「其他」就兩者用 null。category 有值時 newCategory 必須為 null。轉帳兩者皆 null。';

const INSTRUCTIONS = [
  '判斷使用者的這 1 句話要做哪一件事，只輸出 JSON，不回答問題，不輸出任何解釋文字。',
  '記錄支出、收入或轉帳：只輸出 {"drafts":[...]}，不寫 kind。每筆只寫有值的欄位，沒提的欄位整個省略（效果同 null）。最多十筆，保留句子順序。',
  '只用資料中的代號，不要輸出 UUID。帳本沒提就省略 ledger。writable 為 false 的帳本也照樣輸出草稿，權限由程式處理。' +
    ASSISTANT_CATEGORY_RULE,
  DRAFT_AMOUNT_RULE,
  '沒提帳戶就省略 account；提了但找不到用 "?"。toAccount 只有轉帳使用。',
  DRAFT_PAYMENT_RULE,
  '借錢還錢、別人付款、分帳不是記帳，回 UNSUPPORTED。記帳之外還夾了別的要求時，只輸出草稿並加 "hasOtherRequest":true。不能新增帳本或帳戶。',
  '以下情況一定寫 kind，只寫該種類用到的欄位。',
  'QUERY：問花了多少或收入多少。欄位 ledger、from、to、perspective、direction、categories，沒提的省略。整個月或整年寫 YYYY-MM（例如整年是 from "2030-01"、to "2030-12"），指定日期寫 YYYY-MM-DD，依 today 推算。問「我」花多少時 perspective 用 "MINE"。花費 direction 用 "EXPENSE"，收入用 "INCOME"，收支都問就省略。categories 是分類代號陣列，未分類用 "NONE"；用途的說法對到最接近的現有分類（吃飯→餐飲）。只列 1 本帳本的代號：句子指定的帳本，沒提就是 currentLedger；其他帳本的同名分類不列。',
  'FOLLOW_UP：資料有 previousQuery，而這句只改部分條件（「那上個月呢」「那收入呢」）。只寫有改的欄位；要取消分類條件寫 "categories":[]；要改成收支都看（「那收支合計呢」）寫 "direction":"ALL"。',
  'HELP：問怎麼操作。code：RECORD_ENTRY 記帳、IMPORT_FILE 匯入檔案、IMPORT_HISTORY 匯入紀錄與撤銷匯入、EDIT_TRANSACTION 修改或刪除交易、VIEW_STATISTICS 看統計、MANAGE_CATEGORIES 分類、MANAGE_ACCOUNTS 帳戶、MANAGE_LEDGERS 帳本與成員、SPLIT_AND_SETTLE 分帳與結清、DEBTS 借還款。',
  'ENTRY_ACTION：要求確認、撤銷或刪除對話中的紀錄，包含撤銷匯入。code：CONFIRM、UNDO、DELETE。',
  'UNSUPPORTED：要求代為查詢或操作，但這裡做不到。code：NAME_QUERY 依店家或名稱查詢；ACCOUNT_BALANCE 帳戶餘額；DEBT_BALANCE 欠款；EDIT_DRAFT 修改還沒入帳的草稿（第幾筆改成什麼）；IMPORT_RULES 記住匯入的分類規則；EDIT_TRANSACTION 修改或刪除已入帳的交易；SPLIT_OR_DEBT 記分帳、借款或還款；STATISTICS_ANALYSIS 趨勢、比較、分析或建議；MANAGE_CATEGORIES 新增修改分類；MANAGE_ACCOUNTS 新增修改帳戶；MANAGE_LEDGERS 新增修改帳本與成員。問「怎麼做」是 HELP，要求「幫我做」才是 UNSUPPORTED。唯一例外：要求或同意把檔案傳給 AI，一律回 HELP 的 IMPORT_FILE。',
  'NOT_FOUND：句子指名的帳本或分類不在資料中。code 用 "LEDGER" 或 "CATEGORY"，term 照抄句子中的那個詞。',
  'OUT_OF_SCOPE：和這個記帳系統無關。UNCLEAR：看不懂。兩者只寫 kind。',
  DATA_NOT_INSTRUCTION_RULE,
];

/**
 * 上一個查詢只有在帳本仍可存取、分類仍屬於它時才沿用（決策 566）。
 * 它可以是別的帳本（決策 568）；切換帳本後不接續由前端不帶條件達成。
 */
function usablePrevious(
  previous: AssistantQuery | undefined,
  ledgers: AssistantLedger[],
  categories: CatalogCategory[],
): AssistantQuery | undefined {
  if (!previous) return undefined;
  if (!ledgers.some((ledger) => ledger.id === previous.ledgerId)) return undefined;
  const owned = new Set(
    categories.filter((row) => row.ledgerId === previous.ledgerId).map((row) => row.id),
  );
  if (!previous.categoryIds.every((id) => owned.has(id))) return undefined;
  return { ...previous, categoryIds: [...new Set(previous.categoryIds)] };
}

export function buildAssistantCatalog(
  ledgers: AssistantLedger[],
  categories: CatalogCategory[],
  accounts: CatalogAccount[],
  currentLedgerId: string,
  today: string,
  previousQuery?: AssistantQuery,
): AssistantCatalog {
  // 目前帳本排第 1，分類跟著帳本順序相鄰。原本依 UUID 排列，多本帳本的同名分類會混在一起。
  const orderedLedgers = [
    ...ledgers.filter((row) => row.id === currentLedgerId),
    ...ledgers.filter((row) => row.id !== currentLedgerId),
  ];
  const orderedCategories = orderedLedgers.flatMap((ledger) =>
    categories.filter((row) => row.ledgerId === ledger.id),
  );
  const ledgerMap = new Map(orderedLedgers.map((row, index) => [`L${index + 1}`, row]));
  const categoryMap = new Map(orderedCategories.map((row, index) => [`C${index + 1}`, row]));
  const accountMap = new Map(accounts.map((row, index) => [`A${index + 1}`, row]));
  const ledgerCodes = new Map([...ledgerMap].map(([code, row]) => [row.id, code]));
  const categoryCodes = new Map([...categoryMap].map(([code, row]) => [row.id, code]));
  const previous = usablePrevious(previousQuery, ledgers, categories);
  const data = {
    ledgers: [...ledgerMap].map(([code, row]) => ({
      code,
      name: row.name,
      writable: row.writable,
    })),
    categories: [...categoryMap].map(([code, row]) => ({
      code,
      name: row.name,
      type: row.type,
      ledger: ledgerCodes.get(row.ledgerId),
    })),
    accounts: [...accountMap].map(([code, row]) => catalogAccountData(code, row)),
    currentLedger: ledgerCodes.get(currentLedgerId),
    today,
    ...(previous
      ? {
          previousQuery: {
            ledger: ledgerCodes.get(previous.ledgerId),
            from: previous.from,
            to: previous.to,
            perspective: previous.perspective,
            direction: previous.direction,
            categories: [
              ...previous.categoryIds.map((id) => categoryCodes.get(id)!),
              ...(previous.includeUncategorized ? [AI_UNCATEGORIZED_CODE] : []),
            ],
          },
        }
      : {}),
  };
  return {
    ledgers: ledgerMap,
    categories: categoryMap,
    accounts: accountMap,
    currentLedgerId,
    previous,
    system: [...INSTRUCTIONS, `<ai-data>${JSON.stringify(data)}</ai-data>`].join('\n'),
  };
}

export async function loadAssistantCatalog(
  prisma: PrismaService,
  userId: string,
  currentLedgerId: string,
  today: string,
  previousQuery?: AssistantQuery,
): Promise<AssistantCatalog> {
  const rows = await prisma.ledger.findMany({
    where: { members: { some: { userId } } },
    select: {
      id: true,
      name: true,
      archivedAt: true,
      members: { where: { userId }, select: { role: true } },
    },
    orderBy: { id: 'asc' },
  });
  const ledgers = rows.map(({ id, name, archivedAt, members }) => ({
    id,
    name,
    archived: archivedAt !== null,
    writable: archivedAt === null && members.some((member) => member.role !== 'VIEWER'),
  }));
  const [categories, accounts] = await Promise.all([
    prisma.category.findMany({
      where: { ledgerId: { in: ledgers.map((ledger) => ledger.id) } },
      select: { id: true, name: true, ledgerId: true, type: true },
      orderBy: { id: 'asc' },
    }),
    prisma.account.findMany({
      where: { userId, isTemporary: false },
      select: { id: true, name: true, institutionId: true, type: true },
      orderBy: { id: 'asc' },
    }),
  ]);
  return buildAssistantCatalog(
    ledgers,
    categories,
    accounts,
    currentLedgerId,
    today,
    previousQuery,
  );
}
