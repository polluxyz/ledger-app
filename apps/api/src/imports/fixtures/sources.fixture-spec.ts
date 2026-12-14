// 虛構原始列。檔案產生器與測試共用同一份來源，答案另行編寫。
export interface FixtureDocument {
  file: string;
  title: string;
  caption: string;
  pages: string[][][];
  photoEffect?: boolean;
  clipLastRow?: boolean;
  rasterPdf?: boolean;
}

function lines(...rows: string[]): string[][] {
  return rows.map((row) => row.split('|'));
}

const bankHeader = 'Ref|Date|Details|CCY|Deposit|Withdrawal';
const cardHeader = 'Ref|Purchase|Posted|Details|CCY|Net';
const screenshotHeader = 'Ref|Date|Details|CCY|Net|Status';

function historicalCard(): FixtureDocument {
  const pages: string[][][] = [];
  let page: string[][] = [];
  let subtotal = 0;
  for (let reference = 1; reference <= 1286; reference += 1) {
    if (page.length === 0) page = lines(cardHeader);
    const special: Record<number, [string, number]> = {
      1: ['Partial refund', 70],
      2: ['Appliance installment 02/06; original TWD 3024', -504],
      3: ['USD 12.34; TWD settlement includes fee', -409],
      4: ['Card payment', 3000],
    };
    const [details, amount] = special[reference] ?? ['Bookshop', -(100 + reference)];
    page.push([`H${reference}`, '2021-07-14', '2021-07-16', details, 'TWD', String(amount)]);
    subtotal += amount;
    if (page.length === 41 || reference === 1286) {
      page.push(['Subtotal', '', '', '', 'TWD', String(subtotal)]);
      pages.push(page);
      page = [];
      subtotal = 0;
    }
  }
  return {
    file: 'historical-card.pdf',
    title: 'Paper Kite Credit | July 2021',
    caption: 'Card **** **** **** 0007',
    pages,
  };
}

function selectionCard(lastFour: string, count: number): FixtureDocument {
  const rows = lines(cardHeader);
  for (let row = 1; row <= count; row += 1) {
    rows.push([
      `Q${lastFour}-${row}`,
      '2022-10-01',
      '2022-10-04',
      'Travel',
      'TWD',
      `-${200 + row}`,
    ]);
  }
  return {
    file: `selection-${lastFour}.pdf`,
    title: 'Paper Kite Credit | October 2022',
    caption: `Card **** **** **** ${lastFour}`,
    pages: [rows],
  };
}

export function documents(): FixtureDocument[] {
  const bank: FixtureDocument = {
    file: 'historical-bank.pdf',
    title: 'Lantern Bank | March 2020',
    caption: 'Account 000-000000-001',
    pages: [
      lines(
        bankHeader,
        'Opening||Opening balance|TWD|200000000000|',
        'B01|2020-03-01|Salary|TWD|2500|',
        'B02|2020-03-02|Rent|TWD||300',
        'B03|2020-03-03|Buyout|TWD||123,456,789,012',
        'B04|2020-03-04|Interest|TWD|15|',
        'B05|2020-03-05|Cafe|TWD||40',
        'B06|2020-03-06|Transfer out (continued)|TWD||',
        'Page 1|||||',
      ),
      lines(
        bankHeader,
        'B06+||Amount for B06|TWD||800',
        'B07|2020-03-07|Cash deposit|TWD|1200|',
        'B08|2020-03-08|Taxi|TWD||75',
        'B09|2020-03-09|Refund|TWD|60|',
        'B10|2020-03-10|Card payment|TWD||3000',
        'B11|2020-03-11|Service fee|TWD||25',
        'Closing||Closing balance|TWD|76543210523|',
      ),
    ],
  };
  return [
    bank,
    { ...bank, file: 'historical-bank-scan.pdf', rasterPdf: true },
    historicalCard(),
    selectionCard('0007', 30),
    selectionCard('0008', 6),
    {
      file: 'online-top.png',
      title: 'Pebble Bank | Online banking',
      caption: 'Account **** 0042',
      pages: [
        lines(
          screenshotHeader,
          'O01|2023-01-03|Tea Shop|TWD|-125|Posted',
          'O02|2023-01-03|Tea Shop|TWD|-125|Posted',
          'O03|2023-01-05|Refund|TWD|40|Posted',
        ),
      ],
    },
    {
      file: 'online-bottom.png',
      title: 'Pebble Bank | Online banking',
      caption: 'Account **** 0042',
      clipLastRow: true,
      pages: [
        lines(
          screenshotHeader,
          'O03|2023-01-05|Refund|TWD|40|Posted',
          'O04|2023-01-06|Bookshop|TWD|-90|Pending',
          'O05|2023-01-07|...|||',
        ),
      ],
    },
    {
      file: 'bank-export.csv',
      title: 'Pebble Bank | Export',
      caption: '',
      pages: [
        lines(
          'Ref|Date|Details|CCY|Debit|Credit',
          'E01|2023-02-01|Transfer, incoming|TWD||380',
          'E02|2023-02-02|Service charge|USD|1.25|',
          'E03|2023-02-03|Bookshop|TWD|75|',
        ),
      ],
    },
    {
      file: 'app-export.json',
      title: 'Pocket Kite | Export',
      caption: '',
      pages: [
        lines(
          'id|date|category|currency|signedAmount|account|toAccount',
          'A01|2023-03-01|Food|TWD|-85|Cash|',
          'A02|2023-03-02|Transfer|TWD|-300|Cash|Savings',
          'A03|2023-03-03|Refund|USD|2.05|Travel card|',
        ),
      ],
    },
    {
      file: 'passbook-scan.jpg',
      title: 'Lantern Bank | Passbook',
      caption: 'Account 000-000000-123',
      photoEffect: true,
      pages: [
        lines(
          'Ref|Date|Details|CCY|Withdrawal|Deposit|Balance',
          'P01|2023-04-01|Carry forward|TWD|||800',
          'P02|2023-04-02|Cash|TWD||200|1,000',
          'P03|2023-04-05|Fee|TWD|50||950',
        ),
      ],
    },
    {
      file: 'receipt.png',
      title: 'Kite Grocery | Receipt 0009',
      caption: '2023-05-01',
      pages: [
        lines(
          'Ref|Item|CCY|Paid',
          'R01|Milk|TWD|110',
          'R02|Eggs|TWD|80',
          'R03|Tissues|TWD|120',
          'R04|Detergent|TWD|200',
          'R05|Discount on milk|TWD|-20',
          'R06|Tax on milk|TWD|10',
          'Paid|Grand total|TWD|500',
        ),
      ],
    },
  ];
}

// 模擬已入帳的資料，供日後撤銷測試使用。金額單位是分。
export function undoSource() {
  return Array.from({ length: 1000 }, (_, index) => {
    const reference = index + 1;
    return {
      reference: `U${reference}`,
      currency: 'TWD',
      amount: -(reference * 500),
      edited: index >= 950 && index < 970,
      linkedExisting: index >= 970 && index < 980,
      referenced: index >= 980 && index < 990,
      group: index >= 987 && index < 995 ? 'receipt-002' : null,
      deleted: index >= 995,
    };
  });
}
