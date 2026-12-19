/** 串流讀取選定工作表，保留實體位置及公式涵蓋的儲存格。 */
import { MAX_XLSX_ROW } from './import-staging.types';
import {
  ImportTableError,
  MAX_TABLE_CELL_LENGTH,
  MAX_TABLE_COLUMNS,
  MAX_TABLE_ROWS,
  type ImportTableCell,
} from './import-table-reader';
import {
  attr,
  invalidWorkbook,
  matchesPath,
  spreadsheetNamespaces,
  type XlsxXmlVisitor,
} from './import-xlsx-package';
import { xlsxValue, type XlsxStyles } from './import-xlsx-values';

export type XlsxCell = ImportTableCell | { sharedIndex: number };
export type XlsxFormulaCache = { row: number; column: number; value: XlsxCell };

export interface XlsxRow {
  row: number;
  cells: XlsxCell[];
  formulaColumns: number[];
}

interface PendingCell {
  column: number;
  kind: string;
  style: number;
  text: string;
  formula: boolean;
  valueSeen: boolean;
}

export function xlsxIndex(text: string | undefined, max: number, min = 0): number {
  if (!text || !/^\d+$/.test(text)) invalidWorkbook();
  const index = Number(text);
  if (!Number.isSafeInteger(index) || index < min || index > max) invalidWorkbook();
  return index;
}

function coordinates(text: string): { row: number; column: number } {
  const match = /^\$?([A-Z]{1,3})\$?([1-9]\d{0,6})$/.exec(text);
  if (!match) return invalidWorkbook();
  let column = 0;
  for (const letter of match[1]!) column = column * 26 + letter.charCodeAt(0) - 64;
  if (column > 16_384) invalidWorkbook();
  return { row: xlsxIndex(match[2], MAX_XLSX_ROW, 1), column };
}

export function isXlsxBlank(cell: XlsxCell): boolean {
  return cell == null || (typeof cell === 'string' && cell.trim().length === 0);
}

/** 只保留已選表頭及資料。公式範圍依列遞進，壓縮空白列不改變來源位置。 */
export class XlsxSheet implements XlsxXmlVisitor {
  readonly rows: XlsxRow[] = [];
  readonly caches: XlsxFormulaCache[] = [];
  private priorRow = 0;
  private current?: XlsxRow;
  private previousColumn = 0;
  private cell?: PendingCell;
  private capture = false;
  private sheetDataSeen = false;
  private readonly formulaEnds = new Map<number, number>();

  constructor(
    private readonly styles: XlsxStyles,
    private readonly date1904: boolean,
    private readonly headerRow?: number,
    private readonly preview = false,
  ) {}

  readonly open: NonNullable<XlsxXmlVisitor['open']> = (tag, path) => {
    if (path.length === 1 && (!spreadsheetNamespaces.has(tag.uri) || tag.local !== 'worksheet'))
      invalidWorkbook();
    if (matchesPath(path, 'worksheet', 'sheetData')) {
      if (this.sheetDataSeen) invalidWorkbook();
      this.sheetDataSeen = true;
    }
    if (matchesPath(path, 'worksheet', 'sheetData', 'row')) this.startRow(attr(tag, 'r'));
    if (!this.current) return;
    const cellPath = ['worksheet', 'sheetData', 'row', 'c'];
    if (matchesPath(path, ...cellPath)) {
      const address = attr(tag, 'r');
      const { row, column } = address
        ? coordinates(address)
        : { row: this.current.row, column: this.previousColumn + 1 };
      if (row !== this.current.row || column <= this.previousColumn || column > 16_384)
        invalidWorkbook();
      this.previousColumn = column;
      const style = attr(tag, 's');
      this.cell = {
        column,
        kind: attr(tag, 't') ?? 'n',
        style:
          style === undefined ? 0 : xlsxIndex(style, Math.max(0, this.styles.cells.length - 1)),
        text: '',
        formula: false,
        valueSeen: false,
      };
    }
    if (!this.cell) return;
    if (matchesPath(path, ...cellPath, 'f')) this.formula(attr(tag, 'ref'), attr(tag, 't'));
    if (matchesPath(path, ...cellPath, 'v') || matchesPath(path, ...cellPath, 'is')) {
      if (this.cell.valueSeen) invalidWorkbook();
      this.cell.valueSeen = true;
    }
    this.capture =
      matchesPath(path, ...cellPath, 'v') ||
      matchesPath(path, ...cellPath, 'is', 't') ||
      matchesPath(path, ...cellPath, 'is', 'r', 't');
  };

  readonly text: NonNullable<XlsxXmlVisitor['text']> = (text) => {
    const cell = this.cell;
    if (!cell || !this.capture) return;
    if (cell.text.length + text.length > MAX_TABLE_CELL_LENGTH)
      throw new ImportTableError('TABLE_LIMIT', this.current?.row, cell.column);
    cell.text += text;
  };

  readonly close: NonNullable<XlsxXmlVisitor['close']> = (_tag, path) => {
    this.capture = false;
    if (matchesPath(path, 'worksheet', 'sheetData', 'row', 'c')) this.finishCell();
    if (matchesPath(path, 'worksheet', 'sheetData', 'row')) {
      if (!this.current) invalidWorkbook();
      this.finishRow(this.current);
      this.current = undefined;
    }
    if (matchesPath(path, 'worksheet', 'sheetData')) this.fillFormulaRows(MAX_XLSX_ROW + 1);
    if (matchesPath(path, 'worksheet') && !this.sheetDataSeen) invalidWorkbook();
  };

  private startRow(address: string | undefined): void {
    const row = address === undefined ? this.priorRow + 1 : xlsxIndex(address, MAX_XLSX_ROW, 1);
    if (row <= this.priorRow || row > MAX_XLSX_ROW) invalidWorkbook();
    this.fillFormulaRows(row);
    this.current = { row, cells: [], formulaColumns: [] };
    this.previousColumn = 0;
  }

  private formula(reference: string | undefined, kind: string | undefined): void {
    const cell = this.cell!;
    const { row } = this.current!;
    if (cell.formula || (kind && !['normal', 'shared', 'array', 'dataTable'].includes(kind)))
      invalidWorkbook();
    cell.formula = true;
    if (cell.column > MAX_TABLE_COLUMNS)
      throw new ImportTableError('TABLE_LIMIT', row, cell.column);
    if (!reference) return;
    const [first, last = first, ...extra] = reference.split(':');
    if (!first || !last || extra.length) invalidWorkbook();
    const start = coordinates(first);
    const end = coordinates(last);
    if (
      start.row !== row ||
      start.column !== cell.column ||
      end.row < row ||
      end.column < cell.column
    )
      invalidWorkbook();
    if (end.column > MAX_TABLE_COLUMNS) throw new ImportTableError('TABLE_LIMIT', row, end.column);
    for (let column = start.column; column <= end.column; column++) {
      if ((this.formulaEnds.get(column) ?? 0) >= row) invalidWorkbook();
      this.formulaEnds.set(column, end.row);
    }
  }

  private finishCell(): void {
    const cell = this.cell!;
    const current = this.current!;
    this.cell = undefined;
    const { row } = current;
    const { column, kind, text, style } = cell;
    const formula = cell.formula || (this.formulaEnds.get(column) ?? 0) >= row;
    if (formula) current.formulaColumns.push(column);
    if (!cell.valueSeen) return;
    if (column > MAX_TABLE_COLUMNS) throw new ImportTableError('TABLE_LIMIT', row, column);
    // 公式快取只在本機預覽收集，普通表格不保存快取或公式文字。
    if (formula && (!this.preview || this.rows.length > 10 || row < (this.headerRow ?? 1))) return;
    const value =
      kind === 's'
        ? { sharedIndex: xlsxIndex(text, Number.MAX_SAFE_INTEGER) }
        : xlsxValue(kind, text, style, this.styles, this.date1904, row, column);
    if (formula) {
      if (value !== undefined) this.caches.push({ row, column, value });
    } else {
      current.cells[column - 1] = value;
    }
  }

  private fillFormulaRows(before: number): void {
    let row = Math.max(this.priorRow + 1, this.headerRow ?? 1);
    while (row < before && this.formulaEnds.size) {
      if (![...this.formulaEnds.values()].some((end) => end >= row)) break;
      this.finishRow({ row, cells: [], formulaColumns: [] });
      row++;
    }
  }

  private finishRow(current: XlsxRow): void {
    const { row, formulaColumns } = current;
    this.priorRow = row;
    for (const [column, end] of this.formulaEnds) {
      if (end < row) this.formulaEnds.delete(column);
      else if (!formulaColumns.includes(column)) formulaColumns.push(column);
    }
    if (row < (this.headerRow ?? 1) || (!formulaColumns.length && current.cells.every(isXlsxBlank)))
      return;
    if (this.rows.length > MAX_TABLE_ROWS) throw new ImportTableError('TABLE_LIMIT', row);
    this.rows.push(current);
  }
}
