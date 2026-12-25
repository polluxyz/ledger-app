/** 文字解析的兩種連線共用同一種請求、回應與錯誤分類。 */
import type { AiTextSettings } from '../config/ai-text-env';
import type { ClaudeCliUsage } from '../claude-cli/claude-cli.types';
import { ClaudeTextRunner } from '../claude-cli/claude-text-runner';
import { acquireClaudeText } from '../claude-cli/claude-text-socket';
import { CLAUDE_TEXT_TIMEOUT_MS, claudeTextRequestSchema } from '../claude-cli/claude-text-wire';
import {
  LlmProviderError,
  type LLMProvider,
  type LlmRequest,
  type LlmRequestContext,
  type LlmReservation,
  type LlmResponse,
  type LlmUsage,
} from './llm-provider';

export class ClaudeCliLlmProvider implements LLMProvider {
  readonly descriptor = { configured: true, provider: 'claude-cli', model: 'claude-haiku-5-5' };
  readonly claudeText: NonNullable<LLMProvider['claudeText']>;
  private readonly runner?: ClaudeTextRunner;
  private readonly socket?: string;
  private stopped?:
    { kind: 'cleanup_failed' | 'response_lost'; recoveryId: string } | 'termination_unconfirmed';

  constructor(settings: AiTextSettings) {
    const { connection, allowedUserIds } = settings;
    if ('socket' in connection) this.socket = connection.socket;
    else this.runner = new ClaudeTextRunner(connection.executable);
    const allowed = new Set(allowedUserIds);
    this.claudeText = {
      allows: (userId) => allowed.has(userId.toLowerCase()),
      acquire: (context) => this.acquire(context),
    };
  }

  private async acquire(context: LlmRequestContext): Promise<LlmReservation | undefined> {
    const stopped = this.stopped;
    if (stopped === 'termination_unconfirmed') return undefined;
    const { deadlineAtMs, signal } = context;
    const slot = this.socket
      ? await acquireClaudeText(this.socket, deadlineAtMs, signal, stopped?.recoveryId)
      : this.runner?.tryAcquire(deadlineAtMs, signal);
    if (!slot) return undefined;
    // 等待握手時，另一個請求回報的新停收狀態不能被這個名額清除。
    if (this.stopped !== stopped) {
      slot.release();
      return undefined;
    }
    this.stopped = undefined;
    return {
      signal: slot.signal,
      hasTime: () => slot.hasTime(),
      release: () => slot.release(),
      complete: async (request) => {
        const parsed = claudeTextRequestSchema.safeParse({ ...request, version: 1, deadlineAtMs });
        if (!parsed.success) throw new LlmProviderError('process_failed', null, 0);
        const result = await slot.run(parsed.data);
        if (this.socket && result.kind === 'termination_unconfirmed') this.stopped = result.kind;
        if (
          this.stopped !== 'termination_unconfirmed' &&
          (result.kind === 'cleanup_failed' || result.kind === 'response_lost') &&
          'recoveryId' in result &&
          typeof result.recoveryId === 'string'
        ) {
          this.stopped = { kind: result.kind, recoveryId: result.recoveryId };
        }
        const usage = toUsage(result.usage);
        switch (result.kind) {
          case 'success':
            return { content: result.structuredOutput, truncated: false, usage };
          case 'refusal':
            return { content: null, truncated: false, refused: true, usage };
          // 監督器已停掉超過上限的請求。對使用者等同截斷，回 0 筆草稿（決策 297 (c)）。
          // 登入檢查的輸出過大已在監督器轉成 auth_failed，不會走到這裡。
          case 'truncated':
          case 'output_too_large':
            return { content: null, truncated: true, usage };
          default:
            throw new LlmProviderError(result.kind, null, result.durationMs, undefined, usage);
        }
      },
    };
  }

  async complete(
    request: LlmRequest,
    context: LlmRequestContext = {
      signal: new AbortController().signal,
      deadlineAtMs: Date.now() + CLAUDE_TEXT_TIMEOUT_MS,
    },
  ): Promise<LlmResponse> {
    const slot = await this.acquire(context);
    if (!slot) throw new LlmProviderError('process_failed', null, 0);
    try {
      return await slot.complete(request);
    } finally {
      slot.release();
    }
  }
}

function toUsage(usage: ClaudeCliUsage): LlmUsage | undefined {
  const { inputTokens, outputTokens, cacheReadInputTokens, cacheCreationInputTokens } = usage;
  if (outputTokens === undefined) return undefined;
  if (
    inputTokens === undefined &&
    cacheReadInputTokens === undefined &&
    cacheCreationInputTokens === undefined
  ) {
    return undefined;
  }
  const promptTokens =
    (inputTokens ?? 0) + (cacheReadInputTokens ?? 0) + (cacheCreationInputTokens ?? 0);
  return Number.isSafeInteger(promptTokens)
    ? { promptTokens, completionTokens: outputTokens }
    : undefined;
}
