/** 用連線對端送出不可信回應，驗證 API 自己的限制與錯誤分類。 */
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import net, { type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  encodeRecognizerFrame,
  recognizerResponseBytes,
} from '../claude-cli/import-recognizer-wire';
import { ImportRecognizerClient } from './import-recognizer-client';

/** 使用本機連線模擬錯誤服務，拒收過大、錯形和未完成的回應。 */
describe('辨識用戶端的連線邊界', () => {
  let folder: string;
  let path: string;
  let server: net.Server | undefined;
  let socket: Socket | undefined;
  let client: ImportRecognizerClient;
  let abort: AbortController;

  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), 'ledger-client-fixture-'));
    path =
      process.platform === 'win32' ? `\\\\.\\pipe\\ledger-${randomUUID()}` : join(folder, 'socket');
    client = new ImportRecognizerClient(path, ({ limitBytes }) =>
      Promise.resolve({
        stats: () => Promise.resolve({ bytes: 1, limit: limitBytes, tripped: false }),
        lost: new AbortController().signal,
        close: () => undefined,
      }),
    );
    abort = new AbortController();
    server = undefined;
    socket = undefined;
  });

  afterEach(async () => {
    abort.abort();
    socket?.destroy();
    if (server) await new Promise<void>((resolve) => server?.close(() => resolve()));
    jest.restoreAllMocks();
    await rm(folder, { recursive: true, force: true });
  });

  function claim() {
    return client.claim({
      signal: abort.signal,
      deadlineAtMs: Date.now() + 5_000,
      uploadLimitBytes: 100,
    });
  }

  async function listen(reply: string, end = true) {
    server = net.createServer((peer) => {
      socket = peer;
      peer.on('error', () => undefined);
      peer.once('data', () => {
        peer.write(encodeRecognizerFrame({ kind: 'READY' }));
        peer.once('data', () => {
          if (end) peer.end(reply);
          else peer.write(reply);
        });
      });
    });
    server.listen(path);
    await once(server, 'listening');
  }

  it('連線檔不存在時為失敗', async () => {
    await expect(claim()).resolves.toMatchObject({ kind: 'failed', failure: { kind: 'OTHER' } });
  });

  it('作業系統拒絕開啟連線檔時為失敗', async () => {
    jest.spyOn(net, 'createConnection').mockImplementation(() => {
      const peer = new net.Socket();
      queueMicrotask(() => peer.destroy(Object.assign(new Error('fixture'), { code: 'EACCES' })));
      return peer;
    });
    await expect(claim()).resolves.toMatchObject({ kind: 'failed', failure: { kind: 'OTHER' } });
  });

  it.each([
    ['', 'busy'],
    ['{"kind":"REA', 'failed'],
  ] as const)('開場只收到 %j 就結束時判為 %s', async (data, kind) => {
    server = net.createServer((peer) => {
      socket = peer;
      peer.once('data', () => peer.end(data));
    });
    server.listen(path);
    await once(server, 'listening');
    await expect(claim()).resolves.toMatchObject({ kind });
  });

  it('開場收到拒絕回覆後連線重設時，判為失敗', async () => {
    const reply = encodeRecognizerFrame({ kind: 'error', code: 'not_configured' });
    // 本機 TCP 連線在 Windows 和 Linux 都能由對端主動重設。
    server = net.createServer((peer) => {
      socket = peer;
      peer.once('data', () => peer.write(reply));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('fixture_no_address');
    const connect = net.createConnection;
    jest
      .spyOn(net, 'createConnection')
      .mockImplementation(() => connect({ host: '127.0.0.1', port: address.port }));

    const pending = claim();
    const apiSocket = jest.mocked(net.createConnection).mock.results[0]?.value as Socket;
    const chunks: Buffer[] = [];
    // 收完整回覆後才重設，確保用戶端已記錄收到位元組。
    for await (const chunk of apiSocket.iterator({
      destroyOnReturn: false,
    }) as AsyncIterable<Buffer>) {
      chunks.push(chunk);
      if (Buffer.concat(chunks).length >= Buffer.byteLength(reply)) break;
    }
    expect(Buffer.concat(chunks).toString()).toBe(reply);
    const reset = once(apiSocket, 'error');
    socket?.resetAndDestroy();
    expect((await reset)[0]).toMatchObject({ code: 'ECONNRESET' });
    await expect(pending).resolves.toMatchObject({ kind: 'failed', failure: { kind: 'OTHER' } });
  });

  it.each([
    ['跨過期限', 'TIMEOUT'],
    ['同步取消', 'OTHER'],
  ] as const)('關閉額度時%s，拒收完整回應', async (scenario, kind) => {
    const now = performance.now.bind(performance);
    let elapsed = 0;
    jest.spyOn(performance, 'now').mockImplementation(() => now() + elapsed);
    const close = jest.fn(() => {
      if (scenario === '跨過期限') elapsed = 6_000;
      else abort.abort();
    });
    client = new ImportRecognizerClient(path, ({ limitBytes }) =>
      Promise.resolve({
        stats: () => Promise.resolve({ bytes: 1, limit: limitBytes, tripped: false }),
        lost: new AbortController().signal,
        close,
      }),
    );
    await listen(encodeRecognizerFrame({ kind: 'tableSuggestion', suggestion: 'fixture' }));
    const result = await claim();
    if (result.kind !== 'ready') throw new Error('fixture_not_ready');
    await expect(result.slot.prepareSuggestion('fixture')()).rejects.toMatchObject({ kind });
    expect(close).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      'invalid shape',
      encodeRecognizerFrame({ kind: 'document', pages: [{ page: 1, rows: [{}] }] }),
      'INVALID_FORMAT',
    ],
    [
      'wrong page',
      encodeRecognizerFrame({ kind: 'document', pages: [{ page: 2, rows: [] }] }),
      'INVALID_FORMAT',
    ],
    ['additional frame', '{"kind":"document","pages":[]}\n{}\n', 'INVALID_FORMAT'],
    ['too many bytes', ' '.repeat(recognizerResponseBytes + 2), 'OUTPUT_TOO_LONG'],
    ['partial response', '{"kind":"doc', 'OTHER'],
  ])('拒收異常回應 %s', async (_, data, kind) => {
    await listen(data);
    const result = await claim();
    if (result.kind !== 'ready') throw new Error('fixture_not_ready');
    await expect(
      result.slot.prepareDocument({
        sourceType: 'PDF',
        pages: [{ page: 1, png: Buffer.from('fixture') }],
      })(),
    ).rejects.toMatchObject({ kind });
  });

  it('完整回應後若仍有資料抵達，也拒收', async () => {
    await listen(encodeRecognizerFrame({ kind: 'tableSuggestion', suggestion: 'fixture' }), false);
    const result = await claim();
    if (result.kind !== 'ready') throw new Error('fixture_not_ready');
    const pending = expect(result.slot.prepareSuggestion('fixture')()).rejects.toMatchObject({
      kind: 'INVALID_FORMAT',
    });
    // 等第一個寫入送到，再送第 2 個框架。
    const peer = socket;
    if (!peer) throw new Error('fixture_not_connected');
    await new Promise<void>((resolve) => peer.once('data', () => resolve()));
    peer.end('{}\n');
    await pending;
  });

  it('收到付費用量後，即使尚未收完連線就取消，也停止領取名額', async () => {
    await listen(encodeRecognizerFrame({ kind: 'error', code: 'extra_usage' }), false);
    const connect = net.createConnection;
    let apiSocket: Socket | undefined;
    const connection = jest.spyOn(net, 'createConnection').mockImplementation((options) => {
      apiSocket = connect(options);
      return apiSocket;
    });
    const result = await claim();
    if (result.kind !== 'ready' || !apiSocket) throw new Error('fixture_not_connected');
    const received = once(apiSocket, 'data');
    const pending = expect(result.slot.prepareSuggestion('fixture')()).rejects.toMatchObject({
      kind: 'OTHER',
    });
    await received;
    abort.abort();
    await pending;
    await expect(
      client.claim({
        signal: new AbortController().signal,
        deadlineAtMs: Date.now() + 5_000,
        uploadLimitBytes: 100,
      }),
    ).resolves.toMatchObject({ kind: 'failed' });
    expect(connection).toHaveBeenCalledTimes(1);
  });
});
