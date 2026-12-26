/** systemd 每接一條連線就啟動本程序。匯入模組只提供組裝入口。 */
import { fstatSync, writeSync } from 'node:fs';
import { Socket } from 'node:net';
import { isAbsolute } from 'node:path';
import { hasUnsafeRecognizerDebug } from './claude-cli/import-recognizer-debug';
import {
  serveRecognizerConnection,
  type RecognizerConnectionDeps,
} from './claude-cli/import-recognizer-service';
import { encodeRecognizerFrame } from './claude-cli/import-recognizer-wire';
import { openProxy } from './claude-cli/upload-gate-proxy';
import { documentRecognition } from './imports/import-recognition-format';
import { tableSuggestion } from './imports/import-table-suggestion-format';

// 上傳上限與自動重送的驗收對應此版本。換版須重新驗收。
const expectedVersion = '2.1.358';

function productionDependencies(): RecognizerConnectionDeps | undefined {
  const executable = process.env.IMPORT_RECOGNIZER_EXECUTABLE;
  if (!executable || !isAbsolute(executable) || executable.includes('\0')) return undefined;
  return { executable, expectedVersion, document: documentRecognition, tableSuggestion, openProxy };
}

export async function runImportRecognizer(deps?: RecognizerConnectionDeps): Promise<void> {
  const configured =
    process.platform === 'linux' &&
    deps?.document &&
    deps.tableSuggestion &&
    deps.openProxy &&
    deps.executable &&
    deps.expectedVersion &&
    (deps.environment ?? process.env).CREDENTIALS_DIRECTORY;
  if (!configured) process.exitCode = 1;
  const shutdown = new AbortController();
  const terminate = () => shutdown.abort();
  process.on('SIGTERM', terminate);
  process.on('SIGINT', terminate);
  try {
    if (process.platform !== 'linux' || !fstatSync(0).isSocket()) {
      process.stderr.write('not_configured\n');
      process.exitCode = 1;
      return;
    }
    // StandardInput=socket 直接交付已連線的 fd 0，無需依賴程序辨識 LISTEN_FDS。
    if (hasUnsafeRecognizerDebug()) {
      process.exitCode = 1;
      // 直接寫入 fd 0，避免建立 Socket 時預讀資料或等候對端關閉。
      try {
        writeSync(0, encodeRecognizerFrame({ kind: 'error', code: 'not_configured' }));
      } catch {
        process.stderr.write('not_configured\n');
      }
      return;
    }
    const stream = new Socket({
      fd: 0,
      readable: true,
      writable: true,
      allowHalfOpen: true,
    });
    const signal = deps?.shutdown
      ? AbortSignal.any([shutdown.signal, deps.shutdown])
      : shutdown.signal;
    // 等候開場訊息後才回報缺少組裝，確保 API 能區分故障與忙碌。
    await serveRecognizerConnection(
      stream,
      configured
        ? { ...deps, shutdown: signal }
        : {
            shutdown: signal,
          },
    );
  } catch {
    process.stderr.write(configured ? 'process_failed\n' : 'not_configured\n');
    process.exitCode = 1;
  } finally {
    process.removeListener('SIGTERM', terminate);
    process.removeListener('SIGINT', terminate);
  }
}

if (require.main === module) void runImportRecognizer(productionDependencies());
