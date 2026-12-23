// 讀取掃描目標及日誌，隔離外部程式的錯誤輸出。
import { spawn } from 'node:child_process';
import { lstat, open, opendir, readlink } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { Duplex, Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createBrotliDecompress, createZstdDecompress } from 'node:zlib';
import { Input, inspectBytes } from './markers.mjs';

export function unproven(stats, reason) {
  stats.unproven++;
  stats.reasons[reason] = (stats.reasons[reason] ?? 0) + 1;
}

export async function command(
  program,
  args,
  consume,
  input,
  { env = process.env, fd, strict = false } = {},
) {
  const child = spawn(program, args, {
    env,
    windowsHide: true,
    stdio: [
      input === undefined ? 'ignore' : 'pipe',
      'pipe',
      strict ? 'pipe' : 'ignore',
      ...(fd === undefined ? [] : [fd]),
    ],
  });
  let warned = false;
  child.stderr?.on('data', () => {
    warned = true;
  });
  const result = new Promise((resolve) => {
    child.once('error', () => resolve(false));
    child.once('close', (code) => resolve(code === 0));
  });
  const send = input === undefined ? Promise.resolve() : pipeline(input, child.stdin);
  try {
    await Promise.all([send, consume(child.stdout)]);
    if (!(await result) || warned) throw new Error();
  } catch {
    child.kill();
    await result;
    throw new Error();
  }
}

function format(bytes) {
  const matches = (prefix) => bytes.subarray(0, prefix.length).equals(prefix);
  const hex = (prefix) => matches(Buffer.from(prefix, 'hex'));
  const text = (prefix) => matches(Buffer.from(prefix));
  if (hex('1f8b')) return 'gzip';
  if (
    hex('28b52ffd') ||
    (bytes[0] >= 0x50 &&
      bytes[0] <= 0x5f &&
      bytes.subarray(1, 4).equals(Buffer.from('2a4d18', 'hex')))
  )
    return 'zstd';
  if (hex('fd377a585a00')) return 'xz';
  if (text('BZh')) return 'bzip2';
  if (text('LPKSHHRH')) return 'journal';
  if (bytes.subarray(257, 262).toString() === 'ustar') return 'tar';
  if (tarChecksum(bytes)) return 'tar';
  if (
    hex('504b0304') ||
    hex('504b0506') ||
    hex('504b0708') ||
    text('PGDMP') ||
    text('Rar!') ||
    text('LZIP') ||
    hex('894c5a4f000d0a1a0a') ||
    hex('377abcaf271c') ||
    hex('04224d18') ||
    hex('1f9d')
  )
    return 'unsupported';
  return 'plain';
}

const TAR_NAME = /\.tar(?:\.|$)|\.(?:tgz|tbz2|txz|tzst|tlz|taz|tbz)(?:\.\d+)?$/i;

function tarChecksum(bytes) {
  if (bytes.length < 512) return false;
  const field = bytes.toString('latin1', 148, 156);
  if (!/^ *[0-7]+[ \0]*$/.test(field)) return false;
  const expected = Number.parseInt(field, 8);
  let unsigned = 0;
  let signed = 0;
  for (let offset = 0; offset < 512; offset++) {
    const byte = offset >= 148 && offset < 156 ? 32 : bytes[offset];
    unsigned += byte;
    signed += byte < 128 ? byte : byte - 256;
  }
  return expected === unsigned || expected === signed;
}

async function sniff(source) {
  const reader = new Input(source);
  const header = [];
  // 第一塊通常已有完整檔頭。串流每次只保留這一塊與短檔頭。
  const rest = reader.rest();
  let size = 0;
  while (size < 512) {
    const { value, done } = await rest.next();
    if (done) break;
    header.push(value);
    size += value.length;
  }
  return {
    size,
    kind: format(Buffer.concat(header, Math.min(size, 512))),
    async *chunks() {
      yield* header;
      yield* rest;
    },
  };
}

export async function scanStream(source, index, stats, path, fd, expected) {
  const { kind: detected, chunks, size: headerSize } = await sniff(source);
  if (!headerSize) {
    if (expected !== undefined && expected !== 0) unproven(stats, 'LENGTH_MISMATCH');
    return 0;
  }
  const extension =
    path &&
    /\.(gz|zst|zstd|xz|bz2|br|journal(?:~)?|zip|7z|rar|lz4|lzma|lz|lzip|lzo|dump)(?:\.\d+)?$/i
      .exec(path)?.[1]
      ?.toLowerCase();
  const kind = detected === 'plain' && extension === 'br' ? 'brotli' : detected;
  const raw = inspectBytes(index, stats);
  let size = 0;
  async function* rawChunks() {
    for await (const chunk of chunks()) {
      size += chunk.length;
      raw.push(chunk);
      yield chunk;
    }
    raw.finish();
  }
  const drain = async (stream) => {
    for await (const chunk of stream) void chunk;
  };
  const decoded = async (stream) => {
    const content = await sniff(stream);
    if (content.kind !== 'plain') unproven(stats, 'NESTED_FORMAT');
    const check = inspectBytes(index, stats);
    for await (const chunk of content.chunks()) check.push(chunk);
    check.finish();
  };
  if (
    kind === 'tar' ||
    kind === 'unsupported' ||
    (path && TAR_NAME.test(basename(path))) ||
    (kind === 'plain' && extension)
  ) {
    unproven(stats, 'UNSUPPORTED_FORMAT');
  }
  const decoders = {
    // Web 串流只接受單一 gzip 成員。第二個成員與其他尾端資料都會報錯。
    gzip: () => Duplex.fromWeb(new DecompressionStream('gzip')),
    zstd: createZstdDecompress,
    brotli: createBrotliDecompress,
  };
  const original = rawChunks();
  // 解壓器先失敗時仍掃完原始輸入，保留容器內可直接讀到的殘留。
  const decoderInput = () =>
    Readable.from({ [Symbol.asyncIterator]: () => ({ next: () => original.next() }) });
  if (decoders[kind]) {
    try {
      const decoder = decoders[kind]();
      await pipeline(decoderInput(), decoder, decoded);
      if ('bytesWritten' in decoder && decoder.bytesWritten !== size)
        unproven(stats, 'UNCONSUMED_BYTES');
    } catch (error) {
      unproven(
        stats,
        error?.code === 'ERR_TRAILING_JUNK_AFTER_STREAM_END' ? 'UNCONSUMED_BYTES' : 'DECODE_FAILED',
      );
    }
  } else if (kind === 'xz' || kind === 'bzip2') {
    try {
      // 解壓器可能在忽略垃圾尾端時仍回傳 0，但會發出診斷訊息。
      await command(kind, ['-dc'], decoded, decoderInput(), { strict: true });
    } catch {
      unproven(stats, 'DECODE_FAILED');
    }
  } else {
    await drain(original);
    if (kind === 'journal') {
      if (fd === undefined) {
        unproven(stats, 'JOURNAL_NEEDS_FILE');
      } else {
        // 子程序只收到原檔的描述子。export 會解開欄位並保留二進位資料。
        const descriptor = '/proc/self/fd/3';
        try {
          await command('journalctl', ['--verify', '--file', descriptor], drain, undefined, { fd });
          await command(
            'journalctl',
            ['--no-pager', '--all', '--output=export', '--file', descriptor],
            async (stream) => {
              const check = inspectBytes(index, stats);
              let exported = 0;
              for await (const chunk of stream) {
                exported += chunk.length;
                check.push(chunk);
              }
              if (!exported) throw new Error();
              check.finish();
            },
            undefined,
            { fd, strict: true },
          );
        } catch {
          unproven(stats, 'JOURNAL_FAILED');
        }
      }
    }
  }
  await drain(original);
  if (expected !== undefined && expected !== size) unproven(stats, 'LENGTH_MISMATCH');
  return size;
}

async function scanEntry(path, index, stats, root) {
  try {
    if (basename(path)) {
      const name = inspectBytes(index, stats);
      name.push(Buffer.from(basename(path)));
      name.finish();
    }
    const metadata = await lstat(path);
    if (metadata.isDirectory()) {
      const directory = await opendir(path);
      let size = 0;
      for await (const entry of directory) {
        size += (await scanEntry(join(path, entry.name), index, stats, false)) ?? 0;
      }
      return size;
    } else if (metadata.isFile() || (root && metadata.isBlockDevice())) {
      const file = await open(path, 'r');
      const stream = file.createReadStream({ autoClose: false });
      try {
        return await scanStream(
          stream,
          index,
          stats,
          path,
          file.fd,
          metadata.isFile() ? metadata.size : undefined,
        );
      } finally {
        stream.destroy();
        await file.close();
      }
    } else if (metadata.isSymbolicLink() && !root) {
      // 只查連結本身；其他目標須納入唯讀掃描範圍。
      const link = inspectBytes(index, stats);
      link.push(await readlink(path, { encoding: 'buffer' }));
      link.finish();
      return 0;
    } else {
      unproven(stats, 'UNSUPPORTED_ENTRY');
    }
  } catch {
    unproven(stats, 'READ_FAILED');
  }
  return null;
}

export async function scanPath(path, index, stats) {
  if ((await scanEntry(path, index, stats, true)) === 0) unproven(stats, 'EMPTY_TARGET');
}
