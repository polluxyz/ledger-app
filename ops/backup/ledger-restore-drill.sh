#!/usr/bin/env bash
# 每月還原演練（R5 spec 決策 394 (a)，plan §2.4）。
#
# 流程：找 NAS 上最新的完整備份 → 比對 SHA-256 → 還原到暫存資料庫
# → 比對說明檔的 migration 名稱與每張表的筆數 → 寫結果 → 刪暫存資料庫。
#
# 執行帳號：postgres。啟動方式：systemctl start ledger-restore-drill.service。
# 說明檔也在 .sha256 的範圍內，所以說明檔被改過時，會在比對 SHA-256 就失敗。
# 設定檔：/etc/ledger-backup/backup.conf；LEDGER_BACKUP_CONF 可以指定別的檔。
#
# 這個腳本只會建立與刪除下面這 1 個固定名稱的資料庫。名稱寫死，
# 不能用參數、環境變數、設定檔改：這樣腳本再怎麼出錯，也刪不到正式資料庫。

set -Eeuo pipefail
umask 077

# shellcheck source=ops/backup/lib.sh
. "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/lib.sh"

readonly DRILL_DB='ledger_restore_drill'

step='啟動'
name=''
result='failed'
restore_seconds=0

on_error() {
  printf '失敗：步驟「%s」（第 %s 行）\n' "$step" "$1" >&2
  exit 1
}
trap 'on_error "$LINENO"' ERR

load_config
# 設定檔的資料庫剛好叫這個名字時，下面的刪除會刪到它。先擋掉，再裝結束時的清理。
[ "$DATABASE" != "$DRILL_DB" ] || die "設定檔的 DATABASE 不能是 ${DRILL_DB}。"

drill_psql() {
  "$PG_BIN/psql" -X -q -A -t -v ON_ERROR_STOP=1 -p "$PGPORT" -d "$1" -c "$2"
}

drop_drill_db() {
  "$PG_BIN/dropdb" --force --if-exists -p "$PGPORT" "$DRILL_DB"
}

# --cleanup：只刪暫存資料庫就結束，不寫狀態檔。給 service 的 ExecStopPost 用，
# 處理腳本被強制結束、來不及自己清理的情況。
if [ "${1:-}" = '--cleanup' ]; then
  step='清理'
  drop_drill_db
  exit 0
fi
[ "$#" -eq 0 ] || die '不接受參數（只有 --cleanup）。'

# 不論成功或失敗都會執行：刪暫存資料庫，再寫結果（決策 394 (a)）。
finish() {
  local code=$?
  trap - ERR
  drop_drill_db || warn "刪不掉暫存資料庫 ${DRILL_DB}，請手動刪除。"
  write_state "$STATE_DIR/last-drill" \
    "time=$(date -u +%Y-%m-%dT%H:%M:%SZ)" "name=$name" \
    "result=$result" "seconds=$restore_seconds" ||
    warn '寫不進演練狀態檔。'
  exit "$code"
}
trap finish EXIT

# ---- 1. 找最新的完整備份，比對 SHA-256 ----

step='找最新的備份'
check_fs_type "$BACKUP_DIR" "$BACKUP_FS_TYPE"
name="$(list_local_backups "$BACKUP_DIR" | tail -n 1)"
[ -n "$name" ] || die "備份目錄 $BACKUP_DIR 沒有完整的備份。"
log "開始演練：$name"

step='比對 SHA-256'
# .sha256 裡是相對檔名，所以先進備份目錄。腳本其他地方都用絕對路徑。
# 不用子 shell：子 shell 會繼承 ERR 的處理，失敗訊息會印 2 次。
cd "$BACKUP_DIR"
sha256sum --check --strict --quiet "$name.sha256"

# ---- 2. 空間：資料庫所在的磁碟至少要有正式資料庫的 1.5 倍 ----

step='檢查空間'
db_bytes="$(drill_psql "$DATABASE" 'SELECT pg_database_size(current_database());')"
data_dir="$(drill_psql "$DATABASE" 'SHOW data_directory;')"
[[ "$db_bytes" =~ ^[0-9]+$ ]] || die '讀不到資料庫大小。'
avail_bytes="$(free_bytes "$data_dir")"
if ((avail_bytes * 2 < db_bytes * 3)); then
  die "資料庫磁碟剩餘 ${avail_bytes} bytes，不到資料庫大小 ${db_bytes} bytes 的 1.5 倍。"
fi

# ---- 3. 還原 ----

step='還原'
# 上次被強制結束時可能留下暫存資料庫，先刪。
drop_drill_db
"$PG_BIN/createdb" -p "$PGPORT" --template=template0 "$DRILL_DB"
SECONDS=0
# 演練只比對內容，不建角色，所以不還原擁有者。
"$PG_BIN/pg_restore" --no-owner --exit-on-error -p "$PGPORT" -d "$DRILL_DB" \
  "$BACKUP_DIR/$name.dump"
restore_seconds="$SECONDS"

# ---- 4. 比對說明檔 ----

step='比對 migration'
expected_migration="$(read_value "$BACKUP_DIR/$name.meta" migration)"
if [ "$(drill_psql "$DRILL_DB" "SELECT to_regclass('public._prisma_migrations') IS NOT NULL;")" = 't' ]; then
  actual_migration="$(drill_psql "$DRILL_DB" "$MIGRATION_SQL")"
fi
actual_migration="${actual_migration:-none}"
[ "$actual_migration" = "$expected_migration" ] ||
  die "migration 不同：說明檔是 ${expected_migration:-（空）}，還原後是 ${actual_migration}。"

step='比對筆數'
# 兩邊都是 1 行 1 張表、照表名排序，所以表的數量不同也會在這裡被抓到。
expected_counts="$(grep '^table\.' "$BACKUP_DIR/$name.meta" || true)"
actual_counts="$(drill_psql "$DRILL_DB" "$TABLE_COUNT_SQL")"
if [ "$actual_counts" != "$expected_counts" ]; then
  diff <(printf '%s\n' "$expected_counts") <(printf '%s\n' "$actual_counts") >&2 || true
  die '筆數與說明檔不同（< 是說明檔，> 是還原後）。'
fi

step='結束'
result='ok'
table_total="$(grep -c '^table\.' <<<"$actual_counts" || true)"
log "演練成功：$name（${table_total} 張表，還原 ${restore_seconds} 秒）"
