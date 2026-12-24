/** 保留同批與同一文件版本內尚未送出的欄位。 */
import { useState } from 'react';
import { useImportReviewSession } from './import-review-context';
import type { ReviewDocument } from './review-service';

export function useReviewFormFields<T>(
  form: 'draft' | 'correction' | 'assignments' | 'columns' | 'worksheet',
  id: string,
  document: Pick<ReviewDocument, 'id' | 'contentVersion'> | undefined,
  initial: () => T,
) {
  const session = useImportReviewSession();
  const batch = session?.view?.batch.id;
  const cache = session?.accounting && batch ? session.pendingFields : undefined;
  const key = JSON.stringify([batch, document?.id, document?.contentVersion, form, id]);
  const [local, setLocal] = useState<{ key: string; value: T }>();
  const saved = cache?.get(key) as { value: T } | undefined;
  const value = saved ? saved.value : local?.key === key ? local.value : initial();
  return [
    value,
    (next: T) => {
      setLocal({ key, value: next });
      cache?.set(key, { value: next });
    },
  ] as const;
}
