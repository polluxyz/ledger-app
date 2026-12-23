/** 讀取同一帳本的匯入狀態。 */
import { createContext, useContext } from 'react';
import type { useSessionState } from './use-import-review-session-state';

export const ReviewSessionContext = createContext<ReturnType<typeof useSessionState> | null>(null);

export function useImportReviewSession() {
  return useContext(ReviewSessionContext);
}
