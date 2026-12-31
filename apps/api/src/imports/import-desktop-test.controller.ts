/** 桌機測試入口。身分取自守衛，不接受要求方指定批次擁有者。 */
import { Body, Controller, Header, HttpCode, Param, Post, UseGuards } from '@nestjs/common';
import { ApiExtraModels, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import type { JwtPayload } from '@ledger/shared';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { RequireLedgerRole } from '../common/decorators/require-ledger-role.decorator';
import { AppException } from '../common/exceptions/app.exception';
import { LedgerAccessGuard } from '../ledgers/guards/ledger-access.guard';
import { ImportBatchParams } from './import-staging.dto';
import { DesktopReviewBody, desktopCommand } from './import-desktop-test.dto';
import { ImportDesktopTestService } from './import-desktop-test.service';
import {
  CorrectRowActionDto,
  MatchingActionDto,
  ReceiptActionDto,
  ReceiptDetailsActionDto,
  ReceiptItemDto,
  ReceiptAdjustmentDto,
  SetTypeActionDto,
  SkipActionDto,
  transferActionModels,
} from './import-intake.dto';
import { reviewResponse } from './import-intake.responses';

/** 由測試模組明確開啟。 */
@ApiTags('Desktop import review (offline test)')
@ApiExtraModels(
  SetTypeActionDto,
  SkipActionDto,
  ...transferActionModels,
  ReceiptDetailsActionDto,
  ReceiptActionDto,
  ReceiptItemDto,
  ReceiptAdjustmentDto,
  CorrectRowActionDto,
  MatchingActionDto,
)
@UseGuards(JwtAuthGuard, LedgerAccessGuard)
@RequireLedgerRole('EDITOR')
@Controller('ledgers/:ledgerId/import-batches/:id/desktop-review')
export class ImportDesktopTestController {
  constructor(private readonly desktop: ImportDesktopTestService) {}

  @Post()
  @HttpCode(200)
  @ApiOkResponse({
    schema: { anyOf: [reviewResponse, { type: 'object', additionalProperties: true }] },
  })
  @Header('Cache-Control', 'private, no-store')
  operate(
    @Param() params: ImportBatchParams,
    @CurrentUser() user: JwtPayload,
    @Body() body: DesktopReviewBody,
  ) {
    const parsed = desktopCommand.safeParse(body.command);
    if (!parsed.success) throw new AppException(400, 'VALIDATION_FAILED', '匯入測試操作格式錯誤');
    return this.desktop.operate(
      { ledgerId: params.ledgerId, uploaderId: user.sub, batchId: params.id },
      parsed.data,
    );
  }
}
