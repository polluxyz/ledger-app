/** 匯入內容含帳務和原檔副本，任何操作結果都禁止快取。 */
import {
  Catch,
  type ArgumentsHost,
  type CallHandler,
  type ExecutionContext,
  Injectable,
  type NestInterceptor,
} from '@nestjs/common';
import type { Response } from 'express';
import { AllExceptionsFilter } from '../common/filters/all-exceptions.filter';

/** 守衛早於攔截器執行，拒絕的匯入請求也需要禁止快取。 */
@Catch()
export class ImportIntakeExceptionsFilter extends AllExceptionsFilter {
  override catch(error: unknown, host: ArgumentsHost): void {
    host.switchToHttp().getResponse<Response>().setHeader('Cache-Control', 'private, no-store');
    super.catch(error, host);
  }
}

@Injectable()
export class ImportIntakeCacheInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler) {
    context.switchToHttp().getResponse<Response>().setHeader('Cache-Control', 'private, no-store');
    return next.handle();
  }
}
