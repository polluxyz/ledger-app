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
test -n "$marker"
printf '%s\n' "$marker" >"$work/pattern"
printf 'positive %s control\n' "$marker" >"$work/positive"
mkdir "$work/journal"
printf '__REALTIME_TIMESTAMP=%s\n__MONOTONIC_TIMESTAMP=1\n_BOOT_ID=00000000000000000000000000000001\nMESSAGE=positive %s control %4096s\n\n' \
  "$(date +%s%6N)" "$marker" '' |
  /usr/lib/systemd/systemd-journal-remote --output="$work/journal/system.journal" -
unset marker

read_journal() {
  sudo journalctl --directory="$1" --verify --no-pager >"$work/journal-verify" 2>&1 &&
  grep -q '^PASS: ' "$work/journal-verify" &&
  ! grep -qv '^PASS: ' "$work/journal-verify" &&
  sudo journalctl --directory="$1" --output=export --all --no-pager
}
matches() { grep -aF -f "$work/pattern" >/dev/null; }
matches <"$work/positive"
read_journal "$work/journal" | matches
command -v file >/dev/null
declare -A checked seen_journals pending_paths

format() {
  local kind
  kind=$(sudo env LC_ALL=C file -Eb -- "$1") || return 1
  case "${kind,,}" in
    gzip\ compressed*) printf 'gzip\n' ;;
    xz\ compressed*) printf 'xz\n' ;;
    bzip2\ compressed*) printf 'bzip2\n' ;;
    zstandard\ compressed*) printf 'zstd\n' ;;
    *journal\ file*) printf 'journal\n' ;;
    *compressed\ data*|*compressed\ file*|*compression*|*archive*) printf 'packed\n' ;;
    *) printf 'raw\n' ;;
  esac
}

pending() {
  local changed
  if [[ ${pending_paths[$1]+listed} ]]; then
    return
  fi
  if [[ "$2" = packed ]] &&
     changed=$(sudo stat -c %Z -- "$1") && (( changed < marker_since )); then
    return
  fi
  pending_paths[$1]=1
  printf '%q\n' "$1" >>"$work/pending"
}

scan() {
  local source=$1
  local kind=$2
  shift 2
  # 消耗整個解碼輸出，避免 grep 提前退出導致誤判。
  if "$@" 2>"$work/read-errors" | { matches && printf '%q\n' "$source" >>"$work/hits"; }; then
    test ! -s "$work/read-errors" || pending "$source" "$kind"
  else
    local status=("${PIPESTATUS[@]}")
    if [[ "${status[0]}" != 0 || "${status[1]}" != 1 || -s "$work/read-errors" ]]; then
      pending "$source" "$kind"
    fi
  fi
}

scan_file() {
  local source=$1 kind decoded directory
  kind=$(format "$source") || { pending "$source" unknown; return; }
  case "$kind" in
    journal)
      case "$source" in
        *.journal|*.journal~)
          directory=$(dirname -- "$source")
          if [[ ! ${seen_journals[$directory]+checked} ]]; then
            seen_journals[$directory]=1
            scan "$directory" journal read_journal "$directory"
          fi
          ;;
        *) pending "$source" journal ;;
      esac
      ;;
    raw)
      scan "$source" raw sudo cat -- "$source"
      case "$source" in
        *.journal|*.journal~|*.gz|*.xz|*.bz2|*.zst|*.tar|*.tar.*|*.tgz|*.zip|*.7z|*.lz4|*.lzma)
          pending "$source" unknown
          ;;
      esac
      ;;
    packed) pending "$source" packed ;;
    *)
      if [[ ! ${checked[$kind]+checked} ]]; then
        if ! command -v "$kind" >/dev/null ||
           ! "$kind" -c -- "$work/positive" | "$kind" -cd | matches; then
          pending "$source" packed
          return
        fi
        checked[$kind]=1
      fi
      if sudo "$kind" -cd -- "$source" >"$work/decoded" &&
         decoded=$(format "$work/decoded") && [[ "$decoded" = raw ]]; then
        scan "$source" packed cat -- "$work/decoded"
      else
        pending "$source" packed
      fi
      ;;
  esac
}

gzip -c -- "$work/positive" | gzip -c >"$work/nested"
: >"$work/pending"
scan_file "$work/nested"
test "$(cat "$work/pending")" = "$work/nested"
printf '巢狀壓縮對照列為待驗：'
cat "$work/pending"

for root in "$disk_root" "$restored_root"; do
  findmnt -n -M "$root" -o OPTIONS | grep -Eq '(^|,)ro(,|$)'
  sudo find "$root" -xdev -type f -print0 >"$work/files"
  : >"$work/hits"
  : >"$work/pending"
  seen_journals=()
  pending_paths=()
  while IFS= read -r -d '' source; do
    scan_file "$source"
  done <"$work/files"
  printf '%s\n' "$root"
  wc -l "$work/hits" "$work/pending"
  cat "$work/hits" "$work/pending"
  if [[ -s "$work/hits" || -s "$work/pending" ]]; then
    failed=1
  fi
done
test "${failed:-0}" = 0
