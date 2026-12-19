import { IDEMPOTENCY_KEY_HEADER, type ApiErrorResponse } from '@ledger/shared';
import { invalidateToken, readToken } from './token-storage';

/**
 * 與後端溝通的唯一管道。集中處理三件每個請求都要做的事：
 *   1. 補上 API 位址前綴與 JSON 標頭
 *   2. 附上 Authorization（若已登入）
 *   3. 把後端的統一錯誤格式轉成可預期的 ApiError 丟出
 *
 * 這裡刻意「只負責傳輸」——不做任何業務判斷（金額、權限、一致性一律由後端把關）。
 */

const BASE_URL: string = import.meta.env.VITE_API_BASE_URL ?? 'http://localhost:3000/api';

/**
 * 後端回傳的錯誤。帶著 `errorCode` 讓呼叫端能分辨「哪一種」失敗，
 * 而不必比對可能變動的人類可讀訊息。
 */
export class ApiError extends Error {
  constructor(
    readonly statusCode: number,
    readonly errorCode: string,
    message: string,
    /** 欄位層級訊息；僅驗證失敗時有值。 */
    readonly details?: string[],
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/** 未預期的回應（例如後端掛掉回了 HTML）時的保底訊息。 */
const FALLBACK_MESSAGE = '發生未預期的錯誤，請稍後再試。';

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  /** 設 true 可略過附帶 token（供登入／註冊等公開端點使用）。 */
  anonymous?: boolean;
  /** 讓具逾時或生命週期管理的呼叫端中止傳輸；一般呼叫不受影響。 */
  signal?: AbortSignal;
  /** 同一次操作重送時沿用。 */
  idempotencyKey?: string;
  /** 匯入暫存操作比對的版本。 */
  importBatchVersion?: number;
  importDocumentVersion?: number;
  cache?: RequestCache;
}

export async function apiRequest<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { method = 'GET', body, anonymous = false, signal, idempotencyKey, cache } = options;
  signal?.throwIfAborted();
  const token = anonymous ? null : readToken();

  const headers: Record<string, string> = {};
  if (idempotencyKey !== undefined) headers[IDEMPOTENCY_KEY_HEADER] = idempotencyKey;
  if (options.importBatchVersion !== undefined) {
    headers['Import-Batch-Version'] = String(options.importBatchVersion);
  }
  if (options.importDocumentVersion !== undefined) {
    headers['Import-Document-Version'] = String(options.importDocumentVersion);
  }
  const form = body instanceof FormData ? body : undefined;
  if (body !== undefined && !form) {
    headers['Content-Type'] = 'application/json';
  }
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const response = await fetch(`${BASE_URL}${path}`, {
    method,
    headers,
    body: form ?? (body === undefined ? undefined : JSON.stringify(body)),
    signal,
    ...(cache ? { cache, redirect: 'error' } : {}),
  });

  signal?.throwIfAborted();
  if (!response.ok) {
    if (response.status === 401 && token) invalidateToken(token);
    throw await toApiError(response);
  }

  // 204 No Content（例如 DELETE 成功）沒有 body 可解析。
  if (response.status === 204) {
    return undefined as T;
  }
  return (await response.json()) as T;
}

/**
 * 把失敗的回應轉成 ApiError。
 */
async function toApiError(response: Response): Promise<ApiError> {
  let payload: Partial<ApiErrorResponse> = {};
  try {
    payload = (await response.json()) as Partial<ApiErrorResponse>;
  } catch {
    // 回應不是 JSON（例如反向代理的錯誤頁）——沿用下方的保底值。
  }

  return new ApiError(
    payload.statusCode ?? response.status,
    payload.errorCode ?? 'UNKNOWN',
    payload.message ?? FALLBACK_MESSAGE,
    payload.details,
  );
}
