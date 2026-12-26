/** 文件辨識與欄位建議共用模型、失敗分類及呼叫名額。 */
import { addAbortListener } from 'node:events';
import { AppException } from '../common/exceptions/app.exception';

/** 中止只結束等候。查詢與已送出的執行緒操作仍可能完成。 */
export async function waitUnlessAborted<T>(
  result: Promise<T>,
  signal: AbortSignal,
): Promise<T | undefined> {
  if (signal.aborted) {
    void result.catch(() => undefined);
    return;
  }
  let stop!: () => void;
  const interrupted = new Promise<undefined>((resolve) => {
    stop = () => resolve(undefined);
  });
  const listener = addAbortListener(signal, stop);
  try {
    return await Promise.race([result, interrupted]);
  } finally {
    listener[Symbol.dispose]();
  }
}

export const IMPORT_RECOGNITION_MODEL = { model: 'claude-sonnet-5-5', effort: 'medium' } as const;

export const IMPORT_RECOGNITION_DISCLOSURE = {
  recipient: 'Anthropic（Claude）',
  purpose: '辨識交易，產生待確認的草稿',
  fields: '你確認過的頁面圖片；欄位建議只送表頭與遮蔽後的樣本',
  retention: '本機原檔最多 24 小時。Anthropic 保留 30 天；帳號允許訓練時為 5 年',
} as const;

export type ImportRecognitionFailureKind =
  | 'TIMEOUT'
  | 'OUTPUT_TOO_LONG'
  | 'INVALID_FORMAT'
  | 'LOGIN_EXPIRED'
  | 'QUOTA_EXHAUSTED'
  | 'BUSY'
  | 'OTHER';

export class ImportRecognitionFailure extends Error {
  constructor(readonly kind: ImportRecognitionFailureKind) {
    super('IMPORT_PROCESSING_FAILED');
  }

  get reduceBatch(): boolean {
    return ['TIMEOUT', 'OUTPUT_TOO_LONG', 'INVALID_FORMAT'].includes(this.kind);
  }
}

/** 辨識仍查驗登入狀態，並沿用請求開始時取得的固定期限。 */
export type RecognitionAuthorization = (() => Promise<boolean>) & {
  readonly sessionExpiresAt: number;
  readonly checkDelivery: (accessVersion?: number) => Promise<boolean>;
};

/** 離線替身可省略登入期限。正式送件須先用型別守衛確認。 */
export type OfflineRecognitionAuthorization = (() => Promise<boolean>) &
  Partial<Pick<RecognitionAuthorization, 'sessionExpiresAt' | 'checkDelivery'>>;

export function hasRecognitionDeadline(
  authorization: OfflineRecognitionAuthorization | undefined,
): authorization is OfflineRecognitionAuthorization & { readonly sessionExpiresAt: number } {
  return Number.isSafeInteger(authorization?.sessionExpiresAt);
}

export interface SuggestionWindow {
  signal: AbortSignal;
  deadlineAtMs: number;
  current: () => boolean;
  commit: () => boolean;
}

export interface SuggestionTurn extends SuggestionWindow {
  holdUntilSettled(result: Promise<unknown>): void;
}

/** 使用經過時間，並在計時器來不及執行時同步檢查期限。 */
export async function withSuggestionDeadline<T>(
  run: (window: SuggestionWindow) => Promise<T>,
  stopped: () => T,
  external?: AbortSignal,
): Promise<T> {
  const duration = 60_000;
  const deadline = performance.now() + duration;
  const deadlineAtMs = Date.now() + duration;
  const timeout = new AbortController();
  let committed = false;
  const signal = external ? AbortSignal.any([external, timeout.signal]) : timeout.signal;
  const current = () => {
    if (performance.now() >= deadline) timeout.abort();
    return !signal.aborted;
  };
  if (!current()) return stopped();
  const timer = setTimeout(() => timeout.abort(), duration).unref();
  let wake!: () => void;
  const interrupted = new Promise<undefined>((resolve) => {
    wake = () => {
      clearTimeout(timer);
      resolve(undefined);
    };
  });
  signal.addEventListener('abort', wake, { once: true });
  // 採用後由這次同步判定決定回應，不能再讓計時器覆蓋。
  const commit = () => {
    if (!current()) return false;
    committed = true;
    clearTimeout(timer);
    signal.removeEventListener('abort', wake);
    return true;
  };
  try {
    const result = await Promise.race([
      run({ signal, deadlineAtMs, current, commit }).then((value) => ({ value })),
      interrupted,
    ]);
    return result && (committed || current()) ? result.value : stopped();
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', wake);
  }
}

/** 占用與檢查同時完成。逾時的欄位建議仍持有名額，直到底層呼叫結束。 */
export class ImportRecognitionTurn {
  private occupied?: Promise<void>;

  private acquire(): (() => void) | undefined {
    if (this.occupied) return;
    let resolve!: () => void;
    this.occupied = new Promise<void>((done) => {
      resolve = done;
    });
    return () => {
      this.occupied = undefined;
      resolve();
    };
  }

  async document(signal: AbortSignal): Promise<(() => void) | undefined> {
    while (!signal.aborted) {
      const release = this.acquire();
      if (release) return release;
      let abort!: () => void;
      const stopped = new Promise<void>((done) => {
        abort = done;
      });
      signal.addEventListener('abort', abort, { once: true });
      try {
        await Promise.race([this.occupied, stopped]);
      } finally {
        signal.removeEventListener('abort', abort);
      }
    }
  }

  async suggestion<T>(run: (turn: SuggestionTurn) => Promise<T>, opening: AbortSignal): Promise<T> {
    const release = this.acquire();
    if (!release) throw new AppException(409, 'IMPORT_RECOGNITION_BUSY', '辨識忙碌，請稍後再試。');
    let settled: Promise<unknown> | undefined;
    try {
      return await withSuggestionDeadline(
        (window) =>
          run({
            ...window,
            holdUntilSettled: (result) => {
              settled = result;
            },
          }),
        () => {
          if (opening.aborted)
            throw new AppException(403, 'IMPORT_NOT_OPEN', 'Import is not open.');
          throw new AppException(400, 'VALIDATION_FAILED', '無法取得可用建議，請手動指定欄位');
        },
        opening,
      );
    } finally {
      if (settled) void settled.then(release, release);
      else release();
    }
  }
}
