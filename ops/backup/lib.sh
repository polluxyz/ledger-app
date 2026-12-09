#!/usr/bin/env bash
# 備份腳本的共用函式（R5 spec 決策 386～394，plan §2）。
#
# 這個檔只定義函式，由 ledger-backup.sh、ledger-backup-status.sh、
# ledger-restore-drill.sh 用 source 載入，載入時不執行任何動作。
# test/local-check.sh 也載入它，直接呼叫挑選保留檔案的函式。

# 下面 3 個常數由載入這個檔的腳本使用，所以各自關掉「變數沒用到」的檢查。
# 備份名稱的格式：ledger-YYYYMMDDTHHMMSSZ（UTC，決策 387 (d)）。
readonly BACKUP_NAME_PATTERN='^ledger-[0-9]{8}T[0-9]{6}Z$'

# 每份本機備份的 4 個檔。.sha256 最後產生，有它才代表這份完整。
# shellcheck disable=SC2034
readonly BACKUP_SUFFIXES=(dump globals.sql meta sha256)

# 每張表的筆數，1 行 1 張表，格式 table.<表名>=<筆數>。
# 用 query_to_xml 在 1 個查詢裡數完所有表：備份時整個查詢在同一個交易裡執行，
# 所以筆數和 pg_dump 讀到的是同一個快照（決策 387 (c)）。
# 每月演練對還原後的資料庫跑同一個查詢，再和說明檔逐行比對。
# shellcheck disable=SC2034
readonly TABLE_COUNT_SQL="SELECT 'table.' || tablename || '=' || (xpath('/row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM %I.%I', schemaname, tablename), false, true, '')))[1]::text FROM pg_catalog.pg_tables WHERE schemaname = 'public' ORDER BY tablename COLLATE \"C\";"

# 最新一筆已完成的 migration 名稱。名稱開頭是時間，照名稱排序就是套用順序。
# shellcheck disable=SC2034
readonly MIGRATION_SQL="SELECT migration_name FROM public._prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY migration_name DESC LIMIT 1;"

log() {
  printf '%s\n' "$*"
}

warn() {
  printf '警告：%s\n' "$*" >&2
}

die() {
  printf '中止：%s\n' "$*" >&2
  exit 1
}

# 讀設定檔並檢查必要欄位。缺任何一個就中止。
# 預設讀 /etc/ledger-backup/backup.conf；LEDGER_BACKUP_CONF 可以指定別的檔。
# 這裡設定的變數由載入這個檔的腳本使用，所以關掉「變數沒用到」的檢查。
# shellcheck disable=SC2034
load_config() {
  local conf="${LEDGER_BACKUP_CONF:-/etc/ledger-backup/backup.conf}"
  local key

  # 先清成空值或預設值：不讓執行環境裡同名的變數混進來。
  DATABASE=''
  PGPORT=''
  PG_BIN='/usr/lib/postgresql/18/bin'
  BACKUP_DIR=''
  BACKUP_FS_TYPE='nfs'
  STATE_DIR=''
  AGE_RECIPIENT=''
  RCLONE_REMOTE=''
  APP_DIR=''
  KEEP_LOCAL=7
  KEEP_MIN=3
  OFFSITE_DAILY_DAYS=14
  OFFSITE_MONTHS=6
  STALE_HOURS=26

  if [ ! -f "$conf" ] || [ ! -r "$conf" ]; then
    die "讀不到設定檔 $conf。"
  fi
  # 設定檔會被當成 bash 執行，所以不接受擁有者以外的人能改的檔。
  if (((8#$(stat -c %a "$conf") & 8#022) != 0)); then
    die "設定檔 $conf 的權限太寬，請改成 600。"
  fi
  # shellcheck source=/dev/null
  . "$conf"

  for key in DATABASE PGPORT PG_BIN BACKUP_DIR BACKUP_FS_TYPE STATE_DIR \
    AGE_RECIPIENT RCLONE_REMOTE APP_DIR KEEP_LOCAL KEEP_MIN \
    OFFSITE_DAILY_DAYS OFFSITE_MONTHS STALE_HOURS; do
    [ -n "${!key}" ] || die "設定檔缺少 ${key}。"
  done
  for key in PGPORT KEEP_LOCAL KEEP_MIN OFFSITE_DAILY_DAYS OFFSITE_MONTHS STALE_HOURS; do
    [[ "${!key}" =~ ^[1-9][0-9]*$ ]] || die "設定檔的 ${key} 要是正整數。"
  done
  [[ "$DATABASE" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || die '設定檔的 DATABASE 格式不對。'
  [[ "$AGE_RECIPIENT" =~ ^age1[0-9a-z]+$ ]] || die '設定檔的 AGE_RECIPIENT 不是 age 公鑰。'
  for key in PG_BIN BACKUP_DIR STATE_DIR APP_DIR; do
    [[ "${!key}" == /* ]] || die "設定檔的 ${key} 要是絕對路徑。"
  done
  [ -x "$PG_BIN/pg_dump" ] || die "找不到 $PG_BIN/pg_dump。"
  if [ ! -d "$STATE_DIR" ] || [ ! -w "$STATE_DIR" ]; then
    die "狀態目錄 $STATE_DIR 不存在或不能寫。"
  fi
}

# 確認目錄所在的檔案系統類型（決策 388 第 1 步）。
# NAS 沒掛上時，掛載點只是 VM 磁碟上的空目錄，類型不會是 nfs。
# $2 是 stat -f -c %T 印出的名稱，例如 nfs、tmpfs。
check_fs_type() {
  local dir="$1" expected="$2" actual
  # 先列一次目錄，觸發自動掛載。
  ls "$dir" >/dev/null 2>&1 || die "讀不到備份目錄 $dir。"
  actual="$(stat -f -c %T "$dir")"
  [ "$actual" = "$expected" ] ||
    die "備份目錄 $dir 的檔案系統是 ${actual}，不是 ${expected}。"
  [ -w "$dir" ] || die "備份目錄 $dir 不能寫。"
}

# 目錄的剩餘空間（bytes）。
free_bytes() {
  df --output=avail -B1 "$1" | tail -n 1 | tr -d '[:space:]'
}

# 寫狀態檔。先寫暫存檔再改名，讀的人不會讀到寫到一半的內容。
# 用法：write_state <檔案> <key=value>...
write_state() {
  local file="$1"
  shift
  printf '%s\n' "$@" >"$file.tmp"
  mv -f "$file.tmp" "$file"
}

# 讀狀態檔或說明檔裡 1 個 key 的值。沒有這個 key 時印出空字串。
read_value() {
  local file="$1" key="$2" line
  while IFS= read -r line; do
    if [ "${line%%=*}" = "$key" ]; then
      printf '%s\n' "${line#*=}"
      return 0
    fi
  done <"$file"
}

# 備份名稱 → UTC 秒數。名稱格式不對時回傳 1。
backup_name_epoch() {
  local name="$1"
  [[ "$name" =~ $BACKUP_NAME_PATTERN ]] || return 1
  date -u -d "${name:7:4}-${name:11:2}-${name:13:2} ${name:16:2}:${name:18:2}:${name:20:2}" +%s
}

# 列出目錄裡完整的本機備份名稱（有 .sha256 的），由舊到新。
list_local_backups() {
  local dir="$1" file name
  for file in "$dir"/ledger-*.sha256; do
    [ -e "$file" ] || continue
    name="$(basename "$file" .sha256)"
    if [[ "$name" =~ $BACKUP_NAME_PATTERN ]]; then
      printf '%s\n' "$name"
    fi
  done | sort
}

# 挑出 NAS 上要刪的備份（決策 391 (a)、(c)）。
# 輸入：標準輸入，1 行 1 個備份名稱。輸出：要刪的名稱。
# 保留最新 keep 份，而且至少 keep_min 份。
select_local_deletions() {
  local keep="$1" keep_min="$2"
  local -a names=()
  local total remove i
  mapfile -t names < <(sort -u)
  total="${#names[@]}"
  if [ "$keep" -lt "$keep_min" ]; then keep="$keep_min"; fi
  remove=$((total - keep))
  for ((i = 0; i < remove; i++)); do
    printf '%s\n' "${names[i]}"
  done
}

# 挑出異地要刪的備份（決策 391 (b)、(c)）。
# 輸入：標準輸入，1 行 1 個備份名稱。輸出：要刪的名稱。
# 保留：daily_days 天內的每一份；months 個月內每個月份（UTC）最早的 1 份；
# 不論多舊，最新的 keep_min 份。名稱格式不對的不會被列入刪除。
select_offsite_deletions() {
  local now="$1" daily_days="$2" months="$3" keep_min="$4"
  local -a names=()
  local -A month_first=()
  local total daily_cutoff monthly_cutoff i name month epoch
  mapfile -t names < <(grep -E "$BACKUP_NAME_PATTERN" | sort -u)
  total="${#names[@]}"
  daily_cutoff=$((now - daily_days * 86400))
  monthly_cutoff="$(date -u -d "$(date -u -d "@$now" '+%Y-%m-%d %H:%M:%S') $months months ago" +%s)"

  # names 已由舊到新排序，每個月份第 1 個遇到的就是最早的 1 份。
  for name in "${names[@]}"; do
    month="${name:7:6}"
    [ -n "${month_first[$month]:-}" ] || month_first[$month]="$name"
  done

  for ((i = 0; i < total; i++)); do
    name="${names[i]}"
    month="${name:7:6}"
    epoch="$(backup_name_epoch "$name")" || continue
    if ((i >= total - keep_min)); then continue; fi
    if ((epoch >= daily_cutoff)); then continue; fi
    if ((epoch >= monthly_cutoff)) && [ "${month_first[$month]}" = "$name" ]; then continue; fi
    printf '%s\n' "$name"
  done
}

# 秒數 → 「UTC 時間（台北時間）」字串，給檢查指令用。
format_time() {
  local epoch="$1"
  printf '%s（台北 %s）' \
    "$(date -u -d "@$epoch" '+%Y-%m-%d %H:%M UTC')" \
    "$(TZ=Asia/Taipei date -d "@$epoch" '+%m-%d %H:%M')"
}
