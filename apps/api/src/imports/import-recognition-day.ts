/** 以台灣時間的午夜作為用量日期邊界。 */
export function taiwanDay(now: number): number {
  return Math.floor((now + 28_800_000) / 86_400_000);
}
