#!/usr/bin/env bash
# T15e：在唯讀的系統碟與備份尋找虛構標記，列出命中及待驗路徑。
set -euo pipefail
if [[ $# != 3 || ! "$1" =~ ^(0|[1-9][0-9]*)$ ]]; then
  printf '用法：bash %s <標記起始秒數> <系統碟掛載點> <備份掛載點>\n' "$0" >&2
  exit 2
fi
marker_since=$1
disk_root=$2
restored_root=$3
sudo -v
test "$(findmnt -n -T /dev/shm -o FSTYPE)" = tmpfs
work=$(mktemp -d /dev/shm/t15e-marker.XXXXXXXX)
trap 'rm -rf -- "$work"' EXIT
IFS= read -rs -p 'T15e marker: ' marker
# 限用各種文字編碼與跳脫規則都不會改寫的字元。
if [[ ! "$marker" =~ ^[A-Za-z0-9_-]+$ ]]; then
  printf '標記只能使用英文字母、數字、_ 與 -\n' >&2
  exit 2
fi
printf '%s\n' "$marker" >"$work/pattern"
printf 'positive %s control\n' "$marker" >"$work/positive"
printf 'LPKSHHRH' >"$work/journal-magic"
printf '__REALTIME_TIMESTAMP=%s\n__MONOTONIC_TIMESTAMP=1\n_BOOT_ID=00000000000000000000000000000001\nMESSAGE=positive %s control %4096s\n\n' \
  "$(date +%s%6N)" "$marker" '' |
  /usr/lib/systemd/systemd-journal-remote --output="$work/positive.journal" -
unset marker
command -v file >/dev/null
declare -A checked hit_paths pending_paths

read_journal() {
  # journalctl 的 --file 接受萬用字元。固定入口只指向本次要查的檔案。
  sudo ln -srfT -- "$1" "$work/input.journal" &&
  sudo journalctl --file="$work/input.journal" --verify --no-pager >"$work/journal-verify" 2>&1 &&
  grep -q '^PASS: ' "$work/journal-verify" &&
  ! grep -qv '^PASS: ' "$work/journal-verify" &&
  sudo journalctl --file="$work/input.journal" --output=export --all --no-pager
}

matches() { grep -aF -f "$work/pattern" >/dev/null; }
matches <"$work/positive"
read_journal "$work/positive.journal" | matches

format() {
  local mime
  mime=$(sudo env LC_ALL=C file -Eb --mime -- "$1") || return 1
  case "$mime" in
    # 這 2 種編碼保留標記的原始位元組。空檔沒有內容。UTF-16 等其他編碼列待驗。
    'text/plain; charset=us-ascii'|'text/plain; charset=utf-8') printf 'raw\n' ;;
    inode/x-empty\;*|application/x-empty\;*) printf 'raw\n' ;;
    application/gzip\;*|application/x-gzip\;*) printf 'gzip\n' ;;
    application/x-xz\;*) printf 'xz\n' ;;
    application/x-bzip2\;*) printf 'bzip2\n' ;;
    application/zstd\;*|application/x-zstd\;*) printf 'zstd\n' ;;
    *)
      # 有些 file 版本只回傳 application/octet-stream。
      if sudo head -c 8 -- "$1" | cmp -s - "$work/journal-magic"; then
        printf 'journal\n'
      else
        printf 'unknown\n'
      fi
      ;;
  esac
}

list_failed() {
  printf '掃描中止：無法寫入清單 %s\n' "$1" >&2
  exit 2
}

record_path() {
  printf '%q\n' "$2" >>"$1" || list_failed "$1"
}

pending() {
  local changed
  if [[ ${pending_paths[$1]+listed} ]]; then
    return
  fi
  if [[ "$2" = by_ctime ]] &&
     changed=$(sudo stat -c %Z -- "$1") && (( changed < marker_since )); then
    return
  fi
  record_path "$scope/pending" "$1"
  pending_paths[$1]=1
}

scan() {
  local source=$1
  local status
  shift
  # 消耗整個輸出，並在管線外記錄命中，避免把寫入失敗當成未命中。
  if "$@" 2>"$work/read-errors" | matches; then
    status=(0 0)
  else
    status=("${PIPESTATUS[@]}")
  fi
  if [[ "${status[1]}" = 0 && ! ${hit_paths[$source]+listed} ]]; then
    record_path "$scope/hits" "$source"
    hit_paths[$source]=1
  fi
  if [[ "${status[0]}" != 0 || "${status[1]}" -gt 1 || -s "$work/read-errors" ]]; then
    pending "$source" always
  fi
}

scan_file() {
  local source=$1 content=$2 kind
  scan "$source" sudo cat -- "$content"
  kind=$(format "$content") || { pending "$source" always; return; }
  case "$kind" in
    raw) ;;
    journal) scan "$source" read_journal "$content" ;;
    unknown) pending "$source" by_ctime ;;
    *)
      if [[ "$source" != "$content" ]]; then
        pending "$source" by_ctime
        return
      fi
      if [[ ! ${checked[$kind]+checked} ]]; then
        if ! command -v "$kind" >/dev/null ||
           ! "$kind" -c -- "$work/positive" | "$kind" -cd | matches; then
          pending "$source" by_ctime
          return
        fi
        checked[$kind]=1
      fi
      if sudo "$kind" -cd -- "$source" >"$work/decoded"; then
        scan_file "$source" "$work/decoded"
      else
        pending "$source" always
      fi
      ;;
  esac
}

init_lists() {
  mkdir -- "$scope"
  : >"$scope/hits" || list_failed "$scope/hits"
  : >"$scope/pending" || list_failed "$scope/pending"
  hit_paths=()
  pending_paths=()
}

scope=$work/control
init_lists
gzip -c -- "$work/positive" | gzip -c >"$work/nested"
scan_file "$work/nested" "$work/nested"
test "$(cat "$scope/pending")" = "$work/nested"
printf '巢狀壓縮對照列為待驗：'
cat "$scope/pending"

roots=("$disk_root" "$restored_root")
for index in "${!roots[@]}"; do
  root=${roots[$index]}
  scope=$work/$index
  findmnt -n -M "$root" -o OPTIONS | grep -Eq '(^|,)ro(,|$)'
  init_lists
  sudo find "$root" -xdev -type f -print0 >"$scope/files" || list_failed "$scope/files"
  while IFS= read -r -d '' source; do
    scan_file "$source" "$source"
  done <"$scope/files"
done

# 兩個掛載點的清單都寫完後，才印出掃描結果。
for index in "${!roots[@]}"; do
  scope=$work/$index
  printf '%s\n' "${roots[$index]}"
  wc -l "$scope/hits" "$scope/pending"
  cat "$scope/hits" "$scope/pending"
  if [[ -s "$scope/hits" || -s "$scope/pending" ]]; then
    failed=1
  fi
done
test "${failed:-0}" = 0
