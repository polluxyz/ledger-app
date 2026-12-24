/** 先確認訂閱登入，再啟動單次 CLI 請求。每個程序各自使用空暫存目錄。 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { debuglog } from 'node:util';
import { z } from 'zod';
import { runCliProcess } from './cli-process';
import { CliStream } from './cli-stream';
import type { ClaudeCliFailure, ClaudeCliInput, ClaudeCliResult } from './claude-cli.types';

const authStatus = z.object({
  loggedIn: z.boolean(),
  authMethod: z.string().nullish(),
  apiProvider: z.string().nullish(),
  subscriptionType: z.string().nullish(),
});
const subscriptionTypes = new Set(['pro', 'max', 'team', 'enterprise']);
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

function containsApiCredential(env: NodeJS.ProcessEnv): boolean {
  return Object.keys(env).some((key) => apiCredentials.has(key.toUpperCase()) && !!env[key]);
}

function buildEnvironment(input: ClaudeCliInput): NodeJS.ProcessEnv {
  // 僅傳入呼叫端明示的必要鍵，且不能以同名的 Windows 環境變數改寫固定設定。
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(input.allowedEnv)) {
    const normalized = key.toUpperCase();
    if (allowedKeys.has(normalized) && value !== undefined) {
      env[process.platform === 'win32' ? normalized : key] = value;
    }
  }
  // Windows 執行檔啟動時需要系統目錄，即使呼叫端沒有指定其他環境變數。
  if (process.platform === 'win32') env.SYSTEMROOT ??= process.env.SystemRoot ?? 'C:\\Windows';
  return { ...env, ...fixedEnvironment, CLAUDE_CODE_EFFORT_LEVEL: input.effort };
}

function parseAuthStatus(
  data: Buffer[],
  hasExplicitOAuthToken: boolean,
): ClaudeCliFailure | undefined {
  try {
    const stdout = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(data));
    // Zod 只投影 4 個欄位。登入輸出與解析錯誤都不穿過監督核心。
    const status = authStatus.safeParse(JSON.parse(stdout) as unknown).data;
    if (!status?.loggedIn) return 'auth_failed';
    if (status.apiProvider !== 'firstParty') return 'not_subscription';
    if (status.authMethod === 'claude.ai' && subscriptionTypes.has(status.subscriptionType ?? ''))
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

async function inEmptyDirectory(
  deadline: number,
  run: (cwd: string) => Promise<ClaudeCliFailure | undefined>,
): Promise<ClaudeCliFailure | undefined> {
  let timedOut = false;
  let stage: 'creating' | 'running' | 'cleaning' = 'creating';
  let failure: ClaudeCliFailure | undefined;
  const work = async (): Promise<ClaudeCliFailure | undefined> => {
    let cwd: string;
    try {
      cwd = await mkdtemp(join(tmpdir(), 'ledger-claude-'));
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
    try {
      await rm(cwd, { recursive: true, force: true, maxRetries: 2, retryDelay: 20 });
    } catch {
      // 若同時無法確認程序退出，呼叫端仍須看到該分類並停止收件。
      if (failure !== 'termination_unconfirmed') return 'cleanup_failed';
    }
    return failure;
  };
  let timer: NodeJS.Timeout | undefined;
  const result = await Promise.race([
    work(),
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
        Math.max(0, deadline - performance.now()),
      );
    }),
  ]);
  clearTimeout(timer);
  return result;
}

export async function runClaudeCli(input: ClaudeCliInput): Promise<ClaudeCliResult> {
  const started = performance.now();
  const budget = input.deadlineAtMs - Date.now();
  const deadline = started + budget;
  // 預留強制終止和刪除目錄的時間。登入和正式請求共用同一個期限。
  const reserve = Math.min(1_000, Math.max(0, budget / 5));
  const stopAt = deadline - reserve;
  const confirmBy = deadline - reserve / 4;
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
  if (input.signal.aborted) return result({ kind: 'aborted' });
  // Node 的程序除錯會印出傳給子程序的憑證。必須在第一次啟動前擋下。
  if (debuglog('child_process').enabled) return result({ kind: 'process_failed' });
  if (containsApiCredential(process.env) || containsApiCredential(input.allowedEnv)) {
    return result({ kind: 'not_subscription' });
  }
  if (
    !isAbsolute(input.executable) ||
    !Number.isSafeInteger(input.maxOutputBytes) ||
    input.maxOutputBytes <= 0 ||
    !Number.isSafeInteger(input.maxOutputTokens) ||
    input.maxOutputTokens <= 0 ||
    !Number.isSafeInteger(rawOutputLimit)
  ) {
    return result({ kind: 'process_failed' });
  }

  const { executable, signal } = input;
  const env = buildEnvironment(input);
  const options = { executable, env, signal, stopAt, confirmBy };
  const authFailure = await inEmptyDirectory(deadline, async (cwd) => {
    const data: Buffer[] = [];
    const auth = await runCliProcess({
      ...options,
      cwd,
      args: ['auth', 'status', '--json'],
      input: '',
      maxRawOutputBytes: 32 * 1024,
      onOutput: (chunk) => {
        data.push(chunk);
        return undefined;
      },
    });
    if (auth.stopped === 'process_failed' || auth.stopped === 'output_too_large')
      return 'auth_failed';
    if (auth.stopped) return auth.stopped;
    const failure = parseAuthStatus(data, Boolean(env.CLAUDE_CODE_OAUTH_TOKEN?.trim()));
    return auth.code === 0 || failure === 'not_subscription' ? failure : 'auth_failed';
  });
  if (authFailure) return result({ kind: authFailure });

  const failure = await inEmptyDirectory(deadline, async (cwd) => {
    const promptFile = { path: join(cwd, 'system-prompt.txt'), text: input.systemPrompt };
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
        promptFile.path,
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
      input:
        JSON.stringify({ type: 'user', message: { role: 'user', content: input.content } }) + '\n',
      maxRawOutputBytes: rawOutputLimit,
      onOutput: (chunk) => stream.consume(chunk),
    });
    return reply.stopped ?? stream.finish(reply.code);
  });
  if (failure) return result({ kind: failure });
  if (signal.aborted) return result({ kind: 'aborted' });
  if (performance.now() >= deadline) return result({ kind: 'timeout' });
  return result({ kind: 'success', structuredOutput: stream.structuredOutput });
}
