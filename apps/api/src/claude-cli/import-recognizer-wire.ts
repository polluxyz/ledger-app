/** 限制連線上的輸入與輸出。文字記帳使用自己的格式。 */
import { z } from 'zod';
import { MAX_OUTPUT } from '../imports/import-decode';
import type { ImportPage } from '../imports/import-staging.types';
import { claudeCliFailures } from './claude-cli.types';

export const recognizerVersion = 1;
export const recognizerTimeoutMs = 300_000;
export const recognizerReplyMarginMs = 100;
export const recognizerPngBytes = MAX_OUTPUT;
export const recognizerCopyBytes = 4_096;
export const recognizerResponseBytes = 256 * 1024;
const maxBase64Bytes = 4 * Math.ceil(recognizerPngBytes / 3);
export const recognizerRequestBytes = maxBase64Bytes + 1_024;

export const recognizerFailures = [
  ...claudeCliFailures,
  'version_mismatch',
  'credential_failed',
  'invalid_request',
  'upload_failed',
  'not_configured',
] as const;
export type RecognizerFailure = (typeof recognizerFailures)[number];
export const stopsRecognition: ReadonlySet<RecognizerFailure> = new Set([
  'extra_usage',
  'not_subscription',
  'version_mismatch',
  'model_mismatch',
]);

export const openingSchema = z.strictObject({
  version: z.literal(recognizerVersion),
  deadlineAtMs: z.int().positive(),
});
export const readySchema = z.strictObject({
  kind: z.literal('READY'),
});
export const failureSchema = z.strictObject({
  kind: z.literal('error'),
  code: z.enum(recognizerFailures),
});

const positive = z.int().positive();
const documentRequest = z.strictObject({
  kind: z.literal('document'),
  sourceType: z.enum(['PDF', 'IMAGE']),
  pages: z
    .array(z.strictObject({ page: positive, png: z.string().min(1).max(maxBase64Bytes) }))
    .min(1)
    .max(4),
});
export const recognizerRequestSchema = z.discriminatedUnion('kind', [
  documentRequest,
  z.strictObject({
    kind: z.literal('tableSuggestion'),
    copy: z
      .string()
      .min(1)
      .refine((copy) => Buffer.byteLength(copy) <= recognizerCopyBytes),
  }),
]);

const position = z.union([
  z.strictObject({ page: positive, row: positive }),
  z.strictObject({
    page: positive,
    region: z.strictObject({
      x: z.int().nonnegative(),
      y: z.int().nonnegative(),
      width: positive,
      height: positive,
    }),
  }),
]);
const money = {
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .optional(),
  amountMinor: z
    .string()
    .regex(/^-?\d+$/)
    .optional(),
  minorUnitDigits: z.int().nonnegative().optional(),
};
const sourceRow = z
  .strictObject({
    ordinal: positive,
    reference: z.string(),
    description: z.string().optional(),
    positions: z.array(position).min(1),
    disposition: z.string(),
    continuationDirection: z.enum(['IN', 'OUT']).optional(),
    ...money,
  })
  // 只有跨批接續需要方向。其他來源列維持原本的嚴格格式。
  .refine((row) => row.continuationDirection === undefined || row.disposition === 'continuation');
const date = z.iso.date().optional();
const draft = z.strictObject({
  rowOrdinals: z.array(positive).min(1),
  issueCodes: z.array(z.string()),
  date,
  purchaseDate: date,
  postingDate: date,
  dateBasis: z.enum(['PURCHASE', 'POSTING']).optional(),
  ...money,
});
export const documentReplySchema = z.strictObject({
  kind: z.literal('document'),
  pages: z
    .array(
      z.strictObject({
        page: positive,
        rows: z.array(sourceRow),
        drafts: z.array(draft).optional(),
      }),
    )
    .max(4),
});
export const suggestionReplySchema = z.strictObject({
  kind: z.literal('tableSuggestion'),
  suggestion: z
    .string()
    .min(1)
    .refine((value) => Buffer.byteLength(value) <= recognizerCopyBytes),
});

export function pagesMatch(
  pages: readonly ImportPage[],
  requested: readonly { page: number }[],
): boolean {
  return (
    pages.length === requested.length &&
    pages.every((page, index) => page.page === requested[index]?.page)
  );
}

/** 先限制原始位元組，再解碼並保留同一批多送的資料供呼叫端拒絕。 */
export class RecognizerFrame {
  private buffer: Buffer = Buffer.alloc(0);
  private bytes = 0;
  private done = false;

  constructor(private readonly maxBytes: number) {}

  push(chunk: Buffer): { value: unknown; trailingBytes: number } | undefined {
    if (this.done) throw new Error('invalid_frame');
    const newline = chunk.indexOf(10);
    const part = newline < 0 ? chunk : chunk.subarray(0, newline);
    const length = this.bytes + part.length;
    if (length > this.maxBytes) throw new RecognizerFrameTooLarge();
    if (length > this.buffer.length) {
      // 固定上限內擴充，避免每個短片段都各自保留一個 Buffer。
      const next = Buffer.allocUnsafe(
        Math.min(this.maxBytes, Math.max(256, length, this.buffer.length * 2)),
      );
      this.buffer.copy(next, 0, 0, this.bytes);
      this.buffer = next;
    }
    part.copy(this.buffer, this.bytes);
    this.bytes = length;
    if (newline < 0) return undefined;
    this.done = true;
    const bytes = this.buffer.subarray(0, this.bytes);
    this.buffer = Buffer.alloc(0);
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    return { value, trailingBytes: chunk.length - newline - 1 };
  }
}

export class RecognizerFrameTooLarge extends Error {
  constructor() {
    super('frame_too_large');
  }
}

export function encodeRecognizerFrame(value: unknown): string {
  return JSON.stringify(value) + '\n';
}
