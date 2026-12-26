/** 在辨識程序的本機網路提供轉送至資料連線檔的臨時埠。 */
import { createConnection, createServer } from 'node:net';
import type { Socket } from 'node:net';
import { DATA_SOCKET_PATH, MAX_GATE_DATA_CONNECTIONS } from './upload-gate-protocol';

export async function openProxy(
  path = DATA_SOCKET_PATH,
): Promise<{ proxyUrl: string; close(): Promise<void>; snapshot(): { denied: number } }> {
  const sockets = new Map<Socket, Promise<void>>();
  let denied = 0;
  function track(socket: Socket, peer: Socket): void {
    sockets.set(
      socket,
      new Promise((resolve) =>
        socket.once('close', () => {
          sockets.delete(socket);
          // 正常半關閉時，讓 pipe 把已收到的資料送完。
          if (!socket.readableEnded || !socket.writableFinished) peer.destroy();
          resolve();
        }),
      ),
    );
    socket.on('error', () => {
      socket.destroy();
      peer.destroy();
    });
  }

  const server = createServer({ allowHalfOpen: true }, (client) => {
    const data = createConnection({ path, allowHalfOpen: true });
    track(client, data);
    track(data, client);
    client.pipe(data).pipe(client);
  });
  server.maxConnections = MAX_GATE_DATA_CONNECTIONS;
  server.on('drop', () => {
    denied += 1;
  });

  let stopping: Promise<void> | undefined;
  function close(): Promise<void> {
    if (stopping) return stopping;
    for (const socket of sockets.keys()) socket.destroy();
    const listener = new Promise<void>((resolve) => server.close(() => resolve()));
    stopping = Promise.all([listener, ...sockets.values()]).then(() => undefined);
    return stopping;
  }

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
  } catch {
    await close();
    throw new Error('UPLOAD_GATE_PROXY_UNAVAILABLE');
  }
  server.on('error', () => void close());
  const address = server.address();
  if (!address || typeof address === 'string') {
    await close();
    throw new Error('UPLOAD_GATE_PROXY_UNAVAILABLE');
  }
  return { proxyUrl: `http://127.0.0.1:${address.port}`, close, snapshot: () => ({ denied }) };
}
