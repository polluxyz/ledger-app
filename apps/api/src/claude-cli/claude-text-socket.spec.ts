/** 用本機連線驗證訊框上限、回應格式及接收端重啟時的清理確認。 */
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createConnection, createServer, Socket } from 'node:net';
import net from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AI_WIRE_JSON_SCHEMA } from '../ai/ai-wire-format';
import * as cli from './claude-cli';
import { createClaudeTextConnectionHandler, acquireClaudeText } from './claude-text-socket';
import {
  CLAUDE_TEXT_MAX_REQUEST_BYTES,
  CLAUDE_TEXT_MAX_RESPONSE_BYTES,
  type ClaudeTextRequest,
} from './claude-text-wire';

/** 不需要啟動替身 CLI 就可隔離測試連線的拒絕路徑。 */
describe('Claude 文字連線', () => {
  let directory: string;
  let path: string;
  const fixtureId = 'a0000000-0000-4000-8000-000000000001';
  const fakeGrant = JSON.stringify({ version: 1, kind: 'granted', recoveryId: fixtureId }) + '\n';
  const input = (): ClaudeTextRequest => ({
    version: 1,
    deadlineAtMs: Date.now() + 5_000,
    system: '虛構清單',
    user: '咖啡 50 元',
    maxOutputTokens: 512,
    schema: AI_WIRE_JSON_SCHEMA,
  });

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'cts-'));
    path = process.platform === 'win32' ? `\\\\.\\pipe\\cts-${randomUUID()}` : join(directory, 's');
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await rm(directory, { recursive: true, force: true });
  });

  async function withServer<T>(
    handle: (socket: Socket) => void,
    check: () => Promise<T>,
  ): Promise<T> {
    const server = createServer(handle).listen(path);
    try {
      await once(server, 'listening');
      return await check();
    } finally {
      await new Promise<void>((done) => server.close(() => done()));
    }
  }

  async function requestClaudeText(
    address: string,
    request: ClaudeTextRequest,
    signal: AbortSignal,
  ) {
    const slot = await acquireClaudeText(address, request.deadlineAtMs, signal);
    if (!slot) throw new Error('替身未取得名額');
    try {
      return await slot.run(request);
    } finally {
      slot.release();
    }
  }

  /** 替身服務先核發名額，測試才送出正式回應。 */
  function grantThen(socket: Socket, run: () => void): void {
    socket.on('error', () => undefined);
    socket.once('data', () => {
      socket.once('data', run);
      socket.write(fakeGrant);
    });
  }

  async function rawClaim(client: Socket, deadlineAtMs: number): Promise<void> {
    const grant = once(client, 'data');
    client.write(JSON.stringify({ version: 1, kind: 'claim', deadlineAtMs }) + '\n');
    const [bytes] = (await grant) as [Buffer];
    const response = JSON.parse(bytes.toString()) as { recoveryId: unknown };
    expect(typeof response.recoveryId).toBe('string');
    expect(response).toEqual({
      version: 1,
      kind: 'granted',
      recoveryId: response.recoveryId,
    });
  }

  it.each([
    ['過大的未完成請求', () => Buffer.alloc(CLAUDE_TEXT_MAX_REQUEST_BYTES + 1, 97)],
    ['無效 UTF-8', () => Buffer.from([255, 10])],
    ['無效格式', () => Buffer.from('{"version":2}\n')],
    [
      '同一訊框之後再送一個請求',
      () =>
        Buffer.from(
          (
            JSON.stringify({ version: 1, kind: 'claim', deadlineAtMs: input().deadlineAtMs }) + '\n'
          ).repeat(2),
        ),
    ],
  ] as const)('拒絕%s並關閉連線，CLI 呼叫為 0', async (_label, frame) => {
    const run = jest.spyOn(cli, 'runClaudeCli');
    await withServer(createClaudeTextConnectionHandler(process.execPath), async () => {
      const client = createConnection(path);
      client.on('error', () => undefined);
      const closed = new Promise<void>((done) => client.once('close', () => done()));
      client.once('connect', () => client.write(frame()));
      await closed;
      expect(run).not.toHaveBeenCalled();
    });
  });

  it.each([
    ['過大回應', 'x'.repeat(CLAUDE_TEXT_MAX_RESPONSE_BYTES + 1)],
    ['無效回應', '{"version":2}\n'],
    [
      '回應後還有資料',
      '{"version":1,"kind":"success","usage":{},"durationMs":1,"structuredOutput":{}}\n{}\n',
    ],
  ])('拒絕%s並只允許原監督器確認恢復', async (_label, reply) => {
    await withServer(
      (socket) => {
        grantThen(socket, () => socket.end(reply));
      },
      async () => {
        expect(await requestClaudeText(path, input(), new AbortController().signal)).toMatchObject({
          kind: 'response_lost',
          recoveryId: fixtureId,
        });
      },
    );
  });

  it('清理確認只接受原監督器，新的監督器不能確認', async () => {
    const run = jest.spyOn(cli, 'runClaudeCli').mockImplementation((options) => {
      options.onCleanupRequired?.(() => Promise.resolve(true));
      return Promise.resolve({ kind: 'cleanup_failed', usage: {}, durationMs: 1 });
    });
    const recoveryId = await withServer(
      createClaudeTextConnectionHandler(process.execPath),
      async () => {
        const result = await requestClaudeText(path, input(), new AbortController().signal);
        if (!('recoveryId' in result)) throw new Error('缺少清理確認代號');
        const claim = () =>
          acquireClaudeText(
            path,
            input().deadlineAtMs,
            new AbortController().signal,
            result.recoveryId,
          );
        expect(await claim()).toBeUndefined();
        const slot = await claim();
        expect(slot).toBeDefined();
        slot?.release();
        return result.recoveryId;
      },
    );
    await withServer(createClaudeTextConnectionHandler(process.execPath), async () => {
      const raw = createConnection(path);
      try {
        await once(raw, 'connect');
        const reply = once(raw, 'data');
        raw.write(
          JSON.stringify({
            version: 1,
            kind: 'claim',
            deadlineAtMs: input().deadlineAtMs,
            recoveryId,
          }) + '\n',
        );
        const [bytes] = (await reply) as [Buffer];
        expect(JSON.parse(bytes.toString()) as unknown).toEqual({ version: 1, kind: 'rejected' });
      } finally {
        raw.destroy();
      }
      expect(
        await acquireClaudeText(
          path,
          input().deadlineAtMs,
          new AbortController().signal,
          recoveryId,
        ),
      ).toBeUndefined();
    });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('回應完整送出後，對端保持寫入也會關閉連線', async () => {
    const reply = 'x'.repeat(250_000);
    jest.spyOn(cli, 'runClaudeCli').mockResolvedValue({
      kind: 'success',
      usage: {},
      durationMs: 1,
      structuredOutput: { reply },
    });
    const handle = createClaudeTextConnectionHandler(process.execPath);
    let ended: Promise<string> | undefined;
    await withServer(
      (socket) => {
        ended = new Promise((done) => socket.once('close', () => done('closed')));
        handle(socket);
      },
      async () => {
        const client = createConnection({ path, allowHalfOpen: true });
        const chunks: Buffer[] = [];
        try {
          await once(client, 'connect');
          const request = input();
          await rawClaim(client, request.deadlineAtMs);
          client.on('data', (chunk: Buffer) => chunks.push(chunk));
          client.write(JSON.stringify(request) + '\n');
          await once(client, 'end');
          const output = JSON.parse(Buffer.concat(chunks).toString()) as unknown;
          expect(output).toMatchObject({ structuredOutput: { reply } });
          expect(await Promise.race([ended, delay(700, 'open', { ref: false })])).toBe('closed');
        } finally {
          client.destroy();
        }
      },
    );
  });

  it.each([false, true])(
    '取得名額後仍受連線總期限限制（已送內容 %s）',
    async (send) => {
      const run = jest
        .spyOn(cli, 'runClaudeCli')
        .mockImplementation(() => new Promise(() => undefined));
      let ended: Promise<string> | undefined;
      const handle = createClaudeTextConnectionHandler(process.execPath);
      await withServer(
        (socket) => {
          ended = new Promise((done) => socket.once('close', () => done('closed')));
          handle(socket);
        },
        async () => {
          const client = createConnection({ path, allowHalfOpen: true });
          client.on('error', () => undefined);
          try {
            await once(client, 'connect');
            const request = { ...input(), deadlineAtMs: Date.now() + 3_600 };
            await rawClaim(client, request.deadlineAtMs);
            if (send) client.write(JSON.stringify(request) + '\n');
            expect(await Promise.race([ended, delay(4_400, 'open', { ref: false })])).toBe(
              'closed',
            );
            expect(run).toHaveBeenCalledTimes(send ? 1 : 0);
            if (!send) {
              const next = await acquireClaudeText(
                path,
                input().deadlineAtMs,
                new AbortController().signal,
              );
              expect(next).toBeDefined();
              next?.release();
            }
          } finally {
            client.destroy();
          }
        },
      );
    },
    8_000,
  );

  it.each([false, true])(
    '完整回應先到時，取消仍保留清理結果（後續寫入錯誤 %s）',
    async (writeError) => {
      const controller = new AbortController();
      const connect = jest.spyOn(net, 'createConnection');
      const reply =
        '{"version":1,"kind":"success","usage":{},"durationMs":1,"structuredOutput":{}}\n';
      await withServer(
        (socket) => {
          grantThen(socket, () => socket.end(reply));
        },
        async () => {
          const request = input();
          const slot = await acquireClaudeText(path, request.deadlineAtMs, controller.signal);
          if (!slot) throw new Error('替身未取得名額');
          const client = connect.mock.results[0]!.value as Socket;
          let writeFailure: Promise<string | undefined> | undefined;
          client.once('data', () => {
            controller.abort();
            if (writeError) {
              client.end();
              writeFailure = new Promise((done) => {
                client.write('\0', (error: NodeJS.ErrnoException | null | undefined) =>
                  done(error?.code),
                );
              });
              // 跟收完回應放在同一輪事件，測試關閉及錯誤都只能沿用正式結果。
              client.emit('error', new Error('fixture write error'));
            }
          });
          expect(await slot.run(request)).toMatchObject({ kind: 'success', durationMs: 1 });
          if (writeError) expect(await writeFailure).toBe('ERR_STREAM_WRITE_AFTER_END');
        },
      );
    },
  );

  it('取消位元組抵達後，API 等服務回報清理', async () => {
    const controller = new AbortController();
    let claimed: unknown;
    await withServer(
      (socket) => {
        socket.on('error', () => undefined);
        socket.once('data', (chunk: Buffer) => {
          claimed = JSON.parse(chunk.toString()) as unknown;
          socket.once('data', () => {
            socket.once('data', (bytes: Buffer) => {
              if (bytes.equals(Buffer.from([0]))) {
                socket.end('{"version":1,"kind":"aborted","usage":{},"durationMs":1}\n');
              }
            });
            controller.abort();
          });
          socket.write(fakeGrant);
        });
      },
      async () => {
        const request = { ...input(), deadlineAtMs: Date.now() + 3_500 };
        expect(await requestClaudeText(path, request, controller.signal)).toMatchObject({
          kind: 'aborted',
          durationMs: 1,
        });
        expect(claimed).toEqual({ version: 1, kind: 'claim', deadlineAtMs: request.deadlineAtMs });
      },
    );
  });

  it('服務在收到內容前就同步取得獨占名額', async () => {
    const claim = () => acquireClaudeText(path, input().deadlineAtMs, new AbortController().signal);
    await withServer(createClaudeTextConnectionHandler(process.execPath), async () => {
      const first = await claim();
      const second = await claim();
      try {
        expect(first).toBeDefined();
        expect(second).toBeUndefined();
      } finally {
        first?.release();
        second?.release();
      }
    });
  });

  it('超過 4 條連線時關閉新連線，保留已取得的名額', async () => {
    const run = jest.spyOn(cli, 'runClaudeCli').mockResolvedValue({
      kind: 'success',
      usage: {},
      durationMs: 1,
      structuredOutput: {},
    });
    await withServer(createClaudeTextConnectionHandler(process.execPath), async () => {
      const request = input();
      const slot = await acquireClaudeText(
        path,
        request.deadlineAtMs,
        new AbortController().signal,
      );
      if (!slot) throw new Error('替身未取得名額');
      const idle = Array.from({ length: 3 }, () => createConnection(path));
      const extra = new Socket();
      extra.on('error', () => undefined);
      try {
        await Promise.all(idle.map((socket) => once(socket, 'connect')));
        const closed = new Promise<string>((done) => extra.once('close', () => done('closed')));
        extra.connect(path);
        expect(await Promise.race([closed, delay(700, 'open', { ref: false })])).toBe('closed');
        expect(await slot.run(request)).toMatchObject({ kind: 'success' });
        expect(run).toHaveBeenCalledTimes(1);
      } finally {
        extra.destroy();
        for (const socket of idle) socket.destroy();
        slot.release();
      }
    });
  });
});
