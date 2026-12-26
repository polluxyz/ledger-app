/** systemd 啟用上傳量限制程式的入口。 */
import { createServer } from 'node:net';
import type { Server } from 'node:net';
import { createUploadGate } from './claude-cli/upload-gate';

export function uploadGateDescriptors(
  env: NodeJS.ProcessEnv,
  pid: number,
): { control: number; data: number } {
  const names = env.LISTEN_FDNAMES?.split(':');
  if (env.LISTEN_PID !== String(pid) || env.LISTEN_FDS !== '2' || names?.length !== 2)
    throw new Error('UPLOAD_GATE_ACTIVATION');
  const control = names.indexOf('control');
  const data = names.indexOf('data');
  if (control < 0 || data < 0) throw new Error('UPLOAD_GATE_ACTIVATION');
  return { control: 3 + control, data: 3 + data };
}

function listen(server: Server, fd: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const failed = () => reject(new Error('UPLOAD_GATE_ACTIVATION'));
    server.once('error', failed);
    server.listen({ fd }, () => {
      server.off('error', failed);
      resolve();
    });
  });
}

export async function runUploadGate(env: NodeJS.ProcessEnv): Promise<void> {
  const fds = uploadGateDescriptors(env, process.pid);
  const control = createServer({ allowHalfOpen: true });
  const data = createServer({ allowHalfOpen: true });
  const gate = createUploadGate({
    control,
    data,
    log: (code, count) => {
      if (code === 'GATE_LISTENER') process.exitCode = 1;
      // 日誌接收端寫不動時，避免把拒絕連線的計數堆在記憶體。
      if (!process.stderr.writableNeedDrain) process.stderr.write(`${code} ${count}\n`);
    },
  });
  try {
    await Promise.all([listen(control, fds.control), listen(data, fds.data)]);
  } catch {
    await gate.close();
    throw new Error('UPLOAD_GATE_ACTIVATION');
  }
  const stop = () => {
    // 系統 DNS 可能仍在等待。先關閉所有連線與接收端，再結束程序。
    void gate.close().then(() => process.exit());
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}

if (require.main === module) {
  void runUploadGate(process.env).catch(() => {
    process.stderr.write('UPLOAD_GATE_ACTIVATION\n');
    process.exitCode = 1;
  });
}
