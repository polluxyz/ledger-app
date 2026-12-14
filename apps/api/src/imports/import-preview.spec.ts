/** 用虛構像素驗證預覽、遮蔽及離線交付的完整性。 */
import * as image from './import-preview-image';
import { ImportPreview } from './import-preview';
import type { ImportPreviewCopy, ImportPreviewScope } from './import-preview';

const OWNER: ImportPreviewScope = {
  uploaderId: 'demo-uploader',
  ledgerId: 'demo-ledger',
  documentId: 'demo-document',
};
const DAY_MS = 86_400_000;
const BOX = { left: 1, top: 0, right: 2, bottom: 1 };
const AMOUNT = [249, 233, 217];
const ACCOUNT = [199, 179, 159];
const ALREADY_MASKED = [0, 0, 0];

function decodedDocument() {
  return {
    pageCount: 2,
    pages: [
      {
        index: 0,
        width: 3,
        height: 2,
        rgb: Buffer.from([...AMOUNT, ...ACCOUNT, ...ALREADY_MASKED, 1, 2, 3, 4, 5, 6, 7, 8, 9]),
      },
      { index: 1, width: 1, height: 1, rgb: Buffer.from([10, 20, 30]) },
    ] as const,
  };
}

function setup() {
  const clock = jest.fn(() => 100);
  const authorize = jest.fn(() => true);
  const accept = jest.fn(() => undefined);
  const preview = new ImportPreview(OWNER, 100, authorize, clock);
  expect(preview.replace(OWNER, decodedDocument())).toBe(true);
  return { preview, authorize, clock, accept };
}

interface TwoPageCopy extends ImportPreviewCopy {
  readonly pages: readonly [Buffer, Buffer];
}

function readPreview(preview: ImportPreview): TwoPageCopy {
  const copy = preview.preview(OWNER);
  const [first, second] = copy?.pages ?? [];
  if (!copy || copy.pages.length !== 2 || !first || !second) throw new Error('測試預覽頁數不符');
  return { version: copy.version, pages: [first, second] };
}

function confirmPreview(preview: ImportPreview): TwoPageCopy {
  const copy = readPreview(preview);
  expect(preview.confirm(OWNER, copy.version, [0, 1], true)).toBe(true);
  return copy;
}

/** 依 BMP 標頭定位各列，讀回新副本的 RGB 值。 */
function readRgb(bitmap: Buffer): number[] {
  expect(bitmap.toString('ascii', 0, 2)).toBe('BM');
  expect(bitmap.readUInt32LE(2)).toBe(bitmap.length);
  expect(bitmap.readUInt16LE(28)).toBe(24);
  const offset = bitmap.readUInt32LE(10);
  const width = bitmap.readInt32LE(18);
  const height = -bitmap.readInt32LE(22);
  const stride = Math.ceil((width * 3) / 4) * 4;
  expect(bitmap.length).toBe(offset + stride * height);
  const rgb: number[] = [];
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const pixel = offset + stride * y + x * 3;
      rgb.push(bitmap.readUInt8(pixel + 2), bitmap.readUInt8(pixel + 1), bitmap.readUInt8(pixel));
    }
    expect(bitmap.subarray(offset + stride * y + width * 3, offset + stride * (y + 1))).toEqual(
      Buffer.alloc(stride - width * 3),
    );
  }
  return rgb;
}

// 用解碼後的多頁像素檢查逐位元一致，並逐案驗證拒絕時的交付次數。
describe('ImportPreview', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('僅移除框內像素，保留鄰近金額及已遮像素', () => {
    const { preview, accept } = setup();
    expect(preview.setRedactions(OWNER, 0, [BOX])).toBe(true);
    const copy = confirmPreview(preview);
    expect(preview.simulateSend(OWNER, copy, accept)).toBe(true);
    expect(accept).toHaveBeenCalledTimes(1);
    expect(accept).toHaveBeenCalledWith(copy.pages);
    expect(readRgb(copy.pages[0])).toEqual([
      ...AMOUNT,
      0,
      0,
      0,
      ...ALREADY_MASKED,
      1,
      2,
      3,
      4,
      5,
      6,
      7,
      8,
      9,
    ]);
    expect(readRgb(copy.pages[1])).toEqual([10, 20, 30]);
    expect(copy.pages[0].includes(Buffer.from([...ACCOUNT].reverse()))).toBe(false);
  });

  it('允許直接確認已遮頁面，完全保留解碼後的像素', () => {
    const { preview, accept } = setup();
    const copy = confirmPreview(preview);
    expect(preview.simulateSend(OWNER, copy, accept)).toBe(true);
    expect(readRgb(copy.pages[0])).toEqual([...decodedDocument().pages[0].rgb]);
  });

  it('框選及復原都使舊確認失效，即使復原後內容相同', () => {
    const { preview, accept } = setup();
    const original = confirmPreview(preview);
    expect(preview.setRedactions(OWNER, 0, [BOX])).toBe(true);
    const masked = confirmPreview(preview);
    expect(preview.simulateSend(OWNER, original, accept)).toBe(false);
    expect(preview.setRedactions(OWNER, 0, [])).toBe(true);
    expect(preview.simulateSend(OWNER, masked, accept)).toBe(false);
    const restored = readPreview(preview);
    expect(restored.pages).toEqual(original.pages);
    expect(preview.confirm(OWNER, original.version, [0, 1], true)).toBe(false);
    expect(preview.simulateSend(OWNER, restored, accept)).toBe(false);
    expect(accept).not.toHaveBeenCalled();
  });

  it('拒絕越界框選，直到修正後才可重新預覽', () => {
    const { preview, accept } = setup();
    const copy = confirmPreview(preview);
    expect(preview.setRedactions(OWNER, 0, [{ ...BOX, right: 4 }])).toBe(false);
    expect(preview.preview(OWNER)).toBeUndefined();
    expect(preview.simulateSend(OWNER, copy, accept)).toBe(false);
    expect(accept).not.toHaveBeenCalled();
    expect(preview.setRedactions(OWNER, 0, [BOX])).toBe(true);
    expect(readPreview(preview).version).not.toBe(copy.version);
  });

  it.each([
    ['未解碼的檔案', Buffer.from('%PDF-1.7'), false],
    [
      '偽裝成像素的文字',
      { pageCount: 1, pages: [{ index: 0, width: 1, height: 1, rgb: 'PDF' }] },
      false,
    ],
    ['缺頁', { ...decodedDocument(), pageCount: 3 }, false],
    [
      '重複頁號',
      { pageCount: 2, pages: [decodedDocument().pages[0], decodedDocument().pages[0]] },
      false,
    ],
    [
      '像素截斷',
      { pageCount: 1, pages: [{ index: 0, width: 2, height: 2, rgb: Buffer.alloc(11) }] },
      false,
    ],
    ['換成同樣內容的檔案', decodedDocument(), true],
  ] as const)('更換來源後拒送舊確認：%s', (_label, decoded, valid) => {
    const { preview, accept } = setup();
    const copy = confirmPreview(preview);
    expect(preview.replace(OWNER, decoded)).toBe(valid);
    if (!valid) expect(preview.preview(OWNER)).toBeUndefined();
    expect(preview.simulateSend(OWNER, copy, accept)).toBe(false);
    expect(accept).not.toHaveBeenCalled();
  });

  it.each([
    { ...OWNER, uploaderId: 'other-uploader' },
    { ...OWNER, ledgerId: 'other-ledger' },
    { ...OWNER, documentId: 'other-document' },
  ])('拒絕不同文件範圍的操作', (scope) => {
    const { preview, accept } = setup();
    const copy = confirmPreview(preview);
    expect(preview.preview(scope)).toBeUndefined();
    expect(preview.confirm(scope, copy.version, [0, 1], true)).toBe(false);
    expect(preview.simulateSend(scope, copy, accept)).toBe(false);
    expect(accept).not.toHaveBeenCalled();
  });

  it('拒絕只確認一部分頁面、重複確認同頁及拒絕外傳', () => {
    const { preview, accept } = setup();
    const copy = readPreview(preview);
    for (const indices of [[0], [0, 0], [0, 2]]) {
      expect(preview.confirm(OWNER, copy.version, indices, true)).toBe(false);
      expect(preview.simulateSend(OWNER, copy, accept)).toBe(false);
    }
    expect(preview.confirm(OWNER, copy.version, [0, 1], true)).toBe(true);
    expect(preview.confirm(OWNER, copy.version, [0, 1], false)).toBe(false);
    expect(preview.confirm(OWNER, copy.version, [0, 1], true)).toBe(false);
    expect(preview.simulateSend(OWNER, copy, accept)).toBe(false);
    expect(accept).not.toHaveBeenCalled();
  });

  it.each([
    ['開頭', 1],
    ['結尾', 0],
  ] as const)('拒絕確認清單%s的空位', (_label, presentPosition) => {
    const { preview, accept } = setup();
    const copy = readPreview(preview);
    const seen = new Array<number>(2);
    seen[presentPosition] = presentPosition;
    const confirmed = preview.confirm(OWNER, copy.version, seen, true);
    const sent = preview.simulateSend(OWNER, copy, accept);
    expect({ confirmed, sent, deliveries: accept.mock.calls.length }).toEqual({
      confirmed: false,
      sent: false,
      deliveries: 0,
    });
  });

  it('完整確認後送出有空位的清單，舊確認失效', () => {
    const { preview, accept } = setup();
    const copy = confirmPreview(preview);
    const seen = [0];
    seen.length = 2;
    const confirmed = preview.confirm(OWNER, copy.version, seen, true);
    const sent = preview.simulateSend(OWNER, copy, accept);
    expect({ confirmed, sent, deliveries: accept.mock.calls.length }).toEqual({
      confirmed: false,
      sent: false,
      deliveries: 0,
    });
  });

  it('確認清單順序不同但頁碼完整時，只交付 1 次', () => {
    const { preview, accept } = setup();
    const copy = readPreview(preview);
    expect(preview.confirm(OWNER, copy.version, [1, 0], true)).toBe(true);
    expect(preview.simulateSend(OWNER, copy, accept)).toBe(true);
    expect(accept).toHaveBeenCalledTimes(1);
  });

  it.each([-1, 2, 0.5, NaN])('設定無效頁碼 %s 時，舊確認立即失效', (pageIndex) => {
    const { preview, accept } = setup();
    const copy = confirmPreview(preview);
    expect(preview.setRedactions(OWNER, pageIndex, [BOX])).toBe(false);
    expect(preview.confirm(OWNER, copy.version, [0, 1], true)).toBe(false);
    expect(preview.simulateSend(OWNER, copy, accept)).toBe(false);
    expect(accept).not.toHaveBeenCalled();
  });

  it('拒絕版本錯誤、位元損壞、換頁及漏頁的送出副本', () => {
    const { preview, accept } = setup();
    const copy = confirmPreview(preview);
    const corrupted = Buffer.from(copy.pages[0]);
    corrupted[54] = corrupted.readUInt8(54) ^ 1;
    for (const candidate of [
      { ...copy, version: 'other-version' },
      { ...copy, pages: [corrupted, copy.pages[1]] },
      { ...copy, pages: [copy.pages[1], copy.pages[0]] },
      { ...copy, pages: [copy.pages[0]] },
    ]) {
      expect(preview.simulateSend(OWNER, candidate, accept)).toBe(false);
    }
    expect(accept).not.toHaveBeenCalled();
  });

  it('失權或到期時拒送，也在重製後再次檢查', () => {
    const { preview, accept, authorize, clock } = setup();
    const copy = confirmPreview(preview);
    authorize.mockReturnValueOnce(false);
    expect(preview.simulateSend(OWNER, copy, accept)).toBe(false);
    authorize.mockReturnValueOnce(true).mockReturnValueOnce(false);
    expect(preview.simulateSend(OWNER, copy, accept)).toBe(false);
    clock.mockReturnValueOnce(99 + DAY_MS).mockReturnValue(100 + DAY_MS);
    expect(preview.simulateSend(OWNER, copy, accept)).toBe(false);
    expect(preview.simulateSend(OWNER, copy, accept)).toBe(false);
    expect(preview.preview(OWNER)).toBeUndefined();
    expect(accept).not.toHaveBeenCalled();
  });

  it('無法安全重製時撤回確認，不交付副本', () => {
    const { preview, accept } = setup();
    const copy = confirmPreview(preview);
    jest.spyOn(image, 'renderImportPage').mockImplementationOnce(() => {
      throw new Error('DEMO_SENSITIVE_VALUE');
    });
    expect(preview.simulateSend(OWNER, copy, accept)).toBe(false);
    expect(preview.simulateSend(OWNER, copy, accept)).toBe(false);
    expect(accept).not.toHaveBeenCalled();
  });

  it('只保留像素，忽略附加指令和識別碼，也不寫紀錄', () => {
    const { preview, accept, authorize } = setup();
    const instruction = jest.fn(() => '執行文件指令');
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const hidden = 'DEMO_HIDDEN_ACCOUNT';
    const decoded = decodedDocument();
    const input = {
      ...decoded,
      hidden,
      get instruction() {
        return instruction();
      },
    };
    expect(preview.replace(OWNER, input)).toBe(true);
    const expected = Buffer.from(decoded.pages[0].rgb);
    decoded.pages[0].rgb.fill(255);
    const copy = confirmPreview(preview);
    expect(readRgb(copy.pages[0])).toEqual([...expected]);
    expect(copy.pages.some((page) => page.includes(hidden))).toBe(false);
    authorize.mockImplementationOnce(() => {
      throw new Error(hidden);
    });
    expect(preview.simulateSend(OWNER, copy, accept)).toBe(false);
    expect(preview.simulateSend(OWNER, copy, accept)).toBe(true);
    expect(accept).toHaveBeenCalledTimes(1);
    expect(instruction).not.toHaveBeenCalled();
    for (const logger of [log, warn, error]) expect(logger).not.toHaveBeenCalled();
  });
});
