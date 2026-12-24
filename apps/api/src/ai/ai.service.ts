import { HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import {
  ErrorCode,
  type ParseTransactionRequest,
  type ParseTransactionResponse,
} from '@ledger/shared';
import { AppException } from '../common/exceptions/app.exception';
import { PrismaService } from '../prisma/prisma.service';
import { UsersService } from '../users/users.service';
import { requireLedgerAccess } from '../ledgers/require-ledger-access';
import {
  LLM_PROVIDER,
  LlmProviderError,
  type LLMProvider,
  type LlmUsage,
  type LlmTimings,
  type LlmRequestContext,
  type LlmReservation,
} from './llm-provider';
import { AiQuotaService } from './ai-quota.service';
import { AI_QUOTA_LIMITS, type AiQuotaLimits } from './ai-quota.tokens';
import { loadAiCatalog, type AiCatalog } from './ai-catalog';
import { validateAiDrafts } from './ai-draft-validation';
import { AI_WIRE_JSON_SCHEMA } from './ai-wire-format';
import { CLAUDE_TEXT_TIMEOUT_MS, hasClaudeTextTime } from '../claude-cli/claude-text-wire';
import { aiUnavailable } from './ai-request-context';

/** 先授權才讀清單與呼叫模型，只回草稿；使用者確認仍走既有交易 API。 */
@Injectable()
export class AiService {
  private readonly usageLogger = new Logger('AiUsage');

  constructor(
    private readonly prisma: PrismaService,
    private readonly users: UsersService,
    @Inject(LLM_PROVIDER) private readonly provider: LLMProvider,
    private readonly quota: AiQuotaService,
    @Inject(AI_QUOTA_LIMITS) private readonly limits: AiQuotaLimits,
  ) {}

  async parseTransaction(
    userId: string,
    dto: ParseTransactionRequest,
    context?: LlmRequestContext,
  ): Promise<ParseTransactionResponse> {
    if (!this.provider.claudeText) return this.parse(userId, dto);
    const deadlineAtMs = context?.deadlineAtMs ?? Date.now() + CLAUDE_TEXT_TIMEOUT_MS;
    const deadline = new AbortController();
    const signal = context ? AbortSignal.any([context.signal, deadline.signal]) : deadline.signal;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => {
          deadline.abort();
          reject(aiUnavailable());
        },
        Math.max(0, deadlineAtMs - Date.now()),
      );
    });
    try {
      // HTTP 可以先回逾時，實際工作仍持有名額，直到監督器回報清理結果。
      return await Promise.race([
        this.parse(userId, dto, { signal, deadlineAtMs }, context?.signal),
        timeout,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async parse(
    userId: string,
    dto: ParseTransactionRequest,
    context?: LlmRequestContext,
    clientSignal?: AbortSignal,
  ): Promise<ParseTransactionResponse> {
    await requireLedgerAccess(this.prisma, userId, dto.ledgerId, 'EDITOR', false);
    const claudeText = this.provider.claudeText;
    if (!this.provider.descriptor.configured || (claudeText && !claudeText.allows(userId))) {
      throw new AppException(
        HttpStatus.SERVICE_UNAVAILABLE,
        ErrorCode.AI_NOT_CONFIGURED,
        'AI is not configured.',
      );
    }
    if (context) this.requireActive(context);
    const catalog = await loadAiCatalog(
      this.prisma,
      userId,
      dto.ledgerId,
      dto.today,
      dto.requestedType,
    );
    const defaults = new Map(
      await Promise.all(
        [...catalog.ledgers.values()].map(async (ledger) => {
          const result = await this.users.getRecordDefaults(userId, ledger.id);
          return [ledger.id, result.accountId] as const;
        }),
      ),
    );
    if (!context || !claudeText) return this.complete(userId, dto, catalog, defaults);
    this.requireActive(context);
    if (!hasClaudeTextTime(context.deadlineAtMs)) throw aiUnavailable();
    const slot = await claudeText.acquire(context);
    if (!slot) throw aiUnavailable();
    try {
      const result = await this.complete(userId, dto, catalog, defaults, {
        context: { ...context, signal: slot.signal },
        slot,
        clientSignal,
      });
      this.requireActive(context);
      return result;
    } finally {
      slot.release();
    }
  }

  private requireActive(context: LlmRequestContext): void {
    if (context.signal.aborted || Date.now() >= context.deadlineAtMs) throw aiUnavailable();
  }

  private async complete(
    userId: string,
    dto: ParseTransactionRequest,
    catalog: AiCatalog,
    defaults: Parameters<typeof validateAiDrafts>[2],
    claude?: { context: LlmRequestContext; slot: LlmReservation; clientSignal?: AbortSignal },
  ): Promise<ParseTransactionResponse> {
    const user = dto.text.trim();
    const promptBytes =
      Buffer.byteLength(catalog.system) +
      Buffer.byteLength(JSON.stringify(AI_WIRE_JSON_SCHEMA)) +
      Buffer.byteLength(user);
    const counts = `ledgers=${catalog.ledgers.size} categories=${catalog.categories.size} accounts=${catalog.accounts.size} promptBytes=${promptBytes}`;
    const identity = `provider=${this.provider.descriptor.provider} model=${this.provider.descriptor.model ?? 'none'}`;
    let day: string;
    const context = claude?.context;
    if (context) {
      this.requireActive(context);
      if (!hasClaudeTextTime(context.deadlineAtMs)) throw aiUnavailable();
    }
    try {
      ({ day } = await (context
        ? this.quota.reserve(userId, context)
        : this.quota.reserve(userId)));
    } catch (error: unknown) {
      if (
        (!context || (!context.signal.aborted && Date.now() < context.deadlineAtMs)) &&
        error instanceof AppException &&
        (error.errorCode === ErrorCode.AI_DAILY_LIMIT ||
          error.errorCode === ErrorCode.AI_UNAVAILABLE)
      ) {
        const outcome =
          error.errorCode === ErrorCode.AI_DAILY_LIMIT ? 'quota_user' : 'quota_global';
        this.usageLogger.log(
          `outcome=${outcome} ${identity} durationMs=0 promptTokens=unknown completionTokens=unknown drafts=0 ${counts}`,
        );
      }
      throw error;
    }
    const started = Date.now();
    let usage: LlmUsage | null = null;
    let timings: LlmTimings | undefined;
    let outcome = 'internal';
    let drafts = 0;
    let httpStatus: number | null = null;
    try {
      const request = {
        system: catalog.system,
        user,
        schema: AI_WIRE_JSON_SCHEMA,
        maxOutputTokens: this.limits.maxOutputTokens,
        codes: {
          ledgers: [...catalog.ledgers.keys()],
          categories: [...catalog.categories.keys()],
          accounts: [...catalog.accounts.keys()],
        },
      };
      if (context?.signal.aborted) throw new LlmProviderError('aborted', null, 0);
      if (context && Date.now() >= context.deadlineAtMs) {
        throw new LlmProviderError('timeout', null, 0);
      }
      const response = await (claude
        ? claude.slot.complete(request)
        : this.provider.complete(request));
      usage = response.usage ?? null;
      timings = response.timings;
      if (claude?.clientSignal?.aborted) throw new LlmProviderError('aborted', null, 0);
      if (response.refused) {
        outcome = 'refusal';
        return { drafts: [] };
      }
      if (response.truncated) {
        outcome = 'truncated';
        return { drafts: [] };
      }
      const result = validateAiDrafts(
        response.content,
        catalog,
        defaults,
        dto.today,
        dto.requestedType,
      );
      drafts = result.drafts.length;
      const content = response.content;
      outcome =
        !content ||
        typeof content !== 'object' ||
        !('drafts' in content) ||
        !Array.isArray(content.drafts)
          ? 'invalid'
          : drafts === 0
            ? 'empty'
            : 'success';
      return result;
    } catch (error: unknown) {
      if (!(error instanceof LlmProviderError)) throw error;
      outcome = error.kind;
      usage = error.usage ?? null;
      timings = error.timings;
      httpStatus = error.kind === 'http' ? error.status : null;
      // 不把原始例外與回應傳給 filter，避免模型資料進入日誌或 HTTP 回應。
      if (error.kind !== 'subscription_limit' || !context) throw aiUnavailable();
      throw new AppException(
        HttpStatus.SERVICE_UNAVAILABLE,
        ErrorCode.AI_SUBSCRIPTION_LIMIT,
        'Claude subscription quota exhausted.',
      );
    } finally {
      const durationMs = Date.now() - started;
      await this.quota.record(userId, day, usage);
      if (claude?.clientSignal?.aborted) {
        outcome = 'aborted';
        drafts = 0;
      }
      this.usageLogger.log(
        `outcome=${outcome} ${identity} durationMs=${durationMs} promptTokens=${usage?.promptTokens ?? 'unknown'} completionTokens=${usage?.completionTokens ?? 'unknown'} drafts=${drafts} ${counts}${httpStatus === null ? '' : ` httpStatus=${httpStatus}`} tokenMs=${timings?.tokenMs ?? 'unknown'} headersMs=${timings?.headersMs ?? 'unknown'} bodyMs=${timings?.bodyMs ?? 'unknown'} reasoningTokens=${usage?.reasoningTokens ?? 'unknown'}`,
      );
    }
  }
}
