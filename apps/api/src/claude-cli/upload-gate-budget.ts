/** API 在開立額度前，用同一組序列化輸入計算上限。 */
import { isPositiveInteger, MAX_GRANT_BYTES } from './upload-gate-protocol';

export interface SerializedModelInput {
  /** 交給模型程式的完整輸入，含結尾換行。 */
  input: string;
  systemPrompt: string;
  /** 與 --json-schema 相同的 JSON 字串。 */
  jsonSchema: string;
}

export function modelInputBytes({ input, systemPrompt, jsonSchema }: SerializedModelInput): number {
  return Buffer.byteLength(input) + Buffer.byteLength(systemPrompt) + Buffer.byteLength(jsonSchema);
}

export function documentUploadLimit(input: SerializedModelInput, imageBase64Chars: number): number {
  const bytes = modelInputBytes(input);
  const limit = Math.ceil(((bytes + 32 * 1024) * 5) / 4);
  if (
    !isPositiveInteger(imageBase64Chars) ||
    imageBase64Chars > bytes ||
    limit > MAX_GRANT_BYTES ||
    limit > Math.floor((imageBase64Chars * 17) / 10)
  )
    throw new Error('UPLOAD_GATE_BUDGET');
  return limit;
}

export function tableSuggestionUploadLimit(copy: string): number {
  const bytes = Buffer.byteLength(copy);
  if (bytes === 0 || bytes > 4096) throw new Error('UPLOAD_GATE_BUDGET');
  // 4,096 位元組副本實測首次送出用 15,605 位元組。
  // 63 位元組副本重送一次就用 18,082 位元組，再加一份約需 7,273 位元組。
  return 24 * 1024;
}
