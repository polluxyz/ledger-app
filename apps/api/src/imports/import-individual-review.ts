/** 共用逐筆複核條件。這些問題的草稿須先複核再明選。 */
export function requiresIndividualReview(issue: string): boolean {
  return (
    issue === 'TOTAL_UNAVAILABLE' ||
    issue === 'CONTINUATION_REVIEW_REQUIRED' ||
    issue === 'TABLE_DATE_ORDER_REVIEW'
  );
}
