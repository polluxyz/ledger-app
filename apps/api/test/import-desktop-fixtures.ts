/** 虛構帳單、收據與離線辨識答案。只辨識事先登記的遮蔽副本。 */
import sharp from 'sharp';
import { makePdf } from '../src/imports/import-test-pdf.fixture-spec';
import type { OfflineDocumentRecognizer } from '../src/imports/import-document.service';
import type { DraftInput, ImportPage, SourceRow } from '../src/imports/import-staging.types';
import {
  pageIdentity,
  registerSample,
  registerSourceFixtures,
} from './import-desktop-source-fixtures';

const statement: readonly [string, number, string?][] = [
  ['山丘旅店', 248000],
  ['島線車票', 64000],
  ['日光食堂', 28000],
  ['角落咖啡', 15500],
  ['南岸單車', 42000],
  ['稻田小舖', 36000],
  ['潮汐書店', 52000],
  ['港邊旅宿', 2850, 'USD'],
  ['候鳥公車', 9600],
  ['石巷餐館', 47000],
  ['北門市場', 21500],
  ['青禾民宿', 180000],
  ['晴原車站', 51000],
  ['山城茶屋', 23000],
  ['流星藝廊', 18000],
  ['海風市集', 1240, 'USD'],
  ['杉林接駁', 35000],
  ['松林甜點', 19000],
  ['微雨旅館', 226000],
  ['田中央食堂', 38500],
  ['白沙渡船', 46000],
  ['晨谷咖啡', 13000],
  ['河岸行李寄放', 15000],
  ['南風麵包', 19500],
  ['礫石公園', 12000],
  ['梧桐小館', 49000],
  ['浮光旅店', 6400, 'USD'],
  ['海岸驛站', 32000],
  ['明丘小館', 36000],
  ['遠路影展', 31500],
  ['備用卡消費', 88000],
  ['家用採買', 76000],
  ['缺結算額樣本', 100, 'USD'],
  ['松丘咖啡', 15500],
  ['山路巴士', 45100],
  ['已取消的訂位', 60000],
];
const pageSize = 18;

export function fixtureDate(ordinal: number): string {
  return new Date(Date.UTC(2026, 9, ordinal)).toISOString().slice(0, 10);
}

export function statementPdf(): Buffer {
  const fonts = '/Resources << /Font << /F 7 0 R >> >>';
  return makePdf(
    [1, 2].map((page) => ({
      box: '0 0 240 328',
      extra: fonts,
      paint: [
        page === 1 ? '1 0 0 rg' : '0 0 1 rg',
        '219 1 20 20 re f',
        '0 0 0 rg BT /F 10 Tf 12 310 Td (TEST ACCOUNT 0000) Tj ET',
        ...statement
          .slice((page - 1) * pageSize, page * pageSize)
          .map(([, minor, currency], index) => {
            const digits = String(minor).padStart(3, '0');
            return `BT /F 10 Tf 12 ${282 - index * 14} Td (Item ${(page - 1) * pageSize + index + 1}   ${currency ?? 'TWD'} ${digits.slice(0, -2)}.${digits.slice(-2)}) Tj ET`;
          }),
      ].join('\n'),
    })),
    '',
    '',
    ['<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'],
  );
}

export function receiptPng(background = '#008000') {
  return sharp({ create: { width: 200, height: 160, channels: 3, background } })
    .png()
    .toBuffer();
}

export function refundStatementPdf(): Buffer {
  return makePdf([{ box: '0 0 240 328', paint: '0.6 0.1 0.7 rg 219 1 20 20 re f' }]);
}

function refundPage(): ImportPage {
  const amountMinor = '15500';
  return {
    page: 1,
    rows: [
      {
        ordinal: 1,
        reference: '松丘咖啡',
        description: '松丘咖啡',
        disposition: 'keep',
        currency: 'TWD',
        amountMinor,
        minorUnitDigits: 2,
        positions: [{ page: 1, row: 2 }],
      },
    ],
    drafts: [
      {
        rowOrdinals: [1],
        currency: 'TWD',
        amountMinor,
        minorUnitDigits: 2,
        issueCodes: ['RECOGNIZED_REFUND_REVIEW'],
        date: fixtureDate(35),
      },
    ],
  };
}

function demoPage(page: number, image: boolean): ImportPage {
  const first = page === 1 ? 0 : pageSize - 1;
  const entries = image
    ? ([['虛構圖片收據', 12300]] as const)
    : page === 1
      ? statement.slice(1, pageSize)
      : [statement[0]!, ...statement.slice(pageSize)];
  const indexed = entries.map((value, index) => ({ value, ordinal: first + index + 1 }));
  const rows = indexed.map(
    ({ value: [reference, minor, currency = 'TWD'], ordinal }): SourceRow => ({
      ordinal,
      reference,
      description: reference,
      disposition: 'keep',
      currency,
      amountMinor: String(-minor),
      minorUnitDigits: 2,
      positions: image
        ? [{ page, region: { x: 0, y: 40, width: 200, height: 100 } }]
        : reference === '山丘旅店'
          ? [
              { page: 1, row: 1 },
              { page: 2, row: 1 },
            ]
          : [{ page, row: page === 1 ? ordinal + 1 : ordinal - first }],
    }),
  );
  const drafts: DraftInput[] = rows.map(({ ordinal, currency, amountMinor }) => ({
    rowOrdinals: [ordinal],
    currency,
    amountMinor,
    minorUnitDigits: 2,
    issueCodes: ordinal === 35 ? ['MANUAL_REVIEW'] : [],
    date: fixtureDate(ordinal),
  }));
  if (image) {
    rows.push({
      ordinal: 2,
      reference: '同張收據的付款區',
      disposition: 'continuation',
      positions: [{ page, region: { x: 0, y: 140, width: 200, height: 20 } }],
    });
    drafts[0]!.rowOrdinals.push(2);
  }
  return { page, rows, drafts };
}

export function fixtureRecognizer(
  statement: Buffer,
  receipt: Buffer,
  refund?: Buffer,
): OfflineDocumentRecognizer {
  async function register() {
    const answers = new Map<string, ImportPage>();
    await registerSample(answers, statement, [demoPage(1, false), demoPage(2, false)]);
    await registerSample(answers, receipt, [demoPage(1, true)]);
    if (refund) await registerSample(answers, refund, [refundPage()]);
    await registerSourceFixtures(answers);
    return answers;
  }

  let identityMap: ReturnType<typeof register> | undefined;
  return async ({ png, page, signal }) => {
    identityMap ??= register();
    const answers = await identityMap;
    signal.throwIfAborted();
    const result = answers.get(pageIdentity(page, png));
    if (!result) throw new Error('離線辨識替身找不到這一頁的虛構色標');
    return result;
  };
}
