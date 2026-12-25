/** 讀取同一帳本的匯入狀態。 */
import { createContext, useCallback, useContext } from 'react';
import { confirmDiscardChanges } from '../../lib/confirm-discard';
import type { useSessionState } from './use-import-review-session-state';

export const ReviewSessionContext = createContext<ReturnType<typeof useSessionState> | null>(null);

export function useImportReviewSession() {
  return useContext(ReviewSessionContext);
}

/** 只詢問主動切帳本的操作。失權或登出仍直接清除。 */
export function useConfirmImportDiscard() {
  const fields = useImportReviewSession()?.pendingFields;
  return useCallback(() => !fields?.size || confirmDiscardChanges(), [fields]);
}
