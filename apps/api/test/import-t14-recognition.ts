/** 文件辨識試跑共用合送服務與離線評分。真實傳輸由獨立啟動器注入。 */
import { initializeGenerationMarker } from '../src/imports/import-staging-disk';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { access, mkdir, mkdtemp, open, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve, win32 } from 'node:path';
import { trimImportDescription } from '../src/imports/import-description';
import {
  ImportDocumentService,
  type OfflineDocumentBatchRecognizer,
} from '../src/imports/import-document.service';
import { ImportStagingService } from '../src/imports/import-staging.service';
import type { DocumentScope, ImportPage } from '../src/imports/import-staging.types';
import type { PrismaService } from '../src/prisma/prisma.service';
import { collect, samples, upload } from './import-t14-document';
import {
  completedCardPages,
  fullCardMerchantErrorLimit,
  scoreRecognition,
  type RecognitionPage,
  type RecognitionSample,
  type RecognitionScore,
} from './import-t14-recognition-score';

import {
  failedRecognitionUsage,
  metricSchema,
  parseRecognitionReply,
  prompt,
  recognitionArguments,
  recognitionEnvironment,
  recognitionModel,
  serializeRecognitionRequest,
  standInOutputLimit,
  structuredSchema,
  TrialStop,
  type LaunchRequest,
  type StopCode,
  type Telemetry,
} from './import-t14-recognition-wire';
export {
  parseRecognitionReply,
  recognitionArguments,
  recognitionEnvironment,
  recognitionModel,
  recognitionOutputLimit,
  serializeRecognitionRequest,
  TrialStop,
  type LaunchRequest,
  type StopCode,
} from './import-t14-recognition-wire';
const callLimit = 5;
const callTimeoutMs = 300_000;
const memoryLimitKiB = 1024 * 1024;
const minute = 60_000;
const windowsRoot = process.env.SystemRoot || 'C:\\Windows';
const lockPath = join(
  process.platform === 'win32' ? join(win32.parse(windowsRoot).root, 'ProgramData') : '/tmp',
  'ledger-t14-recognition.lock',
);
export type RecognitionRound = 1 | 2;
export { fullCardMerchantErrorLimit } from './import-t14-recognition-score';
const initialPlan = [
  { sample: 'BANK_PDF', pages: 2, firstPage: 1, calls: [2] },
  { sample: 'BANK_SCAN_PDF', pages: 2, firstPage: 1, calls: [2] },
  { sample: 'CARD_PDF', pages: 33, firstPage: 1, calls: [1, 2, 4] },
] as const;
const cardPlan = {
  1: [{ sample: 'CARD_PDF', pages: 33, firstPage: 8, calls: [4, 4, 4, 4] }],
  2: [{ sample: 'CARD_PDF', pages: 33, firstPage: 24, calls: [4, 4, 2] }],
} as const;

export function recognitionPlan(round?: RecognitionRound) {
  return round === undefined ? initialPlan : cardPlan[round];
}

export interface RecognitionLaunch {
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly limits: { readonly timeoutMs: number; readonly memoryKiB: number; readonly swap: false };
  readonly request: LaunchRequest;
  readonly signal: AbortSignal;
}

export type RecognitionTransport = (launch: RecognitionLaunch) => Promise<string>;

/** 登入短句若已由外部使用，也占本輪 1 次。每次啟動前先耗用額度。 */
export class RecognitionCallLimit {
  private used: number;

  constructor(loginPhraseUsed = false) {
    this.used = Number(loginPhraseUsed);
  }

  launch<T>(start: () => Promise<T>): Promise<T> {
    if (this.used >= callLimit) throw new TrialStop('CALL_LIMIT');
    this.used++;
    return start();
  }
}

function wasMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';
}

async function stopProcessTree(child: ChildProcess): Promise<void> {
  const { pid } = child;
  if (!pid) return;
  if (process.platform === 'win32') {
    await new Promise<void>((done) => {
      execFile(
        join(windowsRoot, 'System32', 'taskkill.exe'),
        ['/PID', String(pid), '/T', '/F'],
        {
          windowsHide: true,
          env: { SystemRoot: windowsRoot },
          timeout: 10_000,
          killSignal: 'SIGKILL',
        },
        (error) => {
          // 本機替身的 Node 權限禁止建立子程序。工作樹已退出時也可能收到錯誤。
          if (error) child.kill('SIGKILL');
          done();
        },
      );
    });
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    child.kill('SIGKILL');
  }
}

const standInFile = join(__dirname, 'import-t14-recognition-stub.cjs');
const sourceFile = join(__dirname, '../src/imports/fixtures/sources.fixture-spec.ts');
type StubFault =
  'exit' | 'timeout' | 'malformed' | 'schema' | 'text' | 'wrong-row' | 'no-telemetry';

/** 只啟動隨附的 Node 替身。測試可縮短逾時或指定替身故障。 */
export function createStandInTransport(
  options: { timeoutMs?: number; fault?: StubFault } = {},
): RecognitionTransport {
  return ({ args, limits, request, signal }) =>
    new Promise((accept, reject) => {
      if (signal.aborted) {
        reject(new TrialStop('ABORTED'));
        return;
      }
      const input = serializeRecognitionRequest(request);
      const child = spawn(
        process.execPath,
        [
          '--permission',
          `--allow-fs-read=${standInFile}`,
          `--allow-fs-read=${sourceFile}`,
          standInFile,
          options.fault ?? 'success',
          ...args,
        ],
        {
          env: recognitionEnvironment(),
          windowsHide: true,
          detached: process.platform !== 'win32',
          stdio: ['pipe', 'pipe', 'ignore'],
        },
      );
      const chunks: Buffer[] = [];
      let size = 0;
      let stop: StopCode | undefined;
      let termination: Promise<void> | undefined;
      const terminate = (code: StopCode): void => {
        if (stop) return;
        stop = code;
        termination = stopProcessTree(child);
      };
      const abort = () => terminate('ABORTED');
      const timer = setTimeout(
        () => terminate('TIMEOUT'),
        Math.min(options.timeoutMs ?? limits.timeoutMs, limits.timeoutMs),
      );
      signal.addEventListener('abort', abort, { once: true });
      child.stdout.on('data', (chunk: Buffer) => {
        if (stop) return;
        size += chunk.length;
        if (size > standInOutputLimit) terminate('INVALID_OUTPUT');
        else chunks.push(chunk);
      });
      child.on('error', () => terminate('PROCESS_FAILED'));
      child.on('close', (code) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        void Promise.resolve(termination).then(
          () => {
            if (stop || code !== 0) reject(new TrialStop(stop ?? 'PROCESS_FAILED'));
            else accept(Buffer.concat(chunks).toString('utf8'));
          },
          () => reject(new TrialStop('PROCESS_FAILED')),
        );
      });
      // 子程序可能先結束。只採用結束狀態，避免管線錯誤印出資料。
      child.stdin.on('error', () => undefined);
      child.stdin.end(input);
    });
}

export interface HostResources {
  elapsedMs: number | null;
  cpuMs: number | null;
  peakKiB: number | null;
  swapKiB: number | null;
}

interface CallStatistics extends Telemetry {
  sample: RecognitionSample;
  pages: number[];
  durationMs: number;
  status: 'OK' | StopCode;
  score?: RecognitionScore;
  roundScore?: RecognitionScore;
  resources?: HostResources;
}

interface ReviewedDocument {
  sample: RecognitionSample;
  scope: DocumentScope;
  version: string;
  digests: string[];
}

export interface ReviewPage {
  readonly page: number;
  readonly pngBase64: string;
  readonly digest: string;
  readonly outgoing: boolean;
}

export interface PreparedCall {
  readonly sample: RecognitionSample;
  readonly request: LaunchRequest;
  readonly digests: readonly string[];
}

interface RealTrial {
  /** 啟動器持有本機鎖，並提供中止後可清理的固定暫存目錄。 */
  readonly root: string;
  readonly confirm: (
    documents: readonly { sample: RecognitionSample; pages: readonly ReviewPage[] }[],
    prepared: readonly PreparedCall[],
  ) => Promise<boolean>;
  /** 只接收狀態。到期時間留在檢查憑證的程序。0 代表預覽前檢查。 */
  readonly credential: (call: number) => Promise<'OK' | 'UNKNOWN' | 'WINDOW'>;
  readonly beforeLaunch: (launch: RecognitionLaunch, call: number) => Promise<void>;
  readonly transport: (
    launch: RecognitionLaunch,
    call: number,
  ) => Promise<{
    output: string;
    resources: HostResources;
    failure?: StopCode;
  }>;
}

export type TrialOptions = {
  readonly clock?: () => number;
  readonly signal?: AbortSignal;
  readonly round?: RecognitionRound;
  readonly previous?: {
    readonly merchantErrors: number;
    readonly checkDigests: (digests: readonly string[]) => void;
  };
} & (
  | {
      readonly real?: undefined;
      readonly transport: RecognitionTransport;
      readonly credentialExpiry: () => number | undefined | Promise<number | undefined>;
      readonly loginPhraseUsed?: boolean;
    }
  | { readonly real: RealTrial; readonly loginPhraseUsed?: never }
);

export interface TrialReport {
  status: 'OK' | 'LOGIN_PHRASE_LIMIT' | StopCode;
  loginPhrases: number;
  calls: CallStatistics[];
  reviewed: Partial<Record<RecognitionSample, number>>;
  residue: { approvals: number; previews: number; outgoing: number; transfers: number };
  real?: true;
  round?: RecognitionRound;
  supplementedPages?: number;
}

function digest(png: Buffer): string {
  return createHash('sha256').update(png).digest('hex');
}

function stopped(error: unknown, fallback: StopCode): StopCode {
  return error instanceof TrialStop ? error.code : fallback;
}

async function requireCredential(
  options: TrialOptions,
  clock: () => number,
  call: number,
): Promise<void> {
  if (options.real) {
    const state = await options.real.credential(call);
    if (state !== 'OK')
      throw new TrialStop(state === 'WINDOW' ? 'CREDENTIAL_WINDOW' : 'CREDENTIAL_UNKNOWN');
    return;
  }
  let expiry: number | undefined;
  try {
    expiry = await options.credentialExpiry();
  } catch {
    throw new TrialStop('CREDENTIAL_UNKNOWN');
  }
  if (expiry === undefined || !Number.isFinite(expiry)) throw new TrialStop('CREDENTIAL_UNKNOWN');
  const remaining = expiry - clock();
  if (!Number.isFinite(remaining)) throw new TrialStop('CREDENTIAL_UNKNOWN');
  if (call === 1 ? remaining < 15 * minute : remaining <= 5 * minute)
    throw new TrialStop('CREDENTIAL_WINDOW');
}

/** 草稿引用本次的來源列序。只有續行提供金額時，才建立跨頁草稿。 */
export function stagingPages(pages: readonly RecognitionPage[]): ImportPage[] {
  let ordinal = 0;
  let head: { ordinal: number; date?: string } | undefined;
  return pages.map(({ page, rows }) => {
    const result: Required<Pick<ImportPage, 'page' | 'rows' | 'drafts'>> = {
      page,
      rows: [],
      drafts: [],
    };
    for (const row of rows) {
      ordinal++;
      const date = row.date ?? undefined;
      const currency = row.currency ?? undefined;
      const amountMinor = row.amountMinor?.toString();
      const description = trimImportDescription(row.rawDescription, 300);
      result.rows.push({
        ordinal,
        reference: String(ordinal),
        ...(description ? { description } : {}),
        positions: row.positions.map((position) => ({ ...position })),
        disposition: row.continuation === 'HEAD' ? 'continuation' : 'keep',
        currency,
        amountMinor,
      });
      if (row.continuation === 'HEAD') {
        head = { ordinal, date };
      } else if (row.continuation === 'TAIL' && head) {
        result.drafts.push({
          rowOrdinals: [head.ordinal, ordinal],
          date: head.date,
          currency,
          amountMinor,
          issueCodes: [],
        });
        head = undefined;
      } else {
        result.drafts.push({ rowOrdinals: [ordinal], date, currency, amountMinor, issueCodes: [] });
      }
    }
    return result;
  });
}

async function runWithStaging(
  root: string,
  options: TrialOptions,
  report: TrialReport,
): Promise<void> {
  let initializingUsage = true;
  const wallClock = options.clock ?? Date.now;
  const clock = () => wallClock() - (initializingUsage ? 86_400_000 : 0);
  const owner = { ledgerId: randomUUID(), uploaderId: randomUUID() };
  const prisma = {
    ledgerMember: { findUnique: () => ({ role: 'OWNER' }) },
    ledger: { findUnique: () => ({ archivedAt: null }) },
  } as unknown as PrismaService;
  initializeGenerationMarker({ root, generation: 't14i' });
  const staging = new ImportStagingService({ root, generation: 't14i', clock }, prisma);
  const budget = new RecognitionCallLimit(options.loginPhraseUsed);
  const plans = recognitionPlan(options.round);
  let active:
    | {
        review: ReviewedDocument;
        sizes: readonly number[];
        firstPage: number;
        step: number;
        received: RecognitionPage[];
      }
    | undefined;
  let callbackStop: StopCode | undefined;

  const recognize: OfflineDocumentBatchRecognizer = async ({ pages, signal }) => {
    report.residue.outgoing += pages.length;
    try {
      const callSignal = options.signal ? AbortSignal.any([signal, options.signal]) : signal;
      if (callSignal.aborted) throw new TrialStop('ABORTED');
      if (!active) throw new TrialStop('PLAN_MISMATCH');
      const { review, sizes, step, received } = active;
      if (
        pages.length !== sizes[step] ||
        pages.some(
          ({ page, png }, index) =>
            page !== received.length + index + 1 || digest(png) !== review.digests[page - 1],
        )
      )
        throw new TrialStop('PLAN_MISMATCH');
      const call = report.calls.length + 1;
      await requireCredential(options, clock, call);
      if (callSignal.aborted) throw new TrialStop('ABORTED');

      const start = performance.now();
      const stats: CallStatistics = {
        sample: review.sample,
        pages: pages.map(({ page }) => page),
        durationMs: 0,
        status: 'PROCESS_FAILED',
        effort: null,
        peakKiB: null,
        usage: null,
      };
      let output: string | undefined;
      try {
        const launch: RecognitionLaunch = {
          args: recognitionArguments(Boolean(options.real)),
          env: recognitionEnvironment(Boolean(options.real)),
          limits: { timeoutMs: callTimeoutMs, memoryKiB: memoryLimitKiB, swap: false },
          request: {
            prompt,
            pages: pages.map(({ page, png }) => ({ page, pngBase64: png.toString('base64') })),
          },
          signal: callSignal,
        };
        await options.real?.beforeLaunch(launch, call);
        if (callSignal.aborted) throw new TrialStop('ABORTED');
        output = await budget.launch(async () => {
          report.calls.push(stats);
          if (!options.real) return options.transport(launch);
          const response = await options.real.transport(launch, call);
          output = response.output;
          stats.resources = response.resources;
          stats.peakKiB = response.resources.peakKiB;
          if (response.resources.elapsedMs !== null && response.resources.elapsedMs > callTimeoutMs)
            throw new TrialStop('TIMEOUT');
          if (response.failure) throw new TrialStop(response.failure);
          return response.output;
        });
        stats.durationMs = Math.round(performance.now() - start);
        if (!options.real && stats.durationMs > callTimeoutMs) throw new TrialStop('TIMEOUT');
        if (callSignal.aborted) throw new TrialStop('ABORTED');
        const reply = parseRecognitionReply(output, Boolean(options.real), options.round);
        Object.assign(stats, reply.telemetry);
        if (stats.resources) {
          stats.peakKiB = stats.resources.peakKiB;
          if (
            Object.values(stats.resources).some((value) => !metricSchema.safeParse(value).success)
          )
            throw new TrialStop('RESOURCE_UNKNOWN');
          if (stats.resources.swapKiB !== 0) throw new TrialStop('SWAP_LIMIT');
        }
        if (stats.effort && stats.effort !== 'medium') throw new TrialStop('EFFORT_MISMATCH');
        if (stats.peakKiB !== null && stats.peakKiB > memoryLimitKiB)
          throw new TrialStop('MEMORY_LIMIT');
        if (reply.structured == null) throw new TrialStop('NO_STRUCTURED_OUTPUT');
        const result = structuredSchema.safeParse(reply.structured);
        if (!result.success) throw new TrialStop('SCHEMA_INVALID');
        const recognized = result.data.pages;
        // 只在本機累計結果。此陣列從不進入下一次請求。
        const lastPage = pages.at(-1)!.page;
        if (
          recognized.length !== pages.length ||
          recognized.some(({ page }, index) => page !== pages[index]?.page)
        ) {
          throw new TrialStop('PLAN_MISMATCH');
        }
        const combined = [...received, ...recognized];
        stats.score = scoreRecognition(review.sample, lastPage, combined, {
          previousMerchantErrors: options.previous?.merchantErrors,
        });
        if (options.round)
          stats.roundScore = scoreRecognition(
            review.sample,
            lastPage,
            combined.slice(active.firstPage - 1),
            { firstPage: active.firstPage },
          );
        if (!stats.score.passed) throw new TrialStop('SCORE_FAILED');
        const resultPages = stagingPages(recognized);
        received.push(...recognized);
        active.step++;
        stats.status = 'OK';
        return resultPages;
      } catch (error) {
        stats.durationMs ||= Math.round(performance.now() - start);
        stats.status = stopped(error, 'PROCESS_FAILED');
        if (options.round && output !== undefined)
          stats.usage = failedRecognitionUsage(output, Boolean(options.real));
        if (error instanceof TrialStop && error.effort) stats.effort = error.effort;
        if (stats.status === 'EXTRA_USAGE') stats.extraUsage = 'active';
        throw error;
      }
    } catch (error) {
      callbackStop = stopped(error, 'PROCESS_FAILED');
      throw error;
    } finally {
      for (const { png } of pages) png.fill(0);
      report.residue.outgoing -= pages.length;
    }
  };

  const service = new ImportDocumentService(
    staging,
    prisma,
    undefined,
    plans.reduce((total, { calls }) => calls.reduce<number>((sum, size) => sum + size, total), 0),
    clock,
    (input, expiresAt) => staging.decodePreview(input, expiresAt),
    recognize,
    undefined,
    true,
  );
  try {
    await staging.onModuleInit();
    initializingUsage = false;
    const uploaded: {
      plan: (typeof plans)[number];
      scope: DocumentScope;
      completed: RecognitionPage[];
    }[] = [];
    for (const plan of plans) {
      if (options.signal?.aborted) throw new TrialStop('ABORTED');
      const scope = await upload(staging, owner, samples[plan.sample]);
      const completed = plan.firstPage === 1 ? [] : completedCardPages(plan.firstPage - 1);
      if (completed.length) {
        // 先用既有暫存流程發布人工答案。文件服務因此能從下一頁開始核可。
        await staging.processNext(() => stagingPages(completed));
        const [stored] = await collect<{ pagesDone: number; status: string }>(
          staging,
          scope,
          'documents',
        );
        if (stored?.pagesDone !== completed.length || stored.status !== 'PAUSED')
          throw new TrialStop('STAGING_FAILED');
        report.supplementedPages = completed.length;
        await service.resume(scope);
      }
      uploaded.push({ plan, scope, completed });
    }
    await service.drain();
    const reviewed: ReviewedDocument[] = [];
    const previews: { sample: RecognitionSample; pages: ReviewPage[] }[] = [];
    const prepared: PreparedCall[] = [];
    for (const {
      plan: { sample, pages, firstPage, calls: sizes },
      scope,
    } of uploaded) {
      const preview = await service.preview(scope);
      if (!preview || preview.pages.length !== pages) throw new TrialStop('PREVIEW_FAILED');
      const digests = preview.pages.map(digest);
      options.previous?.checkDigests(digests);
      reviewed.push({
        sample,
        scope,
        version: preview.version,
        digests,
      });
      if (options.real) {
        const outgoing = sizes.reduce<number>((sum, size) => sum + size, 0);
        const reviewPages = preview.pages.map((png, index) =>
          Object.freeze({
            page: index + 1,
            pngBase64: png.toString('base64'),
            digest: digests[index]!,
            outgoing: index >= firstPage - 1 && index < firstPage - 1 + outgoing,
          }),
        );
        previews.push({ sample, pages: reviewPages });
        let from = firstPage - 1;
        for (const size of sizes) {
          const pages = reviewPages.slice(from, from + size);
          prepared.push(
            Object.freeze({
              sample,
              request: Object.freeze({
                prompt,
                pages: Object.freeze(
                  pages.map(({ page, pngBase64 }) => Object.freeze({ page, pngBase64 })),
                ),
              }),
              digests: Object.freeze(pages.map(({ digest }) => digest)),
            }),
          );
          from += size;
        }
      } else {
        report.reviewed[sample] = pages;
      }
    }
    if (options.real) {
      await requireCredential(options, clock, 0);
      if (options.signal?.aborted) throw new TrialStop('ABORTED');
      if (!(await options.real.confirm(previews, Object.freeze(prepared))))
        throw new TrialStop('CANCELLED');
      for (const { sample, digests } of reviewed) report.reviewed[sample] = digests.length;
    }

    for (const [index, review] of reviewed.entries()) {
      if (options.signal?.aborted) throw new TrialStop('ABORTED');
      const {
        plan: { calls, firstPage },
        completed,
      } = uploaded[index]!;
      const sizes =
        !options.round && options.loginPhraseUsed && review.sample === 'CARD_PDF'
          ? calls.slice(0, -1)
          : calls;
      const { scope, version, digests } = review;
      if (
        !(await service.confirm(
          scope,
          version,
          digests.map((_, pageIndex) => pageIndex),
          true,
          undefined,
          sizes,
        ))
      ) {
        throw new TrialStop('CONFIRM_FAILED');
      }
      active = { review, sizes, step: 0, received: completed, firstPage };
      await service.drain();
      if (callbackStop) throw new TrialStop(callbackStop);
      const [stored] = await collect<{ pagesDone: number; status: string }>(
        staging,
        scope,
        'documents',
      );
      if (
        stored?.pagesDone !== active.received.length ||
        active.step !== sizes.length ||
        stored.status === 'FAILED'
      ) {
        throw new TrialStop('STAGING_FAILED');
      }
      active = undefined;
    }
    if (!options.round && options.loginPhraseUsed) report.status = 'LOGIN_PHRASE_LIMIT';
  } catch (error) {
    report.status = stopped(error, 'STAGING_FAILED');
  } finally {
    active = undefined;
    service.close();
    // 核可與預覽都只存在於服務的同一份記憶體清單。
    report.residue.approvals = service['reviews'].size;
    report.residue.previews = service['reviews'].size;
    await staging.onModuleDestroy().catch(() => {
      report.status = 'CLEANUP_FAILED';
    });
  }
}

/** 獨佔本機整輪。暫存目錄由此輪建立，模型傳輸只用子程序管線。 */
export async function runRecognitionTrial(options: TrialOptions): Promise<TrialReport> {
  const report: TrialReport = {
    status: 'OK',
    loginPhrases: Number(options.loginPhraseUsed === true),
    calls: [],
    reviewed: {},
    residue: { approvals: 0, previews: 0, outgoing: 0, transfers: 0 },
  };
  if (options.round) report.round = options.round;
  if (
    (options.round === 2 && options.real && !options.previous) ||
    (options.previous &&
      (options.round !== 2 ||
        !Number.isSafeInteger(options.previous.merchantErrors) ||
        options.previous.merchantErrors < 0 ||
        options.previous.merchantErrors > fullCardMerchantErrorLimit))
  ) {
    report.status = 'PREVIOUS_ROUND';
    return report;
  }
  if (options.real) {
    report.real = true;
    try {
      await mkdir(options.real.root, { mode: 0o700 });
      await runWithStaging(options.real.root, options, report);
    } catch (error) {
      report.status = stopped(error, 'STAGING_FAILED');
    }
    if (options.signal?.aborted && report.status === 'OK') report.status = 'ABORTED';
    return report;
  }
  const lock = await open(lockPath, 'wx', 0o600).catch((error: NodeJS.ErrnoException) => {
    report.status = error.code === 'EEXIST' ? 'BUSY' : 'LOCK_FAILED';
    return undefined;
  });
  if (!lock) return report;

  const temp = resolve(tmpdir());
  let root: string | undefined;
  try {
    root = await mkdtemp(join(temp, 'ledger-t14i-'));
    await runWithStaging(root, options, report);
  } catch (error) {
    report.status = stopped(error, 'STAGING_FAILED');
  } finally {
    if (root) {
      const target = resolve(root);
      report.residue.transfers = 1;
      if (dirname(target) === temp && basename(target).startsWith('ledger-t14i-')) {
        report.residue.transfers = await rm(target, { recursive: true, force: true }).then(
          () =>
            access(target).then(
              () => 1,
              (error: unknown) => (wasMissing(error) ? 0 : 1),
            ),
          () => 1,
        );
      }
    }
    try {
      await lock.close();
      await unlink(lockPath);
    } catch {
      report.status = 'CLEANUP_FAILED';
    }
    if (Object.values(report.residue).some((count) => count !== 0))
      report.status = 'CLEANUP_FAILED';
  }
  if (options.signal?.aborted && (report.status === 'OK' || report.status === 'LOGIN_PHRASE_LIMIT'))
    report.status = 'ABORTED';
  return report;
}

export function printRecognitionTrial(report: TrialReport, write: (line: string) => void): void {
  const prefix = report.round ? 'T14K' : report.real ? 'T14J' : 'T14I';
  write(`${prefix} HOST LIMIT_MIB 1024 SWAP 禁用${report.real ? '' : ' 實機未驗證'}`);
  for (const { sample, pages } of recognitionPlan(report.round)) {
    write(`${prefix} PREVIEW ${sample} ${report.reviewed[sample] ?? 0}/${pages}`);
  }
  if (report.supplementedPages)
    write(`${prefix} 補上 CARD_PDF 第 1～${report.supplementedPages} 頁供累計比較`);
  for (const [index, call] of report.calls.entries()) {
    const effort = call.effort ?? '指定 `medium`，實際未確認';
    const usage = report.round
      ? `TOKENS_IN ${call.usage?.input_tokens ?? '未知'} CACHE_READ ${call.usage?.cache_read_input_tokens ?? '未知'} CACHE_WRITE ${call.usage?.cache_creation_input_tokens ?? '未知'} TOKENS_OUT ${call.usage?.output_tokens ?? '未知'}`
      : `TOKENS_IN_OUT ${call.usage ? `${call.usage.input_tokens ?? '未知'}/${call.usage.output_tokens ?? '未知'}` : '未知'}`;
    write(
      `${prefix} CALL ${index + 1} ${call.sample} PAGES ${call.pages.join(',')} ${call.status} MS ${call.durationMs} PEAK_KIB ${call.peakKiB ?? '未知'} ${usage} EFFORT ${effort}`,
    );
    if (report.real)
      write(
        `${prefix} RESOURCE ${index + 1} ELAPSED_MS ${call.resources?.elapsedMs ?? '未知'} CPU_MS ${call.resources?.cpuMs ?? '未知'} SWAP_KIB ${call.resources?.swapKiB ?? '未知'} MODEL_USAGE ${call.modelUsage === 'confirmed' ? recognitionModel : '未知'} EXTRA_USAGE ${call.extraUsage === 'active' ? '使用中' : call.extraUsage === 'inactive' ? '本次未使用' : '未知'}`,
      );
    for (const [label, score] of [
      ['本輪實測 ', call.roundScore],
      [report.round ? '累計 ' : '', call.score],
    ] as const) {
      if (!score) continue;
      const { missing, extra, duplicate, fields, pageEnds, bankContinuation, cardBoundaries } =
        score;
      const ratio = ({ correct, total }: { correct: number; total: number }) =>
        `${correct}/${total}`;
      write(
        `${prefix} ${label}SCORE ${call.sample} MERCHANT ${ratio(fields.merchant)} PAGE_END ${ratio(pageEnds)} B06 ${ratio(bankContinuation)} CARD_BOUNDARIES ${ratio(cardBoundaries)} MISSING ${missing} EXTRA ${extra} DUPLICATE ${duplicate}`,
      );
      write(
        `${prefix} ${label}FIELDS ${call.sample} DATE ${ratio(fields.date)} AMOUNT ${ratio(fields.amount)} CURRENCY ${ratio(fields.currency)} DIRECTION ${ratio(fields.direction)} ORDER ${ratio(fields.order)} POSITION ${ratio(fields.position)}`,
      );
      if (report.round && score === call.score)
        write(
          `${prefix} 商家累計錯誤 ${fields.merchant.incorrect}/${fullCardMerchantErrorLimit}，整份分母 1286`,
        );
    }
  }
  const { approvals, previews, outgoing, transfers } = report.residue;
  write(
    `${prefix} RESIDUE APPROVAL ${approvals} PREVIEW ${previews} OUTGOING ${outgoing} TRANSFER ${report.real ? '由啟動器回報' : transfers}`,
  );
  write(
    `${prefix} ${report.status} LAUNCHES ${report.calls.length} LOGIN_PHRASES ${report.loginPhrases}`,
  );
}

export async function runRecognitionCli(
  args: readonly string[],
  write: (line: string) => void,
): Promise<number> {
  const round =
    args.length === 3 && args[1] === '--round'
      ? args[2] === '1'
        ? 1
        : args[2] === '2'
          ? 2
          : undefined
      : undefined;
  if ((args.length !== 1 && !round) || args[0] !== '--stand-in') {
    write('T14I STAND_IN_REQUIRED');
    return 2;
  }
  if (round === 2) write('T14K 第 2 輪為獨立模擬，未核對第 1 輪紀錄。');
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    const report = await runRecognitionTrial({
      transport: createStandInTransport(),
      credentialExpiry: () => Date.now() + 30 * minute,
      signal: controller.signal,
      round,
    });
    printRecognitionTrial(report, write);
    return report.status === 'OK' ? 0 : 1;
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

if (require.main === module) {
  void runRecognitionCli(process.argv.slice(2), console.log).then(
    (code) => {
      process.exitCode = code;
    },
    () => {
      console.log('T14I STAGING_FAILED');
      process.exitCode = 1;
    },
  );
}
