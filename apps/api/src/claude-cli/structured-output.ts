/** 在處理模型物件的序列化或遞迴驗證前，先限制容器層數。 */
const maxContainerDepth = 64;

export function hasSupportedOutputDepth(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return true;
  const pending: { node: object; depth: number }[] = [{ node: value, depth: 1 }];
  while (pending.length > 0) {
    const { node, depth } = pending.pop()!;
    if (depth > maxContainerDepth) return false;
    for (const child of Object.values(node) as unknown[]) {
      if (child !== null && typeof child === 'object')
        pending.push({ node: child, depth: depth + 1 });
    }
  }
  return true;
}
