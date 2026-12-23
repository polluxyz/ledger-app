/** 啟動有時限的離線解碼器，核對完整輸出後回收工作目錄。 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { AppException } from '../common/exceptions/app.exception';
import { isBusyFile, isImportStorageFault } from './import-staging-disk';

export const MAX_PAGE_PIXELS = (32 * 1024 * 1024) / 4;
const MAX_PAGES = 64;
const MAX_INPUT = 16 * 1024 * 1024;
export const MAX_OUTPUT = 64 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');
const PNG_END = Buffer.from('0000000049454e44ae426082', 'hex');

export interface DecodedImportPage {
  readonly index: number;
  readonly width: number;
  readonly height: number;
  readonly png: Buffer;
}

export interface DecodedImportFile {
  readonly pages: readonly DecodedImportPage[];
  readonly peakRssKiB: number;
  readonly pageDigests?: readonly string[];
}

export class ImportDecodeStorageError extends Error {}

function runWorker(
  input: Buffer,
  directory: string,
  timeout: number,
  pageProof: boolean,
  signal?: AbortSignal,
): Promise<string> {
  const builtEntry = join(__dirname, 'import-decode-worker.mjs');
  const entry = existsSync(builtEntry) ? builtEntry : join(__dirname, 'import-decode-worker.mts');
  const store = resolve(__dirname, '../../../../node_modules/.pnpm');
  return new Promise((resolveOutput, reject) => {
    signal?.throwIfAborted();
    const child = execFile(
      process.execPath,
      [
        '--permission',
        '--allow-addons',
        `--allow-fs-read=${entry}`,
        `--allow-fs-read=${store}`,
        ...['sharp', 'pdfjs-dist', '@napi-rs/canvas'].map(
          (name) => `--allow-fs-read=${resolve(__dirname, '../../node_modules', name)}`,
        ),
        `--allow-fs-write=${directory}`,
        '--max-old-space-size=128',
        '--disallow-code-generation-from-strings',
        entry,
        ...(pageProof ? ['--page-proof'] : []),
      ],
      {
        cwd: directory,
        env: { DISABLE_SYSTEM_FONTS_LOAD: '1' },
        shell: false,
        windowsHide: true,
        timeout,
        killSignal: 'SIGKILL',
        maxBuffer: 8192,
      },
      (error, stdout) => {
        signal?.removeEventListener('abort', abort);
        if (error?.code === 74 || isImportStorageFault(error))
          reject(new ImportDecodeStorageError('解碼工作檔寫入失敗'));
        else if (error) reject(new Error('解碼失敗'));
        else resolveOutput(stdout);
      },
    );
    const abort = () => child.kill('SIGKILL');
    signal?.addEventListener('abort', abort, { once: true });
    // 子程序拒絕輸入時可能提前關閉管線。由結束狀態判定成敗。
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(input);
  });
}

/** 副本已解碼為真彩色並重新編碼。保留壓縮像素及必要區塊的原始校驗值。 */
export function stripEncodedPngMetadata(png: Buffer): Buffer {
  if (
    png.length < 45 ||
    !png.subarray(0, 8).equals(PNG_SIGNATURE) ||
    png.readUInt32BE(8) !== 13 ||
    png.toString('ascii', 12, 16) !== 'IHDR' ||
    (png[25] !== 2 && png[25] !== 6)
  ) {
    throw new Error('輸出 PNG 標頭不符');
  }

  const retained = [png.subarray(0, 33)];
  let hasPixels = false;
  for (let start = 33; start <= png.length - 12;) {
    const end = start + 12 + png.readUInt32BE(start);
    if (end > png.length) break;
    const type = png.toString('latin1', start + 4, start + 8);
    if (type === 'IEND') {
      if (!hasPixels || end !== png.length || !png.subarray(start, end).equals(PNG_END)) break;
      retained.push(png.subarray(start, end));
      return Buffer.concat(retained);
    }
    if (type === 'IDAT') {
      hasPixels = true;
      retained.push(png.subarray(start, end));
    } else if (!/^[a-z][A-Za-z]{3}$/.test(type) || type === 'tRNS') {
      throw new Error('輸出 PNG 依賴額外區塊');
    }
    start = end;
  }
  throw new Error('輸出 PNG 結尾不符');
}

async function readPages(
  directory: string,
  count: number,
  checkRead: () => void,
  signal?: AbortSignal,
): Promise<DecodedImportPage[]> {
  checkRead();
  const files = await readdir(directory);
  if (files.length !== count) throw new Error('輸出頁數不符');
  const pages: DecodedImportPage[] = [];
  let size = 0;
  for (let index = 0; index < count; index += 1) {
    checkRead();
    const file = join(directory, `${index}.png`);
    const info = await lstat(file);
    size += info.size;
    if (!info.isFile() || info.size < 45 || size > MAX_OUTPUT) throw new Error('輸出大小不符');
    checkRead();
    const encoded = await readFile(file, { signal });
    checkRead();
    if (encoded.length !== info.size) throw new Error('輸出大小不符');
    const png = stripEncodedPngMetadata(encoded);
    const width = png.readUInt32BE(16);
    const height = png.readUInt32BE(20);
    if (width < 1 || height < 1 || width * height > MAX_PAGE_PIXELS) throw new Error('尺寸超限');
    pages.push({ index, width, height, png });
  }
  return pages;
}

/** 檔案類型、頁數及頁序均由實際位元組決定。 */
export async function decodeImportFile(
  input: unknown,
  timeout = 30_000,
  workRoot = tmpdir(),
  pageProof = false,
  signal?: AbortSignal,
  verifyWork?: () => void,
  staging?: {
    expiresAt: number;
    fileId?: string;
    checkAccess: () => void;
    deferCleanup: (name: string) => Promise<void>;
  },
): Promise<DecodedImportFile | undefined> {
  if (!Buffer.isBuffer(input) || input.length === 0 || input.length > MAX_INPUT) return;
  const bytes = Buffer.from(input);
  const checkRead = () => {
    signal?.throwIfAborted();
    staging?.checkAccess();
    verifyWork?.();
  };
  checkRead();
  const prefix = staging
    ? `ledger-import-${staging.expiresAt}-${staging.fileId ? `${staging.fileId}-` : ''}`
    : 'ledger-import-';
  const directory = await mkdtemp(join(workRoot, prefix));
  const cleanup = async (): Promise<void> => {
    verifyWork?.();
    try {
      await rm(directory, { recursive: true, force: true });
    } catch (error) {
      if (!staging || !isBusyFile(error)) throw new ImportDecodeStorageError('解碼目錄清除失敗');
      await staging.deferCleanup(basename(directory));
    }
  };
  try {
    checkRead();
    const result = JSON.parse(await runWorker(bytes, directory, timeout, pageProof, signal)) as {
      pageCount?: unknown;
      peakRssKiB?: unknown;
      pageDigests?: unknown;
    };
    const { pageCount, peakRssKiB, pageDigests } = result;
    if (
      typeof pageCount !== 'number' ||
      !Number.isSafeInteger(pageCount) ||
      pageCount < 1 ||
      pageCount > MAX_PAGES ||
      typeof peakRssKiB !== 'number' ||
      !Number.isSafeInteger(peakRssKiB) ||
      peakRssKiB < 0
    )
      return;
    checkRead();
    if (
      pageProof &&
      (!Array.isArray(pageDigests) ||
        pageDigests.length !== pageCount ||
        pageDigests.some(
          (digest: unknown) => typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest),
        ))
    )
      return;
    return {
      // 上傳驗證只用子程序確認過的逐頁摘要，不必把像素讀進 API 程序。
      pages: pageProof ? [] : await readPages(directory, pageCount, checkRead, signal),
      peakRssKiB,
      ...(pageProof ? { pageDigests: pageDigests as string[] } : {}),
    };
  } catch (error) {
    if (
      error instanceof AppException ||
      error instanceof ImportDecodeStorageError ||
      isImportStorageFault(error)
    )
      throw error;
    return undefined;
  } finally {
    await cleanup();
  }
}
