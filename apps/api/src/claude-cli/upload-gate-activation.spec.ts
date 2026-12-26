/** 讓 Linux 子程序從父程序繼承 2 個 Unix 接收端。 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rename, rm } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import type { Server } from 'node:net';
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

async function deniedData(path: string): Promise<string> {
  const socket = createConnection(path);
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
      error instanceof Error &&
      'code' in error &&
      error.code === 'ECONNRESET' &&
      text.includes('403 Forbidden')
    )
      return text;
    throw error;
  } finally {
    socket.destroy();
  }
}

const describeLinux = process.platform === 'linux' ? describe : describe.skip;

// 模擬尚未完成的系統查詢，讓子程序無須查詢真實網域。
const childSetup = `
  import dns from 'node:dns/promises';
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

    try {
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
          '--import',
          `data:text/javascript,${encodeURIComponent(childSetup)}`,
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
        expect(await deniedData(dataPath)).toContain('403 Forbidden');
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
