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
  deadlineAtMs: 100_000,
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
    const runtime = { executable: process.execPath, allowedEnv: {}, signal };
    expect(toClaudeTextCliInput(claudeTextRequestSchema.parse(request), runtime)).toEqual({
      ...runtime,
      deadlineAtMs: request.deadlineAtMs,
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
    { deadlineAtMs: -1 },
    { model: 'other' },
    { user: '' },
    { user: '字'.repeat(43_691) },
    { system: '字'.repeat(349_526) },
    { system: '含\0不可傳的字元' },
    { maxOutputTokens: 32_769 },
    { codes: { ...request.codes, other: [] } },
    { codes: { ...request.codes, accounts: ['A0'] } },
    { schema: { ...AI_WIRE_JSON_SCHEMA, unknown: '不接受' } },
  ])('拒絕超出契約的請求（%#）', (change) => {
    expect(claudeTextRequestSchema.safeParse({ ...request, ...change }).success).toBe(false);
  });

  it('文字上限採 UTF-8 位元組，容許 128 KiB 及較長的系統提示', () => {
    const user = '字'.repeat(43_690) + 'ab';
    expect(Buffer.byteLength(user)).toBe(128 * 1024);
    expect(
      claudeTextRequestSchema.safeParse({ ...request, user, system: '字'.repeat(200_000) }).success,
    ).toBe(true);
    expect(claudeTextRequestSchema.safeParse({ ...request, user: user + 'a' }).success).toBe(false);
  });

  it('完整請求限制 1 MiB，清單只受整體大小限制', () => {
    const codes = {
      ...request.codes,
      accounts: Array.from({ length: 4_097 }, (_, i) => `A${i + 1}`),
    };
    expect(claudeTextRequestSchema.safeParse({ ...request, codes }).success).toBe(true);
    expect(
      claudeTextRequestSchema.safeParse({
        ...request,
        system: 'x'.repeat(1024 * 1024 - 10),
        user: '午餐拉麵',
      }).success,
    ).toBe(false);
  });

  it('代號列舉使 JSON 格式超過 12 KiB 時，保留型別並省略代號列舉', () => {
    const categories = Array.from({ length: 1_000 }, (_, index) => `C${index + 1}`);
    const accounts = categories.map((_, i) => `A${i + 1}`);
    const codes = { ledgers: ['L1'], categories, accounts };
    const full = createAnthropicOutputSchema(AI_WIRE_JSON_SCHEMA, codes);
    expect(Buffer.byteLength(JSON.stringify(full))).toBeGreaterThan(12 * 1024);
    const runtime = {
      executable: process.execPath,
      allowedEnv: {},
      signal: AbortSignal.abort(),
    };
    const converted = toClaudeTextCliInput(
      claudeTextRequestSchema.parse({ ...request, codes }),
      runtime,
    );
    expect(Buffer.byteLength(JSON.stringify(converted.jsonSchema))).toBeLessThanOrEqual(12 * 1024);
    expect(converted.jsonSchema).toHaveProperty('properties.drafts.items.properties.category', {
      type: ['string', 'null'],
    });
    expect(converted.jsonSchema).toHaveProperty('properties.drafts.items.properties.toAccount', {
      type: ['string', 'null'],
    });
    expect(converted.jsonSchema).toHaveProperty(
      'properties.drafts.items.properties.accountType.enum',
    );
  });

  it('成功的結構化資料只接受非 null 的物件', () => {
    for (const structuredOutput of [null, [], 'draft', 42]) {
      expect(
        claudeTextResponseSchema.safeParse({
          ...{ version: 1, kind: 'success', durationMs: 50, usage: {} },
          structuredOutput,
        }).success,
      ).toBe(false);
    }
  });

  it('回應安全拒絕深層結構，並接受一般深度的物件', () => {
    const nested = (depth: number): unknown =>
      JSON.parse('['.repeat(depth) + '0' + ']'.repeat(depth)) as unknown;
    const success = { version: 1, kind: 'success', durationMs: 50, usage: {} };
    expect(
      claudeTextResponseSchema.safeParse({ ...success, structuredOutput: { drafts: nested(12) } })
        .success,
    ).toBe(true);
    expect(
      claudeTextResponseSchema.safeParse({ ...success, structuredOutput: { drafts: nested(63) } })
        .success,
    ).toBe(true);
    expect(
      claudeTextResponseSchema.safeParse({ ...success, structuredOutput: { drafts: nested(64) } })
        .success,
    ).toBe(false);
    expect(
      claudeTextResponseSchema.safeParse({
        ...success,
        structuredOutput: { drafts: nested(3_000) },
      }).success,
    ).toBe(false);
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
