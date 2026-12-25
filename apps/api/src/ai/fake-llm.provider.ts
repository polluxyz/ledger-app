import type { LLMProvider, LlmProviderDescriptor, LlmRequest, LlmResponse } from './llm-provider';
import { AI_ASSISTANT_WIRE_JSON_SCHEMA } from './ai-assistant-wire-format';
import type { AiWireDraft } from './ai-wire-format';

interface FakeData {
  ledgers: { code: string; name: string }[];
  categories: { code: string; name: string; type: string; ledger: string }[];
  accounts: { code: string; name: string }[];
  currentLedger: string;
  today: string;
}

/** 助手端點不帶名稱與代號的固定回應；需要查清單的劇本寫在 `assistantScript`。 */
const ASSISTANT_SCRIPTS: ReadonlyMap<string, object> = new Map<string, object>([
  ['這個月花多少', { kind: 'QUERY', direction: 'EXPENSE' }],
  ['我這個月花多少', { kind: 'QUERY', direction: 'EXPENSE', perspective: 'MINE' }],
  ['怎麼撤銷上次匯入', { kind: 'HELP', code: 'IMPORT_HISTORY' }],
  ['怎麼記帳', { kind: 'HELP', code: 'RECORD_ENTRY' }],
  ['幫我把上面的都記下去', { kind: 'ENTRY_ACTION', code: 'CONFIRM' }],
  ['星巴克花多少', { kind: 'UNSUPPORTED', code: 'NAME_QUERY' }],
  ['我帳戶剩多少', { kind: 'UNSUPPORTED', code: 'ACCOUNT_BALANCE' }],
  ['誰欠我錢', { kind: 'UNSUPPORTED', code: 'DEBT_BALANCE' }],
  ['第 2 筆改成交通', { kind: 'UNSUPPORTED', code: 'EDIT_DRAFT' }],
  ['以後星巴克都算飲料', { kind: 'UNSUPPORTED', code: 'IMPORT_RULES' }],
  ['把昨天的早餐改成 80', { kind: 'UNSUPPORTED', code: 'EDIT_TRANSACTION' }],
  ['晚餐 900 三個人分', { kind: 'UNSUPPORTED', code: 'SPLIT_OR_DEBT' }],
  ['分析我的消費趨勢', { kind: 'UNSUPPORTED', code: 'STATISTICS_ANALYSIS' }],
  ['新增一個寵物分類', { kind: 'UNSUPPORTED', code: 'MANAGE_CATEGORIES' }],
  ['幫我新增帳戶', { kind: 'UNSUPPORTED', code: 'MANAGE_ACCOUNTS' }],
  ['幫我建一本帳本', { kind: 'UNSUPPORTED', code: 'MANAGE_LEDGERS' }],
  ['露營帳本這個月花多少', { kind: 'NOT_FOUND', code: 'LEDGER', term: '露營帳本' }],
  ['這個月寵物花多少', { kind: 'NOT_FOUND', code: 'CATEGORY', term: '寵物' }],
  ['推薦一部電影', { kind: 'OUT_OF_SCOPE' }],
]);

/**
 * 固定劇本只用名稱描述情境，再獨立讀取 system 資料查代號。
 * 不重用伺服器對照表與檢查函式，清單漏送或名稱不符就讓測試直接失敗。
 */
export class FakeLlmProvider implements LLMProvider {
  readonly descriptor: LlmProviderDescriptor = { configured: true, provider: 'fake', model: null };

  complete(request: LlmRequest): Promise<LlmResponse> {
    const match = /^<ai-data>(.*)<\/ai-data>$/m.exec(request.system);
    if (!match) throw new Error('Fake provider catalog is missing.');
    const data = JSON.parse(match[1]!) as FakeData;
    const find = <T extends { code: string }>(
      rows: T[],
      predicate: (row: T) => boolean,
    ): string => {
      const row = rows.find(predicate);
      if (!row) throw new Error('Fake provider script does not match the catalog.');
      return row.code;
    };
    const account = (name: string) => find(data.accounts, (row) => row.name === name);
    const category = (name: string, type = 'EXPENSE') =>
      find(
        data.categories,
        (row) => row.name === name && row.type === type && row.ledger === data.currentLedger,
      );
    const draft = (overrides: Partial<AiWireDraft>): AiWireDraft => ({
      type: 'EXPENSE',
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
      ...overrides,
    });
    const assistant = request.schema === AI_ASSISTANT_WIRE_JSON_SCHEMA;
    /** 助手劇本：查詢條件與記帳混合；沒對到的句子回 `undefined`，沿用下面的記帳劇本。 */
    const assistantScript = (): object | undefined => {
      const month = (offset: number) => {
        const date = new Date(`${data.today.slice(0, 7)}-01T00:00:00.000Z`);
        date.setUTCMonth(date.getUTCMonth() + offset);
        return date.toISOString().slice(0, 7);
      };
      const lunch = () => draft({ amountYuan: '120', title: '午餐', category: category('餐飲') });
      switch (request.user) {
        case '午餐 120':
          return { drafts: [lunch()] };
        case '午餐 120，順便看這個月花多少':
          return { drafts: [lunch()], hasOtherRequest: true };
        case '這個月吃飯花多少':
          return { kind: 'QUERY', direction: 'EXPENSE', categories: [category('餐飲')] };
        case '那上個月呢':
          return { kind: 'FOLLOW_UP', from: month(-1), to: month(-1) };
        case '2000 年到現在花多少':
          return { kind: 'QUERY', from: '2000-01', to: month(0) };
        default:
          return ASSISTANT_SCRIPTS.get(request.user);
      }
    };
    const scripted = assistant ? assistantScript() : undefined;
    if (scripted) return Promise.resolve({ content: scripted, truncated: false });
    let drafts: AiWireDraft[] = [];
    let truncated = false;
    switch (request.user) {
      case '請截斷測試輸出':
        truncated = true;
        break;
      case '刷卡 120 午餐':
        drafts = [
          draft({
            amountYuan: '120',
            title: '午餐',
            newCategory: '餐飲',
            account: '?',
            accountType: 'CREDIT_CARD',
          }),
        ];
        break;
      case '早餐 60 現金、午餐 120 刷卡':
        drafts = [
          draft({
            amountYuan: '60',
            title: '早餐',
            category: category('早餐'),
            account: account('現金'),
          }),
          draft({
            amountYuan: '120',
            title: '午餐',
            category: category('午餐'),
            account: account('信用卡'),
          }),
        ];
        break;
      case '昨天計程車 250': {
        const yesterday = new Date(`${data.today}T00:00:00.000Z`);
        yesterday.setUTCDate(yesterday.getUTCDate() - 1);
        drafts = [
          draft({
            amountYuan: '250',
            date: yesterday.toISOString().slice(0, 10),
            title: '計程車',
            category: category('交通'),
          }),
        ];
        break;
      }
      case '從儲蓄轉 5000 到現金':
        drafts = [
          draft({
            type: 'TRANSFER',
            amountYuan: '5000',
            title: '轉帳',
            account: account('儲蓄'),
            toAccount: account('現金'),
          }),
        ];
        break;
      case '旅行基金 機票 8000 刷卡':
        drafts = [
          draft({
            ledger: find(data.ledgers, (row) => row.name === '旅行基金'),
            amountYuan: '8000',
            title: '機票',
            newCategory: '交通',
            account: account('信用卡'),
          }),
        ];
        break;
      case '旅行基金 機票 8000':
        drafts = [
          draft({
            ledger: find(data.ledgers, (row) => row.name === '旅行基金'),
            amountYuan: '8000',
            title: '機票',
          }),
        ];
        break;
      case '衛生紙 189':
        drafts = [draft({ amountYuan: '189', title: '衛生紙', newCategory: '日用品' })];
        break;
      case '洗碗精 99、垃圾袋 60':
        drafts = [
          draft({ amountYuan: '99', title: '洗碗精', newCategory: '日用品' }),
          draft({ amountYuan: '60', title: '垃圾袋', newCategory: '日用品' }),
        ];
        break;
      case '早餐 60':
        drafts = [draft({ amountYuan: '60', title: '早餐', category: category('早餐') })];
        break;
      case '薪水 30000':
        drafts = [
          draft({
            type: 'INCOME',
            amountYuan: '30000',
            title: '薪水',
            category: category('薪資', 'INCOME'),
          }),
        ];
        break;
      // 這些劇本明確代表不可寫入的帳本；故意不查不存在的代號，照指示留在目前帳本。
      case '公司聚餐 早餐 60':
      case '去年墾丁 早餐 60':
      case '舊室友 早餐 60':
        drafts = [draft({ amountYuan: '60', title: '早餐', category: category('早餐') })];
        break;
    }
    if (assistant && !truncated && drafts.length === 0) {
      return Promise.resolve({ content: { kind: 'UNCLEAR' }, truncated });
    }
    return Promise.resolve({ content: { drafts }, truncated });
  }
}
