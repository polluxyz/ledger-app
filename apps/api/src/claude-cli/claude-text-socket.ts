/** 同一條連線先取得名額，再送出文字。單一 NUL 用來通知取消。 */
import { randomUUID } from 'node:crypto';
import { createConnection, type Socket } from 'node:net';
import { z } from 'zod';
import { ClaudeTextRunner, type ClaudeTextSlot } from './claude-text-runner';
import {
  CLAUDE_TEXT_MAX_REQUEST_BYTES,
  CLAUDE_TEXT_MAX_RESPONSE_BYTES,
  CLAUDE_TEXT_TIMEOUT_MS,
  claudeTextRequestSchema,
  claudeTextResponseSchema,
  hasClaudeTextTime,
  type ClaudeTextResponse,
} from './claude-text-wire';

const claimSchema = z.strictObject({
  version: z.literal(1),
  kind: z.literal('claim'),
  deadlineAtMs: z.int().nonnegative(),
  recoveryId: z.uuid().optional(),
});
const grantSchema = z.discriminatedUnion('kind', [
  z.strictObject({ version: z.literal(1), kind: z.literal('granted'), recoveryId: z.uuid() }),
  z.strictObject({ version: z.literal(1), kind: z.literal('rejected') }),
]);
const responseMarginMs = 100;
const replyCloseMs = 100;
const maxConnections = 4;

type SocketResult =
  | ClaudeTextResponse
  | {
      kind: 'aborted' | 'timeout';
      usage: Record<string, never>;
      durationMs: number;
    }
  | {
      kind: 'response_lost';
      recoveryId: string;
      usage: Record<string, never>;
      durationMs: number;
    };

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

function jsonLine(value: unknown): string {
  return JSON.stringify(value) + '\n';
}

/** 所有連線共用一個監督器。握手成功即占用名額，無需等內容到達。 */
export function createClaudeTextConnectionHandler(
  executable: string,
  allowedEnv: NodeJS.ProcessEnv = process.env,
): (socket: Socket) => void {
  const runner = new ClaudeTextRunner(executable, allowedEnv);
  const recoveryId = randomUUID();
  let connections = 0;
  return (socket) => {
    if (connections >= maxConnections) {
      socket.destroy();
      return;
    }
    connections += 1;
    const controller = new AbortController();
    const openedUntil = Date.now() + CLAUDE_TEXT_TIMEOUT_MS;
    let deadlineAtMs = openedUntil;
    let line = new JsonLine(256);
    let slot: ClaudeTextSlot | undefined;
    let executing = false;
    let closeAfterReply: NodeJS.Timeout | undefined;
    const disconnect = () => {
      controller.abort();
      slot?.release();
    };
    const destroy = () => socket.destroy();
    // 保留接收連線時的上限，避免系統時鐘回撥後延長既有連線。
    const closeByOpened = setTimeout(destroy, CLAUDE_TEXT_TIMEOUT_MS);
    let closeByDeadline: NodeJS.Timeout | undefined;
    const reply = (value: unknown) => {
      if (socket.destroyed || !socket.writable) return;
      // end 的回呼在寫入排空之後，才開始計算對端仍未關閉的等待時間。
      socket.end(jsonLine(value), () => {
        if (!socket.destroyed) closeAfterReply = setTimeout(destroy, replyCloseMs);
      });
    };
    socket.on('error', disconnect);
    socket.on('end', disconnect);
    socket.once('close', () => {
      clearTimeout(closeByOpened);
      clearTimeout(closeByDeadline);
      clearTimeout(closeAfterReply);
      disconnect();
      connections -= 1;
    });
    socket.on('data', (chunk: Buffer) => {
      try {
        if (executing) {
          if (chunk.length === 1 && chunk[0] === 0) controller.abort();
          else destroy();
          return;
        }
        const frame = line.push(chunk);
        if (!frame) return;
        if (!slot) {
          const claim = claimSchema.parse(frame.value);
          if (frame.rest.length > 0 || claim.deadlineAtMs > openedUntil) return destroy();
          deadlineAtMs = claim.deadlineAtMs;
          closeByDeadline = setTimeout(destroy, Math.max(0, deadlineAtMs - Date.now()));
          // 新啟動的服務無從證明舊監督器留下的目錄是否已移除。
          if (claim.recoveryId === undefined || claim.recoveryId === recoveryId) {
            slot = runner.tryAcquire(deadlineAtMs - responseMarginMs, controller.signal);
          }
          if (!slot) {
            socket.removeAllListeners('data');
            reply({ version: 1, kind: 'rejected' });
            return;
          }
          line = new JsonLine(CLAUDE_TEXT_MAX_REQUEST_BYTES);
          socket.write(jsonLine({ version: 1, kind: 'granted', recoveryId }));
          return;
        }

        const request = claudeTextRequestSchema.parse(frame.value);
        if (request.deadlineAtMs !== deadlineAtMs) return destroy();
        if (frame.rest.length > 0) {
          if (frame.rest.length !== 1 || frame.rest[0] !== 0) return destroy();
          controller.abort();
        }
        executing = true;
        void slot
          .run(request)
          .then((result) => {
            slot?.release();
            reply(
              claudeTextResponseSchema.parse({
                version: 1,
                ...result,
                ...(result.kind === 'cleanup_failed' ? { recoveryId } : {}),
              }),
            );
          })
          .catch(destroy);
      } catch {
        destroy();
      }
    });
  };
}

/** 送出內容前斷線只取消名額。送出後須收到完整回應才能確認清理。 */
export function acquireClaudeText(
  path: string,
  deadlineAtMs: number,
  signal: AbortSignal,
  recoveryId?: string,
): Promise<ClaudeTextSlot<SocketResult> | undefined> {
  const hasTime = () => hasClaudeTextTime(deadlineAtMs - responseMarginMs);
  if (signal.aborted || !hasTime()) {
    return Promise.resolve(undefined);
  }
  return new Promise((grant) => {
    const socket = createConnection({ path });
    const lost = new AbortController();
    const slotSignal = AbortSignal.any([signal, lost.signal]);
    const closedBeforeRun = () => (signal.aborted ? 'aborted' : 'timeout');
    let line = new JsonLine(256);
    let granted = false;
    let finished = false;
    let execution: { resolve: (result: SocketResult) => void; recoveryId: string } | undefined;
    let response: SocketResult | undefined;

    const fail = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      socket.destroy();
      if (execution) {
        execution.resolve(
          response ?? {
            kind: 'response_lost',
            recoveryId: execution.recoveryId,
            usage: {},
            durationMs: 0,
          },
        );
      } else {
        lost.abort();
        grant(undefined);
      }
    };
    const cancel = () => {
      if (!execution) fail();
      else if (!response) socket.write('\0');
    };
    const timer = setTimeout(fail, Math.max(0, deadlineAtMs - Date.now()));
    signal.addEventListener('abort', cancel, { once: true });
    socket.on('error', fail);
    socket.on('close', fail);
    socket.on('end', fail);
    socket.on('connect', () => {
      if (signal.aborted) return cancel();
      socket.write(jsonLine({ version: 1, kind: 'claim', deadlineAtMs, recoveryId }));
    });
    socket.on('data', (chunk: Buffer) => {
      if (response) return;
      try {
        const frame = line.push(chunk);
        if (!frame) return;
        if (frame.rest.length > 0) return fail();
        if (!granted) {
          const offer = grantSchema.parse(frame.value);
          if (
            offer.kind !== 'granted' ||
            (recoveryId !== undefined && offer.recoveryId !== recoveryId)
          ) {
            return fail();
          }
          granted = true;
          line = new JsonLine(CLAUDE_TEXT_MAX_RESPONSE_BYTES);
          grant({
            signal: slotSignal,
            hasTime,
            release: fail,
            run: (request) => {
              if (execution || finished || slotSignal.aborted || !hasTime()) {
                return Promise.resolve({ kind: closedBeforeRun(), usage: {}, durationMs: 0 });
              }
              return new Promise<SocketResult>((resolve) => {
                execution = { resolve, recoveryId: offer.recoveryId };
                socket.write(jsonLine(request));
              });
            },
          });
          return;
        }
        if (!execution) return fail();
        const result = claudeTextResponseSchema.parse(frame.value);
        if (result.kind === 'cleanup_failed' && result.recoveryId !== execution.recoveryId) {
          return fail();
        }
        response = result;
        // 已收完整回應。任何隨後的 close、error 或取消都沿用同一個結果。
        queueMicrotask(fail);
      } catch {
        fail();
      }
    });
  });
}
