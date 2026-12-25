import { Injectable } from '@nestjs/common';
import type { AssistantTurnRequest, AssistantTurnResponse } from '@ledger/shared';
import { requireLedgerAccess } from '../ledgers/require-ledger-access';
import { PrismaService } from '../prisma/prisma.service';
import { loadAssistantCatalog } from './ai-assistant-catalog';
import { interpretAssistantTurn } from './ai-assistant-validation';
import { AI_ASSISTANT_WIRE_JSON_SCHEMA } from './ai-assistant-wire-format';
import { matchFixedPhrase } from './ai-fixed-phrases';
import { AiService } from './ai.service';
import type { LlmRequestContext } from './llm-provider';

/**
 * 判斷 1 句話要做哪一件事（4e 決策 557～574）。只回判斷結果，不寫任何帳務或匯入資料。
 *
 * 順序固定（決策 572）：帳本權限 → 固定說法 → AI 設定與名單 → 讀清單 → 名額 → 扣次數 → 呼叫。
 * 限流與格式在進到這裡之前已由 guard 與 ValidationPipe 處理。
 */
@Injectable()
export class AssistantTurnService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ai: AiService,
  ) {}

  turn(
    userId: string,
    dto: AssistantTurnRequest,
    context?: LlmRequestContext,
  ): Promise<AssistantTurnResponse> {
    return this.ai.withDeadline(context, (active, clientSignal) =>
      this.judge(userId, dto, active, clientSignal),
    );
  }

  private async judge(
    userId: string,
    dto: AssistantTurnRequest,
    context?: LlmRequestContext,
    clientSignal?: AbortSignal,
  ): Promise<AssistantTurnResponse> {
    // 檢視者與封存帳本可以查詢，所以這裡只要求看得到；寫入權限在輸出檢查逐筆判斷。
    await requireLedgerAccess(this.prisma, userId, dto.ledgerId, 'VIEWER', true);
    const action = matchFixedPhrase(dto.text);
    if (action) return { kind: 'ENTRY_ACTION', action };
    this.ai.requireAvailable(userId);
    if (context) this.ai.requireActive(context);
    const catalog = await loadAssistantCatalog(
      this.prisma,
      userId,
      dto.ledgerId,
      dto.today,
      dto.previousQuery,
    );
    const defaults = await this.ai.loadDefaults(
      userId,
      [...catalog.ledgers.values()].filter((ledger) => ledger.writable).map((ledger) => ledger.id),
    );
    const sentence = dto.text.trim();
    return this.ai.run<AssistantTurnResponse>(
      userId,
      {
        catalog,
        user: sentence,
        schema: AI_ASSISTANT_WIRE_JSON_SCHEMA,
        empty: { kind: 'UNCLEAR' },
        interpret: (content) => {
          const { response, outcome } = interpretAssistantTurn(
            content,
            catalog,
            defaults,
            dto.today,
            sentence,
          );
          const drafts = response.kind === 'DRAFTS' ? response.drafts.length : 0;
          return { result: response, outcome, drafts };
        },
        label: (response) => response.kind,
      },
      context,
      clientSignal,
    );
  }
}
