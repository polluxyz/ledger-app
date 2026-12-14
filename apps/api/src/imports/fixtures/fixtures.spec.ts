// 核對既有檔案與虛構來源列。這裡只讀已知的樣本欄位。
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseMoneyInput } from '@ledger/shared';
import type { Cents } from '@ledger/shared';
import {
  bankContinuation,
  historicalCardAnswer,
  receiptAnswer,
  selectionCardAnswer,
  selectionOutcome,
  shortAnswers,
  undoRanges,
} from './answers.fixture-spec';
import type { ExpectedRow, Fate } from './answers.fixture-spec';
import { documents, undoSource } from './sources.fixture-spec';

const sources = new Map(documents().map((document) => [document.file, document]));
const answers: Record<string, ExpectedRow[][]> = {
  ...shortAnswers,
  'historical-bank-scan.pdf': shortAnswers['historical-bank.pdf'],
  'historical-card.pdf': historicalCardAnswer(),
  'selection-0007.pdf': selectionCardAnswer('0007'),
  'selection-0008.pdf': selectionCardAnswer('0008'),
};

function file(name: string): Buffer {
  return readFileSync(join(__dirname, 'files', name));
}

function required<Value>(value: Value | undefined, label: string): Value {
  if (value === undefined) throw new Error(`樣本缺少 ${label}`);
  return value;
}

function sourcePage(name: string, page: number): string[][] {
  return required(required(sources.get(name), name).pages[page - 1], `${name} 第 ${page} 頁`);
}

function expectedPages(name: string): ExpectedRow[][] {
  return required(answers[name], `${name} 的答案`);
}

function readAmount(value?: string): Cents | undefined {
  if (!value) return undefined;
  const cents = parseMoneyInput(value, { allowNegative: true });
  if (cents === null) throw new Error(`樣本金額無法換算為整數分：${value}`);
  return cents;
}

function cells(name: string, row: string[]): ExpectedRow {
  const reference = required(row[0], `${name} 的列編號`);
  if (reference === 'Ref' || reference === 'id') return [reference, undefined, undefined];
  if (name === 'receipt.png') return [reference, row[2], readAmount(row[3])];
  if (
    name === 'historical-bank.pdf' ||
    name === 'historical-bank-scan.pdf' ||
    name === 'bank-export.csv' ||
    name === 'passbook-scan.jpg'
  ) {
    const [credit, debit] = name.startsWith('historical-bank')
      ? [row[4], row[5]]
      : [row[5], row[4]];
    const amount = readAmount(debit ? `-${debit}` : credit);
    return [reference, row[3] || undefined, amount];
  }
  const offset = name.endsWith('.pdf') ? 1 : 0;
  return [reference, row[3 + offset] || undefined, readAmount(row[4 + offset])];
}

function totals(name: string, fate: Fate = 'keep'): Record<string, Cents> {
  const sums: Record<string, Cents> = {};
  expectedPages(name)
    .flat()
    .forEach(([, currency, amount, expectedFate = 'keep']) => {
      if (expectedFate === fate && currency && amount !== undefined) {
        sums[currency] = (sums[currency] ?? 0) + amount;
      }
    });
  return sums;
}

// 每個來源位置都對上獨立答案，再檢查合計、特殊列與檔案外觀。
describe('交易匯入虛構樣本', () => {
  it.each([
    ['historical-bank.pdf', 3, ['B01', 'TWD', 250_000]],
    ['bank-export.csv', 3, ['E02', 'USD', -125]],
    ['receipt.png', 8, ['Paid', 'TWD', 50_000]],
  ] as const)('%s 第 %i 列以分核對來源與獨立答案', (name, row, expected) => {
    const source = required(sourcePage(name, 1)[row - 1], `${name} 第 ${row} 列`);
    expect(cells(name, source)).toEqual(expected);
    expect(expectedPages(name)[0]?.[row - 1]?.slice(0, 3)).toEqual(expected);
  });

  it.each([
    ['TWD', '1,234.56', 123_456],
    ['TWD', '1.5', 150],
    ['TWD', '-0.05', -5],
    ['TWD', '0.00', 0],
    ['USD', '1.25', 125],
  ] as const)('%s 原文 %s 精確換算為 %i 分', (currency, text, cents) => {
    expect(cells('online-top.png', ['X01', '', '', currency, text, 'Posted'])).toEqual([
      'X01',
      currency,
      cents,
    ]);
  });

  it('匯入產生器時不載入瀏覽器工具', () => {
    const generator = pathToFileURL(join(__dirname, 'generate.mjs')).href;
    // 先隔離瀏覽器工具。即使入口保護失效，也不會改寫樣本。
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        `import { registerHooks } from 'node:module';
      registerHooks({
        resolve(specifier, context, nextResolve) {
          if (specifier === '@playwright/test') throw new Error('匯入時載入瀏覽器工具');
          return nextResolve(specifier, context);
        },
      });
      await import(process.argv[1]);`,
        generator,
      ],
      { stdio: 'pipe' },
    );
  });

  it.each(Object.keys(answers))('%s 的每頁逐列與人工答案相符', (name) => {
    const source = required(sources.get(name), name);
    const pages = expectedPages(name);
    expect(source.pages).toHaveLength(pages.length);
    pages.forEach((expectedRows, pageIndex) => {
      const actualRows = sourcePage(name, pageIndex + 1).map((row) => cells(name, row));
      expect(actualRows).toEqual(
        expectedRows.map(([reference, currency, amount]) => [reference, currency, amount]),
      );
      for (const [, currency, amount] of actualRows) {
        if (amount !== undefined) {
          expect(Number.isSafeInteger(amount)).toBe(true);
          expect(['TWD', 'USD']).toContain(currency);
        }
      }
    });
  });

  it('核對銀行 11 筆、跨頁兩處位置與期末餘額', () => {
    const name = 'historical-bank.pdf';
    const [first, second] = bankContinuation.positions.map(
      ({ page, row }) => sourcePage(name, page)[row - 1],
    );
    expect(first).toEqual(['B06', '2020-03-06', 'Transfer out (continued)', 'TWD', '', '']);
    expect(cells(name, required(second, 'B06 續列'))).toEqual([
      'B06+',
      bankContinuation.currency,
      bankContinuation.amount,
    ]);
    expect(first?.[0]).toBe(bankContinuation.reference);
    expect(
      expectedPages(name)
        .flat()
        .filter((row) => row[3] === undefined || row[3] === 'recognition-only'),
    ).toHaveLength(11);
    const regularNet = required(totals(name).TWD, '銀行新臺幣淨額');
    const largeWithdrawal = required(totals(name, 'recognition-only').TWD, '銀行大額辨識');
    expect(largeWithdrawal).toBe(-12_345_678_901_200);
    const statementNet = regularNet + largeWithdrawal;
    expect(statementNet).toBe(-12_345_678_947_700);
    expect(20_000_000_000_000 + statementNet).toBe(7_654_321_052_300);
    expect(sources.get(name)!.caption).toBe('Account 000-000000-001');
    expect(sourcePage(name, 1)[4]?.[5]).toBe('123,456,789,012');
  });

  it('核對信用卡 1,286 筆、33 頁、末列和特殊交易', () => {
    const name = 'historical-card.pdf';
    const pages = sources.get(name)!.pages;
    expect(pages).toHaveLength(33);
    const references = pages
      .flat()
      .map(([id]) => id ?? '')
      .filter((id) => /^H\d+$/.test(id));
    expect(references).toHaveLength(1286);
    expect(new Set(references).size).toBe(1286);
    const lastPage = sourcePage(name, 33);
    expect(cells(name, required(lastPage[6], '末筆交易'))).toEqual(['H1286', 'TWD', -138_600]);
    expect(cells(name, required(lastPage[7], '末頁小計'))).toEqual(['Subtotal', 'TWD', -830_100]);
    expect(totals(name)).toEqual({ TWD: -95_357_400 });
    expect(totals(name, 'subtotal')).toEqual({ TWD: -95_357_400 });
    expect(
      sourcePage(name, 1)
        .slice(1, 5)
        .map((row) => row[3]),
    ).toEqual([
      'Partial refund',
      'Appliance installment 02/06; original TWD 3024',
      'USD 12.34; TWD settlement includes fee',
      'Card payment',
    ]);
    expect(sourcePage(name, 1)[1]?.slice(1, 3)).toEqual(['2021-07-14', '2021-07-16']);
    expect(sources.get(name)!.caption).toBe('Card **** **** **** 0007');
  });

  it('保留同日同店等額兩筆，只排除重疊、待授權及截斷列', () => {
    const top = sourcePage('online-top.png', 1);
    const bottom = sourcePage('online-bottom.png', 1);
    expect(top[1]?.slice(1)).toEqual(top[2]?.slice(1));
    expect(top[1]?.[0]).not.toBe(top[2]?.[0]);
    expect(bottom[1]).toEqual(top[3]);
    expect(bottom[2]?.[5]).toBe('Pending');
    expect(bottom[3]).toEqual(['O05', '2023-01-07', '...', '', '', '']);
    expect(
      expectedPages('online-bottom.png')
        .flat()
        .slice(1)
        .map((row) => row[3]),
    ).toEqual(['overlap', 'pending', 'clipped']);
    expect(totals('online-top.png')).toEqual({ TWD: -21_000 });
    expect(totals('online-bottom.png')).toEqual({});
    expect(sources.get('online-top.png')!.caption).toBe('Account **** 0042');
  });

  it('核對兩張同機構卡的 30 筆確認與 6 筆暫留答案', () => {
    const first = 'selection-0007.pdf';
    const second = 'selection-0008.pdf';
    expect(
      expectedPages(first)
        .flat()
        .filter((row) => row[3] === 'keep'),
    ).toHaveLength(selectionOutcome.after[2]);
    expect(
      expectedPages(second)
        .flat()
        .filter((row) => row[3] === 'hold-card'),
    ).toHaveLength(selectionOutcome.pending);
    expect(selectionOutcome.before).toEqual([0, 0, 0]);
    expect(selectionOutcome.after).toEqual([1, 1, 30]);
    expect(selectionOutcome.pending).toBe(6);
    expect(totals(first)).toEqual({ TWD: -646_500 });
    expect(totals(second, 'hold-card')).toEqual({ TWD: -122_100 });
  });

  it('核對 CSV 與 JSON 實檔以及兩個幣別的合計', () => {
    expect(file('bank-export.csv').toString('utf8').trimEnd().split(/\r?\n/)).toEqual([
      '"Ref","Date","Details","CCY","Debit","Credit"',
      '"E01","2023-02-01","Transfer, incoming","TWD","","380"',
      '"E02","2023-02-02","Service charge","USD","1.25",""',
      '"E03","2023-02-03","Bookshop","TWD","75",""',
    ]);
    expect(JSON.parse(file('app-export.json').toString('utf8'))).toEqual([
      {
        id: 'A01',
        date: '2023-03-01',
        category: 'Food',
        currency: 'TWD',
        signedAmount: '-85',
        account: 'Cash',
        toAccount: '',
      },
      {
        id: 'A02',
        date: '2023-03-02',
        category: 'Transfer',
        currency: 'TWD',
        signedAmount: '-300',
        account: 'Cash',
        toAccount: 'Savings',
      },
      {
        id: 'A03',
        date: '2023-03-03',
        category: 'Refund',
        currency: 'USD',
        signedAmount: '2.05',
        account: 'Travel card',
        toAccount: '',
      },
    ]);
    expect(totals('bank-export.csv')).toEqual({ TWD: 30_500, USD: -125 });
    expect(totals('app-export.json')).toEqual({ TWD: -38_500, USD: 205 });
  });

  it('核對存摺續頁與收據 1、4、2 筆的來源及實付額', () => {
    expect(
      sourcePage('passbook-scan.jpg', 1)
        .slice(1)
        .map((row) => row[6]),
    ).toEqual(['800', '1,000', '950']);
    expect(totals('passbook-scan.jpg')).toEqual({ TWD: 15_000 });
    const rows = sourcePage('receipt.png', 1);
    expect(receiptAnswer.map((groups) => groups.length)).toEqual([1, 4, 2]);
    for (const groups of receiptAnswer) {
      expect(groups.flatMap((group) => group.sources).sort((left, right) => left - right)).toEqual([
        2, 3, 4, 5, 6, 7,
      ]);
      for (const { sources: positions, amount } of groups) {
        const actual = positions.reduce(
          (sum, row) => sum + required(readAmount(rows[row - 1]?.[3]), `收據第 ${row} 列金額`),
          0,
        );
        expect(actual).toBe(amount);
      }
      expect(groups.reduce((sum, group) => sum + group.amount, 0)).toBe(50_000);
    }
    expect(totals('receipt.png', 'receipt-component')).toEqual({ TWD: 50_000 });
    expect(totals('receipt.png', 'subtotal')).toEqual({ TWD: 50_000 });
  });

  it.each(Object.keys(answers).filter((name) => /\.(pdf|png|jpg)$/.test(name)))(
    '%s 具有對應的檔案標頭',
    (name) => {
      const bytes = file(name);
      if (name.endsWith('.pdf')) {
        const content = bytes.toString('latin1');
        expect(content).toMatch(/^%PDF-\d\.\d/);
        expect(content.trimEnd()).toMatch(/%%EOF$/);
        // Chrome 輸出的 PDF 有可直接計數的頁面物件。
        expect(content.match(/\/Type \/Page\b/g)).toHaveLength(expectedPages(name).length);
        if (name === 'historical-bank-scan.pdf') {
          expect(content.match(/\/Subtype \/Image\b/g)).toHaveLength(2);
        }
      } else if (name.endsWith('.png')) {
        expect(bytes.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
        expect(bytes.readUInt32BE(16)).toBe(840);
        if (name === 'online-bottom.png') expect(bytes.readUInt32BE(20)).toBe(180);
      } else {
        expect(bytes.subarray(0, 3).toString('hex')).toBe('ffd8ff');
        expect(bytes.subarray(-2).toString('hex')).toBe('ffd9');
      }
    },
  );

  it('逐筆核對 1,000 筆撤銷狀態、整組保護與分組金額', () => {
    const records = undoSource();
    expect(records).toHaveLength(1000);
    const protectedGroups = new Set(
      records.filter((row) => row.referenced).map((row) => row.group),
    );
    let start = 0;
    for (const { last, fate, count, total } of undoRanges) {
      const rows = records.slice(start, last);
      expect(rows).toHaveLength(count);
      rows.forEach((row, index) => {
        const status = row.deleted
          ? 'deleted'
          : row.edited
            ? 'edited'
            : row.linkedExisting
              ? 'matched-existing'
              : row.referenced
                ? 'referenced'
                : row.group !== null && protectedGroups.has(row.group)
                  ? 'protected-group'
                  : 'undo';
        expect([row.reference, row.currency, row.amount, status]).toEqual([
          `U${start + index + 1}`,
          'TWD',
          -500 * (start + index + 1),
          fate,
        ]);
      });
      expect(rows.reduce((sum, row) => sum + row.amount, 0)).toBe(total);
      start = last;
    }
    expect(records.at(-1)?.reference).toBe('U1000');
    expect(undoRanges.slice(1, 5).reduce((sum, range) => sum + range.count, 0)).toBe(45);
    expect(undoRanges.slice(1, 5).reduce((sum, range) => sum + range.total, 0)).toBe(-21_892_500);
  });
});
