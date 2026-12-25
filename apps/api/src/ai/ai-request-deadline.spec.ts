/**
 * AI 端點的期限要在讀請求內容之前起算，否則慢速上傳會讓整段時間變長。
 * 這裡執行真正的 `main.ts`，只把 Nest 應用換成 express，再分 2 段送出請求量測起算時間。
 */
import { request as httpRequest, type Server } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { CLAUDE_TEXT_TIMEOUT_MS } from '../claude-cli/claude-text-wire';
import { aiRequestDeadline } from './ai-request-context';

jest.mock('../app.module', () => ({ AppModule: { withImport: () => ({}) } }));
const mockCreate = jest.fn();
jest.mock('@nestjs/core', () => ({
  ...jest.requireActual<object>('@nestjs/core'),
  NestFactory: { create: (...args: unknown[]) => mockCreate(...args) as unknown },
}));

const express = createRequire(require.resolve('@nestjs/platform-express'))(
  'express',
) as typeof import('express');
const BODY_DELAY_MS = 400;

describe('main.ts 的 AI 期限起算', () => {
  const nodeEnv = process.env.NODE_ENV;
  let server: Server;

  beforeAll(async () => {
    process.env.NODE_ENV = 'production';
    const app = express();
    let listening!: () => void;
    const booted = new Promise<void>((done) => {
      listening = done;
    });
    const settings: Record<string, unknown> = { CORS_ORIGIN: ['http://localhost'] };
    mockCreate.mockResolvedValue({
      get: () => ({ get: (key: string) => settings[key] }),
      use: (...args: unknown[]) => {
        (app as unknown as { use: (...rest: unknown[]) => void }).use(...args);
      },
      enableCors: jest.fn(),
      setGlobalPrefix: jest.fn(),
      useGlobalPipes: jest.fn(),
      useGlobalFilters: jest.fn(),
      enableShutdownHooks: jest.fn(),
      listen: () => {
        listening();
        return Promise.resolve();
      },
    });
    // `main.ts` 一載入就啟動，要等替身設定好才能載入。
    jest.requireActual('../main');
    await booted;
    app.post('/api/ai/:name', (request, response) => {
      response.json({ startedAt: aiRequestDeadline(request) - CLAUDE_TEXT_TIMEOUT_MS });
    });
    server = app.listen(0, '127.0.0.1');
    await new Promise((done) => server.once('listening', done));
  });

  afterAll(async () => {
    process.env.NODE_ENV = nodeEnv;
    await new Promise((done) => server.close(done));
  });

  /** 先送標頭，停一下才送內容；回傳伺服器記下的起算時間與內容送出時間。 */
  function slowPost(path: string): Promise<{ startedAt: number; bodySentAt: number }> {
    const body = JSON.stringify({ text: '虛構' });
    return new Promise((resolve, reject) => {
      let bodySentAt = 0;
      const request = httpRequest(
        {
          host: '127.0.0.1',
          port: (server.address() as AddressInfo).port,
          path,
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(body),
          },
        },
        (response) => {
          let text = '';
          response.on('data', (chunk: Buffer) => (text += chunk.toString()));
          response.on('end', () =>
            resolve({ ...(JSON.parse(text) as { startedAt: number }), bodySentAt }),
          );
        },
      );
      request.on('error', reject);
      request.flushHeaders();
      setTimeout(() => {
        bodySentAt = Date.now();
        request.end(body);
      }, BODY_DELAY_MS);
    });
  }

  it.each(['/api/ai/parse-transaction', '/api/ai/assistant-turns'])(
    '%s 在讀內容之前就起算',
    async (path) => {
      const { startedAt, bodySentAt } = await slowPost(path);
      expect(bodySentAt - startedAt).toBeGreaterThanOrEqual(BODY_DELAY_MS / 2);
    },
  );
});
