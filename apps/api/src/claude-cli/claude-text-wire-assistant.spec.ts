/** 文字服務只接受草稿與助手 2 種固定格式；兩種格式都要過得了 12 KiB 上限與結構化輸出的限制。 */
import { AI_ASSISTANT_WIRE_JSON_SCHEMA } from '../ai/ai-assistant-wire-format';
import { AI_WIRE_JSON_SCHEMA } from '../ai/ai-wire-format';
import { createAnthropicOutputSchema } from '../ai/anthropic-output-schema';
import { claudeTextRequestSchema, toClaudeTextCliInput } from './claude-text-wire';

type Node = Record<string, unknown> & { properties?: Record<string, Node>; items?: Node };

const request = {
  version: 1,
  deadlineAtMs: 100_000,
  system: '本次可用帳本',
  user: '這個月吃飯花多少',
  schema: AI_ASSISTANT_WIRE_JSON_SCHEMA,
  maxOutputTokens: 2048,
  codes: { ledgers: ['L1'], categories: ['C1'], accounts: ['A1'] },
};
const many = (prefix: string, length: number) =>
  Array.from({ length }, (_, index) => `${prefix}${index + 1}`);
const large = {
  ledgers: many('L', 30),
  categories: many('C', 800),
  accounts: many('A', 100),
};
const runtime = { executable: process.execPath, allowedEnv: {}, signal: AbortSignal.abort() };

/** 依 Claude 5.5 的規定計數：沒列在 `required` 的欄位，以及用 type 陣列或 anyOf 的欄位。 */
function complexity(node: Node): { optional: number; union: number } {
  let optional = 0;
  let union = Array.isArray(node['type']) || 'anyOf' in node ? 1 : 0;
  const required = (node['required'] as string[] | undefined) ?? [];
  for (const [name, child] of Object.entries(node.properties ?? {})) {
    if (!required.includes(name)) optional += 1;
    const inner = complexity(child);
    optional += inner.optional;
    union += inner.union;
  }
  if (node.items) {
    const inner = complexity(node.items);
    optional += inner.optional;
    union += inner.union;
  }
  return { optional, union };
}

describe('Claude 文字服務的助手格式', () => {
  it('接受助手格式，並把代號轉成列舉', () => {
    const converted = toClaudeTextCliInput(claudeTextRequestSchema.parse(request), runtime);
    expect(converted.jsonSchema).toEqual(
      createAnthropicOutputSchema(AI_ASSISTANT_WIRE_JSON_SCHEMA, request.codes),
    );
    expect(converted.jsonSchema).toHaveProperty('properties.ledger.enum', ['L1', null]);
    expect(converted.jsonSchema).not.toHaveProperty('properties.ledger.type');
    expect(converted.jsonSchema).toHaveProperty('properties.categories.items.enum', ['C1', 'NONE']);
    expect(converted.jsonSchema).toHaveProperty('properties.drafts.items.properties.account.enum', [
      'A1',
      '?',
      null,
    ]);
    expect(converted.jsonSchema).toHaveProperty('additionalProperties', false);
    expect(converted.jsonSchema).not.toHaveProperty('properties.drafts.maxItems');
  });

  it('草稿欄位沿用舊格式，但只有 type 必填，所以不會比舊格式長', () => {
    const old = (AI_WIRE_JSON_SCHEMA as Node).properties!['drafts']!.items!;
    const next = (AI_ASSISTANT_WIRE_JSON_SCHEMA as Node).properties!['drafts']!.items!;
    expect(next.properties).toEqual(old.properties);
    expect(next['required']).toEqual(['type']);
    // 最外層沒有必填欄位，記帳回應可以和舊格式完全相同：只有 drafts。
    expect((AI_ASSISTANT_WIRE_JSON_SCHEMA as Node)['required']).toEqual([]);
  });

  it.each([
    { schema: { ...AI_ASSISTANT_WIRE_JSON_SCHEMA, unknown: '不接受' } },
    { schema: { ...AI_ASSISTANT_WIRE_JSON_SCHEMA, required: ['kind'] } },
    { schema: { type: 'object' } },
  ])('其他格式照樣拒絕（%#）', (change) => {
    expect(claudeTextRequestSchema.safeParse({ ...request, ...change }).success).toBe(false);
  });

  it('方向多一個 "ALL"，代表收支都看', () => {
    const converted = toClaudeTextCliInput(claudeTextRequestSchema.parse(request), runtime);
    expect(converted.jsonSchema).toHaveProperty('properties.direction.enum', [
      'EXPENSE',
      'INCOME',
      'ALL',
      null,
    ]);
    expect(AI_ASSISTANT_WIRE_JSON_SCHEMA).toHaveProperty('properties.direction.enum', [
      'EXPENSE',
      'INCOME',
      'ALL',
      null,
    ]);
  });

  it('超過 12 KiB 時只拿掉清單代號的列舉', () => {
    const full = createAnthropicOutputSchema(AI_ASSISTANT_WIRE_JSON_SCHEMA, large);
    expect(Buffer.byteLength(JSON.stringify(full))).toBeGreaterThan(12 * 1024);
    const converted = toClaudeTextCliInput(
      claudeTextRequestSchema.parse({ ...request, codes: large }),
      runtime,
    );
    expect(Buffer.byteLength(JSON.stringify(converted.jsonSchema))).toBeLessThanOrEqual(12 * 1024);
    expect(converted.jsonSchema).toHaveProperty('properties.ledger', {
      type: ['string', 'null'],
    });
    expect(converted.jsonSchema).toHaveProperty('properties.categories.items', { type: 'string' });
    for (const field of ['ledger', 'category', 'account', 'toAccount']) {
      expect(converted.jsonSchema).toHaveProperty(`properties.drafts.items.properties.${field}`, {
        type: ['string', 'null'],
      });
    }
    expect(converted.jsonSchema).toHaveProperty('properties.kind.enum');
    expect(converted.jsonSchema).toHaveProperty('properties.code.enum');
  });

  it.each([
    ['完整列舉', request.codes],
    ['超過上限的退路', large],
  ])('%s 不超過 24 個選填欄位與 16 個聯集欄位', (_name, codes) => {
    const converted = toClaudeTextCliInput(
      claudeTextRequestSchema.parse({ ...request, codes }),
      runtime,
    );
    const { optional, union } = complexity(converted.jsonSchema);
    expect(optional).toBeLessThanOrEqual(24);
    expect(union).toBeLessThanOrEqual(16);
  });
});
