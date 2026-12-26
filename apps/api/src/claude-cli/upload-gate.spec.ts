/** 用本機連線驗證共用額度與資料關閉順序。 */
import { once } from 'node:events';
import { mkdtemp, rmdir } from 'node:fs/promises';
import { createConnection, createServer, Socket } from 'node:net';
import type { Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { uploadGateDescriptors } from '../upload-gate';
import { isPublicGateAddress } from './upload-gate-address';
import {
  documentUploadLimit,
  modelInputBytes,
  padTableSuggestionCopy,
  tableSuggestionUploadLimit,
} from './upload-gate-budget';
import { openGrant } from './upload-gate-client';
import { MAX_GRANT_BYTES } from './upload-gate-protocol';
import { openProxy } from './upload-gate-proxy';
import { createUploadGate } from './upload-gate';

const connectHeader =
  'CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost: api.anthropic.com:443\r\n\r\n';

function listen(server: Server, destination: string | number): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    if (typeof destination === 'string') server.listen(destination, resolve);
    else server.listen(destination, '127.0.0.1', resolve);
  });
}

async function until(check: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (check()) return;
    await delay(5);
  }
  throw new Error('FIXTURE_TIMEOUT');
}

function observe(socket: Socket) {
  const chunks: Buffer[] = [];
  socket.on('data', (chunk: Buffer) => chunks.push(chunk));
  const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
  socket.on('error', () => socket.destroy());
  return {
    socket,
    closed,
    bytes: () => Buffer.concat(chunks),
    text: () => Buffer.concat(chunks).toString(),
  };
}

async function fixture(useTcpData = false) {
  const root = await mkdtemp(join(tmpdir(), 'upload-gate-'));
  const path = (name: string) =>
    process.platform === 'win32'
      ? `\\\\.\\pipe\\${root.split('\\').at(-1)}-${name}`
      : join(root, name);
  const control = createServer({ allowHalfOpen: true });
  const data = createServer({ allowHalfOpen: true });
  const peer = createServer({ allowHalfOpen: true });
  let ack = true;
  let closeAfterRequest = true;
  const endpoints = new Set<Socket>();
  let dataSocket: Socket | undefined;
  const remote: ReturnType<typeof observe>[] = [];
  const known = [{ address: '8.8.8.8', family: 4 }];
  const resolve = jest.fn(() => Promise.resolve(known));
  const connect = jest.fn(() => {
    const address = peer.address();
    if (!address || typeof address === 'string') throw new Error('FIXTURE_ADDRESS');
    return createConnection({ host: '127.0.0.1', port: address.port, allowHalfOpen: true });
  });
  const gate = createUploadGate({ control, data, upstream: { resolve, connect } });
  data.on('connection', (socket) => {
    dataSocket = socket;
  });
  peer.on('connection', (socket) => {
    endpoints.add(socket);
    socket.once('close', () => endpoints.delete(socket));
    remote.push(observe(socket));
    socket.on('end', () => {
      if (closeAfterRequest) socket.end();
    });
    if (ack) socket.write('ack');
  });
  await Promise.all([
    listen(control, path('control')),
    listen(data, useTcpData ? 0 : path('data')),
    listen(peer, 0),
  ]);
  const proxy = await openProxy(path('data'));
  const dataAddress = data.address();
  const port =
    dataAddress && typeof dataAddress === 'object'
      ? dataAddress.port
      : Number(new URL(proxy.proxyUrl).port);

  return {
    control,
    data,
    peer,
    gate,
    known,
    resolve,
    connect,
    remote,
    firstRemote() {
      const first = remote[0];
      if (!first) throw new Error('FIXTURE_NO_UPSTREAM');
      return first;
    },
    lastDataSocket() {
      if (!dataSocket) throw new Error('FIXTURE_NO_DATA_SOCKET');
      return dataSocket;
    },
    proxy,
    port,
    silence: () => {
      ack = false;
    },
    allowDelayedReply: () => {
      closeAfterRequest = false;
    },
    controlClient: () => observe(createConnection(path('control'))),
    directDataClient: () => observe(createConnection(path('data'))),
    open: (limitBytes = 20, ms = 5_000, signal = new AbortController().signal) =>
      openGrant({ limitBytes, deadlineAtMs: Date.now() + ms, signal }, path('control')),
    dataClient: () => observe(createConnection({ host: '127.0.0.1', port })),
    async tunnel(head = '') {
      const client = this.dataClient();
      client.socket.write(connectHeader + head);
      await until(() => client.text().includes('ack'));
      return client;
    },
    async close() {
      await Promise.all([proxy.close(), gate.close()]);
      const closed = [...endpoints].map((socket) => once(socket, 'close'));
      await new Promise<void>((resolve) => {
        peer.close(() => resolve());
        for (const socket of endpoints) socket.destroy();
      });
      await Promise.all(closed);
      expect([
        control.listening,
        data.listening,
        peer.listening,
        gate.snapshot().connections,
        endpoints.size,
      ]).toEqual([false, false, false, 0, 0]);
      await rmdir(root);
    },
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

// 以實際本機連線跑協定、並行額度與關閉流程。Linux 使用 Unix socket，Windows 使用具名管道。
describe('上傳量限制程式', () => {
  let f: Fixture;

  beforeEach(async () => {
    f = await fixture();
  });
  afterEach(async () => {
    await f.close();
  });

  it('無額度、開立中與重啟後都拒絕舊資料連線', async () => {
    for (const pending of [undefined, f.controlClient()]) {
      pending?.socket.write('{"op":"open","version":1,');
      const client = f.dataClient();
      client.socket.write(connectHeader);
      await client.closed;
      expect(client.text()).toContain('403 Forbidden');
      pending?.socket.destroy();
    }
    await f.open();
    const active = await f.tunnel();
    await f.close();
    await active.closed;
    f = await fixture();
    const client = f.dataClient();
    client.socket.write(connectHeader);
    await client.closed;
    expect(client.text()).toContain('403 Forbidden');
    expect(f.resolve).not.toHaveBeenCalled();
  });

  it('第二份額度直接拒絕，控制斷線撤銷現有連線與額度', async () => {
    const first = await f.open();
    const active = await f.tunnel('abc');
    await expect(f.open()).rejects.toThrow('UPLOAD_GATE_UNAVAILABLE');
    expect(await first.stats()).toEqual({ bytes: 3, limit: 20, tripped: false });
    first.close();
    await Promise.all([active.closed, f.firstRemote().closed]);
    expect(first.lost.aborted).toBe(true);
    const second = await f.open();
    expect(await second.stats()).toEqual({ bytes: 0, limit: 20, tripped: false });
  });

  it.each([
    { version: 2 },
    { limitBytes: 0 },
    { limitBytes: -1 },
    { limitBytes: 3.5 },
    { limitBytes: MAX_GRANT_BYTES + 1 },
    { limitBytes: Number.MAX_SAFE_INTEGER + 1 },
    { deadlineAtMs: 1 },
    { deadlineAtMs: Number.MAX_SAFE_INTEGER },
  ])('拒絕無效的開立訊息 %j', async (invalid) => {
    const client = f.controlClient();
    client.socket.write(
      JSON.stringify({
        op: 'open',
        version: 1,
        limitBytes: 20,
        deadlineAtMs: Date.now() + 1_000,
        ...invalid,
      }) + '\n',
    );
    await client.closed;
    expect(client.text()).toBe('{"ok":false}\n');
  });

  it('超過 300 秒的期限被拒絕，已開立的額度到期後關閉兩端', async () => {
    await expect(f.open(20, 310_000)).rejects.toThrow('UPLOAD_GATE_UNAVAILABLE');
    const grant = await f.open(20, 400);
    const client = await f.tunnel();
    await Promise.all([client.closed, f.firstRemote().closed]);
    expect(grant.lost.aborted).toBe(true);
    await expect(grant.stats()).rejects.toThrow('UPLOAD_GATE_UNAVAILABLE');
  });

  it('取消後關閉雙邊，限制程式停用後控制用戶端收到 lost', async () => {
    const abort = new AbortController();
    const grant = await f.open(20, 5000, abort.signal);
    const active = await f.tunnel();
    abort.abort();
    await active.closed;
    expect(grant.lost.aborted).toBe(true);
    const second = await f.open();
    await f.gate.close();
    await until(() => second.lost.aborted);
  });

  it('控制斷線時取消等待中的轉送，舊位址不會用在新額度', async () => {
    const first = await f.open();
    let finishLookup!: (addresses: typeof f.known) => void;
    const resolved = new Promise<typeof f.known>((resolve) => {
      finishLookup = resolve;
    });
    f.resolve.mockReturnValueOnce(resolved);
    const client = f.dataClient();
    client.socket.write(connectHeader + '舊資料');
    await until(() => f.resolve.mock.calls.length === 1);
    const oldSocket = f.lastDataSocket();
    first.close();
    await client.closed;
    const second = await f.open();
    const next = f.dataClient();
    next.socket.write(connectHeader + 'new');
    await until(() => f.lastDataSocket() !== oldSocket && f.lastDataSocket().isPaused());
    expect(f.resolve).toHaveBeenCalledTimes(1);
    expect(f.connect).not.toHaveBeenCalled();
    finishLookup(f.known);
    await until(() => f.remote[0]?.text() === 'new');
    expect(f.resolve).toHaveBeenCalledTimes(2);
    expect(f.connect).toHaveBeenCalledTimes(1);
    expect(await second.stats()).toEqual({ bytes: 3, limit: 20, tripped: false });
  });

  it('控制端第 5 條與資料端第 9 條連線立即關閉並計數', async () => {
    const owners = Array.from({ length: 4 }, () => f.controlClient());
    await until(() => f.gate.snapshot().connections === 4);
    const deniedControl = f.controlClient();
    await deniedControl.closed;
    expect(deniedControl.text()).toBe('');
    expect(f.gate.snapshot()).toEqual({ denied: 1, connections: 4 });

    for (const owner of owners) owner.socket.destroy();
    await until(() => f.gate.snapshot().connections === 0);
    await f.open();
    const clients = Array.from({ length: 8 }, () => f.directDataClient());
    await until(() => f.gate.snapshot().connections === 9);
    const deniedData = f.directDataClient();
    await deniedData.closed;
    expect(deniedData.text()).toBe('');
    expect(f.gate.snapshot()).toEqual({ denied: 2, connections: 9 });
    expect(f.resolve).not.toHaveBeenCalled();
    for (const client of clients) client.socket.destroy();
  });

  it('代理立即關閉第 9 條連線，拒絕數不混入限制程式', async () => {
    await f.open();
    const clients = Array.from({ length: 8 }, () => f.dataClient());
    await until(() => f.gate.snapshot().connections === 9);
    const denied = f.dataClient();
    await denied.closed;
    expect(denied.text()).toBe('');
    expect(f.proxy.snapshot().denied).toBe(1);
    expect(f.gate.snapshot()).toEqual({ denied: 0, connections: 9 });
    for (const client of clients) client.socket.destroy();
  });

  it('同額度多條連線共用一次查詢，停用時不等待未完成的查詢', async () => {
    await f.open();
    f.resolve.mockReturnValueOnce(new Promise(() => undefined));
    const clients = Array.from({ length: 4 }, () => {
      const client = f.dataClient();
      client.socket.write(connectHeader);
      return client;
    });
    await until(() => f.gate.snapshot().connections === 5 && f.lastDataSocket().isPaused());
    expect(f.resolve).toHaveBeenCalledTimes(1);
    expect(f.connect).not.toHaveBeenCalled();
    const started = performance.now();
    await f.gate.close();
    expect(performance.now() - started).toBeLessThan(1000);
    await Promise.all(clients.map(({ closed }) => closed));
  });

  it('等到分段標頭完整才查詢，第二段後的密文也計入額度', async () => {
    const grant = await f.open();
    const client = f.dataClient();
    client.socket.write('CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost:');
    await until(() => f.gate.snapshot().connections === 2);
    const dataSocket = f.lastDataSocket();
    await until(() => dataSocket.bytesRead > 0);
    expect(f.resolve).not.toHaveBeenCalled();
    expect(await grant.stats()).toEqual({ bytes: 0, limit: 20, tripped: false });

    client.socket.write(' api.anthropic.com:443\r\n\r\nabc');
    await until(() => f.remote[0]?.text() === 'abc');
    expect(f.resolve).toHaveBeenCalledTimes(1);
    expect(await grant.stats()).toEqual({ bytes: 3, limit: 20, tripped: false });
  });

  it('上游 TCP 等待連線完成時撤銷，晚到的完成事件也不能開始轉送', async () => {
    const grant = await f.open();
    const pending = new Socket();
    const closed = once(pending, 'close');
    const write = jest.spyOn(pending, 'write');
    f.connect.mockReturnValueOnce(pending);
    const client = f.dataClient();
    client.socket.write(connectHeader + 'pending');
    await until(() => f.connect.mock.calls.length === 1);
    expect(await grant.stats()).toEqual({ bytes: 0, limit: 20, tripped: false });
    grant.close();
    await Promise.all([client.closed, closed]);
    pending.emit('connect');
    expect(write).not.toHaveBeenCalled();
    expect(client.text()).toBe('');
  });

  it('背壓期間撤銷後，不再寫入，也不會送出仍在等待的資料', async () => {
    const request = Buffer.alloc(256 * 1024, 0x61);
    const grant = await f.open(2 * request.length);
    const client = await f.tunnel();
    const upstream: unknown = f.connect.mock.results[0]?.value;
    if (!(upstream instanceof Socket)) throw new Error('FIXTURE_NO_SOCKET');
    const write = jest.spyOn(upstream, 'write');
    upstream.cork();
    client.socket.write(request);
    await until(() => upstream.writableNeedDrain && f.lastDataSocket().isPaused());
    const before = write.mock.calls.length;
    expect((await grant.stats()).bytes).toBeGreaterThan(0);
    expect(f.firstRemote().bytes().length).toBe(0);

    client.socket.write('late');
    grant.close();
    await Promise.all([client.closed, f.firstRemote().closed]);
    upstream.uncork();
    upstream.emit('drain');
    expect(write).toHaveBeenCalledTimes(before);
    expect(f.firstRemote().bytes().length).toBe(0);
  });

  it('CONNECT 首段和後續區塊共用額度，恰好等於上限可送，多 1 位元組整塊拒絕', async () => {
    const grant = await f.open(6);
    const client = await f.tunnel('abc');
    client.socket.write('def');
    await until(() => f.firstRemote().text() === 'abcdef');
    expect(await grant.stats()).toEqual({ bytes: 6, limit: 6, tripped: false });
    client.socket.write('g');
    await client.closed;
    expect(await grant.stats()).toEqual({ bytes: 6, limit: 6, tripped: true });
    expect(f.firstRemote().text()).toBe('abcdef');
  });

  it.each(['同一條', '並行', '重連'])('%s連線的第 2 份送不完', async (mode) => {
    const grant = await f.open(14);
    const first = await f.tunnel('0123456789');
    await until(() => f.firstRemote().text() === '0123456789');
    if (mode === '重連') {
      first.socket.destroy();
      await f.firstRemote().closed;
    }
    const second = mode === '同一條' ? first : await f.tunnel();
    expect(f.resolve).toHaveBeenCalledTimes(1);
    second.socket.write('0123456789');
    await Promise.all([first.closed, second.closed, ...f.remote.map(({ closed }) => closed)]);
    expect(f.remote.reduce((bytes, connection) => bytes + connection.bytes().length, 0)).toBe(10);
    expect(await grant.stats()).toEqual({ bytes: 10, limit: 14, tripped: true });
  });

  it.each([
    'GET api.anthropic.com:443',
    'CONNECT www.anthropic.com:443',
    'CONNECT api.anthropic.com:80',
    'CONNECT 8.8.8.8:443',
    'CONNECT [2606:4700::1111]:443',
    'CONNECT api.anthropic.com.:443',
    'connect api.anthropic.com:443',
    'CONNECT  api.anthropic.com:443',
  ])('拒絕並計數 %s', async (line) => {
    const grant = await f.open();
    const client = f.dataClient();
    client.socket.write(line + ' HTTP/1.1\r\n\r\n');
    await client.closed;
    expect(client.text()).toContain('403 Forbidden');
    expect(f.gate.snapshot().denied).toBe(1);
    expect(f.resolve).not.toHaveBeenCalled();
    expect((await grant.stats()).bytes).toBe(0);
  });

  it.each([
    ['127.0.0.1', 4],
    ['10.0.0.1', 4],
    ['172.31.0.1', 4],
    ['192.168.0.1', 4],
    ['169.254.1.1', 4],
    ['100.64.0.1', 4],
    ['224.0.0.1', 4],
    ['240.0.0.1', 4],
    ['0.1.2.3', 4],
    ['192.0.2.1', 4],
    ['198.18.0.1', 4],
    ['255.255.255.255', 4],
    ['::', 6],
    ['::1', 6],
    ['fc00::1', 6],
    ['fe80::1', 6],
    ['ff02::1', 6],
    ['::ffff:8.8.8.8', 6],
    ['::ffff:0808:0808', 6],
    ['::ffff:127.0.0.1', 6],
    ['64:ff9b::a00:1', 6],
    ['2001:db8::1', 6],
    ['2002:7f00:1::1', 6],
    ['3fff::1', 6],
  ])('解析結果含 %s 時拒絕整組位址', async (address, family) => {
    f.known.push({ address, family });
    await f.open();
    const client = f.dataClient();
    client.socket.write(connectHeader);
    await client.closed;
    expect(client.text()).toContain('403 Forbidden');
    expect(f.connect).not.toHaveBeenCalled();
  });

  it('只連剛檢查的位址，上游沒傳回任何位元組就斷線時撤銷額度', async () => {
    f.silence();
    const grant = await f.open();
    const client = f.dataClient();
    client.socket.write(connectHeader);
    await until(() => client.text().includes('200 Connection established'));
    expect(f.resolve).toHaveBeenCalledTimes(1);
    expect(f.connect).toHaveBeenCalledWith({ address: '8.8.8.8', family: 4 });
    expect(isPublicGateAddress({ address: '2606:4700::1111', family: 6 })).toBe(true);
    f.firstRemote().socket.end();
    await Promise.all([client.closed, f.firstRemote().closed]);
    await until(() => grant.lost.aborted);
  });

  it('以背壓暫停雙向讀取，半關閉後仍能完整傳回回覆', async () => {
    // Windows 具名管道只能整條關閉，改用本機 TCP 驗證核心的半關閉。
    if (process.platform === 'win32') {
      await f.close();
      f = await fixture(true);
    }
    const request = Buffer.alloc(256 * 1024, 0x61);
    const reply = Buffer.alloc(256 * 1024, 0x62);
    const grant = await f.open(request.length);
    f.allowDelayedReply();
    const client = await f.tunnel();
    const upstream: unknown = f.connect.mock.results[0]?.value;
    if (!(upstream instanceof Socket)) throw new Error('FIXTURE_NO_SOCKET');
    const write = jest.spyOn(upstream, 'write');
    upstream.cork();
    const remote = f.firstRemote();
    remote.socket.pause();
    client.socket.end(request);
    await until(() => write.mock.results.some(({ value }) => value === false));
    upstream.uncork();
    remote.socket.resume();
    if (!remote.socket.readableEnded) await once(remote.socket, 'end');
    expect(remote.bytes().equals(request)).toBe(true);
    const dataSocket = f.lastDataSocket();
    const downstreamWrite = jest.spyOn(dataSocket, 'write');
    dataSocket.cork();
    client.socket.pause();
    remote.socket.end(reply);
    await until(() => downstreamWrite.mock.results.some(({ value }) => value === false));
    dataSocket.uncork();
    client.socket.resume();
    await client.closed;
    expect(client.bytes().subarray(-reply.length).equals(reply)).toBe(true);
    expect(await grant.stats()).toEqual({
      bytes: request.length,
      limit: request.length,
      tripped: false,
    });
  });

  it('關閉代理會關閉已接收的連線與本機埠', async () => {
    await f.open();
    const client = await f.tunnel();
    await f.proxy.close();
    await Promise.all([client.closed, f.firstRemote().closed]);
    const rejected = f.dataClient();
    await rejected.closed;
    expect(rejected.text()).toBe('');
  });
});

// 故意以錯誤的 systemd 欄位開啟入口，並用序列化資料檢查公式的邊界。
describe('啟動與額度計算', () => {
  const env = { LISTEN_PID: '123', LISTEN_FDS: '2', LISTEN_FDNAMES: 'data:control' };

  it('依名稱而非順序選擇接收端', () => {
    expect(uploadGateDescriptors(env, 123)).toEqual({ control: 4, data: 3 });
  });

  it.each([
    { LISTEN_PID: '124' },
    { LISTEN_FDS: '1' },
    { LISTEN_FDNAMES: 'other:data' },
    { LISTEN_FDNAMES: 'data:data' },
    { LISTEN_FDNAMES: 'control:data:extra' },
  ])('啟動資料 %j 不符時拒絕', (invalid) => {
    expect(() => uploadGateDescriptors({ ...env, ...invalid }, 123)).toThrow(
      'UPLOAD_GATE_ACTIVATION',
    );
  });

  it('文件額度包含提示與格式，小圖超過安全比例時整份拒絕', () => {
    const systemPrompt = '提示\n"標題"\u0000';
    const jsonSchema = '{"type":"object",\n"description":"格式"}';
    const input = 'a'.repeat(128 * 1024);
    const fixedBytes =
      Buffer.byteLength(JSON.stringify(systemPrompt)) +
      Buffer.byteLength(JSON.stringify(jsonSchema));
    expect(modelInputBytes({ input: '"已編碼"\n', systemPrompt, jsonSchema })).toBe(
      Buffer.byteLength('"已編碼"\n') + fixedBytes,
    );
    expect(documentUploadLimit({ input, systemPrompt, jsonSchema }, input.length)).toBe(
      Math.ceil((input.length + fixedBytes + 32 * 1024) * 1.25),
    );
    expect(() =>
      documentUploadLimit({ input: 'a'.repeat(1200), systemPrompt, jsonSchema }, 1200),
    ).toThrow('UPLOAD_GATE_BUDGET');
  });

  it('欄位建議以位元組檢查副本大小，上限涵蓋 4,096 位元組副本', () => {
    expect(tableSuggestionUploadLimit('欄'.repeat(1365) + 'A')).toBe(18432);
    expect(() => tableSuggestionUploadLimit('欄')).toThrow('UPLOAD_GATE_BUDGET');
    expect(padTableSuggestionCopy('欄'.repeat(1365))).toBe('欄'.repeat(1365) + ' ');
    expect(() => padTableSuggestionCopy('欄'.repeat(1365) + 'AB')).toThrow('UPLOAD_GATE_BUDGET');
    const padded = padTableSuggestionCopy('{"欄名":"金額"}');
    expect(Buffer.byteLength(padded)).toBe(4096);
    expect(JSON.parse(padded)).toEqual({ 欄名: '金額' });
    expect(tableSuggestionUploadLimit(padded)).toBe(18432);
  });
});
