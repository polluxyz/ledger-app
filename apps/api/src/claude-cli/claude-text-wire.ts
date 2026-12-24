/** API 與文字服務共用的第 1 版請求及回應。模型 JSON 仍由後端檢查草稿及授權。 */
import { isDeepStrictEqual } from 'node:util';
import { AI_TEXT_MAX_LENGTH } from '@ledger/shared';
import { z } from 'zod';
import { AI_WIRE_JSON_SCHEMA } from '../ai/ai-wire-format';
import { createAnthropicOutputSchema } from '../ai/anthropic-output-schema';
import { claudeCliFailures, type ClaudeCliInput } from './claude-cli.types';

const version = z.literal(1);
const maxOutputBytes = 256 * 1024;
const count = z.int().nonnegative();
const usage = z.strictObject({
  inputTokens: count.optional(),
  outputTokens: count.optional(),
  cacheReadInputTokens: count.optional(),
  cacheCreationInputTokens: count.optional(),
});

export const claudeTextRequestSchema = z.strictObject({
  version,
  system: z
    .string()
    .min(1)
    .max(64 * 1024)
    .refine((value) => Buffer.byteLength(value) <= 64 * 1024 && !value.includes('\0')),
  user: z.string().min(1).max(AI_TEXT_MAX_LENGTH),
  // 此協定只接受已知的草稿格式，避免服務接受呼叫端自訂的模型格式。
  schema: z.custom<Record<string, unknown>>((value) =>
    isDeepStrictEqual(value, AI_WIRE_JSON_SCHEMA),
  ),
  maxOutputTokens: z.int().min(256).max(32_768),
  codes: z
    .strictObject({
      ledgers: z
        .array(
          z
            .string()
            .max(6)
            .regex(/^L[1-9]\d*$/),
        )
        .max(4_096),
      categories: z
        .array(
          z
            .string()
            .max(6)
            .regex(/^C[1-9]\d*$/),
        )
        .max(4_096),
      accounts: z
        .array(
          z
            .string()
            .max(6)
            .regex(/^A[1-9]\d*$/),
        )
        .max(4_096),
    })
    .optional(),
});

export const claudeTextResponseSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    version,
    kind: z.literal('success'),
    usage,
    durationMs: count,
    structuredOutput: z
      .json()
      .refine((value) => Buffer.byteLength(JSON.stringify(value)) <= maxOutputBytes),
  }),
  z.strictObject({
    version,
    kind: z.enum(claudeCliFailures),
    usage,
    durationMs: count,
  }),
]);

export type ClaudeTextRequest = z.infer<typeof claudeTextRequestSchema>;
export type ClaudeTextResponse = z.infer<typeof claudeTextResponseSchema>;

export function toClaudeTextCliInput(
  request: ClaudeTextRequest,
  runtime: Pick<ClaudeCliInput, 'executable' | 'allowedEnv' | 'deadlineAtMs' | 'signal'>,
): ClaudeCliInput {
  return {
    ...runtime,
    model: 'claude-haiku-5-5',
    effort: 'low',
    systemPrompt: request.system,
    jsonSchema: createAnthropicOutputSchema(request.schema, request.codes),
    content: [{ type: 'text', text: request.user }],
    maxOutputBytes,
    maxOutputTokens: request.maxOutputTokens,
  };
}
