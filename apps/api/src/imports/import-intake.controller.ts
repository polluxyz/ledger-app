/** 正式文件預覽與審核路由。上傳者只取自已驗證的登入紀錄。 */
import { ImportAvailabilityGuard } from './import-availability.guard';
import { ImportBodyParser } from './import-body-parser';
import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  UseFilters,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { ApiBearerAuth, ApiExtraModels, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { JwtPayload } from '@ledger/shared';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { RequireLedgerRole } from '../common/decorators/require-ledger-role.decorator';
import { AppException } from '../common/exceptions/app.exception';
import { LedgerAccessGuard } from '../ledgers/guards/ledger-access.guard';
import {
  ImportIntakeCacheInterceptor,
  ImportIntakeExceptionsFilter,
} from './import-intake-cache.interceptor';
import {
  AccountProposalDto,
  ApplyColumnsDto,
  CategoryProposalDto,
  ColumnMutationDto,
  ColumnsQueryDto,
  ConsentDto,
  CorrectRowActionDto,
  DecisionDto,
  DeferChoiceDto,
  EditActionDto,
  ExistingChoiceDto,
  MatchingDto,
  MatchingQueryDto,
  PageCheckDto,
  PageMaskDto,
  PageReplaceDto,
  PageQueryDto,
  PageSelectionDto,
  ProposalChoiceDto,
  ReceiptActionDto,
  ReceiptDetailsActionDto,
  RedactionsDto,
  ReviewActionDto,
  SetTypeActionDto,
  ReviewQueryDto,
  RowSelectionDto,
  ScopeSelectionDto,
  SelectionDto,
  SkipActionDto,
  SuggestColumnsDto,
  transferActionModels,
} from './import-intake.dto';
import {
  columnsResponse,
  consentResponse,
  matchingResponse,
  pageResponse,
  publishedResponse,
  reviewResponse,
} from './import-intake.responses';
import { ImportIntakeService } from './import-intake.service';
import { ImportBatchParams, ImportDocumentParams } from './import-staging.dto';
import { importErrorResponse } from './import-staging.responses';
import { ImportThrottle } from './import-user-throttle.guard';

function batch(params: ImportBatchParams, user: JwtPayload) {
  return { ledgerId: params.ledgerId, uploaderId: user.sub, batchId: params.id };
}

function document(params: ImportDocumentParams, user: JwtPayload) {
  return { ...batch(params, user), documentId: params.documentId };
}

function reviewScope(input: ReviewQueryDto) {
  return {
    filter: input.filter ?? 'all',
    documentId: input.documentId ?? '',
    page: Number(input.page ?? 1),
  };
}

@ApiTags('Import intake')
@ApiBearerAuth('jwt')
@UseGuards(JwtAuthGuard, ImportAvailabilityGuard, LedgerAccessGuard, ImportBodyParser)
@RequireLedgerRole('EDITOR')
@UseInterceptors(ImportIntakeCacheInterceptor)
@UseFilters(ImportIntakeExceptionsFilter)
@ApiExtraModels(
  EditActionDto,
  SkipActionDto,
  ReviewActionDto,
  SetTypeActionDto,
  ...transferActionModels,
  ReceiptActionDto,
  ReceiptDetailsActionDto,
  CorrectRowActionDto,
  RowSelectionDto,
  PageSelectionDto,
  ScopeSelectionDto,
  PageCheckDto,
  PageMaskDto,
  PageReplaceDto,
  SuggestColumnsDto,
  ApplyColumnsDto,
  AccountProposalDto,
  CategoryProposalDto,
  DeferChoiceDto,
  ExistingChoiceDto,
  ProposalChoiceDto,
)
@ApiResponse({ status: 400, description: 'Invalid request', schema: importErrorResponse })
@ApiResponse({ status: 401, description: 'Authentication required', schema: importErrorResponse })
@ApiResponse({
  status: 403,
  description: 'Editor permission required',
  schema: importErrorResponse,
})
@ApiResponse({ status: 404, description: 'Import resource not found', schema: importErrorResponse })
@ApiResponse({
  status: 409,
  description: 'Stale version, source or selection',
  schema: importErrorResponse,
})
@ApiResponse({
  status: 503,
  description: 'Import storage or provider unavailable',
  schema: importErrorResponse,
})
@Controller('ledgers/:ledgerId/import-batches/:id')
export class ImportIntakeController {
  constructor(private readonly intake: ImportIntakeService) {}

  @Get('reviews')
  @ApiResponse({
    status: 200,
    description: 'Review page, selection and core ReviewVersion',
    schema: reviewResponse,
  })
  async reviews(
    @Param() params: ImportBatchParams,
    @CurrentUser() user: JwtPayload,
    @Query() query: ReviewQueryDto,
  ) {
    const scope = batch(params, user);
    return this.intake.review(
      scope,
      query.resume === 'true' ? await this.intake.resume(scope) : reviewScope(query),
    );
  }

  @Post('decisions')
  @HttpCode(200)
  @ApiResponse({ status: 200, description: 'Review page after a decision', schema: reviewResponse })
  decisions(
    @Param() params: ImportBatchParams,
    @CurrentUser() user: JwtPayload,
    @Body() body: DecisionDto,
  ) {
    return this.intake.apply(batch(params, user), body.scope, body.version, body.action);
  }

  @Post('selections')
  @HttpCode(200)
  @ApiResponse({ status: 200, description: 'Review page after selection', schema: reviewResponse })
  select(
    @Param() params: ImportBatchParams,
    @CurrentUser() user: JwtPayload,
    @Body() body: SelectionDto,
  ) {
    return this.intake.apply(batch(params, user), body.scope, body.version, body.action);
  }

  @Get('matching')
  @ApiResponse({ status: 200, description: 'Scoped matching options', schema: matchingResponse })
  matching(
    @Param() params: ImportBatchParams,
    @CurrentUser() user: JwtPayload,
    @Query() query: MatchingQueryDto,
  ) {
    return this.intake.matching(batch(params, user), reviewScope(query), query.version);
  }

  @Post('matching')
  @HttpCode(200)
  @ApiResponse({ status: 200, description: 'Review page after matching', schema: reviewResponse })
  match(
    @Param() params: ImportBatchParams,
    @CurrentUser() user: JwtPayload,
    @Body() body: MatchingDto,
  ) {
    const scope = batch(params, user);
    if (body.action && !body.selections)
      return this.intake.apply(scope, body.scope, body.version, body.action);
    if (body.selections && !body.action)
      return this.intake.applyMatching(scope, body.scope, body.version, body.selections);
    throw new AppException(400, 'VALIDATION_FAILED', '每次只能指定一種配對操作');
  }

  @Get('documents/:documentId/pages')
  @ImportThrottle('preview')
  @ApiResponse({
    status: 200,
    description: 'Rebuilt page for the approved scope',
    schema: pageResponse,
  })
  pages(
    @Param() params: ImportDocumentParams,
    @CurrentUser() user: JwtPayload,
    @Query() query: PageQueryDto,
  ) {
    return this.intake.page(document(params, user), user, Number(query.page ?? 1));
  }

  @Post('documents/:documentId/redactions')
  @ImportThrottle('redactions')
  @HttpCode(200)
  @ApiResponse({
    status: 200,
    description: 'Page with updated redaction or review status',
    schema: pageResponse,
  })
  redact(
    @Param() params: ImportDocumentParams,
    @CurrentUser() user: JwtPayload,
    @Body() body: RedactionsDto,
  ) {
    return this.intake.page(document(params, user), user, body.page, body.change);
  }

  @Post('documents/:documentId/consents')
  @ImportThrottle('consent')
  @HttpCode(200)
  @ApiResponse({ status: 200, description: 'Recognition consent result', schema: consentResponse })
  consent(
    @Param() params: ImportDocumentParams,
    @CurrentUser() user: JwtPayload,
    @Body() body: ConsentDto,
  ) {
    return this.intake.consent(document(params, user), user, body);
  }

  @Get('documents/:documentId/columns')
  @ImportThrottle('columns')
  @ApiResponse({
    status: 200,
    description: 'Local column preview and limited sharing sample',
    schema: columnsResponse,
  })
  columns(
    @Param() params: ImportDocumentParams,
    @CurrentUser() user: JwtPayload,
    @Query() query: ColumnsQueryDto,
  ) {
    return this.intake.columns(document(params, user), user, {
      sheet: query.sheet,
      headerRow: query.headerRow === undefined ? undefined : Number(query.headerRow),
    });
  }

  @Post('documents/:documentId/columns')
  @ImportThrottle('columns', true)
  @HttpCode(200)
  @ApiResponse({
    status: 200,
    description: 'Suggested or published column mapping',
    schema: { oneOf: [columnsResponse, publishedResponse] },
  })
  changeColumns(
    @Param() params: ImportDocumentParams,
    @CurrentUser() user: JwtPayload,
    @Body() body: ColumnMutationDto,
  ) {
    const scope = document(params, user);
    return body.action.kind === 'suggest'
      ? this.intake.columns(scope, user, { suggestRevision: body.action.revision })
      : this.intake.applyColumns(scope, user, body.action);
  }
}
