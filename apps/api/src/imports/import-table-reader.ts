/** 在本機讀取單張 CSV 或 JSON 表格，保留欄次與來源列號。 */
import { TextDecoder } from 'node:util';
import { MAX_IMPORT_BYTES } from './import-staging.types';

export type ImportTextTableFormat = 'CSV' | 'JSON';
export type ImportTableFormat = ImportTextTableFormat | 'XLSX';
export type ImportTableCell =
  | string
  | { numberText: string; dateText?: string; referenceText?: string }
  | boolean
  | null
  | undefined;

export interface ImportTableRow {
  row: number;
  cells: ImportTableCell[];
  repeatedHeader: boolean;
  formulaColumns?: number[];
}

export interface ImportTable {
  format: ImportTableFormat;
  sheet: string;
  sheetOrdinal?: number;
  headers: string[];
  rows: ImportTableRow[];
}

export const MAX_TABLE_ROWS = 2000;
export const MAX_TABLE_COLUMNS = 128;
export const MAX_TABLE_CELL_LENGTH = 16_384;
const reservedKeys = new Set(['__proto__', 'constructor', 'prototype']);

/** 錯誤保留固定代碼及位置，避免把原檔內容放進日誌。 */
export class ImportTableError extends Error {
  constructor(
    readonly code: 'TABLE_LIMIT' | 'TABLE_ENCODING' | 'TABLE_STRUCTURE' | 'TABLE_MAPPING',
    readonly row?: number,
    readonly column?: number,
  ) {
    super(code);
  }
}

export function validateTableCell(value: string, row?: number, column?: number): string {
  if (value.length > MAX_TABLE_CELL_LENGTH) throw new ImportTableError('TABLE_LIMIT', row, column);
  // 拒絕二進位控制字元及 JSON 跳脫後出現的未配對代理碼。
  if (/[\p{Cc}\p{Cs}]/u.test(value.replace(/[\r\n\t]/g, '')))
    throw new ImportTableError('TABLE_STRUCTURE', row, column);
  return value;
}

export function validateTableHeader(header: string, column: number, row = 1): void {
  if (reservedKeys.has(header.trim())) throw new ImportTableError('TABLE_STRUCTURE', row, column);
}

function decodeTable(bytes: Uint8Array): string {
  if (bytes.byteLength > MAX_IMPORT_BYTES) throw new ImportTableError('TABLE_LIMIT');
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new ImportTableError('TABLE_ENCODING');
  }
}

interface CsvField {
  value: string;
  end: number;
}

function quotedCsvField(text: string, start: number, row: number, column: number): CsvField {
  const parts: string[] = [];
  let segment = start + 1;
  for (;;) {
    const quote = text.indexOf('"', segment);
    if (quote === -1) throw new ImportTableError('TABLE_STRUCTURE', row, column);
    if (quote - start > MAX_TABLE_CELL_LENGTH * 2 + 1)
      throw new ImportTableError('TABLE_LIMIT', row, column);
    parts.push(text.slice(segment, quote));
    if (text[quote + 1] !== '"') return { value: parts.join('"'), end: quote + 1 };
    segment = quote + 2;
  }
}

function readCsv(text: string): ImportTable {
  const records: { row: number; cells: string[] }[] = [];
  const unquoted = /[^",\r\n]*/y;
  let cursor = 0;
  let line = 1;
  while (cursor < text.length) {
    if (records.length > MAX_TABLE_ROWS) throw new ImportTableError('TABLE_LIMIT', line);
    const row = line;
    const cells: string[] = [];
    for (;;) {
      const column = cells.length + 1;
      if (column > MAX_TABLE_COLUMNS) throw new ImportTableError('TABLE_LIMIT', row, column);
      unquoted.lastIndex = cursor;
      const field =
        text[cursor] === '"'
          ? quotedCsvField(text, cursor, row, column)
          : { value: unquoted.exec(text)![0], end: unquoted.lastIndex };
      cells.push(validateTableCell(field.value, row, column));
      line += field.value.match(/\r\n|\r|\n/g)?.length ?? 0;
      cursor = field.end;
      if (text[cursor] !== ',') break;
      cursor++;
    }
    if (cursor < text.length) {
      if (text[cursor] !== '\r' && text[cursor] !== '\n')
        throw new ImportTableError('TABLE_STRUCTURE', row, cells.length);
      cursor += text[cursor] === '\r' && text[cursor + 1] === '\n' ? 2 : 1;
      line++;
    }
    records.push({ row, cells });
  }
  const [header, ...recordsAfterHeader] = records;
  if (!header || !recordsAfterHeader.length) throw new ImportTableError('TABLE_STRUCTURE');
  header.cells.forEach((value, index) => validateTableHeader(value, index + 1));
  const rows = recordsAfterHeader.map(({ row, cells }) => {
    if (cells.length !== header.cells.length) throw new ImportTableError('TABLE_STRUCTURE', row);
    return { row, cells, repeatedHeader: cells.every((value, i) => value === header.cells[i]) };
  });
  return { format: 'CSV', sheet: '1', headers: header.cells, rows };
}

/** 只接受扁平物件陣列。數字保留字面值，重複鍵在覆蓋前拒收。 */
class JsonTableReader {
  private position = 0;
  private row = 1;
  private readonly whitespace = /[ \t\r\n]*/y;
  private readonly scalar = /(?:-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/y;
  private readonly columns = new Map<string, number>();

  constructor(private readonly text: string) {}

  read(): ImportTable {
    const rows: ImportTableRow[] = [];
    this.expect('[');
    do {
      this.row++;
      if (rows.length >= MAX_TABLE_ROWS) throw new ImportTableError('TABLE_LIMIT', this.row);
      rows.push({ row: this.row, cells: this.record(), repeatedHeader: false });
    } while (this.take(','));
    this.expect(']');
    this.skipWhitespace();
    if (this.position !== this.text.length) throw new ImportTableError('TABLE_STRUCTURE', this.row);
    const headers = [...this.columns.keys()];
    for (const row of rows) {
      // 原始物件若省略欄位，維持缺值。其他列新增的欄位不會覆蓋原欄次。
      row.cells = Array.from({ length: headers.length }, (_, index) => row.cells[index]);
    }
    return { format: 'JSON', sheet: '1', headers, rows };
  }

  private record(): ImportTableCell[] {
    const cells: ImportTableCell[] = [];
    const keys = new Set<string>();
    this.expect('{');
    do {
      this.skipWhitespace();
      const key = this.string(keys.size + 1);
      const index = this.columns.get(key) ?? this.columns.size;
      const column = index + 1;
      if (column > MAX_TABLE_COLUMNS) throw new ImportTableError('TABLE_LIMIT', this.row, column);
      validateTableHeader(key, column, this.row);
      if (keys.has(key)) throw new ImportTableError('TABLE_STRUCTURE', this.row, column);
      keys.add(key);
      this.columns.set(key, index);
      this.expect(':');
      cells[index] = this.value(column);
    } while (this.take(','));
    this.expect('}');
    return cells;
  }

  private skipWhitespace(): void {
    this.whitespace.lastIndex = this.position;
    this.whitespace.exec(this.text);
    this.position = this.whitespace.lastIndex;
  }

  private take(char: string): boolean {
    this.skipWhitespace();
    if (this.text[this.position] !== char) return false;
    this.position++;
    return true;
  }

  private expect(char: string): void {
    if (!this.take(char)) throw new ImportTableError('TABLE_STRUCTURE', this.row);
  }

  private string(column: number): string {
    const start = this.position;
    if (this.text[start] !== '"') throw new ImportTableError('TABLE_STRUCTURE', this.row, column);
    for (let end = start + 1; end < this.text.length; end++) {
      if (end - start > MAX_TABLE_CELL_LENGTH * 6 + 1)
        throw new ImportTableError('TABLE_LIMIT', this.row, column);
      if (this.text[end] === '\\') {
        end++;
      } else if (this.text[end] === '"') {
        let value: string;
        try {
          value = JSON.parse(this.text.slice(start, end + 1)) as string;
        } catch {
          throw new ImportTableError('TABLE_STRUCTURE', this.row, column);
        }
        this.position = end + 1;
        return validateTableCell(value, this.row, column);
      }
    }
    throw new ImportTableError('TABLE_STRUCTURE', this.row, column);
  }

  private value(column: number): ImportTableCell {
    this.skipWhitespace();
    if (this.text[this.position] === '"') return this.string(column);
    this.scalar.lastIndex = this.position;
    const match = this.scalar.exec(this.text);
    if (!match) throw new ImportTableError('TABLE_STRUCTURE', this.row, column);
    this.position = this.scalar.lastIndex;
    switch (match[0]) {
      case 'true':
        return true;
      case 'false':
        return false;
      case 'null':
        return null;
      default:
        return { numberText: validateTableCell(match[0], this.row, column) };
    }
  }
}

/** CSV 採實體起始行。JSON 以虛擬表頭為第 1 列，再按物件次序編號。 */
export function readImportTable(bytes: Uint8Array, format: ImportTextTableFormat): ImportTable {
  if (format !== 'CSV' && format !== 'JSON') throw new ImportTableError('TABLE_STRUCTURE');
  const text = decodeTable(bytes);
  return format === 'CSV' ? readCsv(text) : new JsonTableReader(text).read();
}
