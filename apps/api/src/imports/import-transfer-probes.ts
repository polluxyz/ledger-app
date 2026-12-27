/** 正式轉帳查詢與鎖內重查共用同一份金額、方向及日期條件。 */
import type { Prisma, TransactionType } from '../generated/prisma/client';
import { absolute, currencyDigits, money } from './import-reconciliation-amounts';
import { transferDays, transferWindow } from './import-reconciliation-candidates';
import { taiwanDay } from './import-recognition-day';
import type { DraftValues } from './import-staging.types';

const dayMs = 86_400_000;
const taiwanOffset = 28_800_000;

export interface TransferProbe {
  accountId: string;
  otherAccountId?: string;
  flow: 'IN' | 'OUT';
  amount: number;
  days: number[];
  paired?: true;
}

export interface TransferFact {
  type: TransactionType;
  accountId: string | null;
  toAccountId: string | null;
  amount: number;
  date: Date;
}

export function transferProbe(
  draft: DraftValues & {
    accountId?: string;
    transferAccountId?: string;
    pairedTransfer?: true;
    transferDates?: DraftValues;
  },
  currency: string,
): TransferProbe | undefined {
  const digits = currencyDigits(currency);
  const amount = money(draft);
  const { accountId, transferAccountId } = draft;
  if (draft.currency !== currency || digits === undefined || !amount || !accountId) return;
  const scale = 10n ** BigInt(digits);
  const cents = absolute(amount) * 100n;
  const days = transferDays(draft.transferDates ?? draft);
  if (!days.length || cents % scale !== 0n || cents / scale > 2_147_483_647n) return;
  return {
    accountId,
    otherAccountId: transferAccountId,
    flow: amount < 0n ? 'OUT' : 'IN',
    amount: Number(cents / scale),
    days: days.sort((a, b) => a - b),
    ...(draft.pairedTransfer && { paired: true }),
  };
}

type Leg = Pick<TransferFact, 'type' | 'amount'> & { from?: string; to?: string };
const legKey = ({ type, amount, from, to }: Leg) => JSON.stringify([type, amount, from, to]);

/** 同額、同方向的現有轉帳。指定對方時加查那個帳戶的同向收支。 */
function transferLegs({ accountId, otherAccountId, flow, amount, paired }: TransferProbe): Leg[] {
  const outgoing = flow === 'OUT';
  return [
    {
      type: 'TRANSFER',
      amount,
      from: outgoing ? accountId : otherAccountId,
      to: outgoing ? otherAccountId : accountId,
    },
    ...(otherAccountId && !paired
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
  return [
    legKey({ type, amount, from, to }),
    legKey({ type, amount, from }),
    legKey({ type, amount, to }),
  ];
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
  const ranges = new Map<string, { gte: Date; lt: Date }[]>();
  const where = [...byLeg].map(([key, { leg, days }]): Prisma.TransactionWhereInput => {
    const dates: { gte: Date; lt: Date }[] = [];
    for (const day of [...days].sort((a, b) => a - b)) {
      const first = new Date((day - transferWindow) * dayMs - taiwanOffset);
      const end = new Date((day + transferWindow + 1) * dayMs - taiwanOffset);
      const prior = dates.at(-1);
      if (prior && first <= prior.lt) prior.lt = end;
      else dates.push({ gte: first, lt: end });
    }
    ranges.set(key, dates);
    return {
      type: leg.type,
      amount: leg.amount,
      accountId: leg.from ?? { not: null },
      toAccountId: leg.type === 'TRANSFER' ? (leg.to ?? { not: null }) : null,
      OR: dates.map((date) => ({ date })),
    };
  });
  const matches = (fact: TransferFact) =>
    factLegs(fact).some((key) =>
      ranges.get(key)?.some(({ gte, lt }) => fact.date >= gte && fact.date < lt),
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
