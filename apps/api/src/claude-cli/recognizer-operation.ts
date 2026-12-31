/** 辨識服務的固定請求。服務只認得這份定義，不解讀提示內容。 */
import type { ClaudeCliContent } from './claude-cli.types';

export interface RecognizerOperation<Input, Output> {
  readonly systemPrompt: string;
  /** 文件位置取決於來源類型，表格欄位則使用固定格式。 */
  readonly jsonSchema: Record<string, unknown> | ((input: Input) => Record<string, unknown>);
  readonly maxOutputTokens: number;
  toContent(input: Input): ClaudeCliContent[];
  /** 格式不符時回傳 undefined。錯誤訊息可能帶有辨識內容，所以不拋出。 */
  parse(structured: unknown, input: Input): Output | undefined;
}

/** 文件辨識只交付頁碼與已確認的 PNG。 */
export interface DocumentRecognitionInput {
  /** 決定位置的填法。PDF 用頁內列號，圖片用像素區域。 */
  readonly sourceType: 'PDF' | 'IMAGE';
  readonly pages: readonly { readonly page: number; readonly png: Buffer }[];
}

/** 欄位建議只交付表頭與遮蔽後的樣本。 */
export interface TableSuggestionInput {
  readonly copy: string;
}
