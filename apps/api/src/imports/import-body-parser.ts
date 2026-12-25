/** 保留一般端點的 Express 解析順序，把匯入端點的解析移到守衛之後。 */
import { createRequire } from 'node:module';
import {
  HttpException,
  Injectable,
  type CanActivate,
  type ExecutionContext,
  type INestApplication,
} from '@nestjs/common';
import type { Request, Response, NextFunction } from 'express';

// Express 由 Nest 的 Express 轉接器提供，沿用同一套解析器。
const express = createRequire(require.resolve('@nestjs/platform-express'))(
  'express',
) as typeof import('express');
// 匯入一批最多 2,000 列。撤銷要逐組送回識別碼與版本，2,000 組約 344 KB。
// 這會超過 Express 預設的 100 KB，因此只放寬匯入端點的 JSON。
const importJsonLimitBytes = 1024 * 1024;
const json = express.json();
const importJson = express.json({ limit: importJsonLimitBytes });
const urlencoded = express.urlencoded({ extended: true });
const importPath =
  /^\/api\/ledgers\/[^/]+\/(?:import-batches|import-confirmations|transactions\/[^/]+\/import-sources)(?:\/|$)/i;

function parse(
  parseJson: typeof json,
  request: Request,
  response: Response,
  done: NextFunction,
): void {
  parseJson(request, response, (error?: unknown) => {
    if (error) done(error);
    else urlencoded(request, response, done);
  });
}

export function installImportBodyParsers(app: INestApplication): void {
  app.use((request: Request, response: Response, next: NextFunction) => {
    if (importPath.test(request.path)) next();
    else parse(json, request, response, next);
  });
}

@Injectable()
export class ImportBodyParser implements CanActivate {
  async canActivate(context: ExecutionContext): Promise<boolean> {
    const http = context.switchToHttp();
    await new Promise<void>((resolve, reject) => {
      const request = http.getRequest<Request>();
      parse(importJson, request, http.getResponse<Response>(), (error?: unknown) => {
        if (error) {
          const status =
            typeof error === 'object' && 'status' in error && typeof error.status === 'number'
              ? error.status
              : 400;
          reject(new HttpException('Invalid import request body.', status));
        } else resolve();
      });
    });
    return true;
  }
}
