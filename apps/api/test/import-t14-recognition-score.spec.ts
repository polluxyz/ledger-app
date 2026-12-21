/** 用虛構原始列測試模型評分，逐項注入缺漏與辨識錯誤。 */
import { documents } from '../src/imports/fixtures/sources.fixture-spec';
import {
  scoreRecognition,
  type RecognitionRow,
  type RecognitionSample,
} from './import-t14-recognition-score';
import { money, parseSourceCents } from './import-t14-score';

const fixtureFiles = {
  BANK_PDF: 'historical-bank.pdf',
  BANK_SCAN_PDF: 'historical-bank-scan.pdf',
  CARD_PDF: 'historical-card.pdf',
} satisfies Record<RecognitionSample, string>;

interface ModelPage {
  page: number;
  rows: RecognitionRow[];
}

// 待評資料取自檔案產生器的原始列，評分答案則取自人工答案。
function modelPages(sample: RecognitionSample, lastPage: number): ModelPage[] {
  const card = sample === 'CARD_PDF';
  const fixture = documents().find(({ file }) => file === fixtureFiles[sample])!;
  return fixture.pages.slice(0, lastPage).map((lines, pageIndex): ModelPage => {
    const page = pageIndex + 1;
    const rows: RecognitionRow[] = [];
    for (const [rowIndex, cells] of lines.entries()) {
      const [ref, date, , , deposit, withdrawal] = cells;
      const tail = ref === 'B06+';
      if (rowIndex === 0 || (!date && !tail)) continue;
      const currency = cells[card ? 4 : 3];
      const rawDescription = cells[card ? 3 : 2];
      const amount = parseSourceCents(card ? cells[5] : withdrawal ? `-${withdrawal}` : deposit);
      const row = rowIndex + 1;
      rows.push({
        page,
        row,
        ref,
        date,
        rawDescription,
        currency,
        amountMinor: amount === undefined ? undefined : Number(amount),
        direction: amount === undefined ? undefined : money(amount, currency).direction,
        positions: [{ page, row }],
        continuation: ref === 'B06' ? 'HEAD' : tail ? 'TAIL' : undefined,
      });
    }
    return { page, rows };
  });
}

function count(total: number, incorrect = 0) {
  return { total, correct: total - incorrect, incorrect };
}

function replaceRow(page: ModelPage, index: number, changes: Partial<RecognitionRow>): void {
  page.rows[index] = { ...page.rows[index]!, ...changes };
}

// 確認補頁的商家錯誤只進入累計，且能核對兩輪的交界。
describe('T14k 卡單計分', () => {
  it('全份分母為 1286，第 2 輪單獨為 366', () => {
    const pages = modelPages('CARD_PDF', 33);
    const cumulative = scoreRecognition('CARD_PDF', 33, pages);
    const current = scoreRecognition('CARD_PDF', 33, pages.slice(23), { firstPage: 24 });
    expect(cumulative).toMatchObject({
      fields: { merchant: count(1286) },
      pageEnds: count(33),
      cardBoundaries: count(32),
      passed: true,
    });
    expect(current).toMatchObject({
      fields: { merchant: count(366) },
      pageEnds: count(10),
      cardBoundaries: count(9),
      passed: true,
    });
  });

  it.each([12, 13])('累計商家錯 %i 筆時使用整份額度', (errors) => {
    const pages = modelPages('CARD_PDF', 24);
    replaceRow(pages[23]!, 0, { rawDescription: null });
    const result = scoreRecognition('CARD_PDF', 24, pages, { previousMerchantErrors: errors - 1 });
    expect(result.fields.merchant).toEqual(count(960, errors));
    expect(result.passed).toBe(errors === 12);
  });

  it.each([
    [7, 39],
    [8, 0],
    [23, 39],
    [24, 0],
  ])('第 %i 頁的邊界錯誤扣 1 處', (page, index) => {
    const pages = modelPages('CARD_PDF', 24);
    replaceRow(pages[page - 1]!, index, { date: '2099-01-01' });
    const result = scoreRecognition('CARD_PDF', 24, pages);
    expect(result.cardBoundaries).toEqual(count(23, 1));
    expect(result.passed).toBe(false);
  });
});

// 逐份確認固定分母，並用原始摘要的細微差異檢查門檻。
describe('T14h 交易與商家分母', () => {
  const inventory = [
    ['BANK_PDF', 2, 11, 1, 0],
    ['BANK_SCAN_PDF', 2, 11, 1, 0],
    ['CARD_PDF', 7, 280, 0, 6],
  ] as const;

  it.each(inventory)('%s 正確結果通過全部計分', (sample, lastPage, rows, bankJoin, cardJoin) => {
    const result = scoreRecognition(sample, lastPage, modelPages(sample, lastPage));
    expect(result).toEqual({
      sample,
      lastPage,
      missing: 0,
      extra: 0,
      duplicate: 0,
      fields: {
        date: count(rows),
        amount: count(rows),
        currency: count(rows),
        direction: count(rows),
        position: count(rows),
        merchant: count(rows),
        order: count(rows),
      },
      pageOrder: count(lastPage),
      pageEnds: count(lastPage),
      bankContinuation: count(bankJoin),
      cardBoundaries: count(cardJoin),
      passed: true,
    });
  });

  it('漏掉中間 1 列，後續各列的欄位、順序和頁界仍正確', () => {
    const pages = modelPages('CARD_PDF', 7);
    pages[3]!.rows.splice(20, 1);
    const result = scoreRecognition('CARD_PDF', 7, pages);
    expect(result).toMatchObject({ missing: 1, extra: 0, duplicate: 0, passed: false });
    for (const field of Object.values(result.fields)) expect(field).toEqual(count(280, 1));
    expect(result.pageEnds).toEqual(count(7));
    expect(result.cardBoundaries).toEqual(count(6));
  });

  it.each([
    [1, 40],
    [3, 120],
    [7, 280],
  ])('卡單累計至第 %i 頁時，摘要錯 2 筆通過、錯 3 筆失敗', (lastPage, total) => {
    const pages = modelPages('CARD_PDF', lastPage);
    replaceRow(pages[0]!, 1, { rawDescription: `${pages[0]!.rows[1]!.rawDescription} ` });
    replaceRow(pages[0]!, 2, { rawDescription: null });
    const passing = scoreRecognition('CARD_PDF', lastPage, pages);
    expect(passing.fields.merchant).toEqual(count(total, 2));
    expect(passing.passed).toBe(true);

    replaceRow(pages[0]!, 3, { rawDescription: pages[0]!.rows[3]!.rawDescription!.toLowerCase() });
    const failing = scoreRecognition('CARD_PDF', lastPage, pages);
    expect(failing.fields.merchant).toEqual(count(total, 3));
    expect(failing.passed).toBe(false);
  });

  it('卡單頁界上的 2 個摘要錯誤仍計入累計額度', () => {
    const pages = modelPages('CARD_PDF', 7);
    replaceRow(pages[0]!, 39, { rawDescription: null });
    replaceRow(pages[1]!, 0, { rawDescription: null });
    const result = scoreRecognition('CARD_PDF', 7, pages);
    expect(result.fields.merchant).toEqual(count(280, 2));
    expect(result.pageEnds).toEqual(count(7));
    expect(result.cardBoundaries).toEqual(count(6));
    expect(result.passed).toBe(true);
  });

  it.each(['BANK_PDF', 'BANK_SCAN_PDF'] as const)('%s 商家 10/11 失敗', (sample) => {
    const pages = modelPages(sample, 2);
    replaceRow(pages[0]!, 1, { rawDescription: null });
    const result = scoreRecognition(sample, 2, pages);
    expect(result.fields.merchant).toEqual(count(11, 1));
    expect(result.passed).toBe(false);
  });

  it('序列化結果只含樣本代號與統計', () => {
    const pages = modelPages('BANK_PDF', 2);
    const row = pages[0]!.rows[2]!;
    pages[0]!.rows.push({ ...row, ref: 'UNKNOWN-PRIVATE-REF' });
    const result = JSON.stringify(scoreRecognition('BANK_PDF', 2, pages));
    for (const value of [
      row.ref,
      row.rawDescription,
      row.amountMinor,
      row.date,
      'UNKNOWN-PRIVATE-REF',
    ]) {
      expect(result).not.toContain(String(value));
    }
    expect(result).toContain('BANK_PDF');
  });
});

// 改動每列或頁組的不同欄位，確認誤增、來源重複和欄位錯誤各自列出。
describe('T14h 配對、來源與順序', () => {
  it.each([undefined, '', 'UNKNOWN'])('缺少有效 Ref（%s）的列計為誤增', (ref) => {
    const pages = modelPages('CARD_PDF', 1);
    pages[0]!.rows.splice(2, 0, {
      ...pages[0]!.rows[2]!,
      ref,
      row: 42,
      positions: [{ page: 1, row: 42 }],
    });
    const result = scoreRecognition('CARD_PDF', 1, pages);
    expect(result).toMatchObject({ missing: 0, extra: 1, duplicate: 0, passed: false });
    expect(result.fields.order).toEqual(count(40));
  });

  it('重複 Ref 計為誤增，重複佔用來源另外計數', () => {
    const pages = modelPages('CARD_PDF', 1);
    const row = pages[0]!.rows[2]!;
    pages[0]!.rows.splice(2, 0, row, { ...row, row: 42, positions: [{ page: 1, row: 42 }] });
    const result = scoreRecognition('CARD_PDF', 1, pages);
    expect(result).toMatchObject({ missing: 0, extra: 2, duplicate: 1, passed: false });
  });

  it('不同 Ref 共用來源時，仍回報重複來源', () => {
    const pages = modelPages('CARD_PDF', 1);
    replaceRow(pages[0]!, 1, { positions: pages[0]!.rows[0]!.positions });
    const result = scoreRecognition('CARD_PDF', 1, pages);
    expect(result).toMatchObject({ missing: 0, extra: 0, duplicate: 1, passed: false });
    expect(result.fields.position).toEqual(count(40, 1));
  });

  it('互換 2 筆同頁交易，只影響這 2 筆的順序', () => {
    const pages = modelPages('CARD_PDF', 1);
    const { rows } = pages[0]!;
    rows.splice(2, 2, rows[3]!, rows[2]!);
    const result = scoreRecognition('CARD_PDF', 1, pages);
    expect(result.fields.order).toEqual(count(40, 2));
    expect(result.fields.position).toEqual(count(40));
    expect(result.passed).toBe(false);
  });

  it('互換頁次並附加空頁時，頁順序分開計分', () => {
    const [first, second, third] = modelPages('CARD_PDF', 3);
    const result = scoreRecognition('CARD_PDF', 3, [
      second!,
      first!,
      third!,
      { page: 4, rows: [] },
    ]);
    expect(result.pageOrder).toEqual(count(4, 3));
    expect(result.fields.order).toEqual(count(120, 80));
    expect(result.passed).toBe(false);
  });

  const fieldFaults: [
    string,
    Partial<RecognitionRow>,
    keyof ReturnType<typeof scoreRecognition>['fields'],
  ][] = [
    ['原頁碼', { page: 2 }, 'position'],
    ['原列號', { row: 42 }, 'position'],
    ['來源位置', { positions: [{ page: 1, row: 42 }] }, 'position'],
    ['日期', { date: '2099-01-01' }, 'date'],
    ['金額', { amountMinor: -40_901 }, 'amount'],
    ['小數金額', { amountMinor: -40_900.5 }, 'amount'],
    ['幣別', { currency: 'USD' }, 'currency'],
    ['方向', { direction: 'IN' }, 'direction'],
  ];

  it.each(fieldFaults)('同一 Ref 的%s錯誤只扣對應欄位', (_, changes, field) => {
    const pages = modelPages('CARD_PDF', 1);
    replaceRow(pages[0]!, 2, changes);
    const result = scoreRecognition('CARD_PDF', 1, pages);
    expect(result).toMatchObject({ missing: 0, extra: 0, duplicate: 0, passed: false });
    for (const [name, score] of Object.entries(result.fields)) {
      expect(score).toEqual(count(40, name === field ? 1 : 0));
    }
  });
});

// 以第 1、2 頁的銀行續行和卡單首末列分別驗證兩種頁界。
describe('T14h 銀行續行與卡單頁界', () => {
  const bankFaults: [string, (pages: ModelPage[]) => void, number][] = [
    ['拆成兩筆 B06', (pages) => replaceRow(pages[1]!, 0, { ref: 'B06' }), 1],
    ['漏掉續行', (pages) => pages[1]!.rows.shift(), 0],
    ['續行位置錯誤', (pages) => replaceRow(pages[1]!, 0, { positions: [{ page: 2, row: 42 }] }), 0],
    ['B06+ 列成另一筆交易', (pages) => replaceRow(pages[1]!, 0, { continuation: null }), 1],
    ['續行金額錯誤', (pages) => replaceRow(pages[1]!, 0, { amountMinor: -800 }), 0],
    ['續行幣別錯誤', (pages) => replaceRow(pages[1]!, 0, { currency: 'USD' }), 0],
    ['續行方向錯誤', (pages) => replaceRow(pages[1]!, 0, { direction: 'IN' }), 0],
    ['主列位置錯誤', (pages) => replaceRow(pages[0]!, 5, { row: 42 }), 0],
    ['有效續行出現兩次', (pages) => pages[1]!.rows.push(pages[1]!.rows[0]!), 1],
  ];

  it.each(bankFaults)('銀行 %s 時，B06 計為錯誤', (_, change, extra) => {
    const pages = modelPages('BANK_PDF', 2);
    change(pages);
    const result = scoreRecognition('BANK_PDF', 2, pages);
    expect(result).toMatchObject({ missing: 0, extra, passed: false });
    expect(result.bankContinuation).toEqual(count(1, 1));
    expect(result.cardBoundaries).toEqual(count(0));
  });

  it.each(['BANK_PDF', 'BANK_SCAN_PDF'] as const)('%s 續行日期須為空', (sample) => {
    const pages = modelPages(sample, 2);
    for (const date of [undefined, null, '', ' \t\n ']) {
      replaceRow(pages[1]!, 0, { date });
      const result = scoreRecognition(sample, 2, pages);
      expect(result.fields.date).toEqual(count(11));
      expect(result.passed).toBe(true);
    }
    for (const date of [pages[0]!.rows[5]!.date!, '2099-12-31']) {
      replaceRow(pages[1]!, 0, { date });
      const result = scoreRecognition(sample, 2, pages);
      expect(result.fields.date).toEqual(count(11, 1));
      expect(result.passed).toBe(false);
    }
  });

  it.each(['BANK_PDF', 'BANK_SCAN_PDF'] as const)(
    '%s 主列金額與方向須為空、幣別須相符',
    (sample) => {
      const pages = modelPages(sample, 2);
      const head = pages[0]!.rows[5]!;
      const tail = pages[1]!.rows[0]!;
      for (const blank of [undefined, null, '', ' \t\n ']) {
        replaceRow(pages[0]!, 5, { amountMinor: blank, direction: blank });
        expect(scoreRecognition(sample, 2, pages).passed).toBe(true);
      }

      const faults = [
        [{ amountMinor: tail.amountMinor }, 'amount'],
        [{ direction: tail.direction }, 'direction'],
        [{ currency: null }, 'currency'],
        [{ currency: 'USD' }, 'currency'],
      ] as const;
      for (const [changes, field] of faults) {
        pages[0]!.rows[5] = { ...head, ...changes };
        const result = scoreRecognition(sample, 2, pages);
        for (const check of ['amount', 'direction', 'currency'] as const) {
          expect(result.fields[check]).toEqual(count(11, check === field ? 1 : 0));
        }
        expect(result.passed).toBe(false);
      }
    },
  );

  it('B06 以主列摘要計分', () => {
    const pages = modelPages('BANK_PDF', 2);
    const tailDescription = pages[1]!.rows[0]!.rawDescription;
    replaceRow(pages[1]!, 0, { rawDescription: null });
    expect(scoreRecognition('BANK_PDF', 2, pages).fields.merchant).toEqual(count(11));
    replaceRow(pages[0]!, 5, { rawDescription: tailDescription });
    const result = scoreRecognition('BANK_PDF', 2, pages);
    expect(result.fields.merchant).toEqual(count(11, 1));
    expect(result.bankContinuation).toEqual(count(1));
    expect(result.passed).toBe(false);
  });

  it.each([
    [0, 39, 1],
    [1, 0, 0],
  ])('卡單頁界第 %i 組第 %i 列錯誤時，頁界只扣 1 處', (pageIndex, index, wrongEnds) => {
    const pages = modelPages('CARD_PDF', 7);
    replaceRow(pages[pageIndex]!, index, { date: '2099-01-01' });
    const result = scoreRecognition('CARD_PDF', 7, pages);
    expect(result.pageEnds).toEqual(count(7, wrongEnds));
    expect(result.cardBoundaries).toEqual(count(6, 1));
    expect(result.bankContinuation).toEqual(count(0));
    expect(result.passed).toBe(false);
  });

  it('每次呼叫只加入新頁，依序以 40、120、280 筆計分', () => {
    const pages = modelPages('CARD_PDF', 7);
    const received: ModelPage[] = [];
    for (const [lastPage, total] of [
      [1, 40],
      [3, 120],
      [7, 280],
    ] as const) {
      received.push(...pages.slice(received.length, lastPage));
      const result = scoreRecognition('CARD_PDF', lastPage, received);
      expect(result.fields.merchant).toEqual(count(total));
      expect(result.pageEnds).toEqual(count(lastPage));
      expect(result.cardBoundaries).toEqual(count(lastPage - 1));
      expect(result.passed).toBe(true);
    }
  });

  it('未交付要求頁數時，仍用要求頁數決定分母', () => {
    const result = scoreRecognition('CARD_PDF', 3, modelPages('CARD_PDF', 1));
    expect(result.fields.merchant).toEqual(count(120, 80));
    expect(result.pageEnds).toEqual(count(3, 2));
    expect(result).toMatchObject({ missing: 80, extra: 0, passed: false });
  });
});
