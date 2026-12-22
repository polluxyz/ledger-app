/** 匯入操作以已驗證的使用者和操作種類獨立計數。 */
import {
  applyDecorators,
  Injectable,
  Optional,
  UnauthorizedException,
  UseGuards,
  SetMetadata,
  type ExecutionContext,
  type OnModuleDestroy,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import {
  InjectThrottlerOptions,
  InjectThrottlerStorage,
  Throttle,
  ThrottlerGuard,
  ThrottlerStorageService,
  type ThrottlerModuleOptions,
  type ThrottlerStorage,
} from '@nestjs/throttler';
import type { JwtPayload } from '@ledger/shared';

const name = 'import-user';
const ttl = 60_000;
const limits = {
  upload: 30,
  retry: 20,
  consent: 20,
  columns: 20,
  preview: 60,
  redactions: 60,
} as const;
const suggestOnly = Symbol('import-throttle-suggest-only');

/** 匯入額度綁定 JWT 身分。獨立測試模組也可提供本機計數。 */
@Injectable()
export class ImportUserThrottleGuard extends ThrottlerGuard implements OnModuleDestroy {
  private readonly localStorage?: ThrottlerStorageService;

  // 沿用父類別的參數位置，避免繼承的注入設定覆蓋 Reflector。
  constructor(
    @Optional() @InjectThrottlerOptions() _options: ThrottlerModuleOptions | undefined,
    @Optional() @InjectThrottlerStorage() storage: ThrottlerStorage | undefined,
    reflector: Reflector,
  ) {
    const local = storage === undefined ? new ThrottlerStorageService() : undefined;
    super(
      {
        throttlers: [{ name, ttl, limit: limits.columns }],
        skipIf: () => process.env.NODE_ENV === 'test',
      },
      storage ?? local!,
      reflector,
    );
    this.localStorage = local;
  }

  onModuleDestroy(): void {
    this.localStorage?.onApplicationShutdown();
  }

  override async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<{ user?: JwtPayload }>();
    if (!request.user?.sub) throw new UnauthorizedException();
    return super.canActivate(context);
  }

  protected override shouldSkip(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<{ body?: { action?: { kind?: unknown } } }>();
    return Promise.resolve(
      this.reflector.get<boolean>(suggestOnly, context.getHandler()) === true &&
        request.body?.action?.kind === 'applyColumns',
    );
  }

  protected override getTracker(request: { user?: JwtPayload }): Promise<string> {
    if (!request.user?.sub) throw new UnauthorizedException();
    return Promise.resolve(request.user.sub);
  }
}

/** 讀欄位與要求建議使用同一個額度。手動套用走同一路由。 */
export function ImportThrottle(action: keyof typeof limits, onlySuggestions = false) {
  return applyDecorators(
    UseGuards(ImportUserThrottleGuard),
    SetMetadata(suggestOnly, onlySuggestions),
    Throttle({
      [name]: {
        ttl,
        limit: limits[action],
        generateKey: (_context, tracker, throttleName) =>
          JSON.stringify([throttleName, action, tracker]),
      },
    }),
  );
}
