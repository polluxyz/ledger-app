/** 逐頁重製框選遮蔽後的 PNG。 */
import sharp from 'sharp';
import { MAX_PAGE_PIXELS, stripEncodedPngMetadata } from './import-decode';
import type { DecodedImportPage } from './import-decode';

/** 座標以左上角為原點，右界和下界不包含在內。 */
export interface RedactionRectangle {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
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

/** 只解開目前要遮蔽的頁面，框內原始像素會被覆寫。 */
export async function renderImportPage(
  page: DecodedImportPage,
  rectangles: readonly RedactionRectangle[],
): Promise<Buffer> {
  if (rectangles.length === 0) return Buffer.from(page.png);
  const { width, height } = page;
  const { data, info } = await sharp(page.png, { limitInputPixels: MAX_PAGE_PIXELS })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  if (width !== info.width || height !== info.height || info.channels !== 3) {
    throw new Error('頁面像素不符');
  }
  for (const { left, top, right, bottom } of rectangles) {
    for (let y = top; y < bottom; y += 1) {
      const rowStart = y * width * 3;
      data.fill(0, rowStart + left * 3, rowStart + right * 3);
    }
  }
  const encoded = await sharp(data, { raw: { width, height, channels: 3 } })
    .png()
    .toBuffer();
  return stripEncodedPngMetadata(encoded);
}
