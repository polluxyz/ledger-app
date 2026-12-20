/** 離線驗證 7 類評分、異常對位和命令列輸出。 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { loadScoreInput, runScoreCli, scoreImports } from './import-t14-score';

function count(total: number, incorrect = 0) {
  return { total, correct: total - incorrect, incorrect };
}

// 用獨立筆數與頁數校驗分母，再換入異常結果檢查來源位置。
describe('T14 逐列評分', () => {
  it('7 類都有逐列分母與正誤數，並核對多頁末列和頁界', () => {
    const scored = scoreImports(loadScoreInput());
    const inventory = {
      BANK_PDF: [2, 11],
      CARD_PDF: [33, 1286],
      ONLINE_IMAGE: [1, 3],
      BANK_CSV: [1, 3],
      APP_JSON: [1, 3],
      PASSBOOK_IMAGE: [1, 2],
      RECEIPT_IMAGE: [1, 1],
    } satisfies Record<keyof typeof scored, [pages: number, rows: number]>;
    for (const sample of Object.keys(inventory) as (keyof typeof inventory)[]) {
      const [pages, rows] = inventory[sample];
      expect(scored[sample]).toEqual({
        MISSING: count(rows),
        EXTRA: count(rows),
        DATE: count(rows),
        AMOUNT: count(rows),
        DIRECTION: count(rows),
        MERCHANT: count(rows),
        CONTINUATION: count(rows),
        ROW_ORDER: count(rows),
        PAGE_ORDER: count(pages),
        PAGE_END: count(pages),
        PAGE_JOIN: count(pages - 1),
      });
    }
  });

  it('保留同日同店等額的 2 筆交易，並抓出重複位置補缺列', () => {
    const input = loadScoreInput();
    const rows = input.ONLINE_IMAGE[0]!.rows;
    rows[1] = { ...rows[0]! };
    const result = scoreImports(input).ONLINE_IMAGE;
    expect(result.MISSING).toEqual(count(3, 1));
    expect(result.EXTRA).toEqual(count(3, 1));
    expect(result.MERCHANT).toEqual(count(3, 1));
    expect(result.ROW_ORDER).toEqual(count(2));
  });

  it('用同一份結果重複第 1 頁時，仍抓出缺少第 2 頁', () => {
    const input = loadScoreInput();
    input.BANK_PDF[1] = structuredClone(input.BANK_PDF[0]!);
    const result = scoreImports(input).BANK_PDF;
    expect(result.MISSING).toEqual(count(11, 5));
    expect(result.EXTRA).toEqual(count(12, 6));
    expect(result.CONTINUATION).toEqual(count(11, 6));
    expect(result.PAGE_ORDER).toEqual(count(2, 1));
    expect(result.PAGE_END).toEqual(count(2, 1));
    expect(result.PAGE_JOIN).toEqual(count(1, 1));
  });

  it('保留筆數與內容時，錯誤的跨頁續列位置仍會失敗', () => {
    const input = loadScoreInput();
    input.BANK_PDF[0]!.rows.at(-1)!.continuesAt = { page: 2, row: 3 };
    const result = scoreImports(input).BANK_PDF;
    expect(result.MISSING).toEqual(count(11));
    expect(result.EXTRA).toEqual(count(11));
    expect(result.AMOUNT).toEqual(count(11));
    expect(result.CONTINUATION).toEqual(count(11, 1));
    expect(result.PAGE_END).toEqual(count(2, 1));
    expect(result.PAGE_JOIN).toEqual(count(1, 1));
  });

  it('卡單的 33 個末列和 32 個頁界都會檢查', () => {
    const input = loadScoreInput();
    for (const page of input.CARD_PDF) page.rows.at(-1)!.amount! += 1n;
    const result = scoreImports(input).CARD_PDF;
    expect(result.MISSING).toEqual(count(1286));
    expect(result.EXTRA).toEqual(count(1286));
    expect(result.AMOUNT).toEqual(count(1286, 33));
    expect(result.PAGE_END).toEqual(count(33, 33));
    expect(result.PAGE_JOIN).toEqual(count(32, 32));
  });

  it('檢查每個跨頁頁界的後頁首列', () => {
    const input = loadScoreInput();
    for (const page of input.CARD_PDF.slice(1)) page.rows[0]!.date = undefined;
    const result = scoreImports(input).CARD_PDF;
    expect(result.DATE).toEqual(count(1286, 32));
    expect(result.PAGE_END).toEqual(count(33));
    expect(result.PAGE_JOIN).toEqual(count(32, 32));
  });

  it('相鄰頁互換或多出空頁時仍會失敗', () => {
    const input = loadScoreInput();
    const [first, second] = input.CARD_PDF;
    input.CARD_PDF.splice(0, 2, second!, first!);
    input.CARD_PDF.push({ page: 34, rows: [] });
    const result = scoreImports(input).CARD_PDF;
    expect(result.MISSING).toEqual(count(1286));
    expect(result.EXTRA).toEqual(count(1286));
    expect(result.ROW_ORDER).toEqual(count(1286, 80));
    expect(result.PAGE_ORDER).toEqual(count(34, 3));
    expect(result.PAGE_JOIN).toEqual(count(32, 2));
  });

  it('同頁相同內容的列互換時仍會計算位置順序', () => {
    const input = loadScoreInput();
    const rows = input.ONLINE_IMAGE[0]!.rows;
    rows.splice(0, 2, rows[1]!, rows[0]!);
    const result = scoreImports(input).ONLINE_IMAGE;
    expect(result.MISSING).toEqual(count(3));
    expect(result.EXTRA).toEqual(count(3));
    expect(result.ROW_ORDER).toEqual(count(3, 2));
    expect(result.DATE).toEqual(count(3));
  });

  it('允許用自備資料取代待評結果，漏給樣本時仍保留答案分母', () => {
    const result = scoreImports({ APP_JSON: [{ page: 1, rows: [] }] });
    expect(result.APP_JSON.MISSING).toEqual(count(3, 3));
    expect(result.APP_JSON.EXTRA).toEqual(count(0));
    expect(result.APP_JSON.MERCHANT).toEqual(count(3, 3));
    expect(result.CARD_PDF.MISSING).toEqual(count(1286, 1286));
    expect(result.CARD_PDF.PAGE_ORDER).toEqual(count(33, 33));
  });
});

// 驗證無參數與 6 種故障的輸出，並避免印出參數或交易資料。
describe('T14 命令列', () => {
  it('基線成功，且輸出只含固定代號與統計', () => {
    const output: string[] = [];
    expect(runScoreCli([], (line) => output.push(line))).toBe(0);
    expect(output).toContain('BANK_CSV CSV PAGES 1');
    expect(output).toContain('APP_JSON JSON PAGES 1');
    expect(output).toContain('ALL MODEL_CALLS 0');
    expect(output).toContain('ALL PAGE_END 40 40 0');
    expect(output).toContain('ALL PAGE_JOIN 33 33 0');
    const sample =
      '(BANK_PDF|CARD_PDF|ONLINE_IMAGE|BANK_CSV|APP_JSON|PASSBOOK_IMAGE|RECEIPT_IMAGE)';
    const check =
      '(MISSING|EXTRA|DATE|AMOUNT|DIRECTION|MERCHANT|CONTINUATION|ROW_ORDER|PAGE_ORDER|PAGE_END|PAGE_JOIN)';
    const allowed = new RegExp(
      `^(${sample} (SIMULATED|CSV|JSON) PAGES \\d+|(${sample}|ALL) ${check} \\d+ \\d+ \\d+|ALL MODEL_CALLS 0)$`,
    );
    expect(output).toHaveLength(96);
    for (const line of output) expect(line).toMatch(allowed);
  });

  it.each([
    ['missing', 'ALL MISSING 1309 1308 1'],
    ['extra', 'ALL EXTRA 1310 1309 1'],
    ['date', 'ALL DATE 1309 1308 1'],
    ['amount', 'ALL AMOUNT 1309 1308 1'],
    ['direction', 'ALL DIRECTION 1309 1308 1'],
    ['merchant', 'ALL MERCHANT 1309 1308 1'],
  ])('故障參數 %s 以差異結束', (fault, expected) => {
    const output: string[] = [];
    expect(runScoreCli([fault], (line) => output.push(line))).toBe(1);
    expect(output).toContain(expected);
  });

  it.each([['private/path'], ['constructor'], ['missing', 'extra']].map((args) => ({ args })))(
    '無效參數只印固定代號',
    ({ args }) => {
      const output: string[] = [];
      expect(runScoreCli(args, (line) => output.push(line))).toBe(2);
      expect(output).toEqual(['INVALID_ARGS']);
    },
  );

  it('載入評分模組時沒有執行命令列', () => {
    const result = spawnSync(
      process.execPath,
      ['-r', require.resolve('ts-node/register'), '-e', 'require("./test/import-t14-score")'],
      { cwd: join(__dirname, '..'), encoding: 'utf8', timeout: 15_000 },
    );
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).toBe('');
  });
});
