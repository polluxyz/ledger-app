/** 解析 Excel 數字原文及日期格式。金額字串不經浮點數。 */
import {
  MAX_TABLE_CELL_LENGTH,
  validateTableCell,
  type ImportTableCell,
} from './import-table-reader';
import { invalidWorkbook } from './import-xlsx-package';

const numericPattern = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[Ee][+-]?\d+)?$/;
const dateFormats = new Set([
  14, 15, 16, 17, 22, 27, 28, 29, 30, 31, 34, 35, 36, 50, 51, 52, 53, 54, 57, 58,
]);
const millisecondsPerDay = 86_400_000;

export interface XlsxStyles {
  formats: Map<number, string>;
  cells: number[];
}

/** 科學記號展開只移動字元位置，保留原有小數精度。 */
export function expandXlsxNumber(text: string): string | undefined {
  if (!numericPattern.test(text)) return;
  const [mantissa = '', exponent = '0'] = text.split(/[Ee]/);
  const negative = mantissa.startsWith('-');
  const [whole = '', fraction = ''] = mantissa.replace(/^[+-]/, '').split('.');
  const shift = Number(exponent);
  if (!Number.isSafeInteger(shift) || Math.abs(shift) > MAX_TABLE_CELL_LENGTH) return;
  const digits = whole + fraction;
  const position = whole.length + shift;
  const sign = negative ? '-' : '';
  if (position <= 0) return sign + '0.' + '0'.repeat(-position) + digits;
  if (position >= digits.length) return sign + digits + '0'.repeat(position - digits.length);
  return sign + digits.slice(0, position) + '.' + digits.slice(position);
}

function dateFromSerial(text: string, date1904: boolean): string | undefined {
  const expanded = expandXlsxNumber(text);
  const day = expanded?.split('.')[0]?.replace(/^0+(?=\d)/, '');
  if (!day || !/^\d{1,7}$/.test(day)) return;
  const serial = Number(day);
  // Excel 1900 模式將 1900-02-29 當成第 60 天。這一天不存在。
  if (!date1904 && (serial === 0 || serial === 60)) return;
  const epoch = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 31);
  const offset = !date1904 && serial > 60 ? serial - 1 : serial;
  const date = new Date(epoch + offset * millisecondsPerDay);
  const iso = date.toISOString();
  return /^\d{4}-/.test(iso) ? iso.slice(0, 10) : undefined;
}

function isDateFormat(format: string): boolean {
  // 跳脫字元、引號內文字及區段標籤不是日期代碼。
  const tokens = format.replace(/"[^"]*"|\\.|\[[^\]]*\]|[_*]./g, '').split(';')[0] ?? '';
  return /[yd]/i.test(tokens) || (/m/i.test(tokens) && !/[hs]/i.test(tokens));
}

export function xlsxValue(
  kind: string,
  rawValue: string,
  style: number,
  styles: XlsxStyles,
  date1904: boolean,
  row: number,
  column: number,
): ImportTableCell {
  const text = validateTableCell(rawValue, row, column);
  if (kind === 'inlineStr' || kind === 'str') return text;
  if (text === '') return undefined;
  if (kind === 'b') {
    if (text !== '0' && text !== '1') invalidWorkbook();
    return text === '1';
  }
  if (kind === 'e') return undefined;
  if (kind === 'd') {
    return /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)?$/.test(text)
      ? text.slice(0, 10)
      : text;
  }
  if (kind !== 'n' || !numericPattern.test(text)) invalidWorkbook();
  const format = styles.cells[style] ?? 0;
  const custom = styles.formats.get(format);
  const value: Exclude<ImportTableCell, string | boolean | null | undefined> = { numberText: text };
  if (dateFormats.has(format) || (custom && isDateFormat(custom))) {
    const day = dateFromSerial(text, date1904);
    if (day) value.dateText = day;
  } else if (custom && /^0{2,}$/.test(custom) && /^\d+$/.test(text)) {
    value.referenceText = text.padStart(custom.length, '0');
  }
  return value;
}
