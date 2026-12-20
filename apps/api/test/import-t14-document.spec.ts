/** 用文件工具驗收真實虛構檔、拒收及故障判分。 */
import { runDocumentCli, runDocumentGuards } from './import-t14-document';

jest.setTimeout(90_000);

// 走既有解碼、逐頁確認及暫存。報表須能區分 3 份文件和各種差異。
describe('T14d 文件離線核對', () => {
  it('逐份核對 37 頁及 1308 筆草稿，掃描版另計', async () => {
    const lines: string[] = [];
    expect(await runDocumentCli([], (line) => lines.push(line))).toBe(0);
    const samples = [
      ['BANK_PDF', 2, 11, 1],
      ['CARD_PDF', 33, 1286, 0],
      ['BANK_SCAN_PDF', 2, 11, 1],
    ] as const;
    for (const [sample, pages, drafts, continued] of samples) {
      expect(lines).toEqual(
        expect.arrayContaining([
          `${sample} PAGES ${pages}`,
          `${sample} DELIVERIES ${pages}`,
          `${sample} PREVIEW_MATCH ${pages}`,
          `${sample} PEAK 1`,
          `${sample} DRAFTS ${drafts}`,
          `${sample} CONTINUED_DRAFTS ${continued}`,
          `${sample} MERCHANT UNVERIFIED ${drafts}`,
          `${sample} PAGE_END ${pages} ${pages} 0`,
          `${sample} PAGE_JOIN ${pages - 1} ${pages - 1} 0`,
          `${sample} PAGE_ORDER ${pages} ${pages} 0`,
          ...[
            'MISSING',
            'EXTRA',
            'DUPLICATE',
            'DATE',
            'AMOUNT',
            'DIRECTION',
            'ROW_ORDER',
            'POSITION',
          ].map((check) => `${sample} ${check} ${drafts} ${drafts} 0`),
        ]),
      );
    }
    expect(lines).toEqual(expect.arrayContaining(['PRIMARY DRAFTS 1297', 'ALL CROSS_LEDGER 0']));
    expect(lines.every((line) => /^[A-Z0-9_ ]+$/.test(line))).toBe(true);
  });

  it.each([
    ['missing-page-end', ['CARD_PDF MISSING 1286 1285 1', 'CARD_PDF PAGE_END 33 32 1']],
    ['header-as-row', ['BANK_PDF EXTRA 12 11 1', 'BANK_PDF DUPLICATE 12 12 0']],
    ['duplicate-continuation', ['BANK_PDF EXTRA 12 11 1', 'BANK_PDF DUPLICATE 12 11 1']],
    ['shift-row', ['BANK_PDF POSITION 11 10 1', 'BANK_PDF EXTRA 11 10 1']],
  ])('從辨識替身注入 %s 後列出實際差異', async (fault, expected) => {
    const lines: string[] = [];
    expect(await runDocumentCli([fault], (line) => lines.push(line))).toBe(1);
    expect(lines).toEqual(expect.arrayContaining(expected));
    expect(lines.some((line) => line.startsWith('BANK_SCAN_PDF'))).toBe(false);
  });

  it('無效參數只輸出固定代號', async () => {
    const lines: string[] = [];
    expect(await runDocumentCli(['unknown'], (line) => lines.push(line))).toBe(2);
    expect(lines).toEqual(['T14D_INVALID_ARGUMENT']);
  });

  it('漏審、改遮蔽與失權皆阻止交付，錯頁及越界座標皆不發布', async () => {
    expect(await runDocumentGuards()).toEqual({
      unreviewed: { confirmed: false, deliveries: 0 },
      staleRedaction: { confirmed: false, deliveries: 0 },
      revoked: { deliveries: 0, pagesDone: 0, drafts: 0 },
      wrongPage: {
        deliveries: 1,
        pagesDone: 0,
        drafts: 0,
        failureCode: 'IMPORT_PROCESSING_FAILED',
      },
      outOfBounds: {
        deliveries: 1,
        pagesDone: 0,
        drafts: 0,
        failureCode: 'IMPORT_PROCESSING_FAILED',
      },
    });
  });
});
