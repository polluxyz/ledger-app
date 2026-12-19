/** 將一般 XLSX 活頁簿轉成可交給匯入流程的單張表格。 */
import { MAX_XLSX_ROW } from './import-staging.types';
import {
  ImportTableError,
  MAX_TABLE_CELL_LENGTH,
  validateTableCell,
  validateTableHeader,
  type ImportTable,
  type ImportTableCell,
} from './import-table-reader';
import {
  XlsxPackage,
  attr,
  invalidWorkbook,
  matchesPath,
  relationshipId,
  spreadsheetNamespaces,
  type XlsxXmlVisitor,
} from './import-xlsx-package';
import { XlsxSheet, isXlsxBlank, xlsxIndex, type XlsxCell } from './import-xlsx-sheet';
import type { XlsxStyles } from './import-xlsx-values';

export interface XlsxSelection {
  sheet?: string;
  headerRow?: number;
}

export interface XlsxPreviewDetails {
  availableSheets: string[];
  headerRow?: number;
  formulaPreviews?: { row: number; column: number; value: ImportTableCell }[];
}

interface XlsxRead {
  table: ImportTable;
  preview: XlsxPreviewDetails;
  needsSelection: boolean;
}

interface WorkbookSheet {
  name: string;
  relationship: string;
  visible: boolean;
}

function requireRoot(path: Parameters<NonNullable<XlsxXmlVisitor['open']>>[1], name: string): void {
  const root = path[0];
  if (!root || root.local !== name || !spreadsheetNamespaces.has(root.uri)) invalidWorkbook();
}

async function readWorkbook(
  book: XlsxPackage,
  part: string,
): Promise<{ sheets: WorkbookSheet[]; date1904: boolean }> {
  const sheets: WorkbookSheet[] = [];
  const names = new Set<string>();
  const relationships = new Set<string>();
  let date1904 = false;
  let settingsSeen = false;
  await book.xml(part, {
    open: (tag, path) => {
      if (path.length === 1) requireRoot(path, 'workbook');
      if (matchesPath(path, 'workbook', 'workbookPr')) {
        if (settingsSeen) invalidWorkbook();
        settingsSeen = true;
        const mode = attr(tag, 'date1904');
        if (mode !== undefined && !['0', '1', 'true', 'false'].includes(mode)) invalidWorkbook();
        date1904 = mode === '1' || mode === 'true';
      }
      if (!matchesPath(path, 'workbook', 'sheets', 'sheet')) return;
      const name = attr(tag, 'name');
      const relationship = relationshipId(tag);
      const state = attr(tag, 'state') ?? 'visible';
      if (
        !name?.trim() ||
        name.length > 31 ||
        /[\\/?*[\]:\p{Cc}]/u.test(name) ||
        names.has(name.toLowerCase()) ||
        !relationship ||
        relationships.has(relationship) ||
        !['visible', 'hidden', 'veryHidden'].includes(state)
      )
        invalidWorkbook();
      if (sheets.length >= 512) throw new ImportTableError('TABLE_LIMIT');
      names.add(name.toLowerCase());
      relationships.add(relationship);
      sheets.push({ name, relationship, visible: state === 'visible' });
    },
  });
  return { sheets, date1904 };
}

async function readStyles(book: XlsxPackage, part?: string): Promise<XlsxStyles> {
  const styles: XlsxStyles = { formats: new Map(), cells: [] };
  if (!part) return styles;
  await book.xml(part, {
    open: (tag, path) => {
      if (path.length === 1) requireRoot(path, 'styleSheet');
      if (matchesPath(path, 'styleSheet', 'numFmts', 'numFmt')) {
        const id = xlsxIndex(attr(tag, 'numFmtId'), 65_535);
        const format = attr(tag, 'formatCode');
        if (format === undefined || styles.formats.has(id)) invalidWorkbook();
        if (format.length > MAX_TABLE_CELL_LENGTH) throw new ImportTableError('TABLE_LIMIT');
        styles.formats.set(id, format);
      }
      if (matchesPath(path, 'styleSheet', 'cellXfs', 'xf')) {
        if (styles.cells.length >= 65_536) throw new ImportTableError('TABLE_LIMIT');
        styles.cells.push(xlsxIndex(attr(tag, 'numFmtId') ?? '0', 65_535));
      }
    },
  });
  return styles;
}

function sharedIndex(cell: XlsxCell): number | undefined {
  return cell && typeof cell === 'object' && 'sharedIndex' in cell ? cell.sharedIndex : undefined;
}

/** 共用文字只保留所選工作表實際引用的項目。 */
async function readSharedStrings(
  book: XlsxPackage,
  part: string | undefined,
  sheet: XlsxSheet,
): Promise<Map<number, string>> {
  const needed = new Set<number>();
  const remember = (cell: XlsxCell): void => {
    const index = sharedIndex(cell);
    if (index !== undefined) needed.add(index);
  };
  for (const row of sheet.rows) row.cells.forEach(remember);
  for (const { value } of sheet.caches) remember(value);
  const strings = new Map<number, string>();
  let index = 0;
  let capture = false;
  let pending = '';
  if (part) {
    await book.xml(part, {
      open: (_tag, path) => {
        if (path.length === 1) requireRoot(path, 'sst');
        capture =
          needed.has(index) &&
          (matchesPath(path, 'sst', 'si', 't') || matchesPath(path, 'sst', 'si', 'r', 't'));
      },
      text: (text) => {
        if (!capture) return;
        if (pending.length + text.length > MAX_TABLE_CELL_LENGTH)
          throw new ImportTableError('TABLE_LIMIT');
        pending += text;
      },
      close: (_tag, path) => {
        capture = false;
        if (!matchesPath(path, 'sst', 'si')) return;
        if (needed.has(index)) {
          // 文字可能被多列重複引用。在此只驗證一次。
          strings.set(index, validateTableCell(pending));
        }
        pending = '';
        index++;
      },
    });
  }
  if (needed.size !== strings.size) invalidWorkbook();
  return strings;
}

function cellText(cell: ImportTableCell): string {
  if (cell == null) return '';
  if (typeof cell === 'object') return cell.dateText ?? cell.referenceText ?? cell.numberText;
  return String(cell);
}

export function readImportXlsx(
  bytes: Uint8Array,
  selection: XlsxSelection = {},
  options: { includeFormulaCache?: boolean; signal?: AbortSignal } = {},
): Promise<XlsxRead> {
  return XlsxPackage.read(
    bytes,
    async (book) => {
      const part = await book.workbookPart();
      const { sheets, date1904 } = await readWorkbook(book, part);
      const relationships = await book.relationships(part);
      const worksheets = sheets.flatMap(({ name, relationship, visible }, index) => {
        const target = relationships.get(relationship);
        if (!target) return invalidWorkbook();
        return target.kind === 'worksheet'
          ? [{ name, part: target.part, visible, ordinal: index + 1 }]
          : [];
      });
      const visibleSheets = worksheets.filter(({ visible }) => visible);
      if (!visibleSheets.length) invalidWorkbook();
      const selected =
        selection.sheet === undefined
          ? visibleSheets[0]
          : visibleSheets.find(({ name }) => name === selection.sheet);
      if (
        !selected ||
        (selection.headerRow !== undefined &&
          (!Number.isInteger(selection.headerRow) ||
            selection.headerRow < 1 ||
            selection.headerRow > MAX_XLSX_ROW))
      )
        throw new ImportTableError('TABLE_MAPPING');
      const singletonPart = (name: string): string | undefined => {
        const matches = [...relationships.values()].filter(({ kind }) => kind === name);
        if (matches.length > 1) invalidWorkbook();
        return matches[0]?.part;
      };
      const styles = await readStyles(book, singletonPart('styles'));
      const sheet = new XlsxSheet(
        styles,
        date1904,
        selection.headerRow,
        options.includeFormulaCache,
      );
      await book.xml(selected.part, sheet);
      for (const worksheet of worksheets) {
        if (worksheet === selected) continue;
        await book.xml(worksheet.part, {
          open: (_tag, path) => {
            if (path.length === 1) requireRoot(path, 'worksheet');
          },
        });
      }
      const strings = await readSharedStrings(book, singletonPart('sharedStrings'), sheet);
      const resolve = (cell: XlsxCell): ImportTableCell =>
        cell && typeof cell === 'object' && 'sharedIndex' in cell
          ? strings.get(cell.sharedIndex)
          : cell;
      const rows = sheet.rows
        .map(({ row, cells, formulaColumns }) => ({
          row,
          cells: cells.map(resolve),
          ...(formulaColumns.length ? { formulaColumns } : {}),
        }))
        .filter(({ cells, formulaColumns }) => formulaColumns || !cells.every(isXlsxBlank));
      const [header, ...data] = rows;
      if (
        selection.headerRow !== undefined &&
        (header?.row !== selection.headerRow || header.formulaColumns)
      )
        throw new ImportTableError('TABLE_MAPPING', selection.headerRow);
      const usableHeader = header && !header.formulaColumns;
      const width = rows.reduce(
        (max, row) => Math.max(max, row.cells.length, ...(row.formulaColumns ?? [])),
        0,
      );
      const headers = Array.from({ length: width }, (_, index) => {
        const label = usableHeader ? cellText(header.cells[index]) : '';
        validateTableHeader(label, index + 1, header?.row);
        return label;
      });
      const tableRows = (usableHeader ? data : rows).map((row) => {
        const cells = Array.from({ length: width }, (_, index) => row.cells[index]);
        return {
          ...row,
          cells,
          repeatedHeader: Boolean(
            usableHeader &&
            !row.formulaColumns &&
            cells.every((cell, index) => cellText(cell) === headers[index]),
          ),
        };
      });
      const preview: XlsxPreviewDetails = {
        availableSheets: visibleSheets.map(({ name }) => name),
        headerRow: usableHeader ? header.row : undefined,
      };
      if (options.includeFormulaCache) {
        const sample = new Set(tableRows.slice(0, 10).map(({ row }) => row));
        preview.formulaPreviews = sheet.caches
          .filter(({ row }) => sample.has(row))
          .map(({ row, column, value }) => ({ row, column, value: resolve(value) }));
      }
      return {
        table: {
          format: 'XLSX',
          sheet: selected.name,
          sheetOrdinal: selected.ordinal,
          headers,
          rows: tableRows,
        },
        preview,
        needsSelection:
          (!selection.sheet && visibleSheets.length > 1) || !usableHeader || !data.length,
      };
    },
    options.signal,
  );
}
