/** 保留同批與同一文件版本內尚未送出的欄位。 */
import { useState } from 'react';
import { useImportReviewSession } from './import-review-context';
import type { ReviewDocument } from './review-service';

export function useReviewFormFields<T extends object>(
  form: 'draft' | 'correction' | 'assignments' | 'columns' | 'worksheet',
  id: string,
  document: Pick<ReviewDocument, 'id' | 'contentVersion'> | undefined,
  initial: () => T,
) {
  const session = useImportReviewSession();
  const batch = session?.view?.batch.id;
  const cache = session?.accounting && batch ? session.pendingFields : undefined;
  const key = JSON.stringify([batch, document?.id, document?.contentVersion, form, id]);
  const [local, setLocal] = useState<{ key: string; value: Partial<T> }>();
  const saved = cache?.get(key) as { value: Partial<T> } | undefined;
  const changes = cache ? saved?.value : local?.key === key ? local.value : undefined;
  const defaults = initial();
  return [
    { ...defaults, ...changes },
    (patch: Partial<T>) => {
      const next: Partial<T> = { ...changes };
      for (const field of Object.keys(patch) as (keyof T)[]) {
        if (Object.is(patch[field], defaults[field])) delete next[field];
        else next[field] = patch[field];
      }
      if (Object.keys(next).length) cache?.set(key, { value: next });
      else cache?.delete(key);
      // 暫存放在帳本的共享狀態，欄位仍需在這個視窗立即重繪。
      setLocal({ key, value: next });
    },
  ] as const;
}
