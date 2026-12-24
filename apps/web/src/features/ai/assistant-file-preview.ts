/** 讀取送出前的本機附件。文字預覽有固定的位元組及列數上限。 */
const MAX_TEXT_BYTES = 16 * 1024;
const MAX_CSV_ROWS = 8;
const MAX_JSON_LINES = 12;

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

export function readImage(file: File, signal: AbortSignal): Promise<string> {
  const extension = file.name.split('.').at(-1)?.toLowerCase() ?? '';
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const reader = fileReader(signal);
    reader.onload = () => {
      if (typeof reader.result === 'string') resolve(reader.result);
      else reject(new Error('無法預覽'));
    };
    reader.onerror = reader.onabort = () => reject(new Error('無法預覽'));
    reader.readAsDataURL(file.slice(0, file.size, imageTypes[extension]));
  });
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
