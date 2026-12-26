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
    socket.write('CONNECT api.anthropic.com:443 HTTP/1.1\r\n\r\n');
    await closed;
    return Buffer.concat(content).toString();
  } finally {
    socket.destroy();
  }
}

const describeLinux = process.platform === 'linux' ? describe : describe.skip;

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
          'data:text/javascript,process.env.LISTEN_PID%3DString(process.pid)',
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
      child.stderr?.resume();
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
        try {
          expect(await grant.stats()).toEqual({ bytes: 0, limit: 20, tripped: false });
          expect(child.kill('SIGTERM')).toBe(true);
          expect(await exited).toEqual({ code: 0, signal: null });
        } finally {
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
