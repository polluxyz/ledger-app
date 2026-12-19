/** 為暫存審核依據產生摘要，保存與讀回時允許物件欄位順序不同。 */
import { createHash } from 'node:crypto';

export function reviewDigest(value: unknown): string {
  const json = JSON.stringify(value, (_key, part: unknown): unknown => {
    if (part === null || Array.isArray(part) || typeof part !== 'object') return part;
    return Object.fromEntries(
      Object.entries(part).sort(([left], [right]) => left.localeCompare(right)),
    );
  });
  return createHash('sha256').update(json).digest('hex');
}
