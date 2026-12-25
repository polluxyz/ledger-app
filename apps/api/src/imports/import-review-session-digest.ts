/** 為暫存審核依據產生摘要，保存與讀回時允許物件欄位順序不同。 */
import { createHash } from 'node:crypto';
import type { RowPointer } from './import-reconciliation.types';

/** 來源占用以來源列為單位。草稿重編組及收據拆分不會換鍵。 */
export function sourceUnit(row: RowPointer): string {
  return reviewDigest([row.documentId, row.ordinal]);
}

export function reviewDigest(value: unknown): string {
  const json = JSON.stringify(value, (_key, part: unknown): unknown => {
    if (part === null || Array.isArray(part) || typeof part !== 'object') return part;
    return Object.fromEntries(
      Object.entries(part).sort(([left], [right]) => left.localeCompare(right)),
    );
  });
  return createHash('sha256').update(json).digest('hex');
}
