/** 以既有 multipart 解析器將單一檔案直接串流至隔離目錄。 */
import {
  HttpException,
  Injectable,
  type CallHandler,
  type ExecutionContext,
  type NestInterceptor,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { lastValueFrom, of, type Observable } from 'rxjs';
import type { Readable } from 'node:stream';
import type { Request } from 'express';
import type { JwtPayload } from '@ledger/shared';
import { ImportStagingService, type ReceivedFile } from './import-staging.service';
import { MAX_IMPORT_BYTES } from './import-staging.types';
import { AppException } from '../common/exceptions/app.exception';

/** 驗證失敗、重送或儲存失敗時皆回收請求的工作檔。 */
@Injectable()
export class ImportStagingUploadInterceptor implements NestInterceptor {
  constructor(private readonly staging: ImportStagingService) {}

  async intercept(context: ExecutionContext, next: CallHandler): Promise<Observable<unknown>> {
    const staged = new Set<string>();
    const writes: Promise<void>[] = [];
    const parser = new (FileInterceptor('file', {
      limits: { files: 1, fields: 2, parts: 4, fileSize: MAX_IMPORT_BYTES + 1, fieldSize: 128 },
      storage: {
        _handleFile: (
          req: Request & { user: JwtPayload },
          file: { stream: Readable },
          callback: (error: Error | null, data?: ReceivedFile) => void,
        ) => {
          const scope = {
            ledgerId: String(req.params.ledgerId),
            batchId: String(req.params.id),
            uploaderId: req.user.sub,
          };
          const writing = this.staging.receive(scope, file.stream).then((data) => {
            staged.add(data.fileId);
            callback(null, data);
          }, callback);
          writes.push(writing);
        },
        _removeFile: (
          _req: Request,
          file: Partial<ReceivedFile>,
          callback: (error: Error | null) => void,
        ) => {
          const id = file.fileId;
          if (!id) {
            callback(null);
            return;
          }
          void this.staging.discard(id).then(() => {
            staged.delete(id);
            callback(null);
          }, callback);
        },
      },
    }))();
    try {
      const response = await Promise.resolve(parser.intercept(context, next)).catch(
        (error: unknown) => {
          if (error instanceof AppException) throw error;
          if (error instanceof HttpException && error.getStatus() === 413) {
            throw new AppException(413, 'IMPORT_CAPACITY', 'Import limit exceeded.');
          }
          throw new AppException(400, 'VALIDATION_FAILED', 'Invalid import upload form.');
        },
      );
      return of(await lastValueFrom(response));
    } finally {
      // 客戶端中斷時，表單解析器可能先回報錯誤，再結束檔案串流。
      await Promise.allSettled(writes);
      for (const id of staged) await this.staging.discard(id);
    }
  }
}
