// 建立測試標記，並在固定大小的視窗內逐位元組搜尋。
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open, readFile } from 'node:fs/promises';

const WIDTH = 24;
const BLOCK = 4096;
const FACTOR = 257;
const FIRST_FACTOR = Array.from({ length: WIDTH - 1 }).reduce(
  (factor) => Math.imul(factor, FACTOR),
  1,
);
const LIMIT = 262_144;
const TYPES = 'RBCHJ';
const HEX_SHA = /^[0-9a-f]{64}$/;
export const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

function rolling(bytes) {
  let hash = 0;
  for (const byte of bytes) hash = (Math.imul(hash, FACTOR) + byte) | 0;
  return hash >>> 0;
}

function distinctiveWindow(bytes) {
  const start = Math.floor((bytes.length - WIDTH) / 2);
  if (start < 0) return null;
  if (new Set(bytes.subarray(start, start + WIDTH)).size >= 8) {
    return bytes.subarray(start, start + 48);
  }
  const counts = new Uint16Array(256);
  let distinct = 0;
  for (let end = 0; end < bytes.length; end++) {
    if (end >= WIDTH && --counts[bytes[end - WIDTH]] === 0) distinct--;
    if (counts[bytes[end]]++ === 0) distinct++;
    if (end + 1 >= WIDTH && distinct >= 8) return bytes.subarray(end + 1 - WIDTH, end + 25);
  }
  return null;
}

export async function fingerprint(controlPath, inputs, write) {
  const controls = await open(controlPath, 'wx', 0o600);
  const seen = new Set();
  let lowVariation = 0;
  async function add(type, bytes) {
    const window = type === 'R' ? bytes : distinctiveWindow(bytes);
    if (!window) {
      lowVariation++;
      return;
    }
    const probe = window.subarray(0, WIDTH);
    const key = rolling(probe).toString(16).padStart(8, '0');
    const line = `${type} ${key} ${sha(probe)}`;
    if (seen.has(line)) return;
    if (seen.size === LIMIT) throw new Error();
    seen.add(line);
    await controls.writeFile(probe);
    await write(line);
  }
  async function representations(bytes) {
    await add('R', bytes);
    // 略過受前後資料影響的編碼字元，涵蓋原始位元組的 3 種對齊。
    for (let phase = 0; phase < 3; phase++) {
      const start = phase === 0 ? 0 : 3 - phase;
      const end = bytes.length - ((bytes.length - start) % 3);
      const encoded = bytes.subarray(start, end).toString('base64');
      await add('B', Buffer.from(encoded));
      await add('C', Buffer.from(encoded.replaceAll('+', '-').replaceAll('/', '_')));
    }
    const hex = bytes.toString('hex');
    await add('H', Buffer.from(hex));
    await add('H', Buffer.from(hex.toUpperCase()));
  }
  try {
    await write('MARKERS_1');
    for (const [kind, path] of inputs) {
      if (kind === '--text') {
        const handle = await open(path, 'r');
        try {
          const { size } = await handle.stat();
          if (size > BLOCK || size < WIDTH) throw new Error();
          const bytes = await readFile(handle);
          const value = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
          if (bytes.length !== size || !value.trim()) throw new Error();
          // 每一段文字皆可單獨提供；長文字用多個視窗涵蓋換行及跳脫字元。
          for (let offset = 0; offset < bytes.length; offset += WIDTH) {
            const start = Math.min(offset, bytes.length - WIDTH);
            const fragment = bytes.subarray(start, start + 2 * WIDTH);
            if (new Set(fragment.subarray(0, WIDTH)).size >= 8) await representations(fragment);
            else {
              const window = distinctiveWindow(fragment);
              if (window) await representations(window);
              else lowVariation++;
            }
          }
          const escaped = JSON.stringify(value).slice(1, -1);
          for (const text of [
            escaped,
            escaped.replace(
              /[^\x00-\x7f]/g,
              (char) => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'),
            ),
          ]) {
            await add('J', Buffer.from(text));
          }
        } finally {
          await handle.close();
        }
      } else {
        const hash = createHash('sha256');
        let size = 0;
        for await (const block of createReadStream(path, { highWaterMark: BLOCK })) {
          hash.update(block);
          size += block.length;
          let found = false;
          for (let offset = 0; offset < block.length; offset += 1024) {
            const fragment = distinctiveWindow(block.subarray(offset, offset + 1024));
            if (!fragment) continue;
            await representations(fragment);
            found = true;
          }
          // 標記可能橫跨 1 KiB 分段，最後再查整個 4 KiB 區塊。
          if (!found) {
            const fragment = distinctiveWindow(block);
            if (fragment) await representations(fragment);
            else lowVariation++;
          }
        }
        if (size === 0) lowVariation++;
        await write(`F ${size} ${hash.digest('hex')}`);
        for await (const chunk of createReadStream(path)) await controls.writeFile(chunk);
      }
    }
    if (lowVariation) {
      await write(`UNPROVEN LOW_VARIATION=${lowVariation}`);
      return 2;
    }
    if (seen.size === 0) throw new Error();
    await write('CONTROL');
    return 0;
  } finally {
    await controls.close();
  }
}

// 先用滾動摘要篩選，再用 SHA-256 確認。前一塊的尾端保留 23 位元組。
function matcher(index, onMatch) {
  let tail = Buffer.alloc(0);
  return (chunk, search = true) => {
    const bytes = tail.length ? Buffer.concat([tail, chunk]) : chunk;
    let hash = 0;
    for (let end = 0; search && end < bytes.length; end++) {
      if (end >= WIDTH) hash = (hash - Math.imul(bytes[end - WIDTH], FIRST_FACTOR)) | 0;
      hash = (Math.imul(hash, FACTOR) + bytes[end]) | 0;
      if (end + 1 < WIDTH || !index.filter[hash & 0xfffff]) continue;
      const entries = index.windows.get(hash >>> 0);
      if (!entries) continue;
      const digest = sha(bytes.subarray(end + 1 - WIDTH, end + 1));
      if (entries.has(digest)) onMatch(hash >>> 0, digest);
    }
    tail = Buffer.from(bytes.subarray(Math.max(0, bytes.length - WIDTH + 1)));
  };
}

function normalizedJsonMatcher(index, stats) {
  const match = matcher(index, () => stats.matches++);
  let pending = Buffer.alloc(0);
  let changedTail = 0;
  return (chunk, final = false) => {
    let bytes = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    let end = final ? bytes.length : Math.max(0, bytes.length - 5);
    let changed = false;
    if (bytes.includes('\\u')) {
      const original = bytes.toString('latin1');
      const normalized = original.replace(/\\u[0-9a-fA-F]{4}/g, (escape, offset) => {
        if (offset >= end) return escape;
        end = Math.max(end, offset + escape.length);
        const lower = escape.toLowerCase();
        changed ||= lower !== escape;
        return lower;
      });
      if (changed) bytes = Buffer.from(normalized, 'latin1');
    }
    if (end) {
      match(bytes.subarray(0, end), changed || changedTail > 0);
      changedTail = changed ? WIDTH - 1 : Math.max(0, changedTail - end);
    }
    pending = Buffer.from(bytes.subarray(end));
  };
}

export class Input {
  #iterator;
  #pending = Buffer.alloc(0);
  #maxLine;
  constructor(stream, maxLine = 128) {
    this.#iterator = stream[Symbol.asyncIterator]();
    this.#maxLine = maxLine;
  }
  async #fill() {
    if (this.#pending.length) return true;
    const { value, done } = await this.#iterator.next();
    if (!done) this.#pending = value;
    return !done;
  }
  async line() {
    let line = '';
    while (await this.#fill()) {
      const end = this.#pending.indexOf(10);
      if (line.length + (end < 0 ? this.#pending.length : end) > this.#maxLine) throw new Error();
      line += this.#pending.subarray(0, end < 0 ? undefined : end).toString('latin1');
      this.#pending = this.#pending.subarray(end < 0 ? this.#pending.length : end + 1);
      if (end >= 0) return line.replace(/\r$/, '');
    }
    if (line.length) throw new Error();
    return null;
  }
  async bytes(size) {
    const bytes = Buffer.alloc(size);
    let offset = 0;
    while (offset < size && (await this.#fill())) {
      const length = Math.min(size - offset, this.#pending.length);
      this.#pending.copy(bytes, offset, 0, length);
      offset += length;
      this.#pending = this.#pending.subarray(length);
    }
    return offset === size ? bytes : null;
  }
  async *rest() {
    while (await this.#fill()) {
      const chunk = this.#pending;
      this.#pending = Buffer.alloc(0);
      yield chunk;
    }
  }
}

export async function loadMarkers(input) {
  if ((await input.line()) !== 'MARKERS_1') throw new Error();
  const json = { windows: new Map(), filter: new Uint8Array(1 << 20) };
  const index = { windows: new Map(), filter: new Uint8Array(1 << 20), files: new Set(), json };
  const probes = [];
  let line;
  while ((line = await input.line()) !== 'CONTROL') {
    if (line === null || probes.length + index.files.size >= LIMIT) throw new Error();
    const [type, key, digest, extra] = line.split(' ');
    if (
      type === 'F' &&
      /^[1-9][0-9]*$/.test(key) &&
      Number.isSafeInteger(Number(key)) &&
      HEX_SHA.test(digest) &&
      extra === undefined
    ) {
      index.files.add(digest);
      probes.push({ size: Number(key), digest });
      continue;
    }
    if (
      type?.length !== 1 ||
      !TYPES.includes(type) ||
      extra !== undefined ||
      !/^[0-9a-f]{8}$/.test(key) ||
      !HEX_SHA.test(digest)
    )
      throw new Error();
    const hash = Number.parseInt(key, 16);
    if (!index.windows.has(hash)) index.windows.set(hash, new Set());
    index.windows.get(hash).add(digest);
    index.filter[hash & 0xfffff] = 1;
    if (type === 'J') {
      if (!json.windows.has(hash)) json.windows.set(hash, new Set());
      json.windows.get(hash).add(digest);
      json.filter[hash & 0xfffff] = 1;
    }
    probes.push({ hash, digest });
  }
  if (probes.length === 0) throw new Error();
  for (const { hash: expectedHash, digest: expectedDigest, size } of probes) {
    if (size !== undefined) {
      const stats = { matches: 0, scanned: 0 };
      const check = inspectBytes({ ...index, files: new Set([expectedDigest]) }, stats, false);
      for (let remaining = size; remaining > 0;) {
        const chunk = await input.bytes(Math.min(remaining, 64 * 1024));
        if (!chunk) return null;
        check.push(chunk);
        remaining -= chunk.length;
      }
      check.finish();
      if (stats.matches !== 1) return null;
      continue;
    }
    const probe = await input.bytes(WIDTH);
    if (!probe) return null;
    let matches = 0;
    const check = matcher(index, (hash, digest) => {
      if (hash === expectedHash && digest === expectedDigest) matches++;
    });
    check(probe.subarray(0, 7));
    check(probe.subarray(7));
    if (matches !== 1) return null;
  }
  return index;
}

export function inspectBytes(index, stats, scanFragments = true) {
  const hash = index.files.size ? createHash('sha256') : null;
  const match = scanFragments ? matcher(index, () => stats.matches++) : null;
  const json =
    scanFragments && index.json.windows.size ? normalizedJsonMatcher(index.json, stats) : null;
  return {
    push(chunk) {
      hash?.update(chunk);
      match?.(chunk);
      json?.(chunk);
    },
    finish() {
      if (hash && index.files.has(hash.digest('hex'))) stats.matches++;
      json?.(Buffer.alloc(0), true);
      stats.scanned++;
    },
  };
}
