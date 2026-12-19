/** 從虛構原始列模擬辨識。核對值另取 S1 人工答案。 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  bankContinuation,
  historicalCardAnswer,
  shortAnswers,
  type ExpectedRow,
} from '../src/imports/fixtures/answers.fixture-spec';
import { documents } from '../src/imports/fixtures/sources.fixture-spec';
import type { ReconciliationDetail } from '../src/imports/import-reconciliation.types';
import { makePdf } from '../src/imports/import-test-pdf.fixture-spec';
import type { DraftInput, ImportPage, SourceRow } from '../src/imports/import-staging.types';

type Position = { page: number; row: number };
type SourceAnswer = {
  ordinal: number;
  reference: string;
  currency?: string;
  amountMinor?: string;
  disposition: string;
  position: Position;
};
type EntryAnswer = {
  reference: string;
  sources: SourceAnswer[];
  date: string;
  booked?: string;
  amount: number;
};
type Match = (amountMinor: string) => NonNullable<DraftInput['candidateGroups']>;
type Sample = {
  name: string;
  layout: 'BANK' | 'CARD';
  pages: string[][][];
  answers: readonly (readonly ExpectedRow[])[];
  pdf: () => Promise<Buffer> | Buffer;
  date: (reference: string) => string;
  booked?: string;
  continuation?: { reference: string; positions: Position[]; amount: number };
  closingMinor: string;
};
type Hold = {
  reference: string;
  issue: string;
  status: 'NEEDS_DATA' | 'NEEDS_MATCH';
  reason: string;
};

function original(file: string): Pick<Sample, 'name' | 'pages' | 'pdf'> {
  const source = documents().find((document) => document.file === file);
  if (!source) throw new Error(`找不到虛構來源 ${file}`);
  return {
    name: file,
    pages: source.pages,
    pdf: () => readFile(join(__dirname, '../src/imports/fixtures/files', file)),
  };
}

export function scaleSamples() {
  const opening = 500;
  const first = ['S01', 'S02', 'S03', 'S04', 'S05'].map(
    (ref, index) => `${ref}|2022-02-0${index + 1}|TWD||${index + 1}`,
  );
  const last = [
    'S07|2022-02-07|TWD|17|',
    'S08|2022-02-08|TWD||8',
    'S09|2022-02-09|TWD|19|',
    'S10|2022-02-10|TWD||10',
    'S11|2022-02-11|TWD||11',
  ];
  const header = 'Ref|Date|CCY|Deposit|Withdrawal';
  const pages = [
    [header, `Opening||TWD|${opening}|`, ...first, 'S06|2022-02-06|TWD||', 'Page 1||||'],
    [header, 'S06+||TWD||6', ...last, 'Closing||TWD|486|'],
  ].map((page) =>
    page.map((line) => {
      const [reference, date, currency, deposit, withdrawal] = line.split('|');
      return [reference!, date!, '', currency!, deposit!, withdrawal!];
    }),
  );
  const extra: Sample = {
    name: '補充虛構銀行明細',
    layout: 'BANK',
    pages,
    pdf: () =>
      makePdf(
        pages.map((page) => ({
          box: '0 0 360 220',
          extra: '/Resources << /Font << /F1 7 0 R >> >>',
          paint: `BT /F1 11 Tf 14 TL 15 200 Td ${page.map((row) => `(${row.join('  ')}) Tj T*`).join(' ')} ET`,
        })),
        '',
        '',
        ['<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'],
      ),
    date: (ref) => `2022-02-${ref.slice(1)}`,
    continuation: {
      reference: 'S06',
      positions: [
        { page: 1, row: 8 },
        { page: 2, row: 2 },
      ],
      amount: -600,
    },
    closingMinor: '48600',
    answers: [
      [
        ['Ref', undefined, undefined, 'header'],
        ['Opening', 'TWD', 50_000, 'balance'],
        ['S01', 'TWD', -100],
        ['S02', 'TWD', -200],
        ['S03', 'TWD', -300],
        ['S04', 'TWD', -400],
        ['S05', 'TWD', -500],
        ['S06', 'TWD', undefined, 'continuation'],
        ['Page 1', undefined, undefined, 'page-footer'],
      ],
      [
        ['Ref', undefined, undefined, 'header'],
        ['S06+', 'TWD', -600],
        ['S07', 'TWD', 1_700],
        ['S08', 'TWD', -800],
        ['S09', 'TWD', 1_900],
        ['S10', 'TWD', -1_000],
        ['S11', 'TWD', -1_100],
        ['Closing', 'TWD', 48_600, 'balance'],
      ],
    ],
  };
  return [
    {
      sample: {
        ...original('historical-bank.pdf'),
        layout: 'BANK',
        answers: shortAnswers['historical-bank.pdf'],
        date: (ref) => `2020-03-${ref.slice(1)}`,
        continuation: bankContinuation,
        closingMinor: '7654321052300',
      } satisfies Sample,
      total: 11,
      posted: 6,
      holds: [
        {
          reference: 'B03',
          issue: 'LEDGER_SETTLEMENT_REQUIRED',
          status: 'NEEDS_DATA',
          reason: '原額 −12,345,678,901,200 分，超過正式上限 2,000,000,000 分。',
        },
        transferHold('B06', '跨頁轉出只有銀行端，缺轉入帳戶與可核對的另一端。'),
        transferHold('B07', '現金存入缺資金來源，不能認作收入。'),
        refundHold('B09', '退款缺原消費，退款規則待核對。'),
        transferHold('B10', '銀行扣款缺對應的信用卡繳款列。'),
      ] satisfies Hold[],
    },
    {
      sample: {
        ...original('historical-card.pdf'),
        layout: 'CARD',
        answers: historicalCardAnswer(),
        date: () => '2021-07-14',
        booked: '2021-07-16',
        closingMinor: '-95357400',
      } satisfies Sample,
      total: 1_286,
      posted: 1_284,
      holds: [
        refundHold('H1', '部分退款缺原消費，退款規則待核對。'),
        transferHold('H4', '信用卡繳款缺對應的扣款帳戶與來源列。'),
      ],
    },
    { sample: extra, total: 11, posted: 11, holds: [] },
  ];
}

function transferHold(reference: string, reason: string): Hold {
  return { reference, issue: 'TRANSFER_MATCH_REQUIRED', status: 'NEEDS_MATCH', reason };
}

function refundHold(reference: string, reason: string): Hold {
  return { reference, issue: 'REFUND_ORIGINAL_NEEDS_REVIEW', status: 'NEEDS_DATA', reason };
}

/** 依原文語意請後端覆核退款、轉帳、分期及外幣；從來源取得結算金額。 */
export function reviewDetails(
  sample: Sample,
  source: SourceAnswer,
): ReconciliationDetail | undefined {
  const cells = sample.pages[source.position.page - 1]![source.position.row - 1]!;
  const text = cells[sample.layout === 'BANK' ? 2 : 3]!;
  if (/refund/i.test(text)) return { kind: 'REFUND' };
  if (/Card payment|Transfer out|Amount for B06|Cash deposit/.test(text))
    return { kind: 'TRANSFER' };
  if (text.startsWith('Appliance installment'))
    return { installment: { current: 2, total: 6, currentAmountMinor: '50400' } };
  if (text.startsWith('USD 12.34')) return { original: { currency: 'USD', amountMinor: '-1234' } };
}

export function recognitionPages(sample: Sample, match: Match = () => []): ImportPage[] {
  let ordinal = 0;
  const prior = new Map<string, { ordinal: number; date: string }>();
  return sample.pages.map((lines, pageIndex) => {
    const page = pageIndex + 1;
    const drafts: DraftInput[] = [];
    const rows = lines.map((cells, index): SourceRow => {
      const [reference, date] = cells as [string, string];
      const display =
        sample.layout === 'BANK' ? cells[4] || (cells[5] && `-${cells[5]}`) : cells[5];
      const currency = cells[sample.layout === 'BANK' ? 3 : 4];
      const position = { page, row: index + 1 };
      ordinal++;
      const row = { ordinal, reference, positions: [position] };
      if (!index) return { ...row, disposition: 'header' };
      if (reference.startsWith('Page ')) return { ...row, disposition: 'page-footer' };
      if (!display) {
        prior.set(reference, { ordinal, date });
        return { ...row, disposition: 'continuation', currency };
      }
      const amountMinor = (BigInt(display.replaceAll(',', '')) * 100n).toString();
      const money = { ...row, currency, amountMinor };
      if (reference === 'Opening' || reference === 'Closing')
        return { ...money, disposition: 'balance' };
      if (reference === 'Subtotal') return { ...money, disposition: 'subtotal' };
      const head = reference.endsWith('+') ? prior.get(reference.slice(0, -1)) : undefined;
      drafts.push({
        currency,
        amountMinor,
        ...(sample.layout === 'CARD'
          ? { purchaseDate: date, postingDate: cells[2] }
          : { date: head?.date ?? date }),
        rowOrdinals: head ? [head.ordinal, ordinal] : [ordinal],
        issueCodes: [],
        candidateGroups: match(amountMinor),
      });
      return { ...money, disposition: reference === 'B03' ? 'recognition-only' : 'keep' };
    });
    return { page, rows, drafts };
  });
}

export function independentAnswers(sample: Sample) {
  let ordinal = 0;
  const sources: SourceAnswer[] = sample.answers.flatMap((page, pageIndex) =>
    page.map(([reference, currency, amount, disposition = 'keep'], index) => ({
      ordinal: ++ordinal,
      reference,
      currency,
      amountMinor: amount?.toString(),
      disposition,
      position: { page: pageIndex + 1, row: index + 1 },
    })),
  );
  const { continuation, booked } = sample;
  const entries: EntryAnswer[] = sources
    .filter(({ disposition }) => disposition === 'keep' || disposition === 'recognition-only')
    .map((source) => {
      if (continuation && source.reference === `${continuation.reference}+`) {
        const linked = continuation.positions.map((position) => {
          const original = sources.find(
            ({ position: row }) => row.page === position.page && row.row === position.row,
          );
          if (!original) throw new Error('人工答案缺跨頁來源');
          return original;
        });
        return {
          reference: continuation.reference,
          sources: linked,
          date: sample.date(continuation.reference),
          amount: continuation.amount,
        };
      }
      return {
        reference: source.reference,
        sources: [source],
        date: sample.date(source.reference),
        booked,
        amount: Number(source.amountMinor),
      };
    });
  return { sources, entries };
}
