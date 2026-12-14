/** S2 的 11 個測試操作。每次請求都經帳本守衛與服務層驗權。 */
import {
  applyDecorators,
  Body,
  Controller,
  Delete,
  Get,
  Header,
  Headers,
  HttpCode,
  Param,
  Post,
  Query,
  Req,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { ApiBody, ApiConsumes, ApiHeader, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { JwtPayload } from '@ledger/shared';
import type { Request } from 'express';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { RequireLedgerRole } from '../common/decorators/require-ledger-role.decorator';
import { AppException } from '../common/exceptions/app.exception';
import { IdempotencyKeyHeader } from '../idempotency/idempotency-key-header.decorator';
import { parseIdempotencyKey } from '../idempotency/idempotency.service';
import { LedgerAccessGuard } from '../ledgers/guards/ledger-access.guard';
import {
  EmptyImportBody,
  ImportBatchParams,
  ImportDocumentParams,
  ImportFilteredPagination,
  ImportLedgerParams,
  ImportPagination,
  ImportUploadBody,
  ImportUploadForm,
} from './import-staging.dto';
import { ImportStagingUploadInterceptor } from './import-staging-upload.interceptor';
import { ImportStagingService, type ReceivedFile } from './import-staging.service';
import {
  batchDetail,
  batchSummary,
  documentProgress,
  importErrorResponse,
  paginated,
  proposal,
  queuedDocument,
  sourceRow,
  transactionDraft,
  uploadedDocument,
} from './import-staging.responses';

type RawHeader = string | string[] | undefined;

function version(raw: RawHeader): number {
  if (typeof raw === 'string' && /^[1-9][0-9]*$/.test(raw) && Number.isSafeInteger(Number(raw))) {
    return Number(raw);
  }
  throw new AppException(400, 'VALIDATION_FAILED', 'A single positive import version is required.');
}

function omitVersion(raw: RawHeader): void {
  if (raw !== undefined)
    throw new AppException(400, 'VALIDATION_FAILED', 'Unexpected import version.');
}

function writeHeaders(batch = true, document: 'required' | 'optional' | 'none' = 'none') {
  return applyDecorators(
    ApiHeader({
      name: 'Idempotency-Key',
      required: true,
      schema: { type: 'string', format: 'uuid' },
    }),
    ...(batch
      ? [
          ApiHeader({
            name: 'Import-Batch-Version',
            required: true,
            schema: { type: 'integer', minimum: 1 },
          }),
        ]
      : []),
    ...(document !== 'none'
      ? [
          ApiHeader({
            name: 'Import-Document-Version',
            required: document === 'required',
            schema: { type: 'integer', minimum: 1 },
          }),
        ]
      : []),
  );
}

function owner(params: ImportLedgerParams, user: JwtPayload) {
  return { ledgerId: params.ledgerId, uploaderId: user.sub };
}

function batch(params: ImportBatchParams, user: JwtPayload) {
  return { ...owner(params, user), batchId: params.id };
}

function document(params: ImportDocumentParams, user: JwtPayload) {
  return { ...batch(params, user), documentId: params.documentId };
}

function paging(input: ImportFilteredPagination) {
  return { page: Number(input.page ?? 1), limit: Number(input.limit ?? 20), status: input.status };
}

@ApiTags('Import staging (offline test)')
@UseGuards(JwtAuthGuard, LedgerAccessGuard)
@RequireLedgerRole('EDITOR')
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
  description: 'Version, request key, original file or ledger state conflict',
  schema: importErrorResponse,
})
@ApiResponse({
  status: 503,
  description: 'Import storage unavailable',
  schema: importErrorResponse,
})
@Controller('ledgers/:ledgerId/import-batches')
export class ImportStagingController {
  constructor(private readonly staging: ImportStagingService) {}

  @Post()
  @writeHeaders(false)
  @ApiResponse({ status: 201, description: 'Batch summary', schema: batchSummary })
  create(
    @Param() params: ImportLedgerParams,
    @CurrentUser() user: JwtPayload,
    @Req() request: Request,
    @Body() _body: EmptyImportBody,
    @IdempotencyKeyHeader() rawKey: RawHeader,
    @Headers('import-batch-version') batchVersion: RawHeader,
    @Headers('import-document-version') docVersion: RawHeader,
  ) {
    const body: unknown = request.body;
    if (
      body === null ||
      typeof body !== 'object' ||
      Array.isArray(body) ||
      Object.keys(body).length
    ) {
      throw new AppException(400, 'VALIDATION_FAILED', 'An empty object is required.');
    }
    omitVersion(batchVersion);
    omitVersion(docVersion);
    return this.staging.mutate(
      { action: 'create', scope: owner(params, user) },
      parseIdempotencyKey(rawKey),
    );
  }

  @Get()
  @Header('Cache-Control', 'private, no-store')
  @ApiResponse({
    status: 200,
    description: 'Batch summaries with pagination',
    schema: paginated(batchSummary, false),
  })
  list(
    @Param() params: ImportLedgerParams,
    @CurrentUser() user: JwtPayload,
    @Query() query: ImportPagination,
  ) {
    return this.staging.batches(owner(params, user), paging(query));
  }

  @Get(':id')
  @Header('Cache-Control', 'private, no-store')
  @ApiResponse({
    status: 200,
    description: 'Batch summary, counts and draft expiration',
    schema: batchDetail,
  })
  read(@Param() params: ImportBatchParams, @CurrentUser() user: JwtPayload) {
    return this.staging.batch(batch(params, user));
  }

  @Delete(':id')
  @HttpCode(204)
  @writeHeaders()
  @ApiResponse({ status: 204, description: 'Batch staging removed' })
  remove(
    @Param() params: ImportBatchParams,
    @CurrentUser() user: JwtPayload,
    @Body() _body: EmptyImportBody,
    @IdempotencyKeyHeader() rawKey: RawHeader,
    @Headers('import-batch-version') rawVersion: RawHeader,
  ) {
    return this.staging.mutate(
      { action: 'removeBatch', scope: batch(params, user), version: version(rawVersion) },
      parseIdempotencyKey(rawKey),
    );
  }

  @Post(':id/documents')
  @UseInterceptors(ImportStagingUploadInterceptor)
  @writeHeaders(true, 'optional')
  @ApiConsumes('multipart/form-data')
  @ApiBody({ type: ImportUploadForm })
  @ApiResponse({
    status: 201,
    description: 'Queued document and batch version',
    schema: uploadedDocument,
  })
  @ApiResponse({
    status: 413,
    description: 'Upload size limit exceeded',
    schema: importErrorResponse,
  })
  upload(
    @Param() params: ImportBatchParams,
    @CurrentUser() user: JwtPayload,
    @Body() body: ImportUploadBody,
    @UploadedFile() file: ReceivedFile | undefined,
    @IdempotencyKeyHeader() rawKey: RawHeader,
    @Headers('import-batch-version') rawVersion: RawHeader,
    @Headers('import-document-version') rawDocumentVersion: RawHeader,
  ) {
    if (!file) throw new AppException(400, 'VALIDATION_FAILED', 'A single file is required.');
    const replacement = body.documentId
      ? { id: body.documentId, version: version(rawDocumentVersion) }
      : undefined;
    if (!replacement) omitVersion(rawDocumentVersion);
    return this.staging.upload(
      batch(params, user),
      version(rawVersion),
      body.sourceType,
      file,
      parseIdempotencyKey(rawKey),
      replacement,
    );
  }

  @Get(':id/documents')
  @Header('Cache-Control', 'private, no-store')
  @ApiResponse({
    status: 200,
    description: 'Document progress with pagination',
    schema: paginated(documentProgress),
  })
  documents(
    @Param() params: ImportBatchParams,
    @CurrentUser() user: JwtPayload,
    @Query() query: ImportFilteredPagination,
  ) {
    return this.staging.collection(batch(params, user), 'documents', paging(query));
  }

  @Post(':id/documents/:documentId/retries')
  @HttpCode(202)
  @writeHeaders(true, 'required')
  @ApiResponse({ status: 202, description: 'Document queued for retry', schema: queuedDocument })
  retry(
    @Param() params: ImportDocumentParams,
    @CurrentUser() user: JwtPayload,
    @Body() _body: EmptyImportBody,
    @IdempotencyKeyHeader() rawKey: RawHeader,
    @Headers('import-batch-version') rawVersion: RawHeader,
    @Headers('import-document-version') rawDocumentVersion: RawHeader,
  ) {
    return this.staging.mutate(
      {
        action: 'retry',
        scope: document(params, user),
        version: version(rawVersion),
        documentVersion: version(rawDocumentVersion),
      },
      parseIdempotencyKey(rawKey),
    );
  }

  @Delete(':id/documents/:documentId')
  @HttpCode(204)
  @writeHeaders(true, 'required')
  @ApiResponse({ status: 204, description: 'Document cancelled and staging removed' })
  cancel(
    @Param() params: ImportDocumentParams,
    @CurrentUser() user: JwtPayload,
    @Body() _body: EmptyImportBody,
    @IdempotencyKeyHeader() rawKey: RawHeader,
    @Headers('import-batch-version') rawVersion: RawHeader,
    @Headers('import-document-version') rawDocumentVersion: RawHeader,
  ) {
    return this.staging.mutate(
      {
        action: 'cancel',
        scope: document(params, user),
        version: version(rawVersion),
        documentVersion: version(rawDocumentVersion),
      },
      parseIdempotencyKey(rawKey),
    );
  }

  @Get(':id/source-rows')
  @Header('Cache-Control', 'private, no-store')
  @ApiResponse({
    status: 200,
    description: 'Source rows and positions with pagination',
    schema: paginated(sourceRow),
  })
  rows(
    @Param() params: ImportBatchParams,
    @CurrentUser() user: JwtPayload,
    @Query() query: ImportFilteredPagination,
  ) {
    return this.staging.collection(batch(params, user), 'source-rows', paging(query));
  }

  @Get(':id/drafts')
  @Header('Cache-Control', 'private, no-store')
  @ApiResponse({
    status: 200,
    description: 'Transaction drafts with pagination',
    schema: paginated(transactionDraft),
  })
  drafts(
    @Param() params: ImportBatchParams,
    @CurrentUser() user: JwtPayload,
    @Query() query: ImportFilteredPagination,
  ) {
    return this.staging.collection(batch(params, user), 'drafts', paging(query));
  }

  @Get(':id/proposals')
  @Header('Cache-Control', 'private, no-store')
  @ApiResponse({
    status: 200,
    description: 'Matching proposals with pagination',
    schema: paginated(proposal),
  })
  proposals(
    @Param() params: ImportBatchParams,
    @CurrentUser() user: JwtPayload,
    @Query() query: ImportFilteredPagination,
  ) {
    return this.staging.collection(batch(params, user), 'proposals', paging(query));
  }
}
