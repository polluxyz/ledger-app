/** 用真實格式的虛構文件驗證解碼、像素、交付與清理。 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import disk from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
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

const RED = [255, 0, 0, 255];
const BLACK = [0, 0, 0, 255];

function appearance(paint: string, resources = ''): string {
  return `<< /Type /XObject /Subtype /Form /BBox [0 0 20 20] /Resources << ${resources} >> /Length ${paint.length} >>\nstream\n${paint}\nendstream`;
}
/** 以編碼器寫出的區塊長度核對預覽與交付副本。 */
function pngChunks(png: Buffer): string[] {
  const chunks: string[] = [];
  for (let offset = 8; offset < png.length; offset += 12 + png.readUInt32BE(offset)) {
    chunks.push(png.toString('ascii', offset + 4, offset + 8));
  }
  return chunks;
}

/** 建立 2 頁測試檔。末頁連結存於壓縮物件，交叉參照以更新區段指定位置。 */
function pdfWithCompressedLink(includeTypeNames: boolean): Buffer {
  const base = makePdf([{}, { extra: '/Annots [9 0 R]' }]);
  const previous = base.lastIndexOf('\nxref\n') + 1;
  const compressed = deflateSync(
    '9 0 << /Subtype /Link /Rect [0 0 20 20] /Dest [3 0 R /Fit] /AP << /N 9 >> >>',
  );
  const objectHead = Buffer.from(
    `7 0 obj\n<< ${includeTypeNames ? '/Type /ObjStm /N 1 /First 4' : '/#4e 1 /#46irst 4'} /Filter /FlateDecode /Length ${compressed.length} >>\nstream\n`,
  );
  const objectEnd = Buffer.from('\nendstream\nendobj\n');
  const start = base.length + objectHead.length + compressed.length + objectEnd.length;
  const entries = Buffer.alloc(21);
  entries.writeUInt8(1, 0);
  entries.writeUInt32BE(base.length, 1);
  entries.writeUInt8(1, 7);
  entries.writeUInt32BE(start, 8);
  entries.writeUInt8(2, 14);
  entries.writeUInt32BE(7, 15);
  return Buffer.concat([
    base,
    objectHead,
    compressed,
    objectEnd,
    Buffer.from(
      `8 0 obj\n<< ${includeTypeNames ? '/Type /XRef' : ''} /Size 10 /#57 [1 4 2] /Index [7 3] /Prev ${previous} /Root 1 0 R /Length ${entries.length} >>\nstream\n`,
    ),
    entries,
    Buffer.from(`\nendstream\nendobj\nstartxref\n${start}\n%%EOF\n`),
  ]);
}

async function expectRejectedReplacement(bytes: Buffer): Promise<void> {
  const preview = createPreview();
  const accept = jest.fn();
  expect(await preview.replace(SCOPE, makePdf([{}]))).toBe(true);
  const previous = (await preview.preview(SCOPE))!;
  expect(preview.confirm(SCOPE, previous.version, [0], true)).toBe(true);
  const allocations = jest.spyOn(disk, 'mkdtemp');
  expect(await preview.replace(SCOPE, bytes)).toBe(false);
  expect(await preview.preview(SCOPE)).toBeUndefined();
  expect(preview.confirm(SCOPE, previous.version, [0], true)).toBe(false);
  expect(await preview.simulateSend(SCOPE, previous, accept)).toBe(false);
  expect(accept).toHaveBeenCalledTimes(0);
  expect(allocations).toHaveBeenCalledTimes(1);
  const directory: unknown = await allocations.mock.results[0]!.value;
  if (typeof directory !== 'string') throw new Error('缺少暫存路徑');
  await expect(disk.stat(directory)).rejects.toMatchObject({ code: 'ENOENT' });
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
  const reviewed = Array.from({ length: count }, (_, i) => i);
  expect(preview.confirm(SCOPE, before.version, reviewed, true)).toBe(true);
  expect(preview.setRedactions(SCOPE, 0, [{ left: 0, top: 0, right: 3, bottom: 2 }])).toBe(true);
  const after = await preview.preview(SCOPE);
  if (!after?.pages[0]) throw new Error('缺少遮蔽後的預覽');
  const accept = jest.fn<undefined, [readonly Buffer[]]>(() => undefined);
  expect(await preview.simulateSend(SCOPE, before, accept)).toBe(false);
  expect(await preview.simulateSend(SCOPE, after, accept)).toBe(false);
  expect(accept).not.toHaveBeenCalled();
  expect(preview.confirm(SCOPE, after.version, reviewed, true)).toBe(true);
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

  it.each([1, 2])('第 %i 頁的遮罩在框選及復原後仍完整', async (count) => {
    const cover = '0 0 0 rg 0 0 20 20 re f';
    const annotId = 3 + 2 * count;
    const bytes = makePdf(
      Array.from({ length: count }, (_, i) => ({
        extra: i === 0 || i === count - 1 ? `/Annots [${annotId} 0 R]` : '',
        paint: '1 0 0 rg 0 0 20 20 re f',
      })),
      '',
      '',
      [
        `<< /Type /Annot /Subtype /Square /Rect [0 10 10 20] /F 4 /AP << /N ${annotId + 1} 0 R >> /Contents (DEMO_ANNOTATION) >>`,
        appearance(cover),
      ],
    );
    const preview = createPreview();
    expect(await preview.replace(SCOPE, bytes)).toBe(true);
    const original = (await preview.preview(SCOPE))!;
    const reviewed = Array.from({ length: count }, (_, i) => i);
    expect(preview.confirm(SCOPE, original.version, reviewed, true)).toBe(true);
    const accept = jest.fn<undefined, [readonly Buffer[]]>(() => undefined);
    expect(
      preview.setRedactions(SCOPE, count - 1, [{ left: 5, top: 0, right: 15, bottom: 5 }]),
    ).toBe(true);
    const masked = (await preview.preview(SCOPE))!;
    expect((await rgba(masked.pages[count - 1]!)).at(12, 2)).toEqual(BLACK);
    expect(await preview.simulateSend(SCOPE, original, accept)).toBe(false);
    expect(preview.setRedactions(SCOPE, count - 1, [])).toBe(true);
    const restored = (await preview.preview(SCOPE))!;
    expect(restored.pages).toEqual(original.pages);
    expect(await preview.simulateSend(SCOPE, restored, accept)).toBe(false);
    for (const page of restored.pages) {
      const pixels = await rgba(page);
      for (let y = 0; y < 20; y += 1) {
        for (let x = 0; x < 20; x += 1) {
          expect(pixels.at(x, y)).toEqual(x < 10 && y < 10 ? BLACK : RED);
        }
      }
    }
    expect(preview.confirm(SCOPE, restored.version, reviewed, true)).toBe(true);
    expect(await preview.simulateSend(SCOPE, restored, accept)).toBe(true);
    expect(accept).toHaveBeenCalledTimes(1);
    expect(accept.mock.calls[0]![0]).toEqual(restored.pages);
  });

  it.each([
    ['內部連結', '/Dest [3 0 R /Fit] /F 16', ''],
    ['外部連結', '/A << /S /URI /URI (https://example.invalid/private-target) >>', ''],
    ['連結動作', '/A << /S /JavaScript /JS (this.closeDoc(true)) >>', ''],
    ['有邊框的連結', '/Dest [3 0 R /Fit] /C [0 1 0]', '/Border [0 0 2]'],
  ])('保留%s的頁面像素，移除動作及目的地', async (_label, action, border) => {
    const source = makePdf(
      [
        {
          extra: action.includes('/F 16') ? '/Annots [5 0 R] /Rotate 90' : '/Annots [5 0 R]',
          paint: '1 0 0 rg 0 0 20 20 re f',
        },
      ],
      '/App << /Width 20 /First 1 /A#50Extra 3 /XRefStmInfo 4 >>',
      '',
      [
        `<< /Type /Annot /Subtype /Link /Rect [4 4 16 16] ${border || '/Border [0 0 0]'} ${action} >>`,
      ],
    );
    const [page] = await checkedPreview(source, 1);
    const pixels = await rgba(page!);
    for (let y = 0; y < 20; y += 1) {
      for (let x = 0; x < 20; x += 1) {
        const inside = x >= 4 && x < 16 && y >= 4 && y < 16;
        const center = x >= 6 && x < 14 && y >= 6 && y < 14;
        expect(pixels.at(x, y)).toEqual(border && inside && !center ? [0, 255, 0, 255] : RED);
      }
    }
    expect([...new Set(pngChunks(page!))]).toEqual(['IHDR', 'IDAT', 'IEND']);
  });

  it.each([
    ['Link', '', '0 0 1 rg 0 0 20 20 re f', [0, 0, 255, 255]],
    [
      'Highlight',
      '/QuadPoints [4 16 14 16 4 6 14 6]',
      '1 1 0 rg 0 0 20 20 re f',
      [255, 255, 0, 255],
    ],
    ['Ink', '/InkList [[4 10 16 10]]', '0 0 1 RG 4 w 0 10 m 20 10 l S', [0, 0, 255, 255]],
    ['Stamp', '', '0 1 0 rg 0 0 20 20 re f', [0, 255, 0, 255]],
    ['Widget', '/FT /Sig /T (DEMO_SIGNATURE)', '1 0 1 rg 0 0 20 20 re f', [255, 0, 255, 255]],
  ] as const)('重製 %s 的來源外觀，保留裁切及旋轉', async (subtype, fields, paint, pixel) => {
    const source = makePdf(
      [
        {
          extra: '/Annots [7 0 R] /CropBox [2 2 18 18] /Rotate 90',
          paint: '1 0 0 rg 0 0 20 20 re f',
        },
        { paint: '0 0 1 rg 0 0 20 20 re f' },
      ],
      subtype === 'Widget' ? '/AcroForm << /Fields [7 0 R] >>' : '',
      '',
      [
        `<< /Type /Annot /Subtype /${subtype} ${fields} /Rect [4 6 14 16] /F 4 /AP << /N 8 0 R >> >>`,
        appearance(paint),
      ],
    );
    const [page, last] = await checkedPreview(source, 2);
    const pixels = await rgba(page!);
    expect(pixels.size).toEqual([16, 16]);
    expect(pixels.at(8, 6)).toEqual(pixel);
    expect(pixels.at(13, 11)).toEqual(subtype === 'Ink' ? RED : pixel);
    expect(pixels.at(2, 6)).toEqual(RED);
    expect(pixels.at(8, 12)).toEqual(RED);
    expect((await rgba(last!)).at(6, 8)).toEqual([0, 0, 255, 255]);
  });

  it('保留連結外觀上的可見文字', async () => {
    const source = makePdf([{ extra: '/Annots [5 0 R]', paint: '' }], '', '', [
      '<< /Type /Annot /Subtype /Link /Rect [0 0 20 20] /AP << /N 6 0 R >> /Dest [3 0 R /Fit] >>',
      appearance('0 g BT /F1 12 Tf 5 5 Td (X) Tj ET', '/Font << /F1 7 0 R >>'),
      '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    ]);
    const [page] = await checkedPreview(source, 1);
    const pixels = await rgba(page!);
    let glyphPixels = 0;
    for (let y = 0; y < 20; y += 1) {
      for (let x = 0; x < 20; x += 1) {
        if (x >= 5 && x < 14 && y >= 5 && y < 15) {
          if (pixels.at(x, y)[0]! < 128) glyphPixels += 1;
        } else {
          expect(pixels.at(x, y)).toEqual([255, 255, 255, 255]);
        }
      }
    }
    expect(glyphPixels).toBeGreaterThan(5);
  });

  it('連結的有效黑色來源外觀確實遮住紅底', async () => {
    const [page] = await checkedPreview(
      makePdf([{ extra: '/Annots [5 0 R]', paint: '1 0 0 rg 0 0 20 20 re f' }], '', '', [
        '<< /Subtype /Link /Rect [4 4 16 16] /AP << /N 6 0 R >> /Dest [3 0 R /Fit] >>',
        appearance('0 0 0 rg 0 0 20 20 re f'),
      ]),
      1,
    );
    const pixels = await rgba(page!);
    expect(pixels.at(5, 5)).toEqual(BLACK);
    expect(pixels.at(3, 5)).toEqual(RED);
  });

  it.each([
    ['字型寬度 /W', '/Resources << /Font << /F1 6 0 R >> >>', ''],
    ['連結邊框 /W', '', '/BS << /S /S /W 0 >>'],
    ['轉義連結邊框 /#57', '', '/BS << /S /S /#57 0 >>'],
  ])('%s 不影響透明連結的頁面像素', async (_label, resources, border) => {
    const paint = '1 0 0 rg 0 0 20 20 re f';
    const fonts = resources
      ? [
          '<< /Type /Font /Subtype /Type0 /BaseFont /DemoFont /Encoding /Identity-H /DescendantFonts [7 0 R] >>',
          '<< /Type /Font /Subtype /CIDFontType2 /BaseFont /DemoFont /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /W [1 [500]] >>',
        ]
      : [];
    const source = makePdf([{ extra: `/Annots [5 0 R] ${resources}`, paint }], '', '', [
      `<< /Subtype /Link /Rect [4 4 16 16] /Border [0 0 0] ${border} /A << /S /URI /URI (https://example.invalid/) >> >>`,
      ...fonts,
    ]);
    const [page] = await checkedPreview(source, 1);
    const baseline = await decoder.decodeImportFile(makePdf([{ paint }]));
    expect(page).toEqual(baseline?.pages[0]?.png);
  });

  it.each([
    ['數字外觀', '/Dest [3 0 R /Fit] /BS << /S /S /W 0 >> /AP << /N 9 >>'],
    ['轉義外觀名稱', '/Dest [3 0 R /Fit] /A#50 << /N 9 >>'],
    ['全部轉義外觀名稱', '/Dest [3 0 R /Fit] /#41#50<< /N 9 >>'],
    ['外觀狀態缺失', '/Dest [3 0 R /Fit] /AP << /N << /Off 9 0 R >> >> /AS /On'],
    ['找不到間接外觀', '/Dest [3 0 R /Fit] /AP << /N 99 0 R >>'],
    ['無目的地且外觀無效', '/AP << /N 9 >>'],
    ['間接外觀字典', '/Dest [3 0 R /Fit] /AP 8 0 R'],
  ])('拒絕末頁連結的%s', async (_label, details) => {
    await expectRejectedReplacement(
      makePdf([{}, { extra: '/Annots [7 0 R]' }], '', '', [
        `<< /Subtype /Link /Rect [0 0 20 20] /Border [0 0 0] ${details} >>`,
        '<< /N 9 >>',
        appearance('0 0 0 rg 0 0 20 20 re f'),
      ]),
    );
  });

  it.each([true, false])('拒絕壓縮物件內的壞連結外觀，含類型名稱 %s', async (includeTypeNames) => {
    const bytes = pdfWithCompressedLink(includeTypeNames);
    expect(bytes.includes('/AP')).toBe(false);
    await expectRejectedReplacement(bytes);
  });

  it('同份文件有有效遮罩時，拒絕無法確認的透明連結', async () => {
    await expectRejectedReplacement(
      makePdf([{ extra: '/Annots [7 0 R]' }, { extra: '/Annots [9 0 R]' }], '', '', [
        '<< /Subtype /Square /Rect [0 0 20 20] /AP << /N 8 0 R >> >>',
        appearance('0 0 0 rg 0 0 20 20 re f'),
        '<< /Subtype /Link /Rect [0 0 20 20] /Dest [3 0 R /Fit] /Border [0 0 0] >>',
      ]),
    );
  });

  it('保留螢幕外觀，排除隱藏註解、僅列印註解與彈窗', async () => {
    const source = makePdf(
      [{ extra: '/Annots [5 0 R 6 0 R 7 0 R 8 0 R]', paint: '1 0 0 rg 0 0 20 20 re f' }],
      '/OpenAction << /S /JavaScript /JS (this.closeDoc(true)) >>',
      '',
      [
        '<< /Type /Annot /Subtype /Square /Rect [0 0 20 20] /F 2 /AP << /N 9 0 R >> >>',
        '<< /Type /Annot /Subtype /Square /Rect [0 0 20 20] /F 36 /AP << /N 9 0 R >> >>',
        '<< /Type /Annot /Subtype /Square /Rect [4 4 8 8] /F 0 /AP << /N 9 0 R >> /Popup 8 0 R /T (DEMO_AUTHOR) /Contents (DEMO_HIDDEN_NOTE) >>',
        '<< /Type /Annot /Subtype /Popup /Rect [0 0 20 20] /Open true /Parent 7 0 R /AP << /N 9 0 R >> >>',
        appearance('0 0 0 rg 0 0 20 20 re f'),
      ],
    );
    const [page] = await checkedPreview(source, 1);
    const pixels = await rgba(page!);
    for (let y = 0; y < 20; y += 1) {
      for (let x = 0; x < 20; x += 1) {
        expect(pixels.at(x, y)).toEqual(x >= 4 && x < 8 && y >= 12 && y < 16 ? BLACK : RED);
      }
    }
    expect([...new Set(pngChunks(page!))]).toEqual(['IHDR', 'IDAT', 'IEND']);
  });

  it.each([
    ['缺少外觀', '/Border [0 0 0]', appearance('0 0 0 rg 0 0 20 20 re f')],
    ['PDF.js 可自行補畫', '/IC [0 0 0]', appearance('0 0 0 rg 0 0 20 20 re f')],
    [
      '找不到指定的外觀狀態',
      '/AP << /N << /Off 8 0 R >> >> /AS /On /IC [0 0 0]',
      appearance('0 0 0 rg 0 0 20 20 re f'),
    ],
    ['空白外觀', '/AP << /N 8 0 R >>', appearance('0 0 0 rg 0 0 20 20 re n')],
    ['被裁掉的外觀', '/AP << /N 8 0 R >>', appearance('0 0 0 rg 30 30 10 10 re f')],
    [
      '完全透明的遮罩',
      '/AP << /N 8 0 R >>',
      appearance('/Fade gs 0 0 0 rg 0 0 20 20 re f', '/ExtGState << /Fade << /ca 0 >> >>'),
    ],
    ['外觀解碼警告', '/AP << /N 8 0 R >>', appearance('/Missing Do')],
  ])('末頁%s時拒絕整份並撤銷舊確認', async (_label, details, form) => {
    await expectRejectedReplacement(
      makePdf([{}, { extra: '/Annots [7 0 R]' }], '', '', [
        `<< /Type /Annot /Subtype /Square /Rect [0 0 20 20] ${details} >>`,
        form,
      ]),
    );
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
