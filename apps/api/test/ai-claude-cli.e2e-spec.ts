/** 用替身程序、實際 HTTP 請求與獨立測試資料庫驗證文字解析。 */
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import request from 'supertest';
import { AiService } from '../src/ai/ai.service';
import { AiQuotaService } from '../src/ai/ai-quota.service';
import { AI_CLOCK } from '../src/ai/ai-quota.tokens';
import { runClaudeCli } from '../src/claude-cli/claude-cli';
import * as processes from '../src/claude-cli/cli-process';
import { createClaudeTextConnectionHandler } from '../src/claude-cli/claude-text-socket';
import { validateEnv } from '../src/config/env.validation';
import { createE2EApp, httpServer, resetDb, type E2EContext } from './e2e-utils';
import { auth, person, type Person } from './linking-utils';

const executable = process.execPath;
const fakeCli = resolve(__dirname, '../src/claude-cli/fake-claude.cjs');
const realRun = processes.runCliProcess;
const realRm = fs.rm;
const text = 'C2-TEXT_「虛構餐點」\\42';
const ledgerName = 'C2-CATALOG_「虛構帳本」';
const fakeCredential = 'C2-CREDENTIAL_機密';
const day = new Date('2040-01-02T00:00:00Z');
const unavailable = { errorCode: 'AI_UNAVAILABLE' };

interface Mark {
  cwd?: string;
  modelCall?: number;
  pid?: number;
  descendant?: number;
  args?: string[];
  env?: string[];
}

async function marks(file: string): Promise<Mark[]> {
  if (!existsSync(file)) return [];
  return (await fs.readFile(file, 'utf8'))
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Mark);
}

async function waitUntil<T>(predicate: () => T | Promise<T>): Promise<NonNullable<T>> {
  const until = performance.now() + 10_000;
  do {
    const result = await predicate();
    if (result) return result;
    await delay(15);
  } while (performance.now() < until);
  throw new Error('替身未到達預期狀態');
}

async function assertClean(entries: Mark[]): Promise<void> {
  for (const { cwd, pid, descendant } of entries) {
    if (cwd) expect(existsSync(cwd)).toBe(false);
    const processId = pid ?? descendant;
    if (!processId) continue;
    if (process.platform === 'linux') {
      const stat = await fs.readFile(`/proc/${processId}/stat`, 'utf8').catch(() => '');
      const state = stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3);
      expect(['', 'Z', 'X']).toContain(state);
    } else {
      expect(() => process.kill(processId, 0)).toThrow('ESRCH');
    }
  }
}

/** 走實際設定與假程序，並驗證程序、扣次數和回應的順序。 */
describe('Claude CLI 文字解析 (e2e)', () => {
  let seed: E2EContext;
  let owner: Person;
  let outsider: Person;
  let folder: string;
  let marker: string;
  let documentMarker: string;
  let mode: string;
  let documentMode: string;
  let socketPath: string;
  let log: jest.SpyInstance;
  const apps: E2EContext[] = [];
  const servers: Server[] = [];
  const workDirectories = new Set<string>();
  const launched = () => jest.spyOn(processes, 'runCliProcess');

  beforeAll(async () => {
    seed = await createE2EApp();
    await resetDb(seed.prisma);
    owner = await person(seed.app, `c2-owner-${randomUUID()}@example.invalid`, 'C2 Owner');
    outsider = await person(seed.app, `c2-other-${randomUUID()}@example.invalid`, 'C2 Other');
    await seed.prisma.ledger.update({ where: { id: owner.ledgerId }, data: { name: ledgerName } });
  });
  afterAll(async () => {
    await seed?.app.close();
  });
  beforeEach(async () => {
    // 每個案例都使用同一位測試使用者。清空計數，讓案例各自驗證 50 次的正式上限。
    await seed.prisma.$transaction([
      seed.prisma.aiParseDailyUsage.deleteMany(),
      seed.prisma.aiDailyUsage.deleteMany(),
    ]);
    folder = await fs.mkdtemp(join(tmpdir(), 'text-cli-e2e-'));
    marker = join(folder, 'text.jsonl');
    documentMarker = join(folder, 'document.jsonl');
    mode = 'textDraft';
    documentMode = 'tree';
    workDirectories.clear();
    log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    launched().mockImplementation((options) => {
      if (options.executable !== executable) throw new Error('測試只准執行 Node 替身');
      workDirectories.add(options.cwd);
      const testDocument = options.args.includes('fixture-document');
      return realRun({
        ...options,
        args: [
          fakeCli,
          testDocument ? documentMode : mode,
          testDocument ? documentMarker : marker,
          ...options.args,
        ],
      });
    });
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    for (const { app } of apps.splice(0)) await app.close();
    for (const server of servers.splice(0)) {
      if (server.listening) await new Promise<void>((done) => server.close(() => done()));
    }
    for (const directory of workDirectories)
      await realRm(directory, { recursive: true, force: true });
    await realRm(folder, { recursive: true, force: true });
  });

  async function build(values: Record<string, unknown> = {}): Promise<E2EContext> {
    const env = validateEnv({
      ...process.env,
      NODE_ENV: 'test',
      LLM_PROVIDER: 'claude-cli',
      AI_TEXT_ALLOWED_USER_IDS: ` ${owner.userId.toUpperCase()} `,
      AI_TEXT_DEV_CLI: executable,
      AI_TEXT_SOCKET: '',
      ...values,
    });
    const app = await createE2EApp((builder) =>
      builder
        .overrideProvider(ConfigService)
        .useValue(new ConfigService(env))
        .overrideProvider(AI_CLOCK)
        .useValue(() => day),
    );
    apps.push(app);
    return app;
  }

  async function transport(kind: 'direct' | 'socket'): Promise<E2EContext> {
    if (kind === 'direct') return build();
    socketPath =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\ledger-c2-${randomUUID()}`
        : join(folder, 'text.sock');
    const server = createServer(createClaudeTextConnectionHandler(executable));
    servers.push(server);
    server.listen(socketPath);
    await once(server, 'listening');
    return connectToTextServer();
  }

  function connectToTextServer(): Promise<E2EContext> {
    return build({ AI_TEXT_SOCKET: socketPath, AI_TEXT_DEV_CLI: '' });
  }

  it('共用服務的第 2 個 API 忙碌拒絕且不扣次數', async () => {
    const first = await transport('socket');
    const second = await connectToTextServer();
    mode = 'tree';
    const controller = new AbortController();
    const running = first.app.get(AiService).parseTransaction(
      owner.userId,
      {
        text,
        ledgerId: owner.ledgerId,
        today: '2040-01-02',
      },
      { signal: controller.signal, deadlineAtMs: Date.now() + 15_000 },
    );
    const cancelled = expect(running).rejects.toMatchObject(unavailable);
    try {
      await waitUntil(
        async () => (await marks(marker)).filter(({ descendant }) => descendant).length === 2,
      );
      const before = await usage();
      const refused = await parse(second).expect(503);
      expect(refused.body).toMatchObject(unavailable);
      expect(await usage()).toEqual(before);
      expect((await marks(marker)).filter(({ modelCall }) => modelCall === 1)).toHaveLength(1);
    } finally {
      controller.abort();
      await cancelled;
    }
    await assertClean(await marks(marker));
  }, 20_000);

  it.each(['扣次數失敗', '離線', '期限到', '連線中斷'] as const)(
    '取得服務名額後%s，不啟動替身且下一句成功',
    async (failure) => {
      const first = await transport('socket');
      const second = await connectToTextServer();
      const incoming = once(servers[0]!, 'connection') as Promise<[import('node:net').Socket]>;
      const controller = new AbortController();
      const before = await usage();
      let rejectQuota!: (error: Error) => void;
      let entered!: (signal: AbortSignal) => void;
      const reserving = new Promise<AbortSignal>((done) => {
        entered = done;
      });
      const hold = new Promise<never>((_resolve, reject) => {
        rejectQuota = reject;
      });
      jest
        .spyOn(first.app.get(AiQuotaService), 'reserve')
        .mockImplementationOnce((_id, context) => {
          if (!context) throw new Error('扣次數缺少取消訊號');
          entered(context.signal);
          return hold;
        });
      const running = first.app
        .get(AiService)
        .parseTransaction(
          owner.userId,
          {
            text,
            ledgerId: owner.ledgerId,
            today: '2040-01-02',
          },
          {
            signal: controller.signal,
            deadlineAtMs: Date.now() + (failure === '期限到' ? 4_300 : 12_000),
          },
        )
        .catch((error: unknown) => error);
      try {
        const signal = await reserving;
        const [socket] = await incoming;
        if (failure === '離線') controller.abort();
        else if (failure === '連線中斷') socket.destroy();
        else if (failure === '期限到') expect(await running).toMatchObject(unavailable);
        if (failure !== '扣次數失敗') await waitUntil(() => signal.aborted);
      } finally {
        rejectQuota(new Error('fixture quota interruption'));
        await running;
      }
      expect(launched()).not.toHaveBeenCalled();
      expect(await usage()).toEqual(before);
      await parse(second).expect(200);
      await assertClean(await marks(marker));
    },
    20_000,
  );

  it('服務連不上時不扣次數也不啟動替身', async () => {
    const first = await transport('socket');
    await new Promise<void>((done) => servers[0]!.close(() => done()));
    const before = await usage();
    const response = await parse(first).expect(503);
    expect(response.body).toMatchObject(unavailable);
    expect(await usage()).toEqual(before);
    expect(launched()).not.toHaveBeenCalled();
  });

  function parse({ app }: E2EContext, caller = owner, ledgerId = caller.ledgerId, sentence = text) {
    return request(httpServer(app))
      .post('/api/ai/parse-transaction')
      .set(auth(caller.token))
      .send({ text: sentence, ledgerId, today: '2040-01-02' });
  }

  async function usage(userId = owner.userId) {
    const row = await seed.prisma.aiParseDailyUsage.findUnique({
      where: { userId_day: { userId, day } },
    });
    return {
      calls: row?.calls ?? 0,
      prompt: row?.promptTokens ?? 0n,
      output: row?.completionTokens ?? 0n,
    };
  }

  function document(signal: AbortSignal) {
    return runClaudeCli({
      executable,
      allowedEnv: {},
      content: [{ type: 'text', text: '虛構文件' }],
      deadlineAtMs: Date.now() + 300_000,
      effort: 'medium',
      jsonSchema: {},
      maxOutputBytes: 2048,
      maxOutputTokens: 2048,
      model: 'fixture-document',
      signal,
      systemPrompt: '文件辨識替身',
    });
  }

  it('SC-P53：文件持續占用時 2 批共 20 句成功，雙向停用彼此獨立', async () => {
    const target = await transport('socket');
    const controller = new AbortController();
    // 登入參數沒有模型，以文件專用標記區分這 1 個登入。
    const fallback = launched().getMockImplementation()!;
    launched().mockImplementationOnce((options) =>
      fallback({ ...options, args: [...options.args, 'fixture-document'] }),
    );
    const running = document(controller.signal);
    const now = Date.now;
    let offset = 0;
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => now() + offset);
    try {
      await waitUntil(
        async () => (await marks(documentMarker)).filter((m) => m.descendant).length === 2,
      );
      const before = await usage();
      for (let batch = 0; batch < 2; batch += 1) {
        offset = batch * 61_000;
        for (let index = 0; index < 10; index += 1) {
          const sentence = `${text} ${batch * 10 + index + 1}`;
          const response = await parse(target, owner, owner.ledgerId, sentence).expect(200);
          expect(response.body).toMatchObject({ drafts: [{ amount: 4200, title: '虛構餐點' }] });
        }
      }
      const after = await usage();
      expect(after.calls - before.calls).toBe(20);
      expect(after.prompt - before.prompt).toBe(20n * (390n + 17n + 94n));
      expect(after.output - before.output).toBe(20n * 46n);
      expect((await marks(marker)).filter((m) => m.modelCall === 1)).toHaveLength(20);
    } finally {
      clock.mockRestore();
      controller.abort();
      expect(await running).toMatchObject({ kind: 'aborted' });
    }
    await assertClean(await marks(documentMarker));
    await parse(target).expect(200);
    const disabled = await build({ LLM_PROVIDER: '' });
    await new Promise<void>((done) => servers[0]!.close(() => done()));
    const off = await parse(disabled).expect(503);
    expect(off.body).toMatchObject({ errorCode: 'AI_NOT_CONFIGURED' });
    documentMode = 'textDraft';
    launched().mockImplementationOnce((options) =>
      fallback({ ...options, args: [...options.args, 'fixture-document'] }),
    );
    expect(await document(new AbortController().signal)).toMatchObject({ kind: 'success' });
  }, 100_000);

  it.each(['direct', 'socket'] as const)(
    'SC-P54：%s 同步取名額，第二句立即拒絕且不扣次數',
    async (kind) => {
      const target = await transport(kind);
      const clock = await usage();
      const quota = target.app.get(AiQuotaService);
      const reserve = quota.reserve.bind(quota);
      let release!: () => void;
      const hold = new Promise<void>((done) => {
        release = done;
      });
      const spy = jest.spyOn(quota, 'reserve').mockImplementationOnce(async (...args) => {
        await hold;
        return reserve(...args);
      });
      const running = parse(target)
        .expect(200)
        .then((response) => response);
      try {
        await waitUntil(() => spy.mock.calls.length === 1);
        const response = await parse(target).expect(503);
        expect(response.body).toMatchObject(unavailable);
        expect(await usage()).toEqual(clock);
        expect(launched()).not.toHaveBeenCalled();
      } finally {
        release();
        await running;
      }
      expect((await usage()).calls - clock.calls).toBe(1);
      await assertClean(await marks(marker));
    },
    25_000,
  );

  it.each(['direct', 'socket'] as const)(
    'SC-P54：%s HTTP 斷線強制終止整棵程序樹，目錄清掉才釋放名額',
    async (kind) => {
      const target = await transport(kind);
      mode = 'tree';
      const pending = parse(target);
      const ended = new Promise<void>((done) => {
        pending.on('abort', () => done());
        pending.end(() => done());
      });
      let release!: () => void;
      const cleanupGate = new Promise<void>((done) => {
        release = done;
      });
      try {
        await waitUntil(async () => (await marks(marker)).filter((m) => m.descendant).length === 2);
        const entries = await marks(marker);
        const directory = entries.find((entry) =>
          entry.args?.includes('--system-prompt-file'),
        )!.cwd;
        const remove = jest.spyOn(fs, 'rm').mockImplementation(async (path, options) => {
          if (path === directory) await cleanupGate;
          return realRm(path, options);
        });
        const before = await usage();
        const started = performance.now();
        pending.abort();
        await ended;
        await waitUntil(() => remove.mock.calls.some(([path]) => path === directory));
        expect(performance.now() - started).toBeLessThan(10_000);
        expect(existsSync(directory!)).toBe(true);
        const response = await parse(target).expect(503);
        expect(response.body).toMatchObject(unavailable);
        expect(await usage()).toEqual(before);
        release();
        await waitUntil(() => !existsSync(directory!));
        await assertClean(entries);
      } finally {
        pending.abort();
        release();
      }
      mode = 'textDraft';
      await waitUntil(() =>
        log.mock.calls.some(([value]: unknown[]) => String(value).includes('outcome=aborted ')),
      );
      await parse(target).expect(200);
    },
    25_000,
  );

  it.each(['direct', 'socket'] as const)(
    'SC-P54：%s 傳遞剩餘期限，逾時後程序與目錄皆清零',
    async (kind) => {
      const target = await transport(kind);
      mode = 'tree';
      const subject = target.app.get(AiService);
      const deadline = Date.now() + 6_000;
      await expect(
        subject.parseTransaction(
          owner.userId,
          { text, ledgerId: owner.ledgerId, today: '2040-01-02' },
          {
            deadlineAtMs: deadline,
            signal: new AbortController().signal,
          },
        ),
      ).rejects.toMatchObject(unavailable);
      expect(Date.now()).toBeLessThan(deadline + 500);
      const entries = await marks(marker);
      expect(entries.filter((entry) => entry.descendant)).toHaveLength(2);
      await assertClean(entries);
      mode = 'textDraft';
      await parse(target).expect(200);
    },
    20_000,
  );

  it.each([
    ['名單空白', { AI_TEXT_ALLOWED_USER_IDS: ' ' }],
    ['名單格式錯誤', { AI_TEXT_ALLOWED_USER_IDS: 'invalid-value' }],
    ['設定缺少', { AI_TEXT_DEV_CLI: '' }],
    [
      '設定衝突',
      { AI_TEXT_SOCKET: process.platform === 'win32' ? '\\\\.\\pipe\\c2-other' : '/unused.sock' },
    ],
    ['路徑不合法', { AI_TEXT_DEV_CLI: './relative' }],
    ['正式環境的直連設定', { NODE_ENV: 'production' }],
    ['未設定 provider', { LLM_PROVIDER: undefined, GLM_API_KEY: 'unused', GLM_MODEL: 'unused' }],
  ])('SC-P57：%s 時 API 可啟動，呼叫 0 且次數不變', async (_label, values) => {
    const target = await build(values);
    const before = await usage();
    const response = await parse(target).expect(503);
    expect(response.body).toMatchObject({ errorCode: 'AI_NOT_CONFIGURED' });
    await parse(target, outsider, owner.ledgerId).expect(404);
    expect(await usage()).toEqual(before);
    expect(launched()).not.toHaveBeenCalled();
  });

  it('SC-P57：名單外使用者收到 AI_NOT_CONFIGURED，無帳本權限仍先回 404', async () => {
    const target = await build();
    const before = await usage(outsider.userId);
    const response = await parse(target, outsider).expect(503);
    expect(response.body).toMatchObject({ errorCode: 'AI_NOT_CONFIGURED' });
    await parse(target, outsider, owner.ledgerId).expect(404);
    expect(await usage(outsider.userId)).toEqual(before);
    expect(launched()).not.toHaveBeenCalled();
  });

  it('扣次數前失敗可釋放名額，讀清單時中斷與逾時都不扣次數', async () => {
    const target = await build();
    const subject = target.app.get(AiService);
    const dto = { text, ledgerId: owner.ledgerId, today: '2040-01-02' };
    const before = await usage();
    const quota = target.app.get(AiQuotaService);
    jest.spyOn(quota, 'reserve').mockRejectedValueOnce(new Error('測試扣次數失敗'));
    await expect(subject.parseTransaction(owner.userId, dto)).rejects.toThrow('測試扣次數失敗');
    const catalogs = target.prisma.ledger;
    const findMany = catalogs.findMany.bind(catalogs);
    const controller = new AbortController();
    jest.spyOn(catalogs, 'findMany').mockImplementationOnce((...args) => {
      controller.abort();
      return findMany(...args);
    });
    await expect(
      subject.parseTransaction(owner.userId, dto, {
        deadlineAtMs: Date.now() + 60_000,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject(unavailable);
    await expect(
      subject.parseTransaction(owner.userId, dto, {
        deadlineAtMs: Date.now() - 1,
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject(unavailable);
    expect(await usage()).toEqual(before);
    expect(launched()).not.toHaveBeenCalled();
    await parse(target).expect(200);
  }, 15_000);

  it('訂閱額度錯誤才回 AI_SUBSCRIPTION_LIMIT，每種結果扣 1 次並釋放名額', async () => {
    const target = await transport('socket');
    const before = (await usage()).calls;
    const cases = [
      ['limit', 503, 'AI_SUBSCRIPTION_LIMIT'],
      ['plainRejected429', 503, 'AI_UNAVAILABLE'],
      ['authMissing', 503, 'AI_UNAVAILABLE'],
      ['authHuge', 503, 'AI_UNAVAILABLE'],
      ['refusal', 200, null],
      ['truncated', 200, null],
    ] as const;
    for (const [nextMode, status, errorCode] of cases) {
      mode = nextMode;
      const response = await parse(target).expect(status);
      expect(response.body).toMatchObject(errorCode ? { errorCode } : { drafts: [] });
    }
    mode = 'textDraft';
    await parse(target).expect(200);
    expect((await usage()).calls - before).toBe(cases.length + 1);
    await assertClean(await marks(marker));
  }, 25_000);

  it.each(['direct', 'socket'] as const)(
    '%s：預設上限容許 2,100 個輸出 token，超過 4,096 回 0 筆草稿並照記用量',
    async (kind) => {
      const target = await transport(kind);
      const before = await usage();
      mode = 'textDraftLong';
      const within = await parse(target).expect(200);
      expect(within.body).toMatchObject({ drafts: [{ amount: 4200 }] });
      mode = 'textOverLimit';
      const over = await parse(target).expect(200);
      expect(over.body).toEqual({ drafts: [] });
      mode = 'textDraft';
      const next = await parse(target).expect(200);
      expect(next.body).toMatchObject({ drafts: [{ amount: 4200 }] });
      const after = await usage();
      expect(after.calls - before.calls).toBe(3);
      expect(after.output - before.output).toBe(2_100n + 4_097n + 46n);
      await assertClean(await marks(marker));
    },
    25_000,
  );

  it.each(['direct', 'socket'] as const)(
    '%s：暫停後只剩本次的空目錄，確認移除才恢復收件',
    async (kind) => {
      const target = await transport(kind);
      const subject = target.app.get(AiService);
      const unrelated = await fs.mkdtemp(join(tmpdir(), 'ledger-claude-c2-neighbor-'));
      workDirectories.add(unrelated);
      const dto = { text, ledgerId: owner.ledgerId, today: '2040-01-02' };
      mode = 'treeExit';
      let workingDir: string | undefined;
      const delegate = launched().getMockImplementation()!;
      launched().mockImplementation((options) => {
        if (options.promptFile) workingDir = options.cwd;
        return delegate(options);
      });
      // 模擬監督程序暫停到期限結束。程序樹已退出，提示檔已刪除，
      // 只剩空目錄被暫時鎖住。恢復時只能重查這個目錄。
      let paused = true;
      jest.spyOn(fs, 'rm').mockImplementation(async (path, options) => {
        if (paused && path === workingDir) {
          await realRm(join(workingDir, 'fake-work'), { recursive: true, force: true });
          throw Object.assign(new Error('fixture directory still locked'), { code: 'EBUSY' });
        }
        return realRm(path, options);
      });
      await expect(
        subject.parseTransaction(owner.userId, dto, {
          deadlineAtMs: Date.now() + 6_000,
          signal: new AbortController().signal,
        }),
      ).rejects.toMatchObject(unavailable);
      const entries = await marks(marker);
      expect(entries.filter((entry) => entry.descendant)).toHaveLength(2);
      expect(workingDir).toBeDefined();
      const abandoned = workingDir!;
      await waitUntil(() =>
        log.mock.calls.some(([value]: unknown[]) =>
          String(value).includes('outcome=cleanup_failed '),
        ),
      );
      expect(await fs.readdir(abandoned)).toEqual([]);
      await assertClean(entries.map((entry) => ({ ...entry, cwd: undefined })));
      const before = await usage();
      const failure = await parse(target).expect(503);
      expect(failure.body).toMatchObject(unavailable);
      expect(await usage()).toEqual(before);
      expect(existsSync(unrelated)).toBe(true);
      paused = false;
      mode = 'textDraft';
      let recovered = false;
      for (let attempt = 0; attempt < 10; attempt += 1) {
        const response = await parse(target);
        if (response.status === 200) {
          recovered = true;
          break;
        }
        expect(response.body).toMatchObject(unavailable);
        expect(await usage()).toEqual(before);
        await delay(50);
      }
      expect(recovered).toBe(true);
      expect(existsSync(abandoned)).toBe(false);
      expect(existsSync(unrelated)).toBe(true);
      await assertClean(entries);
      const stops = log.mock.calls.filter(([value]: unknown[]) =>
        String(value).includes('outcome=cleanup_failed '),
      );
      expect(stops).toHaveLength(1);
    },
    25_000,
  );

  it.each(['direct', 'socket'] as const)(
    '%s：未確認程序退出後保持停收，下一句不扣次數',
    async (kind) => {
      const target = await transport(kind);
      const delegate = launched().getMockImplementation()!;
      launched().mockImplementation(async (options) => {
        const result = await delegate(options);
        return options.promptFile ? { ...result, stopped: 'termination_unconfirmed' } : result;
      });
      const first = await parse(target).expect(503);
      expect(first.body).toMatchObject(unavailable);
      const before = await usage();
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const response = await parse(target).expect(503);
        expect(response.body).toMatchObject(unavailable);
        expect(await usage()).toEqual(before);
      }
      if (kind === 'socket') {
        const restarted = await connectToTextServer();
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const response = await parse(restarted).expect(503);
          expect(response.body).toMatchObject(unavailable);
          expect(await usage()).toEqual(before);
        }
      }
      expect(launched()).toHaveBeenCalledTimes(2);
      const stops = log.mock.calls.filter(([value]: unknown[]) =>
        String(value).includes('outcome=termination_unconfirmed '),
      );
      expect(stops).toHaveLength(1);
      await assertClean(await marks(marker));
    },
    15_000,
  );

  it('SC-P58：句子、清單、憑證、CLI 原始錯誤與暫存路徑不外洩', async () => {
    process.env.C2_PRIVATE_CREDENTIAL = fakeCredential;
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'C2-FAKE-OAUTH';
    try {
      const target = await build();
      mode = 'retry';
      const logs: unknown[][] = [];
      for (const level of ['log', 'error', 'warn', 'debug', 'verbose'] as const) {
        jest.spyOn(Logger.prototype, level).mockImplementation((...args) => {
          logs.push(args);
        });
      }
      const body = (await parse(target).expect(503)).body as unknown;
      const error: unknown = await target.app
        .get(AiService)
        .parseTransaction(owner.userId, {
          text,
          ledgerId: owner.ledgerId,
          today: '2040-01-02',
        })
        .catch((error: unknown) => error);
      expect(error).toMatchObject(unavailable);
      const entries = await marks(marker);
      const appOutput = JSON.stringify({
        logs,
        body,
        exception: error instanceof Error ? error.stack : error,
        args: entries.map((entry) => entry.args),
      });
      for (const value of [
        text,
        ledgerName,
        fakeCredential,
        'C2-FAKE-OAUTH',
        'c1-hidden',
        ...entries.map((entry) => entry.cwd),
      ]) {
        if (value) expect(appOutput.includes(JSON.stringify(value).slice(1, -1))).toBe(false);
      }
      const envKeys = entries.flatMap((entry) => entry.env ?? []).map((key) => key.toUpperCase());
      expect(envKeys).toContain('CLAUDE_CODE_OAUTH_TOKEN');
      expect(envKeys).not.toContain('C2_PRIVATE_CREDENTIAL');
      expect(envKeys).not.toContain('DATABASE_URL');
      expect(envKeys).not.toContain('JWT_SECRET');
      expect(
        [...new Set(envKeys)].filter(
          (key) =>
            !/^(PATH|SYSTEMROOT|COMSPEC|PATHEXT|SYSTEMDRIVE|WINDIR|HOME|HOMEDRIVE|HOMEPATH|USERPROFILE|TEMP|TMP|TMPDIR|LANG|LC_ALL|XDG_(CONFIG|CACHE|DATA|STATE)_HOME|CLAUDE_CONFIG_DIR|CLAUDE_CODE_OAUTH_TOKEN|CLAUDE_CODE_(MAX_RETRIES|NO_MODEL_FALLBACK|DISABLE_NONSTREAMING_FALLBACK|NONSTREAMING_TIMEOUT_RETRIES|DISABLE_EXPERIMENTAL_BETAS|DISABLE_NONESSENTIAL_TRAFFIC|SKIP_PROMPT_HISTORY|DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL|EFFORT_LEVEL)|MAX_STRUCTURED_OUTPUT_RETRIES|DISABLE_AUTOUPDATER|ENABLE_TOOL_SEARCH)$/.test(
              key,
            ),
        ),
      ).toEqual([]);
      await assertClean(entries);
    } finally {
      delete process.env.C2_PRIVATE_CREDENTIAL;
      delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    }
  }, 15_000);
});
