/** 用可控制的查詢和額度驗證 Claude 的收件順序。 */
import type { PrismaService } from '../prisma/prisma.service';
import type { UsersService } from '../users/users.service';
import type { AiQuotaService } from './ai-quota.service';
import { AiService } from './ai.service';
import type { LlmRequestContext } from './llm-provider';
import { Logger } from '@nestjs/common';

const dto = { text: '虛構早餐 60', ledgerId: 'own', today: '2040-01-01' };
const unavailable = { errorCode: 'AI_UNAVAILABLE' };

function setup() {
  const prisma = {
    ledgerMember: { findUnique: jest.fn().mockResolvedValue({ role: 'OWNER' }) },
    ledger: {
      findUnique: jest.fn().mockResolvedValue({ archivedAt: null }),
      findMany: jest.fn().mockResolvedValue([{ id: 'own', name: '虛構帳本' }]),
    },
    category: { findMany: jest.fn().mockResolvedValue([]) },
    account: { findMany: jest.fn().mockResolvedValue([{ id: 'cash', name: '現金' }]) },
  };
  const users = { getRecordDefaults: jest.fn().mockResolvedValue({ accountId: 'cash' }) };
  let occupied = false;
  const complete = jest.fn().mockResolvedValue({ truncated: false, content: { drafts: [] } });
  const provider = {
    descriptor: { configured: true, provider: 'claude-cli', model: 'claude-haiku-5-5' },
    claudeText: {
      allows: jest.fn().mockReturnValue(true),
      acquire: jest.fn(({ signal }: LlmRequestContext) => {
        if (occupied) return Promise.resolve(undefined);
        occupied = true;
        return Promise.resolve({
          signal,
          complete,
          release: () => {
            occupied = false;
          },
        });
      }),
    },
    complete,
  };
  const quota = {
    reserve: jest.fn().mockResolvedValue({ day: '2040-01-01' }),
    record: jest.fn().mockResolvedValue(undefined),
  };
  const service = new AiService(
    prisma as unknown as PrismaService,
    users as unknown as UsersService,
    provider,
    quota as unknown as AiQuotaService,
    { perUserDaily: 50, globalDaily: 500, maxOutputTokens: 2048 },
  );
  return { service, prisma, provider, quota };
}

/** 以單元測試確認先查權限、同步占位、以及失敗釋放。 */
describe('AiService 的 Claude 收件順序', () => {
  it('剩 230 毫秒的 3 句都不扣次數，下一句成功', async () => {
    const { service, quota, provider } = setup();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expect(
        service.parseTransaction('me', dto, {
          deadlineAtMs: Date.now() + 230,
          signal: new AbortController().signal,
        }),
      ).rejects.toMatchObject(unavailable);
    }
    expect(quota.reserve).not.toHaveBeenCalled();
    expect(provider.complete).not.toHaveBeenCalled();
    await expect(service.parseTransaction('me', dto)).resolves.toEqual({ drafts: [] });
  });

  it('SC-P57：權限先於名單，名單先於清單與扣次數', async () => {
    const { service, prisma, provider, quota } = setup();
    provider.claudeText.allows.mockReturnValue(false);
    prisma.ledgerMember.findUnique.mockResolvedValueOnce(null);
    await expect(service.parseTransaction('other', dto)).rejects.toMatchObject({ status: 404 });
    expect(provider.claudeText.allows).not.toHaveBeenCalled();
    await expect(service.parseTransaction('other', dto)).rejects.toMatchObject({
      errorCode: 'AI_NOT_CONFIGURED',
    });
    expect(prisma.ledger.findMany).not.toHaveBeenCalled();
    expect(quota.reserve).not.toHaveBeenCalled();
    expect(provider.complete).not.toHaveBeenCalled();
  });

  it('SC-P54：扣次數尚未完成時已占名額，拒絕第二句', async () => {
    const { service, quota, provider } = setup();
    let release!: (result: { day: string }) => void;
    let entered!: () => void;
    const hold = new Promise<{ day: string }>((done) => {
      release = done;
    });
    const ready = new Promise<void>((done) => {
      entered = done;
    });
    quota.reserve.mockImplementationOnce(() => {
      entered();
      return hold;
    });
    const first = service.parseTransaction('me', dto);
    await ready;
    try {
      await expect(service.parseTransaction('me', dto)).rejects.toMatchObject(unavailable);
      expect(quota.reserve).toHaveBeenCalledTimes(1);
      expect(provider.complete).not.toHaveBeenCalled();
    } finally {
      release({ day: '2040-01-01' });
      await first;
    }
  });

  it('SC-P54：扣次數失敗後釋放名額，下一句可以完成', async () => {
    const { service, quota, provider } = setup();
    quota.reserve.mockRejectedValueOnce(new Error('fixture'));
    await expect(service.parseTransaction('me', dto)).rejects.toThrow('fixture');
    await expect(service.parseTransaction('me', dto)).resolves.toEqual({ drafts: [] });
    expect(provider.complete).toHaveBeenCalledTimes(1);
  });

  it('SC-P54：期限涵蓋等待帳本權限的時間，晚到的授權不觸發扣次數', async () => {
    const { service, prisma, quota, provider } = setup();
    let grant!: (member: { role: string }) => void;
    prisma.ledgerMember.findUnique.mockReturnValueOnce(
      new Promise((done) => {
        grant = done;
      }),
    );
    jest.useFakeTimers();
    try {
      const work = service.parseTransaction('me', dto);
      const timedOut = expect(work).rejects.toMatchObject(unavailable);
      await jest.advanceTimersByTimeAsync(60_000);
      await timedOut;
      grant({ role: 'OWNER' });
      await jest.advanceTimersByTimeAsync(0);
      expect(quota.reserve).not.toHaveBeenCalled();
      expect(provider.complete).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('合法回應到達後使用者若離線，使用紀錄列中斷且草稿不回傳', async () => {
    const { service, quota } = setup();
    const controller = new AbortController();
    const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    quota.record.mockImplementationOnce(() => {
      controller.abort();
      return Promise.resolve();
    });
    try {
      await expect(
        service.parseTransaction('me', dto, {
          signal: controller.signal,
          deadlineAtMs: Date.now() + 60_000,
        }),
      ).rejects.toMatchObject(unavailable);
      expect(log).toHaveBeenCalledWith(expect.stringContaining('outcome=aborted '));
    } finally {
      log.mockRestore();
    }
  });
});
