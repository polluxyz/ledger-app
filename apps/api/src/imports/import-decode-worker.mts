/** 離線解碼入口。只處理標準輸入，逐頁寫入新 PNG。 */
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import net from 'node:net';
import tls from 'node:tls';
import dgram from 'node:dgram';
import dns from 'node:dns';
import type { Canvas, SKRSContext2D } from '@napi-rs/canvas';
import type { PDFPageProxy } from 'pdfjs-dist';
import type { OperationsFilter, PDFOperatorList } from 'pdfjs-dist/types/src/display/api.js';
import type { OptionalContentConfig } from 'pdfjs-dist/types/src/display/optional_content_config.js';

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

type SavePage = (index: number, png: Buffer, textProof?: string) => Promise<void>;
const includePageProof = process.argv.includes('--page-proof');
type CanvasSurface = { canvas: Canvas; context: SKRSContext2D };

type PdfJs = typeof import('pdfjs-dist');
type PdfRect = [number, number, number, number];

// getAnnotations 的公開回傳值未區分各註解的型別。此處只使用外觀欄位。
interface PdfAnnotation {
  id: string;
  subtype: string;
  annotationFlags: number;
  rect: PdfRect | null;
  hasAppearance: boolean;
  noRotate: boolean;
  rotation: number;
  oc?: unknown;
  fieldType?: string;
  quadPoints?: Float32Array | null;
  borderColor: Uint8ClampedArray | null;
  borderStyle: {
    width: number;
    style: number;
    horizontalCornerRadius: number;
    verticalCornerRadius: number;
  };
}

interface LinkBorder {
  rect: PdfRect;
  width: number;
  color: Uint8ClampedArray;
  underline: boolean;
}

const SCREEN_HIDDEN = 0x01 | 0x02 | 0x20; // Invisible、Hidden、NoView

const DIRECT_APPEARANCE_OR_STREAM_NAMES = new Set(['AP', 'ObjStm', 'XRef', 'XRefStm']);
const COMPRESSED_OBJECT_KEYS = new Set(['W', 'First', 'N']);
const MAX_CHECKED_NAME_LENGTH = Math.max(
  ...Array.from(
    [...DIRECT_APPEARANCE_OR_STREAM_NAMES, ...COMPRESSED_OBJECT_KEYS],
    (name) => name.length,
  ),
);
const PDF_NAME_DELIMITERS = '\0\t\n\f\r ()<>[]{}/%';

function hexDigit(byte: number | undefined): number {
  if (byte === undefined) return -1;
  if (byte >= 0x30 && byte <= 0x39) return byte - 0x30;
  const lowercase = byte | 0x20;
  return lowercase >= 0x61 && lowercase <= 0x66 ? lowercase - 0x61 + 10 : -1;
}

function hasPossibleAppearanceDeclaration(input: Buffer): boolean {
  // 全檔的保守否決檢查。逐一檢查斜線後的短名稱，不跳過字串、註解或資料流。
  // W 也用於字型與邊框。即使省略 Type，PDF.js 也需要交叉參照流的 W，
  // 以及物件流的 First 和 N，才能找到壓縮物件。三個名稱同時出現才保守否決。
  const seenCompressedObjectKeys = new Set<string>();
  for (let offset = 0; offset < input.length; offset += 1) {
    if (input[offset] !== 0x2f) continue;
    let name = '';
    for (let index = offset + 1; name.length <= MAX_CHECKED_NAME_LENGTH; index += 1) {
      const byte = input[index];
      if (byte === undefined || PDF_NAME_DELIMITERS.includes(String.fromCharCode(byte))) {
        if (DIRECT_APPEARANCE_OR_STREAM_NAMES.has(name)) return true;
        if (COMPRESSED_OBJECT_KEYS.has(name)) {
          seenCompressedObjectKeys.add(name);
          if (seenCompressedObjectKeys.size === COMPRESSED_OBJECT_KEYS.size) return true;
        }
        break;
      }
      if (byte !== 0x23) {
        name += String.fromCharCode(byte);
        continue;
      }
      const high = hexDigit(input[index + 1]);
      const low = hexDigit(input[index + 2]);
      if (high < 0 || low < 0) break;
      name += String.fromCharCode(high * 16 + low);
      index += 2;
    }
  }
  return false;
}

function filterAnnotations(
  ops: PdfJs['OPS'],
  include: (id: string | undefined) => boolean,
): OperationsFilter {
  let id: string | undefined;
  return (position, list) => {
    const op = list.fnArray[position];
    if (op === ops.beginAnnotation) {
      const value: unknown = list.argsArray[position]?.[0];
      if (typeof value !== 'string') throw new Error('註解指令不符');
      id = value;
    }
    const allowed = include(id);
    if (op === ops.endAnnotation) id = undefined;
    return allowed;
  };
}

function getLinkBorder(annotation: PdfAnnotation, rect: PdfRect): LinkBorder | undefined {
  const { width, style, horizontalCornerRadius, verticalCornerRadius } = annotation.borderStyle;
  const { borderColor, quadPoints, rotation } = annotation;
  if (width === 0 || borderColor === null) return;
  // 網頁層的複雜框線含裁切或樣式規則。試做只重製可精確定位的框線。
  if (
    !Number.isFinite(width) ||
    width < 0 ||
    width * 2 > Math.min(rect[2] - rect[0], rect[3] - rect[1]) ||
    rotation !== 0 ||
    (style !== 1 && style !== 5) || // Solid、Underline
    horizontalCornerRadius !== 0 ||
    verticalCornerRadius !== 0 ||
    quadPoints
  ) {
    throw new Error('無法重製 PDF 連結邊框');
  }
  return { rect, width, color: borderColor, underline: style === 5 };
}

function paintLinkBorder(context: SKRSContext2D, border: LinkBorder): void {
  const {
    rect: [left, bottom, right, top],
    width,
    color,
    underline,
  } = border;
  context.fillStyle = `rgb(${[...color].join(',')})`;
  context.fillRect(left, bottom, right - left, width);
  if (underline) return;
  context.fillRect(left, top - width, right - left, width);
  context.fillRect(left, bottom + width, width, top - bottom - 2 * width);
  context.fillRect(right - width, bottom + width, width, top - bottom - 2 * width);
}

function inspectAnnotationOperations(
  list: PDFOperatorList,
  required: ReadonlyMap<string, PdfRect>,
  hidden: ReadonlySet<string>,
  ops: PdfJs['OPS'],
): void {
  const verified = new Set<string>();
  let id: string | undefined;
  for (const [index, operation] of list.fnArray.entries()) {
    const args = list.argsArray[index] as unknown[] | undefined;
    if (operation === ops.beginAnnotation) {
      const [annotationId, , transform, matrix] = args ?? [];
      if (id !== undefined || typeof annotationId !== 'string') throw new Error('註解指令不符');
      id = annotationId;
      if (hidden.has(id)) continue;
      if (!required.has(id) || verified.has(id)) throw new Error('註解外觀不符');
      for (const values of [transform, matrix]) {
        if (
          !Array.isArray(values) ||
          values.length !== 6 ||
          !values.every(Number.isFinite) ||
          values[0] * values[3] - values[1] * values[2] === 0
        ) {
          throw new Error('註解外觀座標不符');
        }
      }
    } else if (operation === ops.endAnnotation) {
      if (id === undefined) throw new Error('註解指令不符');
      if (required.has(id)) verified.add(id);
      id = undefined;
    }
  }
  if (id !== undefined || verified.size !== required.size) throw new Error('缺少註解外觀');
}

async function prepareAnnotations(
  page: PDFPageProxy,
  optionalContent: OptionalContentConfig,
  { OPS, AnnotationMode }: PdfJs,
  checkMissingLinkAppearance: () => void,
): Promise<{ borders: LinkBorder[]; hidden: Set<string>; required: Map<string, PdfRect> }> {
  const annotations = (await page.getAnnotations({ intent: 'any' })) as PdfAnnotation[];
  const required = new Map<string, PdfRect>();
  const hidden = new Set<string>();
  const borders: LinkBorder[] = [];
  for (const annotation of annotations) {
    const { id, subtype, annotationFlags, rect, hasAppearance, oc } = annotation;
    if (
      subtype === 'Popup' ||
      (annotationFlags & SCREEN_HIDDEN) !== 0 ||
      (oc !== undefined && !optionalContent.isVisible(oc))
    ) {
      hidden.add(id);
      continue;
    }
    if (!rect || !rect.every(Number.isFinite) || rect[0] >= rect[2] || rect[1] >= rect[3]) {
      throw new Error('註解範圍不符');
    }
    // PDF.js 會替缺少來源外觀的圖形生成指令。以指令存在判斷會放行補畫的遮罩。
    // 無外觀的連結由頁面內容及連結邊框構成。其餘缺少來源外觀時拒收。
    let border: LinkBorder | undefined;
    if (subtype === 'Link') {
      if (!hasAppearance) checkMissingLinkAppearance();
      border = getLinkBorder(annotation, rect);
      if (!hasAppearance && !border) continue;
    }
    if (annotation.noRotate && page.rotate !== 0) throw new Error('無法重製不隨頁面旋轉的註解');
    if (border) borders.push(border);
    if (subtype === 'Link' && !hasAppearance) continue;
    if (!hasAppearance || (subtype === 'Widget' && annotation.fieldType !== 'Sig')) {
      throw new Error('無法確認 PDF 註解外觀');
    }
    required.set(id, rect);
  }
  if (annotations.length > 0) {
    const list = await page.getOperatorList({
      intent: 'display',
      annotationMode: AnnotationMode.ENABLE,
    });
    inspectAnnotationOperations(list, required, hidden, OPS);
  }
  return { borders, hidden, required };
}

async function decodePdf(input: Buffer, save: SavePage): Promise<number> {
  const { createCanvas } = await import('@napi-rs/canvas');
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const { getDocument, AnnotationMode, OPS, VerbosityLevel } = pdfjs;
  let possibleAppearanceDeclaration: boolean | undefined;
  const checkMissingLinkAppearance = (): void => {
    // 一份文件只需掃描一次，且只在 PDF.js 無法提供可見連結外觀時掃描。
    possibleAppearanceDeclaration ??= hasPossibleAppearanceDeclaration(input);
    if (possibleAppearanceDeclaration) throw new Error('無法排除 PDF 連結外觀遺失');
  };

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

    hasPaint(surface: CanvasSurface): boolean {
      const { width, height } = surface.canvas;
      this.checkBudget(width, 1);
      for (let y = 0; y < height; y += 1) {
        const { data } = surface.context.getImageData(0, y, width, 1);
        for (let offset = 3; offset < data.length; offset += 4) {
          if (data[offset] !== 0) return true;
        }
      }
      return false;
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
    const optionalContentConfigPromise = document.getOptionalContentConfig({ intent: 'display' });
    const optionalContent = await optionalContentConfigPromise;
    for (let index = 0; index < document.numPages; index += 1) {
      const page = await document.getPage(index + 1);
      const viewport = page.getViewport({ scale: 1 });
      const { borders, hidden, required } = await prepareAnnotations(
        page,
        optionalContent,
        pdfjs,
        checkMissingLinkAppearance,
      );
      if (hadWarning) throw new Error('PDF 無法完整解碼');
      const width = Math.ceil(viewport.width);
      const height = Math.ceil(viewport.height);
      checkSize(width, height);
      const renderOptions = {
        viewport,
        intent: 'display',
        annotationMode: AnnotationMode.ENABLE,
        optionalContentConfigPromise,
      };
      // 在透明畫布確認來源外觀確實留下像素。純裁切或透明的繪圖指令可能無聲失敗。
      // 驗證畫布不進入輸出。正式渲染仍由 PDF.js 將外觀與底頁一起合成。
      for (const [id, rect] of required) {
        const [x1, y1] = viewport.convertToViewportPoint(rect[0], rect[1]) as [number, number];
        const [x2, y2] = viewport.convertToViewportPoint(rect[2], rect[3]) as [number, number];
        const left = Math.max(0, Math.floor(Math.min(x1, x2)));
        const top = Math.max(0, Math.floor(Math.min(y1, y2)));
        const right = Math.min(width, Math.ceil(Math.max(x1, x2)));
        const bottom = Math.min(height, Math.ceil(Math.max(y1, y2)));
        if (left >= right || top >= bottom) continue;
        const probe = factory.create(right - left, bottom - top);
        try {
          await page.render({
            ...renderOptions,
            canvas: null,
            canvasContext: probe.context as unknown as CanvasRenderingContext2D,
            transform: [1, 0, 0, 1, -left, -top],
            background: '#00000000',
            operationsFilter: filterAnnotations(OPS, (annotationId) => annotationId === id),
          }).promise;
          if (hadWarning || !factory.hasPaint(probe)) throw new Error('註解未留下可見像素');
        } finally {
          factory.destroy(probe);
        }
      }
      const surface = factory.create(width, height, true);
      try {
        await page.render({
          ...renderOptions,
          // PDF.js 的型別採瀏覽器畫布。此處使用套件支援的 Node 畫布。
          canvas: surface.canvas as unknown as HTMLCanvasElement,
          background: '#ffffff',
          // Popup 的內容只屬於互動層。即使檔案附上外觀也不把它畫進圖中。
          operationsFilter:
            hidden.size === 0
              ? undefined
              : filterAnnotations(OPS, (id) => id === undefined || !hidden.has(id)),
        }).promise;
        // PDF.js 的連結邊框屬於 HTML 層。只畫色塊，不建立可點的元素。
        const [a, b, c, d, e, f] = viewport.transform as [
          number,
          number,
          number,
          number,
          number,
          number,
        ];
        surface.context.setTransform(a, b, c, d, e, f);
        for (const border of borders) paintLinkBorder(surface.context, border);
        // 補件比對同時涵蓋像素及 PDF 可擷取的文字。只有摘要可以離開解碼程序。
        const textProof = includePageProof
          ? JSON.stringify(
              (await page.getTextContent()).items.flatMap((item) => {
                if (!('str' in item)) return [];
                const { str, transform, width, height, dir, hasEOL } = item;
                return [{ str, transform, width, height, dir, hasEOL }];
              }),
            )
          : undefined;
        await save(index, surface.canvas.toBuffer('image/png'), textProof);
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
  const pageDigests: string[] = [];
  const save: SavePage = async (index, png, textProof) => {
    written += png.length;
    if (written > MAX_OUTPUT) throw new Error('輸出超限');
    try {
      await writeFile(join(process.cwd(), `${index}.png`), png, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      // 出口碼 74 只代表工作檔寫入失敗。父程序不接收檔案細節。
      process.exitCode = 74;
      throw error;
    }
    if (includePageProof) {
      pageDigests[index] = createHash('sha256')
        .update(png)
        .update('\0')
        .update(textProof ?? '')
        .digest('hex');
    }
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
  process.stdout.write(
    JSON.stringify({
      pageCount,
      peakRssKiB: process.resourceUsage().maxRSS,
      ...(includePageProof ? { pageDigests } : {}),
    }),
  );
}

// 錯誤細節及原始檔內容不離開解碼器。
run().catch(() => {
  process.exitCode ??= 1;
});
