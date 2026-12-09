#!/usr/bin/env bash
# 備份的檢查指令（R5 spec 決策 392，plan §2.3）。
#
# 印出 3 行：本機備份、異地副本、每月演練。每行有最後成功時間、距今幾小時、備份名稱。
# 任何一行有問題就在行首印「警告」，整個指令回傳 1：
# - 本機或異地：沒有狀態檔，或最後成功時間超過 STALE_HOURS 小時。
# - 每月演練：沒有狀態檔、最後 1 次失敗，或超過 40 天沒跑。
#
# 執行帳號：postgres（狀態檔只有它讀得到）。這個指令只讀檔，不連資料庫，不改任何東西。
# 設定檔：/etc/ledger-backup/backup.conf；LEDGER_BACKUP_CONF 可以指定別的檔。

set -Eeuo pipefail

# shellcheck source=ops/backup/lib.sh
. "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/lib.sh"

# 每月演練的期限：月排程加 1 週寬限。
readonly DRILL_STALE_HOURS=$((40 * 24))

load_config
now="$(date -u +%s)"
failed=0

# 印 1 行狀態。用法：report <名稱> <狀態檔> <期限（小時）>
# 每月演練的狀態檔多 1 個 result 欄位；另外 2 個檔沒有，視為成功。
report() {
  local label="$1" file="$2" limit_hours="$3"
  local time name result epoch hours prefix=''

  if [ ! -r "$file" ]; then
    printf '警告：%s：沒有紀錄。\n' "$label"
    failed=1
    return 0
  fi
  time="$(read_value "$file" time)"
  name="$(read_value "$file" name)"
  result="$(read_value "$file" result)"
  if ! epoch="$(date -u -d "$time" +%s 2>/dev/null)" || [ -z "$time" ]; then
    printf '警告：%s：狀態檔的時間讀不懂。\n' "$label"
    failed=1
    return 0
  fi
  hours=$(((now - epoch) / 3600))
  if ((now - epoch > limit_hours * 3600)); then
    prefix="警告（超過 ${limit_hours} 小時）："
    failed=1
  fi
  if [ -n "$result" ] && [ "$result" != 'ok' ]; then
    prefix='警告（最後 1 次失敗）：'
    failed=1
  fi
  printf '%s%s：%s，%s 小時前，%s\n' \
    "$prefix" "$label" "$(format_time "$epoch")" "$hours" "${name:-沒有備份名稱}"
}

report '本機備份' "$STATE_DIR/last-local-success" "$STALE_HOURS"
report '異地副本' "$STATE_DIR/last-offsite-success" "$STALE_HOURS"
report '每月演練' "$STATE_DIR/last-drill" "$DRILL_STALE_HOURS"

exit "$failed"
