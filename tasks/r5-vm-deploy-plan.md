# 記帳 VM 部署計畫（第一階段）

spec：`docs/specs/r5-vm-deploy.md`（決策 529～546、SC-VM1～SC-VM17）。本步只加範本與文件，不改 `apps/`、`packages/`、schema、API、CI，不加 npm 相依。

> 核可：本 plan 與 `tasks/r5-vm-deploy-todo.md` 隨 spec 一起送開發者核可。決策號是暫定值，待 main 確認。

## 0. 起點

- 先開 1 個 docs PR，一起放：
  - 部署 spec、本 plan、本 todo。
  - 改過的 R5 spec、plan、todo。
  - `docs/README.md` 索引、`docs/handoff.md`、`docs/handoff/review-specs.md`。
- 分支用現在的 `docs/r5-backup-restore`。合進 `main` 後才開始實作。
- repo 裡的工作（範本、`production.md`）由本 worker 在 `review-specs` worktree 做。
- VM 上要 sudo 的步驟由開發者執行（決策 544）。我提供指令，開發者貼回輸出，我驗收並記在 §7。
- 一律不寫內網 IP、網段、主機名、網域、帳號名、email。§7 的紀錄只寫結果與遮蔽後的輸出。

## 1. 檔案

| 路徑                                        | 內容                                                                                    |
| ------------------------------------------- | --------------------------------------------------------------------------------------- |
| `ops/deploy/ledger-api.service.example`     | API 的 systemd 服務範本（決策 535）。                                                   |
| `ops/deploy/ledger-api.env.example`         | API 的環境設定範本，只有預留位置（決策 536）。                                          |
| `ops/deploy/nginx-ledger.conf.example`      | nginx 站台範本（決策 537）。B 段才用。                                                  |
| `ops/deploy/nftables.conf.example`          | 防火牆範本（決策 532 (b)）。網段用預留位置。                                            |
| `ops/deploy/sshd-ledger.conf.example`       | 放進 `/etc/ssh/sshd_config.d/` 的 SSH 設定（決策 532 (a)）。                            |
| `ops/deploy/postgresql-ledger.conf.example` | PostgreSQL 參數（決策 533 (b)），數值見 §2.3。                                          |
| `ops/deploy/build-release.sh`               | 在 VM 上建置指定 commit 到新的發布目錄（決策 534 (c)～(e)）。只用 bash 與 repo 的指令。 |
| `docs/operations/production.md`             | 安裝、部署新版、切回前一版、人工檢查、從零重建、演練紀錄表（決策 545 (c)）。            |

### 主機上的路徑

| 路徑                            | 用途                                                 |
| ------------------------------- | ---------------------------------------------------- |
| `/opt/ledger/releases/<commit>` | 每個 commit 1 個發布目錄。建好後改成服務帳號唯讀。   |
| `/opt/ledger/current`           | 「目前版本」連結，指向某個發布目錄。                 |
| `/etc/ledger/api.env`           | API 環境設定，權限 600。                             |
| `/etc/ledger/certbot-dns.ini`   | DNS API token，權限 600（B 段）。                    |
| `/srv/backup/ledger`            | NAS 的 NFS 掛載點，R5 使用（R5 plan 的主機路徑表）。 |

## 2. 元件

### 2.1 A 段：建 VM

1. 開發者在 Proxmox 建 VM，設定照決策 531。開機順序排在 TrueNAS 之後。
2. 安裝 Debian 13，不裝桌面，用 LVM，另切 swap。
3. 建開發者的登入帳號，放 SSH 公鑰。照 `sshd-ledger.conf.example` 關掉密碼與 root 登入。
4. 裝 `nftables`，照範本填開發者電腦的位址後啟用。
5. 裝 `unattended-upgrades`，只開安全更新，`Automatic-Reboot` 設 `false`。
6. 加 PGDG 套件庫，裝 PostgreSQL 18。照 §2.3 調參數。建資料庫時指定 `builtin` locale 與 `C.UTF-8`。
7. 建 NFS 掛載：fstab 加 `nofail`、`x-systemd.automount`。
8. 確認 Proxmox 的每日整機備份工作包含新 VM。

### 2.2 B0 段：只聽本機的 API

1. 建服務帳號 `ledger`，不能登入（shell 設成 `nologin`）。
2. 下載 Node 官方壓縮檔，比對 SHA-256，解到 `/opt/node`。版本符合 `package.json` 的 `engines`。用 corepack 或官方方式裝 `packageManager` 指定的 pnpm 版本。
3. 跑 `build-release.sh <commit>`：
   1. 確認 commit 在 `main` 上，而且 GitHub 上這個 commit 的 CI 結果是成功。腳本用公開 API 查，查不到或不是成功就中止。
   2. 在 `/opt/ledger/releases/<commit>` clone 並 checkout。
   3. 照決策 534 (c) 的順序建置。
   4. 確認 `git status --porcelain` 是空的，代表 lockfile 沒被改。
   5. 把整個目錄改成 root 擁有、服務帳號只能讀。
4. 寫 `/etc/ledger/api.env`：照決策 536，`DATABASE_URL` 指本機資料庫。`VITE_API_BASE_URL` 在 B 段才需要。
5. 建資料庫角色與資料庫，跑 `prisma migrate deploy`。
6. 照範本裝 systemd 服務，啟動後跑 SC-VM6～SC-VM8。

### 2.3 PostgreSQL 參數（建議值，隨 plan 核可）

依 4 GB 記憶體，API 與 PostgreSQL 同機：

| 參數                         | 值          | 理由                                                  |
| ---------------------------- | ----------- | ----------------------------------------------------- |
| `listen_addresses`           | `localhost` | 只聽本機（決策 533 (a)）。                            |
| `max_connections`            | `40`        | Prisma 連線池加 R5 腳本與人工連線，用不到預設的 100。 |
| `shared_buffers`             | `768MB`     | 約記憶體的 1/5，留空間給 API、建置與每月演練。        |
| `effective_cache_size`       | `2GB`       | 告訴查詢規劃器作業系統大約能快取多少。                |
| `work_mem`                   | `8MB`       | 資料量小，查詢不複雜。                                |
| `maintenance_work_mem`       | `256MB`     | 讓還原時建索引快一點。                                |
| `wal_compression`            | `on`        | 減少寫入量。                                          |
| `random_page_cost`           | `1.1`       | 磁碟是 SSD 時用。Proxmox 儲存不是 SSD 時改回預設 4。  |
| `log_min_duration_statement` | `1000`      | 超過 1 秒的查詢寫進日誌，方便人工檢查。               |

實際值記在 `production.md`。

### 2.4 B 段：Web、nginx、HTTPS（網域租好後）

1. Web 建置時設 `VITE_API_BASE_URL=https://<網域>/api`。`build-release.sh` 從 `/etc/ledger/web-build.env` 讀這個值。
2. 裝 `nginx`、`certbot`、對應的 DNS 外掛（§2.6）。
3. 照範本寫站台設定：
   - 靜態檔根目錄指向 `/opt/ledger/current/apps/web/dist`。
   - `location /api/` 轉給 `127.0.0.1:<API 埠>`，`proxy_set_header X-Forwarded-For $remote_addr`，`proxy_read_timeout 90s`。
   - `location = /docs` 與 `location /docs/` 回 404。
   - 其他路徑 `try_files $uri /index.html`。
   - 加 `frame-ancestors 'none'` 與 `X-Frame-Options: DENY`。
   - port 80 一律回 301 導向 https。
4. 用 `certbot certonly --dns-<服務商>` 取憑證，確認 `certbot.timer` 啟用。
5. nftables 放行 443 與 80，只限家中區網與 WireGuard 網段。
6. 家中 DNS 把網域指到 VM。
7. 跑 SC-VM9～SC-VM13。

### 2.5 C 段：空機重建

1. 開發者照 `production.md` 開 1 台新 VM，從 A 段做起，只看文件。
2. 用 R5 還原文件，從 Google Drive 的備份還原（R5 的 SC-BK14）。
3. 分開記 2 個時刻：API 恢復可用、完整服務恢復可用。
4. 文件缺步驟時先修文件。修正用另一個 docs PR。
5. 演練完，開發者刪掉演練用 VM（決策 542 (e)）。

### 2.6 DNS 服務商（供開發者租網域時參考）

決策 539 (b) 要求：有 DNS API，而且能發「只能改驗證紀錄」的 token。決策 539 (c) 要求：certbot 外掛在 Debian 13 套件庫裡。

Debian 13 套件庫裡的 certbot DNS 外掛，2026-12-07 查 packages.debian.org，共 7 個：

| 套件                             | Debian 13 版本 | 用途                                    |
| -------------------------------- | -------------- | --------------------------------------- |
| `python3-certbot-dns-cloudflare` | 4.0.0-1        | Cloudflare DNS                          |
| `python3-certbot-dns-desec`      | 1.2.1-4        | deSEC（非營利的免費 DNS 代管）          |
| `python3-certbot-dns-google`     | 4.0.0-2        | Google Cloud DNS                        |
| `python3-certbot-dns-infomaniak` | 0.2.3-2        | Infomaniak                              |
| `python3-certbot-dns-rfc2136`    | 4.0.0-1        | 自架 DNS 伺服器                         |
| `python3-certbot-dns-route53`    | 4.0.0-1        | AWS Route 53                            |
| `python3-certbot-dns-standalone` | 1.1-3          | certbot 自己當 DNS 伺服器，要開連入的埠 |

DigitalOcean、OVH、Gandi 的外掛不在 Debian 13。

網域註冊商與 DNS 代管可以分開：在任何註冊商買網域，再把 NS 紀錄指到 DNS 代管服務。比較：

| 選項（建議順序）    | 符合 539 (b)                                                   | 費用                     | 備註                                                                            |
| ------------------- | -------------------------------------------------------------- | ------------------------ | ------------------------------------------------------------------------------- |
| 1. deSEC 代管 DNS   | 符合：token 可限定子網域名稱與紀錄類型。                       | DNS 代管免費，網域另付。 | 也提供 dynDNS 更新，可當 WireGuard 端點。UniFi 能不能直接更新 deSEC，還沒驗證。 |
| 2. Route 53         | 符合：IAM 政策可限定紀錄名稱與類型。                           | 每個區域每月收費。       | 要開 AWS 帳號。                                                                 |
| 3. Cloudflare       | 不符合：token 最小只能限定到整個區域，同區域的所有紀錄都能改。 | DNS 代管免費。           | 選這個要改決策 539 (b)，屬 Ask first。                                          |
| 4. Google Cloud DNS | 未查證：能不能限定到單筆紀錄。                                 | 每個區域每月收費。       | 要建 GCP 資源，另外核可。                                                       |

`infomaniak` 的 token 權限範圍還沒查證，`rfc2136` 要自架 DNS，`standalone` 要開連入的埠，這 3 個不列入比較。

### 2.7 WireGuard 端點的 DDNS

- 決策 538 (d)：家中公網 IP 會變，WireGuard 端點用 DDNS 名稱。
- UniFi 說明頁列的 DDNS 服務商：afraid、dnspark、dslreports、dyndns、easydns、namecheap、noip、sitelutions、zoneedit。其他服務商可用「自訂」設定，官方不保證。這份清單來自搜尋結果的摘錄，說明頁本身拒絕自動讀取。開發者在 UniFi 控制台的 DDNS 下拉選單確認。
- 開發者現在已經在用 UniFi WireGuard。現有的端點設定能用就沿用，不必改。
- 改用自己網域的 DDNS 時，選項 1（deSEC）的 token 要同時給 A 與 AAAA 的寫入權限。只給 A 時更新會失敗（deSEC 論壇的回報）。

## 3. 驗證方式

- 每條 SC 由開發者在 VM 或 Proxmox 跑指令，貼回輸出。我比對 spec 的條件，結果記在 §7。
- 不需要網路的檢查（範本有沒有內網資訊、`shellcheck`、`nginx -t`）由我在 repo 裡先跑。`nginx -t` 在 VM 上跑。
- SC-VM15 第 1 項用 `git grep -nE` 查 IPv4 樣式、`.lan`、`.local`、`@`，結果記在 PR。
- SC-VM16 在 PR 上由 CI 驗。本步不改程式，本機只跑 `pnpm format:check`。

## 4. 順序與相依

1. **D**：docs PR（部署與 R5 文件）。合併後才開工。
2. **P1**：範本與 `production.md` 的 A、B0 章節，開 PR 合進 `main`。VM 從 `main` clone，所以範本要先合併。依賴 D。
3. **VA**：A 段，SC-VM1～SC-VM5。依賴 P1。
4. **VB0**：B0 段，SC-VM6～SC-VM8。依賴 VA。
5. **R5**：R5 todo 的 T0～T5。依賴 VB0。
6. **VB**：B 段。依賴 R5 與開發者租好網域。`production.md` 的 B 章節與 nginx 範本另開 PR。
7. **VC**：C 段，SC-VM14 與 R5 的 SC-BK14。依賴 VB。
8. **VS**：SC-VM17 開始使用、文件收尾。依賴 VC。

A、B0 執行中發現文件錯誤時，直接在 P1 之後補 docs PR，不等到 C 段。

## 5. 風險與替代做法

| 風險                                                          | 處理                                                                                   |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| 在 VM 上建置時記憶體不足（`vite build` 與 `tsc -b`）。        | 建置時先停 API。仍不足時，回報開發者是否加記憶體。不改成在別處建置，否則違反決策 534。 |
| `pnpm install` 要連 npm registry，VM 要能連外。               | 只放行連出。連入維持預設拒絕。                                                         |
| systemd 沙箱選項讓 API 起不來（例如 Prisma 引擎要寫暫存檔）。 | 一次加 1 個選項，每次確認 API 能啟動。起不來的選項記在 §7 並拿掉。                     |
| nftables 設錯，開發者被鎖在 SSH 外。                          | 套用前先用 `nft -c` 檢查語法。開發者保留 Proxmox 主控台，可以直接登入修。              |
| 查 CI 結果的 GitHub API 有未登入的次數上限。                  | 每次建置只查 1 次。超過上限時腳本中止並提示稍後再試，不改用 token。                    |
| 選定的 DNS 服務商沒有 Debian 13 外掛。                        | 照決策 539 (c)，改用其他工具前先問開發者。                                             |
| 開發者還沒租網域，B 段卡住。                                  | A、B0、R5 不受影響。B 段等網域。                                                       |
| 共用擁有者角色（決策 533 (c)）。                              | 第一階段接受。家人加入前重新評估。                                                     |

### 不採用的做法

- Docker：spec §0 第 10 條，少 1 層要維護。
- Caddy：自動 HTTPS 方便，但 DNS 外掛要自己編譯，不是 Debian 套件。
- 在開發者電腦或 CI 建置再複製到 VM：要多 1 條傳檔與驗證流程。決策 534 (b) 選擇在 VM 上建置。

## 6. 完成條件

- SC-VM1～SC-VM17 全部通過，結果記在 §7。
- R5 的 SC-BK1～SC-BK14 全部通過（記在 R5 plan §7）。
- `production.md` 經過 C 段的空機重建，修正已合併。
- 文件收尾：
  - spec 狀態改成「已實作」，審查報告 R5 列加進度。
  - `security-baseline.md` 的 SEC-3、SEC-4、SEC-5、SEC-7 標註已由反向代理處理。
  - `docs/README.md`、`docs/handoff.md`、`docs/handoff/review-specs.md` 更新。
  - plan 與 todo 移到 `tasks/archive/`。

## 7. 執行紀錄

（各段完成時填寫。只寫結果與遮蔽後的輸出。）
