/** 用虛構像素驗證預覽、遮蔽及離線交付的完整性。 */
import sharp from 'sharp';
import * as decoder from './import-decode';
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

const FIRST_RGB = Buffer.from([
  ...AMOUNT,
  ...ACCOUNT,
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
let firstPng: Buffer;
let secondPng: Buffer;

function decodedDocument() {
  return {
    peakRssKiB: 0,
    pages: [
      { index: 0, width: 3, height: 2, png: Buffer.from(firstPng) },
      { index: 1, width: 1, height: 1, png: Buffer.from(secondPng) },
    ],
  };
}

async function setup() {
  const clock = jest.fn(() => 100);
  const authorize = jest.fn(() => true);
  const accept = jest.fn(() => undefined);
  const preview = new ImportPreview(OWNER, 100, authorize, clock);
  jest.spyOn(decoder, 'decodeImportFile').mockResolvedValueOnce(decodedDocument());
  expect(await preview.replace(OWNER, firstPng)).toBe(true);
  return { preview, authorize, clock, accept };
}

interface TwoPageCopy extends ImportPreviewCopy {
  readonly pages: readonly [Buffer, Buffer];
}

async function readPreview(preview: ImportPreview): Promise<TwoPageCopy> {
  const copy = await preview.preview(OWNER);
  const [first, second] = copy?.pages ?? [];
  if (!copy || copy.pages.length !== 2 || !first || !second) throw new Error('測試預覽頁數不符');
  return { version: copy.version, pages: [first, second] };
}

async function confirmPreview(preview: ImportPreview): Promise<TwoPageCopy> {
  const copy = await readPreview(preview);
  expect(preview.confirm(OWNER, copy.version, [0, 1], true)).toBe(true);
  return copy;
}

/** 讀回 PNG 像素，核對遮蔽區及未遮區。 */
async function readRgb(png: Buffer): Promise<number[]> {
  const image = sharp(png);
  expect((await image.metadata()).format).toBe('png');
  return [...(await image.removeAlpha().raw().toBuffer())];
}

// 用解碼後的多頁像素檢查逐位元一致，並逐案驗證拒絕時的交付次數。
describe('ImportPreview', () => {
  beforeAll(async () => {
    firstPng = await sharp(FIRST_RGB, { raw: { width: 3, height: 2, channels: 3 } })
      .png()
      .toBuffer();
    secondPng = await sharp(Buffer.from([10, 20, 30]), {
      raw: { width: 1, height: 1, channels: 3 },
    })
      .png()
      .toBuffer();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('僅移除框內像素，保留鄰近金額及已遮像素', async () => {
    const { preview, accept } = await setup();
    expect(preview.setRedactions(OWNER, 0, [BOX])).toBe(true);
    const copy = await confirmPreview(preview);
    expect(await preview.simulateSend(OWNER, copy, accept)).toBe(true);
    expect(accept).toHaveBeenCalledTimes(1);
    expect(accept).toHaveBeenCalledWith(copy.pages);
    expect(await readRgb(copy.pages[0])).toEqual([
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
    expect(await readRgb(copy.pages[1])).toEqual([10, 20, 30]);
    expect((await readRgb(copy.pages[0])).slice(3, 6)).not.toEqual(ACCOUNT);
  });

  it('允許直接確認已遮頁面，完全保留解碼後的像素', async () => {
    const { preview, accept } = await setup();
    const copy = await confirmPreview(preview);
    expect(await preview.simulateSend(OWNER, copy, accept)).toBe(true);
    expect(await readRgb(copy.pages[0])).toEqual([...FIRST_RGB]);
  });

  it('框選及復原都使舊確認失效，即使復原後內容相同', async () => {
    const { preview, accept } = await setup();
    const original = await confirmPreview(preview);
    expect(preview.setRedactions(OWNER, 0, [BOX])).toBe(true);
    const masked = await confirmPreview(preview);
    expect(await preview.simulateSend(OWNER, original, accept)).toBe(false);
    expect(preview.setRedactions(OWNER, 0, [])).toBe(true);
    expect(await preview.simulateSend(OWNER, masked, accept)).toBe(false);
    const restored = await readPreview(preview);
    expect(restored.pages).toEqual(original.pages);
    expect(preview.confirm(OWNER, original.version, [0, 1], true)).toBe(false);
    expect(await preview.simulateSend(OWNER, restored, accept)).toBe(false);
    expect(accept).not.toHaveBeenCalled();
  });

  it('拒絕越界框選，直到修正後才可重新預覽', async () => {
    const { preview, accept } = await setup();
    const copy = await confirmPreview(preview);
    expect(preview.setRedactions(OWNER, 0, [{ ...BOX, right: 4 }])).toBe(false);
    expect(await preview.preview(OWNER)).toBeUndefined();
    expect(await preview.simulateSend(OWNER, copy, accept)).toBe(false);
    expect(accept).not.toHaveBeenCalled();
    expect(preview.setRedactions(OWNER, 0, [BOX])).toBe(true);
    expect((await readPreview(preview)).version).not.toBe(copy.version);
  });

  it.each([
    ['字串', '0'],
    ['陣列', [0]],
    ['原型鍵', '__proto__'],
    ['負數', -1],
    ['超界整數', 2],
    ['小數', 0.5],
    ['NaN', NaN],
  ] as const)('拒絕以%s當頁碼，數字 0 修正後才交付遮蔽版', async (_label, pageIndex) => {
    const { preview, accept } = await setup();
    const original = await confirmPreview(preview);
    const accepted = preview.setRedactions(OWNER, pageIndex as unknown as number, [BOX]);
    const oldConfirmed = preview.confirm(OWNER, original.version, [0, 1], true);
    const oldSent = await preview.simulateSend(OWNER, original, accept);
    const pending = await preview.preview(OWNER);
    const candidate = pending ?? original;
    const confirmed = preview.confirm(OWNER, candidate.version, [0, 1], true);
    const sent = await preview.simulateSend(OWNER, candidate, accept);
    expect({
      accepted,
      oldConfirmed,
      oldSent,
      hasPreview: pending !== undefined,
      confirmed,
      sent,
      deliveries: accept.mock.calls.length,
      unchanged: accept.mock.calls.length > 0 && candidate.pages[0]!.equals(original.pages[0]),
    }).toEqual({
      accepted: false,
      oldConfirmed: false,
      oldSent: false,
      hasPreview: false,
      confirmed: false,
      sent: false,
      deliveries: 0,
      unchanged: false,
    });
    expect(preview.setRedactions(OWNER, 0, [BOX])).toBe(true);
    const corrected = await readPreview(preview);
    expect(corrected.version).not.toBe(original.version);
    expect(await preview.simulateSend(OWNER, corrected, accept)).toBe(false);
    expect(preview.confirm(OWNER, corrected.version, [0, 1], true)).toBe(true);
    expect(await preview.simulateSend(OWNER, corrected, accept)).toBe(true);
    expect(accept).toHaveBeenCalledTimes(1);
    expect((await readRgb(corrected.pages[0])).slice(3, 6)).toEqual([0, 0, 0]);
  });

  it('再次提交無效框選仍阻擋，清空並重新確認後才可交付', async () => {
    const { preview, accept } = await setup();
    expect(preview.setRedactions(OWNER, 0, [BOX])).toBe(true);
    const masked = await confirmPreview(preview);
    expect(preview.setRedactions(OWNER, -1, [])).toBe(false);
    expect(preview.setRedactions(OWNER, 2, [BOX])).toBe(false);
    expect(preview.setRedactions(OWNER, 0, [{ ...BOX, right: 4 }])).toBe(false);
    expect(await preview.preview(OWNER)).toBeUndefined();
    expect(preview.confirm(OWNER, masked.version, [0, 1], false)).toBe(false);
    expect(await preview.preview(OWNER)).toBeUndefined();
    expect(await preview.simulateSend(OWNER, masked, accept)).toBe(false);
    expect(accept).not.toHaveBeenCalled();

    expect(preview.setRedactions(OWNER, 1, [])).toBe(true);
    expect(await preview.preview(OWNER)).toBeUndefined();
    expect(preview.setRedactions(OWNER, 0, [])).toBe(true);
    const restored = await readPreview(preview);
    expect(restored.version).not.toBe(masked.version);
    expect(await readRgb(restored.pages[0])).toEqual([...FIRST_RGB]);
    expect(await preview.simulateSend(OWNER, restored, accept)).toBe(false);
    expect(preview.confirm(OWNER, restored.version, [0, 1], true)).toBe(true);
    expect(await preview.simulateSend(OWNER, restored, accept)).toBe(true);
    expect(accept).toHaveBeenCalledTimes(1);
  });

  it('頁碼錯誤使進行中的預覽與交付失效', async () => {
    const { preview, accept } = await setup();
    const original = await confirmPreview(preview);
    const pendingPreview = preview.preview(OWNER);
    const pendingDelivery = preview.simulateSend(OWNER, original, accept);
    expect(preview.setRedactions(OWNER, -1, [BOX])).toBe(false);
    await expect(pendingPreview).resolves.toBeUndefined();
    await expect(pendingDelivery).resolves.toBe(false);
    expect(await preview.preview(OWNER)).toBeUndefined();
    expect(accept).not.toHaveBeenCalled();
  });

  it('無效頁碼後換檔成功，仍須重新確認', async () => {
    const { preview, accept } = await setup();
    const original = await confirmPreview(preview);
    expect(preview.setRedactions(OWNER, -1, [BOX])).toBe(false);
    expect(await preview.preview(OWNER)).toBeUndefined();
    expect(await preview.replace(OWNER, Buffer.from('DEMO_INVALID_FILE'))).toBe(false);
    expect(await preview.preview(OWNER)).toBeUndefined();
    jest.spyOn(decoder, 'decodeImportFile').mockResolvedValueOnce(decodedDocument());
    expect(await preview.replace(OWNER, firstPng)).toBe(true);
    const replacement = await readPreview(preview);
    expect(replacement.version).not.toBe(original.version);
    expect(await preview.simulateSend(OWNER, original, accept)).toBe(false);
    expect(await preview.simulateSend(OWNER, replacement, accept)).toBe(false);
    expect(accept).not.toHaveBeenCalled();
    expect(preview.confirm(OWNER, replacement.version, [0, 1], true)).toBe(true);
    expect(await preview.simulateSend(OWNER, replacement, accept)).toBe(true);
    expect(accept).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['未解碼的檔案', Buffer.from('%PDF-1.7'), false],
    [
      '偽裝成像素的文字',
      { pageCount: 1, pages: [{ index: 0, width: 1, height: 1, rgb: 'PDF' }] },
      false,
    ],
    ['缺頁', { pageCount: 3, pages: [] }, false],
    ['重複頁號', { pageCount: 2, pages: [{ index: 0 }, { index: 0 }] }, false],
    [
      '像素截斷',
      { pageCount: 1, pages: [{ index: 0, width: 2, height: 2, rgb: Buffer.alloc(11) }] },
      false,
    ],
    ['換成同樣內容的檔案', 'same', true],
  ] as const)('更換來源後拒送舊確認：%s', async (_label, decoded, valid) => {
    const { preview, accept } = await setup();
    const copy = await confirmPreview(preview);
    if (valid) jest.spyOn(decoder, 'decodeImportFile').mockResolvedValueOnce(decodedDocument());
    expect(await preview.replace(OWNER, decoded)).toBe(valid);
    if (!valid) expect(await preview.preview(OWNER)).toBeUndefined();
    expect(await preview.simulateSend(OWNER, copy, accept)).toBe(false);
    expect(accept).not.toHaveBeenCalled();
  });

  it.each([
    { ...OWNER, uploaderId: 'other-uploader' },
    { ...OWNER, ledgerId: 'other-ledger' },
    { ...OWNER, documentId: 'other-document' },
  ])('拒絕不同文件範圍的操作', async (scope) => {
    const { preview, accept } = await setup();
    const copy = await confirmPreview(preview);
    expect(await preview.preview(scope)).toBeUndefined();
    expect(preview.confirm(scope, copy.version, [0, 1], true)).toBe(false);
    expect(await preview.simulateSend(scope, copy, accept)).toBe(false);
    expect(accept).not.toHaveBeenCalled();
  });

  it('拒絕只確認一部分頁面、重複確認同頁及拒絕外傳', async () => {
    const { preview, accept } = await setup();
    const copy = await readPreview(preview);
    for (const indices of [[0], [0, 0], [0, 2]]) {
      expect(preview.confirm(OWNER, copy.version, indices, true)).toBe(false);
      expect(await preview.simulateSend(OWNER, copy, accept)).toBe(false);
    }
    expect(preview.confirm(OWNER, copy.version, [0, 1], true)).toBe(true);
    expect(preview.confirm(OWNER, copy.version, [0, 1], false)).toBe(false);
    expect(preview.confirm(OWNER, copy.version, [0, 1], true)).toBe(false);
    expect(await preview.simulateSend(OWNER, copy, accept)).toBe(false);
    expect(accept).not.toHaveBeenCalled();
  });

  it.each([
    ['開頭', 1],
    ['結尾', 0],
  ] as const)('拒絕確認清單%s的空位', async (_label, presentPosition) => {
    const { preview, accept } = await setup();
    const copy = await readPreview(preview);
    const seen = new Array<number>(2);
    seen[presentPosition] = presentPosition;
    const confirmed = preview.confirm(OWNER, copy.version, seen, true);
    const sent = await preview.simulateSend(OWNER, copy, accept);
    expect({ confirmed, sent, deliveries: accept.mock.calls.length }).toEqual({
      confirmed: false,
      sent: false,
      deliveries: 0,
    });
  });

  it('完整確認後送出有空位的清單，舊確認失效', async () => {
    const { preview, accept } = await setup();
    const copy = await confirmPreview(preview);
    const seen = [0];
    seen.length = 2;
    const confirmed = preview.confirm(OWNER, copy.version, seen, true);
    const sent = await preview.simulateSend(OWNER, copy, accept);
    expect({ confirmed, sent, deliveries: accept.mock.calls.length }).toEqual({
      confirmed: false,
      sent: false,
      deliveries: 0,
    });
  });

  it('確認清單順序不同但頁碼完整時，只交付 1 次', async () => {
    const { preview, accept } = await setup();
    const copy = await readPreview(preview);
    expect(preview.confirm(OWNER, copy.version, [1, 0], true)).toBe(true);
    expect(await preview.simulateSend(OWNER, copy, accept)).toBe(true);
    expect(accept).toHaveBeenCalledTimes(1);
  });

  it('拒絕版本錯誤、位元損壞、換頁及漏頁的送出副本', async () => {
    const { preview, accept } = await setup();
    const copy = await confirmPreview(preview);
    const corrupted = Buffer.from(copy.pages[0]);
    corrupted[54] = corrupted.readUInt8(54) ^ 1;
    for (const candidate of [
      { ...copy, version: 'other-version' },
      { ...copy, pages: [corrupted, copy.pages[1]] },
      { ...copy, pages: [copy.pages[1], copy.pages[0]] },
      { ...copy, pages: [copy.pages[0]] },
    ]) {
      expect(await preview.simulateSend(OWNER, candidate, accept)).toBe(false);
    }
    expect(accept).not.toHaveBeenCalled();
  });

  it('失權或到期時拒送，也在重製後再次檢查', async () => {
    const { preview, accept, authorize, clock } = await setup();
    const copy = await confirmPreview(preview);
    authorize.mockReturnValueOnce(false);
    expect(await preview.simulateSend(OWNER, copy, accept)).toBe(false);
    authorize.mockReturnValueOnce(true).mockReturnValueOnce(false);
    expect(await preview.simulateSend(OWNER, copy, accept)).toBe(false);
    clock.mockReturnValueOnce(99 + DAY_MS).mockReturnValue(100 + DAY_MS);
    expect(await preview.simulateSend(OWNER, copy, accept)).toBe(false);
    expect(await preview.simulateSend(OWNER, copy, accept)).toBe(false);
    expect(await preview.preview(OWNER)).toBeUndefined();
    expect(accept).not.toHaveBeenCalled();
  });

  it('尾頁無法安全重製時撤回確認，不交付副本', async () => {
    const { preview, accept } = await setup();
    const copy = await confirmPreview(preview);
    const renderPage = image.renderImportPage;
    jest
      .spyOn(image, 'renderImportPage')
      .mockImplementationOnce(renderPage)
      .mockImplementationOnce(() => {
        throw new Error('DEMO_SENSITIVE_VALUE');
      });
    expect(await preview.simulateSend(OWNER, copy, accept)).toBe(false);
    expect(await preview.simulateSend(OWNER, copy, accept)).toBe(false);
    expect(accept).not.toHaveBeenCalled();
  });

  it('只保留像素，忽略附加指令和識別碼，也不寫紀錄', async () => {
    const { preview, accept, authorize } = await setup();
    const instruction = jest.fn(() => '執行文件指令');
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const hidden = 'DEMO_HIDDEN_ACCOUNT';
    const input = Buffer.from(firstPng);
    Object.defineProperty(input, 'instruction', { get: instruction });
    Object.defineProperty(input, 'hidden', { value: hidden });
    expect(await preview.replace(OWNER, input)).toBe(true);
    input.fill(255);
    const copy = await preview.preview(OWNER);
    if (!copy) throw new Error('缺少預覽');
    expect(preview.confirm(OWNER, copy.version, [0], true)).toBe(true);
    expect(await readRgb(copy.pages[0]!)).toEqual([...FIRST_RGB]);
    expect(copy.pages.some((page) => page.includes(hidden))).toBe(false);
    authorize.mockImplementationOnce(() => {
      throw new Error(hidden);
    });
    expect(await preview.simulateSend(OWNER, copy, accept)).toBe(false);
    expect(await preview.simulateSend(OWNER, copy, accept)).toBe(true);
    expect(accept).toHaveBeenCalledTimes(1);
    expect(instruction).not.toHaveBeenCalled();
    for (const logger of [log, warn, error]) expect(logger).not.toHaveBeenCalled();
  });
});
