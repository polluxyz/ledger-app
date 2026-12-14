// 人工答案。每頁列號從表頭 1 起算，不讀來源產生器或檔案。
import type { Cents } from '@ledger/shared';

export type Fate =
  | 'keep'
  | 'hold-card'
  | 'header'
  | 'page-footer'
  | 'balance'
  | 'subtotal'
  | 'continuation'
  | 'overlap'
  | 'pending'
  | 'clipped'
  | 'recognition-only'
  | 'receipt-component';

export type ExpectedRow = [reference: string, currency?: string, amount?: Cents, fate?: Fate];

export const shortAnswers = {
  'historical-bank.pdf': [
    [
      ['Ref', undefined, undefined, 'header'],
      ['Opening', 'TWD', 20_000_000_000_000, 'balance'],
      ['B01', 'TWD', 250_000],
      ['B02', 'TWD', -30_000],
      ['B03', 'TWD', -12_345_678_901_200, 'recognition-only'],
      ['B04', 'TWD', 1_500],
      ['B05', 'TWD', -4_000],
      ['B06', 'TWD', undefined, 'continuation'],
      ['Page 1', undefined, undefined, 'page-footer'],
    ],
    [
      ['Ref', undefined, undefined, 'header'],
      ['B06+', 'TWD', -80_000],
      ['B07', 'TWD', 120_000],
      ['B08', 'TWD', -7_500],
      ['B09', 'TWD', 6_000],
      ['B10', 'TWD', -300_000],
      ['B11', 'TWD', -2_500],
      ['Closing', 'TWD', 7_654_321_052_300, 'balance'],
    ],
  ],
  'online-top.png': [
    [
      ['Ref', undefined, undefined, 'header'],
      ['O01', 'TWD', -12_500],
      ['O02', 'TWD', -12_500],
      ['O03', 'TWD', 4_000],
    ],
  ],
  'online-bottom.png': [
    [
      ['Ref', undefined, undefined, 'header'],
      ['O03', 'TWD', 4_000, 'overlap'],
      ['O04', 'TWD', -9_000, 'pending'],
      ['O05', undefined, undefined, 'clipped'],
    ],
  ],
  'bank-export.csv': [
    [
      ['Ref', undefined, undefined, 'header'],
      ['E01', 'TWD', 38_000],
      ['E02', 'USD', -125],
      ['E03', 'TWD', -7_500],
    ],
  ],
  'app-export.json': [
    [
      ['id', undefined, undefined, 'header'],
      ['A01', 'TWD', -8_500],
      ['A02', 'TWD', -30_000],
      ['A03', 'USD', 205],
    ],
  ],
  'passbook-scan.jpg': [
    [
      ['Ref', undefined, undefined, 'header'],
      ['P01', 'TWD', undefined, 'balance'],
      ['P02', 'TWD', 20_000],
      ['P03', 'TWD', -5_000],
    ],
  ],
  'receipt.png': [
    [
      ['Ref', undefined, undefined, 'header'],
      ['R01', 'TWD', 11_000, 'receipt-component'],
      ['R02', 'TWD', 8_000, 'receipt-component'],
      ['R03', 'TWD', 12_000, 'receipt-component'],
      ['R04', 'TWD', 20_000, 'receipt-component'],
      ['R05', 'TWD', -2_000, 'receipt-component'],
      ['R06', 'TWD', 1_000, 'receipt-component'],
      ['Paid', 'TWD', 50_000, 'subtotal'],
    ],
  ],
} satisfies Record<string, ExpectedRow[][]>;

export const bankContinuation = {
  reference: 'B06',
  positions: [
    { page: 1, row: 8 },
    { page: 2, row: 2 },
  ],
  currency: 'TWD',
  amount: -80_000,
};

export function historicalCardAnswer(): ExpectedRow[][] {
  const firstFour = [7_000, -50_400, -40_900, 300_000];
  return Array.from({ length: 33 }, (_, index) => {
    const first = index * 40 + 1;
    const last = Math.min(first + 39, 1286);
    const rows: ExpectedRow[] = [['Ref', undefined, undefined, 'header']];
    for (let serial = first; serial <= last; serial += 1) {
      rows.push([`H${serial}`, 'TWD', firstFour[serial - 1] ?? -10_000 - 100 * serial]);
    }
    // 等差數列的首末金額相加後除以 2。直接乘 50 分即可用整數驗算。
    const subtotal = -(last - first + 1) * (first + last + 200) * 50;
    rows.push(['Subtotal', 'TWD', subtotal + (index === 0 ? 256_700 : 0), 'subtotal']);
    return rows;
  });
}

export function selectionCardAnswer(card: '0007' | '0008'): ExpectedRow[][] {
  const count = card === '0007' ? 30 : 6;
  const rows: ExpectedRow[] = [['Ref', undefined, undefined, 'header']];
  for (let serial = 1; serial <= count; serial += 1) {
    rows.push([
      `Q${card}-${serial}`,
      'TWD',
      -20_000 - 100 * serial,
      card === '0007' ? 'keep' : 'hold-card',
    ]);
  }
  return [rows];
}

export const selectionOutcome = { before: [0, 0, 0], after: [1, 1, 30], pending: 6 } as const;

export const receiptAnswer = [
  [{ sources: [2, 3, 4, 5, 6, 7], amount: 50_000 }],
  [
    { sources: [2, 6, 7], amount: 10_000 },
    { sources: [3], amount: 8_000 },
    { sources: [4], amount: 12_000 },
    { sources: [5], amount: 20_000 },
  ],
  [
    { sources: [2, 3, 6, 7], amount: 18_000 },
    { sources: [4, 5], amount: 32_000 },
  ],
];

export const undoRanges = [
  { last: 950, fate: 'undo', count: 950, total: -225_862_500 },
  { last: 970, fate: 'edited', count: 20, total: -9_605_000 },
  { last: 980, fate: 'matched-existing', count: 10, total: -4_877_500 },
  { last: 990, fate: 'referenced', count: 10, total: -4_927_500 },
  { last: 995, fate: 'protected-group', count: 5, total: -2_482_500 },
  { last: 1000, fate: 'deleted', count: 5, total: -2_495_000 },
] as const;
