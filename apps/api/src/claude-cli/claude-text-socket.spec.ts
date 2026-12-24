/** 用本機連線驗證訊框上限、回應格式及接收端重啟時的清理確認。 */
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createConnection, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AI_WIRE_JSON_SCHEMA } from '../ai/ai-wire-format';
import * as cli from './claude-cli';
import {
  createClaudeTextConnectionHandler,
  probeClaudeText,
  requestClaudeText,
} from './claude-text-socket';
import {
  CLAUDE_TEXT_MAX_REQUEST_BYTES,
  CLAUDE_TEXT_MAX_RESPONSE_BYTES,
  type ClaudeTextRequest,
} from './claude-text-wire';

/** 不需要啟動替身 CLI 就可隔離測試連線的拒絕路徑。 */
describe('Claude 文字連線', () => {
  let directory: string;
  let path: string;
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

  it.each([
    ['過大的未完成請求', () => Buffer.alloc(CLAUDE_TEXT_MAX_REQUEST_BYTES + 1, 97)],
    ['無效 UTF-8', () => Buffer.from([255, 10])],
    ['無效格式', () => Buffer.from('{"version":2}\n')],
    ['同一訊框之後再送一個請求', () => Buffer.from((JSON.stringify(input()) + '\n').repeat(2))],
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
  ])('拒絕%s並標記清理未確認', async (_label, reply) => {
    await withServer(
      (socket) => {
        socket.on('error', () => undefined);
        socket.once('data', () => socket.end(reply));
      },
      async () => {
        expect(await requestClaudeText(path, input(), new AbortController().signal)).toMatchObject({
          kind: 'termination_unconfirmed',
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
        expect(await probeClaudeText(path, result.recoveryId)).toBe(false);
        expect(await probeClaudeText(path, result.recoveryId)).toBe(true);
        return result.recoveryId;
      },
    );
    await withServer(createClaudeTextConnectionHandler(process.execPath), async () => {
      expect(await probeClaudeText(path, recoveryId)).toBe(false);
    });
    expect(run).toHaveBeenCalledTimes(1);
  });
});
