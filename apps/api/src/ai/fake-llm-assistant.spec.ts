import type { AssistantTurnKind } from '@ledger/shared';
import { buildAssistantCatalog } from './ai-assistant-catalog';
import { interpretAssistantTurn } from './ai-assistant-validation';
import { AI_ASSISTANT_WIRE_JSON_SCHEMA } from './ai-assistant-wire-format';
import { FakeLlmProvider } from './fake-llm.provider';

/** 每一種 `kind` 都有 1 句固定句子，端到端測試與面板開發不需要真的模型。 */
describe('FakeLlmProvider 助手劇本', () => {
  const provider = new FakeLlmProvider();
  const ledgers = [{ id: 'daily', name: '日常', writable: true, archived: false }];
  const categories = [
    { id: 'food', name: '餐飲', ledgerId: 'daily', type: 'EXPENSE' },
    { id: 'salary', name: '薪資', ledgerId: 'daily', type: 'INCOME' },
  ];
  const accounts = [{ id: 'cash', name: '現金', institutionId: null, type: 'CASH' as const }];
  const today = '2040-01-15';
  const previous = {
    ledgerId: 'daily',
    from: '2040-01-01',
    to: '2040-01-31',
    perspective: 'LEDGER' as const,
    categoryIds: [],
    includeUncategorized: false,
  };

  async function ask(sentence: string) {
    const catalog = buildAssistantCatalog(ledgers, categories, accounts, 'daily', today, previous);
    const response = await provider.complete({
      system: catalog.system,
      user: sentence,
      schema: AI_ASSISTANT_WIRE_JSON_SCHEMA,
      maxOutputTokens: 2048,
    });
    return interpretAssistantTurn(
      response.content,
      catalog,
      new Map([['daily', 'cash']]),
      today,
      sentence,
    ).response;
  }

  it.each<[string, AssistantTurnKind, object]>([
    ['午餐 120', 'DRAFTS', { hasOtherRequest: false }],
    ['午餐 120，順便看這個月花多少', 'DRAFTS', { hasOtherRequest: true }],
    ['這個月花多少', 'QUERY', { from: '2040-01-01', to: '2040-01-31', categoryIds: [] }],
    ['這個月吃飯花多少', 'QUERY', { direction: 'EXPENSE', categoryIds: ['food'] }],
    ['我這個月花多少', 'QUERY', { perspective: 'MINE' }],
    ['那上個月呢', 'QUERY', { from: '2039-12-01', to: '2039-12-31' }],
    ['怎麼撤銷上次匯入', 'HELP', { code: 'IMPORT_HISTORY' }],
    ['怎麼記帳', 'HELP', { code: 'RECORD_ENTRY' }],
    ['幫我把上面的都記下去', 'ENTRY_ACTION', { action: 'CONFIRM' }],
    ['星巴克花多少', 'UNSUPPORTED', { code: 'NAME_QUERY' }],
    ['我帳戶剩多少', 'UNSUPPORTED', { code: 'ACCOUNT_BALANCE' }],
    ['誰欠我錢', 'UNSUPPORTED', { code: 'DEBT_BALANCE' }],
    ['第 2 筆改成交通', 'UNSUPPORTED', { code: 'EDIT_DRAFT' }],
    ['以後星巴克都算飲料', 'UNSUPPORTED', { code: 'IMPORT_RULES' }],
    ['把昨天的早餐改成 80', 'UNSUPPORTED', { code: 'EDIT_TRANSACTION' }],
    ['晚餐 900 三個人分', 'UNSUPPORTED', { code: 'SPLIT_OR_DEBT' }],
    ['分析我的消費趨勢', 'UNSUPPORTED', { code: 'STATISTICS_ANALYSIS' }],
    ['新增一個寵物分類', 'UNSUPPORTED', { code: 'MANAGE_CATEGORIES' }],
    ['幫我新增帳戶', 'UNSUPPORTED', { code: 'MANAGE_ACCOUNTS' }],
    ['幫我建一本帳本', 'UNSUPPORTED', { code: 'MANAGE_LEDGERS' }],
    ['露營帳本這個月花多少', 'NOT_FOUND', { target: 'LEDGER', term: '露營帳本' }],
    ['這個月寵物花多少', 'NOT_FOUND', { target: 'CATEGORY', term: '寵物' }],
    ['2000 年到現在花多少', 'REJECTED', { reason: 'RANGE_TOO_LONG' }],
    ['推薦一部電影', 'OUT_OF_SCOPE', {}],
    ['嗯嗯嗯', 'UNCLEAR', {}],
  ])('%s → %s', async (sentence, kind, fields) => {
    expect(await ask(sentence)).toMatchObject({ kind, ...fields });
  });
});
