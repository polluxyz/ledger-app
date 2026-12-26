/** 逐行檢查 CLI 事件，只保留用量數字及唯一成功的結構化輸出。 */
import type { ClaudeCliFailure, ClaudeCliUsage } from './claude-cli.types';
import { hasSupportedOutputDepth } from './structured-output';

export function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function tokenCount(value: unknown): number | undefined {
  if (value == null) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    throw new TypeError('Invalid reported token count');
  return value;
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
  private readonly maxLineBytes: number;
  private pending: string[] = [];
  private pendingBytes = 0;
  private resultSeen = false;
  private actualModelSeen = false;
  private messageId: string | undefined;
  private finalOutputTokensSeen = false;

  constructor(
    private readonly model: string,
    private readonly maxOutputTokens: number,
    private readonly maxOutputBytes: number,
    maxRawOutputBytes: number,
  ) {
    // 單行可能同時含模型回傳的字串及已解析的 JSON。保留重複轉義與外層欄位的空間。
    this.maxLineBytes = Math.min(maxRawOutputBytes, 1024 * 1024 + 3 * maxOutputBytes);
  }

  consume(chunk: Buffer): ClaudeCliFailure | undefined {
    try {
      let offset = 0;
      while (offset < chunk.length) {
        const newline = chunk.indexOf(0x0a, offset);
        const part = chunk.subarray(offset, newline < 0 ? chunk.length : newline);
        this.pendingBytes += part.length;
        if (this.pendingBytes > this.maxLineBytes) return 'output_too_large';
        this.pending.push(this.decoder.decode(part, { stream: true }));
        if (newline < 0) break;
        const failure = this.endLine();
        if (failure) return failure;
        offset = newline + 1;
      }
      return undefined;
    } catch {
      return 'invalid_output';
    }
  }

  finish(code: number | null): ClaudeCliFailure | undefined {
    try {
      const failure = this.endLine();
      if (failure) return failure;
    } catch {
      return 'invalid_output';
    }
    if (code !== 0) return 'process_failed';
    if (!this.resultSeen || !this.finalOutputTokensSeen) return 'invalid_output';
    if (!this.actualModelSeen) return 'model_mismatch';
    return undefined;
  }

  private endLine(): ClaudeCliFailure | undefined {
    this.pending.push(this.decoder.decode());
    const line = this.pending.join('');
    this.pending = [];
    this.pendingBytes = 0;
    return this.readLine(line);
  }

  private readLine(line: string): ClaudeCliFailure | undefined {
    if (!line.trim()) return undefined;
    const envelope = object(JSON.parse(line) as unknown);
    if (typeof envelope?.type !== 'string') return 'invalid_output';
    const event = envelope.type === 'stream_event' ? object(envelope.event) : envelope;
    if (typeof event?.type !== 'string') return 'invalid_output';
    if (event.type === 'api_retry' || event.subtype === 'api_retry') {
      return event.error === 'authentication_failed' ? 'auth_failed' : 'process_failed';
    }

    const message = object(event.message);
    const delta = object(event.delta);
    this.readUsage(message?.usage, message?.stop_reason != null ? 'final' : 'partial');
    this.readUsage(
      event.usage,
      event.type === 'message_delta' || event.type === 'result' ? 'final' : 'partial',
    );
    const reason = stopReason(delta?.stop_reason ?? message?.stop_reason ?? event.stop_reason);
    if (reason) return reason;
    if (event.type === 'result') return this.readResult(event);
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
        if (limit?.status !== 'rejected') return undefined;
        // CLI 也會用 rejected 回報一般 429。只有明確指明訂閱額度種類時才算用完。
        return typeof limit.rateLimitType === 'string' && limit.rateLimitType.trim() !== ''
          ? 'subscription_limit'
          : 'process_failed';
      }
      case 'error':
        return event.error === 'authentication_failed' ? 'auth_failed' : 'process_failed';
      default:
        return undefined;
    }
  }

  private readUsage(value: unknown, source: 'partial' | 'final' | 'model'): void {
    if (value == null) return;
    const usage = object(value);
    if (!usage) throw new TypeError('Invalid reported usage object');
    for (const [key, field] of Object.entries(usageFields)) {
      const count = tokenCount(usage[source === 'model' ? field : key]);
      // 模型彙總的各欄都要檢查。只以其中的輸出用量核對上限，其餘沿用 usage。
      if (count === undefined || (source === 'model' && field !== 'outputTokens')) continue;
      this.usage[field] = Math.max(this.usage[field] ?? 0, count);
      if (source !== 'partial' && field === 'outputTokens') this.finalOutputTokensSeen = true;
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
    const failed = event.is_error === true || event.subtype !== 'success';
    if (event.modelUsage !== undefined) {
      const modelUsage = object(event.modelUsage);
      if (!modelUsage) return 'model_mismatch';
      const models = Object.keys(modelUsage);
      // CLI 在請求未產生模型用量時仍可能回傳空物件。
      if (!failed || models.length !== 0) {
        if (models.length !== 1 || models[0] !== this.model) return 'model_mismatch';
        this.actualModelSeen = true;
        this.readUsage(modelUsage[this.model], 'model');
      }
    }
    if ((this.usage.outputTokens ?? 0) > this.maxOutputTokens) return 'output_too_large';
    if (event.subtype === 'error_max_structured_output_retries') return 'invalid_output';
    if (failed) return 'process_failed';
    const structured = object(event.structured_output);
    if (event.is_error !== false || !structured || !hasSupportedOutputDepth(structured))
      return 'invalid_output';
    if (Buffer.byteLength(JSON.stringify(structured)) > this.maxOutputBytes)
      return 'output_too_large';
    this.structuredOutput = structured;
    return undefined;
  }
}
