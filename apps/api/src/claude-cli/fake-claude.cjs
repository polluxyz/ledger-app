/** 替身只寫本機測試記號，模擬登入、串流、送出及程序殘留。 */
const { spawn } = require('node:child_process');
const { appendFileSync, mkdirSync, readdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const [mode, marker, ...args] = process.argv.slice(2);
const secret = 'C1_{機密}"\\路徑 c1-hidden@example.invalid';
const model = 'fixture-model-exact';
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
  appendFileSync(marker, event(data));
}

function stayAlive() {
  process.on('SIGTERM', () => undefined);
  setInterval(() => {}, 100);
}

async function children() {
  // 子程序沿用作業系統的程序群組，並自行再啟動一層。全部用空管線，供父程序提前退出的情境測試。
  spawn(process.execPath, [__filename, 'descendant', marker], {
    stdio: 'ignore',
    windowsHide: true,
  }).unref();
  // 由測試的記號確認至少 2 層都啟動後，才交還控制權。
  const { readFileSync } = require('node:fs');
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
  if (mode === 'authExit') process.exitCode = 1;
  if (mode === 'loggedOut') {
    status.loggedIn = false;
    process.exitCode = 1;
  }
  if (mode === 'apiLogin') status.authMethod = 'api_key';
  if (mode === 'thirdParty') status.apiProvider = 'vertex';
  if (mode === 'missingPlan') status.subscriptionType = null;
  process.stdout.write(JSON.stringify(status));
}

async function run() {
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
  });
  mkdirSync('fake-work');
  writeFileSync(join('fake-work', 'marker'), secret);
  if (args[0] === 'auth') return runAuth();
  let input = '';
  for await (const part of process.stdin.setEncoding('utf8')) input += part;
  mark({ modelCall: 1, input: JSON.parse(input) });
  process.stdout.write(event(init));
  if (mode === 'initOnly') return process.stdout.write(event(result));
  if (mode === 'wrongStreamingModel') {
    return stopTrigger(
      partial({ type: 'message_start', message: { ...assistant, model: secret } }),
    );
  }
  process.stdout.write(event(start));

  switch (mode) {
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
    case 'secondMessage':
      return stopTrigger(partial({ type: 'message_start', message: { ...assistant, id: secret } }));
    case 'limit':
      return stopTrigger({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected' } });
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
      process.stderr.write(secret.repeat(1_000));
      return stayAlive();
    case 'stdoutBytes':
      process.stdout.write('x'.repeat(30_000));
      return stayAlive();
    case 'tokens':
      return stopTrigger(partial({ type: 'message_delta', usage: { output_tokens: 513 } }));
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
