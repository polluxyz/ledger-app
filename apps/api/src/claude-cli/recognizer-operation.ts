/** 辨識服務的固定請求。服務只認得這份定義，不解讀提示內容。 */
import type { ClaudeCliContent } from './claude-cli.types';

export interface RecognizerOperation<Input, Output> {
  readonly systemPrompt: string;
  readonly jsonSchema: Record<string, unknown>;
  readonly maxOutputTokens: number;
  toContent(input: Input): ClaudeCliContent[];
  /** 格式不符時回傳 undefined。錯誤訊息可能帶有辨識內容，所以不拋出。 */
  parse(structured: unknown, input: Input): Output | undefined;
}

/** 文件辨識只交付頁碼與已確認的 PNG。 */
export interface DocumentRecognitionInput {
  readonly pages: readonly { readonly page: number; readonly png: Buffer }[];
}

/** 欄位建議只交付表頭與遮蔽後的樣本。 */
export interface TableSuggestionInput {
  readonly copy: string;
}
