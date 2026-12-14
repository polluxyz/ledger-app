# 記帳 VM 部署計畫（第一階段）

spec：`docs/specs/r5-vm-deploy.md`（決策 529～546、SC-VM1～SC-VM17）。本步只加範本與文件，不改 `apps/`、`packages/`、schema、API、CI，不加 npm 相依。

> 核可：開發者 2026-12-07 核可本 plan、`tasks/r5-vm-deploy-todo.md` 與 spec（含 §10 的 6 項，第 5 項照 Codex）。決策號是暫定值，待 main 確認。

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
| `ops/deploy/build-release.sh`               | 在 VM 上建置指定 commit 到新的發布目錄（決策 534 (c)～(g)）。只用 bash 與 repo 的指令。 |
| `ops/deploy/web-build.env.example`          | Web 建置設定範本，只有 `VITE_API_BASE_URL` 的預留位置（決策 536 (d)）。B 段才用。       |
| `docs/operations/production.md`             | 安裝、部署新版、切回前一版、人工檢查、從零重建、演練紀錄表（決策 545 (c)）。            |

### 主機上的路徑

| 路徑                                          | 用途                                                                                                      |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `/opt/ledger/releases/<UTC 時間>-<短 commit>` | 每次建置 1 個發布目錄。建好後擁有者改成 root，服務帳號只能讀。目錄內的 `RELEASE` 檔記 commit 與建置設定。 |
| `/opt/ledger/current`                         | 「目前版本」連結，指向某個發布目錄。                                                                      |
| `/etc/ledger/api.env`                         | API 環境設定，權限 600。                                                                                  |
| `/etc/ledger/certbot-dns.ini`                 | DNS API token，權限 600（B 段）。                                                                         |
| `/etc/ledger/web-build.env`                   | Web 建置設定（B 段）。`VITE_API_BASE_URL` 不可為空，空值時建置中止。                                      |
| `/srv/backup/ledger`                          | NAS 的 NFS 掛載點，R5 使用（R5 plan 的主機路徑表）。                                                      |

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

1. 建服務帳號 `ledger`，不能登入（shell 設成 `nologin`）。另建建置帳號 `ledger-build`，不能 sudo，只能寫 `/opt/ledger/releases/` 下正在建置的目錄。
2. 下載 Node 官方壓縮檔，比對 SHA-256，解到 `/opt/node`。版本照 `.node-version`（目前 24.22.1）。用 corepack 或官方方式裝 `packageManager` 指定的 pnpm 版本。
3. 以 `ledger-build` 跑 `build-release.sh <commit> [--web]`：
   1. 確認 commit 在 `main` 上，而且 GitHub 上這個 commit 的 CI 結果是成功。腳本用公開 API 查，查不到或不是成功就中止。
   2. 在新的發布目錄 clone 並 checkout。
   3. 照決策 534 (c) 的順序建置。B0 段不加 `--web`，只建 API。B 段起一律加 `--web`，從 `/etc/ledger/web-build.env` 讀設定。建置時不設 `NODE_ENV`。
   4. 確認 `git status --porcelain` 是空的，代表 lockfile 沒被改。
   5. 寫 `RELEASE` 檔：commit、建置時間、Node 與 pnpm 版本、`VITE_API_BASE_URL`。
4. 開發者用 sudo 把整個目錄改成 root 擁有、服務帳號只能讀。
5. 寫 `/etc/ledger/api.env`：照決策 536，`DATABASE_URL` 指本機資料庫，`CORS_ORIGIN` 先填 https 的預留網址。
6. 建資料庫角色與資料庫，明確帶 `DATABASE_URL` 跑 `prisma migrate deploy`。
7. 照範本裝 systemd 服務，啟動後跑 SC-VM6～SC-VM8。SC-VM6 要建 2 個不同的 commit。

部署新版的步驟（寫進 `production.md`）：

- 沒有 migration：建新發布目錄 → 切換連結 → 重啟 API → 驗證。失敗時切回前一版。
- 有 migration：停 API → `systemctl start ledger-backup.service` 並確認成功 → `prisma migrate deploy` → 切換連結 → 啟動 API → 驗證。任一步失敗時，API 保持停止，照 R5 還原後才啟動（決策 534 (h)）。

### 2.3 PostgreSQL 參數（建議值，隨 plan 核可）

依 4 GB 記憶體，API 與 PostgreSQL 同機：

| 參數                         | 值          | 理由                                                  |
| ---------------------------- | ----------- | ----------------------------------------------------- |
| `listen_addresses`           | `localhost` | 只聽本機（決策 533 (a)）。                            |
| `max_connections`            | `40`        | Prisma 連線池加 R5 腳本與人工連線，用不到預設的 100。 |
| `shared_buffers`             | `512MB`     | 約記憶體的 1/8，留空間給 API、建置與每月演練。        |
| `effective_cache_size`       | `2GB`       | 告訴查詢規劃器作業系統大約能快取多少。                |
| `work_mem`                   | `4MB`       | 資料量小，查詢不複雜。                                |
| `maintenance_work_mem`       | `256MB`     | 讓還原時建索引快一點。                                |
| `autovacuum_work_mem`        | `64MB`      | 不跟著 `maintenance_work_mem` 用到 256MB。            |
| `wal_compression`            | `on`        | 減少寫入量。                                          |
| `random_page_cost`           | `1.1`       | 磁碟是 SSD 時用。Proxmox 儲存不是 SSD 時改回預設 4。  |
| `log_min_duration_statement` | `1000`      | 超過 1 秒的查詢寫進日誌，方便人工檢查。               |
| `log_parameter_max_length`   | `0`         | 慢查詢日誌不記參數值，避免記帳資料與密碼雜湊進日誌。  |

設定檔放在 `/etc/postgresql/18/main/conf.d/`，不改主設定檔。實際值記在 `production.md`。

2 位 advisor 的差異：`shared_buffers` Codex 認為 768MB 可以，Gemini 建議 512MB；`maintenance_work_mem` Codex 認為 256MB 可以，Gemini 建議 128MB。我選 `shared_buffers` 512MB，因為 VM 還要在本機建置與跑每月演練；`maintenance_work_mem` 只在建索引與還原時用，維持 256MB。

### 2.4 B 段：Web、nginx、HTTPS（網域租好後）

1. Web 建置時設 `VITE_API_BASE_URL=https://<網域>/api`。`build-release.sh` 從 `/etc/ledger/web-build.env` 讀這個值。
2. 裝 `nginx`、`certbot`、對應的 DNS 外掛（§2.6）。
3. 照範本寫站台設定：
   - 靜態檔根目錄指向 `/opt/ledger/current/apps/web/dist`。
   - `location /api` 轉給 `proxy_pass http://127.0.0.1:<API 埠>;`，網址結尾不加 `/`，保留 `/api` 前綴。`/api` 與 `/api/` 都進這個 location，不會落到 SPA。
   - `proxy_set_header X-Forwarded-For $remote_addr`，`proxy_read_timeout 90s`。
   - `location ^~ /docs` 回 404，涵蓋 `/docs`、`/docs/`、`/docs-json`、`/docs-yaml`。
   - 其他路徑 `try_files $uri /index.html`。
   - 加 `frame-ancestors 'none'` 與 `X-Frame-Options: DENY`。
   - port 80 一律回 301 導向 https。
4. 用 `certbot certonly --dns-<服務商> --deploy-hook "systemctl reload nginx"` 取憑證，確認 `certbot.timer` 啟用。DDNS 與憑證驗證的憑證分開（決策 539 (h)）。
   - `certbot renew --dry-run` 預設不跑 deploy hook。加 `--run-deploy-hooks` 驗證 hook 真的會執行。2026-12-13 在 VM 上查證：Debian 13 的 certbot 4.0.0 支援這個選項。
   - deSEC 外掛預設等 80 秒讓紀錄傳播，實測不夠。加 `--dns-desec-propagation-seconds 180`，續期設定會記下這個值。
5. nftables 放行 443 與 80，只限家中區網與 WireGuard 網段。實際網段記在 §7 的遮蔽紀錄，由開發者確認只有信任的裝置（SC-VM9 第 4 項）。
6. 家中 DNS 把網域指到 VM。
7. 跑 SC-VM9～SC-VM13。

### 2.5 C 段：空機重建

1. 開發者照 `production.md` 開 1 台新 VM，從 A 段做起，只看文件。
2. 隔開正式環境（決策 542 (e)）：
   - 不掛正式的 NAS 備份區，不啟用備份排程，不加入 Proxmox 整機備份排程。
   - 演練用 VM 不授權 Google Drive，不會寫入正式資料夾。
   - 不用正式 VM 的 IP 與 DDNS 名稱。不改家中 DNS，演練用電腦改 hosts 檔。
   - certbot 加 `--staging`，用 Let's Encrypt 的測試環境。
3. 用 R5 還原文件，從 Google Drive 的備份還原（R5 的 SC-BK14）。開發者用自己的電腦從 Drive 下載備份，在離線環境用私鑰解密，再把解好的備份複製到演練用 VM。
4. 分開記 2 個時刻：API 恢復可用、完整服務恢復可用。
5. 文件缺步驟時先修文件。修正用另一個 docs PR，也套回原本的 VM。
6. 演練完，開發者撤銷演練用的暫時授權（例如演練用的 DNS token），再刪掉演練用 VM（決策 542 (g)）。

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

| 選項（建議順序）    | 符合 539 (b)                                                   | 費用                     | 備註                                                                                              |
| ------------------- | -------------------------------------------------------------- | ------------------------ | ------------------------------------------------------------------------------------------------- |
| 1. deSEC 代管 DNS   | 符合：token 可限定子網域名稱與紀錄類型。                       | DNS 代管免費，網域另付。 | 也提供 dynDNS 更新。2026-12-13 查：`dedyn.io` 從 2026-09-21 起暫停新註冊。DDNS 改用 §2.7 的做法。 |
| 2. Route 53         | 符合：IAM 政策可限定紀錄名稱與類型。                           | 每個區域每月收費。       | 要開 AWS 帳號。                                                                                   |
| 3. Cloudflare       | 不符合：token 最小只能限定到整個區域，同區域的所有紀錄都能改。 | DNS 代管免費。           | 開發者 2026-12-07 核可：另開專用 zone，用 CNAME 指過去。外掛不跟 CNAME，見補充。                  |
| 4. Google Cloud DNS | 未查證：能不能限定到單筆紀錄。                                 | 每個區域每月收費。       | 要建 GCP 資源，另外核可。                                                                         |

`infomaniak` 的 token 權限範圍還沒查證，`rfc2136` 要自架 DNS，`standalone` 要開連入的埠，這 3 個不列入比較。

補充：

- 選 Cloudflare 時，Codex 建議另開 1 個只放驗證紀錄的 zone，用 CNAME 把 `_acme-challenge` 指過去，token 只給那個 zone。Gemini 認為網域只給記帳用時，單一 zone 的 token 就可以。開發者 2026-12-07 選 Codex 的做法（決策 539 (i)）。
- 2026-12-11 查證：Debian 13 的 Cloudflare 外掛（4.0.0）不會跟著 CNAME 改專用 zone。加上這個功能的 certbot PR #10371 查詢時仍未合併；通用的 CNAME 委派 issue #10555 已在 2026-02-03 關閉，certbot 團隊改走 dns-persist-01（#10549）。所以選項 3 要換工具才做得到。Debian 的 deSEC 外掛 1.2.1 也不跟 CNAME（上游 main 分支才有），本案不用 CNAME，不受影響。
- 憑證會公開記在 CT log。網域與子網域名稱不用真名、專案名（決策 539 (g)）。

### 2.7 WireGuard 端點的 DDNS

- 決策 538 (d)：家中公網 IP 會變，WireGuard 端點用 DDNS 名稱。
- UniFi 說明頁列的 DDNS 服務商：afraid、dnspark、dslreports、dyndns、easydns、namecheap、noip、sitelutions、zoneedit。其他服務商可用「自訂」設定，官方不保證。這份清單來自搜尋結果的摘錄，說明頁本身拒絕自動讀取。開發者在 UniFi 控制台的 DDNS 下拉選單確認。
- 2026-12-13 更正：原本寫「現有的端點設定能用就沿用」。實際上 UniFi 的動態 DNS 是空的，WireGuard 端點原本是裸 IP。
- 2026-12-13 開發者決定：用 No-IP 免費版。UniFi 原生支援，不必在家中機器另跑更新程式。
  - DDNS 名稱是 No-IP 提供的隨機短名稱，和 `<網域>` 無關。`<網域>` 不加 CNAME 指過去（決策 538 (d)）。
  - 名稱只建 A 紀錄，不勾萬用字元。不申請憑證。
  - UniFi 設定位置：設定 → 網際網路 → Internet 1 → 動態 DNS。Service 選 `noip`，Hostname 填 `all.ddnskey.com`，Server 留空。
  - 帳密填 No-IP 的 DDNS Key。DDNS Key 只能更新 1 個名稱，不是帳號密碼。
  - DDNS 名稱與 DDNS Key 只存在路由器與密碼管理器（決策 540 (e)）。
  - 免費版每 30 天要到 No-IP 確認 1 次，否則名稱會被停用。開發者在行事曆設提醒。
- 不採用的做法：
  - deSEC 的 `dedyn.io`：暫停新註冊（§2.6）。
  - 在 `<網域>` 底下建 DDNS 紀錄：DDNS 的更新憑證會能改到網域的公開 DNS，而且要在家中另跑更新程式。
  - 向 HiNet 申請固定 IP：要付費。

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
5. **R5**：R5 todo 的 T0～T6。依賴 VB0。
6. **VB**：B 段。依賴 R5 與開發者租好網域。`production.md` 的 B 章節與 nginx 範本另開 PR。
7. **VC**：C 段，SC-VM14 與 R5 的 SC-BK14。依賴 VB。
8. **VS**：SC-VM17 開始使用、文件收尾。依賴 VC。

A、B0 執行中發現文件錯誤時，直接在 P1 之後補 docs PR，不等到 C 段。

## 5. 風險與替代做法

| 風險                                                          | 處理                                                                                       |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| 在 VM 上建置時記憶體不足（`vite build` 與 `tsc -b`）。        | 建置時先停 API。仍不足時，回報開發者是否加記憶體。不改成在別處建置，否則違反決策 534。     |
| `pnpm install` 要連 npm registry，VM 要能連外。               | 只放行連出。連入維持預設拒絕。                                                             |
| systemd 沙箱選項讓 API 起不來（例如 Prisma 引擎要寫暫存檔）。 | 一次加 1 個選項，每次確認 API 能啟動。起不來的選項記在 §7 並拿掉。                         |
| nftables 設錯，開發者被鎖在 SSH 外。                          | 套用前先用 `nft -c` 檢查語法。開發者保留 Proxmox 主控台，可以直接登入修。                  |
| 查 CI 結果的 GitHub API 有未登入的次數上限。                  | 每次建置只查 1 次。超過上限時腳本中止並提示稍後再試，不改用 token。                        |
| 選定的 DNS 服務商沒有 Debian 13 外掛。                        | 照決策 539 (c)，改用其他工具前先問開發者。                                                 |
| 開發者還沒租網域，B 段卡住。                                  | A、B0、R5 不受影響。B 段等網域。                                                           |
| 共用擁有者角色（決策 533 (c)）。                              | 第一階段接受。家人加入前重新評估。                                                         |
| 家中區網任何裝置都能呼叫註冊端點（決策 529 (e)）。            | 第一階段接受，前提是區網與 WireGuard 只有信任的裝置。家人加入前加註冊控管。                |
| Node 或 pnpm 版本隨 repo 升級，VM 上的版本落後。              | `production.md` 寫升級步驟：比對 `.node-version` 與 `packageManager`，不同時先升級再建置。 |
| 有 migration 的部署中途失敗。                                 | API 保持停止，照 R5 還原後才啟動（決策 534 (h)）。                                         |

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

- 2026-12-07 P1：新增 `ops/deploy/` 的 6 個範本與 `build-release.sh`，以及 `production.md` 的 A、B0、部署、切回、人工檢查、升級、重建章節。nginx 範本照 §4 延到 VB。`build-release.sh` 在開發者電腦（Git Bash）測過：假 commit、CI 失敗、不在 main、空的與相對的 `VITE_API_BASE_URL`、短 SHA 都中止；main 上的 commit 完整建置成功。shellcheck 0.12.0 沒有警告。VM 上的指令待 VA、VB0 驗證。
- 2026-12-09 VA：SC-VM1～SC-VM4 通過，SC-VM5 待 2026-12-10 每日備份跑完後確認。
- 2026-12-10 VA：SC-VM5 通過。當天 03:00 的 Proxmox 每日整機備份工作狀態 OK（03:00:02～03:03:45），備份儲存區列出記帳 VM 當天的備份檔 1 份（`vma.zst`，約 2.0 GB）。VA 完成。
  - SC-VM1：VM 設定符合 §2.1，Guest Agent 有回應，swap 已啟用。
  - SC-VM2：密碼登入與 root 登入都被拒絕；管理位址以外的裝置連不上 22 埠；自動更新只留安全更新，不自動重開機。
  - SC-VM3：PostgreSQL 18 只聽本機位址。建庫後查到 locale provider 是 `builtin`，locale 是 `C.UTF-8`。
  - SC-VM4：掛載類型是 NFS；NAS 關機時 VM 照樣開機、SSH 能登入；NAS 開回後目錄可讀。
  - `production.md` 照實作修正 A 段：啟動延遲設在 NAS 的 VM 上；安裝時設固定 IP；補 NAS 端的準備步驟；Windows 放公鑰的指令；`swapon` 加 `sudo`；NAS 關機時改看 `/proc/mounts`。
- 2026-12-09 VB0：SC-VM6～SC-VM8 通過。過程中在 VM 上發現 3 個問題，已修正（PR 273）。
  - `build-release.sh`：第 1 次建置成功，第 2 次在 `pnpm install` 得 `EACCES`。原因是 pnpm 用硬連結把套件從快取放進發布目錄，§2.3 把發布目錄改成 root 擁有時，快取裡的同 1 份檔案也變成 root 的（同 1 個 inode，連結數 3，快取內 36242 個檔案屬於 root）。修法：`pnpm install` 加 `--package-import-method=copy`。VM 上要刪掉已損壞的快取再建置。VM 實測：刪掉快取、加上這個選項後建置成功；發布目錄內檔案的連結數是 1；改擁有者後快取內屬於 root 的檔案是 0 個。
  - `production.md` §2.2：`sudo corepack enable` 得 `env: 'node': No such file or directory`，因為 `sudo` 的 PATH 沒有 `/opt/node/bin`。改成用 `sudo env PATH=...` 執行。
  - `production.md` §2.3：發布目錄改權限後，管理帳號讀不到 `RELEASE`，`cat` 要加 `sudo`。
  - 沙箱選項全部保留，API 能啟動，沒有拿掉任何選項。
  - 驗收結果：SC-VM6～SC-VM8 通過。
    - SC-VM6：建了 3 個 commit（`64a66ec`、`1d48d4e`、`60d9ce7`）。在前 2 版之間切過去再切回來，服務都是 `active`，工作目錄跟著換，`/docs` 都是 404。發布目錄的擁有者是 root，服務帳號只能讀（`root:ledger`，750）；建置後 `git status` 沒有改動；`RELEASE` 檔的 commit、Node、pnpm 版本正確。
    - `60d9ce7` 用 PR 273 合併後重裝的腳本建置，沿用上一次改過擁有者之後的快取，建置成功；發布目錄內檔案的連結數是 1，快取內屬於 root 的檔案是 0 個。目前版本指向這一版。
    - SC-VM7：服務 `active`，只聽 `127.0.0.1:3000`；`kill -9` 後自動重啟（NRestarts=1）；`/docs` 與 `/docs-json` 404；AI 解析回 503 `AI_NOT_CONFIGURED`；`api.env` 是服務帳號擁有、權限 600；從開發者電腦連不上 3000 埠。
    - SC-VM8：34 個 migration 全部套用，schema 是最新；註冊 201、登入拿到 token、建交易 201。測試用的假帳號與 1 筆交易留在正式資料庫，SC-VM17 重建資料庫時清掉。
- 2026-12-11 VB（repo 部分）：開發者要求先推進部署，網域還沒租，所以先做範本與文件，VM 上的步驟等網域。新增 `ops/deploy/nginx-ledger.conf.example` 與 `production.md` §6。
  - 本機測試：在開發者電腦的 WSL Debian 13 解開 Debian 13 的 nginx 1.26.3 套件（只解到暫存目錄，沒有安裝），用自簽憑證、假的 API 跑範本。`nginx -t` 通過。http 回 301 導向 `https://<網域>`；首頁、深層網址、`theme-init.js` 回 200 且 `no-cache`；`/assets/` 的檔案長期快取，找不到時回 404；`/docs`、`/docs/`、`/docs-json`、`/docs-yaml` 都是 404；`/api`、`/api/`、`/api/nope?a=1` 原樣轉給 API；用戶端送的 `X-Forwarded-For` 被換成實際來源位址；所有回應都有 `frame-ancestors 'none'` 與 `X-Frame-Options: DENY`。HTTP/2 沒有測到，本機 curl 不支援。
  - 安全標頭放在 server 層，location 裡不寫 `add_header`，否則 server 層的標頭不會套用。API 回應也會帶這 2 個標頭，不影響 API。
  - nginx 用 `www-data` 執行，讀不到 `root:ledger` 750 的發布目錄。§2.3 第 4 步加上：只對 `apps/web/dist` 開放其他帳號讀取，路徑上的目錄只給進入權限。
  - 待查證：certbot 的 Cloudflare 外掛會不會跟著 CNAME 改專用 zone（只影響選 Cloudflare 時）；`--run-deploy-hooks` 是否支援，VM 上查。
- 2026-12-12 VB 前置：網域與 DNS 準備好。開發者另開 1 個顧問 session 處理，以下照該 session 的交接摘要記錄。網域只寫在 VM 與開發者的密碼管理器。
  - 註冊商與 DNS 代管分開。註冊商帳號開了 2FA、自動續約、網域鎖定、WHOIS 隱私。DNS 代管用 deSEC。
  - NS 已生效：向 .com 的權威伺服器查、向家中 DNS 查，都回 deSEC 的 2 台 NS。DNSSEC 已啟用，.com 上的 DS 紀錄與 deSEC 一致。公開 DNS 沒有 A、AAAA 紀錄。
  - 憑證驗證用的 token 符合決策 539 (b)：預設規則不給寫入，例外規則只給 `_acme-challenge` 的 TXT；建立、刪除網域與管理 token 的權限都關閉；閒置 120 天失效，不設總有效期限。token 存在開發者的密碼管理器，B 段時由開發者放到 VM（決策 540）。
  - 開發者在自己電腦用這個 token 實測 6 項，結果都符合預期：查網域所屬 zone 成功（文件沒寫限定 token 能不能查）；寫 `_acme-challenge` 的 TXT 成功；寫其他名稱的 TXT 得 403；寫網域本身的 A 得 403；用空的紀錄清除 `_acme-challenge` 的 TXT 成功；再查得 404。這些 API 呼叫與 deSEC 外掛 1.2.1 原始碼用的相同。設定權限用的臨時管理 token 已刪除。
  - 不建 DDNS token。WireGuard 端點沿用現有 UniFi 設定（§2.7）。2026-12-13 更正：UniFi 的動態 DNS 原本是空的，改用 No-IP，見 §2.7 與下一筆紀錄。
  - Cloudflare 外掛不跟 CNAME，查證結果寫在 §2.6。`--run-deploy-hooks` 仍待 VM 上查（2026-12-13 查證支援）。
  - `production.md` §6 補上：deSEC token 的權限與閒置期限、第 1 次取憑證先加 `--dry-run`、VM 區網位址做 DHCP 保留、WireGuard 的 `AllowedIPs` 要涵蓋路由器位址。
- 2026-12-13 VB（VM 上）：SC-VM10～SC-VM13 通過。SC-VM9 第 1～4 項通過，換 IP 後重連待驗。先用主網域做完一輪，再照開發者決定搬到子網域，搬完重跑驗收。網域、子網域、IP、DDNS 名稱只寫在 VM、路由器與開發者的密碼管理器。
  - 憑證：第 1 次 dry-run 失敗，Let's Encrypt 查 `_acme-challenge` 得 NXDOMAIN。原因是 deSEC 外掛預設只等 80 秒。加 `--dns-desec-propagation-seconds 180` 後 dry-run 與正式申請都成功，憑證是 ECDSA，續期設定記下 180 秒與 `renew_hook = systemctl reload nginx`。
  - 第 1 次正式申請時 deploy hook 報 `Unit nginx.service not found`。原因是當時 nginx 還沒安裝，憑證照樣存下。`production.md` §6.2 補上這個說明。
  - Web 建置：`web-build.env` 是 root:ledger-build 640。`CORS_ORIGIN` 從 B0 的預留網址改成實際網址。含 Web 的新版建置成功，`migrate status` 34 個 migration 都已套用。
  - nginx 1.26.3，`nginx -t` 通過。防火牆 `WEB_NETS` 是 {家中區網, WireGuard 網段}，`nft -c` 通過，另開終端機的 SSH 能登入。開發者確認區網只有信任的裝置，沒有訪客 Wi-Fi（SC-VM9 第 4 項）。
  - 家中 DNS：路由器替 VM 做固定位址，加 1 筆本機 DNS 紀錄指到 VM。查詢回 VM 的區網位址。
  - SC-VM10（開發者電腦，PowerShell 的 `curl.exe`）：http 回 301 導向 https；`/docs`、`/docs/`、`/docs-json`、`/docs-yaml` 都是 404；`/api`、`/api/`、`/api/no-such-path` 都回 API 的 JSON 404；`/transactions` 回首頁的 HTML，瀏覽器顯示交易頁；Web 回應有 `frame-ancestors 'none'` 與 `X-Frame-Options: DENY`；API 回應有 `nosniff` 與 `no-referrer`。`connect-src` 在建置時寫進 `index.html` 的 `<meta>`，值是 `'self'` 與實際網址，不在回應標頭。curl.exe 走 HTTP/1.1，瀏覽器的 HTTP/2 沒有另外查。
  - SC-VM11：`nginx -T` 有 `X-Forwarded-For $remote_addr` 與 `proxy_read_timeout 90s`。
  - SC-VM13：token 檔 root 600。`certbot renew --dry-run --run-deploy-hooks` 成功，日誌有 nginx 重新載入的紀錄。
  - SC-VM12：開發者在 Google Cloud Shell 裝 nmap 7.94，從家外掃家中公網 IP。22、80、443、3000、5173、5432、8006 都是 filtered（3.07 秒）。全部 65535 個 TCP 埠都沒有開著的（130.41 秒）。Cloud Shell 會斷線，所以用 `nohup` 加 `-oN` 把結果寫檔。路由器的連接埠轉送是 0 條，外部放行規則只有 DHCPv6、ICMPv6、WireGuard 的 UDP 與回應流量。WireGuard 的 UDP 由路由器接收，不到 VM。
  - SC-VM9：家中的電腦與手機開網站，憑證由 Let's Encrypt 簽發，沒有警告。手機改用行動網路並連上 WireGuard，登入後新增 1 筆交易成功。斷開 WireGuard 後連不上。待驗：家中公網 IP 改變後，手機用同一份設定能重連。
- 2026-12-13 網址搬家：記帳從主網域搬到 1 個中性子網域（決策 539 (g) 補充）。
  - 起因：開發者說主網域以後可能放首頁或導覽頁。
  - advisor 第 1 輪（問繼續用主網域或改萬用字元憑證）：Codex 與 Gemini 都建議繼續用主網域，並事先說明「主網域另有用途時改用子網域」。我原本建議萬用字元憑證，被 2 人的理由說服：2 台 VM 續期時會互相覆寫 `_acme-challenge` 紀錄；任一台 VM 被入侵就能冒充另一台。
  - advisor 第 2 輪（問整體命名）：2 人都建議主網域留給首頁、家中服務各用中性子網域、各用 1 張一般憑證與 1 個 token。2 人都反對子網域直接用專案名，理由是 CT log 公開（決策 539 (g)）。
  - 步驟：deSEC 建新 token，只能寫 `_acme-challenge.<子網域>` 的 TXT；取新憑證（dry-run 與正式都成功，ECDSA）；nginx 改用新名稱與新憑證；`CORS_ORIGIN` 與 `VITE_API_BASE_URL` 改新網址後重新建版，前一版保留可切回；家中 DNS 改指新名稱；確認 nginx 沒用到舊憑證後刪掉舊憑證。SC-VM10、SC-VM11、SC-VM13 用新網址重跑，結果同上一筆。
- 2026-12-13 DDNS：照 §2.7 改用 No-IP 免費版。
  - 起因：架 WireGuard 時發現 UniFi 的動態 DNS 是空的。開發者要求家中 IP 換了也能直接連線。現在用裸 IP 能連，代表沒有 CGNAT（電信商共用公網 IP）。
  - advisor：Codex 推薦 No-IP。Gemini 推薦 deSEC 的 `dedyn.io`，但它已暫停新註冊。Gemini 對 No-IP 的顧慮是每月要確認、權限切不細；DDNS Key 只能改 1 個名稱，處理了後者，每月確認用行事曆提醒。2 人都同意 DDNS 名稱不放在 `<網域>` 底下，也不從 `<網域>` 加 CNAME。
  - 驗證：路由器存檔後，No-IP 上的位址從測試值 1.2.3.4 自動改回家中 IP。用公開 DNS（1.1.1.1）查 DDNS 名稱，回家中 IP，TTL 60。手機的 WireGuard 端點改成 DDNS 名稱，`AllowedIPs` 是家中區網與 WireGuard 網段。
  - WireGuard 只在連線時解析 1 次端點名稱。家中 IP 改變後，關掉再開 WireGuard 就會重新解析。
- 2026-12-13 清理：nginx 設定的備份檔已刪除。3 輪 advisor 的 6 個對話都已釋放（run `run_bcedf9aecfaf`、`run_a2cca75ffed6`、`run_271f06f379d0`）。開發者待做：刪 Cloud Shell 的掃描結果檔、確認 deSEC 只剩記帳用的 token（臨時管理 token 與主網域的 token 都刪掉）、No-IP 開 2FA。
