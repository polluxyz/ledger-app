/** 以 Node 替身驗證 CLI 的固定結果、環境、送出次數與完成時的清理。 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { prepareClaudeCli, runClaudeCli } from './claude-cli';
import * as processes from './cli-process';
import { CliStream } from './cli-stream';
import type { ClaudeCliInput } from './claude-cli.types';
import { AI_WIRE_JSON_SCHEMA } from '../ai/ai-wire-format';
import {
  CLAUDE_TEXT_MIN_RUN_MS,
  claudeTextRequestSchema,
  toClaudeTextCliInput,
} from './claude-text-wire';
import { ClaudeTextRunner } from './claude-text-runner';

const secret = 'C1_{機密}"\\路徑 c1-hidden@example.invalid';
const actualRun = processes.runCliProcess;
const actualRm = fs.rm;
const actualMkdtemp = fs.mkdtemp;
const fakeCli = join(__dirname, 'fake-claude.cjs');

interface Marker {
  cwd?: string;
  pid?: number;
  cwdEntries?: string[];
  args?: string[];
  env?: string[];
  fixedEnv?: unknown;
  input?: unknown;
  modelCall?: number;
  descendant?: number;
  prompt?: string;
  commandLine?: { seen: boolean; secretVisible: boolean; privatePrompt: boolean };
  rawBytes?: number;
  fragments?: number;
  maxFragmentLength?: number;
}

let folder: string;
let marker: string;

function input(overrides: Partial<ClaudeCliInput> = {}): ClaudeCliInput {
  return {
    executable: process.execPath,
    model: 'fixture-model-exact',
    effort: 'medium',
    systemPrompt: secret,
    jsonSchema: { type: 'object' },
    content: [{ type: 'text', text: secret }],
    deadlineAtMs: Date.now() + 10_000,
    maxOutputBytes: 12_000,
    maxOutputTokens: 512,
    signal: new AbortController().signal,
    allowedEnv: {},
    ...overrides,
  };
}

async function marks(): Promise<Marker[]> {
  try {
    return (await fs.readFile(marker, 'utf8'))
      .trimEnd()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Marker);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

async function waitForTree(): Promise<void> {
  const before = performance.now();
  while ((await marks()).filter((entry) => entry.descendant).length !== 2) {
    if (performance.now() - before >= 8_000) throw new Error('替身未啟動完整程序樹');
    await delay(15);
  }
}

async function expectRemovedWithin700ms(path: string): Promise<void> {
  const deadline = performance.now() + 700;
  while (existsSync(path) && performance.now() < deadline) await delay(10);
  expect(existsSync(path)).toBe(false);
}

function useFake(mode: string): void {
  // 只在真正送入程序監督層前替換執行參數，保留兩個平台的啟動、管線及終止行為。
  jest
    .spyOn(processes, 'runCliProcess')
    .mockImplementation((options) =>
      actualRun({ ...options, args: [fakeCli, mode, marker, ...options.args] }),
    );
}

async function expectRequests(count: number): Promise<Marker[]> {
  const events = await marks();
  expect(events.flatMap(({ modelCall }) => (modelCall ? [modelCall] : []))).toEqual(
    count ? [1] : [],
  );
  for (const entry of events) {
    if (entry.cwd) {
      expect(entry.cwdEntries).toEqual(entry.args?.[0] === 'auth' ? [] : ['system-prompt.txt']);
      expect(existsSync(entry.cwd)).toBe(false);
    }
  }
  return events;
}

async function isAlive(pid: number): Promise<boolean> {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
  if (process.platform !== 'linux') return true;
  const stat = await fs
    .readFile(`/proc/${pid}/stat`, 'utf8')
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ESRCH') return '';
      throw error;
    });
  const state = stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3);
  return state !== '' && state !== 'Z' && state !== 'X';
}

function startPromptLocker(promptPath: string, holdMs: number) {
  const windows = process.platform === 'win32';
  const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
  const powershell = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const windowsScript = [
    '$ErrorActionPreference = "Stop"',
    '$file = [IO.File]::Open($env:C1_LOCK_PATH, "Open", "Read", "Read")',
    'try { [Console]::Write("R"); [Console]::Out.Flush(); Start-Sleep -Milliseconds ([int]$env:C1_LOCK_MS) } finally { $file.Dispose() }',
  ].join('; ');
  const linuxScript =
    'const fs = require("node:fs"); const fd = fs.openSync(process.argv[1], "r"); process.stdout.write("R"); setTimeout(() => fs.closeSync(fd), Number(process.argv[2]));';
  const locker = spawn(
    windows ? powershell : process.execPath,
    windows
      ? ['-NoProfile', '-NonInteractive', '-Command', windowsScript]
      : ['-e', linuxScript, '--', promptPath, String(holdMs)],
    {
      env: windows
        ? { SystemRoot: systemRoot, C1_LOCK_PATH: promptPath, C1_LOCK_MS: String(holdMs) }
        : {},
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    },
  );
  let locked = false;
  const done = new Promise<void>((resolve) => {
    locker.once('close', () => {
      locked = false;
      resolve();
    });
  });
  const ready = new Promise<void>((resolve, reject) => {
    locker.once('error', reject);
    locker.once('close', () => reject(new Error('替身未取得檔案鎖')));
    locker.stdout.once('data', (data: Buffer) => {
      if (data.toString() !== 'R') return reject(new Error('替身的檔案鎖信號無效'));
      locked = true;
      resolve();
    });
  });
  if (!windows) {
    // Linux 開檔仍允許刪除。沿用獨立程序的開關時點，重現 Windows 的刪除錯誤。
    const actualUnlink = fs.unlink;
    const blocked = () => Object.assign(new Error('替身檔案仍鎖定'), { code: 'EBUSY' });
    jest.spyOn(fs, 'unlink').mockImplementation(async (path) => {
      if (path === promptPath && locked) throw blocked();
      return actualUnlink(path);
    });
    jest.spyOn(fs, 'rm').mockImplementation(async (path, options) => {
      if (path === dirname(promptPath) && locked && existsSync(promptPath)) throw blocked();
      return actualRm(path, options);
    });
  }
  return {
    ready,
    done,
    stop: () => {
      locker.kill('SIGKILL');
    },
  };
}

/** 實際啟動替身兩次。檢查登入完成才送出，並驗證每類結果只回傳公開欄位。 */
describe('Claude CLI 監督', () => {
  jest.setTimeout(15_000);

  beforeEach(async () => {
    folder = await fs.mkdtemp(join(tmpdir(), 'ledger-claude test-'));
    marker = join(folder, 'events.jsonl');
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    // 變異檢查中仍清掉替身寫入的目錄，避免故意改壞的版本留下測試資料。
    for (const { cwd } of await marks()) {
      if (cwd) await actualRm(cwd, { recursive: true, force: true });
    }
    await actualRm(folder, { recursive: true, force: true });
  });

  it('接受 allowed_warning 與 num_turns 2，解碼跨段 UTF-8 及 JSON 行', async () => {
    useFake('success');
    const reply = await runClaudeCli(input());
    expect(reply).toEqual({
      kind: 'success',
      structuredOutput: { drafts: ['拉麵🍜'] },
      durationMs: expect.any(Number) as number,
      usage: {
        inputTokens: 390,
        outputTokens: 46,
        cacheReadInputTokens: 17,
        cacheCreationInputTokens: 94,
      },
    });
    const [auth, request, sent] = await expectRequests(1);
    expect(auth?.args).toEqual(['auth', 'status', '--json']);
    expect(request?.cwd).not.toBe(auth?.cwd);
    const promptPath = request?.args?.[request.args.indexOf('--system-prompt-file') + 1];
    expect(promptPath).toBe('system-prompt.txt');
    expect(request?.args).toEqual([
      '--safe-mode',
      '--tools',
      '',
      '--no-session-persistence',
      '--max-turns',
      '1',
      '--model',
      'fixture-model-exact',
      '--effort',
      'medium',
      '--system-prompt-file',
      promptPath,
      '-p',
      '--json-schema',
      JSON.stringify({ type: 'object' }),
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      '--include-partial-messages',
    ]);
    expect(sent?.input).toEqual({
      type: 'user',
      message: { role: 'user', content: input().content },
    });
  });

  it('明確提供 OAuth 憑證時，接受 firstParty oauth_token 登入', async () => {
    useFake('oauth');
    expect(
      await runClaudeCli(input({ allowedEnv: { CLAUDE_CODE_OAUTH_TOKEN: secret } })),
    ).toMatchObject({ kind: 'success' });
    await expectRequests(1);
  });

  it.each([
    ['啟動失敗', null, 'process_failed', '', 'process_failed'],
    ['程序逾時', null, 'timeout', '', 'timeout'],
    ['輸出過大', null, 'output_too_large', '', 'output_too_large'],
    ['非零結束碼', 1, undefined, '2.1.359', 'process_failed'],
    ['無法讀出完整版本', 0, undefined, '2.1.359 another tool', 'process_failed'],
    ['不同完整版本', 0, undefined, '2.1.359 (Claude Code)\n', 'version_mismatch'],
  ] as const)('版本探測為%s時保留原分類', async (_, code, stopped, output, kind) => {
    jest.spyOn(processes, 'runCliProcess').mockImplementation((options) => {
      options.onOutput(Buffer.from(output));
      return Promise.resolve({ code, stopped });
    });
    await expect(prepareClaudeCli(input(), '2.1.358')).resolves.toEqual({ kind });
  });

  it('辨識沿用探測前設定，直接執行文字記帳時忽略代理', async () => {
    const allowedEnv = {
      TZ: 'Asia/Taipei',
      CLAUDE_CODE_OAUTH_TOKEN: 'fixture-token',
    };
    const runtime = input({ allowedEnv });
    const proxyUrl = 'http://127.0.0.1:9';
    const executions = jest.spyOn(processes, 'runCliProcess').mockImplementation((options) => {
      if (options.args[0] === '--version') {
        allowedEnv.CLAUDE_CODE_OAUTH_TOKEN = 'changed-token';
        allowedEnv.TZ = 'UTC';
        runtime.executable = join(folder, 'missing-cli');
        runtime.deadlineAtMs = 0;
        runtime.signal = AbortSignal.abort();
        options.onOutput(Buffer.from('2.1.358 (Claude Code)\n'));
      } else if (options.args[0] === 'auth') {
        options.onOutput(
          Buffer.from(
            JSON.stringify({
              loggedIn: true,
              authMethod: 'oauth_token',
              apiProvider: 'firstParty',
            }),
          ),
        );
      } else {
        options.onOutput(
          Buffer.from(
            JSON.stringify({
              type: 'result',
              subtype: 'success',
              is_error: false,
              model: 'fixture-model-exact',
              usage: { output_tokens: 1 },
              structured_output: {},
            }) + '\n',
          ),
        );
      }
      return Promise.resolve({ code: 0 });
    });
    const prepared = await prepareClaudeCli(runtime, '2.1.358');
    if (prepared.kind !== 'ready') throw new Error('fixture_not_ready');
    await expect(prepared.run({ ...input(), uploadProxyUrl: proxyUrl })).resolves.toMatchObject({
      kind: 'success',
    });
    expect(executions.mock.calls.map(([options]) => options.executable)).toEqual([
      process.execPath,
      process.execPath,
      process.execPath,
    ]);
    expect(executions.mock.calls.map(([{ env }]) => env.CLAUDE_CODE_OAUTH_TOKEN)).toEqual([
      undefined,
      'fixture-token',
      'fixture-token',
    ]);
    expect(executions.mock.calls[2]?.[0].env).toMatchObject({
      TZ: 'Asia/Taipei',
      HTTPS_PROXY: proxyUrl,
    });

    const text = input({
      allowedEnv: { CLAUDE_CODE_OAUTH_TOKEN: 'fixture-token' },
      uploadProxyUrl: proxyUrl,
    });
    await expect(runClaudeCli(text)).resolves.toMatchObject({ kind: 'success' });
    expect(executions.mock.calls[3]?.[0].env.HTTP_PROXY).toBeUndefined();
    expect(executions.mock.calls[4]?.[0].env.HTTPS_PROXY).toBeUndefined();
  });

  it.each([
    ['oauth', {}],
    ['oauth', { CLAUDE_CODE_OAUTH_TOKEN: '' }],
    ['oauthThirdParty', { CLAUDE_CODE_OAUTH_TOKEN: secret }],
  ] as const)('拒絕無有效來源的登入 %s（第 %# 種）', async (mode, allowedEnv) => {
    useFake(mode);
    expect(await runClaudeCli(input({ allowedEnv }))).toMatchObject({ kind: 'not_subscription' });
    expect(await expectRequests(0)).toHaveLength(1);
  });

  it('另一程序讀到完整命令列，但找不到帳本名與句子', async () => {
    useFake('promptInspect');
    const systemPrompt = '虛構帳本 C1-FAKE-BOOK\r\n含雙引號"與中文🍜\n';
    const content = [{ type: 'text', text: '虛構輸入 C1-FAKE-INPUT' }] as const;
    expect(await runClaudeCli(input({ systemPrompt, content }))).toMatchObject({ kind: 'success' });
    const events = await marks();
    const inspection = events.find(({ commandLine }) => commandLine);
    expect(inspection?.commandLine).toEqual({
      seen: true,
      secretVisible: false,
      privatePrompt: true,
    });
    expect(inspection?.prompt).toBe(systemPrompt);
    await expectRequests(1);
  });

  it('NODE_DEBUG=child_process 時拒絕啟動且無帳本名稱或憑證', () => {
    const script = `
      const fs = require('node:fs');
      const resolved = JSON.parse(fs.readFileSync(0, 'utf8'));
      const processes = require(resolved.processesModule);
      const launch = processes.runCliProcess;
      processes.runCliProcess = (options) => launch({ ...options,
        args: [resolved.fakeCli, 'success', resolved.marker, ...options.args] });
      const { runClaudeCli } = require(resolved.cliModule);
      void runClaudeCli({ ...resolved.request, deadlineAtMs: Date.now() + 10_000, signal: new AbortController().signal })
        .then((reply) => process.stdout.write(JSON.stringify(reply)));
    `;
    const debugBook = '虛構帳本代號C1';
    const debug = spawnSync(
      process.execPath,
      ['-r', require.resolve('ts-node/register/transpile-only'), '-e', script],
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 12_000,
        env: {
          NODE_DEBUG: 'child_process',
          ...(process.platform === 'win32' ? { SYSTEMROOT: process.env.SystemRoot } : {}),
        },
        input: JSON.stringify({
          processesModule: join(__dirname, 'cli-process.ts'),
          cliModule: join(__dirname, 'claude-cli.ts'),
          fakeCli,
          marker,
          request: input({
            systemPrompt: debugBook,
            allowedEnv: { CLAUDE_CODE_OAUTH_TOKEN: secret },
          }),
        }),
      },
    );
    expect(debug.error).toBeUndefined();
    expect(debug.status).toBe(0);
    const output = debug.stdout + debug.stderr;
    expect(output.includes(debugBook)).toBe(false);
    expect(output.includes('c1-hidden@example.invalid')).toBe(false);
    expect(JSON.parse(debug.stdout) as unknown).toMatchObject({ kind: 'process_failed' });
    expect(existsSync(marker)).toBe(false);
  });

  it.each([400, 1_000])('文字清單含 %i 個分類仍可完整送出', async (count) => {
    useFake('promptInspect');
    const categories = Array.from({ length: count }, (_, index) => `C${index + 1}`);
    const system = categories.map((category) => `${category} ${'虛'.repeat(200)}`).join('\n');
    const request = claudeTextRequestSchema.parse({
      version: 1,
      deadlineAtMs: Date.now() + 10_000,
      system,
      user: '虛構句子',
      schema: AI_WIRE_JSON_SCHEMA,
      maxOutputTokens: 512,
      codes: { ledgers: ['L1'], categories, accounts: categories.map((_, i) => `A${i + 1}`) },
    });
    expect(await runClaudeCli(toClaudeTextCliInput(request, input()))).toMatchObject({
      kind: 'success',
    });
    const events = await expectRequests(1);
    expect(events.find(({ prompt }) => prompt)?.prompt === system).toBe(true);
    const jsonSchema = events[1]?.args?.[events[1].args.indexOf('--json-schema') + 1] ?? '';
    expect(Buffer.byteLength(jsonSchema)).toBeLessThanOrEqual(12 * 1024);
    expect(jsonSchema.includes(`"C${count}"`)).toBe(count === 400);
  });

  it.each([
    ['fragmentDrafts', 'drafts', 30, 256 * 1024],
    ['fragmentDocument', 'rows', 160, 2 * 1024 * 1024],
  ] as const)(
    '每段 3 字元的 %s 成功回傳 %s 共 %i 筆',
    async (mode, field, count, maxOutputBytes) => {
      useFake(mode);
      const reply = await runClaudeCli(input({ maxOutputBytes, maxOutputTokens: 12_000 }));
      expect(reply.kind).toBe('success');
      if (reply.kind !== 'success') return;
      expect(reply.structuredOutput).toHaveProperty(field);
      expect((reply.structuredOutput as Record<string, unknown>)[field]).toHaveLength(count);
      const stats = (await expectRequests(1)).find(({ fragments }) => fragments);
      expect(stats?.maxFragmentLength).toBe(3);
      expect(stats?.rawBytes).toBeGreaterThan(maxOutputBytes);
    },
  );

  it('子程序未讀入大型輸入便回成功時，回傳程序失敗', async () => {
    useFake('earlyInput');
    const content = [{ type: 'text', text: 'x'.repeat(512 * 1024) }] as const;
    expect(await runClaudeCli(input({ content }))).toMatchObject({ kind: 'process_failed' });
    await expectRequests(1);
  });

  it.each([
    ['modelTokensOnly', 47],
    ['usageTokensHigher', 46],
    ['nullUsageTokens', 46],
  ] as const)('輸出用量 %s 採 usage 與 modelUsage 的較大值', async (mode, outputTokens) => {
    useFake(mode);
    expect(await runClaudeCli(input())).toMatchObject({ kind: 'success', usage: { outputTokens } });
  });

  it.each([
    ['loggedOut', 'auth_failed'],
    ['authMissing', 'auth_failed'],
    ['authHuge', 'auth_failed'],
    ['authExit', 'auth_failed'],
    ['apiLogin', 'not_subscription'],
    ['thirdParty', 'not_subscription'],
    ['missingPlan', 'not_subscription'],
  ])('登入 %s 分類為 %s，送出 0 次', async (mode, kind) => {
    useFake(mode);
    expect(await runClaudeCli(input())).toMatchObject({ kind, usage: {} });
    expect(await expectRequests(0)).toHaveLength(1);
  });

  it('登入檢查耗用共同期限，逾時不啟動請求', async () => {
    useFake('authSlow');
    expect(await runClaudeCli(input({ deadlineAtMs: Date.now() + 3_500 }))).toMatchObject({
      kind: 'timeout',
    });
    expect(await expectRequests(0)).toHaveLength(1);
  });

  it.each(['parent', 'allowedEnv'])('有 API 金鑰時連登入檢查都不啟動（%s）', async (location) => {
    useFake('success');
    const key = 'ANTHROPIC_API_KEY';
    const saved = process.env[key];
    try {
      if (location === 'parent') process.env[key] = secret;
      const allowedEnv = location === 'allowedEnv' ? { anthropic_api_key: secret } : {};
      expect(await runClaudeCli(input({ allowedEnv }))).toMatchObject({ kind: 'not_subscription' });
      expect(await expectRequests(0)).toEqual([]);
    } finally {
      if (saved === undefined) delete process.env[key];
      else process.env[key] = saved;
    }
  });

  it.each([
    ['truncated', 'truncated'],
    ['refusal', 'refusal'],
    ['retry', 'process_failed'],
    ['authRetry', 'auth_failed'],
    ['plain429', 'process_failed'],
    ['plainRejected429', 'process_failed'],
    ['blankRateLimitType', 'process_failed'],
    ['secondMessage', 'process_failed'],
    ['limit', 'subscription_limit'],
    ['overage', 'extra_usage'],
    ['tool', 'invalid_output'],
    ['fullTool', 'invalid_output'],
    ['bytes', 'output_too_large'],
    ['stdoutBytes', 'output_too_large'],
    ['tokens', 'output_too_large'],
    ['modelTokens', 'output_too_large'],
    ['structuredBytes', 'output_too_large'],
    ['malformed', 'invalid_output'],
    ['badUtf8', 'invalid_output'],
    ['serverError', 'process_failed'],
    ['modelAuthError', 'auth_failed'],
    ['wrongStreamingModel', 'model_mismatch'],
  ])('串流 %s 立即停止，分類為 %s，送出 1 次且草稿 0 筆', async (mode, kind) => {
    useFake(mode);
    const reply = await runClaudeCli(input());
    expect(reply).toEqual({
      kind,
      usage: expect.any(Object) as object,
      durationMs: expect.any(Number) as number,
    });
    await expectRequests(1);
  });

  it.each([
    ['resultError', 'process_failed'],
    ['invalidUsageTokens', 'invalid_output'],
    ['unsafeModelTokens', 'invalid_output'],
    ['invalidModelCacheTokens', 'invalid_output'],
    ['deepStructured', 'invalid_output'],
    ['nonSuccessSubtype', 'process_failed'],
    ['nullStructured', 'invalid_output'],
    ['arrayStructured', 'invalid_output'],
    ['formatRetries', 'invalid_output'],
    ['noStructured', 'invalid_output'],
    ['noResult', 'invalid_output'],
    ['twoResults', 'invalid_output'],
    ['noFinalUsage', 'invalid_output'],
    ['initOnly', 'model_mismatch'],
    ['wrongUsageModel', 'model_mismatch'],
    ['exit', 'process_failed'],
  ])('結束時 %s 分類為 %s，送出 1 次且草稿 0 筆', async (mode, kind) => {
    useFake(mode);
    const reply = await runClaudeCli(input());
    expect(reply).toMatchObject({ kind });
    expect(reply).not.toHaveProperty('structuredOutput');
    await expectRequests(1);
  });

  it('主程序成功退出後仍結束兩層子程序，殘留為 0', async () => {
    useFake('treeExit');
    expect(await runClaudeCli(input())).toMatchObject({ kind: 'success' });
    const events = await expectRequests(1);
    const descendants = events.flatMap(({ descendant }) => (descendant ? [descendant] : []));
    expect(descendants).toHaveLength(2);
    expect(await Promise.all(descendants.map(isAlive))).toEqual([false, false]);
  });

  it('逾時強制結束兩層子程序，送出 1 次且殘留為 0', async () => {
    useFake('tree');
    const reply = await runClaudeCli(input({ deadlineAtMs: Date.now() + 4_500 }));
    expect(reply).toMatchObject({ kind: 'timeout' });
    expect(reply.durationMs).toBeLessThan(4_500);
    const events = await expectRequests(1);
    const descendants = events.flatMap(({ descendant }) => (descendant ? [descendant] : []));
    expect(descendants).toHaveLength(2);
    expect(await Promise.all(descendants.map(isAlive))).toEqual([false, false]);
  });

  it.each(
    Array.from(
      { length: Number(process.env.C2_CLI_BOUNDARY_RUNS ?? '1') },
      (_, index) => index + 1,
    ),
  )('C2 剛好達到最低時間，強制結束後仍接收下一句（第 %i 輪）', async () => {
    useFake('tree');
    const runner = new ClaudeTextRunner(process.execPath);
    const signal = new AbortController().signal;
    const now = Date.now();
    const deadlineAtMs = now + CLAUDE_TEXT_MIN_RUN_MS;
    const request = claudeTextRequestSchema.parse({
      version: 1,
      deadlineAtMs,
      system: '虛構清單',
      user: '早餐 60',
      schema: AI_WIRE_JSON_SCHEMA,
      maxOutputTokens: 512,
    });
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
    let work;
    try {
      const slot = runner.tryAcquire(deadlineAtMs, signal);
      if (!slot) throw new Error('未取得最低時間的名額');
      work = slot.run(request);
    } finally {
      clock.mockRestore();
    }
    const reply = await work;
    expect(reply.kind).toBe('timeout');
    expect(reply.durationMs).toBeLessThan(CLAUDE_TEXT_MIN_RUN_MS);
    const events = await expectRequests(1);
    const descendants = events.flatMap(({ descendant }) => descendant ?? []);
    expect(descendants).toHaveLength(2);
    expect(await Promise.all(descendants.map(isAlive))).toEqual([false, false]);
    const next = runner.tryAcquire(Date.now() + 60_000, signal);
    expect(next).toBeDefined();
    next?.release();
  });

  it('取得名額後只剩 230 毫秒時，3 次都逾時而不啟動，下一句成功', async () => {
    useFake('success');
    const runner = new ClaudeTextRunner(process.execPath);
    const signal = new AbortController().signal;
    const now = Date.now();
    const deadlineAtMs = now + 10_000;
    const request = claudeTextRequestSchema.parse({
      version: 1,
      deadlineAtMs,
      system: '虛構清單',
      user: '早餐 60',
      schema: AI_WIRE_JSON_SCHEMA,
      maxOutputTokens: 512,
    });
    const clock = jest.spyOn(Date, 'now');
    try {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        clock.mockReturnValue(now);
        const slot = runner.tryAcquire(deadlineAtMs, signal);
        if (!slot) throw new Error('未取得預留的名額');
        clock.mockReturnValue(deadlineAtMs - 230);
        try {
          expect(await slot.run(request)).toMatchObject({ kind: 'timeout' });
        } finally {
          slot.release();
        }
      }
      expect(await expectRequests(0)).toEqual([]);
    } finally {
      clock.mockRestore();
    }
    const next = runner.tryAcquire(deadlineAtMs, signal);
    expect(await next?.run(request)).toMatchObject({ kind: 'success' });
    await expectRequests(1);
  });

  it.each(Array.from({ length: Number(process.env.C1_RESIDUE_RUNS ?? '1') }, (_, i) => i + 1))(
    '中斷強制結束兩層子程序，殘留為 0（第 %i 輪）',
    async () => {
      useFake('tree');
      const abort = new AbortController();
      const running = runClaudeCli(input({ signal: abort.signal }));
      try {
        await waitForTree();
      } finally {
        abort.abort();
        await running;
      }
      expect(await running).toMatchObject({ kind: 'aborted' });
      const events = await expectRequests(1);
      const pids = events.flatMap(({ descendant, pid }) => descendant ?? pid ?? []);
      expect(pids).toHaveLength(4);
      expect(await Promise.all(pids.map(isAlive))).toEqual([false, false, false, false]);
    },
  );

  it('一開始已中斷時，啟動與送出皆為 0 次', async () => {
    useFake('success');
    expect(await runClaudeCli(input({ signal: AbortSignal.abort() }))).toMatchObject({
      kind: 'aborted',
    });
    expect(await expectRequests(0)).toEqual([]);
  });

  it.each([false, true])('無法確認退出時維持優先分類（目錄移除失敗：%s）', async (failRemoval) => {
    useFake('success');
    jest
      .spyOn(processes, 'runCliProcess')
      .mockImplementationOnce((options) =>
        actualRun({ ...options, args: [fakeCli, 'success', marker, ...options.args] }),
      )
      .mockImplementationOnce(async (options) => {
        const reply = await actualRun({
          ...options,
          args: [fakeCli, 'success', marker, ...options.args],
        });
        return { ...reply, stopped: 'termination_unconfirmed' };
      });
    if (failRemoval) {
      jest.spyOn(fs, 'rm').mockImplementationOnce(actualRm).mockRejectedValue(new Error(secret));
    }
    expect(await runClaudeCli(input({ deadlineAtMs: Date.now() + 3_800 }))).toMatchObject({
      kind: 'termination_unconfirmed',
    });
    if (failRemoval) {
      const events = await marks();
      expect(events.flatMap(({ modelCall }) => modelCall ?? [])).toEqual([1]);
      expect(existsSync(join(events[1]!.cwd!, 'system-prompt.txt'))).toBe(false);
    } else {
      await expectRequests(1);
    }
  });

  it.each([
    [500, 'success'],
    [10_000, 'cleanup_failed'],
  ] as const)('另一程序持有提示檔 %i 毫秒時回 %s，清理受共同期限限制', async (holdMs, kind) => {
    let locker: ReturnType<typeof startPromptLocker> | undefined;
    let promptPath: string | undefined;
    jest.spyOn(processes, 'runCliProcess').mockImplementation(async (options) => {
      const reply = await actualRun({
        ...options,
        args: [fakeCli, 'success', marker, ...options.args],
      });
      if (!options.promptFile) return reply;
      promptPath = options.promptFile.path;
      locker = startPromptLocker(promptPath, holdMs);
      await locker.ready;
      return reply;
    });
    const budgetMs = 4_500;
    const deadlineAtMs = Date.now() + budgetMs;
    try {
      const reply = await runClaudeCli(input({ deadlineAtMs }));
      expect(locker).toBeDefined();
      expect(reply.kind).toBe(kind);
      expect(existsSync(promptPath!)).toBe(kind === 'cleanup_failed');
      if (kind === 'cleanup_failed') {
        expect(reply).not.toHaveProperty('structuredOutput');
        expect(reply.durationMs).toBeGreaterThanOrEqual(budgetMs - 25);
        expect(reply.durationMs).toBeLessThanOrEqual(budgetMs);
      } else {
        await expectRequests(1);
      }
    } finally {
      locker?.stop();
      await locker?.done;
    }
  });

  it('只有目錄刪不掉時，提示檔已刪除且到期回 cleanup_failed', async () => {
    useFake('success');
    const removeDirectory = jest
      .spyOn(fs, 'rm')
      .mockImplementationOnce(actualRm)
      .mockRejectedValue(new Error(secret));
    const reply = await runClaudeCli(input({ deadlineAtMs: Date.now() + 3_800 }));
    expect(reply).toEqual({
      kind: 'cleanup_failed',
      usage: {
        inputTokens: 390,
        outputTokens: 46,
        cacheReadInputTokens: 17,
        cacheCreationInputTokens: 94,
      },
      durationMs: expect.any(Number) as number,
    });
    const events = await marks();
    expect(events.flatMap(({ modelCall }) => modelCall ?? [])).toEqual([1]);
    expect(existsSync(events[1]!.cwd!)).toBe(true);
    expect(existsSync(join(events[1]!.cwd!, 'system-prompt.txt'))).toBe(false);
    expect(removeDirectory.mock.calls.length).toBeGreaterThan(2);
  });

  it.each([30, -13])(
    '主執行緒停到期限偏移 %i 毫秒，晚到的程序仍清理提示檔與目錄',
    async (offsetMs) => {
      const wallNow = performance.now.bind(performance);
      const wallSetTimeout = setTimeout;
      const wallClearTimeout = clearTimeout;
      const testStartedAt = wallNow();
      const budgetMs = 400;
      const phases: string[] = [];
      const record = (phase: string): void => {
        phases.push(`${phase} ${Math.round(wallNow() - testStartedAt)} 毫秒`);
      };
      const pause = new Int32Array(new SharedArrayBuffer(4));
      const abort = new AbortController();
      let resultLine = '';
      let resumedAt: number | undefined;
      let wallDeadline: number | undefined;
      let observedPath: string | undefined;
      let finalTick: ReturnType<typeof setTimeout> | undefined;
      const unlink = jest.spyOn(fs, 'unlink');
      const rm = jest.spyOn(fs, 'rm');
      jest.spyOn(processes, 'runCliProcess').mockImplementation(async (options) => {
        const phase = options.promptFile ? '正式程序' : '登入';
        record(`${phase}啟動`);
        const reply = await actualRun({
          ...options,
          args: [fakeCli, 'modelTokensOnly', marker, ...options.args],
          onOutput: (chunk) => {
            const failure = options.onOutput(chunk);
            if (!failure && options.promptFile && resumedAt === undefined) {
              if (!resultLine) record('收到正式輸出');
              resultLine += chunk.toString();
              if (resultLine.includes('"type":"result"')) {
                record('收到結果行');
                observedPath = options.promptFile.path;
                const armedAt = wallNow();
                wallDeadline = armedAt + budgetMs;
                const resumeTarget = wallDeadline + offsetMs;
                // Windows 定時器可能多等一個刻度。最後一小段仍阻塞主執行緒並讀實際時鐘。
                Atomics.wait(pause, 0, 0, Math.max(0, resumeTarget - wallNow() - 20));
                while (wallNow() < resumeTarget) {
                  // 等到指定的期限偏移。
                }
                resumedAt = wallNow();
                const elapsed = Math.floor(resumedAt - armedAt);
                jest.advanceTimersByTime(elapsed);
                if (resumedAt < wallDeadline) {
                  finalTick = wallSetTimeout(
                    () => {
                      jest.advanceTimersByTime(
                        Math.max(0, Math.floor(wallNow() - armedAt) - elapsed),
                      );
                    },
                    wallDeadline - resumedAt + 1,
                  );
                }
              }
            }
            return failure;
          },
        });
        record(`${phase}回傳 ${reply.stopped ?? reply.code}`);
        return reply;
      });

      // 初始化期間停住測試時鐘。收到結果後按主執行緒的實際停頓時間推進期限。
      jest.useFakeTimers({
        doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'hrtime'],
      });
      const watchdog = wallSetTimeout(() => {
        record('等待測試程序逾時');
        abort.abort();
        jest.advanceTimersByTime(budgetMs + 50);
      }, 20_000);
      let reply: Awaited<ReturnType<typeof runClaudeCli>>;
      let returnedAt: number;
      try {
        reply = await runClaudeCli(
          input({ deadlineAtMs: Date.now() + budgetMs, signal: abort.signal }),
        );
        returnedAt = wallNow();
      } finally {
        wallClearTimeout(watchdog);
        wallClearTimeout(finalTick);
        jest.useRealTimers();
      }
      if (resumedAt === undefined || wallDeadline === undefined || observedPath === undefined) {
        throw new Error(
          `未進入停頓。分類 ${reply.kind}，實際耗時 ${Math.round(returnedAt - testStartedAt)} 毫秒。階段 ${phases.join('、')}`,
        );
      }
      expect(resumedAt).toBeGreaterThanOrEqual(wallDeadline + offsetMs - 2);
      if (offsetMs < 0) expect(resumedAt).toBeLessThan(wallDeadline);
      expect(returnedAt).toBeLessThanOrEqual(Math.max(resumedAt, wallDeadline) + 30);
      expect(reply.kind).toBe('termination_unconfirmed');
      await expectRemovedWithin700ms(dirname(observedPath));
      expect(existsSync(observedPath)).toBe(false);
      expect(unlink.mock.calls.filter(([path]) => path === observedPath)).toEqual([[observedPath]]);
      const directory = dirname(observedPath);
      expect(rm.mock.calls.filter(([path]) => path === directory)).toHaveLength(1);
      const directoryCall = rm.mock.calls.findIndex(([path]) => path === directory);
      expect(unlink.mock.invocationCallOrder[0]).toBeLessThan(
        rm.mock.invocationCallOrder[directoryCall]!,
      );
    },
    25_000,
  );

  it('期限到達後才建立完成的暫存目錄會被移除', async () => {
    const deadlineAtMs = Date.now() + 120;
    let releaseCreation!: () => void;
    const waitForRelease = new Promise<void>((resolve) => {
      releaseCreation = resolve;
    });
    let creation: Promise<string> | undefined;
    jest.spyOn(fs, 'mkdtemp').mockImplementationOnce(() => {
      creation = waitForRelease.then(() => actualMkdtemp(join(folder, 'late-work-')));
      return creation;
    });
    const launch = jest.spyOn(processes, 'runCliProcess');
    try {
      expect(await runClaudeCli(input({ deadlineAtMs }))).toMatchObject({ kind: 'cleanup_failed' });
      await delay(Math.max(0, deadlineAtMs - Date.now()) + 15);
    } finally {
      releaseCreation();
    }
    expect(creation).toBeDefined();
    await expectRemovedWithin700ms(await creation!);
    expect(launch).not.toHaveBeenCalled();
  });

  it('刪提示檔到期仍失敗時，回傳後仍嘗試刪除目錄', async () => {
    useFake('success');
    jest
      .spyOn(fs, 'unlink')
      .mockRejectedValue(Object.assign(new Error('檔案忙碌'), { code: 'EBUSY' }));
    const rm = jest.spyOn(fs, 'rm');
    expect(await runClaudeCli(input({ deadlineAtMs: Date.now() + 5_000 }))).toMatchObject({
      kind: 'cleanup_failed',
    });
    const [, request] = await marks();
    expect(request?.cwd).toBeDefined();
    await expectRemovedWithin700ms(request!.cwd!);
    expect(rm.mock.calls.filter(([path]) => path === request?.cwd)).toHaveLength(1);
  });

  it('只傳入允許的環境與固定設定，錯誤和日誌無句子、路徑、email 或憑證', async () => {
    useFake('malformed');
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const reply = await runClaudeCli(
      input({
        allowedEnv: {
          LANG: 'C',
          ANTHROPIC_BASE_URL: secret,
          DATABASE_URL: secret,
          JWT_SECRET: secret,
          arbitrary: secret,
          CLAUDE_CODE_MAX_RETRIES: '9',
        },
      }),
    );
    const events = await expectRequests(1);
    const allowed = [
      'LANG',
      ...(process.platform === 'win32' ? ['SYSTEMROOT'] : []),
      'CLAUDE_CODE_EFFORT_LEVEL',
      'CLAUDE_CODE_MAX_RETRIES',
      'CLAUDE_CODE_NO_MODEL_FALLBACK',
      'CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK',
      'CLAUDE_CODE_NONSTREAMING_TIMEOUT_RETRIES',
      'CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS',
      'MAX_STRUCTURED_OUTPUT_RETRIES',
      'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
      'DISABLE_AUTOUPDATER',
      'CLAUDE_CODE_SKIP_PROMPT_HISTORY',
      'ENABLE_TOOL_SEARCH',
      'CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL',
    ].sort();
    for (const entry of events.slice(0, 2)) expect(entry.env?.sort()).toEqual(allowed);
    for (const entry of events.slice(0, 2)) {
      expect(entry.fixedEnv).toEqual({
        CLAUDE_CODE_EFFORT_LEVEL: 'medium',
        CLAUDE_CODE_MAX_RETRIES: '0',
        CLAUDE_CODE_NO_MODEL_FALLBACK: '1',
        CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: '1',
        CLAUDE_CODE_NONSTREAMING_TIMEOUT_RETRIES: '0',
        CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: '1',
        MAX_STRUCTURED_OUTPUT_RETRIES: '1',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        DISABLE_AUTOUPDATER: '1',
        CLAUDE_CODE_SKIP_PROMPT_HISTORY: '1',
        ENABLE_TOOL_SEARCH: 'false',
        CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: '1',
      });
    }
    expect(reply).toMatchObject({ kind: 'invalid_output', usage: {} });
    const exposed = JSON.stringify([reply, log.mock.calls, error.mock.calls, warn.mock.calls]);
    for (const fragment of ['機密', '路徑', 'c1-hidden@', folder, events[0]!.cwd!, events[1]!.cwd!])
      expect(exposed).not.toContain(fragment);
    expect(log).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });
});

/** 直接檢驗 CLI 兩種報量格式，避免把整組格式錯誤的資料當成缺值。 */
describe('Claude CLI 用量物件', () => {
  it.each([
    ['error_during_execution', true, {}, 'process_failed'],
    ['error_max_structured_output_retries', true, {}, 'invalid_output'],
    ['error_during_execution', true, { other: {} }, 'model_mismatch'],
    ['error_during_execution', true, [], 'model_mismatch'],
    ['success', false, {}, 'model_mismatch'],
  ] as const)('依結果 %s 與模型用量分類（第 %# 種）', (subtype, isError, modelUsage, kind) => {
    const stream = new CliStream('fixture', 512, 12_000, 50_000);
    const result = {
      type: 'result',
      subtype,
      is_error: isError,
      usage: { output_tokens: 1 },
      modelUsage,
      structured_output: {},
    };
    expect(stream.consume(Buffer.from(JSON.stringify(result) + '\n'))).toBe(kind);
  });

  it.each(['文字', 3, []])('拒絕整組用量不是物件的事件（第 %# 種）', (badUsage) => {
    const model = 'fixture-model-exact';
    const result = {
      type: 'result',
      subtype: 'success',
      is_error: false,
      structured_output: {},
      model,
    };
    for (const usage of [
      { usage: badUsage, modelUsage: { [model]: { outputTokens: 1 } } },
      { usage: { output_tokens: 1 }, modelUsage: { [model]: badUsage } },
    ]) {
      const stream = new CliStream(model, 512, 12_000, 50_000);
      expect(stream.consume(Buffer.from(JSON.stringify({ ...result, ...usage }) + '\n'))).toBe(
        'invalid_output',
      );
    }
  });

  it.each([
    { usage: null, modelUsage: { fixture: { outputTokens: 1 } } },
    { usage: { output_tokens: 1 }, modelUsage: { fixture: null } },
  ])('整組用量為 null 時仍接受另一處有效的報量（第 %# 種）', (usage) => {
    const stream = new CliStream('fixture', 512, 12_000, 50_000);
    const result = {
      type: 'result',
      subtype: 'success',
      is_error: false,
      structured_output: {},
      ...usage,
    };
    expect(stream.consume(Buffer.from(JSON.stringify(result) + '\n'))).toBeUndefined();
    expect(stream.finish(0)).toBeUndefined();
  });
});
