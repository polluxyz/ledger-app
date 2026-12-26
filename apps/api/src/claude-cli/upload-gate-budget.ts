/**
 * 第 2 份送不完的保證適用於辨識服務驗證過的固定版本及其自動重送。
 * 其他行為一律受總上傳量的硬上限約束。
 */
import { crc32 } from 'node:zlib';
import { isPositiveInteger, MAX_GRANT_BYTES } from './upload-gate-protocol';

const PNG_SIGNATURE = Buffer.from('89504e470d0a1a0a', 'hex');
const PNG_CHUNK_OVERHEAD = 12;
const DOCUMENT_OVERHEAD = 32 * 1024;
const TABLE_COPY_BYTES = 4096;

export interface SerializedModelInput {
  /** 交給模型程式的完整輸入，含結尾換行。 */
  input: string;
  systemPrompt: string;
  /** 與 --json-schema 相同的 JSON 字串。 */
  jsonSchema: string;
}

export function modelInputBytes({ input, systemPrompt, jsonSchema }: SerializedModelInput): number {
  return (
    Buffer.byteLength(input) +
    Buffer.byteLength(JSON.stringify(systemPrompt)) +
    Buffer.byteLength(JSON.stringify(jsonSchema))
  );
}

export function documentUploadLimit(input: SerializedModelInput, imageBase64Chars: number): number {
  const bytes = modelInputBytes(input);
  const limit = Math.ceil(((bytes + DOCUMENT_OVERHEAD) * 5) / 4);
  if (
    !isPositiveInteger(imageBase64Chars) ||
    imageBase64Chars > bytes ||
    limit > MAX_GRANT_BYTES ||
    limit > Math.floor((imageBase64Chars * 17) / 10)
  )
    throw new Error('UPLOAD_GATE_BUDGET');
  return limit;
}

/** 頁圖由匯入解碼程序產生，辨識服務會再完整解碼。這裡只檢查 PNG 結構與 CRC。 */
function pngEndOffset(png: Buffer): number {
  const invalid = () => new Error('UPLOAD_GATE_PNG');
  if (!png.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) throw invalid();

  let imageBytes = 0;
  let imageStarted = false;
  let passedImage = false;
  for (let offset = PNG_SIGNATURE.length; offset <= png.length - PNG_CHUNK_OVERHEAD;) {
    const size = png.readUInt32BE(offset);
    const payload = offset + 8;
    const checksum = payload + size;
    const next = checksum + 4;
    if (size > 0x7fffffff || next > png.length) throw invalid();

    const kind = png.toString('latin1', offset + 4, payload);
    if (!/^[A-Za-z]{2}[A-Z][A-Za-z]$/.test(kind)) throw invalid();
    if (png.readUInt32BE(checksum) !== crc32(png.subarray(offset + 4, checksum))) throw invalid();

    if (offset === PNG_SIGNATURE.length) {
      if (
        kind !== 'IHDR' ||
        size !== 13 ||
        !isPositiveInteger(png.readInt32BE(payload)) ||
        !isPositiveInteger(png.readInt32BE(payload + 4))
      )
        throw invalid();
    } else if (kind === 'IHDR') {
      throw invalid();
    }
    if (kind === 'IEND') {
      if (size === 0 && next === png.length && imageBytes > 0) return offset;
      throw invalid();
    }
    if (kind === 'IDAT') {
      if (passedImage) throw invalid();
      imageStarted = true;
      imageBytes += size;
    } else if (imageStarted) {
      passedImage = true;
    }
    offset = next;
  }
  throw invalid();
}

function base64Groups(bytes: number): number {
  return Math.ceil(bytes / 3);
}

/** serialize 須產生實際送出的字串，圖片以原始 PNG 的 Base64 表示。 */
export function prepareDocumentUpload<T extends { png: Buffer }>(
  pages: readonly T[],
  serialize: (pages: readonly T[]) => SerializedModelInput,
): { pages: readonly T[]; serialized: SerializedModelInput; limitBytes: number } {
  const last = pages.at(-1);
  if (!last) throw new Error('UPLOAD_GATE_PNG');
  let groups = 0;
  let endOffset = 0;
  for (const { png } of pages) {
    endOffset = pngEndOffset(png);
    groups += base64Groups(png.length);
  }

  const serialized = serialize(pages);
  const fixedBytes = modelInputBytes(serialized) - 4 * groups;
  if (fixedBytes < 0) throw new Error('UPLOAD_GATE_BUDGET');
  // 以每組 4 字元計算，公式成立時 floor(9 × 組數 / 5) 至少等於固定開銷的額度。
  const fixedBudget = Math.ceil(((fixedBytes + DOCUMENT_OVERHEAD) * 5) / 4);
  const neededGroups = Math.ceil((5 * fixedBudget) / 9);
  if (groups >= neededGroups)
    return { pages, serialized, limitBytes: documentUploadLimit(serialized, 4 * groups) };
  if (fixedBudget + 5 * neededGroups > MAX_GRANT_BYTES) throw new Error('UPLOAD_GATE_BUDGET');

  const lastTargetGroups = base64Groups(last.png.length) + neededGroups - groups;
  const targetBytes = 3 * (lastTargetGroups - 1) + 1;
  // 先納入區塊的固定開銷，再填剛好能跨過 Base64 門檻的零值。
  const chunk = Buffer.alloc(Math.max(PNG_CHUNK_OVERHEAD, targetBytes - last.png.length));
  chunk.writeUInt32BE(chunk.length - PNG_CHUNK_OVERHEAD);
  chunk.write('paDd', 4, 'ascii');
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  const fixedLast = {
    ...last,
    png: Buffer.concat([last.png.subarray(0, endOffset), chunk, last.png.subarray(endOffset)]),
  };
  const padded = [...pages.slice(0, -1), fixedLast];
  const updated = serialize(padded);
  const updatedGroups = groups - base64Groups(last.png.length) + base64Groups(fixedLast.png.length);
  return {
    pages: padded,
    serialized: updated,
    limitBytes: documentUploadLimit(updated, 4 * updatedGroups),
  };
}

export function padTableSuggestionCopy(copy: string): string {
  const bytes = Buffer.byteLength(copy);
  if (bytes === 0 || bytes > TABLE_COPY_BYTES) throw new Error('UPLOAD_GATE_BUDGET');
  return copy + ' '.repeat(TABLE_COPY_BYTES - bytes);
}

export function tableSuggestionUploadLimit(paddedCopy: string): number {
  if (Buffer.byteLength(paddedCopy) !== TABLE_COPY_BYTES) throw new Error('UPLOAD_GATE_BUDGET');
  // 最長首次扣 15,759 位元組。最短兩份光 HTTP 內容合計就有 20,510 位元組。
  return 18 * 1024;
}
