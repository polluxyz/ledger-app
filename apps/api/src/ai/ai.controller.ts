import { Body, Controller, HttpCode, Post, Req, Res, UseGuards } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiExtraModels,
  ApiOkResponse,
  ApiResponse,
  ApiTags,
  getSchemaPath,
} from '@nestjs/swagger';
import type { AssistantTurnResponse, JwtPayload, ParseTransactionResponse } from '@ledger/shared';
import type { Request, Response } from 'express';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { AiService } from './ai.service';
import { AiUserThrottleGuard } from './ai-user-throttle.guard';
import { ParseTransactionResponseDto } from './dto/parse-transaction-response.dto';
import { ParseTransactionDto } from './dto/parse-transaction.dto';
import { aiRequestDeadline } from './ai-request-context';
import { AssistantTurnService } from './assistant-turn.service';
import { ASSISTANT_TURN_RESPONSE_DTOS } from './dto/assistant-turn-response.dto';
import { AssistantTurnDto } from './dto/assistant-turn.dto';
import type { LlmRequestContext } from './llm-provider';

const RATE_LIMIT_DESCRIPTION =
  'AI_DAILY_LIMIT: personal daily quota exhausted; TOO_MANY_REQUESTS: minute rate limit shared by both AI endpoints.';
const UNAVAILABLE_DESCRIPTION =
  'AI_UNAVAILABLE: global daily quota exhausted or provider unavailable; AI_NOT_CONFIGURED: provider not configured or user not allowed; AI_SUBSCRIPTION_LIMIT: Claude subscription quota exhausted.';

/** 使用者中途離線時通知下游停止；監聽器用完就移除。 */
async function withClientSignal<T>(
  request: Request,
  response: Response,
  work: (context: LlmRequestContext) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const disconnect = () => controller.abort();
  response.once('close', disconnect);
  if (response.destroyed) disconnect();
  try {
    return await work({
      deadlineAtMs: aiRequestDeadline(request),
      signal: controller.signal,
    });
  } finally {
    response.off('close', disconnect);
  }
}

/** HTTP 邊界只接收 DTO，帳本授權、判斷與草稿解析由 service 處理。 */
@ApiTags('ai')
@ApiBearerAuth()
@Controller('ai')
export class AiController {
  constructor(
    private readonly ai: AiService,
    private readonly assistant: AssistantTurnService,
  ) {}

  @Post('parse-transaction')
  @HttpCode(200)
  @UseGuards(AiUserThrottleGuard)
  @ApiOkResponse({
    type: ParseTransactionResponseDto,
    description: 'Transaction drafts only; usage is recorded, transactions are not written.',
  })
  @ApiResponse({ status: 429, description: RATE_LIMIT_DESCRIPTION })
  @ApiResponse({ status: 503, description: UNAVAILABLE_DESCRIPTION })
  parseTransaction(
    @CurrentUser() user: JwtPayload,
    @Body() dto: ParseTransactionDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<ParseTransactionResponse> {
    return withClientSignal(request, response, (context) =>
      this.ai.parseTransaction(user.sub, dto, context),
    );
  }

  @Post('assistant-turns')
  @HttpCode(200)
  @UseGuards(AiUserThrottleGuard)
  @ApiExtraModels(...ASSISTANT_TURN_RESPONSE_DTOS)
  @ApiOkResponse({
    schema: { oneOf: ASSISTANT_TURN_RESPONSE_DTOS.map((dto) => ({ $ref: getSchemaPath(dto) })) },
    description: 'What the sentence asks for. Nothing is written except AI usage counts.',
  })
  @ApiResponse({ status: 404, description: 'Ledger not found or not a member.' })
  @ApiResponse({ status: 429, description: RATE_LIMIT_DESCRIPTION })
  @ApiResponse({ status: 503, description: UNAVAILABLE_DESCRIPTION })
  assistantTurn(
    @CurrentUser() user: JwtPayload,
    @Body() dto: AssistantTurnDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<AssistantTurnResponse> {
    return withClientSignal(request, response, (context) =>
      this.assistant.turn(user.sub, dto, context),
    );
  }
}
