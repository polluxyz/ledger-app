/** 將安全解碼的 RGB 像素重製成可顯示的 BMP。 */

export interface DecodedImportPage {
  readonly index: number;
  readonly width: number;
  readonly height: number;
  readonly rgb: Buffer;
}

/** 座標以左上角為原點，右界和下界不包含在內。 */
export interface RedactionRectangle {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

// 限制離線核心的配置量。正式上傳限制仍需依主機實測決定。
const MAX_RGB_BYTES = 32 * 1024 * 1024;
const MAX_PAGES = 64;
const BMP_HEADER_SIZE = 54;

function isDecodedPage(value: unknown, index: number): value is DecodedImportPage {
  if (typeof value !== 'object' || value === null) return false;
  const page = value as Partial<DecodedImportPage>;
  const { width, height, rgb } = page;
  return (
    page.index === index &&
    typeof width === 'number' &&
    Number.isSafeInteger(width) &&
    width > 0 &&
    typeof height === 'number' &&
    Number.isSafeInteger(height) &&
    height > 0 &&
    Buffer.isBuffer(rgb) &&
    rgb.length === width * height * 3 &&
    rgb.length <= MAX_RGB_BYTES
  );
}

/** 頁數來自可信解碼器。完整性或格式無法確認時拒絕整份文件。 */
export function snapshotDecodedPages(decoded: unknown): readonly DecodedImportPage[] | undefined {
  if (typeof decoded !== 'object' || decoded === null) return;
  const { pageCount, pages } = decoded as { pageCount?: unknown; pages?: unknown };
  if (
    !Array.isArray(pages) ||
    pageCount !== pages.length ||
    pages.length < 1 ||
    pages.length > MAX_PAGES
  ) {
    return;
  }

  const snapshot: DecodedImportPage[] = [];
  let totalBytes = 0;
  for (const [index, page] of (pages as unknown[]).entries()) {
    if (!isDecodedPage(page, index)) return;
    const { width, height, rgb } = page;
    totalBytes += rgb.length;
    if (totalBytes > MAX_RGB_BYTES) return;
    snapshot.push({ index, width, height, rgb: Buffer.from(rgb) });
  }
  return snapshot;
}

/** 僅接受完整落在頁面內的整數框。無效的框不得截斷或四捨五入。 */
export function snapshotRectangles(
  page: DecodedImportPage,
  rectangles: readonly RedactionRectangle[],
): readonly RedactionRectangle[] | undefined {
  if (!Array.isArray(rectangles)) return;
  const snapshot: RedactionRectangle[] = [];
  for (const rectangle of rectangles as readonly RedactionRectangle[]) {
    if (!rectangle) return;
    const { left, top, right, bottom } = rectangle;
    if (
      ![left, top, right, bottom].every(Number.isSafeInteger) ||
      left < 0 ||
      top < 0 ||
      right > page.width ||
      bottom > page.height ||
      left >= right ||
      top >= bottom
    )
      return;
    snapshot.push({ left, top, right, bottom });
  }
  return snapshot;
}

/** 只寫入新標頭和新像素資料，原文件及附加資料不進入 BMP。 */
export function renderImportPage(
  page: DecodedImportPage,
  rectangles: readonly RedactionRectangle[],
): Buffer {
  const { width, height, rgb } = page;
  const rowBytes = Math.ceil((width * 3) / 4) * 4;
  const bitmap = Buffer.alloc(BMP_HEADER_SIZE + rowBytes * height);
  bitmap.write('BM');
  bitmap.writeUInt32LE(bitmap.length, 2);
  bitmap.writeUInt32LE(BMP_HEADER_SIZE, 10);
  bitmap.writeUInt32LE(40, 14);
  bitmap.writeInt32LE(width, 18);
  bitmap.writeInt32LE(-height, 22);
  bitmap.writeUInt16LE(1, 26);
  bitmap.writeUInt16LE(24, 28);
  bitmap.writeUInt32LE(rowBytes * height, 34);

  // BMP 以藍、綠、紅的順序寫入，並以負高度維持左上原點。
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const source = (y * width + x) * 3;
      const target = BMP_HEADER_SIZE + y * rowBytes + x * 3;
      bitmap[target] = rgb.readUInt8(source + 2);
      bitmap[target + 1] = rgb.readUInt8(source + 1);
      bitmap[target + 2] = rgb.readUInt8(source);
    }
  }
  for (const { left, top, right, bottom } of rectangles) {
    for (let y = top; y < bottom; y += 1) {
      const rowStart = BMP_HEADER_SIZE + y * rowBytes;
      bitmap.fill(0, rowStart + left * 3, rowStart + right * 3);
    }
  }
  return bitmap;
}
