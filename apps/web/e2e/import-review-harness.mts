/** 建立一次性目錄並啟停兩個回環服務。可供瀏覽器驗收或手動操作。 */
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const endpoint = '/import-review-test';
const apiDir = fileURLToPath(new URL('../../api/', import.meta.url));
const configFile = fileURLToPath(
  new URL('../src/features/import-review/preview.vite.config.mjs', import.meta.url),
);

interface FixtureFiles {
  statement: string;
  receipt: string;
  workbook: string;
  refund: string;
}

async function startApi(
  root: string,
  mode: 'review' | 'ordinary' | 'receipts' | 'transfers' = 'review',
) {
  const child = spawn(
    process.execPath,
    [
      '-e',
      "require('ts-node').register({transpileOnly:true,experimentalResolver:true});require('./test/import-desktop-isolated.ts')",
      '--',
      'import-desktop-isolated',
      root,
      mode,
    ],
    { cwd: apiDir, stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true },
  );
  const lines = createInterface({ input: child.stdout });
  const messages = lines[Symbol.asyncIterator]();
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once('exit', resolve);
    child.once('error', reject);
  });
  const ready = await Promise.race([
    messages.next(),
    exited.then((code) => {
      throw new Error(`隔離後端啟動失敗：${code}`);
    }),
  ]);
  if (ready.done) throw new Error('隔離後端未回傳埠號');
  const info = JSON.parse(ready.value) as { url: string; fixtures?: FixtureFiles };
  const url = new URL(info.url);
  if (url.hostname !== '127.0.0.1' || !url.port) throw new Error('隔離後端須使用回環隨機埠');
  return {
    ...info,
    async close() {
      child.stdin.end('close');
      const report = await messages.next();
      const code = await exited;
      if (code !== 0 || report.done) throw new Error(`隔離後端關閉失敗：${code}`);
      return JSON.parse(report.value) as {
        recognized: number;
        suggested: number;
        writes: number;
        outgoing: number;
      };
    },
  };
}

async function createSandbox() {
  if (process.env.NODE_ENV === 'production') throw new Error('正式環境禁止啟用匯入測試');
  const base = await realpath(tmpdir());
  const root = await mkdtemp(join(base, 'ledger-import-browser-'));
  return {
    root,
    async close() {
      const actual = await realpath(root);
      if (actual !== root || dirname(actual) !== base) throw new Error('隔離目錄位置已變更');
      await rm(actual, { recursive: true, force: true, maxRetries: 3 });
    },
  };
}

export async function startOrdinaryImportHarness() {
  const sandbox = await createSandbox();
  const staging = join(sandbox.root, 'staging');
  try {
    await mkdir(staging);
    const api = await startApi(sandbox.root, 'ordinary');
    return {
      url: api.url,
      stagedFiles: () => readdir(staging),
      async close() {
        try {
          const report = await api.close();
          return { report, files: await readdir(sandbox.root, { recursive: true }) };
        } finally {
          await sandbox.close();
        }
      },
    };
  } catch (error) {
    await sandbox.close();
    throw error;
  }
}

export async function startImportReviewHarness(
  mode: 'review' | 'receipts' | 'transfers' = 'review',
) {
  const sandbox = await createSandbox();
  const { root } = sandbox;
  let api: Awaited<ReturnType<typeof startApi>> | undefined;
  let web: Awaited<ReturnType<typeof createServer>> | undefined;
  let webUrl = '';
  const reports: Awaited<ReturnType<NonNullable<typeof api>['close']>>[] = [];
  const statement = join(root, 'statement.pdf');
  const receipt = join(root, 'receipt.png');
  const workbook = join(root, 'app-export.xlsx');
  const refund = join(root, 'refund.pdf');

  async function stop() {
    const activeWeb = web;
    const activeApi = api;
    web = undefined;
    api = undefined;
    try {
      await activeWeb?.close();
    } finally {
      if (activeApi) reports.push(await activeApi.close());
    }
  }
  async function close() {
    try {
      await stop();
    } finally {
      await sandbox.close();
    }
  }
  async function start() {
    const activeApi = await startApi(root, mode);
    api = activeApi;
    web = await createServer({
      configFile,
      server: {
        host: '127.0.0.1',
        port: 0,
        strictPort: true,
        proxy: { '/test-api': activeApi.url },
      },
    });
    await web.listen(0);
    const address = web.httpServer?.address();
    if (!address || typeof address === 'string' || address.address !== '127.0.0.1')
      throw new Error('隔離網頁須使用回環隨機埠');
    webUrl = `http://127.0.0.1:${address.port}`;
    return activeApi.fixtures;
  }

  try {
    await mkdir(join(root, 'staging'));
    const fixtures = await start();
    if (!fixtures) throw new Error('隔離後端未回傳虛構樣本');
    await writeFile(statement, Buffer.from(fixtures.statement, 'base64'), { flag: 'wx' });
    await writeFile(receipt, Buffer.from(fixtures.receipt, 'base64'), { flag: 'wx' });
    await writeFile(workbook, Buffer.from(fixtures.workbook, 'base64'), { flag: 'wx' });
    await writeFile(refund, Buffer.from(fixtures.refund, 'base64'), { flag: 'wx' });
    return {
      get url() {
        return webUrl + endpoint;
      },
      get apiUrl() {
        return api!.url;
      },
      statement,
      receipt,
      workbook,
      refund,
      reports,
      async restart() {
        await stop();
        await start();
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

if (import.meta.main) {
  const harness = await startImportReviewHarness();
  console.log(harness.url);
  console.log(harness.statement);
  console.log(harness.receipt);
  process.stdin.once('data', () => {
    void harness.close().finally(() => process.stdin.destroy());
  });
}
