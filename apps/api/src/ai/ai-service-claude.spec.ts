/** 用可控制的查詢和額度驗證 Claude 的收件順序。 */
import type { PrismaService } from '../prisma/prisma.service';
import type { UsersService } from '../users/users.service';
import type { AiQuotaService } from './ai-quota.service';
import { AiService } from './ai.service';
import { AI_WIRE_JSON_SCHEMA } from './ai-wire-format';
import type { LLMProvider, LlmRequestContext } from './llm-provider';
import { Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import net, { type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as cli from '../claude-cli/claude-cli';
import type { ClaudeCliResult } from '../claude-cli/claude-cli.types';
import { createClaudeTextConnectionHandler } from '../claude-cli/claude-text-socket';
import { hasClaudeTextTime } from '../claude-cli/claude-text-wire';
import { ClaudeCliLlmProvider } from './claude-cli-llm.provider';

const dto = { text: '虛構早餐 60', ledgerId: 'own', today: '2040-01-01' };
const unavailable = { errorCode: 'AI_UNAVAILABLE' };

function setup(realProvider?: LLMProvider) {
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
      acquire: jest.fn(({ signal, deadlineAtMs }: LlmRequestContext) => {
        if (occupied) return Promise.resolve(undefined);
        occupied = true;
        return Promise.resolve({
          signal,
          hasTime: () => hasClaudeTextTime(deadlineAtMs),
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
    realProvider ?? provider,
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

const usage = { inputTokens: 7, outputTokens: 3 };
const recordedUsage = { promptTokens: 7, completionTokens: 3 };
const success = {
  kind: 'success',
  durationMs: 1,
  usage,
  structuredOutput: { drafts: [{ type: 'EXPENSE', amountYuan: '60', date: null }] },
} satisfies ClaudeCliResult;

/** 以實際本機連線及替身監督器，驗證扣次數、用量與停收的邊界。 */
describe('Claude 收件和用量的傳輸邊界', () => {
  let dir: string;
  let path: string;
  let server: Server | undefined;
  let run: jest.SpyInstance<Promise<ClaudeCliResult>, Parameters<typeof cli.runClaudeCli>>;
  const connections = new Set<Socket>();

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'ct2-'));
    path = process.platform === 'win32' ? `\\\\.\\pipe\\ct2-${randomUUID()}` : join(dir, 's');
    run = jest.spyOn(cli, 'runClaudeCli').mockResolvedValue(success);
  });

  async function closeServer(): Promise<void> {
    for (const socket of connections) socket.destroy();
    const current = server;
    server = undefined;
    if (current?.listening) await new Promise<void>((done) => current.close(() => done()));
  }

  afterEach(async () => {
    jest.restoreAllMocks();
    await closeServer();
    await rm(dir, { recursive: true, force: true });
  });

  async function listen(
    handler = createClaudeTextConnectionHandler(process.execPath),
    decorate?: (socket: Socket) => void,
  ): Promise<void> {
    server = net
      .createServer((socket) => {
        connections.add(socket);
        socket.once('close', () => connections.delete(socket));
        decorate?.(socket);
        handler(socket);
      })
      .listen(path);
    await once(server, 'listening');
  }

  function client(kind: 'socket' | 'direct' = 'socket') {
    const provider = new ClaudeCliLlmProvider({
      connection: kind === 'socket' ? { socket: path } : { executable: process.execPath },
      allowedUserIds: ['me'],
    });
    return { ...setup(provider), actualProvider: provider };
  }

  /** 以可控制的握手重現延遲核發或回應代號矛盾。 */
  function readClaim(socket: Socket, received: (claim: { recoveryId?: string }) => void): void {
    let input = '';
    const read = (chunk: Buffer) => {
      input += chunk.toString();
      const end = input.indexOf('\n');
      if (end < 0) return;
      socket.off('data', read);
      received(JSON.parse(input.slice(0, end)) as { recoveryId?: string });
    };
    socket.on('data', read);
  }

  function grant(socket: Socket, recoveryId: string, execute: () => void): void {
    socket.once('data', execute);
    socket.write(JSON.stringify({ version: 1, kind: 'granted', recoveryId }) + '\n');
  }

  function reply(socket: Socket, result: ClaudeCliResult, recoveryId?: string): void {
    socket.end(JSON.stringify({ version: 1, ...result, recoveryId }) + '\n');
  }

  it('清理失敗回應冒用不同代號時，只能由原核發者恢復', async () => {
    const originalId = randomUUID();
    const otherId = randomUUID();
    const executes = jest.fn();
    let cleaned = false;
    const original = (socket: Socket) =>
      readClaim(socket, ({ recoveryId }) => {
        if (recoveryId !== undefined && recoveryId !== originalId) {
          socket.end('{"version":1,"kind":"rejected"}\n');
          return;
        }
        grant(socket, originalId, () => {
          executes();
          if (cleaned) reply(socket, success);
          else reply(socket, { kind: 'cleanup_failed', durationMs: 1, usage }, otherId);
        });
      });
    await listen(original);
    const { service, quota } = client();
    await expect(service.parseTransaction('me', dto)).rejects.toMatchObject(unavailable);
    expect(quota.reserve).toHaveBeenCalledTimes(1);
    expect(executes).toHaveBeenCalledTimes(1);

    await closeServer();
    await listen((socket) =>
      readClaim(socket, ({ recoveryId }) => {
        if (recoveryId !== undefined && recoveryId !== otherId) {
          socket.end('{"version":1,"kind":"rejected"}\n');
          return;
        }
        grant(socket, otherId, () => {
          executes();
          reply(socket, success);
        });
      }),
    );
    const fromOther: unknown = await service
      .parseTransaction('me', dto)
      .catch((error: unknown) => error);
    expect({
      charges: quota.reserve.mock.calls.length,
      executions: executes.mock.calls.length,
    }).toEqual({ charges: 1, executions: 1 });
    expect(fromOther).toMatchObject(unavailable);
    await closeServer();
    cleaned = true;
    await listen(original);
    await expect(service.parseTransaction('me', dto)).resolves.toMatchObject({
      drafts: [{ type: 'EXPENSE' }],
    });
    expect(quota.reserve).toHaveBeenCalledTimes(2);
    expect(executes).toHaveBeenCalledTimes(2);
  });

  it.each(['response_lost', 'termination_unconfirmed'] as const)(
    '等待握手時收到 %s，釋放較早請求的名額並保留停收狀態',
    async (failure) => {
      const recoveryId = randomUUID();
      const claims = jest.fn();
      const executes = jest.fn();
      let held!: (socket: Socket) => void;
      const firstClaim = new Promise<Socket>((resolve) => {
        held = resolve;
      });
      await listen((socket) =>
        readClaim(socket, (claim) => {
          claims(claim);
          switch (claims.mock.calls.length) {
            case 1:
              held(socket);
              return;
            case 2:
              grant(socket, recoveryId, () => {
                executes();
                if (failure === 'response_lost') socket.destroy();
                else reply(socket, { kind: failure, durationMs: 1, usage });
              });
              return;
            default:
              socket.end('{"version":1,"kind":"rejected"}\n');
          }
        }),
      );
      const { service, quota } = client();
      const waiting = service.parseTransaction('me', dto);
      const socket = await firstClaim;
      const released = once(socket, 'close');
      await expect(service.parseTransaction('me', dto)).rejects.toMatchObject(unavailable);
      grant(socket, recoveryId, () => {
        executes();
        reply(socket, success);
      });
      await expect(waiting).rejects.toMatchObject(unavailable);
      await released;
      expect(quota.reserve).toHaveBeenCalledTimes(1);
      expect(executes).toHaveBeenCalledTimes(1);
      await expect(service.parseTransaction('me', dto)).rejects.toMatchObject(unavailable);
      if (failure === 'response_lost') {
        expect(claims).toHaveBeenCalledTimes(3);
        expect(claims).toHaveBeenLastCalledWith(expect.objectContaining({ recoveryId }));
      } else {
        expect(claims).toHaveBeenCalledTimes(2);
      }
      expect(quota.reserve).toHaveBeenCalledTimes(1);
      expect(executes).toHaveBeenCalledTimes(1);
    },
  );

  it('不同監督器仍核發名額時，API 拒絕送出內容', async () => {
    const originalId = randomUUID();
    const executes = jest.fn();
    await listen((socket) =>
      readClaim(socket, () =>
        grant(socket, originalId, () => {
          executes();
          socket.destroy();
        }),
      ),
    );
    const { service, quota } = client();
    await expect(service.parseTransaction('me', dto)).rejects.toMatchObject(unavailable);
    await closeServer();
    const claims = jest.fn();
    const otherId = randomUUID();
    await listen((socket) =>
      readClaim(socket, (claim) => {
        claims(claim);
        grant(socket, otherId, () => {
          executes();
          reply(socket, success);
        });
      }),
    );
    await expect(service.parseTransaction('me', dto)).rejects.toMatchObject(unavailable);
    expect(claims).toHaveBeenCalledTimes(1);
    expect(claims).toHaveBeenCalledWith(expect.objectContaining({ recoveryId: originalId }));
    expect(quota.reserve).toHaveBeenCalledTimes(1);
    expect(executes).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['socket', 3050, false],
    ['socket', 3100, true],
    ['direct', 2999, false],
    ['direct', 3000, true],
  ] as const)(
    '%s 握手後剩 %i 毫秒，依執行期限決定是否扣次數 (%s)',
    async (kind, budget, allowed) => {
      if (kind === 'socket') await listen();
      const { actualProvider, service, quota } = client(kind);
      const now = Date.now();
      const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
      const acquire = actualProvider.claudeText.acquire.bind(actualProvider.claudeText);
      jest.spyOn(actualProvider.claudeText, 'acquire').mockImplementation(async (context) => {
        const slot = await acquire(context);
        expect(slot).toBeDefined();
        clock.mockReturnValue(now + 3200 - budget);
        return slot;
      });
      const work = service.parseTransaction('me', dto, {
        deadlineAtMs: now + 3200,
        signal: new AbortController().signal,
      });
      if (allowed) await expect(work).resolves.toMatchObject({ drafts: [{ type: 'EXPENSE' }] });
      else await expect(work).rejects.toMatchObject(unavailable);
      expect(quota.reserve).toHaveBeenCalledTimes(Number(allowed));
      expect(run).toHaveBeenCalledTimes(Number(allowed));
    },
  );

  it.each([
    ['success', 'none', 'success'],
    ['refusal', 'none', 'refusal'],
    ['truncated', 'none', 'truncated'],
    ['output_too_large', 'none', 'truncated'],
    ['aborted', 'none', 'aborted'],
    ['timeout', 'none', 'timeout'],
    ['cleanup_failed', 'none', 'cleanup_failed'],
    ['termination_unconfirmed', 'none', 'termination_unconfirmed'],
    ['dropped', 'none', 'response_lost'],
    ['success', 'with-reply', 'aborted'],
    ['success', 'before-reply', 'aborted'],
  ] as const)('用量 %s，取消時點 %s，記為 %s', async (kind, cancel, outcome) => {
    const controller = new AbortController();
    const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    await listen(undefined, (socket) => {
      if (kind === 'dropped')
        jest.spyOn(socket, 'end').mockImplementationOnce(() => socket.destroy());
    });
    const { actualProvider, service, quota } = client();
    if (kind !== 'success' && kind !== 'dropped') {
      run.mockResolvedValueOnce({ kind, durationMs: 1, usage });
    }
    if (cancel === 'with-reply') {
      const connect = jest.spyOn(net, 'createConnection');
      const acquire = actualProvider.claudeText.acquire.bind(actualProvider.claudeText);
      jest.spyOn(actualProvider.claudeText, 'acquire').mockImplementation(async (context) => {
        const slot = await acquire(context);
        const socket = connect.mock.results[0]!.value as Socket;
        const cancelWhenComplete = (chunk: Buffer) => {
          if (!chunk.includes(10)) return;
          socket.off('data', cancelWhenComplete);
          controller.abort();
        };
        socket.on('data', cancelWhenComplete);
        return slot;
      });
    }
    if (cancel === 'before-reply') {
      run.mockImplementationOnce(
        ({ signal }) =>
          new Promise((resolve) => {
            signal.addEventListener('abort', () => resolve(success), { once: true });
            controller.abort();
          }),
      );
    }
    const work = service.parseTransaction('me', dto, {
      deadlineAtMs: Date.now() + 10_000,
      signal: controller.signal,
    });
    if (outcome === 'success')
      await expect(work).resolves.toMatchObject({ drafts: [{ type: 'EXPENSE' }] });
    else if (outcome === 'refusal' || outcome === 'truncated')
      await expect(work).resolves.toEqual({ drafts: [] });
    else await expect(work).rejects.toMatchObject(unavailable);
    expect(quota.record).toHaveBeenCalledTimes(1);
    expect(quota.record).toHaveBeenCalledWith(
      'me',
      '2040-01-01',
      kind === 'dropped' ? null : recordedUsage,
    );
    expect(log).toHaveBeenCalledWith(expect.stringContaining(`outcome=${outcome} `));
    if (outcome === 'aborted')
      expect(log).toHaveBeenCalledWith(expect.stringContaining('drafts=0 '));
    expect(run).toHaveBeenCalledTimes(1);
  });

  it.each(['direct', 'socket'] as const)(
    '%s 輸出過大回 0 筆草稿、照記用量，下一句可取得名額',
    async (kind) => {
      if (kind === 'socket') await listen();
      run.mockResolvedValueOnce({ kind: 'output_too_large', durationMs: 1, usage });
      const { service, quota } = client(kind);
      await expect(service.parseTransaction('me', dto)).resolves.toEqual({ drafts: [] });
      expect(quota.record).toHaveBeenCalledWith('me', '2040-01-01', recordedUsage);
      await expect(service.parseTransaction('me', dto)).resolves.toMatchObject({
        drafts: [{ type: 'EXPENSE' }],
      });
      expect(quota.reserve).toHaveBeenCalledTimes(2);
    },
  );

  it('provider 把輸出過大回成截斷，並保留用量', async () => {
    run.mockResolvedValueOnce({ kind: 'output_too_large', durationMs: 1, usage });
    const { actualProvider } = client('direct');
    await expect(
      actualProvider.complete({
        system: '虛構提示',
        user: '虛構句子',
        schema: AI_WIRE_JSON_SCHEMA,
        maxOutputTokens: 4096,
      }),
    ).resolves.toEqual({ content: null, truncated: true, usage: recordedUsage });
  });

  it.each([
    ['auth_failed', 'AI_UNAVAILABLE'],
    ['not_subscription', 'AI_UNAVAILABLE'],
    ['timeout', 'AI_UNAVAILABLE'],
    ['aborted', 'AI_UNAVAILABLE'],
    ['invalid_output', 'AI_UNAVAILABLE'],
    ['model_mismatch', 'AI_UNAVAILABLE'],
    ['extra_usage', 'AI_UNAVAILABLE'],
    ['process_failed', 'AI_UNAVAILABLE'],
    ['termination_unconfirmed', 'AI_UNAVAILABLE'],
    ['cleanup_failed', 'AI_UNAVAILABLE'],
    ['subscription_limit', 'AI_SUBSCRIPTION_LIMIT'],
  ] as const)('監督器回 %s 時仍是 503 %s', async (kind, errorCode) => {
    run.mockResolvedValueOnce({ kind, durationMs: 1, usage });
    const { service } = client('direct');
    await expect(
      service.parseTransaction('me', dto, {
        deadlineAtMs: Date.now() + 60_000,
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ status: 503, errorCode });
  });

  it.each(['dropped', 'late'] as const)('回應 %s 後只由原監督器核發新名額', async (mode) => {
    let delayReply: (() => void) | undefined;
    const connect = jest.spyOn(net, 'createConnection');
    const original = createClaudeTextConnectionHandler(process.execPath);
    await listen(original, (socket) => {
      const end = socket.end.bind(socket);
      jest.spyOn(socket, 'end').mockImplementationOnce((...args: unknown[]) => {
        if (mode === 'dropped') return socket.destroy();
        delayReply = () => {
          Reflect.apply(end, socket, args);
        };
        return socket;
      });
    });
    const { service, quota } = client();
    await expect(
      service.parseTransaction('me', dto, {
        deadlineAtMs: Date.now() + 3400,
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject(unavailable);
    if (mode === 'late') {
      expect(delayReply).toBeDefined();
      // service 與連線各有期限計時器。先等連線確定中斷，否則回應仍算準時，不屬於遺失。
      const connection = connect.mock.results[0]?.value as Socket;
      // Linux 可能先發出 ECONNRESET 再關閉，兩者都算中斷。events.once 遇到 error 會直接失敗。
      if (!connection.destroyed) {
        await new Promise<void>((done) => connection.once('close', () => done()));
      }
      delayReply?.();
    }
    expect(quota.reserve).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledTimes(1);
    await closeServer();
    await expect(service.parseTransaction('me', dto)).rejects.toMatchObject(unavailable);
    await listen();
    await expect(service.parseTransaction('me', dto)).rejects.toMatchObject(unavailable);
    expect(quota.reserve).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledTimes(1);
    await closeServer();
    await listen(original);
    await expect(service.parseTransaction('me', dto)).resolves.toMatchObject({
      drafts: [{ type: 'EXPENSE' }],
    });
    expect(quota.reserve).toHaveBeenCalledTimes(2);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('明確回報無法確認退出時，更換服務也不會發出握手', async () => {
    const handle = createClaudeTextConnectionHandler(process.execPath);
    await listen(handle);
    run.mockResolvedValueOnce({ kind: 'termination_unconfirmed', durationMs: 1, usage });
    const { service, quota } = client();
    await expect(service.parseTransaction('me', dto)).rejects.toMatchObject(unavailable);
    await closeServer();
    await listen();
    const connect = jest.spyOn(net, 'createConnection');
    await expect(service.parseTransaction('me', dto)).rejects.toMatchObject(unavailable);
    expect(quota.reserve).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledTimes(1);
    expect(connect).not.toHaveBeenCalled();
  });

  it('2 個 API 共用監督器時，遺失回應的 API 等原監督器有空才恢復', async () => {
    let firstSocket = true;
    await listen(undefined, (socket) => {
      if (!firstSocket) return;
      firstSocket = false;
      jest.spyOn(socket, 'end').mockImplementationOnce(() => socket.destroy());
    });
    const first = client();
    const second = client();
    await expect(first.service.parseTransaction('me', dto)).rejects.toMatchObject(unavailable);
    let finish!: () => void;
    let start!: () => void;
    const started = new Promise<void>((done) => {
      start = done;
    });
    const hold = new Promise<ClaudeCliResult>((done) => {
      finish = () => done(success);
    });
    run.mockImplementationOnce(() => {
      start();
      return hold;
    });
    const working = second.service.parseTransaction('me', dto);
    await started;
    try {
      await expect(first.service.parseTransaction('me', dto)).rejects.toMatchObject(unavailable);
      expect(first.quota.reserve).toHaveBeenCalledTimes(1);
      expect(run).toHaveBeenCalledTimes(2);
    } finally {
      finish();
      await working;
    }
    await expect(first.service.parseTransaction('me', dto)).resolves.toMatchObject({
      drafts: [{ type: 'EXPENSE' }],
    });
    expect(first.quota.reserve).toHaveBeenCalledTimes(2);
    expect(second.quota.reserve).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledTimes(3);
  });
});
