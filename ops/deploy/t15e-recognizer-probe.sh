#!/bin/sh
# 在匯入單元內驗收隔離。只讀虛構標記或測試連線，不啟動推論。
set -eu

if [ "${1:-}" = gate-network ]; then
  exec /opt/node/bin/node - >&2 <<'JS'
const { networkInterfaces } = require('node:os');
const { productionUpstream } = require('./dist/claude-cli/upload-gate-address.js');

async function probe() {
  const interfaces = Object.keys(networkInterfaces());
  if (interfaces.length === 0) throw Error('no-interface');
  console.error('t15e-gate-interfaces', interfaces.join(','));
  const addresses = await productionUpstream.resolve();
  if (addresses.length === 0) throw Error('no-checked-address');
  console.error('t15e-gate-dns', addresses.map(({ address }) => address).join(','));
}
probe().catch(() => { console.error('t15e-gate-network-failed'); process.exitCode = 1; });
JS
fi

if [ -n "${T15E_MODEL_BINARY:-}" ]; then
  case "$T15E_MODEL_BINARY" in
    /*) exec "$T15E_MODEL_BINARY" --version >&2 ;;
    *) exit 1 ;;
  esac
fi

if [ -n "${T15E_CONNECT_CASE:-}" ]; then
  exec /opt/node/bin/node - >&2 <<'JS'
const net = require('node:net');
const { DATA_SOCKET_PATH } = require('./dist/claude-cli/upload-gate-protocol.js');
const { GATE_HOST, GATE_PORT } = require('./dist/claude-cli/upload-gate-address.js');
const testCase = process.env.T15E_CONNECT_CASE;
if (!['no-grant', 'bad-target', 'allowed'].includes(testCase)) process.exit(1);
const target = testCase === 'bad-target' ? 'example.invalid' : GATE_HOST;
const expected = testCase === 'allowed' ? 200 : 403;
const socket = net.createConnection(DATA_SOCKET_PATH);
let reply = '';
let receivedStatus = false;
let completed = false;
let holdTimer;
const replyTimer = setTimeout(() => socket.destroy(Error('timeout')), 10000);
// 無額度時服務在讀取請求前就回覆，避免寫入已關閉的連線。
if (testCase !== 'no-grant') {
  socket.once('connect', () => socket.write(`CONNECT ${target}:${GATE_PORT} HTTP/1.1\r\n\r\n`));
}
socket.on('data', (chunk) => {
  if (receivedStatus) return;
  reply += chunk.toString('latin1');
  if (reply.length > 2048) return socket.destroy(Error('long-reply'));
  if (!reply.includes('\r\n\r\n')) return;
  const status = Number(/^HTTP\/1\.[01] (\d{3}) /.exec(reply)?.[1]);
  if (status !== expected) return socket.destroy(Error('unexpected-status'));
  receivedStatus = true;
  clearTimeout(replyTimer);
  console.error('t15e-connect', testCase, status);
  if (status === 200) {
    holdTimer = setTimeout(() => {
      completed = true;
      console.error('t15e-connect-held');
      socket.destroy();
    }, 6000);
  } else {
    completed = true;
    socket.destroy();
  }
});
socket.once('end', () => socket.destroy());
socket.on('error', () => { console.error('t15e-connect-failed', testCase); process.exitCode = 1; });
socket.once('close', () => {
  clearTimeout(replyTimer);
  clearTimeout(holdTimer);
  if (completed) return;
  if (receivedStatus && testCase === 'allowed') console.error('t15e-connect-early-close');
  process.exitCode = 1;
});
JS
fi

printf 't15e-exec-start\n' >&2
test "${NODE_DEBUG+x}" != x
printf 't15e-node-debug-unset\n' >&2
credential="$CREDENTIALS_DIRECTORY/claude-oauth-token"
mode=$(stat -c '%a' "$credential")
case "$mode" in 400|440) ;; *) exit 1 ;; esac
test -r "$credential"
test -s "$credential"
head -c 1 -- "$credential" >/dev/null
printf 't15e-credential-readable mode=%s\n' "$mode" >&2

# 舊實例的掛載若仍存在，這裡要失敗並且不印就緒。
marker_path=/tmp/t15e-fictional-marker
test ! -e "$marker_path"
printf 't15e-private-tmp-empty\n' >&2
IFS= read -r marker
test -n "$marker"
printf '%s\n' "$marker" >"$marker_path"
unset marker

trap 'exit 0' TERM
(
  trap '' TERM
  printf 't15e-ready\n' >&2
  exec /usr/bin/sleep 120
) &
wait "$!"
