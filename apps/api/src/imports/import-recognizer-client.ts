/** 名額與單次辨識共用一條連線。只採用限量、完整且通過驗證的回應。 */
import { createConnection } from 'node:net';
import { hasUnsafeRecognizerDebug } from '../claude-cli/import-recognizer-debug';
import type { DocumentRecognitionInput } from '../claude-cli/recognizer-operation';
import {
  documentReplySchema,
  encodeRecognizerFrame,
  failureSchema,
  pagesMatch,
  readySchema,
  RecognizerFrame,
  RecognizerFrameTooLarge,
  recognizerCopyBytes,
  recognizerPngBytes,
  recognizerResponseBytes,
  recognizerTimeoutMs,
  recognizerVersion,
  stopsRecognition,
  suggestionReplySchema,
  type RecognizerFailure,
} from '../claude-cli/import-recognizer-wire';
import { ImportRecognitionFailure, type ImportRecognitionFailureKind } from './import-recognition';
import type { ImportPage } from './import-staging.types';

export interface ImportRecognizerSlot {
  readonly signal: AbortSignal;
  current(): boolean;
  delivered(this: void): boolean;
  prepareDocument(input: DocumentRecognitionInput): () => Promise<ImportPage[]>;
  prepareSuggestion(copy: string): () => Promise<string>;
  release(): void;
}

export type ImportRecognizerClaim =
  | { kind: 'ready'; slot: ImportRecognizerSlot }
  | { kind: 'busy' }
  | { kind: 'failed'; failure: ImportRecognitionFailure };

export interface ImportRecognizerGrant {
  stats(): Promise<{ bytes: number; limit: number; tripped: boolean }>;
  close(): void;
  lost: AbortSignal;
}

export type OpenImportRecognizerGrant = (input: {
  limitBytes: number;
  deadlineAtMs: number;
  signal: AbortSignal;
}) => Promise<ImportRecognizerGrant>;

function mapFailure(code: RecognizerFailure): ImportRecognitionFailure {
  const kinds: Partial<Record<RecognizerFailure, ImportRecognitionFailureKind>> = {
    timeout: 'TIMEOUT',
    output_too_large: 'OUTPUT_TOO_LONG',
    truncated: 'OUTPUT_TOO_LONG',
    invalid_request: 'INVALID_FORMAT',
    invalid_output: 'INVALID_FORMAT',
    refusal: 'INVALID_FORMAT',
    auth_failed: 'LOGIN_EXPIRED',
    credential_failed: 'LOGIN_EXPIRED',
    subscription_limit: 'QUOTA_EXHAUSTED',
  };
  return new ImportRecognitionFailure(kinds[code] ?? 'OTHER');
}

export class ImportRecognizerClient {
  private stopped?: RecognizerFailure;

  constructor(
    private readonly path: string,
    private readonly openGrant: OpenImportRecognizerGrant,
  ) {}

  available(): boolean {
    return !this.stopped && !hasUnsafeRecognizerDebug();
  }

  claim({
    signal,
    waiting,
    deadlineAtMs,
    uploadLimitBytes,
  }: {
    signal: AbortSignal;
    waiting?: AbortSignal;
    deadlineAtMs: number;
    uploadLimitBytes: number;
  }): Promise<ImportRecognizerClaim> {
    const failed = (code: RecognizerFailure): ImportRecognizerClaim => ({
      kind: 'failed',
      failure: mapFailure(code),
    });
    if (hasUnsafeRecognizerDebug()) return Promise.resolve(failed('not_configured'));
    if (this.stopped) return Promise.resolve(failed(this.stopped));
    const deadline = Math.min(deadlineAtMs, Date.now() + recognizerTimeoutMs);
    if (!Number.isSafeInteger(deadline) || deadline <= Date.now())
      return Promise.resolve(failed('timeout'));
    if (signal.aborted || waiting?.aborted) return Promise.resolve(failed('aborted'));
    if (!Number.isSafeInteger(uploadLimitBytes) || uploadLimitBytes <= 0)
      return Promise.resolve(failed('upload_failed'));

    return new Promise((offer) => {
      let connected = false;
      let receivedBytes = false;
      let cancelled = false;
      let delivered = false;
      let state: 'opening' | 'granting' | 'ready' | 'executing' | 'checking' | 'closed' = 'opening';
      let grant: ImportRecognizerGrant | undefined;
      const grantScope = new AbortController();
      const slotStop = new AbortController();
      let frame = new RecognizerFrame(256);
      let received: { value: unknown; code?: RecognizerFailure } | undefined;
      let execute:
        | { resolve: (value: unknown) => void; reject: (error: ImportRecognitionFailure) => void }
        | undefined;
      let socket: ReturnType<typeof createConnection>;
      try {
        socket = createConnection({ path: this.path });
      } catch {
        offer(failed('process_failed'));
        return;
      }
      const expired = performance.now() + deadline - Date.now();
      const closeGrant = (active: ImportRecognizerGrant | undefined): boolean => {
        if (!active) return true;
        active.lost.removeEventListener('abort', lostGrant);
        try {
          active.close();
          return true;
        } catch {
          return false;
        }
      };
      const close = (code: RecognizerFailure, busy = false) => {
        if (state === 'closed') return false;
        if (state === 'opening' || state === 'granting')
          offer(busy ? { kind: 'busy' } : failed(code));
        state = 'closed';
        execute?.reject(mapFailure(code));
        clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
        waiting?.removeEventListener('abort', cancel);
        socket.destroy();
        const clean = closeGrant(grant);
        grant = undefined;
        grantScope.abort();
        slotStop.abort(mapFailure(code));
        return clean;
      };
      const cancel = () => {
        cancelled = true;
        return close('aborted');
      };
      const noOpeningReply = () => connected && state === 'opening' && !receivedBytes;
      const ensureCurrentResult = () => {
        if (signal.aborted || cancelled) throw mapFailure('aborted');
        if (performance.now() >= expired) throw mapFailure('timeout');
      };
      const lostGrant = () => close('upload_failed');
      const timer = setTimeout(() => close('timeout'), Math.max(0, expired - performance.now()));
      const settle = async () => {
        if (state === 'closed') return;
        if (signal.aborted) return cancel();
        if (performance.now() >= expired) return close('timeout');
        if (received?.code) return close(received.code);
        if (state === 'opening' && !received) return close('process_failed', noOpeningReply());
        if (!execute || !received || !grant) return close('process_failed');
        state = 'checking';
        // 完整結果仍需額度端確認。額度中斷的監聽會保留到檢查完成。
        const usage = await grant.stats();
        if (!grant || grant.lost.aborted || !execute) return;
        if (performance.now() >= expired) return close('timeout');
        if (
          usage.tripped !== false ||
          usage.limit !== uploadLimitBytes ||
          !Number.isSafeInteger(usage.bytes) ||
          usage.bytes <= 0 ||
          usage.bytes > usage.limit
        )
          return close('upload_failed');
        const { resolve, reject } = execute;
        execute = undefined;
        if (close('process_failed')) resolve(received.value);
        else reject(mapFailure('upload_failed'));
      };
      const current = () =>
        state === 'ready' &&
        !this.stopped &&
        !signal.aborted &&
        !socket.destroyed &&
        socket.writable &&
        performance.now() < expired &&
        Date.now() < deadline;
      const send = (request: Buffer): Promise<unknown> => {
        if (!current()) {
          const code = this.stopped ?? (performance.now() >= expired ? 'timeout' : 'aborted');
          if (state === 'ready') close(code);
          return Promise.reject(mapFailure(code));
        }
        state = 'executing';
        frame = new RecognizerFrame(recognizerResponseBytes);
        return new Promise((resolve, reject) => {
          execute = { resolve, reject };
          socket.write(request);
          delivered = true;
        });
      };
      const invalidInput = () => {
        if (state === 'ready') close('invalid_request');
        return mapFailure('invalid_request');
      };
      const acquireGrant = async () => {
        const active = await this.openGrant({
          limitBytes: uploadLimitBytes,
          deadlineAtMs: deadline,
          signal: grantScope.signal,
        });
        if (state !== 'granting') {
          closeGrant(active);
          return;
        }
        grant = active;
        if (active.lost.aborted) return lostGrant();
        active.lost.addEventListener('abort', lostGrant, { once: true });
        if (performance.now() >= expired) return close('timeout');
        if (this.stopped) return close(this.stopped);
        state = 'ready';
        waiting?.removeEventListener('abort', cancel);
        offer({
          kind: 'ready',
          slot: {
            signal: slotStop.signal,
            current,
            delivered: () => delivered,
            release: cancel,
            prepareDocument: ({ sourceType, pages }) => {
              if (
                ![1, 2, 4].includes(pages.length) ||
                pages.reduce((total, page) => total + page.png.length, 0) > recognizerPngBytes
              )
                throw invalidInput();
              const request = Buffer.from(
                encodeRecognizerFrame({
                  kind: 'document',
                  sourceType,
                  pages: pages.map(({ page, png }) => ({ page, png: png.toString('base64') })),
                }),
              );
              return async () => {
                const parsed = documentReplySchema.safeParse(await send(request)).data;
                if (!parsed || !pagesMatch(parsed.pages, pages)) throw mapFailure('invalid_output');
                ensureCurrentResult();
                return parsed.pages;
              };
            },
            prepareSuggestion: (copy) => {
              if (!copy || Buffer.byteLength(copy) > recognizerCopyBytes) throw invalidInput();
              const request = Buffer.from(encodeRecognizerFrame({ kind: 'tableSuggestion', copy }));
              return async () => {
                const response = suggestionReplySchema.safeParse(await send(request)).data;
                if (!response) throw mapFailure('invalid_output');
                ensureCurrentResult();
                return response.suggestion;
              };
            },
          },
        });
      };
      signal.addEventListener('abort', cancel, { once: true });
      waiting?.addEventListener('abort', cancel, { once: true });
      socket.on('error', (error: NodeJS.ErrnoException) => {
        const rejected =
          noOpeningReply() && (error.code === 'ECONNRESET' || error.code === 'EPIPE');
        if (state !== 'checking') close('process_failed', rejected);
      });
      socket.on('close', () => {
        if (state !== 'checking') close('process_failed', noOpeningReply());
      });
      socket.on('end', () => {
        void settle().catch(lostGrant);
      });
      socket.once('connect', () => {
        connected = true;
        socket.write(encodeRecognizerFrame({ version: recognizerVersion, deadlineAtMs: deadline }));
      });
      socket.on('data', (chunk: Buffer) => {
        receivedBytes ||= chunk.length > 0;
        if (state === 'closed') return;
        if (signal.aborted) return cancel();
        if (performance.now() >= expired) return close('timeout');
        if (state === 'ready' || state === 'granting' || received) return close('invalid_output');
        try {
          const message = frame.push(chunk);
          if (!message) return;
          if (message.trailingBytes) return close('invalid_output');
          // 收到禁止外送的錯誤後就停收，避免斷線蓋掉這次判斷。
          const code = failureSchema.safeParse(message.value).data?.code;
          if (code && stopsRecognition.has(code)) this.stopped = code;
          if (state === 'opening') {
            if (!readySchema.safeParse(message.value).success) {
              if (!code) return close('invalid_output');
              received = { value: message.value, code };
              return;
            }
            state = 'granting';
            void acquireGrant().catch(lostGrant);
            return;
          }
          received = { value: message.value, code };
        } catch (error) {
          close(error instanceof RecognizerFrameTooLarge ? 'output_too_large' : 'invalid_output');
        }
      });
    });
  }
}
