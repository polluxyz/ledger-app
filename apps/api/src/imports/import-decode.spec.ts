/** 用真實格式的虛構文件驗證解碼、像素、交付與清理。 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import disk from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import * as decoder from './import-decode';
import { ImportPreview } from './import-preview';
import { previewAnswers } from './fixtures/preview-answers.fixture-spec';

const SCOPE = { uploaderId: 'demo-user', ledgerId: 'demo-ledger', documentId: 'demo-file' };
const SOURCES = [
  ['historical-bank.pdf', 2],
  ['historical-bank-scan.pdf', 2],
  ['historical-card.pdf', 33],
  ['selection-0007.pdf', 1],
  ['selection-0008.pdf', 1],
  ['online-top.png', 1],
  ['online-bottom.png', 1],
  ['passbook-scan.jpg', 1],
  ['receipt.png', 1],
] as const;
const load = (file: string, folder = 'files') =>
  readFile(join(__dirname, 'fixtures', folder, file));

function createPreview(): ImportPreview {
  return new ImportPreview(SCOPE, Date.now(), () => true);
}

/** 產生有明確頁序與交叉參照表的小型 PDF。 */
function makePdf(
  pages: readonly { box?: string; extra?: string; paint?: string }[],
  action = '',
  trailer = '',
  extraObjects: readonly string[] = [],
): Buffer {
  const objects = [
    `<< /Type /Catalog /Pages 2 0 R ${action} >>`,
    `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${3 + i * 2} 0 R`).join(' ')}] >>`,
  ];
  for (const { box = '0 0 20 20', extra = '', paint = '1 0 0 rg 0 0 10 10 re f' } of pages) {
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [${box}] /Contents ${objects.length + 2} 0 R ${extra} >>`,
      `<< /Length ${paint.length} >>\nstream\n${paint}\nendstream`,
    );
  }
  objects.push(...extraObjects);
  let pdf = '%PDF-1.7\n';
  const offsets = objects.map((object, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R ${trailer} >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf);
}

/** 以編碼器寫出的區塊長度核對預覽與交付副本。 */
function pngChunks(png: Buffer): string[] {
  const chunks: string[] = [];
  for (let offset = 8; offset < png.length; offset += 12 + png.readUInt32BE(offset)) {
    chunks.push(png.toString('ascii', offset + 4, offset + 8));
  }
  return chunks;
}

async function rgba(png: Buffer) {
  const { data, info } = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return {
    size: [info.width, info.height],
    at: (x: number, y: number) => [
      ...data.subarray((y * info.width + x) * 4, (y * info.width + x) * 4 + 4),
    ],
  };
}

async function checkedPreview(bytes: Buffer, count: number) {
  const preview = createPreview();
  expect(await preview.replace(SCOPE, bytes)).toBe(true);
  const before = await preview.preview(SCOPE);
  if (!before?.pages[0]) throw new Error('缺少預覽');
  expect(before.pages).toHaveLength(count);
  expect(preview.setRedactions(SCOPE, 0, [{ left: 0, top: 0, right: 3, bottom: 2 }])).toBe(true);
  const after = await preview.preview(SCOPE);
  if (!after?.pages[0]) throw new Error('缺少遮蔽後的預覽');
  const accept = jest.fn<undefined, [readonly Buffer[]]>(() => undefined);
  expect(await preview.simulateSend(SCOPE, before, accept)).toBe(false);
  expect(await preview.simulateSend(SCOPE, after, accept)).toBe(false);
  expect(accept).not.toHaveBeenCalled();
  expect(
    preview.confirm(
      SCOPE,
      after.version,
      Array.from({ length: count }, (_, i) => i),
      true,
    ),
  ).toBe(true);
  expect(await preview.simulateSend(SCOPE, after, accept)).toBe(true);
  expect(accept).toHaveBeenCalledTimes(1);
  const [delivered] = accept.mock.calls[0]!;
  expect(delivered).toHaveLength(count);
  expect(after.pages.every((page, index) => page.equals(delivered[index]!))).toBe(true);
  expect(after.pages.slice(1).every((page, index) => page.equals(before.pages[index + 1]!))).toBe(
    true,
  );
  const original = await rgba(before.pages[0]);
  const redacted = await rgba(after.pages[0]);
  expect(redacted.at(1, 1)).toEqual([0, 0, 0, 255]);
  expect(redacted.at(3, 1)).toEqual(original.at(3, 1));
  return before.pages;
}

// 離線走完真正的檔案入口。以獨立答案核對畫面與逐頁副本。
describe('匯入檔案解碼', () => {
  afterEach(() => jest.restoreAllMocks());

  it.each(SOURCES)(
    '逐頁預覽與交付 %s',
    async (file, count) => {
      const pages = await checkedPreview(await load(file), count);
      if (file === 'historical-card.pdf') {
        expect(
          new Set(pages.map((page) => createHash('sha256').update(page).digest('hex'))).size,
        ).toBe(33);
        // 末頁只有 6 筆，該列在前 32 頁仍有底色。
        for (const page of pages.slice(0, -1)) {
          expect((await rgba(page)).at(30, 530)).not.toEqual([255, 255, 255, 255]);
        }
        expect((await rgba(pages[32]!)).at(30, 530)).toEqual([238, 243, 246, 255]);
      }
    },
    30_000,
  );

  it.each(Object.values(previewAnswers))('核對 $file 的尺寸及色點', async (answer) => {
    const [page] = await checkedPreview(await load(answer.file, 'preview-files'), 1);
    const pixels = await rgba(page!);
    expect(pixels.size).toEqual([...answer.size]);
    const tolerance = 'rgbTolerance' in answer ? answer.rgbTolerance : 0;
    for (const {
      at: [x, y],
      rgba: expected,
    } of answer.whiteBackgroundSamples) {
      pixels
        .at(x, y)
        .forEach((channel, i) =>
          expect(Math.abs(channel - expected[i]!)).toBeLessThanOrEqual(tolerance),
        );
    }
    expect(page!.includes(answer.hiddenText)).toBe(false);
    if ('hiddenTextRegion' in answer) {
      const { x, y, width, height } = answer.hiddenTextRegion;
      for (let row = y; row < y + height; row += 1) {
        for (let col = x; col < x + width; col += 1) {
          expect(pixels.at(col, row)).toEqual([255, 255, 255, 255]);
        }
      }
      const visible = answer.visibleTextRegion;
      const textPixels = Array.from({ length: visible.width * visible.height }, (_, i) =>
        pixels.at(visible.x + (i % visible.width), visible.y + Math.floor(i / visible.width)),
      );
      expect(textPixels.some(([r, g, b]) => r !== 255 && r === g && g === b)).toBe(true);
    }
    if ('hiddenPixels' in answer) {
      const { x, y, width, height } = answer.hiddenPixels;
      for (let row = y; row < y + height; row += 1) {
        for (let col = x; col < x + width; col += 1) {
          expect(pixels.at(col, row)).toEqual([255, 255, 255, 255]);
        }
      }
    }
  });

  it('保留不同尺寸及順序，套用裁切及旋轉，略過文件動作', async () => {
    const bytes = makePdf(
      [
        { extra: '/CropBox [2 4 12 16] /Rotate 90' },
        { box: '0 0 20 30', paint: '0 0 1 rg 0 0 20 30 re f' },
      ],
      "/OpenAction << /S /JavaScript /JS (throw new Error\\('DEMO_SCRIPT'\\)) >>",
    );
    const [first, second] = await checkedPreview(bytes, 2);
    const cropped = await rgba(first!);
    const blue = await rgba(second!);
    expect(cropped.size).toEqual([12, 10]);
    expect(cropped.at(1, 1)).toEqual([255, 0, 0, 255]);
    expect(cropped.at(9, 1)).toEqual([255, 255, 255, 255]);
    expect(blue.size).toEqual([20, 30]);
    expect(blue.at(7, 9)).toEqual([0, 0, 255, 255]);
    expect(first!.includes('DEMO_SCRIPT')).toBe(false);
  });

  it.each([1, 2])('第 %i 頁有黑色註解遮罩時，拒絕整份文件', async (count) => {
    const cover = '0 0 0 rg 0 0 20 20 re f';
    const annotId = 3 + 2 * count;
    const bytes = makePdf(
      [
        ...Array.from({ length: count - 1 }, () => ({})),
        { extra: `/Annots [${annotId} 0 R]`, paint: '1 0 0 rg 0 0 20 20 re f' },
      ],
      '',
      '',
      [
        `<< /Type /Annot /Subtype /Square /Rect [0 0 20 20] /F 4 /AP << /N ${annotId + 1} 0 R >> /Contents (DEMO_ANNOTATION) >>`,
        `<< /Type /XObject /Subtype /Form /BBox [0 0 20 20] /Resources << >> /Length ${cover.length} >>\nstream\n${cover}\nendstream`,
      ],
    );
    const preview = createPreview();
    const loaded = await preview.replace(SCOPE, bytes);
    const copy = await preview.preview(SCOPE);
    const accept = jest.fn<undefined, [readonly Buffer[]]>(() => undefined);
    if (copy) {
      preview.confirm(
        SCOPE,
        copy.version,
        Array.from({ length: count }, (_, i) => i),
        true,
      );
      await preview.simulateSend(SCOPE, copy, accept);
    }
    const delivered = accept.mock.calls[0]?.[0][count - 1];
    expect({
      loaded,
      previewPages: copy?.pages.length ?? 0,
      deliveries: accept.mock.calls.length,
      underlyingPixel: delivered && (await rgba(delivered)).at(1, 1),
    }).toEqual({ loaded: false, previewPages: 0, deliveries: 0, underlyingPixel: undefined });
  });

  it.each(['PDF', 'JPEG', 'PNG'] as const)('%s 未遮與框選的副本只保留必要區塊', async (format) => {
    const input = sharp({
      create: { width: 20, height: 20, channels: 3, background: 'red' },
    }).withMetadata({ density: 401 });
    const bytes =
      format === 'PDF'
        ? makePdf([{ paint: '1 0 0 rg 0 0 10 20 re f' }])
        : await (format === 'JPEG' ? input.jpeg() : input.png()).toBuffer();
    if (format !== 'PDF') expect((await sharp(bytes).metadata()).density).toBe(401);
    const preview = createPreview();
    expect(await preview.replace(SCOPE, bytes)).toBe(true);
    const results = [];
    for (const masked of [false, true]) {
      if (masked) {
        expect(preview.setRedactions(SCOPE, 0, [{ left: 0, top: 0, right: 2, bottom: 2 }])).toBe(
          true,
        );
      }
      const copy = await preview.preview(SCOPE);
      expect(preview.confirm(SCOPE, copy!.version, [0], true)).toBe(true);
      const accept = jest.fn<undefined, [readonly Buffer[]]>(() => undefined);
      expect(await preview.simulateSend(SCOPE, copy!, accept)).toBe(true);
      expect(accept).toHaveBeenCalledTimes(1);
      const delivered = accept.mock.calls[0]![0][0]!;
      expect(delivered.equals(copy!.pages[0]!)).toBe(true);
      const pixels = await rgba(delivered);
      const red = [format === 'JPEG' ? 254 : 255, 0, 0, 255];
      expect(pixels.at(1, 1)).toEqual(masked ? [0, 0, 0, 255] : red);
      expect(pixels.at(3, 1)).toEqual(red);
      if (format === 'PDF') expect(pixels.at(19, 19)).toEqual([255, 255, 255, 255]);
      results.push([...new Set(pngChunks(delivered))]);
    }
    expect(results).toEqual([
      ['IHDR', 'IDAT', 'IEND'],
      ['IHDR', 'IDAT', 'IEND'],
    ]);
  });

  it('拒絕結尾有第二個 IEND 的 PNG', async () => {
    const png = await load('transparent.png', 'preview-files');
    const preview = createPreview();
    const loaded = await preview.replace(SCOPE, Buffer.concat([png, png.subarray(-12)]));
    const copy = await preview.preview(SCOPE);
    const accept = jest.fn(() => undefined);
    if (copy) {
      preview.confirm(SCOPE, copy.version, [0], true);
      await preview.simulateSend(SCOPE, copy, accept);
    }
    expect({ loaded, deliveries: accept.mock.calls.length }).toEqual({
      loaded: false,
      deliveries: 0,
    });
  });

  it.each([
    ['偽裝格式', Buffer.from('not an image')],
    ['超過檔案限制', Buffer.alloc(16 * 1024 * 1024 + 1)],
    ['截斷 PDF', Buffer.from('%PDF-1.7\n')],
    ['損毀 PDF', Buffer.from('%PDF-1.7\n%%EOF\n')],
    ['缺少 PDF 尾頁', Buffer.from(makePdf([{}]).toString().replace('/Count 1', '/Count 2'))],
    ['錯誤加密資料', makePdf([{}], '', '/Encrypt 1 0 R')],
    ['超過 64 頁', makePdf(Array.from({ length: 65 }, () => ({})))],
    ['尾頁像素超限', makePdf([{}, { box: '0 0 4096 4096' }])],
  ] as const)('拒絕%s，舊確認失效', async (_label, input) => {
    const preview = createPreview();
    expect(await preview.replace(SCOPE, makePdf([{}]))).toBe(true);
    const old = await preview.preview(SCOPE);
    expect(preview.confirm(SCOPE, old!.version, [0], true)).toBe(true);
    expect(await preview.replace(SCOPE, input)).toBe(false);
    expect(await preview.preview(SCOPE)).toBeUndefined();
    const accept = jest.fn(() => undefined);
    expect(await preview.simulateSend(SCOPE, old!, accept)).toBe(false);
    expect(accept).not.toHaveBeenCalled();
  });

  it('拒絕動畫 PNG 及截斷 JPEG', async () => {
    const png = await load('transparent.png', 'preview-files');
    const animationControl = Buffer.from('000000086163544c000000020000000000000000', 'hex');
    expect(
      await decoder.decodeImportFile(
        Buffer.concat([png.subarray(0, 33), animationControl, png.subarray(33)]),
      ),
    ).toBeUndefined();
    expect(
      await decoder.decodeImportFile(
        (await load('orientation-6.jpg', 'preview-files')).subarray(0, -2),
      ),
    ).toBeUndefined();
  });

  it('讀回頁數不足時拒絕整份文件', async () => {
    jest.spyOn(disk, 'readdir').mockResolvedValueOnce(['0.png'] as never);
    expect(await decoder.decodeImportFile(makePdf([{}, {}]))).toBeUndefined();
  });

  it('成功、尾頁失敗及解碼逾時後清除工作目錄', async () => {
    const allocations = jest.spyOn(disk, 'mkdtemp');
    expect(await decoder.decodeImportFile(makePdf([{}]))).toBeDefined();
    expect(await decoder.decodeImportFile(makePdf([{}, { box: '0 0 4096 4096' }]))).toBeUndefined();
    const preview = new ImportPreview(SCOPE, Date.now(), () => true);
    const originalDecode = decoder.decodeImportFile;
    jest
      .spyOn(decoder, 'decodeImportFile')
      .mockImplementationOnce((input) => originalDecode(input, 1));
    expect(await preview.replace(SCOPE, makePdf([{}]))).toBe(false);
    const accept = jest.fn(() => undefined);
    expect(await preview.simulateSend(SCOPE, { version: '', pages: [] }, accept)).toBe(false);
    expect(accept).not.toHaveBeenCalled();
    expect(allocations).toHaveBeenCalledTimes(3);
    for (const result of allocations.mock.results) {
      const directory: unknown = await result.value;
      expect(typeof directory).toBe('string');
      expect(String(directory).startsWith(join(tmpdir(), 'ledger-import-'))).toBe(true);
      await expect(disk.stat(String(directory))).rejects.toMatchObject({ code: 'ENOENT' });
    }
  });

  it('解碼期間失權時捨棄全部頁面', async () => {
    const authorize = jest
      .fn(() => true)
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(false);
    const preview = new ImportPreview(SCOPE, Date.now(), authorize);
    expect(await preview.replace(SCOPE, makePdf([{}]))).toBe(false);
    expect(await preview.preview(SCOPE)).toBeUndefined();
    const accept = jest.fn(() => undefined);
    expect(await preview.simulateSend(SCOPE, { version: '', pages: [] }, accept)).toBe(false);
    expect(accept).not.toHaveBeenCalled();
  });
});
