/** 先確認訂閱登入，再啟動單次 CLI 請求。每個程序各自使用空暫存目錄。 */
import { mkdtemp, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { debuglog } from 'node:util';
import { z } from 'zod';
import { runCliProcess } from './cli-process';
import { CliStream } from './cli-stream';
import type { ClaudeCliFailure, ClaudeCliInput, ClaudeCliResult } from './claude-cli.types';

/** 辨識開立上傳額度時，使用與模型程式標準輸入完全相同的字串。 */
export function serializeClaudeCliInput(content: ClaudeCliInput['content']): string {
  return JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n';
}

const authStatus = z.object({
  loggedIn: z.boolean(),
  authMethod: z.string().nullish(),
  apiProvider: z.string().nullish(),
  subscriptionType: z.string().nullish(),
});
const subscriptionTypes = new Set(['pro', 'max', 'team', 'enterprise']);
const promptFilename = 'system-prompt.txt';
const apiCredentials = new Set([
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_API_KEY_FD',
  'CLAUDE_CODE_API_KEY',
]);
const allowedKeys = new Set([
  'PATH',
  'SYSTEMROOT',
  'COMSPEC',
  'PATHEXT',
  'SYSTEMDRIVE',
  'WINDIR',
  'HOME',
  'HOMEDRIVE',
  'HOMEPATH',
  'USERPROFILE',
  'TEMP',
  'TMP',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_CODE_OAUTH_TOKEN',
]);

const fixedEnvironment = {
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
};
const checkedSubscription = Symbol();

function containsApiCredential(env: NodeJS.ProcessEnv): boolean {
  return Object.keys(env).some((key) => apiCredentials.has(key.toUpperCase()) && !!env[key]);
}

function buildEnvironment(
  input: Pick<ClaudeCliInput, 'allowedEnv' | 'effort' | 'uploadProxyUrl'>,
  recognizer = false,
): NodeJS.ProcessEnv {
  // 僅傳入呼叫端明示的必要鍵，且不能以同名的 Windows 環境變數改寫固定設定。
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(input.allowedEnv)) {
    const normalized = key.toUpperCase();
    if (
      (allowedKeys.has(normalized) || (recognizer && normalized === 'TZ')) &&
      value !== undefined
    ) {
      env[process.platform === 'win32' ? normalized : key] = value;
    }
  }
  // Windows 執行檔啟動時需要系統目錄，即使呼叫端沒有指定其他環境變數。
  if (process.platform === 'win32') env.SYSTEMROOT ??= process.env.SystemRoot ?? 'C:\\Windows';
  return {
    ...env,
    ...fixedEnvironment,
    CLAUDE_CODE_EFFORT_LEVEL: input.effort,
    ...(recognizer &&
      input.uploadProxyUrl && {
        HTTPS_PROXY: input.uploadProxyUrl,
        HTTP_PROXY: input.uploadProxyUrl,
        NO_PROXY: '',
      }),
  };
}

function parseAuthStatus(
  data: Buffer[],
  hasExplicitOAuthToken: boolean,
  requireExplicitOAuth = false,
): ClaudeCliFailure | undefined {
  try {
    const stdout = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(data));
    // Zod 只投影 4 個欄位。登入輸出與解析錯誤都不穿過監督核心。
    const status = authStatus.safeParse(JSON.parse(stdout) as unknown).data;
    if (!status?.loggedIn) return 'auth_failed';
    if (status.apiProvider !== 'firstParty') return 'not_subscription';
    if (
      !requireExplicitOAuth &&
      status.authMethod === 'claude.ai' &&
      subscriptionTypes.has(status.subscriptionType ?? '')
    )
      return undefined;
    // setup-token 不回訂閱類型。只有呼叫端明示並交給 CLI 的憑證才適用。
    if (
      status.authMethod === 'oauth_token' &&
      hasExplicitOAuthToken &&
      status.subscriptionType == null
    )
      return undefined;
    return 'not_subscription';
  } catch {
    return 'auth_failed';
  }
}

async function removeBeforeDeadline(
  remove: () => Promise<void>,
  deadline: number,
): Promise<boolean> {
  // 即使呼叫端已收到失敗結果，晚到的清理也必須至少嘗試一次。
  do {
    try {
      await remove();
      return performance.now() < deadline;
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT')
        return performance.now() < deadline;
    }
    const waitMs = Math.min(25, deadline - performance.now());
    if (waitMs < 1) break;
    await delay(waitMs);
  } while (performance.now() < deadline);
  return false;
}

async function inEmptyDirectory(
  deadline: number,
  run: (cwd: string) => Promise<ClaudeCliFailure | undefined>,
  onCleanupRequired: ClaudeCliInput['onCleanupRequired'],
  fileToRemoveFirst?: string,
): Promise<ClaudeCliFailure | undefined> {
  // 在共同期限內保留最後一次定時器與結果的排程時間，Windows 的定時器刻度較粗。
  const dispatchMarginMs = Math.min(
    process.platform === 'win32' ? 20 : 4,
    Math.max(0, (deadline - performance.now()) / 4),
  );
  const cleanupBy = deadline - dispatchMarginMs;
  let timedOut = false;
  let stage: 'creating' | 'running' | 'cleaning' = 'creating';
  let failure: ClaudeCliFailure | undefined;
  let directory: string | undefined;
  const work = async (): Promise<ClaudeCliFailure | undefined> => {
    let cwd: string;
    try {
      cwd = await mkdtemp(join(tmpdir(), 'ledger-claude-'));
      directory = cwd;
    } catch {
      return 'process_failed';
    }
    try {
      stage = 'running';
      failure = timedOut ? 'timeout' : await run(cwd);
    } catch {
      failure = 'process_failed';
    }
    stage = 'cleaning';
    // 提示檔先單獨清理，以免其他檔案或目錄的錯誤留下提示。兩步共用程序期限。
    const fileRemoved =
      !fileToRemoveFirst ||
      (await removeBeforeDeadline(() => unlink(join(cwd, fileToRemoveFirst)), cleanupBy));
    const directoryRemoved = await removeBeforeDeadline(
      () => rm(cwd, { recursive: true, force: true }),
      cleanupBy,
    );
    // 未確認的程序仍可能執行，須保留這個優先級較高的結果供呼叫端停收。
    return (fileRemoved && directoryRemoved) || failure === 'termination_unconfirmed'
      ? failure
      : 'cleanup_failed';
  };
  let timer: NodeJS.Timeout | undefined;
  const pending = work();
  const result = await Promise.race([
    pending,
    new Promise<ClaudeCliFailure>((resolve) => {
      timer = setTimeout(
        () => {
          timedOut = true;
          resolve(
            stage === 'running' || failure === 'termination_unconfirmed'
              ? 'termination_unconfirmed'
              : 'cleanup_failed',
          );
        },
        Math.max(0, cleanupBy - performance.now()),
      );
    }),
  ]);
  clearTimeout(timer);
  if (result === 'cleanup_failed') {
    // 等原本的檔案操作結束後，才重查本次建立的目錄。其他請求的目錄不碰。
    onCleanupRequired?.(async () => {
      if ((await pending) === 'termination_unconfirmed') return false;
      if (!directory) return true;
      const until = performance.now() + 1_000;
      if (fileToRemoveFirst) {
        const file = join(directory, fileToRemoveFirst);
        if (!(await removeBeforeDeadline(() => unlink(file), until))) return false;
      }
      const cwd = directory;
      return removeBeforeDeadline(() => rm(cwd, { recursive: true, force: true }), until);
    });
  }
  return result;
}

type CliRuntime = Pick<
  ClaudeCliInput,
  'executable' | 'allowedEnv' | 'signal' | 'deadlineAtMs' | 'onCleanupRequired'
>;

function processWindow(deadlineAtMs: number) {
  const budget = deadlineAtMs - Date.now();
  const deadline = performance.now() + budget;
  // 登入、版本與正式請求都須留時間強制結束及清除目錄。
  const reserve = Math.min(1_000, Math.max(0, budget / 5));
  return { budget, deadline, stopAt: deadline - reserve, confirmBy: deadline - reserve / 4 };
}

function checkRuntime(input: CliRuntime): ClaudeCliFailure | undefined {
  if (input.signal.aborted) return 'aborted';
  // Node 的程序除錯會印出傳給子程序的憑證。
  if (debuglog('child_process').enabled) return 'process_failed';
  if (containsApiCredential(process.env) || containsApiCredential(input.allowedEnv))
    return 'not_subscription';
  if (!isAbsolute(input.executable)) return 'process_failed';
}

type CliProbe<Failure extends ClaudeCliFailure | 'version_mismatch'> = (
  chunks: Buffer[],
  code: number | null,
  stopped?: 'process_failed' | 'output_too_large',
) => Failure | undefined;

async function probeCli<Failure extends ClaudeCliFailure | 'version_mismatch'>(
  input: CliRuntime,
  timing: ReturnType<typeof processWindow>,
  env: NodeJS.ProcessEnv,
  args: string[],
  parse: CliProbe<Failure>,
): Promise<ClaudeCliFailure | Failure | undefined> {
  let checkFailure: Failure | undefined;
  const failure = await inEmptyDirectory(
    timing.deadline,
    async (cwd) => {
      const data: Buffer[] = [];
      const reply = await runCliProcess({
        ...timing,
        executable: input.executable,
        signal: input.signal,
        env,
        cwd,
        args,
        input: '',
        maxRawOutputBytes: 32 * 1024,
        onOutput: (chunk) => {
          data.push(chunk);
          return undefined;
        },
      });
      if (
        reply.stopped &&
        reply.stopped !== 'process_failed' &&
        reply.stopped !== 'output_too_large'
      )
        return reply.stopped;
      checkFailure = parse(reply.stopped ? [] : data, reply.code, reply.stopped);
      return undefined;
    },
    input.onCleanupRequired,
  );
  return failure ?? checkFailure;
}

function verifyAuth(
  input: CliRuntime,
  timing: ReturnType<typeof processWindow>,
  env: NodeJS.ProcessEnv,
  requireExplicitOAuth = false,
): Promise<ClaudeCliFailure | undefined> {
  return probeCli(input, timing, env, ['auth', 'status', '--json'], (data, code) => {
    const failure = parseAuthStatus(
      data,
      Boolean(env.CLAUDE_CODE_OAUTH_TOKEN?.trim()),
      requireExplicitOAuth,
    );
    return code === 0 || failure === 'not_subscription' ? failure : 'auth_failed';
  });
}

/** 核發名額前先確認版本與訂閱。通過後只允許用同一份環境執行一次。 */
export async function prepareClaudeCli(
  input: CliRuntime,
  expectedVersion: string,
): Promise<
  | { kind: ClaudeCliFailure | 'version_mismatch' }
  | {
      kind: 'ready';
      run(job: Omit<ClaudeCliInput, keyof CliRuntime>): Promise<ClaudeCliResult>;
    }
> {
  const runtime: CliRuntime = {
    executable: input.executable,
    allowedEnv: { ...input.allowedEnv },
    signal: input.signal,
    deadlineAtMs: input.deadlineAtMs,
    onCleanupRequired: input.onCleanupRequired,
  };
  const failure = checkRuntime(runtime);
  if (failure) return { kind: failure };
  const timing = processWindow(runtime.deadlineAtMs);
  const env = buildEnvironment({ ...runtime, effort: 'medium' }, true);
  const versionEnv = { ...env };
  delete versionEnv.CLAUDE_CODE_OAUTH_TOKEN;
  const versionFailure = await probeCli(
    runtime,
    timing,
    versionEnv,
    ['--version'],
    (data, code, stopped) => {
      if (stopped) return stopped;
      if (code !== 0) return 'process_failed';
      const output = Buffer.concat(data).toString('utf8').trim();
      const version = /^(\d+\.\d+\.\d+)(?: \(Claude Code\))?$/.exec(output)?.[1];
      if (version === undefined) return 'process_failed';
      return version === expectedVersion ? undefined : 'version_mismatch';
    },
  );
  if (versionFailure) return { kind: versionFailure };
  const authFailure = await verifyAuth(runtime, timing, env, true);
  if (authFailure) return { kind: authFailure };
  let ran = false;
  return {
    kind: 'ready',
    run: (job) => {
      if (ran) return Promise.resolve({ kind: 'process_failed', usage: {}, durationMs: 0 });
      ran = true;
      return runClaudeCli(
        {
          ...job,
          ...runtime,
          deadlineAtMs: Math.min(
            runtime.deadlineAtMs,
            Date.now() + timing.deadline - performance.now(),
          ),
        },
        checkedSubscription,
      );
    },
  };
}

export async function runClaudeCli(
  input: ClaudeCliInput,
  checked?: typeof checkedSubscription,
): Promise<ClaudeCliResult> {
  const started = performance.now();
  const timing = processWindow(input.deadlineAtMs);
  const { budget, deadline, stopAt, confirmBy } = timing;
  const rawOutputLimit = 1024 * 1024 + 1024 * input.maxOutputTokens;
  const stream = new CliStream(
    input.model,
    input.maxOutputTokens,
    input.maxOutputBytes,
    rawOutputLimit,
  );
  const result = (
    outcome: { kind: ClaudeCliFailure } | { kind: 'success'; structuredOutput: unknown },
  ): ClaudeCliResult => ({
    ...outcome,
    usage: stream.usage,
    durationMs: Math.round(performance.now() - started),
  });

  if (!Number.isFinite(deadline) || budget <= 0 || budget > 2_147_483_647)
    return result({ kind: 'timeout' });
  const runtimeFailure = checkRuntime(input);
  if (runtimeFailure) return result({ kind: runtimeFailure });
  if (
    !Number.isSafeInteger(input.maxOutputBytes) ||
    input.maxOutputBytes <= 0 ||
    !Number.isSafeInteger(input.maxOutputTokens) ||
    input.maxOutputTokens <= 0 ||
    !Number.isSafeInteger(rawOutputLimit)
  ) {
    return result({ kind: 'process_failed' });
  }

  const { executable, signal } = input;
  const env = buildEnvironment(input, checked === checkedSubscription);
  const options = { executable, env, signal, stopAt, confirmBy };
  if (checked !== checkedSubscription) {
    const authFailure = await verifyAuth(input, timing, env);
    if (authFailure) return result({ kind: authFailure });
  }

  const failure = await inEmptyDirectory(
    deadline,
    async (cwd) => {
      const promptFile = { path: join(cwd, promptFilename), text: input.systemPrompt };
      const reply = await runCliProcess({
        ...options,
        cwd,
        promptFile,
        args: [
          '--safe-mode',
          '--tools',
          '',
          '--no-session-persistence',
          '--max-turns',
          '1',
          '--model',
          input.model,
          '--effort',
          input.effort,
          '--system-prompt-file',
          promptFilename,
          '-p',
          '--json-schema',
          JSON.stringify(input.jsonSchema),
          '--input-format',
          'stream-json',
          '--output-format',
          'stream-json',
          '--verbose',
          '--include-partial-messages',
        ],
        input: serializeClaudeCliInput(input.content),
        maxRawOutputBytes: rawOutputLimit,
        onOutput: (chunk) => stream.consume(chunk),
      });
      return reply.stopped ?? stream.finish(reply.code);
    },
    input.onCleanupRequired,
    promptFilename,
  );
  if (failure) return result({ kind: failure });
  if (signal.aborted) return result({ kind: 'aborted' });
  if (performance.now() >= deadline) return result({ kind: 'timeout' });
  return result({ kind: 'success', structuredOutput: stream.structuredOutput });
}
