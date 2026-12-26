/** 讓 Linux 子程序從父程序繼承 2 個 Unix 接收端。 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import type { Server, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openGrant } from './upload-gate-client';

async function listen(server: Server, path: string): Promise<void> {
  server.listen(path);
  await once(server, 'listening');
}

function inheritedDescriptor(server: Server): number {
  const handle: unknown = Reflect.get(server, '_handle');
  if (!handle || typeof handle !== 'object' || !('fd' in handle) || typeof handle.fd !== 'number')
    throw new Error('FIXTURE_NO_DESCRIPTOR');
  return handle.fd;
}

function close(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

async function deniedData(socket: Socket): Promise<string> {
  const content: Buffer[] = [];
  socket.on('data', (chunk: Buffer) => content.push(chunk));
  const closed = once(socket, 'close', { signal: AbortSignal.timeout(5_000) });
  try {
    // 即使無額度時誤放行，標頭未送完也不會發起查詢。
    socket.write('CONNECT api.anthropic.com:443');
    await closed;
    return Buffer.concat(content).toString();
  } catch (error) {
    const text = Buffer.concat(content).toString();
    if (
      text.startsWith('HTTP/1.1 403 Forbidden\r\n') &&
      text.includes('\r\n\r\n') &&
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'ECONNRESET'
    )
      return text;
    throw error;
  } finally {
    socket.destroy();
  }
}

// 用本機 TCP 重現讀完拒絕回覆後收到的原生連線重設。
describe('資料端拒絕回覆', () => {
  it('讀完 403 後接受連線重設，沒收到 403 就保留錯誤', async () => {
    const response = 'HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n';
    const sockets = new Set<Socket>();
    const server = createServer((socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
      socket.resume();
    });
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('FIXTURE_NO_TCP_ADDRESS');

      for (const withResponse of [false, true]) {
        const incoming = new Promise<Socket>((resolve) => server.once('connection', resolve));
        const client = createConnection({ host: '127.0.0.1', port: address.port });
        sockets.add(client);
        client.once('close', () => sockets.delete(client));
        const reset = once(client, 'error');
        const denied = deniedData(client);
        const checked = withResponse
          ? expect(denied).resolves.toBe(response)
          : expect(denied).rejects.toMatchObject({ code: 'ECONNRESET' });
        const peer = await incoming;
        if (withResponse) {
          const received = new Promise<void>((resolve) => {
            let bytes = 0;
            client.on('data', (chunk: Buffer) => {
              bytes += chunk.length;
              if (bytes >= response.length) resolve();
            });
          });
          peer.write(response);
          await received;
        }
        peer.resetAndDestroy();
        await Promise.all([
          checked,
          expect(reset).resolves.toEqual([expect.objectContaining({ code: 'ECONNRESET' })]),
        ]);
      }
    } finally {
      for (const socket of sockets) socket.destroy();
      await close(server);
    }
  });
});

const describeLinux = process.platform === 'linux' ? describe : describe.skip;

// 模擬尚未完成的系統查詢，讓子程序無須查詢真實網域。
// 用 -r 載入。--import 會讓入口改走 ESM，找不到沒寫副檔名的模組。
const childSetup = `
  const dns = require('node:dns/promises');
  process.env.LISTEN_PID = String(process.pid);
  dns.lookup = () => new Promise(() => {
    setTimeout(() => {}, 30_000);
    process.stderr.write('FIXTURE_LOOKUP_PENDING\\n');
  });
`;

// 驗證真實入口接手檔案型連線、接受控制指令並處理 SIGTERM。
describeLinux('systemd 接收端啟用', () => {
  it('繼承描述符 3 和 4，未開額度回 403，收到 SIGTERM 結束碼為 0', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'gate-activation-'));
    const data = createServer();
    const control = createServer();
    const dataPath = join(directory, 'data.sock');
    const controlPath = join(directory, 'control.sock');
    const setupPath = join(directory, 'setup.cjs');

    try {
      await writeFile(setupPath, childSetup);
      await Promise.all([
        listen(data, dataPath + '.parent'),
        listen(control, controlPath + '.parent'),
      ]);
      // 父程序關閉時只會移除舊檔名。新檔名保留給持有同一接收端的子程序。
      await Promise.all([
        rename(dataPath + '.parent', dataPath),
        rename(controlPath + '.parent', controlPath),
      ]);
      const child = spawn(
        process.execPath,
        [
          '-r',
          require.resolve('ts-node/register/transpile-only'),
          '-r',
          setupPath,
          join(__dirname, '../upload-gate.ts'),
        ],
        {
          env: {
            LISTEN_FDS: '2',
            LISTEN_FDNAMES: 'data:control',
            TS_NODE_PROJECT: join(__dirname, '../../tsconfig.json'),
          },
          stdio: [
            'ignore',
            'ignore',
            'pipe',
            inheritedDescriptor(data),
            inheritedDescriptor(control),
          ],
        },
      );
      const lookupPending = new Promise<void>((resolve) => {
        let message = '';
        child.stderr?.on('data', (chunk: Buffer) => {
          message += chunk.toString();
          if (message.includes('FIXTURE_LOOKUP_PENDING')) resolve();
        });
      });
      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolve, reject) => {
          child.once('error', reject);
          child.once('close', (code, signal) => resolve({ code, signal }));
        },
      );
      const watchdog = setTimeout(() => child.kill('SIGKILL'), 15_000);

      try {
        await Promise.all([once(child, 'spawn'), close(data), close(control)]);
        expect(await deniedData(createConnection(dataPath))).toContain('403 Forbidden');
        const grant = await openGrant(
          {
            limitBytes: 20,
            deadlineAtMs: Date.now() + 10_000,
            signal: AbortSignal.timeout(10_000),
          },
          controlPath,
        );
        const pendingClient = createConnection(dataPath);
        pendingClient.on('error', () => pendingClient.destroy());
        try {
          expect(await grant.stats()).toEqual({ bytes: 0, limit: 20, tripped: false });
          pendingClient.write('CONNECT api.anthropic.com:443 HTTP/1.1\r\n\r\n');
          await Promise.race([
            lookupPending,
            exited.then(() => {
              throw new Error('FIXTURE_NO_PENDING_LOOKUP');
            }),
          ]);
          const stoppingAt = performance.now();
          expect(child.kill('SIGTERM')).toBe(true);
          expect(await exited).toEqual({ code: 0, signal: null });
          expect(performance.now() - stoppingAt).toBeLessThan(1000);
        } finally {
          pendingClient.destroy();
          grant.close();
        }
      } finally {
        clearTimeout(watchdog);
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        await exited;
      }
    } finally {
      await Promise.all([close(data), close(control)]);
      await rm(directory, { recursive: true, force: true });
    }
  }, 20_000);
});
