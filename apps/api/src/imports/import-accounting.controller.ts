/** 正式帳務路由只從已驗證的登入紀錄取得操作者。 */
import { ImportAvailabilityGuard, ImportHistoryRoute } from './import-availability.guard';
import { ImportBodyParser } from './import-body-parser';
import {
  applyDecorators,
  Body,
  Catch,
  Controller,
  Get,
  Header,
  HttpCode,
  Param,
  Post,
  Query,
  UseFilters,
  UseGuards,
  UsePipes,
  ValidationPipe,
  type ArgumentsHost,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiHeader,
  ApiResponse,
  ApiTags,
  type ApiResponseSchemaHost,
} from '@nestjs/swagger';
import { IDEMPOTENCY_KEY_HEADER, type JwtPayload } from '@ledger/shared';
import type { Response } from 'express';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { RequireLedgerRole } from '../common/decorators/require-ledger-role.decorator';
import { AllExceptionsFilter } from '../common/filters/all-exceptions.filter';
import { IdempotencyKeyHeader } from '../idempotency/idempotency-key-header.decorator';
import { parseIdempotencyKey } from '../idempotency/idempotency.service';
import { LedgerAccessGuard } from '../ledgers/guards/ledger-access.guard';
import {
  ImportAccountingConfirmationParams,
  ImportAccountingPostDto,
  ImportAccountingReviewDto,
  ImportAccountingSourceParams,
  ImportAccountingUndoDto,
  ImportAccountingUndoParams,
  ImportAccountingUndoPreviewDto,
} from './import-accounting.dto';
import {
  importAccountingErrorSchema,
  importConfirmationDetailSchema,
  importConfirmationPageSchema,
  importConfirmationPreviewSchema,
  importConfirmationResultSchema,
  importSourcesSchema,
  importUndoPreviewSchema,
  importUndoResultSchema,
} from './import-accounting.responses';
import { ImportAccountingService } from './import-accounting.service';
import { ImportHistoryService } from './import-history.service';
import { ImportPostingService } from './import-posting.service';
import { ImportBatchParams, ImportLedgerParams, ImportPagination } from './import-staging.dto';
import type { BatchScope } from './import-staging.types';
import { ImportUndoService } from './import-undo.service';

const cacheControl = { 'Cache-Control': { schema: { type: 'string', enum: ['no-store'] } } };

/** 守衛失敗時也禁止快取，錯誤內容由全站的例外處理器產生。 */
@Catch()
class ImportAccountingExceptionsFilter extends AllExceptionsFilter {
  override catch(error: unknown, host: ArgumentsHost): void {
    host.switchToHttp().getResponse<Response>().setHeader('Cache-Control', 'no-store');
    super.catch(error, host);
  }
}

function AccountingRoutes(): ClassDecorator {
  return applyDecorators(
    ApiTags('Import accounting'),
    ApiBearerAuth('jwt'),
    // AuthModule 的全域 JWT 守衛先驗證登入紀錄。帳本守衛接著驗證目前角色。
    UseGuards(ImportAvailabilityGuard, LedgerAccessGuard, ImportBodyParser),
    RequireLedgerRole('EDITOR'),
    UseFilters(ImportAccountingExceptionsFilter),
    UsePipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        forbidUnknownValues: true,
        transform: true,
      }),
    ),
    ...[
      [400, '請求格式錯誤或未確認'],
      [401, '需要有效登入'],
      [403, '需要帳本編輯權限'],
      [404, '查無可存取的匯入資料'],
      [409, '版本、防重鍵或帳本狀態衝突'],
      [503, '匯入暫存暫時無法使用'],
    ].map(([status, description]) =>
      ApiResponse({
        status: Number(status),
        description: String(description),
        schema: importAccountingErrorSchema,
        headers: cacheControl,
      }),
    ),
  );
}

function AccountingResponse(
  schema: ApiResponseSchemaHost['schema'],
  status = 200,
): MethodDecorator {
  return applyDecorators(
    HttpCode(status),
    Header('Cache-Control', 'no-store'),
    ApiResponse({ status, schema, headers: cacheControl }),
  );
}

function RequireRequestKey(): MethodDecorator {
  return ApiHeader({
    name: IDEMPOTENCY_KEY_HEADER,
    required: true,
    schema: { type: 'string', format: 'uuid' },
  });
}

function batchScope(params: ImportBatchParams, user: JwtPayload): BatchScope {
  return { ledgerId: params.ledgerId, batchId: params.id, uploaderId: user.sub };
}

/** 正式歷史可在暫存清除後由帳本查回。 */
@AccountingRoutes()
@Controller('ledgers/:ledgerId')
export class ImportAccountingLedgerController {
  constructor(
    private readonly accounting: ImportAccountingService,
    private readonly history: ImportHistoryService,
  ) {}

  @ImportHistoryRoute()
  @Get('import-confirmations')
  @AccountingResponse(importConfirmationPageSchema)
  list(
    @CurrentUser() user: JwtPayload,
    @Param() params: ImportLedgerParams,
    @Query() query: ImportPagination,
  ) {
    return this.accounting.list(
      user.sub,
      params.ledgerId,
      Number(query.page ?? 1),
      Number(query.limit ?? 20),
    );
  }

  @ImportHistoryRoute()
  @Get('transactions/:transactionId/import-sources')
  @AccountingResponse(importSourcesSchema)
  sources(@CurrentUser() user: JwtPayload, @Param() params: ImportAccountingSourceParams) {
    return this.history.sources(user.sub, params.ledgerId, params.transactionId);
  }
}

/** 預覽和正式執行分離。正式執行由核心在提交時重驗權限和版本。 */
@AccountingRoutes()
@Controller('ledgers/:ledgerId/import-batches/:id')
export class ImportAccountingBatchController {
  constructor(
    private readonly accounting: ImportAccountingService,
    private readonly posting: ImportPostingService,
    private readonly history: ImportHistoryService,
    private readonly undo: ImportUndoService,
  ) {}

  @Post('confirmation-previews')
  @AccountingResponse(importConfirmationPreviewSchema)
  preview(
    @CurrentUser() user: JwtPayload,
    @Param() params: ImportBatchParams,
    @Body() review: ImportAccountingReviewDto,
  ) {
    return this.accounting.preview(user.sub, batchScope(params, user), review);
  }

  @Post('confirmations')
  @AccountingResponse(importConfirmationResultSchema, 201)
  @RequireRequestKey()
  confirm(
    @CurrentUser() user: JwtPayload,
    @Param() params: ImportBatchParams,
    @Body() command: ImportAccountingPostDto,
    @IdempotencyKeyHeader() rawKey: string | string[] | undefined,
  ) {
    return this.posting.confirm(user.sub, batchScope(params, user), {
      ...command,
      key: parseIdempotencyKey(rawKey),
    });
  }

  @ImportHistoryRoute()
  @Get('confirmations/:confirmationId')
  @AccountingResponse(importConfirmationDetailSchema)
  confirmation(
    @CurrentUser() user: JwtPayload,
    @Param() params: ImportAccountingConfirmationParams,
  ) {
    return this.history.confirmation(user.sub, batchScope(params, user), params.confirmationId);
  }

  @ImportHistoryRoute()
  @Post('undo-previews')
  @AccountingResponse(importUndoPreviewSchema)
  undoPreview(
    @CurrentUser() user: JwtPayload,
    @Param() params: ImportBatchParams,
    @Body() input: ImportAccountingUndoPreviewDto,
  ) {
    return this.undo.preview(
      user.sub,
      batchScope(params, user),
      input.confirmationId,
      input.groupIds,
    );
  }

  @ImportHistoryRoute()
  @Post('undos')
  @AccountingResponse(importUndoResultSchema, 201)
  @RequireRequestKey()
  executeUndo(
    @CurrentUser() user: JwtPayload,
    @Param() params: ImportBatchParams,
    @Body() command: ImportAccountingUndoDto,
    @IdempotencyKeyHeader() rawKey: string | string[] | undefined,
  ) {
    return this.undo.execute(user.sub, batchScope(params, user), {
      ...command,
      key: parseIdempotencyKey(rawKey),
    });
  }

  @ImportHistoryRoute()
  @Get('undos/:undoId')
  @AccountingResponse(importUndoResultSchema)
  undoResult(@CurrentUser() user: JwtPayload, @Param() params: ImportAccountingUndoParams) {
    return this.undo.result(user.sub, batchScope(params, user), params.undoId);
  }
}
