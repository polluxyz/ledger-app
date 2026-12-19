/** 驗證一般 XLSX 的解碼、逐列金額、公式隔離及檔案上限。 */
import { MAX_IMPORT_BYTES } from './import-staging.types';
import { convertImportTable } from './import-table';
import { readImportXlsx } from './import-xlsx';
import { MAX_XLSX_EXPANDED_BYTES, MAX_XLSX_PARTS } from './import-xlsx-package';
import {
  relationshipNs,
  xlsxAppRows,
  xlsxFixtureParts,
  xlsxRow,
  xlsxTexts,
  zipFixture,
} from './import-xlsx.fixture-spec';

const bankHeader = ['Ref', 'Date', 'Details', 'CCY', 'Debit', 'Credit'];
const bankStyles =
  '<numFmts count="2"><numFmt numFmtId="164" formatCode="000000"/>' +
  '<numFmt numFmtId="165" formatCode="yyyy-mm-dd hh:mm"/></numFmts>' +
  '<cellXfs count="4"><xf numFmtId="0"/><xf numFmtId="14"/>' +
  '<xf numFmtId="164"/><xf numFmtId="165"/></cellXfs>';

function pageFor(table: Awaited<ReturnType<typeof readImportXlsx>>['table']) {
  const result = convertImportTable(table);
  if (result.status !== 'MAPPED') throw new Error('測試表格缺少對應');
  return result.page;
}

function bankRows(date: string, style: number): string {
  const rows = Array.from({ length: 11 }, (_, index) => {
    const row = 6 + index * 2;
    const credit = index % 2 === 0;
    const amountColumn = credit ? 'F' : 'E';
    return xlsxRow(
      row,
      '<c r="A' +
        row +
        '" s="2"><v>' +
        (index + 1) +
        '</v></c>' +
        '<c r="B' +
        row +
        '" s="' +
        style +
        '"><v>' +
        date +
        '</v></c>' +
        '<c r="C' +
        row +
        '" t="s"><v>0</v></c>' +
        '<c r="D' +
        row +
        '" t="inlineStr"><is><t>USD</t></is></c>' +
        '<c r="' +
        amountColumn +
        row +
        '"><v>' +
        (index + 1) +
        '.15</v></c>',
    );
  });
  return (
    xlsxRow(1, xlsxTexts(1, '虛構銀行')) +
    xlsxRow(4, xlsxTexts(4, ...bankHeader)) +
    xlsxRow(5, '') +
    rows.join('') +
    xlsxRow(27, xlsxTexts(27, ...bankHeader))
  );
}

function appBook(rows: number): Buffer {
  return zipFixture(xlsxFixtureParts([{ name: '虛構 App', rows: xlsxAppRows(rows) }]));
}

// 樣本完全在記憶體產生。逐列以獨立整數公式核對來源與草稿。
describe('XLSX 本機表格', () => {
  jest.setTimeout(30_000);

  it.each([
    { date1904: false, serial: '45351.5', style: 1 },
    { date1904: true, serial: '43889.5', style: 3 },
  ])('選可見工作表及第 4 列，保留 $serial 的原文及日期', async ({ date1904, serial, style }) => {
    const source = zipFixture(
      xlsxFixtureParts(
        [
          { name: '隱藏工作表', state: 'veryHidden', rows: xlsxAppRows(1) },
          { name: '封面', rows: xlsxRow(1, xlsxTexts(1, '說明')) },
          { name: '虛構銀行', rows: bankRows(serial, style) },
          { name: '隱藏資料', state: 'hidden', rows: xlsxAppRows(1) },
        ],
        {
          date1904,
          styles: bankStyles,
          sharedStrings: '<si><r><t>虛構</t></r><rPh><t>忽略</t></rPh><r><t>交易</t></r></si>',
        },
      ),
    );
    expect(await readImportXlsx(source)).toMatchObject({
      needsSelection: true,
      preview: { availableSheets: ['封面', '虛構銀行'], headerRow: 1 },
    });
    await expect(readImportXlsx(source, { sheet: '隱藏資料' })).rejects.toMatchObject({
      code: 'TABLE_MAPPING',
    });
    await expect(readImportXlsx(source, { sheet: '虛構銀行', headerRow: 5 })).rejects.toMatchObject(
      {
        code: 'TABLE_MAPPING',
        row: 5,
      },
    );
    const result = await readImportXlsx(source, { sheet: '虛構銀行', headerRow: 4 });
    expect(result.needsSelection).toBe(false);
    expect(result.table.rows[0]?.cells.slice(0, 3)).toEqual([
      { numberText: '1', referenceText: '000001' },
      { numberText: serial, dateText: '2024-02-29' },
      '虛構交易',
    ]);
    const page = pageFor(result.table);
    const expected = Array.from({ length: 11 }, (_, index) => {
      const reference = String(index + 1).padStart(6, '0');
      const amount = (BigInt(index + 1) * 100n + 15n) * (index % 2 === 0 ? 1n : -1n);
      return [
        reference,
        { sheet: '虛構銀行', row: 6 + index * 2, sheetOrdinal: 3 },
        String(amount),
      ];
    });
    expect(
      page.rows
        .filter(({ disposition }) => disposition === 'keep')
        .map(({ reference, positions, amountMinor }) => [reference, positions[0], amountMinor]),
    ).toEqual(expected);
    expect(page.drafts!.map(({ date, amountMinor }) => [date, amountMinor])).toEqual(
      expected.map(([, , amount]) => ['2024-02-29', amount]),
    );
    expect(page.rows.find(({ disposition }) => disposition === 'header')?.positions).toEqual([
      { sheet: '虛構銀行', row: 27, sheetOrdinal: 3 },
    ]);
    expect(page.rows.reduce((sum, row) => sum + BigInt(row.amountMinor ?? '0'), 0n)).toBe(615n);
  });

  it.each([1286, 2000])('保留 %d 筆 App 資料，逐筆核對金額與實體列號', async (count) => {
    const { table } = await readImportXlsx(appBook(count));
    const page = pageFor(table);
    const expected = Array.from({ length: count }, (_, index) => [
      String(index + 1).padStart(6, '0'),
      (index + 1) * 2 + 2,
      String(-(BigInt(index + 1) * 100n + 25n)),
    ]);
    expect(
      page.rows.map(({ reference, positions, amountMinor }) => [
        reference,
        'row' in positions[0]! ? positions[0].row : undefined,
        amountMinor,
      ]),
    ).toEqual(expected);
    expect(page.drafts!.map(({ amountMinor }) => amountMinor)).toEqual(
      expected.map((row) => row[2]),
    );
    expect(page.rows.reduce((sum, row) => sum + BigInt(row.amountMinor!), 0n)).toBe(
      -(((BigInt(count) * BigInt(count + 1)) / 2n) * 100n + BigInt(count) * 25n),
    );
  });

  it('公式、共用公式及陣列公式的快取只出現在本機預覽', async () => {
    const source = zipFixture(
      xlsxFixtureParts([
        {
          name: '公式',
          rows:
            xlsxRow(1, xlsxTexts(1, ...bankHeader)) +
            xlsxRow(
              2,
              xlsxTexts(2, '0002', '2024-02-29', '', 'USD') +
                '<c r="E2"><f t="shared" si="0" ref="E2:E3">1+2</f><v>987.65</v></c>' +
                '<c r="F2"><v>10</v></c>',
            ) +
            xlsxRow(
              3,
              xlsxTexts(3, '0003', '2024-02-29', '', 'USD') +
                '<c r="E3"><f t="shared" si="0"/><v>987.66</v></c>',
            ) +
            xlsxRow(
              4,
              xlsxTexts(4, '0004', '2024-02-29', '', 'USD') +
                '<c r="F4"><f t="array" ref="F4:F7">SUM(1,2)</f><v>987.67</v></c>',
            ) +
            xlsxRow(
              5,
              xlsxTexts(5, '0005', '2024-02-29', '', 'USD') + '<c r="F5"><v>987.68</v></c>',
            ) +
            xlsxRow(7, xlsxTexts(7, '0007', '2024-02-29', '', 'USD')) +
            xlsxRow(
              8,
              '<c r="A8" t="str"><f>1+2</f><v>secret-ref</v></c>' +
                '<c r="B8" t="d"><v>2024-02-29T00:00:00</v></c>' +
                '<c r="D8" t="inlineStr"><is><t>USD</t></is></c>' +
                '<c r="F8"><v>1.23E-1</v></c>',
            ) +
            xlsxRow(
              9,
              xlsxTexts(9, '0009', '2024-02-29', '', 'USD') + '<c r="F9"><v>1.23E1</v></c>',
            ),
        },
      ]),
    );
    const fetch = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('禁止外送'));
    try {
      const local = await readImportXlsx(source, {}, { includeFormulaCache: true });
      const ordinary = await readImportXlsx(source);
      expect(ordinary.preview.formulaPreviews).toBeUndefined();
      expect(ordinary.table).toEqual(local.table);
      expect(
        local.preview.formulaPreviews?.map(({ row, column, value }) => [row, column, value]),
      ).toEqual([
        [2, 5, { numberText: '987.65' }],
        [3, 5, { numberText: '987.66' }],
        [4, 6, { numberText: '987.67' }],
        [5, 6, { numberText: '987.68' }],
        [8, 1, 'secret-ref'],
      ]);
      expect(JSON.stringify(local.table)).not.toMatch(/987\.6|secret-ref|SUM|1\+2/);
      expect(local.table.rows.map(({ row, formulaColumns }) => [row, formulaColumns])).toEqual([
        [2, [5]],
        [3, [5]],
        [4, [6]],
        [5, [6]],
        [6, [6]],
        [7, [6]],
        [8, [1]],
        [9, undefined],
      ]);
      const page = pageFor(local.table);
      for (const draft of page.drafts!.slice(0, 7))
        expect(draft.issueCodes).toContain('TABLE_FORMULA_REVIEW_REQUIRED');
      expect(page.rows.map(({ amountMinor }) => amountMinor)).toEqual([
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        '1230',
      ]);
      expect(page.rows[6]!.reference).toBe('');
      expect(page.drafts![6]!.issueCodes).toContain('AMOUNT_PRECISION_MISMATCH');
      expect(page.drafts![6]!.date).toBe('2024-02-29');
      expect(page.drafts![7]!.issueCodes).toEqual([]);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      fetch.mockRestore();
    }
  });

  it('保留 1900 模式的數字原文並拒把虛構閏日當成交易日期', async () => {
    const source = zipFixture(
      xlsxFixtureParts(
        [
          {
            name: '日期',
            rows:
              xlsxRow(1, xlsxTexts(1, ...bankHeader)) +
              xlsxRow(
                2,
                '<c r="B2" s="1"><v>60</v></c><c r="D2" t="str"><v>USD</v></c>' +
                  '<c r="F2"><v>0.01</v></c>',
              ),
          },
        ],
        { styles: bankStyles },
      ),
    );
    const { table } = await readImportXlsx(source);
    expect(table.rows[0]?.cells[1]).toEqual({ numberText: '60' });
    expect(pageFor(table).drafts?.[0]).toMatchObject({
      amountMinor: '1',
      issueCodes: ['TABLE_DATE_INVALID'],
    });
  });

  it('接受 16 MiB 的合法檔案，拒收多 1 位元組與第 2,001 筆', async () => {
    const parts = xlsxFixtureParts([{ name: '測試', rows: xlsxAppRows(1) }]);
    parts['padding.bin'] = { data: Buffer.alloc(0), options: { stored: true } };
    const overhead = zipFixture(parts).byteLength;
    parts['padding.bin'] = {
      data: Buffer.alloc(MAX_IMPORT_BYTES - overhead),
      options: { stored: true },
    };
    const input = zipFixture(parts);
    expect(input.byteLength).toBe(16_777_216);
    await expect(readImportXlsx(input)).resolves.toMatchObject({ needsSelection: false });
    await expect(readImportXlsx(Buffer.concat([input, Buffer.alloc(1)]))).rejects.toMatchObject({
      code: 'TABLE_LIMIT',
    });
    await expect(readImportXlsx(appBook(2001))).rejects.toMatchObject({
      code: 'TABLE_LIMIT',
      row: 4004,
    });
  });

  it('接受第 512 項，拒收第 513 項', async () => {
    const parts = xlsxFixtureParts([{ name: '測試', rows: xlsxAppRows(1) }]);
    for (let i = Object.keys(parts).length; i < MAX_XLSX_PARTS; i++)
      parts['part' + i + '.bin'] = '';
    expect(Object.keys(parts)).toHaveLength(512);
    await expect(readImportXlsx(zipFixture(parts))).resolves.toMatchObject({
      needsSelection: false,
    });
    parts['overflow.bin'] = '';
    await expect(readImportXlsx(zipFixture(parts))).rejects.toMatchObject({ code: 'TABLE_LIMIT' });
  });

  it('按實際解壓量放行 64 MiB，拒收多 1 位元組或不符宣告大小', async () => {
    const parts = xlsxFixtureParts([{ name: '測試', rows: xlsxAppRows(1) }]);
    const metadata = Object.values(parts).reduce(
      (sum, part) => sum + Buffer.byteLength(part as string),
      0,
    );
    const block = Buffer.alloc(1024 * 1024);
    for (let i = 0; i < 63; i++) parts['block' + i + '.bin'] = block;
    parts['remainder.bin'] = block.subarray(metadata);
    const exact = zipFixture(parts);
    expect(exact.byteLength).toBeLessThan(MAX_IMPORT_BYTES);
    expect(metadata + 63 * block.byteLength + block.subarray(metadata).byteLength).toBe(67_108_864);
    await expect(readImportXlsx(exact)).resolves.toMatchObject({ needsSelection: false });
    const peak = process.resourceUsage().maxRSS;
    console.info('XLSX 64 MiB 解壓測項程序峰值 RSS（KiB）', peak);
    expect(peak).toBeGreaterThan(0);
    parts['remainder.bin'] = block.subarray(metadata - 1);
    expect(metadata + 63 * block.byteLength + block.subarray(metadata - 1).byteLength).toBe(
      MAX_XLSX_EXPANDED_BYTES + 1,
    );
    await expect(readImportXlsx(zipFixture(parts))).rejects.toMatchObject({ code: 'TABLE_LIMIT' });
    parts['remainder.bin'] = {
      data: block.subarray(metadata - 1),
      options: { directorySize: block.length - metadata },
    };
    await expect(readImportXlsx(zipFixture(parts))).rejects.toMatchObject({
      code: 'TABLE_STRUCTURE',
    });
  });

  it('拒收截斷、壞校驗碼、偽裝、不支援格式、加密、巨集及外部連結', async () => {
    const parts = xlsxFixtureParts([{ name: '測試', rows: xlsxAppRows(1) }]);
    const valid = zipFixture(parts);
    const corrupt = Buffer.from(valid);
    const directoryOffset = corrupt.readUInt32LE(corrupt.length - 6);
    corrupt[directoryOffset + 16]! ^= 1;
    const hiddenDirectoryEntry = Buffer.from(valid);
    const lowerCount = valid.readUInt16LE(valid.length - 12) - 1;
    hiddenDirectoryEntry.writeUInt16LE(lowerCount, valid.length - 14);
    hiddenDirectoryEntry.writeUInt16LE(lowerCount, valid.length - 12);
    const externalRelationship =
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="external" Type="' +
      relationshipNs +
      '/hyperlink" Target="https://example.invalid/" TargetMode="External"/></Relationships>';
    for (const rejected of [
      valid.subarray(0, valid.length - 1),
      corrupt,
      hiddenDirectoryEntry,
      Buffer.from('Ref,Date\n001,2024-01-01'),
      Buffer.from('d0cf11e0a1b11ae10000000000000000', 'hex'),
      zipFixture({ 'file.xml': '<xml/>' }),
      zipFixture({ ...parts, 'xl/encrypted.bin': { data: 'local', options: { flags: 0x801 } } }),
      zipFixture({ ...parts, 'xl/vbaProject.bin': 'local' }),
      zipFixture({ ...parts, 'xl/externalLinks/externalLink1.xml': '<externalLink/>' }),
      zipFixture({ ...parts, 'xl/worksheets/_rels/sheet1.xml.rels': externalRelationship }),
      zipFixture({
        ...parts,
        'extra.xml':
          '<!DOCTYPE x [<!ENTITY value SYSTEM "https://example.invalid/">]><x>&value;</x>',
      }),
      zipFixture({ ...parts, 'extra.xml': '<x>' }),
      zipFixture({ ...parts, '../escaped.bin': 'local' }),
    ]) {
      await expect(readImportXlsx(rejected)).rejects.toMatchObject({ code: 'TABLE_STRUCTURE' });
    }
  });
});
