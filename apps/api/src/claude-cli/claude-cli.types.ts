/** 監督核心只認得 CLI 的內容區塊、界線與固定結果。 */
export interface ClaudeCliInput {
  executable: string;
  model: string;
  effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  systemPrompt: string;
  jsonSchema: Record<string, unknown>;
  content: readonly ClaudeCliContent[];
  /** 從上游收到請求時起算的 Unix 毫秒期限。 */
  deadlineAtMs: number;
  maxOutputBytes: number;
  maxOutputTokens: number;
  signal: AbortSignal;
  allowedEnv: Readonly<Record<string, string | undefined>>;
  /** 只由持有上傳量限制程式的服務設定。 */
  uploadProxyUrl?: string;
  /** 僅在確認無程序執行，但本次的目錄清理未能確認時提供。 */
  onCleanupRequired?: (recover: () => Promise<boolean>) => void;
}

export type ClaudeCliContent =
  | { type: 'text'; text: string }
  | {
      type: 'image';
      source: {
        type: 'base64';
        media_type: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
        data: string;
      };
    };

export const claudeCliFailures = [
  'refusal',
  'truncated',
  'subscription_limit',
  'auth_failed',
  'not_subscription',
  'timeout',
  'aborted',
  'output_too_large',
  'invalid_output',
  'model_mismatch',
  'extra_usage',
  'process_failed',
  'termination_unconfirmed',
  'cleanup_failed',
] as const;

export type ClaudeCliFailure = (typeof claudeCliFailures)[number];

export interface ClaudeCliUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
}

export type ClaudeCliResult = {
  usage: ClaudeCliUsage;
  durationMs: number;
} & ({ kind: 'success'; structuredOutput: unknown } | { kind: ClaudeCliFailure });
