/** 啟動實際 Web 入口與 API，並以同一網址重啟 API。 */
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { expect, type Locator, type Page } from '@playwright/test';
import { createServer } from 'vite';

interface Fixtures {
  actors: { email: string; password: string; personalLedgerId: string }[];
  ledgerId: string;
  accountId: string;
  ownCardId?: string;
  incomeCategoryId?: string;
  receipt: string;
  itemizedReceipt: string;
  sourceFiles: Record<string, string>;
}

interface RecognitionState {
  active: number;
  peak: number;
  started: number;
  finished: number;
  tableSuggestions: number;
  consentsInFlight: number;
  held: boolean;
}

const apiDir = fileURLToPath(new URL('../../api/', import.meta.url));
const webDir = fileURLToPath(new URL('../', import.meta.url));

export async function startProductionImport(scenario = 'regression') {
  const base = await realpath(tmpdir());
  const root = await mkdtemp(join(base, 'ledger-import-production-'));
  const child = spawn(
    process.execPath,
    [
      '-e',
      "require('ts-node').register({transpileOnly:true,experimentalResolver:true});require('./test/import-production-browser.ts')",
      '--',
      'import-production-browser',
      root,
      scenario,
    ],
    { cwd: apiDir, stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true },
  );
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once('exit', resolve);
    child.once('error', reject);
  });
  let web: Awaited<ReturnType<typeof createServer>> | undefined;
  async function read<T>(): Promise<T> {
    const next = await lines.next();
    if (next.done) throw new Error(`匯入 API 未回傳結果，結束碼 ${await exited}`);
    return JSON.parse(next.value) as T;
  }
  async function send<T>(command: string): Promise<T> {
    child.stdin.write(`${command}\n`);
    return read<T>();
  }
  async function close() {
    // 先讓子程序釋放測試暫停。代理伺服器才能完成等候的請求。
    child.stdin.end();
    try {
      await web?.close();
    } finally {
      try {
        if ((await exited) !== 0) throw new Error('匯入 API 關閉或清理失敗');
      } finally {
        const actual = await realpath(root);
        if (actual !== root || dirname(actual) !== base) throw new Error('驗收暫存路徑已變更');
        await rm(actual, { recursive: true, force: true, maxRetries: 3 });
      }
    }
  }

  try {
    const fixture = await read<Fixtures & { url: string }>();
    if (new URL(fixture.url).hostname !== '127.0.0.1') throw new Error('API 須監聽回環位址');
    let browserUrl = fixture.url;
    if (scenario !== 'rollback') {
      web = await createServer({
        root: webDir,
        define: { 'import.meta.env.VITE_API_BASE_URL': JSON.stringify('/api') },
        server: {
          host: '127.0.0.1',
          port: 0,
          strictPort: true,
          proxy: { '/api': fixture.url },
        },
      });
      await web.listen(0);
      const address = web.httpServer?.address();
      if (!address || typeof address === 'string' || address.address !== '127.0.0.1')
        throw new Error('Web 須監聽回環位址');
      browserUrl = `http://127.0.0.1:${address.port}`;
    }
    return {
      ...fixture,
      apiUrl: fixture.url,
      url: browserUrl,
      stagedFiles: () => readdir(join(root, 'staging'), { recursive: true }),
      restart: () => send<{ recognized: number }>('restart'),
      reviewVersion: (version: 'baseline' | 'baseline-off' | 'current') =>
        send<{ routes: number }>(version),
      seedReview: (
        batchId: string,
        kind: 'old-only' | 'old' | 'new' | 'pair' | 'single' | 'link' | 'expense' | 'receipt',
      ) => send<{ documents: string[] }>(`seed ${batchId} ${kind}`),
      downgrade: () => send<{ status: string }>('downgrade'),
      expire: () => send<{ status: string }>('expire'),
      disable: () => send<{ added: string[]; routes: number }>('disable'),
      textState: () => send<{ textParses: number; transactions: number }>('text-state'),
      recognitionState: () => send<RecognitionState>('recognition-state'),
      holdRecognition: () => send<RecognitionState>('hold-recognition'),
      releaseRecognition: () => send<RecognitionState>('release-recognition'),
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

type Harness = Awaited<ReturnType<typeof startProductionImport>>;

export function observe(page: Page, path: string, method = 'POST', timeout?: number) {
  return page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname.endsWith(path) && response.request().method() === method,
    { timeout },
  );
}

export async function login(page: Page, actor: Harness['actors'][number]) {
  await page.goto(new URL('/', page.url()).href);
  await page.getByRole('button', { name: '登入', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '登入' });
  await dialog.getByLabel('Email').fill(actor.email);
  await dialog.getByLabel('密碼').fill(actor.password);
  const response = observe(page, '/auth/login');
  await dialog.getByRole('button', { name: '登入' }).click();
  expect((await response).status()).toBe(200);
  await expect(dialog).toBeHidden();
  const { accessToken } = (await (await response).json()) as { accessToken: string };
  return { Authorization: `Bearer ${accessToken}` };
}

export async function book(page: Page, name: RegExp) {
  const switcher = page.getByRole('group', { name: '作用中帳本' });
  await switcher.getByRole('button').click();
  await switcher.getByRole('option', { name }).click();
}

/** 等待背景匯入完成後的動作。需要時以產品的按鈕重讀。 */
export async function waitForImportAction(page: Page, action: Locator) {
  await expect(async () => {
    if (!(await action.isVisible())) {
      const refresh = page.getByRole('button', { name: /^(重新讀取進度|重新讀取)$/ });
      if (await refresh.isVisible()) await refresh.click();
    }
    await expect(action).toBeVisible({ timeout: 500 });
  }).toPass({ timeout: 7000 });
}
