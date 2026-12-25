/**
 * 訂閱服務啟用時，助手端點的期限、名額與扣次數（4e 決策 572、SC-P75）。
 * 用可控制的查詢、額度與名額替身，停在指定的階段後檢查扣了幾次、名額有沒有歸還。
 */
import { Logger } from '@nestjs/common';
import type { PrismaService } from '../prisma/prisma.service';
import type { UsersService } from '../users/users.service';
import type { AiQuotaService } from './ai-quota.service';
import { AiService } from './ai.service';
import { AssistantTurnService } from './assistant-turn.service';
import { LlmProviderError, type LlmRequestContext } from './llm-provider';

const dto = { text: '虛構早餐 60', ledgerId: 'own', today: '2040-01-01' };
const unavailable = { errorCode: 'AI_UNAVAILABLE' };
const answer = { truncated: false, content: { kind: 'OUT_OF_SCOPE' } };

function setup() {
  const rows = [{ id: 'own', name: '虛構帳本', archivedAt: null, members: [{ role: 'OWNER' }] }];
  const prisma = {
    ledgerMember: { findUnique: jest.fn().mockResolvedValue({ role: 'OWNER' }) },
    ledger: {
      findUnique: jest.fn().mockResolvedValue({ archivedAt: null }),
      findMany: jest.fn().mockResolvedValue(rows),
    },
    category: { findMany: jest.fn().mockResolvedValue([]) },
    account: { findMany: jest.fn().mockResolvedValue([]) },
  };
  const users = { getRecordDefaults: jest.fn().mockResolvedValue({ accountId: null }) };
  let occupied = false;
  let signal: AbortSignal | undefined;
  const complete = jest.fn().mockResolvedValue(answer);
  const release = jest.fn(() => {
    occupied = false;
  });
  const acquire = jest.fn((context: LlmRequestContext) => {
    if (occupied) return Promise.resolve(undefined);
    occupied = true;
    signal = context.signal;
    return Promise.resolve({ signal, hasTime: () => true, complete, release });
  });
  const provider = {
    descriptor: { configured: true, provider: 'claude-cli', model: 'claude-haiku-5-5' },
    claudeText: { allows: () => true, acquire },
    complete,
  };
  const quota = {
    reserve: jest.fn().mockResolvedValue({ day: '2040-01-01' }),
    record: jest.fn().mockResolvedValue(undefined),
  };
  const ai = new AiService(
    prisma as unknown as PrismaService,
    users as unknown as UsersService,
    provider,
    quota as unknown as AiQuotaService,
    { perUserDaily: 50, globalDaily: 500, maxOutputTokens: 2048 },
  );
  const assistant = new AssistantTurnService(prisma as unknown as PrismaService, ai);
  /** 模型呼叫停住，直到監督器的訊號中斷才失敗。 */
  const hangUntilAbort = (kind: 'timeout' | 'aborted') => {
    let entered!: () => void;
    const started = new Promise<void>((done) => {
      entered = done;
    });
    complete.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          signal!.addEventListener('abort', () => reject(new LlmProviderError(kind, null, 0)));
          entered();
        }),
    );
    return started;
  };
  return { ai, assistant, prisma, quota, complete, acquire, release, hangUntilAbort };
}

describe('AssistantTurnService 的訂閱收件', () => {
  let log: jest.SpyInstance;
  beforeEach(() => {
    log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('讀清單階段逾時不取名額也不扣次數', async () => {
    const { assistant, prisma, quota, acquire } = setup();
    let loaded!: (rows: unknown[]) => void;
    prisma.ledger.findMany.mockReturnValueOnce(
      new Promise((done) => {
        loaded = done;
      }),
    );
    jest.useFakeTimers();
    const timedOut = expect(assistant.turn('me', dto)).rejects.toMatchObject(unavailable);
    await jest.advanceTimersByTimeAsync(60_000);
    await timedOut;
    loaded([]);
    await jest.advanceTimersByTimeAsync(0);
    expect(acquire).not.toHaveBeenCalled();
    expect(quota.reserve).not.toHaveBeenCalled();
  });

  it('呼叫逾時扣 1 次並釋放名額', async () => {
    const { assistant, quota, release, hangUntilAbort } = setup();
    jest.useFakeTimers();
    const started = hangUntilAbort('timeout');
    const timedOut = expect(assistant.turn('me', dto)).rejects.toMatchObject(unavailable);
    await started;
    await jest.advanceTimersByTimeAsync(60_000);
    await timedOut;
    await jest.advanceTimersByTimeAsync(0);
    expect(quota.reserve).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('使用者中途離線時日誌記 aborted 並釋放名額', async () => {
    const { assistant, quota, release, hangUntilAbort } = setup();
    const controller = new AbortController();
    const started = hangUntilAbort('aborted');
    const work = assistant.turn('me', dto, {
      signal: controller.signal,
      deadlineAtMs: Date.now() + 60_000,
    });
    const failed = expect(work).rejects.toMatchObject(unavailable);
    await started;
    controller.abort();
    await failed;
    expect(log).toHaveBeenCalledWith(expect.stringContaining('outcome=aborted '));
    expect(log).not.toHaveBeenCalledWith(expect.stringContaining('kind='));
    expect(quota.reserve).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('舊端點占用名額時回 503，不扣次數', async () => {
    const { ai, assistant, quota } = setup();
    let reserved!: (result: { day: string }) => void;
    let entered!: () => void;
    const ready = new Promise<void>((done) => {
      entered = done;
    });
    quota.reserve.mockImplementationOnce(() => {
      entered();
      return new Promise((done) => {
        reserved = done;
      });
    });
    const first = ai.parseTransaction('me', dto);
    await ready;
    await expect(assistant.turn('me', dto)).rejects.toMatchObject({
      ...unavailable,
      status: 503,
    });
    expect(quota.reserve).toHaveBeenCalledTimes(1);
    reserved({ day: '2040-01-01' });
    await first;
  });

  it('扣次數失敗時釋放名額，下一句可以完成', async () => {
    const { assistant, quota, complete, release } = setup();
    quota.reserve.mockRejectedValueOnce(new Error('fixture'));
    await expect(assistant.turn('me', dto)).rejects.toThrow('fixture');
    expect(release).toHaveBeenCalledTimes(1);
    expect(complete).not.toHaveBeenCalled();
    await expect(assistant.turn('me', dto)).resolves.toEqual({ kind: 'OUT_OF_SCOPE' });
  });
});
