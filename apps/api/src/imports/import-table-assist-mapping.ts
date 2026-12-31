/** 驗證欄位建議，整理成 T05 能逐列轉換的表格，再核對來源和草稿。 */
import { z } from 'zod';
import { parsePostingDay } from './import-posting-plan';
import type { ReviewReason } from './import-review-reasons';
import { type ImportTableFormulaCell } from './import-table-assist-copy';
import { type ImportTable, type ImportTableCell } from './import-table-reader';
import { convertImportTable, type ImportTableMapping } from './import-table';
import { type DraftValues, type ImportPage } from './import-staging.types';

const column = z.number().int().min(1).max(128);
const dateFormat = z.enum(['ISO', 'YMD', 'DMY', 'MDY']);
const dateColumn = z.strictObject({ column, format: dateFormat });
const trailingYearDate = /^(\d{1,2})([-/.])(\d{1,2})\2(\d{4})$/;
const label = z
  .string()
  .min(1)
  .max(32)
  .regex(/^[\p{L}\p{N} _-]+$/u);
const typedAmount = z.strictObject({
  unsigned: column,
  type: column,
  income: z.array(label).max(8),
  expense: z.array(label).max(8),
  transfer: z.array(label).max(8),
});
const mappingSchema = z.strictObject({
  reference: column.optional(),
  dates: z.union([
    dateColumn,
    z.strictObject({
      purchase: dateColumn.optional(),
      posting: dateColumn.optional(),
      basis: z.enum(['PURCHASE', 'POSTING']),
    }),
  ]),
  currency: z.union([z.strictObject({ column }), z.strictObject({ fixed: z.string().length(3) })]),
  amount: z.union([
    z.strictObject({ signed: column, positive: z.enum(['CREDIT', 'DEBIT']) }),
    z.strictObject({ debit: column, credit: column }),
    typedAmount,
  ]),
  numberFormat: z.strictObject({ decimal: z.enum(['DOT', 'COMMA']), grouping: z.boolean() }),
  account: column.optional(),
  category: column.optional(),
  transferAccount: column.optional(),
});

const manualMappingSchema = mappingSchema.extend({ description: column.optional() });

export type ImportTableAssistMapping = z.input<typeof mappingSchema>;
export type ManualImportTableMapping = z.input<typeof manualMappingSchema>;
type TransactionKind = 'INCOME' | 'EXPENSE' | 'TRANSFER';
type DateColumn = z.infer<typeof dateColumn>;
type TypedAmount = z.infer<typeof typedAmount>;

const responseSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('MAPPING'), mapping: mappingSchema }),
  z.strictObject({ status: z.literal('UNSURE') }),
]);
const supportedCurrencies = new Set(Intl.supportedValuesOf('currency'));

function dateColumns(dates: ImportTableAssistMapping['dates']): DateColumn[] {
  return 'column' in dates
    ? [dates]
    : [dates.purchase, dates.posting].filter((entry) => entry !== undefined);
}

function typeLookup(amount: TypedAmount): Map<string, TransactionKind> {
  return new Map([
    ...amount.income.map((value) => [value.trim(), 'INCOME'] as const),
    ...amount.expense.map((value) => [value.trim(), 'EXPENSE'] as const),
    ...amount.transfer.map((value) => [value.trim(), 'TRANSFER'] as const),
  ]);
}

function validatedMapping<T extends ManualImportTableMapping>(
  mapping: T,
  columns: ReadonlySet<number>,
): T | undefined {
  const { dates, currency, amount } = mapping;
  const used = [
    mapping.reference,
    mapping.description,
    mapping.account,
    mapping.category,
    mapping.transferAccount,
    ...dateColumns(dates).map((entry) => entry.column),
    'column' in currency ? currency.column : undefined,
    ...('unsigned' in amount
      ? [amount.unsigned, amount.type]
      : 'signed' in amount
        ? [amount.signed]
        : [amount.debit, amount.credit]),
  ].filter((entry) => entry !== undefined);
  if (
    used.some((index) => !columns.has(index)) ||
    used.length !== new Set(used).size ||
    ('fixed' in currency && !supportedCurrencies.has(currency.fixed)) ||
    ('basis' in dates && (dates.basis === 'PURCHASE' ? !dates.purchase : !dates.posting)) ||
    (mapping.transferAccount !== undefined && mapping.account === undefined)
  )
    return;
  if ('unsigned' in amount) {
    const labels = [...amount.income, ...amount.expense, ...amount.transfer];
    if (
      !labels.length ||
      labels.some((value) => !value.trim()) ||
      typeLookup(amount).size !== labels.length ||
      (amount.transfer.length > 0 && mapping.transferAccount === undefined)
    )
      return;
  }
  return mapping;
}

export function parseImportTableAssistResponse(
  response: string,
  columns: ReadonlySet<number>,
): ImportTableAssistMapping | 'UNSURE' | undefined {
  if (typeof response !== 'string' || Buffer.byteLength(response, 'utf8') > 4096) return;
  let body: unknown;
  try {
    body = JSON.parse(response);
  } catch {
    return;
  }
  const parsed = responseSchema.safeParse(body);
  if (!parsed.success) return;
  if (parsed.data.status === 'UNSURE') return 'UNSURE';
  return validatedMapping(parsed.data.mapping, columns);
}

export function validateManualImportTableAssistMapping(
  table: ImportTable,
  input: unknown,
): ManualImportTableMapping | undefined {
  const parsed = manualMappingSchema.safeParse(input);
  if (parsed.success)
    return validatedMapping(parsed.data, new Set(table.headers.map((_, index) => index + 1)));
}

function canonicalMapping(mapping: ManualImportTableMapping): ImportTableMapping {
  const { dates, amount, ...fields } = mapping;
  return {
    ...fields,
    dates:
      'column' in dates
        ? { single: dates.column }
        : { purchase: dates.purchase?.column, posting: dates.posting?.column, basis: dates.basis },
    amount: 'unsigned' in amount ? { signed: amount.unsigned, positive: 'CREDIT' } : amount,
  };
}

function asDate(value: ImportTableCell, format: DateColumn['format']): ImportTableCell {
  if (format === 'ISO' || typeof value !== 'string' || !value.trim()) return value;
  const text = value.trim();
  const parts =
    format === 'YMD'
      ? /^(\d{4})([-/.])(\d{1,2})\2(\d{1,2})$/.exec(text)
      : trailingYearDate.exec(text);
  if (!parts) return false; // 交由 T05 標記日期格式錯誤。
  const [first, second, third] = [parts[1]!, parts[3]!, parts[4]!];
  const [year, month, day] =
    format === 'YMD'
      ? [first, second, third]
      : format === 'DMY'
        ? [third, second, first]
        : [third, first, second];
  return `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
}

function dayMonthParts(value: ImportTableCell): [number, number] | undefined {
  const parts = typeof value === 'string' && trailingYearDate.exec(value.trim());
  if (!parts) return;
  const first = Number(parts[1]);
  const second = Number(parts[3]);
  if (first >= 1 && second >= 1 && Math.max(first, second) <= 31 && Math.min(first, second) <= 12)
    return [first, second];
}

function asSigned(
  value: ImportTableCell,
  transactionKind: TransactionKind | undefined,
): ImportTableCell {
  if (!transactionKind || value == null) return undefined;
  const sign = transactionKind === 'INCOME' ? '' : '-';
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return value;
    return /^\d/.test(text) ? sign + text : false;
  }
  if (typeof value === 'object' && /^\d/.test(value.numberText))
    return { numberText: sign + value.numberText };
  return false;
}

function mappingColumns(mapping: ImportTableMapping, typed: TypedAmount | undefined): Set<number> {
  const { dates, currency, amount } = mapping;
  return new Set(
    [
      mapping.reference,
      mapping.description,
      mapping.account,
      mapping.category,
      mapping.transferAccount,
      'column' in currency ? currency.column : undefined,
      ...('single' in dates ? [dates.single] : [dates.purchase, dates.posting]),
      ...('signed' in amount ? [amount.signed] : [amount.debit, amount.credit]),
      typed?.type,
    ].filter((entry) => entry !== undefined),
  );
}

interface LocalRow {
  row: number;
  ordinal: number;
  kind?: TransactionKind;
  account?: string;
  transferAccount?: string;
  issueCodes: ReviewReason[];
}

interface CurrencyTotals {
  rows: number;
  amountRows: number;
  netMinor: string;
}

export interface ImportTableAssistPreview {
  page: ImportPage;
  rows: LocalRow[];
  requiresReview: true;
  reconciliation: {
    status: 'MATCHED' | 'INCOMPLETE' | 'MISMATCH';
    sourceRows: number;
    draftRows: number;
    unresolvedRows: number;
    currencies: {
      currency: string;
      source: CurrencyTotals;
      drafts: CurrencyTotals;
      incomeMinor: string;
      expenseMinor: string;
      transferMinor: string;
    }[];
  };
}

function accountLabel(value: ImportTableCell): string | undefined {
  if (typeof value === 'string' && value.trim() && value.length <= 500) return value.trim();
}

function formulaColumnsByRow(
  formulaCells: readonly ImportTableFormulaCell[],
): Map<number, number[]> {
  const result = new Map<number, number[]>();
  for (const { row, column } of formulaCells) {
    const columns = result.get(row) ?? [];
    columns.push(column);
    result.set(row, columns);
  }
  return result;
}

function confirmsDateOrder(
  table: ImportTable,
  column: number,
  format: 'DMY' | 'MDY',
  formulas: ReadonlyMap<number, readonly number[]>,
): boolean {
  const monthIndex = format === 'DMY' ? 1 : 0;
  let supported = false;
  for (const row of table.rows) {
    if (
      row.repeatedHeader ||
      row.formulaColumns?.includes(column) ||
      formulas.get(row.row)?.includes(column)
    )
      continue;
    const value = row.cells[column - 1];
    const parts = dayMonthParts(value);
    if (!parts || Math.max(...parts) <= 12) continue;
    const day = asDate(value, parts[0] > 12 ? 'DMY' : 'MDY');
    if (typeof day !== 'string' || !parsePostingDay(day)) continue;
    if (parts[monthIndex] > 12) return false;
    supported = true;
  }
  return supported;
}

export function convertWithImportTableAssist(
  table: ImportTable,
  formulaCells: readonly ImportTableFormulaCell[],
  mapping: ImportTableMapping,
  extended?: ImportTableAssistMapping,
  reviewSuggestedDates = false,
): ImportTableAssistPreview {
  const typed = extended && 'unsigned' in extended.amount ? extended.amount : undefined;
  const types = typed ? typeLookup(typed) : undefined;
  const dates = extended ? dateColumns(extended.dates) : [];
  const usedColumns = mappingColumns(mapping, typed);
  const formulas = formulaColumnsByRow(formulaCells);
  // 整欄須有支持建議的證據。反向證據代表同欄可能混用了順序。
  const ambiguousColumns = new Set(
    reviewSuggestedDates
      ? dates
          .filter(
            ({ column, format }) =>
              (format === 'DMY' || format === 'MDY') &&
              !confirmsDateOrder(table, column, format, formulas),
          )
          .map(({ column }) => column)
      : [],
  );
  const rows: LocalRow[] = [];
  const normalizedRows = table.rows.map((entry, index) => {
    if (entry.repeatedHeader) return entry;
    const cells = [...entry.cells];
    const issueCodes: ReviewReason[] = [];
    const formulaColumns = [
      ...new Set([...(entry.formulaColumns ?? []), ...(formulas.get(entry.row) ?? [])]),
    ];
    for (const column of formulaColumns) {
      cells[column - 1] = undefined;
      if (usedColumns.has(column)) issueCodes.push('TABLE_FORMULA_REVIEW');
    }
    for (const { column, format } of dates) {
      if (ambiguousColumns.has(column)) {
        const parts = dayMonthParts(cells[column - 1]);
        if (parts && parts[0] !== parts[1] && Math.max(...parts) <= 12)
          issueCodes.push('TABLE_DATE_ORDER_REVIEW');
      }
      cells[column - 1] = asDate(cells[column - 1], format);
    }
    const local: LocalRow = {
      row: entry.row,
      ordinal: index + 1,
      account: mapping.account === undefined ? undefined : accountLabel(cells[mapping.account - 1]),
      transferAccount:
        mapping.transferAccount === undefined
          ? undefined
          : accountLabel(cells[mapping.transferAccount - 1]),
      issueCodes,
    };
    if (typed) {
      const type = cells[typed.type - 1];
      local.kind = typeof type === 'string' ? types?.get(type.trim()) : undefined;
      if (!local.kind) issueCodes.push('TABLE_DIRECTION_UNKNOWN');
      cells[typed.unsigned - 1] = asSigned(cells[typed.unsigned - 1], local.kind);
    }
    rows.push(local);
    return { ...entry, cells, formulaColumns };
  });

  const result = convertImportTable({ ...table, rows: normalizedRows }, mapping);
  if (result.status !== 'MAPPED') throw new Error('TABLE_MAPPING');
  return reconcile(table, result.page, rows, typed !== undefined);
}

export function applyImportTableAssistMapping(
  table: ImportTable,
  formulaCells: readonly ImportTableFormulaCell[],
  mapping: ManualImportTableMapping,
  reviewSuggestedDates = false,
): ImportTableAssistPreview {
  return convertWithImportTableAssist(
    table,
    formulaCells,
    canonicalMapping(mapping),
    mapping,
    reviewSuggestedDates,
  );
}

interface Tally {
  rows: number;
  amountRows: number;
  net: bigint;
}

function tally(values: DraftValues[]): Map<string, Tally> {
  const totals = new Map<string, Tally>();
  for (const { currency, amountMinor } of values) {
    if (!currency) continue;
    const total = totals.get(currency) ?? { rows: 0, amountRows: 0, net: 0n };
    total.rows++;
    if (amountMinor !== undefined) {
      total.net += BigInt(amountMinor);
      total.amountRows++;
    }
    totals.set(currency, total);
  }
  return totals;
}

function summary(total?: Tally): CurrencyTotals {
  return {
    rows: total?.rows ?? 0,
    amountRows: total?.amountRows ?? 0,
    netMinor: String(total?.net ?? 0n),
  };
}

function reconcile(
  table: ImportTable,
  page: ImportPage<ReviewReason>,
  rows: LocalRow[],
  explicitTypes: boolean,
): ImportTableAssistPreview {
  type Totals = ImportTableAssistPreview['reconciliation']['currencies'];
  const sources = page.rows.filter(({ disposition }) => disposition === 'keep');
  const drafts = page.drafts ?? [];
  const expected = table.rows.filter((entry) => !entry.repeatedHeader);
  const sourceTotals = tally(sources);
  const draftTotals = tally(drafts);
  const flows = new Map<string, Record<TransactionKind, bigint>>();
  let status: ImportTableAssistPreview['reconciliation']['status'] =
    expected.length === drafts.length && expected.length === sources.length
      ? 'MATCHED'
      : 'MISMATCH';
  let unresolvedRows = 0;
  let incomplete = false;
  for (const [index, draft] of drafts.entries()) {
    const local = rows[index];
    const source = sources[index];
    if (
      !local ||
      !source ||
      source.positions.length !== 1 ||
      !source.positions.some(
        (position) =>
          'sheet' in position &&
          position.sheet === table.sheet &&
          position.row === expected[index]?.row,
      ) ||
      draft.rowOrdinals.length !== 1 ||
      draft.rowOrdinals[0] !== local.ordinal ||
      source.ordinal !== local.ordinal ||
      source.amountMinor !== draft.amountMinor ||
      source.currency !== draft.currency ||
      source.minorUnitDigits !== draft.minorUnitDigits
    ) {
      status = 'MISMATCH';
      continue;
    }
    const amount = draft.amountMinor === undefined ? undefined : BigInt(draft.amountMinor);
    const hasDestination =
      local.transferAccount || draft.issueCodes.includes('TABLE_TRANSFER_ACCOUNT_INVALID');
    if (
      !explicitTypes &&
      amount !== undefined &&
      amount !== 0n &&
      !local.issueCodes.includes('TABLE_FORMULA_REVIEW')
    )
      local.kind = hasDestination ? 'TRANSFER' : amount < 0n ? 'EXPENSE' : 'INCOME';
    if (amount === 0n) local.issueCodes.push('TABLE_AMOUNT_ZERO');
    if (local.kind === 'TRANSFER') {
      if (
        !local.account ||
        !local.transferAccount ||
        local.account === local.transferAccount ||
        (amount !== undefined && amount >= 0n)
      )
        local.issueCodes.push('TABLE_TRANSFER_REVIEW');
    } else if (hasDestination) {
      local.issueCodes.push('TABLE_DIRECTION_CONFLICT');
    }
    draft.issueCodes = [...new Set([...draft.issueCodes, ...local.issueCodes])];
    local.issueCodes = [...draft.issueCodes];
    if (draft.issueCodes.length) unresolvedRows++;
    if (draft.issueCodes.some((issue) => issue !== 'TABLE_MATCH_REQUIRED')) incomplete = true;
    if (
      draft.currency &&
      amount !== undefined &&
      local.kind &&
      !local.issueCodes.includes('TABLE_DIRECTION_CONFLICT')
    ) {
      const flow = flows.get(draft.currency) ?? { INCOME: 0n, EXPENSE: 0n, TRANSFER: 0n };
      flow[local.kind] += amount < 0n ? -amount : amount;
      flows.set(draft.currency, flow);
    }
  }
  const currencies: Totals = [...new Set([...sourceTotals.keys(), ...draftTotals.keys()])]
    .sort()
    .map((currency) => {
      const source = summary(sourceTotals.get(currency));
      const drafts = summary(draftTotals.get(currency));
      if (
        source.rows !== drafts.rows ||
        source.amountRows !== drafts.amountRows ||
        source.netMinor !== drafts.netMinor
      )
        status = 'MISMATCH';
      const flow = flows.get(currency);
      return {
        currency,
        source,
        drafts,
        incomeMinor: String(flow?.INCOME ?? 0n),
        expenseMinor: String(flow?.EXPENSE ?? 0n),
        transferMinor: String(flow?.TRANSFER ?? 0n),
      };
    });
  if (status === 'MATCHED' && (!expected.length || incomplete)) status = 'INCOMPLETE';
  return {
    page,
    rows,
    requiresReview: true,
    reconciliation: {
      status,
      sourceRows: expected.length,
      draftRows: drafts.length,
      unresolvedRows,
      currencies,
    },
  };
}
