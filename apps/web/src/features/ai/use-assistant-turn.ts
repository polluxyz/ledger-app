import { useCallback, useState } from 'react';
import type { AssistantTurnRequest, AssistantTurnResponse } from '@ledger/shared';
import { apiRequest } from '../../lib/api-client';

/** 對話式助手每句只送 1 次 POST /ai/assistant-turns，不快取也不自動重送。 */
export function useAssistantTurn() {
  const [isPending, setIsPending] = useState(false);

  const submit = useCallback(async (request: AssistantTurnRequest, signal?: AbortSignal) => {
    setIsPending(true);
    try {
      return await apiRequest<AssistantTurnResponse>('/ai/assistant-turns', {
        method: 'POST',
        body: request,
        signal,
      });
    } finally {
      setIsPending(false);
    }
  }, []);

  return { submit, isPending };
}
