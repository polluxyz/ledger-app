/** 正式轉帳查詢與鎖內重查共用同一份金額、方向及日期條件。 */
import type { Prisma, TransactionType } from '../generated/prisma/client';
import { ledgerAmountCents, money } from './import-reconciliation-amounts';
import { transferDays, transferWindow } from './import-reconciliation-candidates';
import { transferDateValues } from './import-reconciliation-drafts';
import { taiwanDay } from './import-recognition-day';
import type { ReviewedDraft } from './import-reconciliation.types';

const dayMs = 86_400_000;
const taiwanOffset = 28_800_000;
const firstDate = Date.parse('0001-01-01T00:00:00.000Z');
export const lastPostingDate = new Date('9999-12-31T23:59:59.999Z');
const endDate = lastPostingDate.getTime() + 1;

export interface TransferProbe {
  accountId: string;
  otherAccountId?: string;
  flow: 'IN' | 'OUT';
  amount: number;
  days: number[];
}

export interface TransferFact {
  type: TransactionType;
  accountId: string | null;
  toAccountId: string | null;
  amount: number;
  date: Date;
}

export type TransferProbeDraft = Pick<
  ReviewedDraft,
  | 'date'
  | 'purchaseDate'
  | 'postingDate'
  | 'dateBasis'
  | 'correction'
  | 'recognized'
  | 'currency'
  | 'amountMinor'
  | 'minorUnitDigits'
  | 'settlement'
  | 'accountId'
  | 'transferAccountId'
>;

export function transferProbe(
  draft: TransferProbeDraft,
  currency: string,
  sourceOnly = false,
): TransferProbe | undefined {
  const source = money(draft);
  const cents = ledgerAmountCents(draft.settlement ?? draft, currency);
  const { accountId, transferAccountId } = draft;
  if (!source || !cents || !accountId || source < 0n !== cents < 0) return;
  if (draft.currency === currency && draft.settlement && source !== money(draft.settlement)) return;
  const days = transferDays(transferDateValues(draft));
  if (!days.length) return;
  return {
    accountId,
    otherAccountId: sourceOnly ? undefined : transferAccountId,
    flow: cents < 0 ? 'OUT' : 'IN',
    amount: Math.abs(cents),
    days: days.sort((a, b) => a - b),
  };
}

type Leg = Pick<TransferFact, 'type' | 'amount'> & { from?: string; to?: string };
const legKey = ({ type, amount, from, to }: Leg) => JSON.stringify([type, amount, from, to]);

/** 同額、同方向的現有轉帳。指定對方時加查那個帳戶的同向收支。 */
function transferLegs({ accountId, otherAccountId, flow, amount }: TransferProbe): Leg[] {
  const outgoing = flow === 'OUT';
  return [
    {
      type: 'TRANSFER',
      amount,
      from: outgoing ? accountId : undefined,
      to: outgoing ? undefined : accountId,
    },
    ...(otherAccountId
      ? [
          {
            type: outgoing ? ('INCOME' as const) : ('EXPENSE' as const),
            amount,
            from: otherAccountId,
          },
        ]
      : []),
  ];
}

function factLegs(fact: TransferFact): string[] {
  const { type, amount, accountId: from, toAccountId: to } = fact;
  if (!from) return [];
  if (type !== 'TRANSFER') return to ? [] : [legKey({ type, amount, from })];
  if (!to || to === from) return [];
  return [legKey({ type, amount, from }), legKey({ type, amount, to })];
}

/** 將相鄰的日期範圍合併，且只取同幣別條件已換算的資料庫金額。 */
export function transferConditions(probes: readonly TransferProbe[]) {
  const byLeg = new Map<string, { leg: Leg; days: Set<number> }>();
  for (const probe of probes) {
    for (const leg of transferLegs(probe)) {
      const key = legKey(leg);
      const item = byLeg.get(key) ?? { leg, days: new Set<number>() };
      byLeg.set(key, item);
      for (const day of probe.days) item.days.add(day);
    }
  }
  const ranges = new Map<string, { first: number; end: number }[]>();
  const where = [...byLeg].map(([key, { leg, days }]): Prisma.TransactionWhereInput => {
    const dates: { first: number; end: number }[] = [];
    for (const day of [...days].sort((a, b) => a - b)) {
      const first = Math.max(firstDate, (day - transferWindow) * dayMs - taiwanOffset);
      const end = Math.min(endDate, (day + transferWindow + 1) * dayMs - taiwanOffset);
      if (first >= end) continue;
      const prior = dates.at(-1);
      if (prior && first <= prior.end) prior.end = end;
      else dates.push({ first, end });
    }
    ranges.set(key, dates);
    return {
      type: leg.type,
      amount: leg.amount,
      accountId: leg.from ?? { not: null },
      toAccountId: leg.type === 'TRANSFER' ? (leg.to ?? { not: null }) : null,
      OR: dates.map(({ first, end }) => ({
        date: {
          gte: new Date(first),
          ...(end === endDate ? { lte: lastPostingDate } : { lt: new Date(end) }),
        },
      })),
    };
  });
  const matches = (fact: TransferFact) =>
    factLegs(fact).some((key) =>
      ranges.get(key)?.some(({ first, end }) => {
        const timestamp = fact.date.getTime();
        return timestamp >= first && timestamp < end;
      }),
    );
  return { where, matches };
}

export function indexTransferFacts<T extends TransferFact>(facts: readonly T[]) {
  const index = new Map<string, Map<number, T[]>>();
  for (const fact of facts)
    for (const key of factLegs(fact)) {
      const day = taiwanDay(fact.date.getTime());
      const days = index.get(key) ?? new Map<number, T[]>();
      const list = days.get(day) ?? [];
      list.push(fact);
      days.set(day, list);
      index.set(key, days);
    }
  return (probe: TransferProbe): T[] => {
    const candidates = new Set<T>();
    for (const leg of transferLegs(probe)) {
      const days = index.get(legKey(leg));
      if (!days) continue;
      for (const day of probe.days)
        for (let offset = -transferWindow; offset <= transferWindow; offset++)
          for (const item of days.get(day + offset) ?? []) candidates.add(item);
    }
    return [...candidates];
  };
}
