/** 透過實際連線及替身程序驗證名額、斷線及清理。 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import net, { type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import sharp from 'sharp';
import { documentRecognition } from '../imports/import-recognition-format';
import {
  ImportRecognizerClient,
  type ImportRecognizerGrant,
  type OpenImportRecognizerGrant,
} from '../imports/import-recognizer-client';
import * as cli from './claude-cli';
import * as processes from './cli-process';
import { recognizerCredentialName } from './import-recognizer-credential';
import {
  serveRecognizerConnection,
  type RecognizerConnectionDeps,
} from './import-recognizer-service';
import {
  encodeRecognizerFrame,
  recognizerReplyMarginMs,
  recognizerTimeoutMs,
} from './import-recognizer-wire';
import type { DocumentRecognitionInput } from './recognizer-operation';

const actualRun = processes.runCliProcess;
const fixture = join(__dirname, 'fake-claude.cjs');
const token = 'fixture-only-token';
const credentialMode = process.platform === 'win32' ? 0o600 : 0o400;
const proxyUrl = 'http://127.0.0.1:9';
const entryPreload = ['-r', 'ts-node/register/transpile-only'];
const directEntryArgs = [...entryPreload, 'src/import-recognizer.ts'];
const configuredEntryScript = `
  const { runImportRecognizer } = require('./src/import-recognizer');
  const op = { systemPrompt: 'fixture', jsonSchema: {}, maxOutputTokens: 512,
    toContent: () => [{ type: 'text', text: 'fixture' }], parse: () => [] };
  void runImportRecognizer({
    executable: process.argv[1], expectedVersion: '2.1.358',
    environment: { CREDENTIALS_DIRECTORY: process.argv[2] },
    document: op, tableSuggestion: op,
    openProxy: async () => ({
      proxyUrl: '${proxyUrl}',
      close: async () => {},
    }),
  });
`;

function configuredEntryArgs(executable: string, directory: string): string[] {
  return [...entryPreload, '-e', configuredEntryScript, executable, directory];
}

const operations: Pick<RecognizerConnectionDeps, 'document' | 'tableSuggestion'> = {
  document: {
    systemPrompt: 'fixture',
    jsonSchema: { type: 'object' },
    maxOutputTokens: 512,
    toContent: ({ pages }) =>
      pages.map(({ png }) => ({
        type: 'image',
        source: { type: 'base64', media_type: 'image/png', data: png.toString('base64') },
      })),
    parse: (_, { pages }) => pages.map(({ page }) => ({ page, rows: [] })),
  },
  tableSuggestion: {
    systemPrompt: 'fixture',
    jsonSchema: { type: 'object' },
    maxOutputTokens: 512,
    toContent: ({ copy }) => [{ type: 'text', text: copy }],
    parse: () => 'fixture',
  },
};

interface Marker {
  pid?: number;
  descendant?: number;
  startedAt?: string;
  cwd?: string;
  args?: string[];
  modelCall?: number;
  env?: string[];
  httpProxy?: string;
  httpsProxy?: string;
  bypassProxy?: string;
}

function windowsProcessDetails(pid: number): string {
  const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
  const powershell = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const command = [
    "$ErrorActionPreference = 'Stop'",
    `Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}' | Select-Object` +
      " @{Name='CreationDate';Expression={$_.CreationDate.ToUniversalTime().ToString('o')}}," +
      ' ParentProcessId | ConvertTo-Json -Compress',
  ].join('; ');
  const found = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', command], {
    encoding: 'utf8',
    timeout: 4_000,
    windowsHide: true,
  });
  if (found.status !== 0) return `程序查詢失敗（${found.error?.message ?? found.status}）`;
  return found.stdout.trim() || '查詢時程序已離開';
}

async function isLive(pid: number): Promise<boolean> {
  try {
    process.kill(pid, 0);
    if (process.platform !== 'linux') return true;
    const stat = await fs.readFile(`/proc/${pid}/stat`, 'utf8');
    return !['Z', 'X'].includes(stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3));
  } catch (error) {
    if (['ESRCH', 'ENOENT'].includes((error as NodeJS.ErrnoException).code ?? '')) return false;
    throw error;
  }
}

/** 用連線接受端模擬單名額，從 API 領件到替身清理都使用正式程式。 */
describe('辨識服務與 API 用戶端', () => {
  jest.setTimeout(30_000);
  let directory: string;
  let marker: string;
  let credential: string;
  let png: Buffer;
  let path: string;
  let server: net.Server;
  let controller: AbortController;
  let deps: RecognizerConnectionDeps;
  let tasks: Promise<void>[];
  let peers: Set<Socket>;
  let onPeer: ((socket: Socket) => void) | undefined;
  let modelDirectory: string | undefined;
  let accepted: number;
  let openGrant: OpenImportRecognizerGrant;
  let lostGrant: AbortController;
  let grantStats: Awaited<ReturnType<ImportRecognizerGrant['stats']>>;
  let grantsOpened: number;
  let grantsClosed: number;

  function useFake(mode: string) {
    jest.spyOn(processes, 'runCliProcess').mockImplementation((options) => {
      if (options.args.includes('--model')) modelDirectory = options.cwd;
      return actualRun({
        ...options,
        args: [fixture, `recognizer:${mode}`, marker, ...options.args],
      });
    });
  }

  async function marks(): Promise<Marker[]> {
    try {
      return (await fs.readFile(marker, 'utf8'))
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Marker);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }

  async function waitFor(predicate: (events: Marker[]) => boolean) {
    const end = performance.now() + 12_000;
    while (!predicate(await marks())) {
      if (performance.now() >= end) throw new Error('fixture_not_ready');
      await delay(10);
    }
  }

  function newClient() {
    return new ImportRecognizerClient(path, (options) => openGrant(options));
  }

  function claim(client = newClient(), duration = 20_000) {
    return client.claim({
      signal: controller.signal,
      deadlineAtMs: Date.now() + duration,
      uploadLimitBytes: 100,
    });
  }

  async function slot(client?: ImportRecognizerClient, duration?: number) {
    const result = await claim(client, duration);
    if (result.kind !== 'ready') throw new Error(`fixture_claim_${result.kind}`);
    return result.slot;
  }

  function documentInput(count = 1, sourceType: DocumentRecognitionInput['sourceType'] = 'PDF') {
    return {
      sourceType,
      pages: Array.from({ length: count }, (_, index) => ({ page: index + 5, png })),
    };
  }

  async function verifyFailure(adopted: unknown[], launches: number, descendants = 0) {
    await Promise.all(tasks);
    const events = await marks();
    expect(adopted).toHaveLength(0);
    expect(events.filter(({ args }) => args?.includes('--model'))).toHaveLength(launches);
    expect(events.flatMap(({ modelCall }) => modelCall ?? [])).toEqual(launches ? [1] : []);
    expect(events.filter(({ descendant }) => descendant)).toHaveLength(descendants);
    const candidates = events.flatMap(({ pid, descendant, startedAt }) => {
      const processId = pid ?? descendant;
      return processId === undefined ? [] : [{ pid: processId, startedAt }];
    });
    const live = (
      await Promise.all(
        candidates.map(async ({ pid, startedAt }) =>
          (await isLive(pid))
            ? {
                pid,
                startedAt,
                ...(process.platform === 'win32' && { observed: windowsProcessDetails(pid) }),
              }
            : undefined,
        ),
      )
    ).filter(Boolean);
    expect(live).toHaveLength(0);
    expect(events.filter(({ cwd }) => cwd && existsSync(cwd))).toHaveLength(0);
    expect(grantsClosed).toBe(grantsOpened);
  }

  beforeAll(async () => {
    png = await sharp({
      create: { width: 2, height: 2, channels: 3, background: '#fff' },
    })
      .png()
      .toBuffer();
  });

  beforeEach(async () => {
    directory = await fs.mkdtemp(join(tmpdir(), 'ledger-recognizer-fixture-'));
    marker = join(directory, 'marks');
    credential = join(directory, recognizerCredentialName);
    await fs.writeFile(credential, token, { mode: credentialMode });
    path =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\ledger-${randomUUID()}`
        : join(directory, 'socket');
    peers = new Set();
    tasks = [];
    controller = new AbortController();
    accepted = 0;
    onPeer = undefined;
    modelDirectory = undefined;
    grantsOpened = 0;
    grantsClosed = 0;
    lostGrant = new AbortController();
    grantStats = { bytes: 10, limit: 100, tripped: false };
    openGrant = ({ limitBytes }) => {
      expect(limitBytes).toBe(100);
      grantsOpened += 1;
      return Promise.resolve({
        stats: () => Promise.resolve(grantStats),
        lost: lostGrant.signal,
        close: () => {
          grantsClosed += 1;
        },
      });
    };
    deps = {
      ...operations,
      executable: process.execPath,
      expectedVersion: '2.1.358',
      environment: {
        CREDENTIALS_DIRECTORY: directory,
        LISTEN_FDS: '1',
        DATABASE_URL: 'postgresql://fixture:fake-password@db.invalid/fixture',
        NODE_OPTIONS: '--no-warnings',
        XDG_CONFIG_HOME: join(directory, 'config'),
        TZ: 'Asia/Taipei',
        HTTP_PROXY: 'http://external.invalid',
        https_proxy: 'http://external.invalid',
        ALL_PROXY: 'http://external.invalid',
        NO_PROXY: '*',
      },
      openProxy: () =>
        Promise.resolve({
          proxyUrl,
          close: () => Promise.resolve(),
        }),
    };
    server = net.createServer({ allowHalfOpen: true }, (socket) => {
      accepted += 1;
      socket.on('error', () => undefined);
      if (peers.size) return socket.destroy();
      peers.add(socket);
      onPeer?.(socket);
      tasks.push(serveRecognizerConnection(socket, deps).finally(() => peers.delete(socket)));
    });
    server.listen(path);
    await once(server, 'listening');
    useFake('success');
  });

  afterEach(async () => {
    controller.abort();
    for (const peer of peers) peer.destroy();
    await Promise.all(tasks);
    await new Promise<void>((done) => server.close(() => done()));
    jest.restoreAllMocks();
    await fs.rm(directory, { recursive: true, force: true });
  });

  it.each([
    [1, 'PDF'],
    [2, 'IMAGE'],
    [4, 'PDF'],
  ] as const)('收下 %i 頁 %s 並固定執行參數', async (count, sourceType) => {
    deps.document = { ...operations.document, jsonSchema: documentRecognition.jsonSchema };
    const toContent = jest.spyOn(deps.document, 'toContent');
    const parse = jest.spyOn(deps.document, 'parse');
    const input = documentInput(count, sourceType);
    const result = await (await slot()).prepareDocument(input)();
    expect(result.map(({ page }) => page)).toEqual(input.pages.map(({ page }) => page));
    expect(toContent).toHaveBeenCalledWith(input);
    expect(parse).toHaveBeenCalledWith(expect.anything(), input);
    const log = await marks();
    const launches = log.filter(({ args }) => args !== undefined);
    expect(launches.map(({ args }) => args?.[0])).toStrictEqual([
      '--version',
      'auth',
      '--safe-mode',
    ]);
    for (const { env } of launches) {
      expect(env).toContain('TZ');
      for (const name of [
        'CREDENTIALS_DIRECTORY',
        'LISTEN_FDS',
        'DATABASE_URL',
        'NODE_OPTIONS',
        'XDG_CONFIG_HOME',
      ])
        expect(env).not.toContain(name);
    }
    expect(launches[0]?.env).not.toContain('CLAUDE_CODE_OAUTH_TOKEN');
    expect(launches[1]?.env).toContain('CLAUDE_CODE_OAUTH_TOKEN');
    expect(launches[1]?.env).not.toContain('HTTPS_PROXY');
    expect(launches[2]).toMatchObject({
      httpProxy: proxyUrl,
      httpsProxy: proxyUrl,
      bypassProxy: '',
    });
    expect(launches[2]?.args).toContain('claude-sonnet-5-5');
    expect(launches[2]?.args).toContain('medium');
    const args = launches[2]!.args!;
    const schemaIndex = args.indexOf('--json-schema');
    expect(schemaIndex).toBeGreaterThan(0);
    expect(args[schemaIndex + 1]).toBe(JSON.stringify(documentRecognition.jsonSchema(input)));
    expect(JSON.stringify(log)).not.toContain(token);
    expect(grantsOpened).toBe(1);
    expect(grantsClosed).toBe(1);
  });

  it('欄位建議成功，同一名額不可再辨識', async () => {
    const acquired = await slot();
    await expect(acquired.prepareSuggestion('日期, 金額')()).resolves.toBe('fixture');
    await expect(acquired.prepareDocument(documentInput())()).rejects.toMatchObject({
      kind: 'OTHER',
    });
    expect((await marks()).filter(({ modelCall }) => modelCall)).toHaveLength(1);
  });

  it('第 2 條連線立即忙碌，第 1 條完成', async () => {
    const acquired = await slot();
    await expect(claim()).resolves.toEqual({ kind: 'busy' });
    await expect(acquired.prepareDocument(documentInput())()).resolves.toEqual([
      { page: 5, rows: [] },
    ]);
    expect(accepted).toBe(2);
    expect((await marks()).filter(({ modelCall }) => modelCall)).toHaveLength(1);
  });

  it.each([
    ['wrongVersion', 'OTHER', true],
    ['apiLogin', 'OTHER', true],
    ['thirdParty', 'OTHER', true],
    ['fallbackLogin', 'OTHER', true],
    ['loggedOut', 'LOGIN_EXPIRED', false],
  ])('%s 在 READY 前失敗', async (mode, kind, disabled) => {
    useFake(mode);
    const client = newClient();
    await expect(claim(client)).resolves.toMatchObject({ kind: 'failed', failure: { kind } });
    await verifyFailure([], 0);
    expect(grantsOpened).toBe(0);
    if (disabled) {
      await expect(claim(client)).resolves.toMatchObject({ kind: 'failed', failure: { kind } });
      expect(accepted).toBe(1);
    }
  });

  it('版本程序暫時無法啟動後，同一用戶端還能取得名額', async () => {
    const client = newClient();
    deps.executable = join(directory, 'missing-cli');
    await expect(claim(client)).resolves.toMatchObject({
      kind: 'failed',
      failure: { kind: 'OTHER' },
    });
    await verifyFailure([], 0);
    expect(grantsOpened).toBe(0);
    deps.executable = process.execPath;
    const acquired = await slot(client);
    acquired.release();
    await verifyFailure([], 0);
    expect(accepted).toBe(2);
    expect(grantsOpened).toBe(1);
  });

  it('超過服務上限的開場期限截為 300 秒', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
    const prepare = jest.spyOn(cli, 'prepareClaudeCli').mockResolvedValue({ kind: 'timeout' });
    const peer = net.createConnection({ path });
    try {
      await once(peer, 'connect');
      const acceptedAt = Date.now();
      peer.write(
        encodeRecognizerFrame({
          version: 1,
          deadlineAtMs: acceptedAt + 2 * recognizerTimeoutMs,
        }),
      );
      const response = await new Promise<Buffer>((done) => peer.once('data', done));
      expect(response.toString()).toContain('"code":"timeout"');
      expect(prepare).toHaveBeenCalledTimes(1);
      const [runtime] = prepare.mock.calls[0]!;
      expect(runtime.deadlineAtMs).toBe(acceptedAt + 300_000 - recognizerReplyMarginMs);
      await verifyFailure([], 0);
    } finally {
      peer.destroy();
      jest.useRealTimers();
    }
  });

  it.each(['missing', 'blank'])('憑證 %s 時不啟動 CLI，也沒有 READY', async (reason) => {
    await fs.unlink(credential);
    if (reason === 'blank') await fs.writeFile(credential, '   \n', { mode: credentialMode });
    await expect(claim()).resolves.toMatchObject({
      kind: 'failed',
      failure: { kind: 'LOGIN_EXPIRED' },
    });
    await verifyFailure([], 0);
    expect(await marks()).toEqual([]);
  });

  (process.platform === 'linux' ? it : it.skip).each([
    ['0400', 0o400, true],
    ['0440', 0o440, true],
    ['0644', 0o644, false],
    ['0660', 0o660, false],
    ['0404', 0o404, false],
  ] as const)('憑證權限 %s 是否允許服務接受', async (_, mode, allowed) => {
    await fs.chmod(credential, mode);
    if (allowed) {
      const acquired = await slot();
      acquired.release();
    } else {
      await expect(claim()).resolves.toMatchObject({
        kind: 'failed',
        failure: { kind: 'LOGIN_EXPIRED' },
      });
    }
    await verifyFailure([], 0);
    expect((await marks()).map(({ args }) => args?.[0])).toEqual(
      allowed ? ['--version', 'auth'] : [],
    );
  });

  it.each(['ANTHROPIC_API_KEY', 'CLAUDE_CODE_USE_VERTEX_AI', 'OPENAI_API_KEY'])(
    '環境有 %s 時不啟動 CLI',
    async (key) => {
      deps.environment = { ...deps.environment, [key]: 'fixture' };
      await expect(claim()).resolves.toMatchObject({ kind: 'failed', failure: { kind: 'OTHER' } });
      await verifyFailure([], 0);
      expect(await marks()).toHaveLength(0);
    },
  );

  it.each([
    ['limit', 'QUOTA_EXHAUSTED', false],
    ['overage', 'OTHER', true],
    ['malformed', 'INVALID_FORMAT', false],
    ['recognizerOversized', 'OUTPUT_TOO_LONG', false],
    ['wrongStreamingModel', 'OTHER', true],
    ['authRetry', 'LOGIN_EXPIRED', false],
    ['killed', 'OTHER', false],
  ])('替身 %s 失敗時拒收全部結果並清理', async (mode, kind, disabled) => {
    useFake(mode);
    const client = newClient();
    const adopted: unknown[] = [];
    await expect(
      (await slot(client))
        .prepareDocument(documentInput())()
        .then((value) => adopted.push(value)),
    ).rejects.toMatchObject({ kind });
    await verifyFailure(adopted, 1);
    if (disabled) {
      await expect(claim(client)).resolves.toMatchObject({ kind: 'failed', failure: { kind } });
      expect(accepted).toBe(1);
    }
  });

  it.each(['page', 'png', 'truncated'])('輸入 %s 不符時不啟動辨識', async (reason) => {
    const input = documentInput(2);
    if (reason === 'page') input.pages[1]!.page += 1;
    else input.pages[0]!.png = reason === 'png' ? Buffer.from('fixture') : png.subarray(0, 36);
    const adopted: unknown[] = [];
    await expect(
      (await slot())
        .prepareDocument(input)()
        .then((value) => adopted.push(value)),
    ).rejects.toMatchObject({ kind: 'INVALID_FORMAT' });
    await verifyFailure(adopted, 0);
  });

  it('輸出頁碼不符時整批失敗', async () => {
    deps.document = { ...operations.document, parse: () => [{ page: 8, rows: [] }] };
    const adopted: unknown[] = [];
    await expect(
      (await slot())
        .prepareDocument(documentInput())()
        .then((value) => adopted.push(value)),
    ).rejects.toMatchObject({ kind: 'INVALID_FORMAT' });
    await verifyFailure(adopted, 1);
  });

  it.each(['open', 'close', 'missing'])('代理 %s 失敗時拒收結果', async (mode) => {
    deps.openProxy = () => {
      if (mode === 'open') return Promise.reject(new Error('fixture'));
      return Promise.resolve({
        proxyUrl,
        close: () => (mode === 'close' ? Promise.reject(new Error('fixture')) : Promise.resolve()),
      });
    };
    const adopted: unknown[] = [];
    if (mode === 'missing') {
      deps.openProxy = undefined;
      await expect(claim()).resolves.toMatchObject({ kind: 'failed' });
    } else {
      await expect(
        (await slot())
          .prepareSuggestion('fixture')()
          .then((value) => adopted.push(value)),
      ).rejects.toMatchObject({ kind: 'OTHER' });
    }
    await verifyFailure(adopted, ['open', 'missing'].includes(mode) ? 0 : 1);
  });

  it('額度開立失敗時不交付名額，也不啟動辨識', async () => {
    const failingGrant = jest.fn(() => Promise.reject(new Error('fixture')));
    openGrant = failingGrant;
    await expect(claim()).resolves.toMatchObject({ kind: 'failed', failure: { kind: 'OTHER' } });
    expect(failingGrant).toHaveBeenCalledTimes(1);
    expect((await marks()).map(({ args }) => args?.[0])).toEqual(['--version', 'auth']);
    await verifyFailure([], 0);
  });

  it.each([
    ['tripped', { bytes: 100, limit: 100, tripped: true }],
    ['zero', { bytes: 0, limit: 100, tripped: false }],
  ])('額度 %s 時 API 拒絕成功結果', async (_, stats) => {
    grantStats = stats;
    const adopted: unknown[] = [];
    await expect(
      (await slot())
        .prepareSuggestion('fixture')()
        .then((value) => adopted.push(value)),
    ).rejects.toMatchObject({ kind: 'OTHER' });
    await verifyFailure(adopted, 1);
  });

  it('辨識執行中額度中斷時取消整棵程序樹', async () => {
    useFake('tree');
    const adopted: unknown[] = [];
    const pending = (await slot())
      .prepareDocument(documentInput())()
      .then((value) => adopted.push(value));
    const failed = expect(pending).rejects.toMatchObject({ kind: 'OTHER' });
    await waitFor((events) => events.filter(({ descendant }) => descendant).length === 2);
    lostGrant.abort();
    await failed;
    await verifyFailure(adopted, 1, 2);
  });

  it('領件中斷後，關閉晚到的額度', async () => {
    let started!: () => void;
    const opening = new Promise<void>((resolve) => {
      started = resolve;
    });
    let granted!: (grant: ImportRecognizerGrant) => void;
    let closed!: () => void;
    const closing = new Promise<void>((resolve) => {
      closed = resolve;
    });
    openGrant = ({ signal }) =>
      new Promise((resolve) => {
        granted = resolve;
        signal.addEventListener(
          'abort',
          () =>
            granted({
              stats: () => Promise.resolve(grantStats),
              lost: lostGrant.signal,
              close: closed,
            }),
          { once: true },
        );
        started();
      });
    const pending = claim();
    await opening;
    controller.abort();
    await expect(pending).resolves.toMatchObject({ kind: 'failed' });
    await closing;
    await verifyFailure([], 0);
  });

  it('暫存清理無法確認時拒絕結果，即使檔案已移除', async () => {
    const actualRm = fs.rm;
    jest.spyOn(fs, 'rm').mockImplementation(async (file, options) => {
      await actualRm(file, options);
      if (file === modelDirectory) throw Object.assign(new Error('fixture'), { code: 'EIO' });
    });
    const adopted: unknown[] = [];
    await expect(
      (await slot(undefined, 8_000))
        .prepareSuggestion('fixture')()
        .then((value) => adopted.push(value)),
    ).rejects.toMatchObject({ kind: 'OTHER' });
    await verifyFailure(adopted, 1);
  });

  it('短期限含強制結束不理會終止的兩層程序', async () => {
    useFake('tree');
    const duration = process.platform === 'win32' ? 9_000 : 2_500;
    expect(duration).toBeLessThan(recognizerTimeoutMs);
    const start = performance.now();
    const adopted: unknown[] = [];
    await expect(
      (await slot(undefined, duration))
        .prepareDocument(documentInput())()
        .then((value) => adopted.push(value)),
    ).rejects.toMatchObject({ kind: 'TIMEOUT' });
    await verifyFailure(adopted, 1, 2);
    expect(performance.now() - start).toBeLessThan(duration);
  });

  it('API 在 READY 前取消，結束正執行的版本檢查', async () => {
    useFake('versionSlow');
    const pending = claim();
    await waitFor((events) => events.some(({ args }) => args?.[0] === '--version'));
    controller.abort();
    await expect(pending).resolves.toMatchObject({ kind: 'failed' });
    await verifyFailure([], 0);
  });

  it('API 取得 READY 後可以直接釋放', async () => {
    const acquired = await slot();
    acquired.release();
    const adopted: unknown[] = [];
    await expect(
      acquired
        .prepareSuggestion('fixture')()
        .then((value) => adopted.push(value)),
    ).rejects.toBeDefined();
    await verifyFailure(adopted, 0);
  });

  it('API 只送一半就取消，辨識沒有啟動', async () => {
    const connect = net.createConnection;
    jest.spyOn(net, 'createConnection').mockImplementation((options) => {
      const socket = connect(options);
      const write = socket.write.bind(socket);
      jest.spyOn(socket, 'write').mockImplementation((chunk) => {
        if (Buffer.isBuffer(chunk)) {
          return write(chunk.subarray(0, chunk.length / 2), () => controller.abort());
        }
        return write(chunk);
      });
      return socket;
    });
    const adopted: unknown[] = [];
    await expect(
      (await slot())
        .prepareDocument(documentInput())()
        .then((value) => adopted.push(value)),
    ).rejects.toBeDefined();
    await verifyFailure(adopted, 0);
  });

  it('API 在辨識執行中取消，結束整棵程序樹', async () => {
    useFake('tree');
    const adopted: unknown[] = [];
    const pending = (await slot())
      .prepareDocument(documentInput())()
      .then((value) => adopted.push(value));
    const failed = expect(pending).rejects.toBeDefined();
    await waitFor((events) => events.filter(({ descendant }) => descendant).length === 2);
    controller.abort();
    await failed;
    await verifyFailure(adopted, 1, 2);
  });

  it('API 在回應送到一半時取消，不採用局部結果', async () => {
    onPeer = (socket) => {
      jest.spyOn(socket, 'end').mockImplementation((data) => {
        const reply = String(data);
        socket.write(reply.slice(0, reply.length / 2), () => controller.abort());
        return socket;
      });
    };
    const adopted: unknown[] = [];
    await expect(
      (await slot())
        .prepareDocument(documentInput())()
        .then((value) => adopted.push(value)),
    ).rejects.toBeDefined();
    await verifyFailure(adopted, 1);
  });

  it.each(['kind', 'field', 'second', 'missingSource', 'invalidSource'] as const)(
    '拒絕無效請求 %s',
    async (mode) => {
      const socket = net.createConnection({ path });
      socket.on('error', () => undefined);
      await once(socket, 'connect');
      socket.write(encodeRecognizerFrame({ version: 1, deadlineAtMs: Date.now() + 15_000 }));
      const ready = await new Promise<Buffer>((done) => socket.once('data', done));
      expect(ready.toString()).toBe('{"kind":"READY"}\n');
      const valid = encodeRecognizerFrame({ kind: 'tableSuggestion', copy: 'fixture' });
      const document = { kind: 'document', pages: [{ page: 5, png: png.toString('base64') }] };
      const rejected = {
        kind: encodeRecognizerFrame({ kind: 'unknown', copy: 'fixture' }),
        field: encodeRecognizerFrame({ kind: 'tableSuggestion', copy: 'fixture', field: true }),
        second: valid + valid,
        missingSource: encodeRecognizerFrame(document),
        invalidSource: encodeRecognizerFrame({ ...document, sourceType: 'OTHER' }),
      }[mode];
      socket.write(rejected);
      const failure = await new Promise<Buffer>((done) => socket.once('data', done));
      expect(failure.toString()).toContain('invalid_request');
      socket.destroy();
      await verifyFailure([], 0);
    },
  );

  it('辨識開始後又收到一份請求時取消整棵程序樹', async () => {
    useFake('tree');
    const connect = net.createConnection;
    let apiSocket: Socket | undefined;
    jest.spyOn(net, 'createConnection').mockImplementation((options) => {
      apiSocket = connect(options);
      return apiSocket;
    });
    const adopted: unknown[] = [];
    const pending = (await slot())
      .prepareSuggestion('fixture')()
      .then((value) => adopted.push(value));
    const failed = expect(pending).rejects.toMatchObject({ kind: 'INVALID_FORMAT' });
    await waitFor((events) => events.filter(({ descendant }) => descendant).length === 2);
    if (!apiSocket) throw new Error('fixture_not_connected');
    apiSocket.write(encodeRecognizerFrame({ kind: 'tableSuggestion', copy: 'extra' }));
    await failed;
    await verifyFailure(adopted, 1, 2);
  });

  it('成功回應寫到一半又收到請求時，立即銷毀連線', async () => {
    type PendingReply = {
      peer: Socket;
      flush: () => void;
    };
    let started!: (reply: PendingReply) => void;
    const writing = new Promise<PendingReply>((resolve) => {
      started = resolve;
    });
    deps.document = {
      ...operations.document,
      parse: (_, { pages }) => [
        {
          page: pages[0]!.page,
          rows: [
            {
              ordinal: 1,
              reference: 'a'.repeat(250_000),
              positions: [{ page: pages[0]!.page, row: 1 }],
              disposition: 'fixture',
            },
          ],
        },
      ],
    };
    onPeer = (peer) => {
      const end = peer.end.bind(peer);
      // 先傳回一段，讓剩餘回應確定仍在等待寫入。
      jest.spyOn(peer, 'end').mockImplementation((message, callback) => {
        const reply = String(message);
        peer.write(reply.slice(0, 64));
        started({
          peer,
          flush: () => {
            if (!peer.destroyed)
              end(reply.slice(64), typeof callback === 'function' ? callback : undefined);
          },
        });
        return peer;
      });
    };
    const raw = net.createConnection({ path });
    raw.on('error', () => undefined);
    try {
      await once(raw, 'connect');
      raw.write(encodeRecognizerFrame({ version: 1, deadlineAtMs: Date.now() + 15_000 }));
      const ready = await new Promise<Buffer>((done) => raw.once('data', done));
      expect(ready.toString()).toBe('{"kind":"READY"}\n');
      const chunks: Buffer[] = [];
      raw.on('data', (chunk: Buffer) => chunks.push(chunk));
      const closed = new Promise<void>((done) => raw.once('close', () => done()));
      const request = encodeRecognizerFrame({
        kind: 'document',
        sourceType: 'PDF',
        pages: [{ page: 5, png: png.toString('base64') }],
      });
      raw.write(request);
      const { peer, flush } = await writing;
      const extra = once(peer, 'data');
      raw.write(request);
      await extra;
      flush();
      await closed;
      expect(peer.destroyed).toBe(true);
      expect(Buffer.concat(chunks).length).toBeLessThanOrEqual(64);
      await verifyFailure([], 1);
    } finally {
      raw.destroy();
    }
  });

  it.each(['直接啟動', '注入替身組裝'] as const)(
    '入口以「%s」載入後拒絕無效的標準輸入',
    async (mode) => {
      // 兩組參數也用於 Linux 測試，讓 Windows 能獨立發現入口載入錯誤。
      const args = mode === '直接啟動' ? directEntryArgs : configuredEntryArgs(fixture, directory);
      const child = spawn(process.execPath, args, {
        cwd: resolve(__dirname, '../..'),
        // Linux 上的 pipe 也是連線，入口會當成有效名額並等待開場。
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const stderr: Buffer[] = [];
      const stdout: Buffer[] = [];
      child.stderr.on('data', (data: Buffer) => stderr.push(data));
      child.stdout.on('data', (data: Buffer) => stdout.push(data));
      const status: unknown = (await once(child, 'close'))[0];
      expect(status).toBe(1);
      expect(Buffer.concat(stderr).toString()).toBe('not_configured\n');
      expect(stdout).toHaveLength(0);
    },
  );

  (process.platform === 'linux' ? it : it.skip)(
    'Linux 入口缺少組裝時，API 取得失敗而非忙碌',
    async () => {
      server.removeAllListeners('connection');
      server.on('connection', (socket) => {
        const child = spawn(process.execPath, directEntryArgs, {
          cwd: resolve(__dirname, '../..'),
          stdio: [socket, 'ignore', 'ignore'],
        });
        socket.destroy();
        tasks.push(
          once(child, 'close').then(([code]) => {
            expect(code).toBe(1);
          }),
        );
      });
      await expect(claim()).resolves.toMatchObject({ kind: 'failed', failure: { kind: 'OTHER' } });
      await verifyFailure([], 0);
      expect(grantsOpened).toBe(0);
    },
  );

  (process.platform === 'linux' ? it : it.skip)(
    'Linux 直接啟動時從環境取模型程式，通過正式版本檢查後才開額度',
    async () => {
      const shim = join(directory, 'cli-production');
      await fs.writeFile(
        shim,
        `#!/bin/sh\nexec "${process.execPath}" "${fixture}" recognizer:success "${marker}" "$@"\n`,
        { mode: 0o700 },
      );
      server.removeAllListeners('connection');
      server.on('connection', (socket) => {
        const child = spawn(process.execPath, directEntryArgs, {
          cwd: resolve(__dirname, '../..'),
          env: {
            IMPORT_RECOGNIZER_EXECUTABLE: shim,
            CREDENTIALS_DIRECTORY: directory,
          },
          stdio: [socket, 'ignore', 'ignore'],
        });
        socket.destroy();
        tasks.push(
          once(child, 'close').then(([code]) => {
            expect(code).toBe(0);
          }),
        );
      });
      (await slot()).release();
      await verifyFailure([], 0);
      expect(grantsOpened).toBe(1);
      expect((await marks()).map(({ args }) => args)).toEqual([
        ['--version'],
        ['auth', 'status', '--json'],
      ]);
    },
  );

  (process.platform === 'linux' ? it : it.skip)(
    'Linux 停止服務程序時，API 拒收且整棵 CLI 程序樹與暫存皆已清理',
    async () => {
      const shim = join(directory, 'cli');
      await fs.writeFile(
        shim,
        `#!/bin/sh\nexec "${process.execPath}" "${fixture}" recognizer:tree "${marker}" "$@"\n`,
        { mode: 0o700 },
      );
      let child: ChildProcess | undefined;
      server.removeAllListeners('connection');
      server.on('connection', (socket) => {
        child = spawn(process.execPath, configuredEntryArgs(shim, directory), {
          cwd: resolve(__dirname, '../..'),
          stdio: [socket, 'ignore', 'ignore'],
        });
        socket.destroy();
        tasks.push(
          once(child, 'close').then(([code]) => {
            expect(code).toBe(0);
          }),
        );
      });
      try {
        const adopted: unknown[] = [];
        const pending = (await slot())
          .prepareDocument(documentInput())()
          .then((value) => adopted.push(value));
        const failed = expect(pending).rejects.toMatchObject({ kind: 'OTHER' });
        await waitFor((events) => events.filter(({ descendant }) => descendant).length === 2);
        expect(child?.kill('SIGTERM')).toBe(true);
        await failed;
        await verifyFailure(adopted, 1, 2);
      } finally {
        child?.kill('SIGTERM');
      }
    },
  );
});
