/** 離線解碼入口。只處理標準輸入，逐頁寫入新 PNG。 */
import { writeFile } from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import net from 'node:net';
import tls from 'node:tls';
import dgram from 'node:dgram';
import dns from 'node:dns';
import type { Canvas, SKRSContext2D } from '@napi-rs/canvas';

const MAX_PIXELS = (32 * 1024 * 1024) / 4;
const MAX_INPUT = 16 * 1024 * 1024;
const MAX_PAGES = 64;
const MAX_OUTPUT = 64 * 1024 * 1024;
const require = createRequire(import.meta.url);

function denyNetwork(): never {
  throw new Error('禁止連網');
}

// Node 24 的權限模式不攔網路。先封鎖 JavaScript 的連線入口，再載入解碼器。
net.Socket.prototype.connect = denyNetwork;
net.Server.prototype.listen = denyNetwork;
tls.connect = denyNetwork;
dgram.createSocket = denyNetwork;
Object.defineProperty(dns, 'lookup', { value: denyNetwork });
dns.promises.lookup = denyNetwork;
globalThis.fetch = denyNetwork;
syncBuiltinESMExports();

function checkSize(width: number, height: number): void {
  if (
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    width < 1 ||
    height < 1 ||
    width > 8192 ||
    height > 8192 ||
    width * height > MAX_PIXELS
  )
    throw new Error('尺寸超限');
}

async function readInput(): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_INPUT) throw new Error('檔案超限');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

type SavePage = (index: number, png: Buffer) => Promise<void>;
type CanvasSurface = { canvas: Canvas; context: SKRSContext2D };

async function decodePdf(input: Buffer, save: SavePage): Promise<number> {
  const { createCanvas } = await import('@napi-rs/canvas');
  const { getDocument, AnnotationMode, VerbosityLevel } =
    await import('pdfjs-dist/legacy/build/pdf.mjs');

  // 合計主畫布與 PDF.js 暫用畫布的像素。清除快取後才處理下一頁。
  class BoundedCanvasFactory {
    private readonly sizes = new Map<CanvasSurface, number>();

    create(width: number, height: number, opaque = false): CanvasSurface {
      this.checkBudget(width, height);
      const canvas = createCanvas(width, height);
      const surface = { canvas, context: canvas.getContext('2d', { alpha: !opaque }) };
      this.sizes.set(surface, width * height);
      return surface;
    }

    reset(surface: CanvasSurface, width: number, height: number): void {
      this.checkBudget(width, height, this.sizes.get(surface));
      surface.canvas.width = width;
      surface.canvas.height = height;
      this.sizes.set(surface, width * height);
    }

    destroy(surface: CanvasSurface): void {
      surface.canvas.width = 0;
      surface.canvas.height = 0;
      this.sizes.delete(surface);
    }

    getNoAlphaContext(canvas: Canvas): SKRSContext2D {
      return canvas.getContext('2d', { alpha: false });
    }

    private checkBudget(width: number, height: number, previous = 0): void {
      checkSize(width, height);
      const used = [...this.sizes.values()].reduce((sum, pixels) => sum + pixels, 0);
      if (used - previous + width * height > MAX_PIXELS) throw new Error('畫布超限');
    }
  }

  const root = dirname(require.resolve('pdfjs-dist/package.json')).replaceAll('\\', '/');
  // PDF.js 可能修補頁樹或略過損壞內容後回傳結果。遇到警告仍拒絕整份檔案。
  let hadWarning = false;
  console.log = () => {
    hadWarning = true;
  };
  console.warn = () => {
    hadWarning = true;
  };
  // 只載入套件內的字型與對照表。文件不提供位置。
  const task = getDocument({
    data: Uint8Array.from(input),
    stopAtErrors: true,
    verbosity: VerbosityLevel.WARNINGS,
    enableXfa: false,
    useSystemFonts: false,
    useWorkerFetch: false,
    useWasm: false,
    maxImageSize: MAX_PIXELS,
    canvasMaxAreaInBytes: 32 * 1024 * 1024,
    CanvasFactory: BoundedCanvasFactory,
    standardFontDataUrl: `${root}/standard_fonts/`,
    cMapUrl: `${root}/cmaps/`,
  });
  try {
    const document = await task.promise;
    if ((await document.getPermissions()) !== null) throw new Error('加密文件');
    if (
      !Number.isSafeInteger(document.numPages) ||
      document.numPages < 1 ||
      document.numPages > MAX_PAGES
    ) {
      throw new Error('頁數超限');
    }
    const factory = document.canvasFactory as BoundedCanvasFactory;
    for (let index = 0; index < document.numPages; index += 1) {
      const page = await document.getPage(index + 1);
      // 停用註解繪製會露出註解遮住的內容。無法保留外觀時拒絕整份文件。
      if ((await page.getAnnotations({ intent: 'any' })).length > 0) {
        throw new Error('無法安全重製 PDF 註解');
      }
      const viewport = page.getViewport({ scale: 1 });
      const surface = factory.create(Math.ceil(viewport.width), Math.ceil(viewport.height), true);
      try {
        await page.render({
          // PDF.js 的型別採瀏覽器畫布。此處使用套件支援的 Node 畫布。
          canvas: surface.canvas as unknown as HTMLCanvasElement,
          viewport,
          background: '#ffffff',
          annotationMode: AnnotationMode.DISABLE,
        }).promise;
        await save(index, surface.canvas.toBuffer('image/png'));
      } finally {
        factory.destroy(surface);
        page.cleanup();
      }
      await document.cleanup();
      if (hadWarning) throw new Error('PDF 無法完整解碼');
    }
    return document.numPages;
  } finally {
    await task.destroy();
  }
}

async function decodeImage(input: Buffer, save: SavePage): Promise<number> {
  const { default: sharp } = await import('sharp');
  sharp.cache(false);
  sharp.concurrency(1);
  const image = sharp(input, { limitInputPixels: MAX_PIXELS, failOn: 'warning' });
  const metadata = await image.metadata();
  const { width, height, pages, format } = metadata;
  if ((format !== 'png' && format !== 'jpeg') || (pages ?? 1) !== 1) {
    throw new Error('圖片格式不符');
  }
  checkSize(width, height);
  if (metadata.depth === 'ushort' && width * height * 8 > 32 * 1024 * 1024) {
    throw new Error('高色深圖片超限');
  }
  await save(
    0,
    await image
      .autoOrient()
      .flatten({ background: '#ffffff' })
      .toColourspace('srgb')
      .png()
      .toBuffer(),
  );
  return 1;
}

async function run(): Promise<void> {
  const input = await readInput();
  let written = 0;
  const save: SavePage = async (index, png) => {
    written += png.length;
    if (written > MAX_OUTPUT) throw new Error('輸出超限');
    await writeFile(join(process.cwd(), `${index}.png`), png, { flag: 'wx', mode: 0o600 });
  };

  let pageCount: number;
  if (input.subarray(0, 5).toString('ascii') === '%PDF-') {
    if (!/%%EOF\s*$/.test(input.subarray(-1024).toString('latin1'))) throw new Error('PDF 截斷');
    pageCount = await decodePdf(input, save);
  } else if (input.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
    // sharp 可能只讀 APNG 的預設圖。讀取區塊標頭以拒絕動畫與截斷。
    let end = 8;
    while (end <= input.length - 12) {
      const length = input.readUInt32BE(end);
      const type = input.toString('ascii', end + 4, end + 8);
      end += 12 + length;
      if (type === 'acTL' || type === 'fcTL' || type === 'fdAT') throw new Error('動畫圖片');
      if (type === 'IEND') {
        if (length !== 0 || end !== input.length) throw new Error('PNG 結尾不符');
        break;
      }
    }
    if (end !== input.length || input.toString('ascii', end - 8, end - 4) !== 'IEND') {
      throw new Error('PNG 截斷');
    }
    pageCount = await decodeImage(input, save);
  } else if (input[0] === 255 && input[1] === 216 && input.at(-2) === 255 && input.at(-1) === 217) {
    pageCount = await decodeImage(input, save);
  } else {
    throw new Error('格式不符');
  }
  process.stdout.write(JSON.stringify({ pageCount, peakRssKiB: process.resourceUsage().maxRSS }));
}

// 錯誤細節及原始檔內容不離開解碼器。
run().catch(() => {
  process.exitCode = 1;
});
