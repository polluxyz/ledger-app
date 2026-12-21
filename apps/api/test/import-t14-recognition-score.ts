/** 離線評分模型的結構化結果。只回傳樣本代號與統計。 */
import {
  bankContinuation,
  historicalCardAnswer,
  shortAnswers,
} from '../src/imports/fixtures/answers.fixture-spec';
import {
  expectedPages,
  samePosition,
  type Count,
  type Position,
  type ScoredRow,
} from './import-t14-score';

export type RecognitionSample = 'BANK_PDF' | 'BANK_SCAN_PDF' | 'CARD_PDF';

/** T14i 每頁依模型回傳順序傳入交易列。保留從表頭 1 起算的原列號。 */
export interface RecognitionRow extends Readonly<Position> {
  readonly ref?: string | null;
  readonly date?: string | null;
  readonly rawDescription?: string | null;
  readonly currency?: string | null;
  /** 帶正負號的整數最小幣值。未填的欄位可能以空白字串表示。 */
  readonly amountMinor?: number | string | null;
  readonly direction?: string | null;
  /** 每列只列自己的來源位置。主列與續行合計保留 2 處位置。 */
  readonly positions: readonly Readonly<Position>[];
  /** 銀行 B06 標為 HEAD，B06+ 標為 TAIL。一般交易不標記。 */
  readonly continuation?: 'HEAD' | 'TAIL' | null;
}

export interface RecognitionPage {
  readonly page: number;
  readonly rows: readonly RecognitionRow[];
}

const requiredRowChecks = ['date', 'amount', 'currency', 'direction', 'position'] as const;
const rowChecks = [...requiredRowChecks, 'merchant'] as const;
// 商家額度按核可範圍固定，不因單次送出的頁數改變。
const initialCardMerchantErrorLimit = 2;
export const fullCardMerchantErrorLimit = 12;
type RowCheck = (typeof rowChecks)[number];
type RowMatches = Record<RowCheck, boolean>;

interface ExpectedRecognitionRow extends Position {
  ref: string;
  answer: ScoredRow;
}

interface LocatedRow {
  page: number;
  row: RecognitionRow;
}

export interface RecognitionScore {
  sample: RecognitionSample;
  lastPage: number;
  missing: number;
  extra: number;
  duplicate: number;
  fields: Record<RowCheck | 'order', Count>;
  pageOrder: Count;
  pageEnds: Count;
  bankContinuation: Count;
  cardBoundaries: Count;
  passed: boolean;
}

function count(total: number, correct: number): Count {
  return { total, correct, incorrect: total - correct };
}

function expectedRecognitionPages(
  sample: RecognitionSample,
  lastPage: number,
  firstPage = 1,
): ExpectedRecognitionRow[][] {
  const card = sample === 'CARD_PDF';
  const references = card ? historicalCardAnswer() : shortAnswers['historical-bank.pdf'];
  return expectedPages(card ? 'CARD_PDF' : 'BANK_PDF')
    .slice(firstPage - 1, lastPage)
    .map(({ page, rows }) =>
      rows.map((answer) => ({
        page,
        row: answer.row,
        ref: references[page - 1]![answer.row - 1]![0],
        answer,
      })),
    );
}

/** 只用人工答案重建已完成的卡單頁，供本機暫存及頁界計分。 */
export function completedCardPages(lastPage: number): RecognitionPage[] {
  return expectedRecognitionPages('CARD_PDF', lastPage).map((rows, pageIndex) => ({
    page: pageIndex + 1,
    rows: rows.map(({ page, row, ref, answer }) => ({
      page,
      row,
      ref,
      date: answer.date,
      rawDescription: answer.merchant,
      currency: answer.currency,
      amountMinor: Number(answer.direction === 'OUT' ? -answer.amount! : answer.amount!),
      direction: answer.direction,
      positions: [{ page, row }],
    })),
  }));
}

function sourceKey({ page, row }: Position): string {
  return `${page}:${row}`;
}

function matchesPosition(actual: LocatedRow, position: Position): boolean {
  return (
    actual.page === position.page &&
    samePosition(actual.row, position) &&
    actual.row.positions.length === 1 &&
    samePosition(actual.row.positions[0], position)
  );
}

function matchesAmount(value: RecognitionRow['amountMinor'], answer: ScoredRow): boolean {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || answer.amount === undefined)
    return false;
  const signed = answer.direction === 'OUT' ? -answer.amount : answer.amount;
  return BigInt(value) === signed;
}

function isUnfilled(value: string | number | null | undefined): boolean {
  return value == null || (typeof value === 'string' && value.trim() === '');
}

function compareRow(
  expected: ExpectedRecognitionRow,
  actual: LocatedRow,
  tail: LocatedRow | undefined,
): RowMatches {
  const { answer } = expected;
  const { row } = actual;
  const headMatches: RowMatches = {
    date: row.date === answer.date,
    amount: matchesAmount(row.amountMinor, answer),
    currency: row.currency === answer.currency,
    direction: row.direction === answer.direction,
    position: matchesPosition(actual, expected) && row.continuation == null,
    merchant: row.rawDescription === answer.merchant,
  };
  if (!answer.continuesAt) return headMatches;

  // B06 兩列都印有幣別。主列印日期與摘要，續行的提款欄提供金額與方向。
  return {
    ...headMatches,
    date: headMatches.date && isUnfilled(tail?.row.date),
    amount: isUnfilled(row.amountMinor) && matchesAmount(tail?.row.amountMinor, answer),
    currency: headMatches.currency && tail?.row.currency === answer.currency,
    direction: isUnfilled(row.direction) && tail?.row.direction === answer.direction,
    position:
      row.continuation === 'HEAD' &&
      matchesPosition(actual, expected) &&
      tail !== undefined &&
      matchesPosition(tail, answer.continuesAt),
  };
}

/** 累計比對補頁和實測頁，或只計實測範圍。前輪商家錯誤由去識別紀錄帶入。 */
export function scoreRecognition(
  sample: RecognitionSample,
  lastPage: number,
  pages: readonly RecognitionPage[],
  { firstPage = 1, previousMerchantErrors = 0 } = {},
): RecognitionScore {
  const card = sample === 'CARD_PDF';
  if (
    !Number.isInteger(firstPage) ||
    !Number.isInteger(lastPage) ||
    firstPage < 1 ||
    firstPage > lastPage ||
    (card ? lastPage > 33 : firstPage !== 1 || lastPage !== 2)
  ) {
    throw new RangeError('INVALID_RECOGNITION_RANGE');
  }

  const expected = expectedRecognitionPages(sample, lastPage, firstPage);
  const expectedRows = expected.flat();
  const expectedRefs = new Set(expectedRows.map(({ ref }) => ref));
  const headRef = bankContinuation.reference;
  const tailRef = `${headRef}+`;
  const matched = new Map<string, LocatedRow>();
  const occupied = new Set<string>();
  let tail: LocatedRow | undefined;
  let extra = 0;
  let duplicate = 0;
  let invalidBankPart = false;

  // 各來源位置只可出現一次。先查來源，誤增列也可能是重複來源。
  for (const { page, rows } of pages) {
    for (const row of rows) {
      const claimed = new Set(row.positions.map(sourceKey));
      const repeatsPosition = claimed.size !== row.positions.length;
      claimed.add(sourceKey(row));
      if (repeatsPosition || [...claimed].some((key) => occupied.has(key))) duplicate++;
      for (const key of claimed) occupied.add(key);

      const { ref } = row;
      if (!card && ref === tailRef && row.continuation === 'TAIL' && !tail) {
        tail = { page, row };
      } else if (ref && expectedRefs.has(ref) && !matched.has(ref)) {
        matched.set(ref, { page, row });
      } else {
        extra++;
        if (!card && (ref === headRef || ref === tailRef)) invalidBankPart = true;
      }
    }
  }

  const comparisons = new Map<string, RowMatches>();
  for (const answer of expectedRows) {
    const actual = matched.get(answer.ref);
    if (actual) comparisons.set(answer.ref, compareRow(answer, actual, tail));
  }

  // 只比較已配對列的順序，漏列或誤增不會讓後續列移位。
  const returnedRefs = [...matched.keys()];
  const expectedMatches = expectedRows.filter(({ ref }) => matched.has(ref));
  const tailFirst = tail !== undefined && pages[1]?.rows[0] === tail.row;
  const ordered = expectedMatches.filter(
    ({ ref }, index) => ref === returnedRefs[index] && (card || ref !== headRef || tailFirst),
  );
  const total = expectedRows.length;
  const rowMatches = [...comparisons.values()];
  const rowFields = Object.fromEntries(
    rowChecks.map((check) => [
      check,
      count(
        total,
        rowMatches.filter((matches) => matches[check]).length -
          (check === 'merchant' ? previousMerchantErrors : 0),
      ),
    ]),
  ) as Record<RowCheck, Count>;
  const fields = { ...rowFields, order: count(total, ordered.length) };

  const pageOrder = count(
    Math.max(expected.length, pages.length),
    expected.filter((_, index) => pages[index]?.page === firstPage + index).length,
  );
  const matchesEdge = (
    answer: ExpectedRecognitionRow | undefined,
    page: RecognitionPage | undefined,
    row: RecognitionRow | undefined,
  ): boolean => {
    if (!answer || !row || page?.page !== answer.page || matched.get(answer.ref)?.row !== row) {
      return false;
    }
    const matches = comparisons.get(answer.ref)!;
    // 頁首末列只核對必須全對的欄位。摘要錯誤計入累計額度。
    return requiredRowChecks.every((check) => matches[check]);
  };
  const ends = expected.map((rows, index) =>
    matchesEdge(rows.at(-1), pages[index], pages[index]?.rows.at(-1)),
  );
  const pageEnds = count(expected.length, ends.filter(Boolean).length);
  const boundaries = card ? expected.slice(1) : [];
  const cardBoundaries = count(
    boundaries.length,
    boundaries.filter(
      (rows, index) =>
        ends[index] && matchesEdge(rows[0], pages[index + 1], pages[index + 1]?.rows[0]),
    ).length,
  );

  const head = comparisons.get(headRef);
  const wholeBankContinuation =
    tailFirst &&
    !invalidBankPart &&
    head?.position &&
    head.amount &&
    head.currency &&
    head.direction;
  const continuation = count(card ? 0 : 1, wholeBankContinuation ? 1 : 0);
  const missing = total - matched.size;
  const passed =
    missing === 0 &&
    extra === 0 &&
    duplicate === 0 &&
    [
      ...requiredRowChecks.map((check) => fields[check]),
      fields.order,
      pageOrder,
      pageEnds,
      cardBoundaries,
      continuation,
    ].every(({ incorrect }) => incorrect === 0) &&
    fields.merchant.incorrect <=
      (card ? (lastPage <= 7 ? initialCardMerchantErrorLimit : fullCardMerchantErrorLimit) : 0);

  return {
    sample,
    lastPage,
    missing,
    extra,
    duplicate,
    fields,
    pageOrder,
    pageEnds,
    bankContinuation: continuation,
    cardBoundaries,
    passed,
  };
}
