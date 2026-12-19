/** 產生欄位協助的最小副本。欄號只用來對應目前選取的表格。 */
import { z } from 'zod';
import { type ImportTable, type ImportTableCell } from './import-table-reader';

const column = z.number().int().min(1).max(128);
const row = z.number().int().positive();
const kind = z.enum(['DATE', 'NUMBER', 'CURRENCY', 'TYPE']);
const selectionSchema = z.strictObject({
  columns: z.array(column).min(1).max(32),
  samples: z
    .array(
      z.strictObject({
        row,
        cells: z.array(z.strictObject({ column, kind })).min(1).max(32),
      }),
    )
    .max(3)
    .default([]),
});

export type ImportTableAssistSelection = z.input<typeof selectionSchema>;
export type ImportTableFormulaCell = { row: number; column: number };

const MAX_COPY_BYTES = 4096;
const PRIVATE_HEADER =
  /(?:^|[ _-])(?:ids?|references?|ref|names?|numbers?|no|emails?|phones?|addresses?|contacts?|identifiers?|passwords?|secrets?|tokens?|routing|iban|swift|notes?|memo|remarks?|details?|descriptions?)(?:$|[ _-])|編號|流水號|帳號|卡號|姓名|地址|電話|信箱|身分|密碼|備註|摘要|說明/iu;
const HEADER_TEXT = /^[\p{L}][\p{L}\p{M} _-]{0,63}$/u;
const supportedCurrencies = new Set(Intl.supportedValuesOf('currency'));
const typeWords =
  /^(?:income|expense|transfer|credit|debit|deposit|withdrawal|payment|refund|purchase|sale|in|out|move|pay|收|支|收入|支出|轉帳|轉出|轉入|存入|提領|提款|存款|扣款|付款|退款|借方|貸方)$/iu;

function shareableHeader(raw: string): string | undefined {
  const header = raw.normalize('NFKC').trim();
  // 先拆單字，避免帳戶識別碼等欄位以駝峰或底線命名時繞過遮蔽。
  const words = header
    .replace(/([\p{Lu}])([\p{Lu}][\p{Ll}])/gu, '$1 $2')
    .replace(/([\p{Ll}])([\p{Lu}])/gu, '$1 $2');
  if (HEADER_TEXT.test(header) && !PRIVATE_HEADER.test(words)) return header;
}

function sampleValue(value: ImportTableCell, style: z.infer<typeof kind>): string | undefined {
  const text =
    typeof value === 'string'
      ? value.trim()
      : value && typeof value === 'object'
        ? style === 'DATE'
          ? (value.dateText ?? '')
          : value.numberText
        : '';
  if (text.length > 24) return;
  switch (style) {
    case 'DATE':
      if (/^\d{1,4}[-/.]\d{1,2}[-/.]\d{1,4}$/.test(text)) return text.replace(/\d/g, '0');
      return;
    case 'NUMBER':
      if (/^[+-]?\d+(?:[., ]\d+)*$/.test(text)) return text.replace(/\d/g, '0');
      return;
    case 'CURRENCY': {
      const code = text.toUpperCase();
      if (supportedCurrencies.has(code)) return code;
      return;
    }
    case 'TYPE':
      if (typeWords.test(text)) return text;
  }
}

interface AssistCopy {
  text: string;
  columns: ReadonlySet<number>;
}

export function buildImportTableAssistCopy(
  table: ImportTable,
  formulaCells: readonly ImportTableFormulaCell[],
  input: unknown,
): AssistCopy | undefined {
  const result = selectionSchema.safeParse(input);
  if (!result.success) return;
  const { columns, samples } = result.data;
  const columnsWithFormulas = new Set(formulaCells.map(({ column }) => column));
  if (
    new Set(columns).size !== columns.length ||
    columns.some((index) => index > table.headers.length)
  )
    return;
  const headers = columns.flatMap((column) => {
    const label = shareableHeader(table.headers[column - 1]!);
    return label && !columnsWithFormulas.has(column) ? [{ column, label }] : [];
  });
  if (!headers.length) return;
  const visibleColumns = new Set(headers.map(({ column }) => column));
  const dataRows = new Map(
    table.rows.filter((entry) => !entry.repeatedHeader).map((entry) => [entry.row, entry]),
  );
  if (
    (samples.length > 0 && samples.length >= dataRows.size) ||
    new Set(samples.map((sample) => sample.row)).size !== samples.length
  )
    return;
  const values: { column: number; value: string }[][] = [];
  for (const sample of samples) {
    const source = dataRows.get(sample.row);
    if (!source || new Set(sample.cells.map(({ column }) => column)).size !== sample.cells.length)
      return;
    const cells = [];
    for (const { column, kind } of sample.cells) {
      if (!columns.includes(column)) return;
      if (!visibleColumns.has(column)) continue;
      const value = sampleValue(source.cells[column - 1], kind);
      if (value !== undefined) cells.push({ column, value });
    }
    if (cells.length) values.push(cells);
  }
  // 不送原始列號、工作表資訊或原始資料。預覽與交付共用同一段文字。
  const copy = JSON.stringify({ headers, samples: values });
  if (Buffer.byteLength(copy, 'utf8') <= MAX_COPY_BYTES)
    return { text: copy, columns: visibleColumns };
}
