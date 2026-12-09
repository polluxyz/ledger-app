#!/usr/bin/env bash
# 檢查項目用 bash -c 加單引號傳指令，函式也當成參數傳給 expect，所以關掉這 2 項檢查。
# shellcheck disable=SC2016,SC2317
# 備份腳本的情境檢查（R5 plan §3，SC-BK1～SC-BK9，加上 SC-BK11 在主機上的部分）。
#
# 在記帳 VM 上以 root 執行，一次跑完全部情境，最後印出通過與失敗的數量。
# 有任何一項失敗就回傳 1。
#
# 用法：sudo bash ops/backup/test/local-check.sh <測試埠> <來源資料庫> <NFS 測試目錄>
#
# 安全界線（部署 spec 決策 541）：
# - 只連參數指定的測試 cluster。埠是 5432 時直接中止，不碰正式 cluster。
# - 對來源資料庫只讀。唯一會建立與刪除的資料庫是演練腳本固定的 ledger_restore_drill。
# - 每次執行都新建 1 個工作目錄與 1 個 NFS 子目錄，金鑰、設定檔、模擬的異地資料夾
#   都放在裡面。不讀也不寫正式的 /etc/ledger-backup、/var/lib/ledger-backup。
# - 受測腳本是這個版本庫的 ops/backup/*.sh。先複製到工作目錄，postgres 才讀得到。
# - 結束時不刪測試物，只印出清單。開發者確認後再刪。
#
# 為什麼要 root：空間不足的情境要掛 1 個 1 MB 的 tmpfs。其他動作都換成 postgres 執行。

set -uo pipefail
umask 077

readonly PROD_PORT=5432
readonly DRILL_DB='ledger_restore_drill'
readonly REAL_PG_BIN="${LEDGER_CHECK_PG_BIN:-/usr/lib/postgresql/18/bin}"
readonly APP_DIR="${LEDGER_CHECK_APP_DIR:-/opt/ledger/current}"

stop() {
  printf '中止：%s\n' "$*" >&2
  exit 2
}

[ "$#" -eq 3 ] || stop '用法：local-check.sh <測試埠> <來源資料庫> <NFS 測試目錄>'
readonly PORT="$1" SRC_DB="$2" NFS_BASE="$3"

[ "$(id -u)" -eq 0 ] || stop '請用 sudo 執行。'
[[ "$PORT" =~ ^[1-9][0-9]*$ ]] || stop '測試埠要是正整數。'
[ "$PORT" -ne "$PROD_PORT" ] || stop "測試埠不能是 ${PROD_PORT}（正式 cluster）。"
[[ "$SRC_DB" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || stop '來源資料庫的名稱格式不對。'
[ "$SRC_DB" != "$DRILL_DB" ] || stop "來源資料庫不能是 ${DRILL_DB}。"
[[ "$NFS_BASE" == /* ]] || stop 'NFS 測試目錄要是絕對路徑。'
for tool in age age-keygen rclone runuser sha256sum truncate mount umount; do
  command -v "$tool" >/dev/null || stop "找不到 ${tool}。"
done

REPO="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/../../.." && pwd)"
readonly REPO
readonly SRC_DIR="$REPO/ops/backup"
[ -f "$SRC_DIR/lib.sh" ] || stop "找不到 $SRC_DIR/lib.sh。"
cd /

# 換成 postgres 執行。HOME 一起換，工具才不會去讀 root 的家目錄。
as_pg() {
  runuser -u postgres -- env HOME=/var/lib/postgresql "$@"
}

pg_query() {
  as_pg "$REAL_PG_BIN/psql" -X -q -A -t -v ON_ERROR_STOP=1 -p "$PORT" -d "$1" -c "$2"
}

[ "$(pg_query "$SRC_DB" 'SELECT 1;' 2>/dev/null)" = '1' ] ||
  stop "postgres 連不到埠 ${PORT} 的 ${SRC_DB}。"
[ "$(as_pg stat -f -c %T "$NFS_BASE" 2>/dev/null)" = 'nfs' ] ||
  stop "$NFS_BASE 不是 NFS，或 postgres 讀不到。"

# ---- 測試物 ----

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
WORK="$(mktemp -d /var/lib/ledger-bk-check.XXXXXX)"
readonly STAMP WORK
readonly NFS="$NFS_BASE/local-check-$STAMP"
readonly SUT="$WORK/sut"
readonly CONF_DIR="$WORK/conf"
readonly STATE="$WORK/state"
readonly LOG_DIR="$WORK/log"
readonly DRIVE_DIR="$WORK/fake-drive/ledger-backup"
readonly TINY="$WORK/tiny"
readonly NOT_NFS="$WORK/not-nfs"
readonly KEEP="$WORK/keep"

cleanup() {
  if mountpoint -q "$TINY" 2>/dev/null; then
    umount "$TINY" || printf '警告：卸載不了 %s，請手動卸載。\n' "$TINY" >&2
  fi
}
trap cleanup EXIT

chown postgres:postgres "$WORK"
mkdir "$SUT" "$LOG_DIR"
chmod 755 "$SUT"
install -m 755 "$SRC_DIR"/ledger-backup.sh "$SRC_DIR"/ledger-backup-status.sh \
  "$SRC_DIR"/ledger-restore-drill.sh "$SUT"/
install -m 644 "$SRC_DIR"/lib.sh "$SUT"/
as_pg mkdir -m 700 "$CONF_DIR" "$STATE" "$WORK/fake-drive" "$DRIVE_DIR" "$TINY" \
  "$NOT_NFS" "$KEEP" "$WORK/pg-trunc" "$WORK/immutable" "$NFS" ||
  stop '建不了測試目錄。'

# 測試專用的 age 金鑰。第 2 把用來確認「沒有正確私鑰就解不開」。
age-keygen -o "$WORK/age-key.txt" 2>/dev/null
age-keygen -o "$WORK/age-wrong-key.txt" 2>/dev/null
AGE_PUBLIC="$(age-keygen -y "$WORK/age-key.txt")"
readonly AGE_PUBLIC

# 用 rclone 的本機資料夾模擬 Google Drive。
printf '[fake-drive]\ntype = local\n' >"$STATE/rclone.conf"
chown postgres:postgres "$STATE/rclone.conf"
readonly REMOTE="fake-drive:$DRIVE_DIR"

# 截斷用的工具目錄：pg_dump 先照常匯出，再把檔案截掉一半；其他工具用真的。
for tool in psql pg_dumpall pg_restore createdb dropdb; do
  ln -s "$REAL_PG_BIN/$tool" "$WORK/pg-trunc/$tool"
done
cat >"$WORK/pg-trunc/pg_dump" <<EOF
#!/usr/bin/env bash
set -euo pipefail
"$REAL_PG_BIN/pg_dump" "\$@"
for arg in "\$@"; do
  case "\$arg" in
    --file=*)
      file="\${arg#--file=}"
      truncate -s "\$((\$(stat -c %s "\$file") / 2))" "\$file"
      ;;
  esac
done
EOF
chmod 755 "$WORK/pg-trunc" "$WORK/pg-trunc/pg_dump"

readonly BASE_CONF=(
  "DATABASE=$SRC_DB"
  "PGPORT=$PORT"
  "PG_BIN=$REAL_PG_BIN"
  "BACKUP_DIR=$NFS"
  'BACKUP_FS_TYPE=nfs'
  "STATE_DIR=$STATE"
  "AGE_RECIPIENT=$AGE_PUBLIC"
  "RCLONE_REMOTE=$REMOTE"
  "APP_DIR=$APP_DIR"
)

# 寫 1 份設定檔並印出路徑。後面的行會蓋掉前面同名的設定。
# 用法：write_conf <名稱> [KEY=value]...
write_conf() {
  local file="$CONF_DIR/$1.conf"
  shift
  printf '%s\n' "${BASE_CONF[@]}" "$@" >"$file"
  chown postgres:postgres "$file"
  chmod 600 "$file"
  printf '%s\n' "$file"
}

# ---- 檢查的工具 ----

passed=0
failed=0
RUN_LOG=''
RUN_RC=0

ok() {
  passed=$((passed + 1))
  printf '通過　%s\n' "$1"
}

# 失敗時印出最近 1 次執行的輸出，方便直接看原因。
ng() {
  failed=$((failed + 1))
  printf '失敗　%s\n' "$1"
  if [ -n "$RUN_LOG" ] && [ -f "$RUN_LOG" ]; then
    tail -n 15 "$RUN_LOG" | sed 's/^/        | /'
  fi
}

# 用法：expect <說明> <指令>...。指令回傳 0 就算通過。
expect() {
  local desc="$1"
  shift
  if "$@"; then ok "$desc"; else ng "$desc"; fi
}

expect_eq() {
  if [ "$2" = "$3" ]; then
    ok "$1"
  else
    ng "$1（實際：$2；預期：$3）"
  fi
}

run_failed() { [ "$RUN_RC" -ne 0 ]; }
run_ok() { [ "$RUN_RC" -eq 0 ]; }
log_has() { grep -q -- "$1" "$RUN_LOG"; }

# 以 postgres 執行受測腳本，輸出存進紀錄檔，結束碼放進 RUN_RC。
# 用法：run_sut <紀錄檔代號> <設定檔> <腳本> [參數]...
run_sut() {
  local id="$1" conf="$2" script="$3"
  shift 3
  RUN_LOG="$LOG_DIR/$id.out"
  RUN_RC=0
  as_pg env "LEDGER_BACKUP_CONF=$conf" bash "$SUT/$script" "$@" >"$RUN_LOG" 2>&1 || RUN_RC=$?
}

# 備份名稱精確到秒，先等 1 秒，連續 2 次備份才不會同名。
run_backup() {
  sleep 1
  run_sut "$1" "$2" ledger-backup.sh
}

nfs_files() { as_pg ls -1A "$NFS"; }
dir_files() { ls -1A "$1"; }
drive_files() { dir_files "$DRIVE_DIR"; }
count_lines() { grep -c . || true; }
state_sum() {
  cat "$STATE/last-local-success" "$STATE/last-offsite-success" 2>/dev/null | sha256sum
}
state_name() { sed -n 's/^name=//p' "$STATE/$1" 2>/dev/null; }
latest_backup() { nfs_files | sed -n 's/\.sha256$//p' | sort | tail -n 1; }
complete_sets() { nfs_files | grep -c '\.sha256$' || true; }
drill_db_count() {
  pg_query postgres "SELECT count(*) FROM pg_database WHERE datname = '$DRILL_DB';"
}
hours_ago() { date -u -d "$1 hours ago" +%Y-%m-%dT%H:%M:%SZ; }

section() { printf '\n== %s ==\n' "$1"; }

CONF="$(write_conf base)"
readonly CONF

printf '工作目錄：%s\nNFS 目錄：%s\n來源：埠 %s 的 %s\n' "$WORK" "$NFS" "$PORT" "$SRC_DB"

# ---- shellcheck ----

section 'shellcheck'
if command -v shellcheck >/dev/null; then
  RUN_LOG="$LOG_DIR/shellcheck.out"
  RUN_RC=0
  (cd "$REPO" && shellcheck -x ops/backup/*.sh ops/backup/test/local-check.sh) \
    >"$RUN_LOG" 2>&1 || RUN_RC=$?
  expect 'shellcheck 沒有警告' run_ok
else
  printf '略過　這台主機沒有 shellcheck\n'
fi

# ---- SC-BK1 完整流程 ----

section 'SC-BK1 完整流程'
run_backup bk1 "$CONF"
expect '備份的結束碼是 0' run_ok
NAME1="$(state_name last-local-success)"
expect_eq 'NAS 目錄剛好是這份備份的 4 個檔' "$(nfs_files | sort | tr '\n' ' ')" \
  "$NAME1.dump $NAME1.globals.sql $NAME1.meta $NAME1.sha256 "
expect_eq 'NAS 的 4 個檔權限都是 600' \
  "$(as_pg stat -c %a "$NFS/$NAME1.dump" "$NFS/$NAME1.globals.sql" "$NFS/$NAME1.meta" "$NFS/$NAME1.sha256" | sort -u)" '600'
expect_eq '異地資料夾有 4 個檔' "$(drive_files | count_lines)" '4'
expect_eq '異地資料夾沒有 .age 以外的檔' "$(drive_files | grep -vc '\.age$' || true)" '0'
expect_eq '異地狀態檔記的是同一份' "$(state_name last-offsite-success)" "$NAME1"
as_pg cat "$NFS/$NAME1.meta" >"$KEEP/bk1.meta"
expect '說明檔有 migration、app_commit、筆數' bash -c \
  'grep -q "^migration=" "$1" && grep -q "^app_commit=" "$1" && grep -q "^table\." "$1"' _ "$KEEP/bk1.meta"
expect 'SHA-256 比對通過' as_pg bash -c 'cd "$1" && sha256sum --check --strict --quiet "$2.sha256"' _ "$NFS" "$NAME1"

# ---- SC-BK2 掛載與空間 ----

section 'SC-BK2 掛載檢查與空間'
before="$(state_sum)"
run_backup bk2-notnfs "$(write_conf notnfs "BACKUP_DIR=$NOT_NFS")"
expect '目的地不是 NFS 時結束碼非 0' run_failed
expect '訊息指出檔案系統不是 nfs' log_has '不是 nfs'
expect_eq '目的地沒有新檔' "$(dir_files "$NOT_NFS" | count_lines)" '0'

if mount -t tmpfs -o "size=1m,mode=700,uid=$(id -u postgres),gid=$(id -g postgres)" tmpfs "$TINY"; then
  run_backup bk2-space "$(write_conf tiny "BACKUP_DIR=$TINY" 'BACKUP_FS_TYPE=tmpfs')"
  expect '空間不足時結束碼非 0' run_failed
  expect '訊息指出空間不到資料庫的 2 倍' log_has '的 2 倍'
  expect_eq '目的地沒有新檔' "$(dir_files "$TINY" | count_lines)" '0'
  umount "$TINY"
else
  RUN_LOG=''
  ng '掛不上 1 MB 的 tmpfs，空間不足的情境沒有跑'
fi
expect_eq '2 個狀態檔都沒變' "$(state_sum)" "$before"

# ---- SC-BK3 截斷檔 ----

section 'SC-BK3 截斷的備份檔被擋下'
before="$(state_sum)"
nfs_before="$(nfs_files)"
drive_before="$(drive_files)"
run_backup bk3 "$(write_conf trunc "PG_BIN=$WORK/pg-trunc")"
expect '結束碼非 0' run_failed
expect '失敗在「檢查備份檔」' log_has '失敗：步驟「檢查備份檔」'
expect_eq 'NAS 的檔案清單不變（沒有正式檔、沒有暫存檔）' "$(nfs_files)" "$nfs_before"
expect_eq '異地的檔案清單不變' "$(drive_files)" "$drive_before"
expect_eq '2 個狀態檔都沒變' "$(state_sum)" "$before"

# ---- SC-BK7 中斷殘檔 ----

section 'SC-BK7 上次中斷留下的暫存檔'
as_pg touch "$NFS/ledger-20000101T000000Z.dump.partial"
run_backup bk7 "$CONF"
expect '結束碼是 0' run_ok
expect '印出已刪除暫存檔' log_has '已刪除上次留下的暫存檔'
expect_eq 'NAS 沒有 .partial' "$(nfs_files | grep -c '\.partial$' || true)" '0'
expect_eq '異地只多這次的 4 個檔' "$(drive_files | count_lines)" '8'
expect_eq '異地沒有 2000 年的檔' "$(drive_files | grep -c '20000101' || true)" '0'
NAME7="$(state_name last-local-success)"

# ---- SC-BK4 加密 ----

section 'SC-BK4 加密'
RUN_LOG="$LOG_DIR/bk4-wrong-key.out"
RUN_RC=0
age --decrypt -i "$WORK/age-wrong-key.txt" -o "$KEEP/wrong.dump" "$DRIVE_DIR/$NAME7.dump.age" \
  >"$RUN_LOG" 2>&1 || RUN_RC=$?
expect '用另一把私鑰解密失敗' run_failed
RUN_LOG="$LOG_DIR/bk4-right-key.out"
RUN_RC=0
age --decrypt -i "$WORK/age-key.txt" -o "$KEEP/right.dump" "$DRIVE_DIR/$NAME7.dump.age" \
  >"$RUN_LOG" 2>&1 || RUN_RC=$?
expect '用正確的私鑰解密成功' run_ok
expect_eq '解密後的 SHA-256 與 NAS 上的相同' \
  "$(sha256sum <"$KEEP/right.dump" 2>/dev/null)" "$(as_pg cat "$NFS/$NAME7.dump" | sha256sum)"
rm -f "$KEEP/wrong.dump" "$KEEP/right.dump"

# ---- SC-BK5 不覆寫、不同步刪除 ----

section 'SC-BK5 不覆寫、不同步刪除'
expect '備份腳本用 rclone copy --immutable，沒有用 rclone sync' bash -c \
  'grep -q "^rclone copy --immutable " "$1" && ! grep -q "^[[:space:]]*rclone sync" "$1"' _ "$SUT/ledger-backup.sh"
remote_sum="$(sha256sum <"$DRIVE_DIR/$NAME7.meta.age")"
as_pg bash -c 'printf "different\n" >"$1"' _ "$WORK/immutable/$NAME7.meta.age"
RUN_LOG="$LOG_DIR/bk5-immutable.out"
RUN_RC=0
as_pg env "RCLONE_CACHE_DIR=$STATE/rclone-cache" rclone copy --immutable \
  --config "$STATE/rclone.conf" "$WORK/immutable" "$REMOTE" >"$RUN_LOG" 2>&1 || RUN_RC=$?
expect '上傳同名但內容不同的檔會失敗' run_failed
expect_eq '異地那個檔的內容不變' "$(sha256sum <"$DRIVE_DIR/$NAME7.meta.age")" "$remote_sum"

as_pg rm -f "$NFS/$NAME1.sha256" "$NFS/$NAME1.dump" "$NFS/$NAME1.globals.sql" "$NFS/$NAME1.meta"
run_backup bk5-nosync "$CONF"
expect '刪掉 NAS 上第 1 份後，再備份的結束碼是 0' run_ok
expect_eq '異地第 1 份的 4 個檔都還在' "$(drive_files | grep -c "^$NAME1\." || true)" '4'

# ---- 上傳失敗（決策 388 (b)）----

section '上傳失敗時只更新本機狀態'
offsite_before="$(state_name last-offsite-success)"
run_backup upload-fail "$(write_conf noremote 'RCLONE_REMOTE=no-such-remote:x')"
expect '結束碼非 0' run_failed
expect '失敗在「上傳」' log_has '失敗：步驟「上傳」'
expect_eq '異地狀態檔停在上一次' "$(state_name last-offsite-success)" "$offsite_before"
expect '本機狀態檔更新成這次的備份' test "$(state_name last-local-success)" != "$offsite_before"
expect_eq '本機狀態檔記的是 NAS 上最新的 1 份' "$(state_name last-local-success)" "$(latest_backup)"

# ---- SC-BK6 保留 ----

section 'SC-BK6 保留'
RUN_LOG=''
# 用固定的「現在」：2027-01-15 12:00 UTC。名稱是它之前連續 222 天、每天 17:30 UTC。
SELECT_OUT="$(
  # shellcheck source=ops/backup/lib.sh
  . "$SUT/lib.sh"
  now="$(date -u -d '2027-01-15 12:00:00' +%s)"
  day_names() {
    local i
    for ((i = $1; i >= 1; i--)); do
      date -u -d "@$((now - i * 86400 + 19800))" +ledger-%Y%m%dT%H%M%SZ
    done
  }
  old3=$'ledger-20200101T173000Z\nledger-20200102T173000Z\nledger-20200103T173000Z'
  printf 'local10=%s\n' "$(day_names 10 | select_local_deletions 7 3 | tr '\n' ' ')"
  printf 'local_first3=%s\n' "$(day_names 10 | head -n 3 | tr '\n' ' ')"
  printf 'local_old3=%s\n' "$(select_local_deletions 7 3 <<<"$old3" | count_lines)"
  printf 'local_min=%s\n' "$(day_names 5 | select_local_deletions 1 3 | count_lines)"
  printf 'offsite_old3=%s\n' "$(select_offsite_deletions "$now" 14 6 3 <<<"$old3" | count_lines)"
  deleted="$(day_names 222 | select_offsite_deletions "$now" 14 6 3)"
  printf 'offsite_deleted=%s\n' "$(count_lines <<<"$deleted")"
  printf 'offsite_kept_old=%s\n' \
    "$(comm -23 <(day_names 222 | sort) <(sort <<<"$deleted") | head -n 5 | cut -c 8-15 | tr '\n' ' ')"
  printf 'offsite_kept_recent=%s\n' \
    "$(comm -23 <(day_names 222 | sort) <(sort <<<"$deleted") | tail -n +6 | count_lines)"
  printf 'offsite_bad_name=%s\n' \
    "$(printf 'not-a-backup\n%s\n' "$old3" | select_offsite_deletions "$now" 14 6 1 | grep -c 'not-a-backup' || true)"
)"
select_value() { sed -n "s/^$1=//p" <<<"$SELECT_OUT"; }
expect_eq '本機：10 份留 7 份，刪最舊的 3 份' "$(select_value local10)" "$(select_value local_first3)"
expect_eq '本機：只有 3 份很舊的，刪 0 份' "$(select_value local_old3)" '0'
expect_eq '本機：KEEP_LOCAL 比 KEEP_MIN 小時照 KEEP_MIN（5 份刪 2 份）' "$(select_value local_min)" '2'
expect_eq '異地：只有 3 份很舊的，刪 0 份' "$(select_value offsite_old3)" '0'
expect_eq '異地：222 份刪 203 份' "$(select_value offsite_deleted)" '203'
expect_eq '異地：14 天以前只留 5 個月各自最早的 1 份' "$(select_value offsite_kept_old)" \
  '20260801 20260901 20261001 20261101 20261201 '
expect_eq '異地：最近 14 天的 14 份都留' "$(select_value offsite_kept_recent)" '14'
expect_eq '異地：名稱格式不對的檔不會被刪' "$(select_value offsite_bad_name)" '0'

nfs_before="$(nfs_files)"
run_backup bk6-fail "$(write_conf trunc-keep2 "PG_BIN=$WORK/pg-trunc" 'KEEP_LOCAL=2' 'KEEP_MIN=2')"
expect '備份失敗時結束碼非 0' run_failed
expect_eq '備份失敗時 NAS 的舊檔 1 個都沒刪' "$(nfs_files)" "$nfs_before"
run_backup bk6-ok "$(write_conf keep2 'KEEP_LOCAL=2' 'KEEP_MIN=2')"
expect '備份成功時結束碼是 0' run_ok
expect_eq '備份成功後 NAS 剩最新的 2 份' "$(complete_sets)" '2'
expect_eq 'NAS 剩 8 個檔' "$(nfs_files | count_lines)" '8'
expect_eq '留下的包含這次的備份' "$(latest_backup)" "$(state_name last-local-success)"

# ---- SC-BK8 檢查指令 ----

section 'SC-BK8 檢查指令'
for file in last-local-success last-offsite-success; do
  cp -p "$STATE/$file" "$KEEP/$file"
done
# 用法：set_state <本機幾小時前> <異地幾小時前> [演練結果]
set_state() {
  as_pg bash -c 'printf "time=%s\nname=x\n" "$2" >"$1/last-local-success"
    printf "time=%s\nname=x\n" "$3" >"$1/last-offsite-success"
    printf "time=%s\nname=x\nresult=%s\nseconds=1\n" "$4" "$5" >"$1/last-drill"' \
    _ "$STATE" "$(hours_ago "$1")" "$(hours_ago "$2")" "$(hours_ago 1)" "${3:-ok}"
}
set_state 1 25
run_sut bk8-fresh "$CONF" ledger-backup-status.sh
expect '都在 26 小時內：結束碼 0' run_ok
expect_eq '都在 26 小時內：沒有警告' "$(grep -c '警告' "$RUN_LOG" || true)" '0'
expect_eq '印出 3 行' "$(count_lines <"$RUN_LOG")" '3'
set_state 1 27
run_sut bk8-offsite "$CONF" ledger-backup-status.sh
expect '異地 27 小時前：結束碼非 0' run_failed
expect '異地那行有警告' log_has '^警告（超過 26 小時）：異地副本'
expect_eq '只有 1 行警告' "$(grep -c '警告' "$RUN_LOG" || true)" '1'
set_state 27 1
run_sut bk8-local "$CONF" ledger-backup-status.sh
expect '本機 27 小時前：結束碼非 0' run_failed
expect '本機那行有警告' log_has '^警告（超過 26 小時）：本機備份'
set_state 1 1
rm -f "$STATE/last-offsite-success"
run_sut bk8-missing "$CONF" ledger-backup-status.sh
expect '缺異地狀態檔：結束碼非 0' run_failed
expect '缺異地狀態檔：印出沒有紀錄' log_has '^警告：異地副本：沒有紀錄'
for file in last-local-success last-offsite-success; do
  cp -p "$KEEP/$file" "$STATE/$file"
done
rm -f "$STATE/last-drill"

# ---- SC-BK9 每月演練 ----

section 'SC-BK9 每月演練'
LATEST="$(latest_backup)"
run_sut bk9-ok "$CONF" ledger-restore-drill.sh
expect '演練的結束碼是 0' run_ok
expect '印出演練成功' log_has "^演練成功：$LATEST"
expect_eq '狀態檔 result=ok' "$(sed -n 's/^result=//p' "$STATE/last-drill")" 'ok'
expect_eq '暫存資料庫已刪' "$(drill_db_count)" '0'

as_pg cp -p "$NFS/$LATEST.meta" "$NFS/$LATEST.sha256" "$KEEP/"
as_pg sed -i '0,/^\(table\.[^=]*\)=.*/s//\1=999999/' "$NFS/$LATEST.meta"
run_sut bk9-meta "$CONF" ledger-restore-drill.sh
expect '只改說明檔的筆數：結束碼非 0' run_failed
expect '失敗在「比對 SHA-256」' log_has '失敗：步驟「比對 SHA-256」'
expect_eq '失敗訊息只印 1 次' "$(grep -c '^失敗：步驟' "$RUN_LOG" || true)" '1'
expect_eq '狀態檔 result=failed' "$(sed -n 's/^result=//p' "$STATE/last-drill")" 'failed'
expect_eq '暫存資料庫已刪' "$(drill_db_count)" '0'

meta_sum="$(as_pg cat "$NFS/$LATEST.meta" | sha256sum | cut -d ' ' -f 1)"
as_pg sed -i "s/^[0-9a-f]*  $LATEST\\.meta\$/$meta_sum  $LATEST.meta/" "$NFS/$LATEST.sha256"
run_sut bk9-count "$CONF" ledger-restore-drill.sh
expect '連雜湊一起改：結束碼非 0' run_failed
expect '印出筆數與說明檔不同' log_has '筆數與說明檔不同'
expect_eq '狀態檔 result=failed' "$(sed -n 's/^result=//p' "$STATE/last-drill")" 'failed'
expect_eq '暫存資料庫已刪' "$(drill_db_count)" '0'
run_sut bk9-status-failed "$CONF" ledger-backup-status.sh
expect '演練失敗後，檢查指令結束碼非 0' run_failed
expect '演練那行有警告' log_has '^警告（最後 1 次失敗）：每月演練'

as_pg cp -p "$KEEP/$LATEST.meta" "$KEEP/$LATEST.sha256" "$NFS/"
run_sut bk9-restored "$CONF" ledger-restore-drill.sh
expect '把 2 個檔改回來後，演練的結束碼是 0' run_ok
run_sut bk9-status-ok "$CONF" ledger-backup-status.sh
expect '檢查指令的結束碼是 0' run_ok
run_sut bk9-cleanup "$CONF" ledger-restore-drill.sh --cleanup
expect '--cleanup 的結束碼是 0' run_ok

# ---- SC-BK11 不外洩（主機上的部分）----

section 'SC-BK11 紀錄與說明檔沒有密鑰，權限正確'
RUN_LOG=''
readonly SECRET_PATTERN='AGE-SECRET-KEY|password|passwd|client_secret|access_token|refresh_token|SCRAM-SHA-256\$'
expect_eq '執行紀錄沒有密碼、授權、私鑰的字樣' \
  "$(grep -rIilE "$SECRET_PATTERN" "$LOG_DIR" | count_lines)" '0'
expect_eq 'NAS 上的說明檔與角色檔沒有密碼、授權、私鑰的字樣' \
  "$(as_pg bash -c 'grep -ilE "$1" "$2"/*.meta "$2"/*.globals.sql' _ "$SECRET_PATTERN" "$NFS" | count_lines)" '0'
expect_eq 'NAS 上的檔權限都是 600' "$(as_pg bash -c 'stat -c %a "$1"/*' _ "$NFS" | sort -u)" '600'
expect_eq '狀態檔權限都是 600' "$(stat -c %a "$STATE"/last-* | sort -u)" '600'
expect_eq '異地資料夾沒有 .age 以外的檔' "$(drive_files | grep -vc '\.age$' || true)" '0'

# ---- 結果 ----

printf '\n通過 %s 項，失敗 %s 項。\n' "$passed" "$failed"
cat <<EOF

這次留下的測試物（確認後才刪）：
  $WORK
  $NFS
刪除指令：
  sudo rm -rf $WORK
  sudo -u postgres rm -rf $NFS
EOF

[ "$failed" -eq 0 ]
