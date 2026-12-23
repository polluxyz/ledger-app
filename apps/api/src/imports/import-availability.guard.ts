/** 匯入暫存端點驗證登入後才檢查開放狀態，且在讀取請求內容之前執行。 */
import { Injectable, SetMetadata, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { ErrorCode, type JwtPayload } from '@ledger/shared';
import type { Request } from 'express';
import { AppException } from '../common/exceptions/app.exception';
import { ImportStagingService } from './import-staging.service';

const historyRoute = Symbol('import-history-route');
export const ImportHistoryRoute = () => SetMetadata(historyRoute, true);

@Injectable()
export class ImportAvailabilityGuard implements CanActivate {
  constructor(private readonly staging: ImportStagingService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (Reflect.getMetadata(historyRoute, context.getHandler())) return true;
    const { user } = context.switchToHttp().getRequest<Request & { user: JwtPayload }>();
    if (user && (await this.staging.allows(user.sub))) return true;
    throw new AppException(403, ErrorCode.IMPORT_NOT_OPEN, '匯入尚未開放');
  }
}
