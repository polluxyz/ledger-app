/** 暫存說明與正式名稱共用去空白及截斷規則。 */
export function trimImportDescription(value: string | null | undefined, limit: number): string {
  const trimmed = value?.trim() ?? '';
  if (trimmed.length <= limit) return trimmed;
  // 字串索引以 UTF-16 單位計算，截斷時去掉落單的高代理字元。
  return trimmed
    .slice(0, limit)
    .replace(/[\uD800-\uDBFF]$/u, '')
    .trimEnd();
}
