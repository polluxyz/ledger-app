/** 文字解析的兩種連線共用同一種請求、回應與錯誤分類。 */
import type { AiTextSettings } from '../config/ai-text-env';
import type { ClaudeCliUsage } from '../claude-cli/claude-cli.types';
import { ClaudeTextRunner } from '../claude-cli/claude-text-runner';
import { probeClaudeText, requestClaudeText } from '../claude-cli/claude-text-socket';
import { CLAUDE_TEXT_TIMEOUT_MS, claudeTextRequestSchema } from '../claude-cli/claude-text-wire';
import {
  LlmProviderError,
  type LLMProvider,
  type LlmRequest,
  type LlmRequestContext,
  type LlmResponse,
  type LlmUsage,
} from './llm-provider';

export class ClaudeCliLlmProvider implements LLMProvider {
  readonly descriptor = { configured: true, provider: 'claude-cli', model: 'claude-haiku-5-5' };
  readonly claudeText: NonNullable<LLMProvider['claudeText']>;
  private readonly runner?: ClaudeTextRunner;
  private readonly socket?: string;
  private stopped?: { recoveryId: string } | 'termination_unconfirmed';
  private probing = false;

  constructor(settings: AiTextSettings) {
    const { connection, allowedUserIds } = settings;
    if ('socket' in connection) this.socket = connection.socket;
    else this.runner = new ClaudeTextRunner(connection.executable);
    const allowed = new Set(allowedUserIds);
    this.claudeText = {
      allows: (userId) => allowed.has(userId.toLowerCase()),
      canAccept: () => this.canAccept(),
    };
  }

  private canAccept(): boolean {
    if (this.runner) return this.runner.canAccept();
    if (!this.stopped) return true;
    if (this.stopped !== 'termination_unconfirmed' && this.socket && !this.probing) {
      // 探測只查服務端是否完成清理。當前請求直接拒絕，也不扣次數。
      this.probing = true;
      void probeClaudeText(this.socket, this.stopped.recoveryId)
        .then((ready) => {
          if (ready) this.stopped = undefined;
        })
        .catch(() => undefined)
        .finally(() => {
          this.probing = false;
        });
    }
    return false;
  }

  async complete(
    request: LlmRequest,
    context: LlmRequestContext = {
      signal: new AbortController().signal,
      deadlineAtMs: Date.now() + CLAUDE_TEXT_TIMEOUT_MS,
    },
  ): Promise<LlmResponse> {
    if (!this.canAccept()) throw new LlmProviderError('process_failed', null, 0);
    if (context.signal.aborted) throw new LlmProviderError('aborted', null, 0);
    if (Date.now() >= context.deadlineAtMs) throw new LlmProviderError('timeout', null, 0);
    const parsed = claudeTextRequestSchema.safeParse({
      version: 1,
      deadlineAtMs: context.deadlineAtMs,
      ...request,
    });
    if (!parsed.success) throw new LlmProviderError('process_failed', null, 0);
    const result = this.socket
      ? await requestClaudeText(this.socket, parsed.data, context.signal)
      : await this.runner!.run(parsed.data, context.signal);
    if (this.socket && result.kind === 'termination_unconfirmed') this.stopped = result.kind;
    if (
      result.kind === 'cleanup_failed' &&
      'recoveryId' in result &&
      typeof result.recoveryId === 'string'
    ) {
      this.stopped = { recoveryId: result.recoveryId };
    }
    const usage = toUsage(result.usage);
    switch (result.kind) {
      case 'success':
        return { content: result.structuredOutput, truncated: false, usage };
      case 'refusal':
        return { content: null, truncated: false, refused: true, usage };
      case 'truncated':
        return { content: null, truncated: true, usage };
      default:
        throw new LlmProviderError(result.kind, null, result.durationMs, undefined, usage);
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
