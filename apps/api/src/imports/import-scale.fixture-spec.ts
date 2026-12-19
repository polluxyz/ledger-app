/** 長表測試的離線辨識替身及逐列答案。兩者使用不同的 S1 資料。 */
import {
  bankContinuation,
  historicalCardAnswer,
  shortAnswers,
} from './fixtures/answers.fixture-spec';
import { documents } from './fixtures/sources.fixture-spec';
import type { ImportPage, SourceRow } from './import-staging.types';

export type ScaleFile = 'historical-bank.pdf' | 'historical-card.pdf';

export type ScaleDraft = {
  documentId: string;
  sourceOrdinals: readonly number[];
  currency?: string;
  amountMinor?: string;
};

const sources = new Map(documents().map(({ file, pages }) => [file, pages]));

/** 只從虛構 PDF 的原始文字欄位建立替身回應。 */
export function recognizeScalePage(file: ScaleFile, page: number): ImportPage {
  const source = sources.get(file)!;
  const bank = file === 'historical-bank.pdf';
  const preceding = source.slice(0, page - 1).reduce((sum, rows) => sum + rows.length, 0);
  const drafts: NonNullable<ImportPage['drafts']> = [];
  const rows = source[page - 1]!.map((cells, index): SourceRow => {
    const [reference, date] = cells as [string, string];
    const ordinal = preceding + index + 1;
    const positions = [{ page, row: index + 1 }];
    if (index === 0) return { ordinal, reference, positions, disposition: 'header' };

    const currency = cells[bank ? 3 : 4] || undefined;
    const amount = bank && cells[4] ? cells[4] : cells[5];
    const sign = bank && !cells[4] ? -1n : 1n;
    const amountMinor = amount
      ? String(sign * BigInt(amount.replaceAll(',', '')) * 100n)
      : undefined;
    const money = { currency, amountMinor };
    const row = { ordinal, reference, positions, ...money };
    if (reference === 'Opening' || reference === 'Closing')
      return { ...row, disposition: 'balance' };
    if (reference === 'Page 1') return { ...row, disposition: 'page-footer' };
    if (reference === 'Subtotal') return { ...row, disposition: 'subtotal' };
    if (bank && !amount) return { ...row, disposition: 'continuation' };

    // 續列的日期與第一段位置來自前頁原文。兩段只建立一筆草稿。
    const firstRow = reference.endsWith('+')
      ? source[0]!.findIndex(([ref]) => ref === reference.slice(0, -1)) + 1
      : 0;
    if (firstRow) positions.unshift({ page: 1, row: firstRow });
    drafts.push({
      ...money,
      ...(bank
        ? { date: firstRow ? source[0]![firstRow - 1]![1] : date }
        : { purchaseDate: date, postingDate: cells[2] }),
      rowOrdinals: firstRow ? [firstRow, ordinal] : [ordinal],
      issueCodes: [],
    });
    return { ...row, disposition: reference === 'B03' ? 'recognition-only' : 'keep' };
  });
  return { page, rows, drafts };
}

/** 從人工答案取得每個實體列及草稿應指向的來源。 */
export function scaleAnswer(file: ScaleFile, documentId: string) {
  const pages = file === 'historical-bank.pdf' ? shortAnswers[file] : historicalCardAnswer();
  const rows: (SourceRow & { documentId: string })[] = [];
  const drafts: ScaleDraft[] = [];
  for (const [page, entries] of pages.entries()) {
    for (const [index, [reference, currency, amount, disposition = 'keep']] of entries.entries()) {
      const ordinal = rows.length + 1;
      const amountMinor = amount?.toString();
      const money = { currency, amountMinor };
      const continued = reference === 'B06+';
      rows.push({
        documentId,
        ordinal,
        reference,
        ...money,
        disposition,
        positions: continued ? bankContinuation.positions : [{ page: page + 1, row: index + 1 }],
      });
      if (disposition === 'keep' || disposition === 'recognition-only') {
        drafts.push({ documentId, ...money, sourceOrdinals: continued ? [8, ordinal] : [ordinal] });
      }
    }
  }
  return { rows, drafts };
}

export function scaleDraftErrors(
  actual: readonly ScaleDraft[],
  expected: ReturnType<typeof scaleAnswer>,
) {
  const docId = expected.rows[0]!.documentId;
  const headers = new Set(
    expected.rows
      .filter(({ disposition }) => disposition === 'header')
      .map(({ ordinal }) => ordinal),
  );
  const seen = new Set<number>();
  const errors = { missing: 0, repeated: 0, header: 0, foreign: 0 };
  for (const { documentId, sourceOrdinals } of actual) {
    if (documentId !== docId) {
      errors.foreign += 1;
      continue;
    }
    if (sourceOrdinals.some((ordinal) => headers.has(ordinal))) errors.header += 1;
    const anchor = sourceOrdinals.at(-1)!;
    if (seen.has(anchor)) errors.repeated += 1;
    seen.add(anchor);
  }
  errors.missing = expected.drafts.filter(
    ({ sourceOrdinals }) => !seen.has(sourceOrdinals.at(-1)!),
  ).length;
  return errors;
}

export function scaleTotals(drafts: readonly ScaleDraft[]) {
  const totals = new Map<string, { income: bigint; expense: bigint }>();
  for (const { currency, amountMinor } of drafts) {
    if (!currency || amountMinor === undefined) throw new Error('草稿缺少幣別或整數分');
    const amount = BigInt(amountMinor);
    const total = totals.get(currency) ?? { income: 0n, expense: 0n };
    if (amount > 0n) total.income += amount;
    else total.expense -= amount;
    totals.set(currency, total);
  }
  return totals;
}
