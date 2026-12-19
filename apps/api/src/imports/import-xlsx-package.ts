/** 逐項驗證活頁簿的 ZIP 容器與 XML，不解壓到磁碟。 */
import { posix } from 'node:path';
import { TextDecoder } from 'node:util';
import { crc32 } from 'node:zlib';
import { SaxesParser, type SaxesTagNS } from 'saxes';
import { fromBufferPromise, type Entry, type ZipFile } from 'yauzl';
import { MAX_IMPORT_BYTES } from './import-staging.types';
import { ImportTableError } from './import-table-reader';

export const MAX_XLSX_PARTS = 512;
export const MAX_XLSX_EXPANDED_BYTES = 64 * 1024 * 1024;
const MAX_XML_DEPTH = 64;
const zipEndSignature = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
const contentTypeNs = 'http://schemas.openxmlformats.org/package/2006/content-types';
const relationshipsNs = 'http://schemas.openxmlformats.org/package/2006/relationships';
const officeRelationshipNs = [
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
  'http://purl.oclc.org/ooxml/officeDocument/relationships',
];
const workbookTypes = new Set([
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml',
]);
const blockedPart =
  /(?:^|[/.-])(?:vba[^/]*|externalLinks?|macroSheets?|intlMacroSheets?|connections|queryTables?)(?:[/.-]|$)/i;
const blockedType = /macro|vba|externallink|connections|querytable/i;

export const spreadsheetNamespaces = new Set([
  'http://schemas.openxmlformats.org/spreadsheetml/2006/main',
  'http://purl.oclc.org/ooxml/spreadsheetml/main',
]);

export function invalidWorkbook(): never {
  throw new ImportTableError('TABLE_STRUCTURE');
}

export interface XlsxXmlVisitor {
  open?(tag: SaxesTagNS, path: readonly SaxesTagNS[]): void;
  close?(tag: SaxesTagNS, path: readonly SaxesTagNS[]): void;
  text?(text: string): void;
}

export function attr(tag: SaxesTagNS, name: string): string | undefined {
  return tag.attributes[name]?.value;
}

export function relationshipId(tag: SaxesTagNS): string | undefined {
  return Object.values(tag.attributes).find(
    ({ local, uri }) => local === 'id' && officeRelationshipNs.includes(uri),
  )?.value;
}

export function matchesPath(path: readonly SaxesTagNS[], ...names: string[]): boolean {
  return (
    path.length === names.length &&
    names.every((name, index) => {
      const tag = path[index]!;
      return tag.local === name && tag.uri === path[0]?.uri;
    })
  );
}

function verifyPath(name: string): void {
  if (
    /[\p{Cc}\\:#?]/u.test(name) ||
    name.startsWith('/') ||
    name.split('/').some((item) => item === '' || item === '.' || item === '..') ||
    blockedPart.test(name)
  )
    invalidWorkbook();
}

function absolutePart(target: string, owner?: string): string {
  const decoded = decodeURI(target);
  if (!decoded || decoded.startsWith('//') || /[:\\?#%]/.test(decoded)) invalidWorkbook();
  const name = decoded.startsWith('/')
    ? posix.normalize(decoded.slice(1))
    : posix.normalize(posix.join(owner ? posix.dirname(owner) : '', decoded));
  verifyPath(name);
  return name;
}

function xmlParser(visitor?: XlsxXmlVisitor): SaxesParser<{ xmlns: true }> {
  const parser = new SaxesParser({ xmlns: true });
  const path: SaxesTagNS[] = [];
  parser.on('error', invalidWorkbook);
  parser.on('doctype', invalidWorkbook);
  parser.on('processinginstruction', invalidWorkbook);
  parser.on('opentag', (tag) => {
    if (path.length >= MAX_XML_DEPTH) throw new ImportTableError('TABLE_LIMIT');
    if (
      spreadsheetNamespaces.has(tag.uri) &&
      /^(?:externalReferences?|ddeLink|oleLink)$/.test(tag.local)
    )
      invalidWorkbook();
    path.push(tag);
    visitor?.open?.(tag, path);
  });
  parser.on('closetag', (tag) => {
    visitor?.close?.(tag, path);
    path.pop();
  });
  parser.on('text', (value) => visitor?.text?.(value));
  parser.on('cdata', (value) => visitor?.text?.(value));
  return parser;
}

/** 核對 ZIP 目錄實際範圍，避免縮小宣告筆數後藏入額外項目。 */
function directoryLayout(buffer: Buffer): { start: number; bytes: number } {
  const end = buffer.lastIndexOf(zipEndSignature, buffer.length - 22);
  if (
    end < Math.max(0, buffer.length - 65_557) ||
    buffer.readUInt16LE(end + 20) !== buffer.length - end - 22
  )
    invalidWorkbook();
  const locator = end - 20;
  if (locator >= 0 && buffer.readUInt32LE(locator) === 0x07064b50) {
    const record = Number(buffer.readBigUInt64LE(locator + 8));
    if (
      record > locator - 56 ||
      buffer.readUInt32LE(record) !== 0x06064b50 ||
      buffer.readBigUInt64LE(record + 4) !== BigInt(locator - record - 12)
    )
      invalidWorkbook();
    const start = buffer.readBigUInt64LE(record + 48);
    const bytes = buffer.readBigUInt64LE(record + 40);
    if (start + bytes !== BigInt(record)) invalidWorkbook();
    return { start: Number(start), bytes: Number(bytes) };
  }
  const start = buffer.readUInt32LE(end + 16);
  const bytes = buffer.readUInt32LE(end + 12);
  if (start + bytes !== end) invalidWorkbook();
  return { start, bytes };
}

interface XlsxRelationship {
  kind: string;
  part: string;
}

/** 只耗用一次每個項目的解壓資料。壓縮目錄宣告的大小無法抵銷實測用量。 */
export class XlsxPackage {
  private readonly entries = new Map<string, Entry>();
  private readonly visited = new Set<string>();
  private readonly defaults = new Map<string, string>();
  private readonly overrides = new Map<string, string>();
  private expandedBytes = 0;

  private constructor(
    private readonly zip: ZipFile,
    private readonly directory: { start: number; bytes: number },
    private readonly signal?: AbortSignal,
  ) {}

  static async read<T>(
    bytes: Uint8Array,
    run: (book: XlsxPackage) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    if (bytes.byteLength > MAX_IMPORT_BYTES) throw new ImportTableError('TABLE_LIMIT');
    const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (buffer.length < 4 || buffer.readUInt32LE() !== 0x04034b50) invalidWorkbook();
    let zip: ZipFile | undefined;
    try {
      const directory = directoryLayout(buffer);
      zip = await fromBufferPromise(buffer, { autoClose: false, strictFileNames: true });
      const book = new XlsxPackage(zip, directory, signal);
      await book.catalog();
      await book.contentTypes();
      const result = await run(book);
      await book.finish();
      return result;
    } catch (error) {
      if (error instanceof ImportTableError || signal?.aborted) throw error;
      return invalidWorkbook();
    } finally {
      zip?.close();
    }
  }

  private async catalog(): Promise<void> {
    if (this.zip.entryCount > MAX_XLSX_PARTS) throw new ImportTableError('TABLE_LIMIT');
    const names = new Set<string>();
    let bytes = 0;
    for await (const entry of this.zip.eachEntry()) {
      this.signal?.throwIfAborted();
      if (names.size >= MAX_XLSX_PARTS) throw new ImportTableError('TABLE_LIMIT');
      const name = entry.fileName;
      const directory = name.endsWith('/');
      verifyPath(directory ? name.slice(0, -1) : name);
      if (
        names.has(name.toLowerCase()) ||
        !entry.canDecodeFileData() ||
        (entry.generalPurposeBitFlag & 0x2040) !== 0
      )
        invalidWorkbook();
      bytes += 46 + entry.fileNameLength + entry.extraFieldLength + entry.fileCommentLength;
      names.add(name.toLowerCase());
      this.entries.set(name, entry);
    }
    if (names.size !== this.zip.entryCount || bytes !== this.directory.bytes) invalidWorkbook();
  }

  private async contentTypes(): Promise<void> {
    await this.xml('[Content_Types].xml', {
      open: (tag, path) => {
        if (tag.uri !== contentTypeNs) invalidWorkbook();
        if (path.length === 1 && tag.local === 'Types') return;
        if (path.length !== 2) invalidWorkbook();
        const type = attr(tag, 'ContentType');
        if (!type || blockedType.test(type)) invalidWorkbook();
        if (tag.local === 'Default') {
          const extension = attr(tag, 'Extension')?.toLowerCase();
          if (!extension || this.defaults.has(extension)) invalidWorkbook();
          this.defaults.set(extension, type);
        } else if (tag.local === 'Override') {
          const target = attr(tag, 'PartName');
          if (!target?.startsWith('/')) invalidWorkbook();
          const name = absolutePart(target);
          if (this.overrides.has(name)) invalidWorkbook();
          this.overrides.set(name, type);
        } else invalidWorkbook();
      },
    });
  }

  private type(part: string): string {
    return (
      this.overrides.get(part) ??
      this.defaults.get(posix.extname(part).slice(1).toLowerCase()) ??
      ''
    );
  }

  async workbookPart(): Promise<string> {
    const relationships = await this.relationships();
    const roots = [...relationships.values()].filter(({ kind }) => kind === 'officeDocument');
    const part = roots[0]?.part;
    if (roots.length !== 1 || !part || !workbookTypes.has(this.type(part))) invalidWorkbook();
    return part;
  }

  async relationships(owner?: string): Promise<Map<string, XlsxRelationship>> {
    const part = owner
      ? posix.join(posix.dirname(owner), '_rels', posix.basename(owner) + '.rels')
      : '_rels/.rels';
    const items = new Map<string, XlsxRelationship>();
    await this.xml(part, this.relationshipVisitor(items, owner));
    return items;
  }

  private relationshipVisitor(
    items?: Map<string, XlsxRelationship>,
    owner?: string,
  ): XlsxXmlVisitor {
    return {
      open: (tag, path) => {
        if (tag.uri !== relationshipsNs) invalidWorkbook();
        if (path.length === 1 && tag.local === 'Relationships') return;
        if (!matchesPath(path, 'Relationships', 'Relationship')) invalidWorkbook();
        const id = attr(tag, 'Id');
        const type = attr(tag, 'Type');
        const target = attr(tag, 'Target');
        const mode = attr(tag, 'TargetMode');
        if (!id || !type || !target || blockedType.test(type) || (mode && mode !== 'Internal'))
          invalidWorkbook();
        const kind = type.slice(type.lastIndexOf('/') + 1);
        const absolute = absolutePart(target, owner);
        if (items) {
          if (items.has(id) || !this.entries.has(absolute)) invalidWorkbook();
          items.set(id, {
            part: absolute,
            kind: officeRelationshipNs.some((prefix) => type === prefix + '/' + kind) ? kind : '',
          });
        }
      },
    };
  }

  async xml(part: string, visitor?: XlsxXmlVisitor): Promise<void> {
    const parser = xmlParser(visitor);
    // OPC 接受 UTF-8 與 UTF-16。用檔頭辨識，解碼時拒絕無效位元組。
    let decoder: TextDecoder | undefined;
    let initial = Buffer.alloc(0);
    const write = (chunk: Buffer): void => {
      if (!decoder) {
        initial = Buffer.concat([initial, chunk]);
        if (initial.length < 4) return;
        decoder = new TextDecoder(
          initial[0] === 0xff && initial[1] === 0xfe
            ? 'utf-16le'
            : initial[0] === 0xfe && initial[1] === 0xff
              ? 'utf-16be'
              : 'utf-8',
          { fatal: true },
        );
        chunk = initial;
        initial = Buffer.alloc(0);
      }
      parser.write(decoder.decode(chunk, { stream: true }));
    };
    await this.stream(part, write);
    parser.write(decoder?.decode() ?? new TextDecoder('utf-8', { fatal: true }).decode(initial));
    parser.close();
  }

  private async stream(part: string, consume?: (chunk: Buffer) => void): Promise<void> {
    const entry = this.entries.get(part);
    if (!entry || this.visited.has(part)) invalidWorkbook();
    this.visited.add(part);
    const local = await this.zip.readLocalFileHeaderPromise(entry);
    if (
      local.generalPurposeBitFlag !== entry.generalPurposeBitFlag ||
      local.compressionMethod !== entry.compressionMethod ||
      !local.fileName.equals(entry.fileNameRaw) ||
      local.fileDataStart + entry.compressedSize > this.directory.start
    )
      invalidWorkbook();
    if (
      (entry.generalPurposeBitFlag & 8) === 0 &&
      (local.crc32 !== entry.crc32 ||
        (local.compressedSize !== 0xffffffff && local.compressedSize !== entry.compressedSize) ||
        (local.uncompressedSize !== 0xffffffff &&
          local.uncompressedSize !== entry.uncompressedSize))
    )
      invalidWorkbook();
    const stream = await this.zip.openReadStreamPromise(entry);
    let checksum = 0;
    let size = 0;
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      this.signal?.throwIfAborted();
      size += chunk.byteLength;
      this.expandedBytes += chunk.byteLength;
      if (this.expandedBytes > MAX_XLSX_EXPANDED_BYTES) throw new ImportTableError('TABLE_LIMIT');
      checksum = crc32(chunk, checksum);
      consume?.(chunk);
    }
    if (size !== entry.uncompressedSize || checksum !== entry.crc32) invalidWorkbook();
  }

  private async finish(): Promise<void> {
    for (const part of this.entries.keys()) {
      if (this.visited.has(part)) continue;
      if (part.toLowerCase().endsWith('.rels')) {
        const directory = posix.dirname(posix.dirname(part));
        const owner = posix.join(directory, posix.basename(part).slice(0, -5));
        await this.xml(part, this.relationshipVisitor(undefined, owner));
      } else if (/\.(?:xml|vml)$/i.test(part) || /[+/]xml$/i.test(this.type(part))) {
        await this.xml(part);
      } else {
        await this.stream(part);
      }
    }
  }
}
