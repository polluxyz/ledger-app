/** 由子程序啟用 Node 串流除錯，檢查辨識連線是否會洩漏內容。 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { encodeRecognizerFrame } from './import-recognizer-wire';

/** 用同一個除錯程序測試入站拒絕與出站未建立連線。 */
describe('辨識連線的除錯保護', () => {
  it('NODE_DEBUG=stream 時拒絕收送，標準錯誤沒有辨識標記', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'ledger-recognizer-debug-'));
    const path =
      process.platform === 'win32' ? `\\\\.\\pipe\\ledger-${randomUUID()}` : join(folder, 'socket');
    const marker = 'PrivData41';
    const script = `
      const { createServer } = require('node:net');
      const { serveRecognizerConnection } = require('./src/claude-cli/import-recognizer-service');
      const { ImportRecognizerClient } = require('./src/imports/import-recognizer-client');
      const path = process.argv[1];
      let connections = 0;
      const server = createServer({ pauseOnConnect: true }, (socket) => {
        connections++;
        void serveRecognizerConnection(socket, {}).then(() => {
          server.close(() => process.send({ connections }, () => process.disconnect()));
        });
      });
      server.listen(path, async () => {
        const client = new ImportRecognizerClient(path, () => Promise.reject(new Error('fixture')));
        const result = await client.claim({
          signal: new AbortController().signal, deadlineAtMs: Date.now() + 5000, uploadLimitBytes: 10,
        });
        process.send({ kind: result.kind, connected: connections });
      });
    `;
    const child = spawn(
      process.execPath,
      ['-r', 'ts-node/register/transpile-only', '-e', script, path],
      {
        cwd: resolve(__dirname, '../..'),
        env: { ...process.env, NODE_DEBUG: 'stream' },
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      },
    );
    const stderr: Buffer[] = [];
    child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk));
    const closed = once(child, 'close');
    let peer: net.Socket | undefined;
    try {
      const claim: unknown = (await once(child, 'message'))[0];
      expect(claim).toEqual({ kind: 'failed', connected: 0 });
      const accepted = once(child, 'message');
      peer = net.createConnection({ path });
      await once(peer, 'connect');
      const active = peer;
      const reply = new Promise<string>((done, reject) => {
        const chunks: Buffer[] = [];
        active.on('data', (chunk: Buffer) => chunks.push(chunk));
        active.once('error', reject);
        active.once('end', () => done(Buffer.concat(chunks).toString()));
      });
      active.write(encodeRecognizerFrame({ kind: 'tableSuggestion', copy: marker }));
      await expect(reply).resolves.toBe('{"kind":"error","code":"not_configured"}\n');
      const result: unknown = (await accepted)[0];
      expect(result).toEqual({ connections: 1 });
      const code: unknown = (await closed)[0];
      expect(code).toBe(0);
      const log = Buffer.concat(stderr).toString();
      const hex = [...Buffer.from(marker)].map((byte) => byte.toString(16).padStart(2, '0'));
      expect(log).toContain('STREAM');
      expect(log).not.toContain(marker);
      expect(log.toLowerCase()).not.toContain(hex.join(' '));
      expect(log.toLowerCase()).not.toContain(hex.join(''));
    } finally {
      peer?.destroy();
      child.kill();
      await closed;
      await rm(folder, { recursive: true, force: true });
    }
  }, 15_000);
});
