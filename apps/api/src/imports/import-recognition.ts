/** 文件辨識與欄位建議共用模型、失敗分類及呼叫名額。 */
import { AppException } from '../common/exceptions/app.exception';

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

export interface SuggestionTurn {
  holdUntilSettled(result: Promise<unknown>): void;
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

  suggestion<T>(run: (turn: SuggestionTurn) => Promise<T>): Promise<T> {
    const release = this.acquire();
    if (!release) throw new AppException(409, 'IMPORT_RECOGNITION_BUSY', '辨識忙碌，請稍後再試。');
    let settled: Promise<unknown> | undefined;
    return (async () => {
      try {
        return await run({
          holdUntilSettled: (result) => {
            settled = result;
          },
        });
      } finally {
        if (settled) void settled.then(release, release);
        else release();
      }
    })();
  }
}
