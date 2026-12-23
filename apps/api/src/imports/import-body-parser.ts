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

// Express 由 Nest 的 Express 轉接器提供，沿用同一套預設解析器與大小限制。
const express = createRequire(require.resolve('@nestjs/platform-express'))(
  'express',
) as typeof import('express');
const json = express.json();
const urlencoded = express.urlencoded({ extended: true });
const importPath =
  /^\/api\/ledgers\/[^/]+\/(?:import-batches|import-confirmations|transactions\/[^/]+\/import-sources)(?:\/|$)/i;

function parse(request: Request, response: Response, done: NextFunction): void {
  json(request, response, (error?: unknown) => {
    if (error) done(error);
    else urlencoded(request, response, done);
  });
}

export function installImportBodyParsers(app: INestApplication): void {
  app.use((request: Request, response: Response, next: NextFunction) => {
    if (importPath.test(request.path)) next();
    else parse(request, response, next);
  });
}

@Injectable()
export class ImportBodyParser implements CanActivate {
  async canActivate(context: ExecutionContext): Promise<boolean> {
    const http = context.switchToHttp();
    await new Promise<void>((resolve, reject) => {
      parse(http.getRequest<Request>(), http.getResponse<Response>(), (error?: unknown) => {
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
