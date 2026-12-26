/** 共用額度的密文轉送程式。接收端由服務入口持有。 */
import type { Server, Socket } from 'node:net';
import type { LookupAddress } from 'node:dns';
import {
  GATE_HOST,
  GATE_PORT,
  isPublicGateAddress,
  productionUpstream,
} from './upload-gate-address';
import type { GateUpstream } from './upload-gate-address';
import {
  GATE_CONNECT_TIMEOUT_MS,
  MAX_GATE_CONTROL_CONNECTIONS,
  MAX_GATE_DATA_CONNECTIONS,
  isGrantRequest,
  readFrames,
  writeFrame,
} from './upload-gate-protocol';
import type { GrantStats } from './upload-gate-protocol';

const connectLines = [
  `CONNECT ${GATE_HOST}:${GATE_PORT} HTTP/1.0`,
  `CONNECT ${GATE_HOST}:${GATE_PORT} HTTP/1.1`,
];
const maxHeaderBytes = 8192;
const forbidden = 'HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n';

type GateCode = 'GATE_DENIED' | 'GATE_UPSTREAM' | 'GATE_LIMIT' | 'GATE_LISTENER';
interface GateOptions {
  control: Server;
  data: Server;
  upstream?: GateUpstream;
  log?: (code: GateCode, count: number) => void;
}

interface ActiveGrant extends GrantStats {
  owner: Socket;
  deadline: number;
  timer: NodeJS.Timeout;
  sockets: Set<Socket>;
  lookup?: GrantLookup;
}

type AddressResult = LookupAddress | undefined | null;
interface GrantLookup {
  result: Promise<AddressResult>;
  finish: (address: AddressResult) => void;
}

function isConnectHeader(header: Buffer): boolean {
  const [line = '', ...fields] = header.toString('latin1').split('\r\n');
  return (
    connectLines.includes(line) &&
    fields.every((field) => /^[!#$%&'*+.^_`|~0-9A-Za-z-]+:[\t\x20-\x7e\x80-\xff]*$/.test(field))
  );
}

function stopServer(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

/**
 * 前一輪由 systemd 以 MaxConnections=1、KillMode=control-group 保證結束。API 收到新程序的 READY 才開額度。
 * 上一輪留在接收佇列的連線已失去對端，無法完成 TLS 握手或上傳圖片。
 * 先前排隊的位元組仍可能扣掉新額度，或使當次辨識失敗。
 */
export function createUploadGate({
  control,
  data,
  upstream = productionUpstream,
  log,
}: GateOptions) {
  const sockets = new Map<Socket, Promise<void>>();
  let grant: ActiveGrant | undefined;
  let closed = false;
  let denied = 0;
  let lookupRunning = false;
  let stopping: Promise<void> | undefined;

  function track(socket: Socket, group?: Set<Socket>): void {
    group?.add(socket);
    sockets.set(
      socket,
      new Promise((resolve) => {
        socket.once('close', () => {
          sockets.delete(socket);
          group?.delete(socket);
          resolve();
        });
      }),
    );
    socket.on('error', () => socket.destroy());
  }

  function revoke(active: ActiveGrant): void {
    if (grant !== active) return;
    grant = undefined;
    clearTimeout(active.timer);
    active.lookup?.finish(undefined);
    for (const socket of active.sockets) socket.destroy();
    active.owner.destroy();
  }

  function usable(active: ActiveGrant): boolean {
    if (grant !== active || active.tripped) return false;
    if (!active.owner.destroyed && Date.now() < active.deadline) return true;
    revoke(active);
    return false;
  }

  function acceptControl(socket: Socket): void {
    track(socket);
    const denyControl = () => socket.end('{"ok":false}\n', () => socket.destroy());
    if (closed || grant) {
      denyControl();
      return;
    }
    let owned: ActiveGrant | undefined;
    const reject = () => {
      if (owned) revoke(owned);
      else denyControl();
    };
    const wait = setTimeout(() => socket.destroy(), GATE_CONNECT_TIMEOUT_MS);
    socket.once('close', () => {
      clearTimeout(wait);
      if (owned) revoke(owned);
    });
    // 收到半關閉就撤銷，無須等待對端讀完回覆。
    socket.once('end', () => {
      if (owned) revoke(owned);
      else socket.destroy();
    });
    readFrames(
      socket,
      (message) => {
        if (!owned) {
          const now = Date.now();
          if (grant || !isGrantRequest(message, now)) return reject();
          const active: ActiveGrant = {
            owner: socket,
            deadline: message.deadlineAtMs,
            limit: message.limitBytes,
            bytes: 0,
            tripped: false,
            sockets: new Set(),
            timer: setTimeout(() => revoke(active), message.deadlineAtMs - now),
          };
          clearTimeout(wait);
          grant = owned = active;
          writeFrame(socket, { ok: true });
          return;
        }
        if (grant !== owned || Date.now() >= owned.deadline) return revoke(owned);
        if (
          typeof message !== 'object' ||
          message === null ||
          !('op' in message) ||
          message.op !== 'stats'
        )
          return reject();
        const { bytes, limit, tripped } = owned;
        // 控制端沒在讀取時，關閉額度以免輸出持續堆在記憶體。
        if (!writeFrame(socket, { bytes, limit, tripped })) revoke(owned);
      },
      reject,
    );
  }

  function countDenial(): void {
    denied += 1;
    log?.('GATE_DENIED', denied);
  }

  function deny(socket: Socket): void {
    countDenial();
    socket.end(forbidden, () => socket.destroy());
  }

  function failUpstream(active: ActiveGrant): void {
    if (!usable(active)) return;
    log?.('GATE_UPSTREAM', active.bytes);
    revoke(active);
  }

  async function lookupAddress(active: ActiveGrant, request: GrantLookup): Promise<void> {
    lookupRunning = true;
    try {
      const addresses = await upstream.resolve();
      request.finish(addresses.every(isPublicGateAddress) ? addresses[0] : undefined);
    } catch {
      request.finish(null);
    } finally {
      lookupRunning = false;
      // 系統查詢可能在撤銷後才完成。只替目前額度啟動下一次查詢。
      const waiting = grant;
      if (waiting && waiting !== active && waiting.lookup && usable(waiting))
        void lookupAddress(waiting, waiting.lookup);
    }
  }

  function addressFor(active: ActiveGrant): Promise<AddressResult> {
    if (active.lookup) return active.lookup.result;
    let finish!: GrantLookup['finish'];
    const result = new Promise<AddressResult>((resolve) => {
      finish = resolve;
    });
    active.lookup = { result, finish };
    if (!lookupRunning) void lookupAddress(active, active.lookup);
    return result;
  }

  async function tunnel(
    client: Socket,
    active: ActiveGrant,
    head: Buffer,
    timeout: NodeJS.Timeout,
  ): Promise<void> {
    try {
      const address = await addressFor(active);
      if (client.destroyed || !usable(active)) return;
      if (address === null) return failUpstream(active);
      if (!address) {
        clearTimeout(timeout);
        deny(client);
        return;
      }

      const target = upstream.connect(address);
      track(target, active.sockets);
      target.allowHalfOpen = true;
      client.once('close', () => target.destroy());
      target.once('error', () => failUpstream(active));
      target.once('end', () => {
        if (target.bytesRead === 0) failUpstream(active);
      });
      target.once('close', () => {
        if (!client.destroyed) {
          if (target.bytesRead === 0) failUpstream(active);
          if (!target.readableEnded || !target.writableFinished) client.destroy();
        }
      });
      target.once('connect', () => {
        clearTimeout(timeout);
        if (!usable(active) || client.destroyed) return target.destroy();

        function forward(chunk: Buffer): void {
          if (!usable(active)) return;
          // 所有連線在同一個事件迴圈先扣再送，且不能只送超額區塊的一部分。
          if (chunk.length > active.limit - active.bytes) {
            active.tripped = true;
            for (const socket of active.sockets) socket.destroy();
            log?.('GATE_LIMIT', active.bytes);
            return;
          }
          active.bytes += chunk.length;
          if (!target.write(chunk)) {
            client.pause();
            target.once('drain', () => client.resume());
          }
        }

        client.write('HTTP/1.1 200 Connection established\r\n\r\n');
        target.pipe(client);
        client.once('end', () => target.end());
        client.on('data', forward);
        if (head.length) forward(head);
        if (!client.destroyed && !target.writableNeedDrain) client.resume();
      });
    } catch {
      if (!client.destroyed) failUpstream(active);
    }
  }

  function acceptData(socket: Socket): void {
    const active = grant;
    track(socket, active?.sockets);
    if (closed || !active || !usable(active)) return deny(socket);
    socket.allowHalfOpen = true;
    const timeout = setTimeout(() => {
      if (readingHeader) rejectHeader();
      else failUpstream(active);
    }, GATE_CONNECT_TIMEOUT_MS);
    socket.once('close', () => clearTimeout(timeout));
    let readingHeader = true;
    let pending = Buffer.alloc(0);
    const rejectHeader = () => {
      socket.off('data', readHeader);
      socket.off('end', rejectHeader);
      clearTimeout(timeout);
      deny(socket);
    };
    const readHeader = (chunk: Buffer) => {
      const combined = Buffer.concat([pending, chunk]);
      const end = combined.indexOf('\r\n\r\n');
      if (end < 0 && combined.length <= maxHeaderBytes) {
        pending = combined;
        return;
      }
      if (end < 0 || end + 4 > maxHeaderBytes || !isConnectHeader(combined.subarray(0, end))) {
        rejectHeader();
        return;
      }
      readingHeader = false;
      socket.off('data', readHeader);
      socket.off('end', rejectHeader);
      socket.pause();
      void tunnel(socket, active, combined.subarray(end + 4), timeout);
    };
    socket.once('end', rejectHeader);
    socket.on('data', readHeader);
  }

  const close = (): Promise<void> => {
    if (stopping) return stopping;
    closed = true;
    if (grant) revoke(grant);
    for (const socket of sockets.keys()) socket.destroy();
    stopping = Promise.all([stopServer(control), stopServer(data), ...sockets.values()]).then(
      () => undefined,
    );
    return stopping;
  };
  const listenerError = () => {
    log?.('GATE_LISTENER', 1);
    void close();
  };
  control.maxConnections = MAX_GATE_CONTROL_CONNECTIONS;
  data.maxConnections = MAX_GATE_DATA_CONNECTIONS;
  control.on('connection', acceptControl).on('drop', countDenial).on('error', listenerError);
  data.on('connection', acceptData).on('drop', countDenial).on('error', listenerError);

  return { close, snapshot: () => ({ denied, connections: sockets.size }) };
}
