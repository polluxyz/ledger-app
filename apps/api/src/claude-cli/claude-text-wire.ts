/** API 與文字服務共用的第 1 版請求及回應。模型 JSON 仍由後端檢查草稿及授權。 */
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { AI_WIRE_JSON_SCHEMA } from '../ai/ai-wire-format';
import { createAnthropicOutputSchema } from '../ai/anthropic-output-schema';
import { claudeCliFailures, type ClaudeCliInput } from './claude-cli.types';
import { hasSupportedOutputDepth } from './structured-output';

const version = z.literal(1);
export const CLAUDE_TEXT_MAX_REQUEST_BYTES = 1024 * 1024;
export const CLAUDE_TEXT_MAX_RESPONSE_BYTES = 256 * 1024 + 1024;
export const CLAUDE_TEXT_TIMEOUT_MS = 60_000;
export const CLAUDE_TEXT_MIN_RUN_MS = 3_000;

/** 確保監督器有時間啟動、終止、確認程序退出並清理。 */
export function hasClaudeTextTime(deadlineAtMs: number): boolean {
  return deadlineAtMs - Date.now() >= CLAUDE_TEXT_MIN_RUN_MS;
}
const maxUserBytes = 128 * 1024;
const maxSchemaBytes = 12 * 1024;
const maxOutputBytes = 256 * 1024;
const count = z.int().nonnegative();
const usage = z.strictObject({
  inputTokens: count.optional(),
  outputTokens: count.optional(),
  cacheReadInputTokens: count.optional(),
  cacheCreationInputTokens: count.optional(),
});

export const claudeTextRequestSchema = z
  .strictObject({
    version,
    deadlineAtMs: count,
    system: z
      .string()
      .refine(
        (value) =>
          value !== '' &&
          Buffer.byteLength(value) <= CLAUDE_TEXT_MAX_REQUEST_BYTES &&
          !value.includes('\0'),
      ),
    user: z.string().refine((value) => value !== '' && Buffer.byteLength(value) <= maxUserBytes),
    // 此協定只接受已知的草稿格式，避免服務接受呼叫端自訂的模型格式。
    schema: z.custom<Record<string, unknown>>((value) =>
      isDeepStrictEqual(value, AI_WIRE_JSON_SCHEMA),
    ),
    maxOutputTokens: z.int().min(256).max(32_768),
    codes: z
      .strictObject({
        ledgers: z.array(z.string().regex(/^L[1-9]\d*$/)),
        categories: z.array(z.string().regex(/^C[1-9]\d*$/)),
        accounts: z.array(z.string().regex(/^A[1-9]\d*$/)),
      })
      .optional(),
  })
  .refine((value) => Buffer.byteLength(JSON.stringify(value)) <= CLAUDE_TEXT_MAX_REQUEST_BYTES);

export const claudeTextResponseSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    version,
    kind: z.literal('success'),
    usage,
    durationMs: count,
    structuredOutput: z
      .unknown()
      .refine(hasSupportedOutputDepth)
      .pipe(
        z
          .record(z.string(), z.json())
          .refine((value) => Buffer.byteLength(JSON.stringify(value)) <= maxOutputBytes),
      ),
  }),
  z.strictObject({
    version,
    kind: z.enum(claudeCliFailures).exclude(['cleanup_failed']),
    usage,
    durationMs: count,
  }),
  z.strictObject({
    version,
    kind: z.literal('cleanup_failed'),
    usage,
    durationMs: count,
    recoveryId: z.uuid(),
  }),
]);

export type ClaudeTextRequest = z.infer<typeof claudeTextRequestSchema>;
export type ClaudeTextResponse = z.infer<typeof claudeTextResponseSchema>;

export function toClaudeTextCliInput(
  request: ClaudeTextRequest,
  runtime: Pick<ClaudeCliInput, 'executable' | 'allowedEnv' | 'signal' | 'onCleanupRequired'>,
): ClaudeCliInput {
  const jsonSchema = createAnthropicOutputSchema(request.schema, request.codes);
  // Windows 啟動時會再跳脫 JSON 內的引號與反斜線。先限制格式大小，為其他參數留空間。
  if (Buffer.byteLength(JSON.stringify(jsonSchema)) > maxSchemaBytes) {
    const { properties } = (
      jsonSchema as {
        properties: { drafts: { items: { properties: Record<string, unknown> } } };
      }
    ).properties.drafts.items;
    // 固定輸入格式的這 4 欄原本都是可為 null 的字串。清單代號仍由後端核對。
    for (const field of ['ledger', 'category', 'account', 'toAccount']) {
      properties[field] = { type: ['string', 'null'] };
    }
  }
  return {
    ...runtime,
    deadlineAtMs: request.deadlineAtMs,
    model: 'claude-haiku-5-5',
    effort: 'low',
    systemPrompt: request.system,
    jsonSchema,
    content: [{ type: 'text', text: request.user }],
    maxOutputBytes,
    maxOutputTokens: request.maxOutputTokens,
  };
}
