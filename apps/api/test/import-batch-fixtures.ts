/** 轉換既有逐頁測試答案的列序，供合送替身回傳。 */
import type { ImportPage } from '../src/imports/import-staging.types';

export function batchFixturePages(pages: ImportPage[]): ImportPage[] {
  const ordinals = new Map(
    pages.flatMap(({ rows }) => rows).map(({ ordinal }, index) => [ordinal, index + 1]),
  );
  const mappedOrdinal = (source: number) => {
    const mapped = ordinals.get(source);
    if (mapped === undefined) throw new Error('虛構草稿引用不存在的列');
    return mapped;
  };
  return pages.map((page) => {
    const rows = page.rows.map((row) => ({ ...row, ordinal: mappedOrdinal(row.ordinal) }));
    const drafts = page.drafts?.map((draft) => ({
      ...draft,
      rowOrdinals: draft.rowOrdinals.map(mappedOrdinal),
    }));
    return { ...page, rows, drafts };
  });
}
