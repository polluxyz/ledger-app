/** 以 Node 替身驗證 CLI 的固定結果、環境、送出次數與完成時的清理。 */
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { runClaudeCli } from './claude-cli';
import * as processes from './cli-process';
import type { ClaudeCliInput } from './claude-cli.types';

const secret = 'C1_{機密}"\\路徑 c1-hidden@example.invalid';
const actualRun = processes.runCliProcess;
const actualRm = fs.rm;
const fakeCli = join(__dirname, 'fake-claude.cjs');

interface Marker {
  cwd?: string;
  pid?: number;
  cwdEntries?: string[];
  args?: string[];
  env?: string[];
  input?: unknown;
  modelCall?: number;
  descendant?: number;
}

let folder: string;
let marker: string;

function input(overrides: Partial<ClaudeCliInput> = {}): ClaudeCliInput {
  return {
    executable: process.execPath,
    model: 'fixture-model-exact',
    effort: 'medium',
    systemPrompt: secret,
    jsonSchema: { type: 'object', description: secret },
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
      expect(entry.cwdEntries).toEqual([]);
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
      '--system-prompt',
      secret,
      '-p',
      '--json-schema',
      JSON.stringify({ type: 'object', description: secret }),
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

  it.each([
    ['loggedOut', 'auth_failed'],
    ['authMissing', 'auth_failed'],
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
    ['secondMessage', 'process_failed'],
    ['limit', 'subscription_limit'],
    ['overage', 'extra_usage'],
    ['tool', 'invalid_output'],
    ['fullTool', 'invalid_output'],
    ['bytes', 'output_too_large'],
    ['stdoutBytes', 'output_too_large'],
    ['tokens', 'output_too_large'],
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

  it('無法確認退出時回傳獨立分類並嘗試清理目錄', async () => {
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
    expect(await runClaudeCli(input())).toMatchObject({ kind: 'termination_unconfirmed' });
    await expectRequests(1);
  });

  it('正式請求清理失敗時回傳固定分類，且不附上成功的草稿', async () => {
    useFake('success');
    jest.spyOn(fs, 'rm').mockImplementationOnce(actualRm).mockRejectedValueOnce(new Error(secret));
    const reply = await runClaudeCli(input());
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
    expect(reply).toMatchObject({ kind: 'invalid_output', usage: {} });
    const exposed = JSON.stringify([reply, log.mock.calls, error.mock.calls, warn.mock.calls]);
    for (const fragment of ['機密', '路徑', 'c1-hidden@', folder, events[0]!.cwd!, events[1]!.cwd!])
      expect(exposed).not.toContain(fragment);
    expect(log).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });
});
