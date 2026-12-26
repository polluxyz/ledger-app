/** 檢查辨識入口及用戶端會在讀取或傳送前拒絕串流除錯。 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs, { type Stats } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runImportRecognizer } from '../import-recognizer';
import * as debug from './import-recognizer-debug';
import { encodeRecognizerFrame } from './import-recognizer-wire';

/** 以替身驗證同步寫入失敗時，入口仍只以固定錯誤碼退出。 */
describe('辨識入口的同步拒絕', () => {
  it('寫入失敗也不建立 Socket，標準錯誤只寫固定錯誤碼', async () => {
    const platform = process.platform;
    const exitCode = process.exitCode;
    Object.defineProperty(process, 'platform', { value: 'linux' });
    jest.spyOn(debug, 'hasUnsafeRecognizerDebug').mockReturnValue(true);
    jest.spyOn(fs, 'fstatSync').mockReturnValue({ isSocket: () => true } as Stats);
    const write = jest.spyOn(fs, 'writeSync').mockImplementation(() => {
      throw new Error('fixture');
    });
    const stderr = jest.spyOn(process.stderr, 'write').mockReturnValue(true);
    const socket = jest.spyOn(net, 'Socket').mockImplementation(() => {
      throw new Error('fixture');
    });
    try {
      await runImportRecognizer();
      expect(write).toHaveBeenCalledWith(0, '{"kind":"error","code":"not_configured"}\n');
      expect(socket).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
      expect(stderr.mock.calls).toEqual([['not_configured\n']]);
    } finally {
      jest.restoreAllMocks();
      Object.defineProperty(process, 'platform', { value: platform });
      process.exitCode = exitCode;
    }
  });
});

/** 以真實除錯子程序驗證入站拒絕與出站未建立連線。 */
describe('辨識連線的除錯保護', () => {
  it.each(['stream', 'str*'])(
    '用戶端在 NODE_DEBUG=%s 時拒絕領件，連線數為 0',
    async (nodeDebug) => {
      const folder = await mkdtemp(join(tmpdir(), 'ledger-recognizer-debug-'));
      const path =
        process.platform === 'win32'
          ? `\\\\.\\pipe\\ledger-${randomUUID()}`
          : join(folder, 'socket');
      const script = `
      const { createServer } = require('node:net');
      const { ImportRecognizerClient } = require('./src/imports/import-recognizer-client');
      const path = process.argv[1];
      let connections = 0;
      const server = createServer({ pauseOnConnect: true }, (socket) => {
        connections++;
        socket.destroy();
      });
      server.listen(path, async () => {
        const client = new ImportRecognizerClient(path, () => Promise.reject(new Error('fixture')));
        const result = await client.claim({
          signal: new AbortController().signal, deadlineAtMs: Date.now() + 5000, uploadLimitBytes: 10,
        });
        server.close(() =>
          process.send({ kind: result.kind, connected: connections }, () => process.disconnect()));
      });
    `;
      const child = spawn(
        process.execPath,
        ['-r', 'ts-node/register/transpile-only', '-e', script, path],
        {
          cwd: resolve(__dirname, '../..'),
          env: { ...process.env, NODE_DEBUG: nodeDebug },
          stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        },
      );
      const closed = once(child, 'close');
      try {
        const claim: unknown = (
          await once(child, 'message', { signal: AbortSignal.timeout(10_000) })
        )[0];
        expect(claim).toEqual({ kind: 'failed', connected: 0 });
        expect((await closed)[0]).toBe(0);
      } finally {
        child.kill();
        await closed;
        await rm(folder, { recursive: true, force: true });
      }
    },
    15_000,
  );

  (process.platform === 'linux' ? it : it.skip).each(['stream', 'str*'])(
    '入口在 NODE_DEBUG=%s 時回覆拒絕，對端停讀也能自行退出',
    async (nodeDebug) => {
      const folder = await mkdtemp(join(tmpdir(), 'ledger-recognizer-debug-'));
      const path = join(folder, 'socket');
      const marker = 'PrivData41';
      const server = net.createServer({ pauseOnConnect: true });
      let child: ReturnType<typeof spawn> | undefined;
      let incoming: net.Socket | undefined;
      let peer: net.Socket | undefined;
      const signal = AbortSignal.timeout(10_000);
      try {
        server.listen(path);
        await once(server, 'listening', { signal });
        const accepted = once(server, 'connection', { signal });
        const activePeer = net.createConnection(path);
        peer = activePeer;
        // 在連線完成前停讀，讓作業系統保留回應到子程序退出後。
        activePeer.pause();
        const reply: Buffer[] = [];
        let peerError: NodeJS.ErrnoException | undefined;
        activePeer.on('error', (error: NodeJS.ErrnoException) => {
          peerError = error;
        });
        const peerClosed = new Promise<void>((done) => activePeer.once('close', done));
        [incoming] = (await accepted) as [net.Socket];
        await new Promise<void>((done, reject) => {
          activePeer.write(
            encodeRecognizerFrame({ kind: 'tableSuggestion', copy: marker }),
            (error) => (error ? reject(error) : done()),
          );
        });

        child = spawn(
          process.execPath,
          ['-r', 'ts-node/register/transpile-only', 'src/import-recognizer.ts'],
          {
            cwd: resolve(__dirname, '../..'),
            env: { ...process.env, NODE_DEBUG: nodeDebug },
            stdio: [incoming, 'ignore', 'pipe'],
          },
        );
        const stderr: Buffer[] = [];
        child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk));
        incoming.destroy();
        expect(await once(child, 'close', { signal })).toEqual([1, null]);
        expect(activePeer.bytesRead).toBe(0);
        expect(activePeer.destroyed).toBe(false);
        activePeer.on('data', (chunk: Buffer) => reply.push(chunk));
        activePeer.resume();
        await peerClosed;
        // 入口關閉時仍有未讀的請求，核心可在回覆後重設連線。
        expect([undefined, 'ECONNRESET']).toContain(peerError?.code);
        expect(Buffer.concat(reply).toString()).toBe('{"kind":"error","code":"not_configured"}\n');
        const log = Buffer.concat(stderr).toString();
        const hex = [...Buffer.from(marker)].map((byte) => byte.toString(16).padStart(2, '0'));
        expect(log).not.toContain(marker);
        expect(log.toLowerCase()).not.toContain(hex.join(' '));
        expect(log.toLowerCase()).not.toContain(hex.join(''));
      } finally {
        child?.kill();
        peer?.destroy();
        incoming?.destroy();
        await new Promise<void>((done) => server.close(() => done()));
        await rm(folder, { recursive: true, force: true });
      }
    },
    15_000,
  );
});
