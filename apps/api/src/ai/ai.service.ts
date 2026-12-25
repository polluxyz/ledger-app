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
import { CLAUDE_TEXT_TIMEOUT_MS } from '../claude-cli/claude-text-wire';
import { aiUnavailable } from './ai-request-context';

/** 1 次模型呼叫的內容，以及如何把回應變成端點自己的結果。 */
export interface AiCallPlan<T> {
  catalog: AiCatalog;
  user: string;
  schema: Record<string, unknown>;
  /** 拒答或截斷時的結果。 */
  empty: T;
  interpret(content: unknown): {
    result: T;
    outcome: 'success' | 'invalid' | 'empty';
    drafts: number;
  };
  /** 附在用量日誌的種類代號；不可帶句子、名稱、條件或金額。 */
  label?(result: T): string;
}

/**
 * 先授權才讀清單與呼叫模型，只回草稿；使用者確認仍走既有交易 API。
 *
 * 期限、名額、扣次數、用量紀錄與錯誤轉換也給助手判斷端點共用，2 個端點只差清單與檢查。
 */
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

  parseTransaction(
    userId: string,
    dto: ParseTransactionRequest,
    context?: LlmRequestContext,
  ): Promise<ParseTransactionResponse> {
    return this.withDeadline(context, (active, clientSignal) =>
      this.parse(userId, dto, active, clientSignal),
    );
  }

  /** 訂閱服務有整段期限；其他 provider 直接執行。 */
  async withDeadline<T>(
    context: LlmRequestContext | undefined,
    work: (active?: LlmRequestContext, clientSignal?: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (!this.provider.claudeText) return work();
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
      return await Promise.race([work({ signal, deadlineAtMs }, context?.signal), timeout]);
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
    this.requireAvailable(userId);
    if (context) this.requireActive(context);
    const catalog = await loadAiCatalog(
      this.prisma,
      userId,
      dto.ledgerId,
      dto.today,
      dto.requestedType,
    );
    const defaults = await this.loadDefaults(
      userId,
      [...catalog.ledgers.values()].map((ledger) => ledger.id),
    );
    return this.run<ParseTransactionResponse>(
      userId,
      {
        catalog,
        user: dto.text.trim(),
        schema: AI_WIRE_JSON_SCHEMA,
        empty: { drafts: [] },
        interpret: (content) => {
          const result = validateAiDrafts(content, catalog, defaults, dto.today, dto.requestedType);
          const drafts = result.drafts.length;
          const outcome =
            !content ||
            typeof content !== 'object' ||
            !('drafts' in content) ||
            !Array.isArray(content.drafts)
              ? 'invalid'
              : drafts === 0
                ? 'empty'
                : 'success';
          return { result, outcome, drafts };
        },
      },
      context,
      clientSignal,
    );
  }

  /** 沒有 AI 可用時，在讀清單與扣次數之前就擋下。 */
  requireAvailable(userId: string): void {
    const claudeText = this.provider.claudeText;
    if (!this.provider.descriptor.configured || (claudeText && !claudeText.allows(userId))) {
      throw new AppException(
        HttpStatus.SERVICE_UNAVAILABLE,
        ErrorCode.AI_NOT_CONFIGURED,
        'AI is not configured.',
      );
    }
  }

  requireActive(context: LlmRequestContext): void {
    if (context.signal.aborted || Date.now() >= context.deadlineAtMs) throw aiUnavailable();
  }

  /** 每本帳本最近一次用的帳戶，作為沒提帳戶時的預設值。 */
  async loadDefaults(userId: string, ledgerIds: string[]): Promise<Map<string, string | null>> {
    return new Map(
      await Promise.all(
        ledgerIds.map(async (ledgerId) => {
          const result = await this.users.getRecordDefaults(userId, ledgerId);
          return [ledgerId, result.accountId] as const;
        }),
      ),
    );
  }

  /** 訂閱服務先取得名額才扣次數；忙碌時不扣。 */
  async run<T>(
    userId: string,
    plan: AiCallPlan<T>,
    context?: LlmRequestContext,
    clientSignal?: AbortSignal,
  ): Promise<T> {
    const claudeText = this.provider.claudeText;
    if (!context || !claudeText) return this.complete(userId, plan);
    this.requireActive(context);
    const slot = await claudeText.acquire(context);
    if (!slot) throw aiUnavailable();
    try {
      const result = await this.complete(userId, plan, {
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

  private async complete<T>(
    userId: string,
    plan: AiCallPlan<T>,
    claude?: { context: LlmRequestContext; slot: LlmReservation; clientSignal?: AbortSignal },
  ): Promise<T> {
    const { catalog, user } = plan;
    const promptBytes =
      Buffer.byteLength(catalog.system) +
      Buffer.byteLength(JSON.stringify(plan.schema)) +
      Buffer.byteLength(user);
    const counts = `ledgers=${catalog.ledgers.size} categories=${catalog.categories.size} accounts=${catalog.accounts.size} promptBytes=${promptBytes}`;
    const identity = `provider=${this.provider.descriptor.provider} model=${this.provider.descriptor.model ?? 'none'}`;
    let day: string;
    const context = claude?.context;
    if (claude) {
      this.requireActive(claude.context);
      if (!claude.slot.hasTime()) throw aiUnavailable();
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
    let label: string | undefined;
    let httpStatus: number | null = null;
    try {
      const request = {
        system: catalog.system,
        user,
        schema: plan.schema,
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
      // 使用者離線後仍記錄已收到的用量，最後由下方的紀錄標記為中斷。
      if (claude?.clientSignal?.aborted) throw aiUnavailable();
      if (response.refused || response.truncated) {
        outcome = response.refused ? 'refusal' : 'truncated';
        label = plan.label?.(plan.empty);
        return plan.empty;
      }
      const interpreted = plan.interpret(response.content);
      ({ outcome, drafts } = interpreted);
      label = plan.label?.(interpreted.result);
      return interpreted.result;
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
        label = undefined;
      }
      this.usageLogger.log(
        `outcome=${outcome} ${identity} durationMs=${durationMs} promptTokens=${usage?.promptTokens ?? 'unknown'} completionTokens=${usage?.completionTokens ?? 'unknown'} drafts=${drafts} ${counts}${httpStatus === null ? '' : ` httpStatus=${httpStatus}`} tokenMs=${timings?.tokenMs ?? 'unknown'} headersMs=${timings?.headersMs ?? 'unknown'} bodyMs=${timings?.bodyMs ?? 'unknown'} reasoningTokens=${usage?.reasoningTokens ?? 'unknown'}${label ? ` kind=${label}` : ''}`,
      );
    }
  }
}
