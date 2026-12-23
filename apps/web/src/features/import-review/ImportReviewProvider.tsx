/** 將帳本匯入狀態提供給所有入口。 */
import type { ReactNode } from 'react';
import { ReviewSessionContext } from './import-review-context';
import { useSessionState, type SessionOptions } from './use-import-review-session-state';

export function ImportReviewProvider({
  children,
  ...options
}: SessionOptions & { children: ReactNode }) {
  const session = useSessionState(options);
  return (
    <ReviewSessionContext.Provider value={options.identity ? session : null}>
      {children}
    </ReviewSessionContext.Provider>
  );
}
