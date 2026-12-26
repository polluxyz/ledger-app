/** systemd 每接一條連線就啟動本程序。匯入模組只提供組裝入口。 */
import { Socket } from 'node:net';
import {
  serveRecognizerConnection,
  type RecognizerConnectionDeps,
} from './claude-cli/import-recognizer-service';

export async function runImportRecognizer(deps?: RecognizerConnectionDeps): Promise<void> {
  if (
    process.platform !== 'linux' ||
    !deps?.document ||
    !deps.tableSuggestion ||
    !deps.openProxy ||
    !deps.executable ||
    !deps.expectedVersion ||
    !(deps.environment ?? process.env).CREDENTIALS_DIRECTORY
  ) {
    process.stderr.write('not_configured\n');
    process.exitCode = 1;
    return;
  }
  const shutdown = new AbortController();
  const terminate = () => shutdown.abort();
  process.on('SIGTERM', terminate);
  process.on('SIGINT', terminate);
  try {
    // StandardInput=socket 直接交付已連線的 fd 0，無需依賴程序辨識 LISTEN_FDS。
    const stream = new Socket({ fd: 0, readable: true, writable: true, allowHalfOpen: true });
    const signal = deps.shutdown
      ? AbortSignal.any([shutdown.signal, deps.shutdown])
      : shutdown.signal;
    await serveRecognizerConnection(stream, { ...deps, shutdown: signal });
  } catch {
    process.stderr.write('process_failed\n');
    process.exitCode = 1;
  } finally {
    process.removeListener('SIGTERM', terminate);
    process.removeListener('SIGINT', terminate);
  }
}

// 後續在此組裝正式 operation 與限制程式。缺少任何一項時拒絕啟動。
if (require.main === module) void runImportRecognizer();
