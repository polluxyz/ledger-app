/** 替身只寫本機測試記號，模擬登入、串流、送出及程序殘留。 */
const { execFileSync, spawn } = require('node:child_process');
const { once } = require('node:events');
const { createConnection } = require('node:net');
const {
  appendFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} = require('node:fs');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const [fixture, marker, ...args] = process.argv.slice(2);
const wiring = fixture.startsWith('wiring:');
const recognizer = fixture.startsWith('recognizer:') || wiring;
const mode = recognizer ? fixture.split(':')[1] : fixture;
const secret = 'C1_{機密}"\\路徑 c1-hidden@example.invalid';
const modelArgument = args.indexOf('--model');
const model = modelArgument >= 0 ? args[modelArgument + 1] : 'fixture-model-exact';
const event = (data) => JSON.stringify(data) + '\n';
const partial = (data) => ({ type: 'stream_event', event: data });
const assistant = { id: 'fixture-1', model, content: [] };
const init = { type: 'system', subtype: 'init', model };
const start = partial({ type: 'message_start', message: assistant });
const result = {
  type: 'result',
  subtype: 'success',
  num_turns: 2,
  is_error: false,
  structured_output: { drafts: ['拉麵🍜'] },
  usage: {
    input_tokens: 390,
    output_tokens: 46,
    cache_read_input_tokens: 17,
    cache_creation_input_tokens: 94,
    email: secret,
  },
};
const tool = (name) =>
  partial({ type: 'content_block_start', content_block: { type: 'tool_use', name } });

function mark(data) {
  const startedAt = new Date(performance.timeOrigin).toISOString();
  appendFileSync(marker, event(data.pid || data.descendant ? { ...data, startedAt } : data));
}

function stayAlive() {
  process.on('SIGTERM', () => undefined);
  setInterval(() => {}, 100);
}

async function uploadFixture(input, halfClose = true) {
  const proxy = new URL(process.env.HTTPS_PROXY);
  if (proxy.hostname !== '127.0.0.1') throw new Error('FIXTURE_PROXY');
  const socket = createConnection({ host: proxy.hostname, port: Number(proxy.port) });
  try {
    await once(socket, 'connect');
    socket.write('CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost: api.anthropic.com:443\r\n\r\n');
    let reply = '';
    const upstream = [];
    for await (const part of socket) {
      if (reply.includes('\r\n\r\n')) {
        upstream.push(part.toString());
        continue;
      }
      reply += part.toString();
      if (reply.includes('\r\n\r\n')) {
        if (!reply.startsWith('HTTP/1.1 200 ')) throw new Error('FIXTURE_PROXY');
        upstream.push(reply.slice(reply.indexOf('\r\n\r\n') + 4));
        if (halfClose) socket.end(input);
        else socket.write(input);
      }
    }
    if (!reply.startsWith('HTTP/1.1 200 ')) throw new Error('FIXTURE_PROXY');
    return upstream.join('');
  } finally {
    socket.destroy();
  }
}

async function retryFixtureUpload(input) {
  // 2.1.358 的既有本機量測，補過的欄位副本最短 HTTP 內容為 10,255 位元組。
  // 用最短內容模擬每次重送。圖片則保留實際輸入中的完整 Base64（圖片轉文字）。
  const end = 'FIXTURE_END\r\n';
  const padding =
    mode === 'retryTableUpload' ? Math.max(0, 10_255 - Buffer.byteLength(input + end)) : 0;
  const body = input + ' '.repeat(padding) + end;
  const request =
    `POST /v1/messages HTTP/1.1\r\nHost: api.anthropic.com\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n` +
    body;
  for (let attempt = 1; attempt <= 5; attempt++) {
    mark({ uploadAttempt: attempt });
    const reply = await uploadFixture(request, false).catch(() => '');
    if (!reply.startsWith('HTTP/1.1 401 ')) {
      mark({ uploadCut: attempt });
      return;
    }
  }
  throw new Error('FIXTURE_RETRY_NOT_CUT');
}

async function children() {
  // 子程序沿用作業系統的程序群組，並自行再啟動一層。全部用空管線，供父程序提前退出的情境測試。
  spawn(process.execPath, [__filename, 'descendant', marker], {
    stdio: 'ignore',
    windowsHide: true,
  }).unref();
  // 由測試的記號確認至少 2 層都啟動後，才交還控制權。
  while ((readFileSync(marker, 'utf8').match(/"descendant":/g) ?? []).length < 2) {
    await delay(10);
  }
}

async function stopTrigger(data) {
  process.stdout.write(event(data));
  // 若監督核心沒有立刻強制結束，替身將記錄第二次送出。
  await delay(250);
  mark({ modelCall: 2 });
}

function runAuth() {
  const status = {
    loggedIn: true,
    authMethod: 'claude.ai',
    apiProvider: 'firstParty',
    subscriptionType: 'max',
    email: secret,
    orgId: secret,
  };
  if (mode === 'authSlow') return stayAlive();
  if (mode === 'authMissing') return process.stdout.write(secret);
  // 超過登入檢查的 32 KiB 輸出上限。
  if (mode === 'authHuge') return process.stdout.write(secret.repeat(2_000));
  if (mode === 'authExit') process.exitCode = 1;
  if (mode === 'loggedOut') {
    status.loggedIn = false;
    process.exitCode = 1;
  }
  if (mode === 'apiLogin') status.authMethod = 'api_key';
  if (mode === 'thirdParty') status.apiProvider = 'vertex';
  if (mode === 'missingPlan') status.subscriptionType = null;
  if (
    mode === 'oauth' ||
    mode === 'oauthThirdParty' ||
    (recognizer &&
      process.env.CLAUDE_CODE_OAUTH_TOKEN &&
      mode !== 'apiLogin' &&
      mode !== 'thirdParty' &&
      mode !== 'fallbackLogin')
  ) {
    status.authMethod = 'oauth_token';
    delete status.subscriptionType;
    if (mode === 'oauthThirdParty') status.apiProvider = 'vertex';
  }
  process.stdout.write(JSON.stringify(status));
}

function inspectCommandLine(pid, promptPath) {
  if (process.platform !== 'win32') {
    return {
      command: readFileSync(`/proc/${pid}/cmdline`, 'utf8'),
      private: Boolean(promptPath) && (statSync(promptPath).mode & 0o777) === 0o600,
    };
  }
  const program = [
    '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
    `$target = Get-CimInstance Win32_Process -Filter 'ProcessId=${Number(pid)}'`,
    '$private = $false',
    'if ($env:C1_INSPECT_PROMPT) { $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value; $acl = Get-Acl -LiteralPath $env:C1_INSPECT_PROMPT; $grants = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | Where-Object { $_.AccessControlType -eq "Allow" }); $private = $grants.Count -eq 1 -and $grants[0].IdentityReference.Value -eq $sid }',
    '[pscustomobject]@{ command = [string]$target.CommandLine; private = $private } | ConvertTo-Json -Compress',
  ].join('; ');
  return JSON.parse(
    execFileSync(
      join(process.env.SYSTEMROOT, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-Command', program],
      {
        encoding: 'utf8',
        windowsHide: true,
        env: { ...process.env, C1_INSPECT_PROMPT: promptPath },
      },
    ),
  );
}

async function sendFragments() {
  const count = mode === 'fragmentDrafts' ? 30 : 160;
  const rows = Array.from({ length: count }, (_, index) => ({
    title: `虛構列 ${index + 1} ${'abc'.repeat(count === 30 ? 45 : 150)}`,
    amountYuan: '120.00',
    ledger: 'L1',
  }));
  const output = mode === 'fragmentDrafts' ? { drafts: rows } : { rows };
  const pieces = JSON.stringify(output).match(/[\s\S]{1,3}/gu);
  let rawBytes = 0;
  for (let offset = 0; offset < pieces.length; offset += 128) {
    const lines = pieces
      .slice(offset, offset + 128)
      .map((piece) =>
        event({
          ...partial({
            type: 'content_block_delta',
            index: 0,
            delta: { type: 'input_json_delta', partial_json: piece },
          }),
          uuid: '0c000000-0000-0000-0000-000000000001',
          session_id: '0c000000-0000-0000-0000-000000000002',
          parent_tool_use_id: null,
        }),
      )
      .join('');
    rawBytes += Buffer.byteLength(lines);
    if (!process.stdout.write(lines)) await once(process.stdout, 'drain');
  }
  mark({
    fragments: pieces.length,
    maxFragmentLength: Math.max(...pieces.map((piece) => piece.length)),
    rawBytes,
  });
  process.stdout.write(event({ ...result, structured_output: output }));
}

async function run() {
  if (mode === 'inspect') {
    const observed = inspectCommandLine(marker, args[0]);
    process.stdout.write(
      JSON.stringify({
        seen: observed.command.includes('fake-claude.cjs'),
        secretVisible:
          observed.command.includes('C1-FAKE-BOOK') || observed.command.includes('C1-FAKE-INPUT'),
        privatePrompt: observed.private,
      }),
    );
    return;
  }
  if (mode === 'descendant' || mode === 'leaf') {
    mark({ descendant: process.pid });
    if (mode === 'descendant') {
      spawn(process.execPath, [__filename, 'leaf', marker], {
        stdio: 'ignore',
        windowsHide: true,
      }).unref();
    }
    return stayAlive();
  }
  const cwd = process.cwd();
  mark({
    cwd,
    pid: process.pid,
    cwdEntries: readdirSync(cwd),
    args,
    env: Object.keys(process.env),
    ...(recognizer && {
      httpProxy: process.env.HTTP_PROXY,
      httpsProxy: process.env.HTTPS_PROXY,
      bypassProxy: process.env.NO_PROXY,
    }),
    fixedEnv: Object.fromEntries(
      Object.entries(process.env).filter(([key]) =>
        /^(?:CLAUDE_CODE_(?!OAUTH_TOKEN$|API_KEY$|CONFIG_DIR$)|MAX_STRUCTURED_OUTPUT_RETRIES$|DISABLE_AUTOUPDATER$|ENABLE_TOOL_SEARCH$)/.test(
          key,
        ),
      ),
    ),
  });
  mkdirSync('fake-work');
  writeFileSync(join('fake-work', 'marker'), secret);
  if (args[0] === '--version') {
    if (mode === 'versionSlow') return stayAlive();
    return process.stdout.write(
      mode === 'wrongVersion' ? '2.1.3580 (Claude Code)\n' : '2.1.358 (Claude Code)\n',
    );
  }
  if (args[0] === 'auth') return runAuth();
  if (mode === 'promptInspect') {
    const index = args.indexOf('--system-prompt-file');
    const path = index < 0 ? undefined : args[index + 1];
    const observed = execFileSync(
      process.execPath,
      [__filename, 'inspect', String(process.pid), ...(path ? [path] : [])],
      {
        encoding: 'utf8',
        windowsHide: true,
      },
    );
    mark({
      commandLine: JSON.parse(observed),
      prompt: path && readFileSync(path, 'utf8'),
    });
  }
  if (mode === 'earlyInput') {
    mark({ modelCall: 1 });
    process.stdout.write(event(start) + event(result));
    return;
  }
  let input = '';
  for await (const part of process.stdin.setEncoding('utf8')) input += part;
  mark({ modelCall: 1, input: JSON.parse(input) });
  if (wiring && ['retryTableUpload', 'retryImageUpload'].includes(mode)) {
    await retryFixtureUpload(input);
    return stopTrigger({ type: 'system', subtype: 'api_retry', error: 'authentication_failed' });
  }
  if (wiring) await uploadFixture(input);
  process.stdout.write(event(init));
  if (mode === 'initOnly') return process.stdout.write(event(result));
  if (mode === 'wrongStreamingModel') {
    return stopTrigger(
      partial({ type: 'message_start', message: { ...assistant, model: secret } }),
    );
  }
  process.stdout.write(event(start));

  // 這 2 種只有回報的輸出用量不同，草稿與 textDraft 相同。
  const reportedTokens = { textDraftLong: 2_100, textOverLimit: 4_097 }[mode];
  if (reportedTokens) {
    process.stdout.write(
      event(
        partial({
          type: 'message_delta',
          usage: { input_tokens: 390, output_tokens: reportedTokens },
        }),
      ),
    );
  }

  switch (mode) {
    case 'table':
      return process.stdout.write(
        event({
          ...result,
          structured_output: {
            status: 'MAPPING',
            mapping: {
              dates: { column: 1, format: 'ISO' },
              amount: { signed: 2, positive: 'CREDIT' },
              currency: { column: 3 },
              numberFormat: { decimal: 'DOT', grouping: false },
            },
          },
        }),
      );
    case 'document': {
      const { message } = JSON.parse(input);
      const pages = message.content
        .filter(({ type }) => type === 'text')
        .map(({ text }) => ({
          page: Number(/^第 (\d+) 頁/.exec(text)[1]),
          rows: [
            {
              ...(text.includes('像素區域')
                ? { region: { x: 0, y: 0, width: 1, height: 1 } }
                : { row: 1 }),
              kind: 'TRANSACTION',
              description: '虛構交易',
              purchaseDate: '2026-12-22',
              direction: 'OUT',
              amount: { value: '1.25', currency: 'TWD' },
            },
          ],
        }));
      return process.stdout.write(event({ ...result, structured_output: { pages } }));
    }
    case 'killed':
      return process.kill(process.pid, 'SIGKILL');
    case 'recognizerOversized':
      return process.stdout.write(
        event({ ...result, structured_output: { text: 'X'.repeat(270_000) } }),
      );
    case 'textDraftLong':
    case 'textOverLimit':
    case 'textDraft':
      return process.stdout.write(
        event({
          ...result,
          structured_output: {
            drafts: [
              {
                type: 'EXPENSE',
                ledger: null,
                amountYuan: '42',
                date: null,
                title: '虛構餐點',
                category: null,
                newCategory: null,
                account: null,
                accountType: null,
                accountInstitution: null,
                toAccount: null,
                toAccountType: null,
                toAccountInstitution: null,
              },
            ],
          },
        }),
      );
    case 'slow':
      return stayAlive();
    case 'tree':
    case 'treeExit':
      await children();
      if (mode === 'tree') return stayAlive();
      return process.stdout.write(event(result));
    case 'truncated':
      return stopTrigger(partial({ type: 'message_delta', delta: { stop_reason: 'max_tokens' } }));
    case 'refusal':
      return stopTrigger(partial({ type: 'message_delta', delta: { stop_reason: 'refusal' } }));
    case 'retry':
      return stopTrigger({ type: 'system', subtype: 'api_retry', error: secret });
    case 'authRetry':
      return stopTrigger({ type: 'system', subtype: 'api_retry', error: 'authentication_failed' });
    case 'plain429':
      return stopTrigger({ type: 'system', subtype: 'api_retry', error: 'rate_limit' });
    case 'plainRejected429':
      return stopTrigger({
        type: 'rate_limit_event',
        rate_limit_info: { status: 'rejected', isUsingOverage: false },
      });
    case 'blankRateLimitType':
      return stopTrigger({
        type: 'rate_limit_event',
        rate_limit_info: { status: 'rejected', isUsingOverage: false, rateLimitType: ' ' },
      });
    case 'secondMessage':
      return stopTrigger(partial({ type: 'message_start', message: { ...assistant, id: secret } }));
    case 'limit':
      return stopTrigger({
        type: 'rate_limit_event',
        rate_limit_info: {
          status: 'rejected',
          isUsingOverage: false,
          resetsAt: 1798082905,
          rateLimitType: 'five_hour',
        },
      });
    case 'overage':
      return stopTrigger({
        type: 'rate_limit_event',
        rate_limit_info: { status: 'rejected', overageInUse: true },
      });
    case 'tool':
      return stopTrigger(tool('Bash'));
    case 'fullTool':
      return stopTrigger({
        type: 'assistant',
        message: { ...assistant, content: [{ type: 'tool_use', name: 'Read' }] },
      });
    case 'bytes':
      process.stderr.write('x'.repeat(2 * 1024 * 1024));
      return stayAlive();
    case 'stdoutBytes':
      process.stdout.write('x'.repeat(1_200_000));
      return stayAlive();
    case 'tokens':
      return stopTrigger(partial({ type: 'message_delta', usage: { output_tokens: 513 } }));
    case 'modelTokens':
      return process.stdout.write(
        event({ ...result, modelUsage: { [model]: { outputTokens: 513 } } }),
      );
    case 'modelTokensOnly':
      return process.stdout.write(
        event({ ...result, usage: undefined, modelUsage: { [model]: { outputTokens: 47 } } }),
      );
    case 'usageTokensHigher':
      return process.stdout.write(
        event({ ...result, modelUsage: { [model]: { outputTokens: 10 } } }),
      );
    case 'invalidUsageTokens':
      return process.stdout.write(
        event({ ...result, usage: { ...result.usage, input_tokens: -1 } }),
      );
    case 'unsafeModelTokens':
      return process.stdout.write(
        event({
          ...result,
          modelUsage: { [model]: { outputTokens: Number.MAX_SAFE_INTEGER + 1 } },
        }),
      );
    case 'invalidModelCacheTokens':
      return process.stdout.write(
        event({ ...result, modelUsage: { [model]: { cacheCreationInputTokens: 1.5 } } }),
      );
    case 'nullUsageTokens':
      return process.stdout.write(
        event({
          ...result,
          usage: { ...result.usage, input_tokens: null },
          modelUsage: { [model]: { outputTokens: null } },
        }),
      );
    case 'deepStructured': {
      const nested = '['.repeat(3_000) + '0' + ']'.repeat(3_000);
      return process.stdout.write(
        event(result).replace(
          JSON.stringify(result.structured_output),
          '{"drafts":' + nested + '}',
        ),
      );
    }
    case 'structuredBytes':
      return process.stdout.write(
        event({ ...result, structured_output: { title: '字'.repeat(4_100) } }),
      );
    case 'fragmentDrafts':
    case 'fragmentDocument':
      return sendFragments();
    case 'malformed':
      process.stderr.write(secret);
      process.stdout.write(secret + '\n');
      return stayAlive();
    case 'badUtf8':
      process.stdout.write(Buffer.from([0xff, 0x0a]));
      return stayAlive();
    case 'serverError':
      return stopTrigger({ type: 'error', error: secret });
    case 'modelAuthError':
      return stopTrigger({ type: 'assistant', error: 'authentication_failed', message: assistant });
    case 'resultError':
      return process.stdout.write(event({ ...result, is_error: true, result: secret }));
    case 'nonSuccessSubtype':
      return process.stdout.write(event({ ...result, subtype: 'error_max_turns' }));
    case 'nullStructured':
      return process.stdout.write(event({ ...result, structured_output: null }));
    case 'arrayStructured':
      return process.stdout.write(event({ ...result, structured_output: [] }));
    case 'formatRetries':
      return process.stdout.write(
        event({ ...result, is_error: true, subtype: 'error_max_structured_output_retries' }),
      );
    case 'noStructured':
      return process.stdout.write(event({ ...result, structured_output: undefined }));
    case 'noResult':
      return;
    case 'twoResults':
      return process.stdout.write(event(result) + event(result));
    case 'wrongUsageModel':
      return process.stdout.write(event({ ...result, modelUsage: { [model]: {}, [secret]: {} } }));
    case 'noFinalUsage':
      return process.stdout.write(event({ ...result, usage: undefined }));
    case 'exit':
      process.exitCode = 7;
      return process.stdout.write(event(result));
    default: {
      process.stdout.write(
        event({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning' } }) +
          event(tool('StructuredOutput')) +
          event({ type: 'assistant', message: assistant }),
      );
      const reply = Buffer.from(event(result).trimEnd() + '\r\n');
      const split = reply.indexOf(Buffer.from('🍜'));
      process.stdout.write(reply.subarray(0, split + 1));
      await delay(30);
      process.stdout.write(reply.subarray(split + 1, split + 3));
      await delay(30);
      process.stdout.write(reply.subarray(split + 3));
    }
  }
}

void run().catch(() => {
  process.exitCode = 1;
});
