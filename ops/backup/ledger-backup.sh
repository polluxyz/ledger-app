#!/usr/bin/env bash
# 記帳資料庫的每日備份（R5 spec 決策 386～391，plan §2.2）。
#
# 流程：檢查 NAS 掛載與空間 → pg_dump、角色、說明檔寫成暫存檔 → 讀完整個檔檢查
# → 改成正式檔名 → 刪 NAS 上的舊檔 → 加密 → 上傳 → 讀回比對 → 刪異地的舊檔。
#
# 執行帳號：postgres（peer 認證，不需要密碼）。
# 啟動方式：一律用 systemctl start ledger-backup.service，不直接執行（決策 386 (c)）。
# systemd 不會在服務執行中再啟動第 2 次，所以腳本自己不加鎖。
# 設定檔：/etc/ledger-backup/backup.conf；LEDGER_BACKUP_CONF 可以指定別的檔。
#
# 失敗時回傳非 0，不改正式檔名、不刪舊檔、不更新該層的狀態檔（決策 388 (a)）。
# 本機完成後上傳才失敗時，本機狀態照常更新，異地狀態不更新（決策 388 (b)）。

set -Eeuo pipefail
umask 077

# shellcheck source=ops/backup/lib.sh
. "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/lib.sh"

# 等資料庫回應 1 行的秒數上限。超過就當成連線卡住。
readonly SNAP_TIMEOUT=120
readonly SNAP_MARK='__ledger_backup_end__'

step='啟動'
name=''
snap_pid=''
SNAP_W=''
SNAP_R=''
SNAP_RESULT=''

on_error() {
  printf '失敗：步驟「%s」（第 %s 行）\n' "$step" "$1" >&2
  exit 1
}
trap 'on_error "$LINENO"' ERR

cleanup() {
  # 中途失敗時關掉還開著的資料庫連線，交易會自動取消。
  if [ -n "$snap_pid" ] && kill -0 "$snap_pid" 2>/dev/null; then
    kill "$snap_pid" 2>/dev/null || true
  fi
  # 刪掉這次留下的暫存檔。刪不掉（例如 NAS 斷線）時，下次執行會再清 1 次。
  if [ -n "$name" ]; then
    rm -f "$BACKUP_DIR/$name".*.partial 2>/dev/null || true
  fi
}
trap cleanup EXIT

# ---- 同一個資料庫快照（決策 387 (c)）----
#
# 用 coproc 在背景開 1 個 psql，讓它停在同一個交易裡。pg_dump 用 --snapshot 讀
# 這個交易匯出的快照，筆數查詢也在這個交易裡跑，兩邊看到的資料完全相同。
# 每段查詢後面多印 1 行結束標記，讀到標記才往下，不靠猜測輸出有幾行。

snap_open() {
  coproc SNAP {
    exec "$PG_BIN/psql" -X -q -A -t -v ON_ERROR_STOP=1 -p "$PGPORT" -d "$DATABASE" 2>&1
  }
  # SNAP_PID 是 coproc 自動設定的變數，不是 snap_pid 打錯。
  # shellcheck disable=SC2153
  snap_pid="$SNAP_PID"
  # psql 結束時 bash 會收回 SNAP 陣列，所以另外複製 1 份檔案代號來用。
  exec {SNAP_W}>&"${SNAP[1]}" {SNAP_R}<&"${SNAP[0]}"
}

# 執行 1 段 SQL，結果放進 SNAP_RESULT（多行用換行分開）。
# psql 出錯會直接結束，這裡就讀不到結束標記，回傳 1。
snap_query() {
  local line
  SNAP_RESULT=''
  printf '%s\n\\echo %s\n' "$1" "$SNAP_MARK" >&"$SNAP_W"
  while IFS= read -r -t "$SNAP_TIMEOUT" -u "$SNAP_R" line; do
    if [ "$line" = "$SNAP_MARK" ]; then
      return 0
    fi
    SNAP_RESULT+="${SNAP_RESULT:+$'\n'}$line"
  done
  printf '資料庫連線中斷或逾時：%s\n' "$SNAP_RESULT" >&2
  return 1
}

snap_close() {
  printf '\\q\n' >&"$SNAP_W"
  exec {SNAP_W}>&- {SNAP_R}<&-
  wait "$snap_pid" 2>/dev/null || true
  snap_pid=''
}

# ---- API 的 commit（plan §2.2 第 5 步）----
#
# 依序試 3 個來源，都讀不到就寫 unknown，不中止備份：
# 1. 發布目錄的 RELEASE 檔（部署 spec 決策 534 (d)）。
# 2. 發布目錄的 git 紀錄。safe.directory 不接受連結路徑，所以先解出實際目錄。
# 3. 發布目錄名稱結尾的 7 碼。postgres 帳號讀不進發布目錄時，仍然讀得到連結指向的路徑。
read_app_commit() {
  local real commit=''
  real="$(readlink -f "$APP_DIR" 2>/dev/null || true)"
  if [ -n "$real" ]; then
    if [ -r "$real/RELEASE" ]; then
      commit="$(read_value "$real/RELEASE" commit)"
    fi
    if [ -z "$commit" ] && command -v git >/dev/null; then
      commit="$(git -c "safe.directory=$real" -C "$real" rev-parse HEAD 2>/dev/null || true)"
    fi
    if [ -z "$commit" ] && [[ "$real" =~ -([0-9a-f]{7})$ ]]; then
      commit="${BASH_REMATCH[1]}"
    fi
  fi
  if [[ "$commit" =~ ^[0-9a-f]{7,40}$ ]]; then
    printf '%s\n' "$commit"
  else
    warn "讀不到 API 的 commit，說明檔寫 unknown。"
    printf 'unknown\n'
  fi
}

load_config
readonly RCLONE_CONF="$STATE_DIR/rclone.conf"
readonly OUTGOING_DIR="$STATE_DIR/outgoing"
# rclone 的快取放在狀態目錄。服務的沙箱只讓這裡和備份目錄可寫。
export RCLONE_CACHE_DIR="$STATE_DIR/rclone-cache"
SECONDS=0

# ---- 1. 前置檢查（決策 388 第 1 步）----

step='前置檢查'
check_fs_type "$BACKUP_DIR" "$BACKUP_FS_TYPE"
db_bytes="$("$PG_BIN/psql" -X -q -A -t -v ON_ERROR_STOP=1 -p "$PGPORT" -d "$DATABASE" \
  -c 'SELECT pg_database_size(current_database());')"
[[ "$db_bytes" =~ ^[0-9]+$ ]] || die '讀不到資料庫大小。'
avail_bytes="$(free_bytes "$BACKUP_DIR")"
if ((avail_bytes < db_bytes * 2)); then
  die "備份目錄剩餘 ${avail_bytes} bytes，不到資料庫大小 ${db_bytes} bytes 的 2 倍。"
fi
# 上次中斷留下的暫存檔不是備份，直接清掉（SC-BK7）。
for stale in "$BACKUP_DIR"/*.partial; do
  [ -e "$stale" ] || continue
  rm -f "$stale"
  log "已刪除上次留下的暫存檔：$(basename "$stale")"
done

# ---- 2. 名稱（決策 387 (d)）----

step='決定名稱'
created_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
name="ledger-$(date -u -d "$created_at" +%Y%m%dT%H%M%SZ)"
base="$BACKUP_DIR/$name"
for suffix in "${BACKUP_SUFFIXES[@]}"; do
  [ ! -e "$base.$suffix" ] || die "$name.$suffix 已存在，不覆寫。"
done
log "開始備份：$name"

# ---- 3. 資料庫、migration 名稱、筆數（同一個快照）----

step='匯出資料庫'
snap_open
snap_query 'BEGIN ISOLATION LEVEL REPEATABLE READ; SELECT pg_export_snapshot();'
snapshot_id="$SNAP_RESULT"
[[ "$snapshot_id" =~ ^[0-9A-Fa-f-]+$ ]] || die '拿不到資料庫快照代號。'

"$PG_BIN/pg_dump" --snapshot="$snapshot_id" --format=custom --compress=zstd:3 \
  -p "$PGPORT" -d "$DATABASE" --file="$base.dump.partial"

step='讀取 migration 與筆數'
snap_query 'SHOW server_version;'
pg_version="$SNAP_RESULT"
snap_query "SELECT to_regclass('public._prisma_migrations') IS NOT NULL;"
if [ "$SNAP_RESULT" = 't' ]; then
  snap_query "$MIGRATION_SQL"
  migration="${SNAP_RESULT:-none}"
else
  migration='none'
fi
if [ "$migration" = 'none' ]; then
  warn '資料庫沒有已完成的 migration，說明檔寫 migration=none。'
fi
snap_query "$TABLE_COUNT_SQL"
table_counts="$SNAP_RESULT"
while IFS= read -r count_line; do
  [ -z "$count_line" ] && continue
  [[ "$count_line" =~ ^table\.[A-Za-z0-9_]+=[0-9]+$ ]] || die "筆數格式不對：$count_line"
done <<<"$table_counts"
snap_query 'COMMIT;'
snap_close

# ---- 4. 角色（決策 387 (b)）----

step='匯出角色'
"$PG_BIN/pg_dumpall" --globals-only --no-role-passwords -p "$PGPORT" \
  --file="$base.globals.sql.partial"

# ---- 5. 說明檔（決策 387 (c)）----

step='寫說明檔'
app_commit="$(read_app_commit)"
{
  printf 'created_at=%s\n' "$created_at"
  printf 'database=%s\n' "$DATABASE"
  printf 'app_commit=%s\n' "$app_commit"
  printf 'migration=%s\n' "$migration"
  printf 'pg_version=%s\n' "$pg_version"
  if [ -n "$table_counts" ]; then printf '%s\n' "$table_counts"; fi
} >"$base.meta.partial"

# ---- 6. 檢查並改成正式檔名（決策 388 第 3、4 步）----

step='檢查備份檔'
# 讀完整個檔。只讀目錄的 pg_restore --list 抓不到被截斷的檔。
"$PG_BIN/pg_restore" -f /dev/null "$base.dump.partial"
grep -q '^CREATE ROLE' "$base.globals.sql.partial" || die '角色檔沒有任何 CREATE ROLE。'

step='計算雜湊'
for suffix in dump globals.sql meta; do
  hash="$(sha256sum <"$base.$suffix.partial")"
  printf '%s  %s\n' "${hash%% *}" "$name.$suffix"
done >"$base.sha256.partial"

step='改成正式檔名'
# .sha256 最後改：有 .sha256 才代表這份完整。
for suffix in "${BACKUP_SUFFIXES[@]}"; do
  sync "$base.$suffix.partial"
  mv -n "$base.$suffix.partial" "$base.$suffix"
  [ ! -e "$base.$suffix.partial" ] || die "$name.$suffix 已存在，不覆寫。"
done
sync "$BACKUP_DIR"

# ---- 7. 本機狀態（決策 388 第 6 步）----

step='寫本機狀態'
write_state "$STATE_DIR/last-local-success" "time=$created_at" "name=$name"
log "本機備份完成：$name（資料庫檔 $(stat -c %s "$base.dump") bytes，${SECONDS} 秒）"

# ---- 8. NAS 保留（決策 391 (a)、(c)）----

step='刪除 NAS 舊檔'
while IFS= read -r old; do
  [ -n "$old" ] || continue
  # 先刪 .sha256：刪到一半中斷時，剩下的檔不會被當成完整備份。
  rm -f "$BACKUP_DIR/$old.sha256" "$BACKUP_DIR/$old.dump" \
    "$BACKUP_DIR/$old.globals.sql" "$BACKUP_DIR/$old.meta"
  log "已刪除 NAS 舊備份：$old"
done < <(list_local_backups "$BACKUP_DIR" | select_local_deletions "$KEEP_LOCAL" "$KEEP_MIN")

# ---- 9. 加密（決策 389）----

step='加密'
rm -rf "$OUTGOING_DIR"
mkdir "$OUTGOING_DIR"
for suffix in "${BACKUP_SUFFIXES[@]}"; do
  age -r "$AGE_RECIPIENT" -o "$OUTGOING_DIR/$name.$suffix.age" "$base.$suffix"
done

# ---- 10. 上傳（決策 390 (c)）----

step='上傳'
[ -r "$RCLONE_CONF" ] || die "讀不到 rclone 設定 $RCLONE_CONF。"
# 只用 copy，不用 sync：本機刪檔不會刪到雲端。
# --immutable：雲端已有同名但內容不同的檔時直接失敗，不覆寫。
rclone copy --immutable --config "$RCLONE_CONF" "$OUTGOING_DIR" "$RCLONE_REMOTE"

# ---- 11. 讀回比對（決策 388 第 5 步）----

step='讀回比對'
rclone check --one-way --config "$RCLONE_CONF" "$OUTGOING_DIR" "$RCLONE_REMOTE"

# ---- 12. 異地狀態 ----

step='寫異地狀態'
write_state "$STATE_DIR/last-offsite-success" \
  "time=$(date -u +%Y-%m-%dT%H:%M:%SZ)" "name=$name"
rm -rf "$OUTGOING_DIR"
log "異地副本完成：$name"

# ---- 13. 異地保留（決策 391 (b)、(c)）----

step='刪除異地舊檔'
remote_files="$(rclone lsf --files-only --config "$RCLONE_CONF" "$RCLONE_REMOTE")"
# 只把 4 個檔都在的備份算成 1 份。
remote_names="$(sed -n 's/\.sha256\.age$//p' <<<"$remote_files")"
while IFS= read -r old; do
  [ -n "$old" ] || continue
  for suffix in sha256 dump globals.sql meta; do
    if grep -qxF "$old.$suffix.age" <<<"$remote_files"; then
      rclone deletefile --config "$RCLONE_CONF" "$RCLONE_REMOTE/$old.$suffix.age"
    fi
  done
  log "已刪除異地舊備份：$old"
done < <(select_offsite_deletions "$(date -u +%s)" "$OFFSITE_DAILY_DAYS" \
  "$OFFSITE_MONTHS" "$KEEP_MIN" <<<"$remote_names")

step='結束'
log "備份全部完成：$name（共 ${SECONDS} 秒）"
