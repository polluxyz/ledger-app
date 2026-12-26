/** 以專屬控制連線持有一次上傳額度。 */
import { createConnection } from 'node:net';
import {
  CONTROL_SOCKET_PATH,
  GATE_CONNECT_TIMEOUT_MS,
  GATE_VERSION,
  isGrantRequest,
  isGrantStats,
  readFrames,
  writeFrame,
} from './upload-gate-protocol';
import type { GrantRequest, GrantStats } from './upload-gate-protocol';

export interface UploadGrant {
  stats(): Promise<GrantStats>;
  close(): void;
  lost: AbortSignal;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((accept, fail) => {
    resolve = accept;
    reject = fail;
  });
  return { promise, resolve, reject };
}

export async function openGrant(
  { limitBytes, deadlineAtMs, signal }: GrantRequest & { signal: AbortSignal },
  path = CONTROL_SOCKET_PATH,
): Promise<UploadGrant> {
  const request = { op: 'open', version: GATE_VERSION, limitBytes, deadlineAtMs };
  const unavailable = () => new Error('UPLOAD_GATE_UNAVAILABLE');
  if (signal.aborted || !isGrantRequest(request, Date.now())) throw unavailable();

  const socket = createConnection(path);
  const loss = new AbortController();
  const opened = deferred<void>();
  let opening = true;
  let pending: ReturnType<typeof deferred<GrantStats>> | undefined;
  let timer: NodeJS.Timeout | undefined;

  function close(): void {
    if (loss.signal.aborted) return;
    clearTimeout(timer);
    signal.removeEventListener('abort', close);
    socket.destroy();
    loss.abort(unavailable());
    if (opening) opened.reject(unavailable());
    pending?.reject(unavailable());
    pending = undefined;
  }

  function waitForReply(): void {
    timer = setTimeout(close, Math.min(GATE_CONNECT_TIMEOUT_MS, deadlineAtMs - Date.now()));
  }

  signal.addEventListener('abort', close, { once: true });
  socket.on('error', close);
  socket.once('close', close);
  socket.once('end', close);
  socket.once('connect', () => writeFrame(socket, request));
  readFrames(
    socket,
    (message) => {
      clearTimeout(timer);
      if (Date.now() >= deadlineAtMs) return close();
      if (opening) {
        if (typeof message !== 'object' || !message || !('ok' in message) || message.ok !== true)
          return close();
        opening = false;
        timer = setTimeout(close, deadlineAtMs - Date.now());
        opened.resolve();
      } else {
        if (!pending || !isGrantStats(message, limitBytes)) return close();
        pending.resolve(message);
        pending = undefined;
        timer = setTimeout(close, deadlineAtMs - Date.now());
      }
    },
    close,
  );
  waitForReply();
  await opened.promise;
  if (loss.signal.aborted) throw unavailable();

  return {
    close,
    lost: loss.signal,
    stats() {
      if (loss.signal.aborted || Date.now() >= deadlineAtMs) return Promise.reject(unavailable());
      if (!pending) {
        pending = deferred<GrantStats>();
        clearTimeout(timer);
        waitForReply();
        writeFrame(socket, { op: 'stats' });
      }
      return pending.promise;
    },
  };
}
