import { useEffect, useEffectEvent } from 'react';
import {
  keepPreviousData,
  useMutation,
  useMutationState,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import type {
  CreateTransactionRequest,
  ListTransactionsQuery,
  Paginated,
  Transaction,
  UpdateTransactionRequest,
} from '@ledger/shared';
import { categoriesKey } from '../categories/use-categories';
import { ApiError, apiRequest } from '../../lib/api-client';
import {
  invalidateAfterMoneyWrite,
  invalidateOnReusedKey,
} from '../../lib/invalidate-after-money-write';

/**
 * 某帳本交易快取的**前綴** key。實際的 key 還會接上查詢參數（見 `useTransactions`），
 * 但失效時一律用這個前綴——react-query 是前綴比對，一次涵蓋所有分頁與篩選組合。
 */
export function transactionsKey(ledgerId: string | null) {
  return ['transactions', ledgerId] as const;
}

/**
 * 把查詢參數組成查詢字串。空值一律不送——送出 `?type=` 這種空參數會被後端的
 * 驗證擋成 400，而使用者只是「沒有選這個篩選條件」而已。
 */
function toQueryString(query: ListTransactionsQuery): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== '') {
      params.set(key, String(value));
    }
  }
  const queryString = params.toString();
  return queryString === '' ? '' : `?${queryString}`;
}

/**
 * 某帳本的交易列表。排序、分頁、篩選全由後端負責，前端只呈現拿到的那一頁。
 *
 * **查詢參數必須進 query key**：少了它，第 2 頁的結果會蓋掉第 1 頁的快取，
 * 翻回去會看到錯的資料。
 *
 * `keepPreviousData` 讓換頁時畫面保留上一頁的內容，直到新的一頁回來。少了它，
 * 每次換頁都會閃一下「載入中」，清單高度跟著跳動。
 */
export function useTransactions(ledgerId: string | null, query: ListTransactionsQuery = {}) {
  return useQuery({
    queryKey: [...transactionsKey(ledgerId), query],
    queryFn: () =>
      apiRequest<Paginated<Transaction>>(
        `/ledgers/${ledgerId!}/transactions${toQueryString(query)}`,
      ),
    enabled: ledgerId !== null,
    placeholderData: keepPreviousData,
  });
}

/** 新增交易。成功後使用共用失效函式，讓相關畫面不必重整就能載入新資料。 */
export function useCreateTransaction(ledgerId: string | null) {
  const mutation = useCreateTransactionForLedger();

  return {
    ...mutation,
    mutate: (input: CreateTransactionRequest, options?: Parameters<typeof mutation.mutate>[1]) =>
      mutation.mutate({ ledgerId, input }, options),
    mutateAsync: (input: CreateTransactionRequest, idempotencyKey?: string) =>
      mutation.mutateAsync({ ledgerId, input, idempotencyKey }),
  };
}

/**
 * 新增交易時由呼叫端指定帳本，供 AI 草稿寫入它所屬的帳本；成功後沿用共用失效清單。
 */
export function useCreateTransactionForLedger() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({
      ledgerId,
      input,
      idempotencyKey,
      beforeSend,
    }: {
      ledgerId: string | null;
      input: CreateTransactionRequest;
      idempotencyKey?: string;
      beforeSend?: () => boolean;
    }) => {
      // 寫入排進異步佇列後，送出之前再核對一次登入狀態。
      if (beforeSend?.() === false) throw new ApiError(401, 'UNAUTHORIZED', '登入狀態已變更');
      return apiRequest<Transaction>(`/ledgers/${ledgerId!}/transactions`, {
        method: 'POST',
        body: input,
        idempotencyKey,
      });
    },
    onSuccess: (_transaction, { ledgerId }) => {
      invalidateAfterMoneyWrite(queryClient);
      // AI 草稿可能順便建立新分類（4a W244），只有這本帳本的分類清單要重取。
      void queryClient.invalidateQueries({ queryKey: categoriesKey(ledgerId) });
    },
    onError: (error) => invalidateOnReusedKey(error, () => invalidateAfterMoneyWrite(queryClient)),
  });
}

/**
 * 編輯交易。只送有變動的欄位，沒送的欄位後端維持原值。
 *
 * 例外是備註：`undefined` 代表「不動」，要清空必須送空字串
 * （見 `UpdateTransactionRequest` 的說明）。那件事由表單決定，這裡照送。
 */
export function useUpdateTransaction(ledgerId: string | null) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({
      transactionId,
      input,
    }: {
      transactionId: string;
      input: UpdateTransactionRequest;
    }) =>
      apiRequest<Transaction>(`/ledgers/${ledgerId!}/transactions/${transactionId}`, {
        method: 'PATCH',
        body: input,
      }),
    onSuccess: () => invalidateAfterMoneyWrite(queryClient),
  });
}

/**
 * 刪除交易。後端是軟刪除（設 `deletedAt` 保留資料列供稽核），成功回 204 無內容。
 * 對使用者而言仍是回不去的——**後端沒有還原端點**，確認文案要講清楚。
 */
export function useDeleteTransaction(ledgerId: string | null, transactionId?: string) {
  const queryClient = useQueryClient();

  return useMutation({
    mutationKey: transactionId ? deleteTransactionKey(ledgerId, transactionId) : undefined,
    gcTime: transactionId ? Infinity : undefined,
    mutationFn: (transactionId: string) =>
      apiRequest<void>(`/ledgers/${ledgerId!}/transactions/${transactionId}`, {
        method: 'DELETE',
      }),
    onSuccess: () => invalidateAfterMoneyWrite(queryClient),
  });
}

function deleteTransactionKey(ledgerId: string | null, transactionId?: string) {
  return ['delete-transaction', ledgerId, transactionId] as const;
}

export function transactionDeletionState(
  queryClient: QueryClient,
  ledgerId: string | null,
  transactionId: string,
) {
  return queryClient
    .getMutationCache()
    .findAll({
      mutationKey: deleteTransactionKey(ledgerId, transactionId),
      exact: true,
    })
    .at(-1)?.state.status;
}

/** 編輯表單重開時，從寫入快取接回同帳本、同交易的刪除狀態。 */
export function useTransactionDeletion(
  ledgerId: string | null,
  transactionId: string | undefined,
  onSaved: () => void,
) {
  const queryClient = useQueryClient();
  const mutation = useDeleteTransaction(ledgerId, transactionId);
  const filters = { mutationKey: deleteTransactionKey(ledgerId, transactionId), exact: true };
  const mutations = useMutationState({ filters });
  const state = mutations.at(-1);
  const complete = useEffectEvent(onSaved);
  useEffect(() => {
    if (state?.status === 'success') complete();
  }, [state?.status, transactionId, ledgerId]);

  function resetError() {
    mutation.reset();
    const cache = queryClient.getMutationCache();
    for (const entry of cache.findAll({ ...filters, status: 'error' })) cache.remove(entry);
  }

  return {
    pending: state?.status === 'pending',
    error: state?.error,
    resetError,
    async submit() {
      if (!transactionId) return;
      const latest = transactionDeletionState(queryClient, ledgerId, transactionId);
      if (latest === 'pending' || latest === 'success') return;
      resetError();
      await mutation.mutateAsync(transactionId);
    },
  };
}
