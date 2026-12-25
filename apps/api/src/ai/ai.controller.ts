import { Body, Controller, HttpCode, Post, Req, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { JwtPayload, ParseTransactionResponse } from '@ledger/shared';
import type { Request, Response } from 'express';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { AiService } from './ai.service';
import { AiUserThrottleGuard } from './ai-user-throttle.guard';
import { ParseTransactionResponseDto } from './dto/parse-transaction-response.dto';
import { ParseTransactionDto } from './dto/parse-transaction.dto';
import { aiRequestDeadline } from './ai-request-context';

/** HTTP 邊界只接收 DTO，帳本授權與草稿解析由 service 統一處理。 */
@ApiTags('ai')
@ApiBearerAuth()
@Controller('ai')
export class AiController {
  constructor(private readonly ai: AiService) {}

  @Post('parse-transaction')
  @HttpCode(200)
  @UseGuards(AiUserThrottleGuard)
  @ApiOkResponse({
    type: ParseTransactionResponseDto,
    description: 'Transaction drafts only; usage is recorded, transactions are not written.',
  })
  @ApiResponse({
    status: 429,
    description:
      'AI_DAILY_LIMIT: personal daily quota exhausted; TOO_MANY_REQUESTS: minute rate limit.',
  })
  @ApiResponse({
    status: 503,
    description:
      'AI_UNAVAILABLE: global daily quota exhausted or provider unavailable; AI_NOT_CONFIGURED: provider not configured or user not allowed; AI_SUBSCRIPTION_LIMIT: Claude subscription quota exhausted.',
  })
  async parseTransaction(
    @CurrentUser() user: JwtPayload,
    @Body() dto: ParseTransactionDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<ParseTransactionResponse> {
    const controller = new AbortController();
    const disconnect = () => controller.abort();
    response.once('close', disconnect);
    if (response.destroyed) disconnect();
    try {
      return await this.ai.parseTransaction(user.sub, dto, {
        deadlineAtMs: aiRequestDeadline(request),
        signal: controller.signal,
      });
    } finally {
      response.off('close', disconnect);
    }
  }
}
