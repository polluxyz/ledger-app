/** 讀取送出前的本機附件。文字預覽有固定的位元組及列數上限。 */
const MAX_TEXT_BYTES = 16 * 1024;
const MAX_CSV_ROWS = 8;
const MAX_JSON_LINES = 12;
const MAX_IMAGE_BYTES = 16 * 1024 * 1024;
const MAX_IMAGE_PIXELS = 24_000_000;

const imageTypes: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
};

export function attachmentKind(file: File): 'image' | 'pdf' | 'csv' | 'json' | 'excel' {
  const extension = file.name.split('.').at(-1)?.toLowerCase() ?? '';
  if (Object.hasOwn(imageTypes, extension)) return 'image';
  if (extension === 'pdf' || extension === 'csv' || extension === 'json') return extension;
  return 'excel';
}

function fileReader(signal: AbortSignal): FileReader {
  const reader = new FileReader();
  signal.addEventListener('abort', () => reader.abort(), { once: true });
  return reader;
}

export async function readImage(file: File, signal: AbortSignal): Promise<string> {
  if (file.size > MAX_IMAGE_BYTES) throw new Error('無法預覽');
  const extension = file.name.split('.').at(-1)?.toLowerCase() ?? '';
  const bytes = await readBytes(file, file.size, signal);
  const type = imageTypes[extension];
  if (!type) throw new Error('無法預覽');
  const size = imageSize(new DataView(bytes), type);
  if (!size || !size[0] || !size[1] || size[0] * size[1] > MAX_IMAGE_PIXELS)
    throw new Error('無法預覽');
  const chunks: string[] = [];
  const content = new Uint8Array(bytes);
  // 每段使用 3 的倍數，讓 Base64 填補符號只出現在最後一段。
  const chunkSize = 24 * 1024;
  for (let offset = 0; offset < content.length; offset += chunkSize)
    chunks.push(btoa(String.fromCharCode(...content.subarray(offset, offset + chunkSize))));
  const src = `data:${type};base64,${chunks.join('')}`;
  const image = new Image();
  if (typeof image.decode === 'function') {
    const release = () => image.removeAttribute('src');
    signal.addEventListener('abort', release, { once: true });
    try {
      image.src = src;
      await image.decode();
      signal.throwIfAborted();
    } finally {
      release();
      signal.removeEventListener('abort', release);
    }
  }
  return src;
}

/** 先檢查檔頭的像素數，再交給瀏覽器解碼。 */
function imageSize(bytes: DataView, type: string): [number, number] | undefined {
  const length = bytes.byteLength;
  if (type === 'image/png' && length >= 24 && bytes.getUint32(0) === 0x89504e47) {
    if (bytes.getUint32(4) === 0x0d0a1a0a && bytes.getUint32(12) === 0x49484452)
      return [bytes.getUint32(16), bytes.getUint32(20)];
  }
  if (type === 'image/jpeg' && length > 4 && bytes.getUint16(0) === 0xffd8) {
    let offset = 2;
    while (offset + 4 <= length && bytes.getUint8(offset++) === 0xff) {
      while (offset < length && bytes.getUint8(offset) === 0xff) offset++;
      if (offset + 3 > length) break;
      const marker = bytes.getUint8(offset++);
      const segment = bytes.getUint16(offset);
      if (marker === 0xda || marker === 0xd9 || segment < 2 || offset + segment > length) break;
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker) && segment >= 8)
        return [bytes.getUint16(offset + 5), bytes.getUint16(offset + 3)];
      offset += segment;
    }
  }
  if (
    type === 'image/webp' &&
    length >= 30 &&
    bytes.getUint32(0) === 0x52494646 &&
    bytes.getUint32(8) === 0x57454250
  ) {
    const chunk = bytes.getUint32(12);
    if (chunk === 0x56503858)
      return [
        1 + (bytes.getUint32(23, true) & 0xffffff),
        1 + (bytes.getUint32(26, true) & 0xffffff),
      ];
    if (chunk === 0x5650384c && bytes.getUint8(20) === 0x2f) {
      const size = bytes.getUint32(21, true);
      return [1 + (size & 0x3fff), 1 + ((size >>> 14) & 0x3fff)];
    }
    if (chunk === 0x56503820 && (bytes.getUint32(23, true) & 0xffffff) === 0x2a019d)
      return [bytes.getUint16(26, true) & 0x3fff, bytes.getUint16(28, true) & 0x3fff];
  }
  return undefined;
}

type TextPreview = { kind: 'csv'; rows: string[][] } | { kind: 'json'; text: string };

async function readBytes(file: File, size: number, signal: AbortSignal): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const reader = fileReader(signal);
    reader.onload = () => {
      if (reader.result instanceof ArrayBuffer) resolve(reader.result);
      else reject(new Error('無法預覽'));
    };
    reader.onerror = reader.onabort = () => reject(new Error('無法預覽'));
    reader.readAsArrayBuffer(file.slice(0, size));
  });
}

export async function isPdf(file: File, signal: AbortSignal): Promise<boolean> {
  const bytes = await readBytes(file, 5, signal);
  return new TextDecoder().decode(bytes) === '%PDF-';
}

export async function readTextPreview(
  file: File,
  kind: 'csv' | 'json',
  signal: AbortSignal,
): Promise<TextPreview> {
  const bytes = await readBytes(file, MAX_TEXT_BYTES, signal);
  const truncated = file.size > bytes.byteLength;
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: truncated });
  if (!text.trim() || text.includes('\0')) throw new Error('無法預覽');
  if (kind === 'json') {
    if (!truncated) JSON.parse(text);
    return {
      kind,
      text: text
        .split(/\r\n|[\n\r]/)
        .slice(0, MAX_JSON_LINES)
        .join('\n'),
    };
  }
  const rows = csvRows(text, truncated);
  if (!rows.length) throw new Error('無法預覽');
  return { kind, rows };
}

function csvRows(text: string, truncated: boolean): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;

  for (let offset = 0; offset < text.length && rows.length < MAX_CSV_ROWS; offset++) {
    const char = text[offset];
    if (quoted && char === '"' && text[offset + 1] === '"') {
      cell += '"';
      offset++;
    } else if (char === '"' && (quoted || cell === '')) {
      quoted = !quoted;
    } else if (!quoted && char === ',') {
      row.push(cell);
      cell = '';
    } else if (!quoted && (char === '\n' || char === '\r')) {
      rows.push([...row, cell]);
      row = [];
      cell = '';
      if (char === '\r' && text[offset + 1] === '\n') offset++;
    } else {
      cell += char;
    }
  }

  if (!truncated && quoted) throw new Error('無法預覽');
  if (!truncated && rows.length < MAX_CSV_ROWS && (row.length || cell)) rows.push([...row, cell]);
  return rows;
}
