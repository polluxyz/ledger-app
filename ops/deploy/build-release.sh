#!/usr/bin/env bash
# 在記帳 VM 上把指定 commit 建置成新的發布目錄（部署 spec 決策 534 (c)～(g)）。
#
# 用法：build-release.sh <完整 40 碼 commit> [--web]
#   --web：同時建 Web。B 段起每次發布都要加。
#
# 執行帳號：建置帳號（不能 sudo），不可用 root。
# 必要環境變數：
#   LEDGER_REPO  GitHub 上的 <擁有者>/<repo>。repo 不寫死帳號名，由 VM 上設定。
# 選用環境變數（預設值即正式路徑，只在演練或測試時改）：
#   LEDGER_RELEASES_DIR    發布目錄的上層，預設 /opt/ledger/releases
#   LEDGER_WEB_BUILD_ENV   Web 建置設定檔，預設 /etc/ledger/web-build.env
#
# 腳本只建置，不切換「目前版本」連結，也不重啟 API。
# 建好後的改擁有者、切換、重啟由開發者用 sudo 執行，步驟見 docs/operations/production.md。

set -euo pipefail

readonly REQUIRED_CHECK='Lint, typecheck, test, build'
readonly RELEASES_DIR="${LEDGER_RELEASES_DIR:-/opt/ledger/releases}"
readonly WEB_BUILD_ENV="${LEDGER_WEB_BUILD_ENV:-/etc/ledger/web-build.env}"

abort() {
  printf '中止：%s\n' "$*" >&2
  exit 1
}

usage() {
  printf '用法：%s <完整 40 碼 commit> [--web]\n' "$0" >&2
  exit 2
}

# ---- 1. 參數與執行環境 ----

[ "$#" -ge 1 ] && [ "$#" -le 2 ] || usage
commit="$1"
build_web=false
if [ "$#" -eq 2 ]; then
  [ "$2" = '--web' ] || usage
  build_web=true
fi

# 只收完整 SHA：短 SHA 可能對到多個 commit，查 CI 與 checkout 時會對不上。
[[ "$commit" =~ ^[0-9a-f]{40}$ ]] || abort 'commit 要是完整的 40 碼小寫 SHA。'
[ "$(id -u)" -ne 0 ] || abort '不可用 root 建置，請改用建置帳號。'
[[ "${LEDGER_REPO:-}" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] ||
  abort '請設定 LEDGER_REPO=<擁有者>/<repo>。'
[ -d "$RELEASES_DIR" ] && [ -w "$RELEASES_DIR" ] ||
  abort "發布目錄的上層 $RELEASES_DIR 不存在或不能寫。"
for tool in git curl node pnpm; do
  command -v "$tool" >/dev/null || abort "找不到 $tool。"
done

# ---- 2. Web 建置設定（只在 --web 時讀）----

# 不用 source 讀設定檔：只取這 1 個值，檔案裡的其他內容不會被當成指令執行。
vite_api_base_url=''
if [ "$build_web" = true ]; then
  [ -r "$WEB_BUILD_ENV" ] || abort "讀不到 $WEB_BUILD_ENV。"
  vite_api_base_url="$(sed -n 's/^VITE_API_BASE_URL=//p' "$WEB_BUILD_ENV" | tail -n 1)"
  vite_api_base_url="${vite_api_base_url%\"}"
  vite_api_base_url="${vite_api_base_url#\"}"
  [ -n "$vite_api_base_url" ] || abort "$WEB_BUILD_ENV 的 VITE_API_BASE_URL 是空的。"
  # 決策 536 (d)：要寫完整網址 https://<網域>/api，vite.config.ts 用 new URL() 解析。
  [[ "$vite_api_base_url" =~ ^https://[^/]+/api$ ]] ||
    abort 'VITE_API_BASE_URL 要是 https://<網域>/api 的格式。'
fi

# ---- 3. 確認 GitHub 上這個 commit 的 CI 全部通過（決策 534 (a)）----

# 未登入的 GitHub API 有次數上限，每次建置只查 1 次，不改用 token（plan §5）。
tmp_dir="$(mktemp -d)"
release_dir=''
build_done=false
cleanup() {
  rm -rf "$tmp_dir"
  # 建置失敗時刪掉做到一半的發布目錄，避免之後誤切到不完整的版本。
  if [ "$build_done" != true ] && [ -n "$release_dir" ] && [ -d "$release_dir" ]; then
    rm -rf "$release_dir"
    printf '已刪除未完成的發布目錄：%s\n' "$release_dir" >&2
  fi
}
trap cleanup EXIT

checks_json="$tmp_dir/check-runs.json"
http_code="$(curl -sS --proto '=https' --tlsv1.2 \
  -H 'Accept: application/vnd.github+json' \
  -H 'X-GitHub-Api-Version: 2022-11-28' \
  -o "$checks_json" -w '%{http_code}' \
  "https://api.github.com/repos/${LEDGER_REPO}/commits/${commit}/check-runs?per_page=100")" ||
  abort '連不上 GitHub API。'
case "$http_code" in
  200) ;;
  403 | 429) abort "GitHub API 回 ${http_code}，多半是未登入的次數上限，請稍後再試。" ;;
  404 | 422) abort "GitHub 上找不到這個 commit（HTTP ${http_code}）。" ;;
  *) abort "GitHub API 回 HTTP ${http_code}。" ;;
esac

# 條件：至少 1 個檢查；全部已完成；結論只能是 success、skipped、neutral；
# 而且 CI 的主要工作「Lint, typecheck, test, build」是 success。
echo '檢查 CI 結果：'
# 單引號是刻意的：裡面的 ${...} 是 JavaScript 的樣板字串，不讓 bash 展開。
# shellcheck disable=SC2016
node -e '
const fs = require("fs");
const data = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const required = process.argv[2];
const runs = Array.isArray(data.check_runs) ? data.check_runs : [];
const allowed = new Set(["success", "skipped", "neutral"]);
const problems = [];
if (runs.length === 0) problems.push("沒有任何檢查結果");
if (typeof data.total_count === "number" && data.total_count > runs.length) {
  problems.push("檢查超過 1 頁，看不到全部結果");
}
for (const run of runs) {
  if (run.status !== "completed") problems.push(`${run.name}：尚未完成（${run.status}）`);
  else if (!allowed.has(run.conclusion)) problems.push(`${run.name}：${run.conclusion}`);
}
const passed = runs.some(
  (run) => run.name === required && run.status === "completed" && run.conclusion === "success",
);
if (!passed) problems.push(`找不到成功的「${required}」`);
for (const run of runs) console.log(`  - ${run.name}：${run.conclusion ?? run.status}`);
if (problems.length > 0) {
  for (const problem of problems) console.error(`  不符：${problem}`);
  process.exit(1);
}
' "$checks_json" "$REQUIRED_CHECK" || abort '這個 commit 的 CI 沒有全部通過。'

# ---- 4. clone 到新的發布目錄（決策 534 (b)、(d)）----

new_dir="${RELEASES_DIR}/$(date -u +%Y%m%dT%H%M%SZ)-${commit:0:7}"
[ ! -e "$new_dir" ] || abort "$new_dir 已存在。"
mkdir "$new_dir"
# mkdir 成功後才交給 cleanup 管，失敗時不會刪到別人的目錄。
release_dir="$new_dir"

git clone --quiet "https://github.com/${LEDGER_REPO}.git" "$release_dir"
cd "$release_dir"
git merge-base --is-ancestor "$commit" origin/main 2>/dev/null ||
  abort '這個 commit 不在 main 上。'
git checkout --quiet --detach "$commit"
# 建置紀錄及執行套件清單只留在發布目錄。
printf '/RELEASE\n/RECOGNIZER-PACKAGES.json\n' >>.git/info/exclude

# ---- 5. 確認 Node 與 pnpm 版本和 repo 指定的一致 ----

export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
expected_node="v$(tr -d '[:space:]' <.node-version)"
actual_node="$(node --version)"
[ "$actual_node" = "$expected_node" ] ||
  abort "Node 版本是 ${actual_node}，repo 要 ${expected_node}。請先照 production.md 升級。"
expected_pnpm="$(node -p 'require("./package.json").packageManager.replace(/^pnpm@/, "").split("+")[0]')"
actual_pnpm="$(pnpm --version)"
[ "$actual_pnpm" = "$expected_pnpm" ] ||
  abort "pnpm 版本是 ${actual_pnpm}，repo 要 ${expected_pnpm}。請先照 production.md 升級。"

# ---- 6. 建置（決策 534 (c)；建置時不設 NODE_ENV，決策 534 (g)）----

# 清掉可能從登入環境帶進來的值：NODE_ENV 會讓 pnpm 略過開發相依；
# DATABASE_URL 建置用不到，不讓它出現在建置程序裡。
unset NODE_ENV DATABASE_URL

# 用複製，不用硬連結：快取和發布目錄在同 1 個檔案系統時，pnpm 預設用硬連結。
# 建好後發布目錄會改成 root 擁有（決策 534 (e)），硬連結會讓快取裡的同 1 份檔案
# 一起變成 root 的，下一次建置就讀不到快取。
pnpm install --frozen-lockfile --package-import-method=copy
pnpm --filter @ledger/shared build
pnpm --filter @ledger/api exec prisma generate
pnpm --filter @ledger/api build
if [ "$build_web" = true ]; then
  VITE_API_BASE_URL="$vite_api_base_url" pnpm --filter @ledger/web build
fi
if [ -f apps/api/dist/import-recognizer.js ]; then
  # 沿用建置帳號、PATH 與 Corepack 快取。失敗時由 EXIT 清掉未完成的發布目錄。
  COREPACK_ENABLE_NETWORK=0 pnpm --filter @ledger/api list --prod --depth Infinity --json \
    >"$tmp_dir/recognizer-packages.json"
  mv -- "$tmp_dir/recognizer-packages.json" RECOGNIZER-PACKAGES.json
fi

# lockfile 或任何受版控的檔案被改動，代表建置結果和 CI 驗過的不同。
changes="$(git status --porcelain)"
[ -z "$changes" ] || abort "建置後工作目錄有改動：
$changes"

# ---- 7. 記錄建置設定（決策 534 (d)）----

{
  printf 'commit=%s\n' "$commit"
  printf 'built_at=%s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  printf 'node=%s\n' "$actual_node"
  printf 'pnpm=%s\n' "$actual_pnpm"
  if [ "$build_web" = true ]; then
    printf 'vite_api_base_url=%s\n' "$vite_api_base_url"
  else
    printf 'vite_api_base_url=（沒有建 Web）\n'
  fi
} >RELEASE

build_done=true
printf '\n建置完成：%s\n' "$release_dir"
printf '下一步由開發者用 sudo 執行，見 docs/operations/production.md 的「部署新版」。\n'
