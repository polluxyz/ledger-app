/** 用已知虛構檔的遮蔽像素識別頁面。答案來自樣本清單，不讀取上傳檔的交易。 */
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  bankContinuation,
  selectionCardAnswer,
  shortAnswers,
  type ExpectedRow,
} from '../src/imports/fixtures/answers.fixture-spec';
import { documents } from '../src/imports/fixtures/sources.fixture-spec';
import { decodeImportFile } from '../src/imports/import-decode';
import { renderImportPage } from '../src/imports/import-preview-image';
import type { ImportPage, SourceRow } from '../src/imports/import-staging.types';
import {
  xlsxAppRows,
  xlsxFixtureParts,
  xlsxRow,
  xlsxTexts,
  zipFixture,
} from '../src/imports/import-xlsx.fixture-spec';

const samples = {
  'historical-bank.pdf': shortAnswers['historical-bank.pdf'],
  'historical-bank-scan.pdf': shortAnswers['historical-bank.pdf'],
  'selection-0007.pdf': selectionCardAnswer('0007'),
  'online-top.png': shortAnswers['online-top.png'],
  'passbook-scan.jpg': shortAnswers['passbook-scan.jpg'],
  'receipt.png': shortAnswers['receipt.png'],
} satisfies Record<string, ExpectedRow[][]>;
type Sample = keyof typeof samples;
const files = join(__dirname, '../src/imports/fixtures/files');

function samplePositions(file: Sample, reference: string, page: number, row: number) {
  if (reference === 'B06+') return bankContinuation.positions;
  // 圖片暫存以像素框定位。存摺的列已旋轉，因此框住各列左側的來源編號。
  if (file === 'passbook-scan.jpg')
    return [{ page, region: { x: 40, y: 118 + (row - 1) * 24, width: 54, height: 20 } }];
  if (file === 'online-top.png' || file === 'receipt.png')
    return [{ page, region: { x: 24, y: 96 + (row - 1) * 24, width: 200, height: 24 } }];
  return [{ page, row }];
}

function samplePages(file: Sample): ImportPage[] {
  const original = documents().find((source) => source.file === file);
  if (!original) throw new Error(`缺少虛構樣本 ${file}`);
  let ordinal = 0;
  return samples[file].map((entries, index) => {
    const page = index + 1;
    const drafts: NonNullable<ImportPage['drafts']> = [];
    const rows = entries.map(([reference, currency, amount, fate], offset): SourceRow => {
      const row = offset + 1;
      ordinal++;
      const positions = samplePositions(file, reference, page, row);
      const amountMinor = amount?.toString();
      if (fate === undefined || fate === 'keep' || fate === 'recognition-only') {
        const [purchaseDate, postingDate] = original.pages[index]![offset]!.slice(1);
        drafts.push({
          rowOrdinals: reference === 'B06+' ? [8, ordinal] : [ordinal],
          issueCodes: [],
          date: reference === 'B06+' ? original.pages[0]![7]![1] : purchaseDate,
          ...(file === 'selection-0007.pdf' ? { purchaseDate, postingDate } : {}),
          currency,
          amountMinor,
          minorUnitDigits: 2,
        });
      }
      const description =
        file === 'receipt.png' && fate === 'receipt-component'
          ? original.pages[index]![offset]![1]!
          : reference;
      return {
        ordinal,
        reference: description,
        positions,
        disposition: fate ?? 'keep',
        currency,
        amountMinor,
        // 收據列的文字是品項，不提供店名。其他來源以說明欄帶入交易名稱。
        ...(file === 'receipt.png' ? { minorUnitDigits: 2 } : { description }),
      };
    });
    if (file === 'receipt.png') {
      const paid = rows.find(({ reference }) => reference === 'Paid')!;
      drafts.push({
        rowOrdinals: rows
          .filter((row) => row === paid || row.disposition === 'receipt-component')
          .map(({ ordinal }) => ordinal),
        issueCodes: [],
        date: original.caption,
        currency: 'TWD',
        amountMinor: `-${paid.amountMinor}`,
        minorUnitDigits: 2,
      });
    }
    return { page, rows, drafts };
  });
}

export async function receiptSourceFixture() {
  const bytes = await readFile(join(files, 'receipt.png'));
  return { bytes, pages: samplePages('receipt.png') };
}

export function pageIdentity(page: number, png: Buffer): string {
  return `${page}:${createHash('sha256').update(png).digest('hex')}`;
}

export async function registerSample(
  answers: Map<string, ImportPage>,
  bytes: Buffer,
  pages: readonly ImportPage[],
  mask = true,
): Promise<void> {
  const decoded = await decodeImportFile(bytes);
  if (decoded?.pages.length !== pages.length) throw new Error('虛構樣本頁數不符');
  for (const page of decoded.pages) {
    // 與桌機「遮蔽帳號」的預設框選一致。任意改框需另建樣本。
    const png = await renderImportPage(
      page,
      mask
        ? [
            {
              left: 0,
              top: 0,
              right: Math.max(1, Math.floor(page.width / 4)),
              bottom: Math.max(1, Math.floor(page.height / 8)),
            },
          ]
        : [],
    );
    const key = pageIdentity(page.index + 1, png);
    if (answers.has(key)) throw new Error('虛構樣本副本重複');
    answers.set(key, pages[page.index]!);
  }
}

export async function registerSourceFixtures(answers: Map<string, ImportPage>): Promise<void> {
  for (const file of Object.keys(samples) as Sample[]) {
    await registerSample(answers, await readFile(join(files, file)), samplePages(file));
  }
}

export async function prepareProductionSources(
  root: string,
  answers: Map<string, ImportPage>,
): Promise<Record<string, string>> {
  const filenames = [
    'historical-bank-scan.pdf',
    'selection-0007.pdf',
    'online-top.png',
    'passbook-scan.jpg',
    'receipt.png',
  ] as const;
  const paths: Record<string, string> = {};
  for (const file of filenames) {
    const path = join(files, file);
    await registerSample(answers, await readFile(path), samplePages(file), false);
    paths[file] = path;
  }
  for (const file of ['bank-export.csv', 'app-export.json']) paths[file] = join(files, file);
  const excel = join(root, 'app-export.xlsx');
  await writeFile(
    excel,
    zipFixture(
      xlsxFixtureParts([
        { name: '說明', rows: xlsxRow(1, xlsxTexts(1, '虛構活頁簿')) },
        { name: '虛構明細', rows: xlsxAppRows(3) },
      ]),
    ),
    { flag: 'wx' },
  );
  paths['app-export.xlsx'] = excel;
  return paths;
}
