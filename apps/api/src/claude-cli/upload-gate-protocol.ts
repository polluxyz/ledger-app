/** 控制連線的固定訊息格式與大小上限。 */
import type { Socket } from 'node:net';

export const GATE_VERSION = 1;
export const MAX_GRANT_BYTES = 256 * 1024 * 1024;
export const MAX_GRANT_MS = 300_000;
export const GATE_CONNECT_TIMEOUT_MS = 8_000;
export const MAX_GATE_CONTROL_CONNECTIONS = 4;
export const MAX_GATE_DATA_CONNECTIONS = 8;
export const CONTROL_SOCKET_PATH = '/run/ledger-upload-gate/control.sock';
export const DATA_SOCKET_PATH = '/run/ledger-upload-gate/data.sock';

export interface GrantRequest {
  limitBytes: number;
  deadlineAtMs: number;
}

export interface GrantStats {
  bytes: number;
  limit: number;
  tripped: boolean;
}

export function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function isGrantRequest(value: unknown, now: number): value is GrantRequest {
  if (typeof value !== 'object' || value === null) return false;
  const request = value as Partial<GrantRequest> & { version?: unknown; op?: unknown };
  return (
    request.op === 'open' &&
    request.version === GATE_VERSION &&
    isPositiveInteger(request.limitBytes) &&
    request.limitBytes <= MAX_GRANT_BYTES &&
    isPositiveInteger(request.deadlineAtMs) &&
    request.deadlineAtMs > now &&
    request.deadlineAtMs - now <= MAX_GRANT_MS
  );
}

export function isGrantStats(value: unknown, limit: number): value is GrantStats {
  if (typeof value !== 'object' || value === null) return false;
  const stats = value as Partial<GrantStats>;
  return (
    (stats.bytes === 0 || isPositiveInteger(stats.bytes)) &&
    stats.bytes <= limit &&
    stats.limit === limit &&
    typeof stats.tripped === 'boolean'
  );
}

export function writeFrame(socket: Socket, value: unknown): boolean {
  return socket.write(JSON.stringify(value) + '\n');
}

export function readFrames(
  socket: Socket,
  receive: (value: unknown) => void,
  invalid: () => void,
): void {
  let pending = Buffer.alloc(0);
  socket.on('data', (chunk: Buffer) => {
    let start = 0;
    while (start < chunk.length && !socket.destroyed && !socket.writableEnded) {
      const newline = chunk.indexOf(10, start);
      const end = newline === -1 ? chunk.length : newline;
      if (pending.length + end - start > 256) {
        invalid();
        return;
      }
      pending = Buffer.concat([pending, chunk.subarray(start, end)]);
      if (newline === -1) return;

      let value: unknown;
      try {
        value = JSON.parse(pending.toString('utf8'));
      } catch {
        invalid();
        return;
      }
      pending = Buffer.alloc(0);
      receive(value);
      start = end + 1;
    }
  });
}
