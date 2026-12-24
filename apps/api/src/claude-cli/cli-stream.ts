/** 逐行檢查 CLI 事件，只保留用量數字及唯一成功的結構化輸出。 */
import type { ClaudeCliFailure, ClaudeCliUsage } from './claude-cli.types';

export function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function tokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

const usageFields = {
  input_tokens: 'inputTokens',
  output_tokens: 'outputTokens',
  cache_read_input_tokens: 'cacheReadInputTokens',
  cache_creation_input_tokens: 'cacheCreationInputTokens',
} as const;

function stopReason(value: unknown): ClaudeCliFailure | undefined {
  if (value === 'max_tokens') return 'truncated';
  if (value === 'refusal') return 'refusal';
  return undefined;
}

function isForbiddenTool(value: unknown): boolean {
  const block = object(value);
  return (
    (block?.type === 'tool_use' || block?.type === 'server_tool_use') &&
    block.name !== 'StructuredOutput'
  );
}

/** 同一個訊息的部分事件與完整回覆會重複報量，採最大值而不累加。 */
export class CliStream {
  readonly usage: ClaudeCliUsage = {};
  structuredOutput: unknown;
  private readonly decoder = new TextDecoder('utf-8', { fatal: true });
  private pending = '';
  private resultSeen = false;
  private actualModelSeen = false;
  private messageId: string | undefined;
  private finalOutputTokensSeen = false;

  constructor(
    private readonly model: string,
    private readonly maxOutputTokens: number,
  ) {}

  consume(chunk: Buffer): ClaudeCliFailure | undefined {
    try {
      const lines = (this.pending + this.decoder.decode(chunk, { stream: true })).split('\n');
      this.pending = lines.pop() ?? '';
      for (const line of lines) {
        const failure = this.readLine(line);
        if (failure) return failure;
      }
      return undefined;
    } catch {
      return 'invalid_output';
    }
  }

  finish(code: number | null): ClaudeCliFailure | undefined {
    try {
      const failure = this.readLine(this.pending + this.decoder.decode());
      if (failure) return failure;
    } catch {
      return 'invalid_output';
    }
    if (code !== 0) return 'process_failed';
    if (!this.resultSeen || !this.finalOutputTokensSeen) return 'invalid_output';
    if (!this.actualModelSeen) return 'model_mismatch';
    return undefined;
  }

  private readLine(line: string): ClaudeCliFailure | undefined {
    if (!line.trim()) return undefined;
    const envelope = object(JSON.parse(line) as unknown);
    if (typeof envelope?.type !== 'string') return 'invalid_output';
    const event = envelope.type === 'stream_event' ? object(envelope.event) : envelope;
    if (typeof event?.type !== 'string') return 'invalid_output';
    if (event.type === 'api_retry' || event.subtype === 'api_retry') return 'process_failed';

    const message = object(event.message);
    const delta = object(event.delta);
    this.readUsage(message?.usage, message?.stop_reason != null);
    this.readUsage(event.usage, event.type === 'message_delta' || event.type === 'result');
    const reason = stopReason(delta?.stop_reason ?? message?.stop_reason ?? event.stop_reason);
    if (reason) return reason;
    if ((this.usage.outputTokens ?? 0) > this.maxOutputTokens) return 'output_too_large';

    switch (event.type) {
      case 'system':
        return event.subtype === 'init' ? this.checkModel(event.model, false) : undefined;
      case 'message_start':
      case 'assistant':
        return this.checkMessage(event, message);
      case 'content_block_start':
        return isForbiddenTool(event.content_block) ? 'invalid_output' : undefined;
      case 'rate_limit_event': {
        const limit = object(event.rate_limit_info);
        if (limit?.isUsingOverage === true || limit?.overageInUse === true) return 'extra_usage';
        return limit?.status === 'rejected' ? 'subscription_limit' : undefined;
      }
      case 'result':
        return this.readResult(event);
      case 'error':
        return event.error === 'authentication_failed' ? 'auth_failed' : 'process_failed';
      default:
        return undefined;
    }
  }

  private readUsage(value: unknown, final: boolean): void {
    const usage = object(value);
    if (!usage) return;
    for (const [key, field] of Object.entries(usageFields)) {
      const count = tokenCount(usage[key]);
      if (count === undefined) continue;
      this.usage[field] = Math.max(this.usage[field] ?? 0, count);
      if (final && field === 'outputTokens') this.finalOutputTokensSeen = true;
    }
  }

  private checkModel(value: unknown, actual: boolean): ClaudeCliFailure | undefined {
    if (value === undefined) return undefined;
    if (value !== this.model) return 'model_mismatch';
    this.actualModelSeen ||= actual;
    return undefined;
  }

  private checkMessage(
    event: Record<string, unknown>,
    message: Record<string, unknown> | undefined,
  ): ClaudeCliFailure | undefined {
    if (event.error) {
      return event.error === 'authentication_failed' ? 'auth_failed' : 'process_failed';
    }
    if (typeof message?.id !== 'string' || message.id.length === 0) return 'invalid_output';
    if (this.messageId !== undefined && this.messageId !== message.id) return 'process_failed';
    this.messageId = message.id;
    const modelFailure = this.checkModel(event.model, true) ?? this.checkModel(message.model, true);
    if (modelFailure) return modelFailure;
    if (!Array.isArray(message.content) || message.content.some(isForbiddenTool))
      return 'invalid_output';
    return undefined;
  }

  private readResult(event: Record<string, unknown>): ClaudeCliFailure | undefined {
    if (this.resultSeen) return 'invalid_output';
    this.resultSeen = true;
    const modelFailure = this.checkModel(event.model, true);
    if (modelFailure) return modelFailure;
    if (event.modelUsage !== undefined) {
      const models = Object.keys(object(event.modelUsage) ?? {});
      if (models.length !== 1 || models[0] !== this.model) return 'model_mismatch';
      this.actualModelSeen = true;
    }
    if (event.subtype === 'error_max_structured_output_retries') return 'invalid_output';
    if (event.is_error === true) return 'process_failed';
    if (event.is_error !== false || !Object.hasOwn(event, 'structured_output'))
      return 'invalid_output';
    this.structuredOutput = event.structured_output;
    return undefined;
  }
}
