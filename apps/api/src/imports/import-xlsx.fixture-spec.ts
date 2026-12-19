/** 用 Node 產生虛構 XLSX，並可獨立調整 ZIP 欄位驗證解碼。 */
import { crc32, deflateRawSync } from 'node:zlib';

export const spreadsheetNs = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
export const relationshipNs = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const packageNs = 'http://schemas.openxmlformats.org/package/2006/';
const manifest = '[Content_Types].xml';

interface PartOptions {
  stored?: boolean;
  flags?: number;
  directorySize?: number;
}

type PartData = string | Buffer | { data: string | Buffer; options: PartOptions };
export type XlsxFixtureParts = Record<string, PartData>;

export function zipFixture(parts: XlsxFixtureParts): Buffer {
  const files: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  let directoryBytes = 0;
  for (const [path, input] of Object.entries(parts)) {
    const { data, options } =
      typeof input === 'string' || Buffer.isBuffer(input) ? { data: input, options: {} } : input;
    const name = Buffer.from(path);
    const bytes = typeof data === 'string' ? Buffer.from(data) : data;
    const compressed = options.stored ? bytes : deflateRawSync(bytes);
    const flags = options.flags ?? 0x800;
    const checksum = crc32(bytes);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(options.stored ? 0 : 8, 8);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(bytes.length, 22);
    local.writeUInt16LE(name.length, 26);
    files.push(local, name, compressed);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(options.stored ? 0 : 8, 10);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(options.directorySize ?? bytes.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    directory.push(central, name);
    offset += local.length + name.length + compressed.length;
    directoryBytes += central.length + name.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(directory.length / 2, 8);
  end.writeUInt16LE(directory.length / 2, 10);
  end.writeUInt32LE(directoryBytes, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...files, ...directory, end]);
}

interface FixtureSheet {
  name: string;
  rows: string;
  state?: 'hidden' | 'veryHidden';
}

interface WorkbookOptions {
  date1904?: boolean;
  sharedStrings?: string;
  styles?: string;
}

export function xlsxFixtureParts(
  sheets: FixtureSheet[],
  options: WorkbookOptions = {},
): XlsxFixtureParts {
  const parts: XlsxFixtureParts = {
    [manifest]:
      '<Types xmlns="' +
      packageNs +
      'content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Default Extension="bin" ContentType="application/octet-stream"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      '</Types>',
    '_rels/.rels':
      '<Relationships xmlns="' +
      packageNs +
      'relationships">' +
      '<Relationship Id="rId1" Type="' +
      relationshipNs +
      '/officeDocument" Target="xl/workbook.xml"/>' +
      '</Relationships>',
  };
  const declarations: string[] = [];
  const relationships: string[] = [];
  sheets.forEach(({ name, rows, state }, index) => {
    const id = String(index + 1);
    declarations.push(
      '<sheet name="' +
        name +
        '" sheetId="' +
        id +
        '" r:id="rId' +
        id +
        '"' +
        (state ? ' state="' + state + '"' : '') +
        '/>',
    );
    relationships.push(
      '<Relationship Id="rId' +
        id +
        '" Type="' +
        relationshipNs +
        '/worksheet" Target="worksheets/sheet' +
        id +
        '.xml"/>',
    );
    parts['xl/worksheets/sheet' + id + '.xml'] =
      '<worksheet xmlns="' + spreadsheetNs + '"><sheetData>' + rows + '</sheetData></worksheet>';
  });
  if (options.sharedStrings) {
    parts['xl/sharedStrings.xml'] =
      '<sst xmlns="' + spreadsheetNs + '">' + options.sharedStrings + '</sst>';
    relationships.push(
      '<Relationship Id="strings" Type="' +
        relationshipNs +
        '/sharedStrings" Target="sharedStrings.xml"/>',
    );
  }
  if (options.styles) {
    parts['xl/styles.xml'] =
      '<styleSheet xmlns="' + spreadsheetNs + '">' + options.styles + '</styleSheet>';
    relationships.push(
      '<Relationship Id="styles" Type="' + relationshipNs + '/styles" Target="styles.xml"/>',
    );
  }
  parts['xl/workbook.xml'] =
    '<workbook xmlns="' +
    spreadsheetNs +
    '" xmlns:r="' +
    relationshipNs +
    '">' +
    '<workbookPr date1904="' +
    Number(Boolean(options.date1904)) +
    '"/>' +
    '<sheets>' +
    declarations.join('') +
    '</sheets></workbook>';
  parts['xl/_rels/workbook.xml.rels'] =
    '<Relationships xmlns="' +
    packageNs +
    'relationships">' +
    relationships.join('') +
    '</Relationships>';
  return parts;
}

export function xlsxTexts(row: number, ...values: string[]): string {
  return values
    .map(
      (value, index) =>
        '<c r="' +
        String.fromCharCode(65 + index) +
        row +
        '" t="inlineStr"><is><t>' +
        value +
        '</t></is></c>',
    )
    .join('');
}

export function xlsxRow(row: number, cells: string): string {
  return '<row r="' + row + '">' + cells + '</row>';
}

export function xlsxAppRows(count: number): string {
  const header = xlsxRow(
    2,
    xlsxTexts(2, 'id', 'date', 'category', 'currency', 'signedAmount', 'account', 'toAccount'),
  );
  const data = Array.from({ length: count }, (_, index) => {
    const row = (index + 1) * 2 + 2;
    const reference = String(index + 1).padStart(6, '0');
    return xlsxRow(
      row,
      xlsxTexts(row, reference, '2024-02-29', '虛構分類', 'TWD') +
        '<c r="E' +
        row +
        '"><v>-' +
        (index + 1) +
        '.25</v></c>' +
        '<c r="F' +
        row +
        '" t="inlineStr"><is><t>虛構帳戶</t></is></c>',
    );
  });
  return header + data.join('');
}
