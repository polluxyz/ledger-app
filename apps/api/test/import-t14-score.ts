/** 用虛構樣本離線核對辨識結果。答案與待評資料各自建立。 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  bankContinuation,
  historicalCardAnswer,
  receiptAnswer,
  shortAnswers,
  type ExpectedRow,
} from '../src/imports/fixtures/answers.fixture-spec';
import { documents, type FixtureDocument } from '../src/imports/fixtures/sources.fixture-spec';
import { convertImportTable } from '../src/imports/import-table';
import { readImportTable } from '../src/imports/import-table-reader';

const samples = {
  BANK_PDF: { file: 'historical-bank.pdf', source: 'SIMULATED' },
  CARD_PDF: { file: 'historical-card.pdf', source: 'SIMULATED' },
  ONLINE_IMAGE: { file: 'online-top.png', source: 'SIMULATED' },
  BANK_CSV: { file: 'bank-export.csv', source: 'CSV' },
  APP_JSON: { file: 'app-export.json', source: 'JSON' },
  PASSBOOK_IMAGE: { file: 'passbook-scan.jpg', source: 'SIMULATED' },
  RECEIPT_IMAGE: { file: 'receipt.png', source: 'SIMULATED' },
} as const;

type SampleId = keyof typeof samples;
const sampleIds = Object.keys(samples) as SampleId[];

export interface Position {
  page: number;
  row: number;
}

export interface ScoredRow {
  row: number;
  date?: string;
  amount?: bigint;
  currency?: string;
  direction?: 'IN' | 'OUT' | 'ZERO';
  // null 表示來源沒有商家欄。undefined 表示待評結果漏填欄位。
  merchant?: string | null;
  continuesAt?: Position;
}

export interface ScoredPage {
  page: number;
  rows: ScoredRow[];
}

export type ScoreInput = Partial<Record<SampleId, readonly ScoredPage[]>>;

type Money = Pick<ScoredRow, 'amount' | 'direction' | 'currency'>;

export function money(signedCents: bigint, currency: string | undefined): Money {
  if (signedCents < 0n) return { amount: -signedCents, direction: 'OUT', currency };
  return { amount: signedCents, direction: signedCents === 0n ? 'ZERO' : 'IN', currency };
}

// 既有答案只有來源位置、金額和幣別。日期與商家在此人工補齊。
// 記帳 App 匯出沒有商家欄。卡單採消費日。收據採實付總額與店名。
const shortFields = {
  BANK_PDF: [
    [
      ['2020-03-01', 'Salary'],
      ['2020-03-02', 'Rent'],
      ['2020-03-03', 'Buyout'],
      ['2020-03-04', 'Interest'],
      ['2020-03-05', 'Cafe'],
      ['2020-03-06', 'Transfer out (continued)'],
    ],
    [
      ['2020-03-07', 'Cash deposit'],
      ['2020-03-08', 'Taxi'],
      ['2020-03-09', 'Refund'],
      ['2020-03-10', 'Card payment'],
      ['2020-03-11', 'Service fee'],
    ],
  ],
  ONLINE_IMAGE: [
    [
      ['2023-01-03', 'Tea Shop'],
      ['2023-01-03', 'Tea Shop'],
      ['2023-01-05', 'Refund'],
    ],
  ],
  BANK_CSV: [
    [
      ['2023-02-01', 'Transfer, incoming'],
      ['2023-02-02', 'Service charge'],
      ['2023-02-03', 'Bookshop'],
    ],
  ],
  APP_JSON: [
    [
      ['2023-03-01', null],
      ['2023-03-02', null],
      ['2023-03-03', null],
    ],
  ],
  PASSBOOK_IMAGE: [
    [
      ['2023-04-02', 'Cash'],
      ['2023-04-05', 'Fee'],
    ],
  ],
  RECEIPT_IMAGE: [[['2023-05-01', 'Kite Grocery']]],
} satisfies Record<Exclude<SampleId, 'CARD_PDF'>, [string, string | null][][]>;

const cardSpecialMerchants = [
  'Partial refund',
  'Appliance installment 02/06; original TWD 3024',
  'USD 12.34; TWD settlement includes fee',
  'Card payment',
];

export function expectedPages(sample: SampleId): ScoredPage[] {
  const answers: ExpectedRow[][] =
    sample === 'CARD_PDF' ? historicalCardAnswer() : shortAnswers[samples[sample].file];
  return answers.map((entries, pageIndex) => {
    const page = pageIndex + 1;
    const rows: ScoredRow[] = [];
    for (const [rowIndex, [, currency, cents, fate]] of entries.entries()) {
      const row = rowIndex + 1;
      const isBankStart = sample === 'BANK_PDF' && fate === 'continuation';
      const isBankEnd =
        sample === 'BANK_PDF' &&
        page === bankContinuation.positions[1]!.page &&
        row === bankContinuation.positions[1]!.row;
      const isReceiptTotal = sample === 'RECEIPT_IMAGE' && fate === 'subtotal';
      if (isBankEnd || (fate && fate !== 'recognition-only' && !isBankStart && !isReceiptTotal))
        continue;

      const [date, merchant] =
        sample === 'CARD_PDF'
          ? ['2021-07-14', (page === 1 && cardSpecialMerchants[row - 2]) || 'Bookshop']
          : shortFields[sample][pageIndex]![rows.length]!;
      let signedCents = cents;
      if (isBankStart) signedCents = bankContinuation.amount;
      if (isReceiptTotal) signedCents = -receiptAnswer[0]![0]!.amount;
      if (signedCents === undefined) throw new Error('ANSWER_AMOUNT_MISSING');
      rows.push({
        row,
        date,
        merchant,
        amount: BigInt(Math.abs(signedCents)),
        currency,
        direction: signedCents < 0 ? 'OUT' : signedCents > 0 ? 'IN' : 'ZERO',
        ...(isBankStart ? { continuesAt: bankContinuation.positions[1] } : {}),
      });
    }
    return { page, rows };
  });
}

function localTable(file: string, format: 'CSV' | 'JSON'): ScoredPage[] {
  const bytes = readFileSync(join(__dirname, '../src/imports/fixtures/files', file));
  const table = readImportTable(bytes, format);
  const converted = convertImportTable(table);
  if (converted.status !== 'MAPPED') throw new Error('TABLE_NOT_MAPPED');
  const { page } = converted;
  const sources = new Map(page.rows.map((row) => [row.ordinal, row]));
  const rawRows = new Map(table.rows.map((row) => [row.row, row]));
  const detailsColumn = table.headers.indexOf('Details');
  const rows = (page.drafts ?? []).map((draft): ScoredRow => {
    const position = sources.get(draft.rowOrdinals[0]!)?.positions[0];
    if (!position || !('sheet' in position)) throw new Error('TABLE_POSITION_MISSING');
    const details = rawRows.get(position.row)?.cells[detailsColumn];
    return {
      row: position.row,
      date: draft.date,
      merchant: format === 'JSON' ? null : typeof details === 'string' ? details : undefined,
      ...(draft.amountMinor === undefined ? {} : money(BigInt(draft.amountMinor), draft.currency)),
    };
  });
  return [{ page: page.page, rows }];
}

export function parseSourceCents(text: string | undefined): bigint | undefined {
  if (!text) return;
  const parts = /^(-?\d+)(?:\.(\d{1,2}))?$/.exec(text.replaceAll(',', ''));
  if (parts) return BigInt(parts[1]! + (parts[2] ?? '').padEnd(2, '0'));
}

function sourceMoney(text: string | undefined, currency: string | undefined): Money {
  const cents = parseSourceCents(text);
  return cents === undefined ? {} : money(cents, currency);
}

// 文件與圖片只模擬辨識後的列。資料來自產生檔案前的原始列。
function simulatedPages(
  sample: SampleId,
  { pages, title, caption }: FixtureDocument,
): ScoredPage[] {
  return pages.map((entries, pageIndex) => {
    const page = pageIndex + 1;
    const rows: ScoredRow[] = [];
    for (const [rowIndex, cells] of entries.entries()) {
      const row = rowIndex + 1;
      if (row === 1) continue;
      switch (sample) {
        case 'BANK_PDF': {
          const [reference, date, merchant, currency, deposit, debit] = cells;
          if (!date) break;
          const nextPage = pages[pageIndex + 1];
          // 只接續後頁有相同來源標記的列，並保留該列的位置。
          const nextIndex = nextPage?.findIndex(([next]) => next === `${reference}+`) ?? -1;
          const next = nextPage?.[nextIndex];
          const withdrawal = debit || next?.[5];
          rows.push({
            row,
            date,
            merchant,
            ...sourceMoney(withdrawal ? `-${withdrawal}` : deposit, currency),
            ...(next ? { continuesAt: { page: page + 1, row: nextIndex + 1 } } : {}),
          });
          break;
        }
        case 'CARD_PDF': {
          const [, date, , merchant, currency, net] = cells;
          if (date) rows.push({ row, date, merchant, ...sourceMoney(net, currency) });
          break;
        }
        case 'ONLINE_IMAGE': {
          const [, date, merchant, currency, net, status] = cells;
          if (status === 'Posted')
            rows.push({ row, date, merchant, ...sourceMoney(net, currency) });
          break;
        }
        case 'PASSBOOK_IMAGE': {
          const [, date, merchant, currency, debit, deposit] = cells;
          if (debit || deposit)
            rows.push({
              row,
              date,
              merchant,
              ...sourceMoney(debit ? `-${debit}` : deposit, currency),
            });
          break;
        }
        case 'RECEIPT_IMAGE': {
          const [reference, , currency, paid] = cells;
          if (reference === 'Paid')
            rows.push({
              row,
              date: caption,
              merchant: title.split(' | ')[0],
              ...sourceMoney(`-${paid}`, currency),
            });
          break;
        }
      }
    }
    return { page, rows };
  });
}

export function loadScoreInput(): Record<SampleId, ScoredPage[]> {
  const originals = new Map(documents().map((document) => [document.file, document]));
  const result = (sample: SampleId): ScoredPage[] => {
    const { file, source } = samples[sample];
    return source === 'SIMULATED'
      ? simulatedPages(sample, originals.get(file)!)
      : localTable(file, source);
  };
  return Object.fromEntries(sampleIds.map((sample) => [sample, result(sample)])) as Record<
    SampleId,
    ScoredPage[]
  >;
}

const checks = [
  'MISSING',
  'EXTRA',
  'DATE',
  'AMOUNT',
  'DIRECTION',
  'MERCHANT',
  'CONTINUATION',
  'ROW_ORDER',
  'PAGE_ORDER',
  'PAGE_END',
  'PAGE_JOIN',
] as const;

type Check = (typeof checks)[number];
export interface Count {
  total: number;
  correct: number;
  incorrect: number;
}

type Counts = Record<Check, Count>;

function emptyCounts(): Counts {
  return Object.fromEntries(
    checks.map((check) => [check, { total: 0, correct: 0, incorrect: 0 }]),
  ) as Counts;
}

function tally(stats: Counts, check: Check, correct: boolean): void {
  stats[check].total++;
  stats[check][correct ? 'correct' : 'incorrect']++;
}

export function samePosition(left: Position | undefined, right: Position | undefined): boolean {
  return left?.page === right?.page && left?.row === right?.row;
}

const comparisons = {
  DATE: (a: ScoredRow, b: ScoredRow) => a.date === b.date,
  AMOUNT: (a: ScoredRow, b: ScoredRow) => a.amount === b.amount && a.currency === b.currency,
  DIRECTION: (a: ScoredRow, b: ScoredRow) => a.direction === b.direction,
  MERCHANT: (a: ScoredRow, b: ScoredRow) => a.merchant === b.merchant,
  CONTINUATION: (a: ScoredRow, b: ScoredRow) => samePosition(a.continuesAt, b.continuesAt),
};
const fields = Object.keys(comparisons) as (keyof typeof comparisons)[];

function sameBoundaryRow(
  expected: ScoredRow | undefined,
  actual: ScoredRow | undefined,
  comparedFields: readonly (keyof typeof comparisons)[],
): boolean {
  return (
    expected !== undefined &&
    actual !== undefined &&
    expected.row === actual.row &&
    comparedFields.every((field) => comparisons[field](expected, actual))
  );
}

function gradePages(
  expected: readonly ScoredPage[],
  actual: readonly ScoredPage[],
  comparedFields = fields,
): Counts {
  const stats = emptyCounts();
  const expectedRows = new Map<string, ScoredRow>();
  const actualRows = new Map<string, ScoredRow>();
  const actualPages = new Set(actual.map(({ page }) => page));
  for (const { page, rows } of expected)
    for (const row of rows) expectedRows.set(`${page}:${row.row}`, row);

  // 每個來源位置只配對一次。重送與表頭等非交易位置都算誤增。
  for (const { page, rows } of actual) {
    for (const row of rows) {
      const key = `${page}:${row.row}`;
      const matched = expectedRows.has(key) && !actualRows.has(key);
      tally(stats, 'EXTRA', matched);
      if (matched) actualRows.set(key, row);
    }
  }

  for (const [key, answer] of expectedRows) {
    const row = actualRows.get(key);
    tally(stats, 'MISSING', row !== undefined);
    for (const field of comparedFields) {
      const matches = row !== undefined && comparisons[field](answer, row);
      const continuation = row?.continuesAt;
      tally(
        stats,
        field,
        matches &&
          (field !== 'CONTINUATION' || !continuation || actualPages.has(continuation.page)),
      );
    }
  }

  // 漏列與誤增各自計分。順序只比較已配對列的位置序列。
  const orderedMatches = [...expectedRows.keys()].filter((key) => actualRows.has(key));
  [...actualRows.keys()].forEach((key, index) => {
    tally(stats, 'ROW_ORDER', key === orderedMatches[index]);
  });

  for (let index = 0; index < Math.max(expected.length, actual.length); index++) {
    const answer = expected[index];
    const result = actual[index];
    const rightPage = answer?.page === result?.page;
    tally(stats, 'PAGE_ORDER', rightPage);
    if (!answer) continue;
    const rightEnd =
      rightPage && sameBoundaryRow(answer.rows.at(-1), result?.rows.at(-1), comparedFields);
    tally(stats, 'PAGE_END', rightEnd);
    const next = expected[index + 1];
    const nextResult = actual[index + 1];
    if (next)
      tally(
        stats,
        'PAGE_JOIN',
        rightEnd &&
          next.page === nextResult?.page &&
          sameBoundaryRow(next.rows[0], nextResult.rows[0], comparedFields),
      );
  }
  return stats;
}

export function scoreImports(input: ScoreInput): Record<SampleId, Counts> {
  return Object.fromEntries(
    sampleIds.map((sample) => [sample, gradePages(expectedPages(sample), input[sample] ?? [])]),
  ) as Record<SampleId, Counts>;
}

const documentChecks = checks.filter((check) => check !== 'MERCHANT' && check !== 'CONTINUATION');
type DocumentCheck = (typeof documentChecks)[number] | 'POSITION' | 'DUPLICATE';

/** 文件草稿沒有商家欄。沿用逐列計分，另查是否有多筆草稿共用同一來源位置。 */
export function scoreDocumentPages(
  sample: 'BANK_PDF' | 'CARD_PDF',
  pages: readonly ScoredPage[],
): Record<DocumentCheck, Count> {
  const stats = gradePages(
    expectedPages(sample),
    pages,
    fields.filter((field) => field !== 'MERCHANT'),
  );
  const occupied = new Set<string>();
  const duplicate = { total: 0, correct: 0, incorrect: 0 };
  for (const { page, rows } of pages) {
    for (const { row, continuesAt } of rows) {
      const positions = [`${page}:${row}`];
      if (continuesAt) positions.push(`${continuesAt.page}:${continuesAt.row}`);
      duplicate.total++;
      duplicate[positions.some((key) => occupied.has(key)) ? 'incorrect' : 'correct']++;
      positions.forEach((key) => occupied.add(key));
    }
  }
  return Object.fromEntries([
    ...documentChecks.map((check) => [check, stats[check]]),
    ['POSITION', stats.CONTINUATION],
    ['DUPLICATE', duplicate],
  ]) as Record<DocumentCheck, Count>;
}

// 每個案例只動一筆。漏列取卡單第一頁末列，誤增取銀行表頭的位置。
const faults = {
  missing: (input) => input.CARD_PDF[0]!.rows.pop(),
  extra: (input) => {
    const rows = input.BANK_PDF[0]!.rows;
    rows.unshift({ ...rows[0]!, row: 1 });
  },
  date: (input) => (input.BANK_PDF[0]!.rows[0]!.date = '2099-01-01'),
  amount: (input) => (input.BANK_PDF[0]!.rows[0]!.amount! += 1n),
  direction: (input) => (input.BANK_PDF[0]!.rows[0]!.direction = 'OUT'),
  merchant: (input) => {
    const row = input.BANK_PDF[0]!.rows[0]!;
    row.merchant = `${row.merchant} `;
  },
} satisfies Record<string, (input: ReturnType<typeof loadScoreInput>) => void>;

export function runScoreCli(args: readonly string[], write: (line: string) => void): number {
  const [fault] = args;
  if (args.length > 1 || (fault !== undefined && !Object.hasOwn(faults, fault))) {
    write('INVALID_ARGS');
    return 2;
  }
  try {
    const input = loadScoreInput();
    if (fault !== undefined) faults[fault as keyof typeof faults](input);
    const scored = scoreImports(input);
    const summary = emptyCounts();
    for (const sample of sampleIds) {
      const stats = scored[sample];
      write(`${sample} ${samples[sample].source} PAGES ${input[sample].length}`);
      for (const check of checks) {
        const { total, correct, incorrect } = stats[check];
        write(`${sample} ${check} ${total} ${correct} ${incorrect}`);
        summary[check].total += total;
        summary[check].correct += correct;
        summary[check].incorrect += incorrect;
      }
    }
    for (const check of checks) {
      const { total, correct, incorrect } = summary[check];
      write(`ALL ${check} ${total} ${correct} ${incorrect}`);
    }
    write('ALL MODEL_CALLS 0');
    return checks.some((check) => summary[check].incorrect > 0) ? 1 : 0;
  } catch {
    write('SCORE_FAILED');
    return 2;
  }
}

if (require.main === module) process.exitCode = runScoreCli(process.argv.slice(2), console.log);
