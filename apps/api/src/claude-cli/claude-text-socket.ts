/** 連線只收一個 JSON 請求並回一個 JSON 結果。單一 NUL 用來通知取消。 */
import { randomUUID } from 'node:crypto';
import { createConnection, type Socket } from 'node:net';
import { z } from 'zod';
import { ClaudeTextRunner } from './claude-text-runner';
import {
  CLAUDE_TEXT_MAX_REQUEST_BYTES,
  CLAUDE_TEXT_MAX_RESPONSE_BYTES,
  CLAUDE_TEXT_TIMEOUT_MS,
  claudeTextRequestSchema,
  claudeTextResponseSchema,
  type ClaudeTextRequest,
  type ClaudeTextResponse,
} from './claude-text-wire';

const probeSchema = z.strictObject({
  version: z.literal(1),
  kind: z.literal('probe'),
  recoveryId: z.uuid(),
});
const readinessSchema = z.strictObject({ version: z.literal(1), ready: z.boolean() });
const responseMarginMs = 100;

/** 上限先套在原始位元組，避免無效 JSON 或 UTF-8 佔用過多記憶體。 */
class JsonLine {
  private readonly chunks: Buffer[] = [];
  private bytes = 0;
  private complete = false;

  constructor(private readonly limit: number) {}

  push(chunk: Buffer): { value: unknown; rest: Buffer } | undefined {
    if (this.complete) throw new Error('Unexpected frame');
    const newline = chunk.indexOf(10);
    const part = newline < 0 ? chunk : chunk.subarray(0, newline);
    this.bytes += part.length;
    if (this.bytes > this.limit) throw new Error('Frame too large');
    this.chunks.push(part);
    if (newline < 0) return undefined;
    this.complete = true;
    const bytes = Buffer.concat(this.chunks, this.bytes);
    this.chunks.length = 0;
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    return { value, rest: chunk.subarray(newline + 1) };
  }
}

/** C5 可把同一個處理函式交給服務的 createServer。所有連線共用一個監督器。 */
export function createClaudeTextConnectionHandler(
  executable: string,
  allowedEnv: NodeJS.ProcessEnv = process.env,
): (socket: Socket) => void {
  const runner = new ClaudeTextRunner(executable, allowedEnv);
  const recoveryId = randomUUID();
  return (socket) => {
    const controller = new AbortController();
    const line = new JsonLine(CLAUDE_TEXT_MAX_REQUEST_BYTES);
    let received = false;
    const readTimer = setTimeout(() => socket.destroy(), CLAUDE_TEXT_TIMEOUT_MS);
    const disconnect = () => {
      clearTimeout(readTimer);
      controller.abort();
    };
    socket.on('error', disconnect);
    socket.on('close', disconnect);
    socket.on('end', disconnect);
    socket.on('data', (chunk: Buffer) => {
      try {
        if (received) {
          controller.abort();
          if (chunk.length !== 1 || chunk[0] !== 0) socket.destroy();
          return;
        }
        const frame = line.push(chunk);
        if (!frame) return;
        received = true;
        clearTimeout(readTimer);
        if (frame.rest.length > 0) {
          if (frame.rest.length !== 1 || frame.rest[0] !== 0) {
            socket.destroy();
            return;
          }
          controller.abort();
        }
        const probe = probeSchema.safeParse(frame.value);
        if (probe.success) {
          // 新啟動的服務無從證明上一個服務的目錄已移除。
          const ready = probe.data.recoveryId === recoveryId && runner.canAccept();
          socket.end(JSON.stringify({ version: 1, ready }) + '\n');
          return;
        }
        const request = claudeTextRequestSchema.parse(frame.value);
        if (request.deadlineAtMs > Date.now() + CLAUDE_TEXT_TIMEOUT_MS) {
          socket.destroy();
          return;
        }
        // 監督器提早交還結果，留下跨程序傳回清理確認的時間。
        const runtimeRequest = {
          ...request,
          deadlineAtMs: request.deadlineAtMs - responseMarginMs,
        };
        void runner
          .run(runtimeRequest, controller.signal)
          .then((result) => {
            if (socket.destroyed || !socket.writable) return;
            const response = claudeTextResponseSchema.parse({
              version: 1,
              ...result,
              ...(result.kind === 'cleanup_failed' ? { recoveryId } : {}),
            });
            socket.end(JSON.stringify(response) + '\n');
          })
          .catch(() => socket.destroy());
      } catch {
        socket.destroy();
      }
    });
  };
}

/** 傳送後收不到有效回應，就無法確認服務端已完成終止及清理。 */
function exchange<T>(
  path: string,
  request: ClaudeTextRequest | z.infer<typeof probeSchema>,
  deadline: number,
  signal: AbortSignal,
  parse: (value: unknown) => T,
): Promise<{ value: T } | { failure: 'network' | 'aborted' | 'termination_unconfirmed' }> {
  if (signal.aborted) return Promise.resolve({ failure: 'aborted' });
  return new Promise((resolve) => {
    const socket = createConnection({ path });
    const line = new JsonLine(CLAUDE_TEXT_MAX_RESPONSE_BYTES);
    let sent = false;
    let response: { value: T } | undefined;
    const finish = (
      result: { value: T } | { failure: 'network' | 'aborted' | 'termination_unconfirmed' },
    ) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      socket.destroy();
      resolve(result);
    };
    const fail = () => finish({ failure: sent ? 'termination_unconfirmed' : 'network' });
    const cancel = () => {
      if (sent) socket.write('\0');
      else finish({ failure: 'aborted' });
    };
    const timer = setTimeout(fail, Math.max(0, deadline - Date.now()));
    signal.addEventListener('abort', cancel, { once: true });
    socket.on('error', fail);
    socket.on('close', fail);
    socket.on('connect', () => {
      if (signal.aborted) return cancel();
      sent = true;
      socket.write(JSON.stringify(request) + '\n');
    });
    socket.on('data', (chunk: Buffer) => {
      try {
        const frame = line.push(chunk);
        if (!frame) return;
        if (frame.rest.length > 0) return fail();
        response = { value: parse(frame.value) };
      } catch {
        fail();
      }
    });
    socket.on('end', () => {
      if (response) finish(response);
      else fail();
    });
  });
}

export async function requestClaudeText(
  path: string,
  request: ClaudeTextRequest,
  signal: AbortSignal,
): Promise<
  | ClaudeTextResponse
  | {
      kind: 'network' | 'aborted' | 'termination_unconfirmed';
      usage: Record<string, never>;
      durationMs: number;
    }
> {
  const result = await exchange(path, request, request.deadlineAtMs, signal, (value) =>
    claudeTextResponseSchema.parse(value),
  );
  if ('value' in result) return result.value;
  return { kind: result.failure, usage: {}, durationMs: 0 };
}

export async function probeClaudeText(path: string, recoveryId: string): Promise<boolean> {
  const result = await exchange(
    path,
    { version: 1, kind: 'probe', recoveryId },
    Date.now() + 1000,
    new AbortController().signal,
    (value) => readinessSchema.parse(value),
  );
  return 'value' in result && result.value.ready;
}
