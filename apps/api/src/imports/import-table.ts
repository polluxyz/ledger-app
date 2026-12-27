/** 預覽欄位、驗證欄位對應，並將本機表格轉成 S2 暫存草稿。 */
import { z } from 'zod';
import { AppException } from '../common/exceptions/app.exception';
import { trimImportDescription } from './import-description';
import type { ReviewReason } from './import-review-reasons';
import {
  ImportTableError,
  readImportTable,
  type ImportTable,
  type ImportTableCell,
  type ImportTableFormat,
  type ImportTableRow,
} from './import-table-reader';
import type { ImportStagingService } from './import-staging.service';
import type {
  DraftInput,
  DraftValues,
  ImportJob,
  ImportPage,
  ProposalInput,
} from './import-staging.types';
import { readImportXlsx, type XlsxPreviewDetails, type XlsxSelection } from './import-xlsx';
import { expandXlsxNumber } from './import-xlsx-values';

const column = z.number().int().positive();
const mappingSchema = z.strictObject({
  reference: column.optional(),
  description: column.optional(),
  dates: z.union([
    z.strictObject({ single: column }),
    z.strictObject({
      purchase: column.optional(),
      posting: column.optional(),
      basis: z.enum(['PURCHASE', 'POSTING']),
    }),
  ]),
  currency: z.union([z.strictObject({ column }), z.strictObject({ fixed: z.string() })]),
  amount: z.union([
    z.strictObject({ signed: column, positive: z.enum(['CREDIT', 'DEBIT']) }),
    z.strictObject({ debit: column, credit: column }),
  ]),
  numberFormat: z.strictObject({ decimal: z.enum(['DOT', 'COMMA']), grouping: z.boolean() }),
  account: column.optional(),
  category: column.optional(),
  transferAccount: column.optional(),
});

export type ImportTableMapping = z.infer<typeof mappingSchema>;

interface ImportTablePreview extends Partial<XlsxPreviewDetails> {
  sheet: string;
  columns: { column: number; name: string }[];
  rowCount: number;
  rows: ImportTableRow[];
  suggestedMapping?: ImportTableMapping;
}

const supportedCurrencies = new Set(Intl.supportedValuesOf('currency'));
const bankColumns = ['Ref', 'Date', 'Details', 'CCY', 'Debit', 'Credit'];
const appColumns = ['id', 'date', 'category', 'currency', 'signedAmount', 'account', 'toAccount'];

function suggestedMapping(table: ImportTable): ImportTableMapping | undefined {
  const find = (name: string): number => table.headers.indexOf(name) + 1;
  // 僅完整且無歧義的既知格式可自動對應。額外或重複的欄名交給使用者。
  const matches = (fields: string[]): boolean =>
    table.headers.length === fields.length && fields.every(find);
  const numberFormat = { decimal: 'DOT', grouping: false } as const;
  if (table.format !== 'JSON' && matches(bankColumns)) {
    return {
      reference: find('Ref'),
      description: find('Details'),
      dates: { single: find('Date') },
      currency: { column: find('CCY') },
      amount: { debit: find('Debit'), credit: find('Credit') },
      numberFormat,
    };
  }
  if (table.format === 'CSV' || !matches(appColumns)) return;
  return {
    reference: find('id'),
    dates: { single: find('date') },
    currency: { column: find('currency') },
    amount: { signed: find('signedAmount'), positive: 'CREDIT' },
    numberFormat,
    account: find('account'),
    category: find('category'),
    transferAccount: find('toAccount'),
  };
}

export function previewImportTable(table: ImportTable): ImportTablePreview {
  return {
    sheet: table.sheet,
    columns: table.headers.map((name, index) => ({ column: index + 1, name })),
    rowCount: table.rows.length,
    rows: table.rows.slice(0, 10).map((row) => ({
      ...row,
      cells: row.cells.map((cell) => (cell && typeof cell === 'object' ? { ...cell } : cell)),
      ...(row.formulaColumns ? { formulaColumns: [...row.formulaColumns] } : {}),
    })),
    suggestedMapping: suggestedMapping(table),
  };
}

function mappedColumns(mapping: ImportTableMapping): number[] {
  const { dates, currency, amount } = mapping;
  return [
    mapping.reference,
    mapping.description,
    mapping.account,
    mapping.category,
    mapping.transferAccount,
    ...('single' in dates ? [dates.single] : [dates.purchase, dates.posting]),
    'column' in currency ? currency.column : undefined,
    ...('signed' in amount ? [amount.signed] : [amount.debit, amount.credit]),
  ].filter((value) => value !== undefined);
}

function validateMapping(input: unknown, columnCount: number): ImportTableMapping {
  const result = mappingSchema.safeParse(input);
  if (!result.success) throw new ImportTableError('TABLE_MAPPING');
  const mapping = result.data;
  const { dates, currency } = mapping;
  const columns = mappedColumns(mapping);
  if (
    columns.some((index) => index > columnCount) ||
    new Set(columns).size !== columns.length ||
    ('fixed' in currency && !supportedCurrencies.has(currency.fixed)) ||
    ('basis' in dates && (dates.basis === 'PURCHASE' ? !dates.purchase : !dates.posting))
  )
    throw new ImportTableError('TABLE_MAPPING');
  return mapping;
}

function blank(value: ImportTableCell): boolean {
  return value == null || (typeof value === 'string' && value.trim().length === 0);
}

function readDate(value: ImportTableCell, issues: ReviewReason[]): string | undefined {
  const day =
    typeof value === 'string'
      ? value.trim()
      : ((value && typeof value === 'object' ? value.dateText : undefined) ?? '');
  if (/^\d{4}-\d{2}-\d{2}$/.test(day)) {
    const date = new Date(day);
    if (Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === day) return day;
  }
  issues.push(blank(value) ? 'TABLE_DATE_MISSING' : 'TABLE_DATE_INVALID');
}

function readDates(
  at: (column?: number) => ImportTableCell,
  dates: ImportTableMapping['dates'],
  issues: ReviewReason[],
): DraftValues {
  if ('single' in dates) return { date: readDate(at(dates.single), issues) };
  const purchase = at(dates.purchase);
  const posting = at(dates.posting);
  const purchaseDate =
    dates.basis === 'PURCHASE' || !blank(purchase) ? readDate(purchase, issues) : undefined;
  const postingDate =
    dates.basis === 'POSTING' || !blank(posting) ? readDate(posting, issues) : undefined;
  return {
    purchaseDate,
    postingDate,
    dateBasis: dates.basis,
    date: dates.basis === 'PURCHASE' ? purchaseDate : postingDate,
  };
}

function readAmount(
  value: ImportTableCell,
  digits: number | undefined,
  format: ImportTableMapping['numberFormat'],
  signed: boolean,
  invert: boolean,
  xlsx: boolean,
  issues: ReviewReason[],
): string | undefined {
  if (blank(value)) {
    issues.push('TABLE_AMOUNT_MISSING');
    return;
  }
  // JSON 與 XLSX 數字有固定語法。人工指定的小數符號只適用於文字欄位。
  const numeric = value !== null && typeof value === 'object';
  const text = numeric ? value.numberText : typeof value === 'string' ? value.trim() : '';
  const normalized =
    numeric && xlsx
      ? (expandXlsxNumber(text) ?? '')
      : numeric || format.decimal === 'DOT'
        ? text
        : text.replace(/[,.]/g, (char) => (char === ',' ? '.' : ','));
  const [whole = '', fraction = '', ...extra] = normalized.split('.');
  const magnitude = signed ? whole.replace(/^[+-]/, '') : whole;
  if (
    extra.length ||
    (normalized.includes('.') && !/^\d+$/.test(fraction)) ||
    !(
      /^\d+$/.test(magnitude) ||
      (!numeric && format.grouping && /^\d{1,3}(,\d{3})+$/.test(magnitude))
    )
  ) {
    issues.push('TABLE_AMOUNT_INVALID');
    return;
  }
  if (digits === undefined) return;
  if (fraction.length > digits) {
    issues.push('AMOUNT_PRECISION_MISMATCH');
    return;
  }
  // 先組合十進位字串，再轉成整數。來源值不經浮點數也不四捨五入。
  const minor = (magnitude.replaceAll(',', '') + fraction.padEnd(digits, '0')).replace(
    /^0+(?=\d)/,
    '',
  );
  if (minor.length > 64) {
    issues.push('AMOUNT_OUT_OF_RANGE');
    return;
  }
  const sign = whole.startsWith('-') !== invert ? -1n : 1n;
  const amount = sign * BigInt(minor);
  if (amount < -2147483648n || amount > 2147483647n) issues.push('AMOUNT_OUT_OF_RANGE');
  return amount.toString();
}

function readMoney(
  at: (column?: number) => ImportTableCell,
  mapping: ImportTableMapping,
  formulaColumns: ReadonlySet<number>,
  xlsx: boolean,
  issues: ReviewReason[],
): Pick<DraftValues, 'currency' | 'amountMinor' | 'minorUnitDigits'> {
  const { currency, amount, numberFormat } = mapping;
  const value = 'column' in currency ? at(currency.column) : currency.fixed;
  const text = typeof value === 'string' ? value.trim() : '';
  const code = /^[A-Za-z]{3}$/.test(text) ? text.toUpperCase() : '';
  const minorUnitDigits = supportedCurrencies.has(code)
    ? new Intl.NumberFormat('en', { style: 'currency', currency: code }).resolvedOptions()
        .maximumFractionDigits
    : undefined;
  if (minorUnitDigits === undefined)
    issues.push(blank(value) ? 'TABLE_CURRENCY_MISSING' : 'UNSUPPORTED_CURRENCY');
  let amountMinor: string | undefined;
  if ('signed' in amount) {
    amountMinor = readAmount(
      at(amount.signed),
      minorUnitDigits,
      numberFormat,
      true,
      amount.positive === 'DEBIT',
      xlsx,
      issues,
    );
  } else if (formulaColumns.has(amount.debit) || formulaColumns.has(amount.credit)) {
    // 借貸欄合成一筆金額。任一欄是公式時，不能用另一欄推定金額。
    issues.push('TABLE_AMOUNT_MISSING');
  } else {
    const debit = at(amount.debit);
    const credit = at(amount.credit);
    if (!blank(debit) && !blank(credit)) issues.push('TABLE_AMOUNT_AMBIGUOUS');
    else {
      const withdrawal = !blank(debit);
      amountMinor = readAmount(
        withdrawal ? debit : credit,
        minorUnitDigits,
        numberFormat,
        false,
        withdrawal,
        xlsx,
        issues,
      );
    }
  }
  return { currency: code || undefined, minorUnitDigits, amountMinor };
}

const proposalRoles = [
  { role: 'ACCOUNT', kind: 'ACCOUNT', field: 'account' },
  { role: 'CATEGORY', kind: 'CATEGORY', field: 'category' },
  { role: 'TRANSFER_ACCOUNT', kind: 'ACCOUNT', field: 'transferAccount' },
] as const;

function buildPage(table: ImportTable, mapping: ImportTableMapping): ImportPage<ReviewReason> {
  const page: Required<ImportPage<ReviewReason>> = { page: 1, rows: [], drafts: [], proposals: [] };
  const proposalIndices = new Map<string, number>();
  const usedColumns = mappedColumns(mapping);
  for (const [index, row] of table.rows.entries()) {
    const ordinal = index + 1;
    const formulaColumns = new Set(row.formulaColumns);
    const at = (column?: number): ImportTableCell =>
      column === undefined || formulaColumns.has(column) ? undefined : row.cells[column - 1];
    const sourceReference = at(mapping.reference);
    const reference =
      typeof sourceReference === 'string'
        ? sourceReference
        : sourceReference && typeof sourceReference === 'object'
          ? (sourceReference.referenceText ?? sourceReference.numberText)
          : '';
    const position = {
      sheet: table.sheet,
      row: row.row,
      ...(table.sheetOrdinal === undefined ? {} : { sheetOrdinal: table.sheetOrdinal }),
    };
    const source = { ordinal, reference, positions: [position] };
    if (row.repeatedHeader) {
      page.rows.push({ ...source, disposition: 'header' });
      continue;
    }
    const text = at(mapping.description);
    const description = trimImportDescription(
      typeof text === 'string'
        ? text
        : text && typeof text === 'object'
          ? text.numberText
          : undefined,
      300,
    );
    const issueCodes: ReviewReason[] = [];
    if (usedColumns.some((column) => formulaColumns.has(column)))
      issueCodes.push('TABLE_FORMULA_REVIEW_REQUIRED');
    if (typeof sourceReference === 'boolean') issueCodes.push('TABLE_REFERENCE_INVALID');
    const money = readMoney(at, mapping, formulaColumns, table.format === 'XLSX', issueCodes);
    const dates = readDates(at, mapping.dates, issueCodes);
    const candidateGroups: NonNullable<DraftInput['candidateGroups']> = [];
    for (const { role, kind, field } of proposalRoles) {
      const value = at(mapping[field]);
      if (blank(value)) continue;
      if (typeof value !== 'string' || value.length > 500) {
        issueCodes.push(`TABLE_${role}_INVALID`);
        continue;
      }
      const proposalIndex = addProposal({ kind, name: value }, page.proposals, proposalIndices);
      candidateGroups.push({
        role,
        candidates: [{ target: { proposalIndex }, reason: 'IMPORTED_SOURCE_LABEL' }],
      });
    }
    if (candidateGroups.length) issueCodes.push('TABLE_MATCH_REQUIRED');
    page.rows.push({
      ...source,
      ...(description ? { description } : {}),
      ...money,
      disposition: 'keep',
    });
    page.drafts.push({
      ...dates,
      ...money,
      rowOrdinals: [ordinal],
      issueCodes: [...new Set(issueCodes)],
      candidateGroups,
    });
  }
  return page;
}

function addProposal(
  proposal: ProposalInput,
  proposals: ProposalInput[],
  indices: Map<string, number>,
): number {
  const key = `${proposal.kind}:${proposal.name}`;
  const existing = indices.get(key);
  if (existing !== undefined) return existing;
  const index = proposals.length;
  proposals.push(proposal);
  indices.set(key, index);
  return index;
}

type TableConversion =
  | { status: 'NEEDS_MAPPING'; preview: ImportTablePreview }
  | { status: 'MAPPED'; page: ImportPage<ReviewReason> };

/** 完整驗證後才回傳單頁，讓 S2 一次保存整張表。 */
export function convertImportTable(table: ImportTable, input?: unknown): TableConversion {
  const mapping =
    input === undefined ? suggestedMapping(table) : validateMapping(input, table.headers.length);
  if (!mapping) return { status: 'NEEDS_MAPPING', preview: previewImportTable(table) };
  return { status: 'MAPPED', page: buildPage(table, mapping) };
}

type TableVersion = Pick<ImportJob, 'documentId' | 'contentVersion'>;
type StagedTableMapping = TableVersion & { mapping: unknown; xlsx?: XlsxSelection };

type TableRead = { table: ImportTable; preview?: XlsxPreviewDetails; needsSelection?: boolean };

/** 排隊與人工對應共用讀表入口。排隊只取得可轉換的資料。 */
export async function readLocalImportTable(
  original: Uint8Array,
  format: ImportTableFormat,
  selection?: XlsxSelection,
  options?: { includeFormulaCache?: boolean; signal?: AbortSignal },
): Promise<TableRead> {
  return format === 'XLSX'
    ? readImportXlsx(original, selection, options)
    : { table: readImportTable(original, format) };
}

function tableVersion({ documentId, contentVersion }: ImportJob): TableVersion {
  return { documentId, contentVersion };
}

async function readStagedTable(
  staging: ImportStagingService,
  job: ImportJob,
  format: ImportTableFormat,
  selection?: XlsxSelection,
  includeFormulaCache = false,
): Promise<TableRead> {
  const original = await staging.readOriginal(job);
  try {
    return await readLocalImportTable(original, format, selection, { includeFormulaCache });
  } catch (error) {
    if (error instanceof ImportTableError) {
      if (error.code === 'TABLE_MAPPING') await staging.pause(job);
      else await staging.fail(job, 'IMPORT_DECODE_FAILED');
    }
    throw error;
  }
}

export async function previewStagedImportTable(
  staging: ImportStagingService,
  job: ImportJob,
  format: ImportTableFormat,
  selection?: XlsxSelection,
): Promise<ImportTablePreview & TableVersion> {
  const { table, preview } = await readStagedTable(staging, job, format, selection, true);
  await staging.pause(job);
  return { ...previewImportTable(table), ...preview, ...tableVersion(job) };
}

/** 人工對應綁定原檔版本。等待時暫停工作，讓其他文件可以領件。 */
export async function processStagedImportTable(
  staging: ImportStagingService,
  job: ImportJob,
  format: ImportTableFormat,
  selection?: StagedTableMapping,
): Promise<
  { status: 'PUBLISHED' } | (Extract<TableConversion, { status: 'NEEDS_MAPPING' }> & TableVersion)
> {
  if (
    selection &&
    (selection.documentId !== job.documentId ||
      selection.contentVersion !== job.contentVersion ||
      selection.mapping === undefined)
  ) {
    await staging.pause(job);
    throw new ImportTableError('TABLE_MAPPING');
  }
  const { table, preview, needsSelection } = await readStagedTable(
    staging,
    job,
    format,
    selection?.xlsx,
  );
  let result: TableConversion;
  try {
    result = needsSelection
      ? { status: 'NEEDS_MAPPING', preview: previewImportTable(table) }
      : convertImportTable(table, selection?.mapping);
  } catch (error) {
    if (error instanceof ImportTableError && error.code === 'TABLE_MAPPING')
      await staging.pause(job);
    throw error;
  }
  if (result.status === 'NEEDS_MAPPING') {
    await staging.pause(job);
    return { ...result, preview: { ...result.preview, ...preview }, ...tableVersion(job) };
  }
  try {
    await staging.publishPage(job, result.page);
  } catch (error) {
    if (error instanceof AppException && error.errorCode === 'IMPORT_CAPACITY')
      await staging.fail(job, 'IMPORT_PROCESSING_FAILED');
    throw error;
  }
  return { status: 'PUBLISHED' };
}
