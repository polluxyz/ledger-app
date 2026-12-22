/** 使用記憶體計數與控制器路由資訊驗證限流。 */
import type { ArgumentsHost, ExecutionContext } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { ThrottlerGuard, ThrottlerStorageService } from '@nestjs/throttler';
import { AiUserThrottleGuard } from '../ai/ai-user-throttle.guard';
import { ImportIntakeExceptionsFilter } from './import-intake-cache.interceptor';
import { ImportIntakeController } from './import-intake.controller';
import { ImportStagingController } from './import-staging.controller';
import { ImportUserThrottleGuard } from './import-user-throttle.guard';

const routes = [
  [ImportStagingController, 'upload', 30],
  [ImportStagingController, 'retry', 20],
  [ImportIntakeController, 'consent', 20],
  [ImportIntakeController, 'columns', 20],
  [ImportIntakeController, 'changeColumns', 20],
  [ImportIntakeController, 'pages', 60],
  [ImportIntakeController, 'redact', 60],
] as const;

type Controller = (typeof routes)[number][0];

function request(
  controller: Controller,
  method: string,
  sub?: string,
  action: 'suggest' | 'applyColumns' = 'suggest',
): ExecutionContext {
  const handler = Reflect.get(controller.prototype, method) as () => unknown;
  return {
    getClass: () => controller,
    getHandler: () => handler,
    switchToHttp: () => ({
      getRequest: () => ({
        user: sub ? { sub } : undefined,
        headers: {},
        ip: 'same-ip',
        body: { action: { kind: action } },
      }),
      getResponse: () => ({ header: jest.fn() }),
    }),
  } as unknown as ExecutionContext;
}

/** 從每條路由取得實際守衛，確認上限及使用者計數隔離。 */
describe('匯入使用者限流', () => {
  const previous = process.env.NODE_ENV;
  let storage: ThrottlerStorageService;
  let guard: ImportUserThrottleGuard;

  beforeEach(async () => {
    process.env.NODE_ENV = 'import-throttle-test';
    storage = new ThrottlerStorageService();
    guard = new ImportUserThrottleGuard(undefined, storage, new Reflector());
    await guard.onModuleInit();
  });

  afterEach(() => {
    process.env.NODE_ENV = previous;
    storage.onApplicationShutdown();
  });

  it.each(routes)('%p.%s 限制同一使用者每分鐘 %i 次', async (controller, method, limit) => {
    const alice = request(controller, method, 'alice');
    const bob = request(controller, method, 'bob');
    expect(Reflect.getMetadata(GUARDS_METADATA, alice.getHandler())).toContain(
      ImportUserThrottleGuard,
    );
    for (let attempt = 0; attempt < limit; attempt += 1)
      await expect(guard.canActivate(alice)).resolves.toBe(true);
    await expect(guard.canActivate(alice)).rejects.toMatchObject({ status: 429 });
    await expect(guard.canActivate(bob)).resolves.toBe(true);
  });

  it('讀欄位和模型建議共用 20 次額度，仍可手動套用', async () => {
    const read = request(ImportIntakeController, 'columns', 'alice');
    const suggest = request(ImportIntakeController, 'changeColumns', 'alice');
    for (let attempt = 0; attempt < 10; attempt += 1) {
      await expect(guard.canActivate(read)).resolves.toBe(true);
      await expect(guard.canActivate(suggest)).resolves.toBe(true);
    }
    await expect(guard.canActivate(read)).rejects.toMatchObject({ status: 429 });
    await expect(guard.canActivate(suggest)).rejects.toMatchObject({ status: 429 });
    await expect(
      guard.canActivate(request(ImportIntakeController, 'changeColumns', 'alice', 'applyColumns')),
    ).resolves.toBe(true);
    await expect(
      guard.canActivate(request(ImportIntakeController, 'consent', 'alice')),
    ).resolves.toBe(true);
  });

  it('所有守衛共用計數服務時，匯入、全站與 AI 各自計數', async () => {
    const context = request(ImportStagingController, 'retry', 'alice');
    const options = { throttlers: [{ name: 'default', ttl: 60_000, limit: 100 }] };
    const global = new ThrottlerGuard(options, storage, new Reflector());
    const ai = new AiUserThrottleGuard(options, storage, new Reflector());
    await Promise.all([global.onModuleInit(), ai.onModuleInit()]);
    for (let attempt = 0; attempt < 20; attempt += 1) await guard.canActivate(context);
    await expect(guard.canActivate(context)).rejects.toMatchObject({ status: 429 });
    await expect(global.canActivate(context)).resolves.toBe(true);
    await expect(ai.canActivate(context)).resolves.toBe(true);
  });

  it('超過額度時沿用目前的 429 錯誤格式', async () => {
    const context = request(ImportStagingController, 'retry', 'alice');
    for (let attempt = 0; attempt < 20; attempt += 1) await guard.canActivate(context);
    const response = { setHeader: jest.fn(), status: jest.fn(), json: jest.fn() };
    response.status.mockReturnValue(response);
    const host = {
      switchToHttp: () => ({ getResponse: () => response }),
    } as unknown as ArgumentsHost;
    const filter = new ImportIntakeExceptionsFilter();
    await guard.canActivate(context).catch((error: unknown) => filter.catch(error, host));
    expect(response.status).toHaveBeenCalledWith(429);
    expect(response.json).toHaveBeenCalledWith({
      statusCode: 429,
      errorCode: 'TOO_MANY_REQUESTS',
      message: 'Too many requests. Please try again later.',
    });
  });

  it('NODE_ENV=test 跳過計數，仍須提供已驗證的使用者', async () => {
    process.env.NODE_ENV = 'test';
    const context = request(ImportStagingController, 'retry', 'alice');
    const increment = jest.spyOn(storage, 'increment');
    await expect(guard.canActivate(context)).resolves.toBe(true);
    expect(increment).not.toHaveBeenCalled();
    await expect(
      guard.canActivate(request(ImportStagingController, 'retry')),
    ).rejects.toMatchObject({ status: 401 });
  });

  it('沒有全站計數服務的隔離模組仍可建立守衛', async () => {
    const module = await Test.createTestingModule({
      providers: [ImportUserThrottleGuard],
    }).compile();
    try {
      await module.init();
      const standalone = module.get(ImportUserThrottleGuard);
      await expect(
        standalone.canActivate(request(ImportStagingController, 'retry', 'alice')),
      ).resolves.toBe(true);
    } finally {
      await module.close();
    }
  });
});
