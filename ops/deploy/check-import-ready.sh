#!/bin/sh
# 切版與 T15e 共用。核對限制程式的發布版本，再以 API 帳號查驗協定。
set -eu

release=$(realpath -e -- "${1:?請傳入目標發布目錄}")
node=$(realpath -e -- "${2:?請傳入目標 Node 執行檔}")
pid=$(systemctl show -p MainPID --value ledger-upload-gate.service)
test "$pid" -gt 0
test "$(readlink -e "/proc/$pid/exe")" = "$node"
test "$(readlink -e "/proc/$pid/cwd")" = "$release/apps/api"

cd "$release/apps/api"
runuser -u ledger -- "$node" - <<'JS'
const { createConnection } = require('node:net');
const { openGrant } = require('./dist/claude-cli/upload-gate-client.js');
const {
  RecognizerFrame, encodeRecognizerFrame, readySchema, recognizerVersion,
} = require('./dist/claude-cli/import-recognizer-wire.js');

async function checkGrant() {
  const signal = AbortSignal.timeout(10000);
  const grant = await openGrant({ limitBytes: 4096, deadlineAtMs: Date.now() + 10000, signal });
  try {
    const stats = await grant.stats();
    if (stats.limit !== 4096 || stats.bytes !== 0 || stats.tripped) throw Error('grant-stats');
  } finally {
    grant.close();
  }
}

function checkRecognizer() {
  return new Promise((resolve, reject) => {
    const socket = createConnection('/run/ledger-import-recognizer/recognizer.sock');
    const frame = new RecognizerFrame(256);
    let ready = false;
    const timer = setTimeout(() => socket.destroy(Error('timeout')), 15000);
    socket.once('connect', () => socket.write(encodeRecognizerFrame({
      version: recognizerVersion, deadlineAtMs: Date.now() + 15000,
    })));
    socket.on('data', (chunk) => {
      try {
        const reply = frame.push(chunk);
        if (!reply) return;
        if (reply.trailingBytes || !readySchema.safeParse(reply.value).success) throw Error('reply');
        ready = true;
        socket.destroy();
      } catch (error) {
        socket.destroy(error);
      }
    });
    socket.once('error', reject);
    socket.once('close', () => {
      clearTimeout(timer);
      if (ready) resolve();
      else reject(Error('no READY'));
    });
  });
}

async function main() {
  await checkGrant();
  console.log('import-grant-ok');
  await checkRecognizer();
  console.log('import-recognizer-ready');
}
main().catch(() => { console.error('import-readiness-failed'); process.exitCode = 1; });
JS

# 若查驗期間服務重啟，重新查驗新程序。
test "$(systemctl show -p MainPID --value ledger-upload-gate.service)" = "$pid"
