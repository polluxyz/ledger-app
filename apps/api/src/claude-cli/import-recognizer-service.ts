/** 一條連線只核發一次名額，且須在結束程序與清理後才可交付結果。 */
import type { Duplex } from 'node:stream';
import sharp from 'sharp';
import { MAX_PAGE_PIXELS } from '../imports/import-decode';
import { IMPORT_RECOGNITION_MODEL } from '../imports/import-recognition';
import type { ImportPage } from '../imports/import-staging.types';
import { prepareClaudeCli } from './claude-cli';
import {
  hasRecognizerProviderOverride,
  readRecognizerCredential,
} from './import-recognizer-credential';
import { hasUnsafeRecognizerDebug } from './import-recognizer-debug';
import {
  documentReplySchema,
  encodeRecognizerFrame,
  openingSchema,
  pagesMatch,
  RecognizerFrame,
  recognizerPngBytes,
  recognizerReplyMarginMs,
  recognizerRequestBytes,
  recognizerRequestSchema,
  recognizerResponseBytes,
  recognizerTimeoutMs,
  stopsRecognition,
  suggestionReplySchema,
  type RecognizerFailure,
} from './import-recognizer-wire';
import type {
  DocumentRecognitionInput,
  RecognizerOperation,
  TableSuggestionInput,
} from './recognizer-operation';

export interface RecognizerProxy {
  proxyUrl: string;
  close(): Promise<void>;
}

type OperationInput =
  | ({ kind: 'document' } & DocumentRecognitionInput)
  | ({ kind: 'tableSuggestion' } & TableSuggestionInput);

export interface RecognizerConnectionDeps {
  executable: string;
  expectedVersion: string;
  environment?: NodeJS.ProcessEnv;
  shutdown?: AbortSignal;
  document: RecognizerOperation<DocumentRecognitionInput, ImportPage[]>;
  tableSuggestion: RecognizerOperation<TableSuggestionInput, string>;
  openProxy?: () => Promise<RecognizerProxy>;
}

type Request = ReturnType<typeof recognizerRequestSchema.parse>;
type Reply =
  | { kind: 'document'; pages: ImportPage[] }
  | { kind: 'tableSuggestion'; suggestion: string }
  | { kind: 'error'; code: RecognizerFailure };
const pngEnd = Buffer.from('0000000049454e44ae426082', 'hex');

function failed(code: RecognizerFailure): Extract<Reply, { kind: 'error' }> {
  return { kind: 'error', code };
}

async function decodeRequest(
  request: Request,
  signal: AbortSignal,
): Promise<OperationInput | undefined> {
  if (request.kind === 'tableSuggestion') return request;
  if (![1, 2, 4].includes(request.pages.length)) return undefined;
  const firstPage = request.pages[0]?.page;
  if (firstPage === undefined) return undefined;
  let bytes = 0;
  const pages: { page: number; png: Buffer }[] = [];
  for (const [index, page] of request.pages.entries()) {
    if (signal.aborted || page.page !== firstPage + index) return undefined;
    const png = Buffer.from(page.png, 'base64');
    bytes += png.length;
    if (
      bytes > recognizerPngBytes ||
      !png.subarray(-pngEnd.length).equals(pngEnd) ||
      png.toString('base64') !== page.png
    )
      return undefined;
    // 只讀標頭無法發現截斷的圖像。解碼逐頁進行，避免同時展開多頁。
    const image = sharp(png, { limitInputPixels: MAX_PAGE_PIXELS, failOn: 'warning' });
    try {
      if ((await image.metadata()).format !== 'png') return undefined;
      await image.raw().toBuffer();
    } catch {
      return undefined;
    }
    pages.push({ page: page.page, png });
  }
  return { kind: 'document', sourceType: request.sourceType, pages };
}

function recognizerCliEnvironment(env: NodeJS.ProcessEnv, token: string): NodeJS.ProcessEnv {
  const { PATH, HOME, TMPDIR, LANG, LC_ALL, TZ, CLAUDE_CONFIG_DIR, TEMP, TMP, USERPROFILE } = env;
  return {
    PATH,
    HOME,
    TMPDIR,
    LANG,
    LC_ALL,
    TZ,
    CLAUDE_CONFIG_DIR,
    ...(process.platform === 'win32' && { TEMP, TMP, USERPROFILE }),
    CLAUDE_CODE_OAUTH_TOKEN: token,
  };
}

async function untilInterrupted<T>(
  pending: Promise<T>,
  signal: AbortSignal,
  disposeLate?: (value: T) => Promise<void>,
): Promise<T | undefined> {
  if (signal.aborted) {
    void pending.then(disposeLate).catch(() => undefined);
    return undefined;
  }
  let abort!: () => void;
  const interrupted = new Promise<undefined>((resolve) => {
    abort = () => resolve(undefined);
  });
  signal.addEventListener('abort', abort, { once: true });
  try {
    const result = await Promise.race([pending.then((value) => ({ value })), interrupted]);
    if (!result) void pending.then(disposeLate).catch(() => undefined);
    return result?.value;
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

async function runOperation<Input, Output>(
  operation: RecognizerOperation<Input, Output>,
  input: Input,
  prepared: Extract<Awaited<ReturnType<typeof prepareClaudeCli>>, { kind: 'ready' }>,
  proxyUrl: string,
  toReply: (output: Output) => Reply,
): Promise<Reply> {
  const result = await prepared.run({
    ...IMPORT_RECOGNITION_MODEL,
    maxOutputBytes: recognizerResponseBytes,
    maxOutputTokens: operation.maxOutputTokens,
    systemPrompt: operation.systemPrompt,
    content: operation.toContent(input),
    jsonSchema: operation.jsonSchema,
    uploadProxyUrl: proxyUrl,
  });
  if (result.kind !== 'success') return failed(result.kind);
  const value = operation.parse(result.structuredOutput, input);
  return value === undefined ? failed('invalid_output') : toReply(value);
}

async function runWithProxy(
  deps: RecognizerConnectionDeps,
  input: OperationInput,
  prepared: Extract<Awaited<ReturnType<typeof prepareClaudeCli>>, { kind: 'ready' }>,
  signal: AbortSignal,
  hardDeadline: AbortSignal,
): Promise<Reply> {
  let proxy: RecognizerProxy | undefined;
  let cleaned = true;
  let result: Reply = failed('upload_failed');
  try {
    if (signal.aborted) return result;
    const pending = deps.openProxy?.();
    if (!pending) return result;
    proxy = await untilInterrupted(pending, signal, (late) => late.close());
    if (!proxy) return result;

    const url = new URL(proxy.proxyUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
      throw new Error('upload_failed');
    if (signal.aborted) {
      result = failed('aborted');
    } else if (input.kind === 'document') {
      const request = { sourceType: input.sourceType, pages: input.pages };
      result = await runOperation(deps.document, request, prepared, proxy.proxyUrl, (pages) => {
        const reply = documentReplySchema.safeParse({ kind: 'document', pages }).data;
        return reply && pagesMatch(reply.pages, request.pages) ? reply : failed('invalid_output');
      });
    } else {
      result = await runOperation(
        deps.tableSuggestion,
        { copy: input.copy },
        prepared,
        proxy.proxyUrl,
        (suggestion) =>
          suggestionReplySchema.safeParse({ kind: 'tableSuggestion', suggestion }).data ??
          failed('invalid_output'),
      );
    }
  } catch {
    result = failed('upload_failed');
  } finally {
    if (proxy) {
      const activeProxy = proxy;
      const close = Promise.resolve().then(() => activeProxy.close());
      cleaned = Boolean(
        await untilInterrupted(
          close.then(() => true),
          hardDeadline,
        ).catch(() => false),
      );
    }
  }
  if (result.kind === 'error' && stopsRecognition.has(result.code)) return result;
  if (!cleaned) return failed('cleanup_failed');
  return result;
}

/** 收到額外訊息時立即取消；斷線後仍等待監督器完成程序清理。 */
// 部署須提供每個服務實例專屬的記憶體暫存。實例結束時由部署層回收，包含強制終止。
export async function serveRecognizerConnection(
  stream: Duplex,
  deps: RecognizerConnectionDeps | { shutdown?: AbortSignal },
): Promise<void> {
  const unsafeDebug = hasUnsafeRecognizerDebug();
  if (unsafeDebug) stream.pause();
  const stop = new AbortController();
  const expiry = new AbortController();
  const signal = deps.shutdown
    ? AbortSignal.any([stop.signal, expiry.signal, deps.shutdown])
    : AbortSignal.any([stop.signal, expiry.signal]);
  const acceptedAt = Date.now();
  const acceptedTick = performance.now();
  let deadlineAtMs = acceptedAt + recognizerTimeoutMs;
  let deadlineTick = acceptedTick + recognizerTimeoutMs;
  const expire = () => {
    expiry.abort();
    stream.destroy();
  };
  let timer = setTimeout(expire, recognizerTimeoutMs);
  const disconnect = () => {
    stop.abort();
    stream.destroy();
  };
  const invalid = () => {
    invalidRequest = true;
    stop.abort();
  };
  let invalidRequest = false;
  let replying = false;
  let reader: ((chunk: Buffer) => void) | undefined;
  const onData = (chunk: Buffer) => {
    if (replying) disconnect();
    else if (reader) reader(chunk);
    else invalid();
  };
  const read = (maxBytes: number) => {
    const frame = new RecognizerFrame(maxBytes);
    return new Promise<{ value: unknown }>((resolve, reject) => {
      const cancel = () => reject(new Error('aborted'));
      signal.addEventListener('abort', cancel, { once: true });
      if (signal.aborted) cancel();
      reader = (chunk) => {
        try {
          const result = frame.push(chunk);
          if (!result) return;
          reader = undefined;
          if (result.trailingBytes) return invalid();
          signal.removeEventListener('abort', cancel);
          resolve(result);
        } catch {
          invalid();
        }
      };
    });
  };
  const canReply = () =>
    !stream.destroyed && !deps.shutdown?.aborted && performance.now() < deadlineTick;
  stream.on('error', disconnect);
  stream.once('end', disconnect);
  stream.once('close', disconnect);
  deps.shutdown?.addEventListener('abort', disconnect, { once: true });
  if (!unsafeDebug) stream.on('data', onData);

  const serve = async (): Promise<Reply> => {
    if (unsafeDebug) return failed('not_configured');
    const opening = openingSchema.safeParse((await read(256)).value).data;
    if (!opening) return failed('invalid_request');
    deadlineAtMs = Math.min(opening.deadlineAtMs, deadlineAtMs);
    deadlineTick = acceptedTick + deadlineAtMs - acceptedAt;
    clearTimeout(timer);
    timer = setTimeout(expire, Math.max(0, deadlineTick - performance.now()));
    if (performance.now() + recognizerReplyMarginMs >= deadlineTick) return failed('timeout');
    if (!('openProxy' in deps) || !deps.openProxy || !/^\d+\.\d+\.\d+$/.test(deps.expectedVersion))
      return failed('not_configured');
    const env = deps.environment ?? process.env;
    if (hasRecognizerProviderOverride(env)) return failed('not_subscription');
    const token = await readRecognizerCredential(env.CREDENTIALS_DIRECTORY);
    if (!token) return failed('credential_failed');
    const prepared = await prepareClaudeCli(
      {
        executable: deps.executable,
        deadlineAtMs:
          Math.min(deadlineAtMs, Date.now() + deadlineTick - performance.now()) -
          recognizerReplyMarginMs,
        signal,
        allowedEnv: recognizerCliEnvironment(env, token),
      },
      deps.expectedVersion,
    );
    if (prepared.kind !== 'ready') return failed(prepared.kind);
    if (signal.aborted || !canReply()) return failed('aborted');
    const next = read(recognizerRequestBytes);
    stream.write(encodeRecognizerFrame({ kind: 'READY' }));
    const request = recognizerRequestSchema.safeParse((await next).value).data;
    if (!request) return failed('invalid_request');
    const input = await untilInterrupted(decodeRequest(request, signal), signal);
    if (!input) return failed('invalid_request');
    if (signal.aborted) return failed('aborted');
    return runWithProxy(deps, input, prepared, signal, expiry.signal);
  };

  try {
    const reply = await serve().catch(() => failed('process_failed'));
    if (!canReply()) return;
    const frame = encodeRecognizerFrame(invalidRequest ? failed('invalid_request') : reply);
    replying = true;
    await new Promise<void>((resolve) => {
      stream.once('close', resolve);
      stream.end(
        Buffer.byteLength(frame) <= recognizerResponseBytes + 1
          ? frame
          : encodeRecognizerFrame(failed('output_too_large')),
        () => {
          stream.removeListener('close', resolve);
          resolve();
        },
      );
    });
  } finally {
    clearTimeout(timer);
    deps.shutdown?.removeEventListener('abort', disconnect);
    stream.removeListener('data', onData);
    stream.destroy();
  }
}
