/** 以操作過的頁面回應記錄檢查狀態，未知頁面保持未知。 */
import type { DocumentPreview } from './review-service';

interface CheckedPages {
  latest: Pick<
    DocumentPreview,
    'revision' | 'pageCount' | 'allChecked' | 'canConsent' | 'disclosure'
  >;
  pages: ReadonlyMap<number, boolean>;
}

export function collectCheckedPage(
  previous: CheckedPages | undefined,
  response: DocumentPreview,
  ownChange: boolean,
): CheckedPages {
  const { revision, pageCount, allChecked, canConsent, disclosure } = response;
  const sameCopy =
    previous?.latest.pageCount === pageCount &&
    (ownChange || previous.latest.revision === revision);
  const pages = new Map(sameCopy ? previous.pages : undefined);
  // 全部檢查是後端的明確答覆。之後自行取消一頁時，仍知道其他頁的狀態。
  if (allChecked) {
    for (let page = 1; page <= pageCount; page++) pages.set(page, true);
  } else {
    pages.set(response.page, response.checked);
  }
  return { latest: { revision, pageCount, allChecked, canConsent, disclosure }, pages };
}

export function checkedPagesLabel(progress: CheckedPages | undefined): string {
  if (!progress) return '繼續檢查';
  const { pageCount, allChecked } = progress.latest;
  if (allChecked) return `已檢查 ${pageCount}／${pageCount} 頁`;
  const checked = [...progress.pages.values()].filter(Boolean).length;
  if (progress.pages.size !== pageCount && checked !== pageCount - 1) return '繼續檢查';
  return `已檢查 ${checked}／${pageCount} 頁`;
}

export type { CheckedPages };
