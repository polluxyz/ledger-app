/** 檢查補量前後的像素、PNG 區塊與實際額度。 */
import { crc32 } from 'node:zlib';
import sharp from 'sharp';
import { documentUploadLimit, modelInputBytes, prepareDocumentUpload } from './upload-gate-budget';
import type { SerializedModelInput } from './upload-gate-budget';
import * as protocol from './upload-gate-protocol';

interface TestPage {
  page: number;
  png: Buffer;
}

const systemPrompt = '照原圖辨識。'.repeat(70);
const jsonSchema = JSON.stringify({ type: 'object', description: '回應格式'.repeat(43) });

function serialize(pages: readonly TestPage[]): SerializedModelInput {
  return {
    systemPrompt,
    jsonSchema,
    input:
      JSON.stringify(pages.map(({ page, png }) => ({ page, data: png.toString('base64') }))) + '\n',
  };
}

function image(width: number, height: number): Promise<Buffer> {
  return sharp({ create: { width, height, channels: 3, background: '#123456' } })
    .png()
    .toBuffer();
}

// 用專案既有的影像解碼套件比對像素，並逐位元組檢查插入的區塊。
describe('文件上傳額度的 PNG 補量', () => {
  it('僅在 IEND 前插入最小的 paDd 區塊，原始像素和尺寸相同', async () => {
    const png = await image(52, 52);
    const source = [{ page: 1, png }];
    const result = prepareDocumentUpload(source, serialize);
    const fixed = result.pages[0]?.png;
    if (!fixed) throw new Error('FIXTURE_NO_IMAGE');

    const end = png.length - 12;
    const chunk = fixed.subarray(end, fixed.length - 12);
    expect(fixed.subarray(0, end).equals(png.subarray(0, end))).toBe(true);
    expect(fixed.subarray(-12).equals(png.subarray(-12))).toBe(true);
    expect(chunk.toString('ascii', 4, 8)).toBe('paDd');
    expect(chunk.readUInt32BE(0)).toBe(chunk.length - 12);
    expect(chunk.subarray(8, -4).every((value) => value === 0)).toBe(true);
    expect(chunk.readUInt32BE(chunk.length - 4)).toBe(crc32(chunk.subarray(4, -4)));

    const before = await sharp(png).raw().toBuffer({ resolveWithObject: true });
    const after = await sharp(fixed).raw().toBuffer({ resolveWithObject: true });
    expect(after.info).toEqual(before.info);
    expect(after.data.equals(before.data)).toBe(true);
    expect(source[0]?.png).toBe(png);

    const totalChars = fixed.toString('base64').length;
    expect(result.limitBytes).toBe(Math.ceil((modelInputBytes(result.serialized) + 32768) * 1.25));
    expect(result.limitBytes).toBeLessThanOrEqual(Math.floor(totalChars * 1.7));
    const shorter = fixed.subarray(0, -1);
    expect(() =>
      documentUploadLimit(
        serialize([{ page: 1, png: shorter }]),
        shorter.toString('base64').length,
      ),
    ).toThrow('UPLOAD_GATE_BUDGET');
  });

  it('不足時只補最後一頁，額度已足夠時沿用這組圖片', async () => {
    const png = await image(32, 32);
    const pages = [1, 2, 3, 4].map((page) => ({ page, png }));
    const first = prepareDocumentUpload(pages, serialize);
    expect(first.pages.slice(0, -1)).toEqual(pages.slice(0, -1));
    expect(first.pages[3]?.png).not.toBe(png);
    for (let index = 0; index < 3; index += 1) expect(first.pages[index]).toBe(pages[index]);
    const second = prepareDocumentUpload(first.pages, serialize);
    expect(second.pages).toBe(first.pages);
    expect(second.limitBytes).toBe(first.limitBytes);
  });

  it('拒絕空輸入、非 PNG、缺少像素或結尾、CRC 錯誤及結尾後多餘資料', async () => {
    const png = await image(32, 32);
    expect(() => prepareDocumentUpload([], serialize)).toThrow('UPLOAD_GATE_PNG');
    const invalids = [
      Buffer.from('not a PNG'),
      png.subarray(0, -1),
      Buffer.concat([png, Buffer.from([0])]),
      Buffer.concat([png.subarray(0, 33), png.subarray(-12)]),
      Buffer.from(png).fill(png[30] === 0 ? 1 : 0, 30, 31),
    ];
    for (const invalid of invalids) {
      expect(() => prepareDocumentUpload([{ page: 1, png: invalid }], serialize)).toThrow(
        'UPLOAD_GATE_PNG',
      );
    }
  });

  it('差 1 組 Base64 時，若最小 PNG 區塊使額度超過絕對上限便明確拒絕', async () => {
    const png = await image(32, 32);
    const prepared = prepareDocumentUpload([{ page: 1, png }], serialize);
    const fixed = prepared.pages[0]?.png;
    if (!fixed) throw new Error('FIXTURE_NO_IMAGE');

    // 用小圖和較低的上限重現最小區塊跨界，避免配置數百 MiB。
    const chunkOffset = png.length - 12;
    const shortened = Buffer.concat([fixed.subarray(0, -19), fixed.subarray(-16)]);
    const checksum = shortened.length - 16;
    shortened.writeUInt32BE(checksum - (chunkOffset + 8), chunkOffset);
    shortened.writeUInt32BE(crc32(shortened.subarray(chunkOffset + 4, checksum)), checksum);
    const cap = jest.replaceProperty(protocol, 'MAX_GRANT_BYTES', prepared.limitBytes);
    try {
      expect(() => prepareDocumentUpload([{ page: 1, png: shortened }], serialize)).toThrow(
        'UPLOAD_GATE_BUDGET',
      );
    } finally {
      cap.restore();
    }
  });
});
