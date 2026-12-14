// 人工答案。每頁列號從表頭 1 起算，不讀來源產生器或檔案。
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
  | 'receipt-component';

export type ExpectedRow = [reference: string, currency?: string, amount?: number, fate?: Fate];

export const shortAnswers = {
  'historical-bank.pdf': [
    [
      ['Ref', undefined, undefined, 'header'],
      ['Opening', 'TWD', 200000000000, 'balance'],
      ['B01', 'TWD', 2500],
      ['B02', 'TWD', -300],
      ['B03', 'TWD', -123456789012],
      ['B04', 'TWD', 15],
      ['B05', 'TWD', -40],
      ['B06', 'TWD', undefined, 'continuation'],
      ['Page 1', undefined, undefined, 'page-footer'],
    ],
    [
      ['Ref', undefined, undefined, 'header'],
      ['B06+', 'TWD', -800],
      ['B07', 'TWD', 1200],
      ['B08', 'TWD', -75],
      ['B09', 'TWD', 60],
      ['B10', 'TWD', -3000],
      ['B11', 'TWD', -25],
      ['Closing', 'TWD', 76543210523, 'balance'],
    ],
  ],
  'online-top.png': [
    [
      ['Ref', undefined, undefined, 'header'],
      ['O01', 'TWD', -125],
      ['O02', 'TWD', -125],
      ['O03', 'TWD', 40],
    ],
  ],
  'online-bottom.png': [
    [
      ['Ref', undefined, undefined, 'header'],
      ['O03', 'TWD', 40, 'overlap'],
      ['O04', 'TWD', -90, 'pending'],
      ['O05', undefined, undefined, 'clipped'],
    ],
  ],
  'bank-export.csv': [
    [
      ['Ref', undefined, undefined, 'header'],
      ['E01', 'TWD', 380],
      ['E02', 'USD', -125],
      ['E03', 'TWD', -75],
    ],
  ],
  'app-export.json': [
    [
      ['id', undefined, undefined, 'header'],
      ['A01', 'TWD', -85],
      ['A02', 'TWD', -300],
      ['A03', 'USD', 205],
    ],
  ],
  'passbook-scan.jpg': [
    [
      ['Ref', undefined, undefined, 'header'],
      ['P01', 'TWD', undefined, 'balance'],
      ['P02', 'TWD', 200],
      ['P03', 'TWD', -50],
    ],
  ],
  'receipt.png': [
    [
      ['Ref', undefined, undefined, 'header'],
      ['R01', 'TWD', 110, 'receipt-component'],
      ['R02', 'TWD', 80, 'receipt-component'],
      ['R03', 'TWD', 120, 'receipt-component'],
      ['R04', 'TWD', 200, 'receipt-component'],
      ['R05', 'TWD', -20, 'receipt-component'],
      ['R06', 'TWD', 10, 'receipt-component'],
      ['Paid', 'TWD', 500, 'subtotal'],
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
  amount: -800,
};

export function historicalCardAnswer(): ExpectedRow[][] {
  const firstFour = [70, -504, -409, 3000];
  return Array.from({ length: 33 }, (_, index) => {
    const first = index * 40 + 1;
    const last = Math.min(first + 39, 1286);
    const rows: ExpectedRow[] = [['Ref', undefined, undefined, 'header']];
    for (let serial = first; serial <= last; serial += 1) {
      rows.push([`H${serial}`, 'TWD', firstFour[serial - 1] ?? -100 - serial]);
    }
    // 等差數列直接驗算頁小計。第 1 頁的 4 個例外共增加 2,567 元。
    const subtotal = -((last - first + 1) * (first + last + 200)) / 2;
    rows.push(['Subtotal', 'TWD', subtotal + (index === 0 ? 2567 : 0), 'subtotal']);
    return rows;
  });
}

export function selectionCardAnswer(card: '0007' | '0008'): ExpectedRow[][] {
  const rangeEnd = card === '0007' ? 230 : 206;
  const rows: ExpectedRow[] = [['Ref', undefined, undefined, 'header']];
  for (let amount = 201; amount <= rangeEnd; amount += 1) {
    rows.push([`Q${card}-${amount - 200}`, 'TWD', -amount, card === '0007' ? 'keep' : 'hold-card']);
  }
  return [rows];
}

export const selectionOutcome = { before: [0, 0, 0], after: [1, 1, 30], pending: 6 } as const;

export const receiptAnswer = [
  [{ sources: [2, 3, 4, 5, 6, 7], amount: 500 }],
  [
    { sources: [2, 6, 7], amount: 100 },
    { sources: [3], amount: 80 },
    { sources: [4], amount: 120 },
    { sources: [5], amount: 200 },
  ],
  [
    { sources: [2, 3, 6, 7], amount: 180 },
    { sources: [4, 5], amount: 320 },
  ],
];

export const undoRanges = [
  { last: 950, fate: 'undo', count: 950, total: -2258625 },
  { last: 970, fate: 'edited', count: 20, total: -96050 },
  { last: 980, fate: 'matched-existing', count: 10, total: -48775 },
  { last: 990, fate: 'referenced', count: 10, total: -49275 },
  { last: 995, fate: 'protected-group', count: 5, total: -24825 },
  { last: 1000, fate: 'deleted', count: 5, total: -24950 },
] as const;
