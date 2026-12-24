/** 驗證文字服務只接受固定版本、大小及草稿格式。 */
import { AI_WIRE_JSON_SCHEMA } from '../ai/ai-wire-format';
import { createAnthropicOutputSchema } from '../ai/anthropic-output-schema';
import {
  claudeTextRequestSchema,
  claudeTextResponseSchema,
  toClaudeTextCliInput,
} from './claude-text-wire';

const request = {
  version: 1,
  system: '本次可用帳本',
  user: '午餐拉麵 220 元',
  schema: AI_WIRE_JSON_SCHEMA,
  maxOutputTokens: 256,
  codes: { ledgers: ['L1'], categories: ['C1'], accounts: ['A1'] },
};

/** 請求只准包含文字與已知格式，回應一律由呼叫端再次檢查。 */
describe('Claude 文字服務的第 1 版格式', () => {
  it('固定使用 Haiku 及 low，並沿用現有草稿格式轉換', () => {
    const signal = new AbortController().signal;
    const deadlineAtMs = Date.now() + 60_000;
    const runtime = { executable: process.execPath, allowedEnv: {}, signal, deadlineAtMs };
    expect(toClaudeTextCliInput(claudeTextRequestSchema.parse(request), runtime)).toEqual({
      ...runtime,
      model: 'claude-haiku-5-5',
      effort: 'low',
      systemPrompt: request.system,
      maxOutputTokens: 256,
      maxOutputBytes: 256 * 1024,
      jsonSchema: createAnthropicOutputSchema(AI_WIRE_JSON_SCHEMA, request.codes),
      content: [{ type: 'text', text: request.user }],
    });
  });

  it.each([
    { version: 2 },
    { model: 'other' },
    { user: '' },
    { user: '字'.repeat(201) },
    { system: '字'.repeat(23_000) },
    { system: '含\0不可傳的字元' },
    { maxOutputTokens: 32_769 },
    { codes: { ...request.codes, other: [] } },
    { codes: { ...request.codes, accounts: ['A0'] } },
    { codes: { ...request.codes, accounts: Array.from({ length: 4_097 }, () => 'A1') } },
    { schema: { ...AI_WIRE_JSON_SCHEMA, unknown: '不接受' } },
  ])('拒絕超出契約的請求（%#）', (change) => {
    expect(claudeTextRequestSchema.safeParse({ ...request, ...change }).success).toBe(false);
  });

  it('回應限制資料量，失敗不能帶草稿、原文及未定義的用量', () => {
    const failure = { version: 1, kind: 'timeout', durationMs: 600, usage: { outputTokens: 20 } };
    const success = { ...failure, kind: 'success', structuredOutput: { drafts: [] } };
    expect(claudeTextResponseSchema.safeParse(failure).success).toBe(true);
    expect(claudeTextResponseSchema.safeParse(success).success).toBe(true);
    for (const response of [
      { ...failure, message: 'CLI 原文' },
      { ...failure, structuredOutput: ['草稿'] },
      { ...failure, usage: { inputTokens: '20' } },
      { ...failure, usage: { organization: '額外欄位' } },
      { ...failure, version: 2 },
      { ...success, structuredOutput: '字'.repeat(90_000) },
      { ...success, structuredOutput: undefined },
    ]) {
      expect(claudeTextResponseSchema.safeParse(response).success).toBe(false);
    }
  });
});
