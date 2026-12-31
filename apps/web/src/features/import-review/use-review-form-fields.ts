/** 保留同批與同一文件版本內尚未送出的欄位。 */
import { useState } from 'react';
import { useImportReviewSession } from './import-review-context';
import { pruneFields } from './review-form-fields';
import type { ReviewDocument } from './review-service';

export function useReviewFormFields<T extends object>(
  form:
    | 'draft'
    | 'draft-type'
    | 'correction'
    | 'assignments'
    | 'receipt-details'
    | 'columns'
    | 'worksheet'
    | 'matching'
    | 'matching-selection',
  id: string,
  document: Pick<ReviewDocument, 'id' | 'contentVersion'> | undefined,
  initial: () => T,
  revision?: string,
) {
  const session = useImportReviewSession();
  const batch = session?.view?.batch.id;
  const cache = session?.accounting && batch ? session.pendingFields : undefined;
  const key = JSON.stringify([
    batch,
    document?.id,
    document?.contentVersion,
    form,
    id,
    ...(revision === undefined ? [] : [revision]),
  ]);
  const [local, setLocal] = useState<{ key: string; value: Partial<T> }>();
  const saved = cache?.get(key);
  const defaults = initial();
  const edits = cache ? saved?.value : local?.key === key ? local.value : undefined;
  const changes = edits && pruneFields(edits, defaults);
  return [
    { ...defaults, ...changes },
    (patch: Partial<T>) => {
      const next = pruneFields({ ...changes, ...patch }, defaults);
      if (Object.keys(next).length) cache?.set(key, { value: next });
      else cache?.delete(key);
      // 暫存放在帳本的共享狀態，欄位仍需在這個視窗立即重繪。
      setLocal({ key, value: next });
    },
  ] as const;
}
