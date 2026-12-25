/**
 * 呼叫語言模型的介面（4a 決策 247）。
 *
 * `AiService` 只認得這個介面，不知道背後是 GLM、假 provider 還是測試的 stub。
 * 換模型只要多一個實作、在 factory 多一個分支，不動解析與檢查的程式。
 *
 * 這一層只負責「送出去、拿回 JSON」。拿回來的東西一律當成不可信的 `unknown`，
 * 由 `ai-draft-validation.ts` 逐欄檢查。
 */
import type { ClaudeCliFailure } from '../claude-cli/claude-cli.types';

/** 注入用的 token。測試用 `overrideProvider(LLM_PROVIDER)` 換成 stub。 */
export const LLM_PROVIDER = Symbol('LLM_PROVIDER');

export interface LlmRequest {
  /** 指示與清單（帳本、分類、帳戶的代號）。清單標成資料，不是指令。 */
  system: string;
  /** 使用者的句子。只放這裡，不拼進 system。 */
  user: string;
  /** 要求模型回傳的 JSON 結構（`ai-wire-format.ts` 的 `AI_WIRE_JSON_SCHEMA`）。 */
  schema: Record<string, unknown>;
  /** 輸出 token 上限（額度決策 293）。由 `AI_QUOTA_LIMITS` 決定，provider 照實帶給模型。 */
  maxOutputTokens: number;
  /**
   * 本次清單的代號（`L1`、`C1`、`A1`…），順序同 `system` 裡的清單。
   *
   * 只有 `vertex-anthropic` 用來產生結構化輸出的 enum，其他 provider 忽略（Haiku 決策 398 (c)）。
   * enum 不是授權：模型回的代號照舊由 `validateAiDrafts` 逐筆驗（決策 398 (f)）。
   *
   * 為什麼是選填：`AiService` 一律會帶。設成必填會逼既有 provider 的單元測試改內容，
   * 而 plan 要求那些測試原封不動，用來證明抽共用傳輸沒改行為。沒帶時當成空清單，
   * enum 只剩 `null`（與 `"?"`），模型選不到任何代號，不會放寬任何限制。
   */
  codes?: { ledgers: string[]; categories: string[]; accounts: string[] };
}

export interface LlmUsage {
  promptTokens: number;
  completionTokens: number;
  /**
   * 思考 token（`completion_tokens_details.reasoning_tokens`，Vertex 決策 344 (f)）。
   * 只給日誌用；額度只看上面兩個欄位。provider 沒回這個欄位就不帶。
   */
  reasoningTokens?: number;
}

/**
 * provider 內部 3 段耗時（Vertex 決策 341 (g)），從呼叫 `complete` 起算，單位毫秒。
 * 只用來判斷長尾出在哪一段，只進日誌。沒走到的段不帶，日誌記 `unknown`。
 */
export interface LlmTimings {
  /** 拿到 access token 的時間點（GLM 用固定金鑰，也算這一段）。 */
  tokenMs?: number;
  /** 收到回應標頭的時間點。 */
  headersMs?: number;
  /** 讀完回應 body 的時間點。 */
  bodyMs?: number;
}

export interface LlmResponse {
  /** 模型回的 JSON，已經 parse 過。`null`＝回的不是 JSON（當成看不懂，決策 246）。 */
  content: unknown;
  /** 只放驗證過的非負安全整數；不合格就不帶（額度決策 298 (c)）。 */
  usage?: LlmUsage;
  /**
   * 模型因為輸出上限被截斷（GLM 的 `finish_reason === 'length'`）。即使 content 是完整的
   * JSON 也算截斷。`false` 只代表沒有截斷訊號，不保證內容完整。
   */
  truncated: boolean;
  /**
   * 模型拒答（Haiku 決策 400）。此時 `content` 一定是 `null`，用量照記。
   * 拒答的文字與 `stop_details` 的類別不放進來，避免進日誌或回前端。
   */
  refused?: true;
  timings?: LlmTimings;
}

/**
 * provider 的身分，給額度與日誌用（不含金鑰）。`configured: false` 時 `complete` 一定丟
 * `AI_NOT_CONFIGURED`，所以扣額度之前就能先擋下，不浪費次數。
 */
export interface LlmProviderDescriptor {
  configured: boolean;
  provider: string;
  model: string | null;
}

export interface LLMProvider {
  readonly descriptor: LlmProviderDescriptor;
  readonly claudeText?: {
    allows(userId: string): boolean;
    acquire(context: LlmRequestContext): Promise<LlmReservation | undefined>;
  };
  complete(request: LlmRequest, context?: LlmRequestContext): Promise<LlmResponse>;
}

export interface LlmRequestContext {
  deadlineAtMs: number;
  signal: AbortSignal;
}

/** 取得後才可扣次數。連線提早消失時， signal 會通知仍在等待的扣次數操作。 */
export interface LlmReservation {
  readonly signal: AbortSignal;
  hasTime(): boolean;
  complete(request: LlmRequest): Promise<LlmResponse>;
  release(): void;
}

/**
 * `auth`：拿不到 access token（Vertex 決策 341 (c)）。`AiService` 直接把 kind 當成日誌的
 * 結果分類，所以不必另外處理。
 */
export type LlmProviderErrorKind =
  | 'http'
  | 'network'
  | 'auth'
  | 'response_lost'
  | Exclude<ClaudeCliFailure, 'refusal' | 'truncated'>;

/**
 * provider 呼叫失敗（HTTP 錯誤、逾時、網路錯誤、拿不到 token）。`AiService` 只把這一種錯誤轉成
 * 503 `AI_UNAVAILABLE`；其他例外照原本的路徑走。
 *
 * 為什麼只帶這幾個數字欄位（決策 252）：錯誤物件會進日誌與例外 filter。句子、模型回應、
 * URL、原始 `cause` 都可能帶使用者的消費內容或金鑰，所以一律不放。
 * `auth` 也一樣：認證套件的例外可能帶金鑰路徑或服務帳戶 email（Vertex 決策 342 (b)）。
 * message 只由 kind、status、durationMs 組成。
 */
export class LlmProviderError extends Error {
  constructor(
    readonly kind: LlmProviderErrorKind,
    readonly status: number | null,
    readonly durationMs: number,
    readonly timings?: LlmTimings,
    readonly usage?: LlmUsage,
  ) {
    super(`LLM provider ${kind} error (status ${status ?? 'none'}, ${durationMs}ms)`);
    this.name = 'LlmProviderError';
  }
}
