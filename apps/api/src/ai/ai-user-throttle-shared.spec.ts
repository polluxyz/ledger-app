import { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ThrottlerStorageService } from '@nestjs/throttler';
import { AiUserThrottleGuard } from './ai-user-throttle.guard';

/** 2 個 AI 端點是不同的處理函式，但每人每分鐘要共用同一個 10 次計數（決策 571、SC-P74）。 */
describe('AiUserThrottleGuard 共用計數', () => {
  const previous = process.env.NODE_ENV;
  let storage: ThrottlerStorageService;
  let guard: AiUserThrottleGuard;
  beforeEach(async () => {
    process.env.NODE_ENV = 'ai-throttle-test';
    storage = new ThrottlerStorageService();
    guard = new AiUserThrottleGuard(
      { throttlers: [{ name: 'default', ttl: 60000, limit: 100 }] },
      storage,
      new Reflector(),
    );
    await guard.onModuleInit();
  });
  afterEach(() => {
    process.env.NODE_ENV = previous;
    storage.onApplicationShutdown();
  });
  class Controller {}
  function parseTransaction() {}
  function assistantTurn() {}
  const context = (handler: () => void, sub: string): ExecutionContext =>
    ({
      getClass: () => Controller,
      getHandler: () => handler,
      switchToHttp: () => ({
        getRequest: () => ({ user: { sub }, headers: {}, ip: 'same-ip' }),
        getResponse: () => ({ header: jest.fn() }),
      }),
    }) as unknown as ExecutionContext;

  it('6 次加 4 次後，任一端點的第 11 次都被拒', async () => {
    for (let index = 0; index < 6; index += 1) {
      await expect(guard.canActivate(context(parseTransaction, 'alice'))).resolves.toBe(true);
    }
    for (let index = 0; index < 4; index += 1) {
      await expect(guard.canActivate(context(assistantTurn, 'alice'))).resolves.toBe(true);
    }
    await expect(guard.canActivate(context(assistantTurn, 'alice'))).rejects.toMatchObject({
      status: 429,
    });
    await expect(guard.canActivate(context(parseTransaction, 'alice'))).rejects.toMatchObject({
      status: 429,
    });
    await expect(guard.canActivate(context(assistantTurn, 'bob'))).resolves.toBe(true);
  });
});
