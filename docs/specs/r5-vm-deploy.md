# Spec：記帳 VM 部署（第一階段）

> 狀態：**草稿，待核可**。實作計畫：[`tasks/r5-vm-deploy-plan.md`](../../tasks/r5-vm-deploy-plan.md)。
> 上游：[`r5-backup-restore.md`](r5-backup-restore.md) §1「範圍外」把建 VM 與正式部署另立 spec；[`security-baseline.md`](security-baseline.md) §5.1；[`docs/reports/2026-11-11-project-review.md`](../reports/2026-11-11-project-review.md) R10、R11。
> 依據：
>
> - 開發者決定：
>   - 2026-11-23：主機用家用 Proxmox 上新建的專用 VM，不與其他專案共用 PostgreSQL。
>   - 2026-11-29：先建 VM，再在 VM 上實作與驗證 R5。網域由開發者之後自己租。
>   - 2026-12-07：第一階段只有開發者本人用真實資料，家人等上線條件做完再加入。同意 9 項部署假設（§0 標「已核可」的條目）。連線繼續用區網與 UniFi WireGuard。
>   - 以上都不授權租用付費服務。網域由開發者自己租。建立雲端資源前另外核可。
> - `advisor`（Codex 與 Gemini，2026-11-29，共 2 輪，每輪同時獨立徵詢）：
>   - 共識：先做基礎與只聽本機的 API，再驗 R5，最後才開 Web 與 HTTPS；用全新空 VM 驗「從零重建」；`NODE_ENV=production` 必設；不開 AI 時不可用 `fake`。
>   - 保留的分歧：最先該問開發者哪一題。開發者選「只有本人用」後，這個分歧不影響決定。
>
> 編號：決策 529～546（暫定，待 main 確認），成功條件 `SC-VM1`～`SC-VM17`。本步沒有畫面，不用 W 號。
>
> 本 repo 是公開的。本 spec、`ops/deploy/` 與營運文件不寫內網 IP、主機名、網域、硬體序號、帳號名、email。這些值只放在主機上的設定檔與開發者的密碼管理器。

---

## 0. 假設

標「已核可」的條目，開發者 2026-12-07 已同意方向。標「建議值」的條目隨本 spec 一起核可。

1. **使用範圍**（已核可）：第一階段只有開發者本人用真實資料，不算上線。資安基線 §5.1 的 SEC-1、SEC-8、SEC-9、隱私政策、AI 告知同意、註冊控管，留到家人加入前完成。R5 決策 390 (g) 不觸發。
2. **順序**（已核可）：A 基礎 → B0 只聽本機的 API → R5 驗證 → B 其餘（Web、反向代理、HTTPS、防火牆）→ C 空機重建（決策 530）。
3. **VM 規格**（已核可）：Debian 13，2 vCPU、4 GB 記憶體、60 GB thin 磁碟（決策 531）。
4. **建置**（已核可）：在 VM 上建置通過 CI 的固定 commit，發布目錄不可變（決策 534）。
5. **連線**（已核可）：只走家中區網與 UniFi WireGuard，不開公網連入（決策 538）。
6. **憑證**（已核可）：Let's Encrypt DNS-01。網域租好前，B 段的 HTTPS 先不做（決策 539）。
7. **資料庫角色**（已核可）：API 與 migration 共用 1 個擁有者角色，家人加入前重新評估（決策 533）。
8. **環境設定**（已核可）：`NODE_ENV=production`、`HOST=127.0.0.1`、不開 AI 時回 503（決策 536）。
9. **repo 結構**（已核可）：`ops/deploy/` 只放 `*.example` 範本，另寫 `docs/operations/production.md`（決策 545）。
10. **部署方式**（建議值）：直接安裝加 systemd，不用 Docker。理由：家中另一個專案用同樣做法，開發者熟悉；少 1 層要維護。
11. **反向代理軟體**（建議值）：nginx 加 certbot，都用 Debian 套件（決策 537、539）。
12. **進行方式**（建議值）：要 sudo 的步驟由開發者執行，規劃者提供指令並讀回結果（決策 544）。

---

## 1. 目標與成功樣貌

現在記帳系統只在開發者電腦上跑，沒有正式環境。本步在家用 Proxmox 上建 1 台專用 VM，讓開發者本人可以用真實資料記帳。VM 只對家中區網與 WireGuard 開放。部署步驟全部寫成文件，VM 壞掉時可以照文件在新 VM 重建。

例子：

1. 開發者在家用電腦或手機開 `https://<網域>`，登入後記 1 筆帳。
2. 開發者在外面時先連 WireGuard，再開同一個網址。沒連 WireGuard 時連不到。
3. 有新版要部署時，開發者在 VM 上建置 CI 通過的 commit，先跑 R5 的手動備份，再執行 migration，最後切換到新版。新版有問題時切回前一版。
4. VM 壞掉時，開發者照 `docs/operations/production.md` 的「從零重建」章節建新 VM，再照 R5 還原資料。

### 範圍外

- 公網開放、App 串接、家人或其他人使用：家人加入前另立 spec，處理決策 529 列出的條件。
- R10 的 `trust proxy` 與限流：由 main 協調改 API（決策 546）。
- 開啟 AI 記帳：要建正式環境的雲端服務帳號，另外核可。
- 外部告警、監控服務：沿用 R5 決策 392 的人工檢查。
- 手機 App 的部署：手機版仍待定。

---

## 2. 決策

| #   | 決策                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 529 | **使用範圍與家人加入的條件**：<br>(a) 第一階段只有開發者本人用真實資料。資安基線定義「上線＝第一次讓開發者以外的人用真實資料」，所以本步不算上線。<br>(b) 家人加入前必須完成：資安基線 §5.1 全部條目、R10、隱私政策、AI 告知同意、註冊控管（現在 `POST /auth/register` 對所有能連到的人開放）、重新評估資料庫分角色（決策 533 (c)）。<br>(c) 這些條件另立 spec，屬 Ask first。<br>(d) 本步不對公網開放任何服務（`AGENTS.md` §9）。                                                                                                                                                                                                                                                                                                                               |
| 530 | **分段與順序**，每段通過驗收才進下一段：<br>A. 建 VM、主機強化、PostgreSQL 18、NAS 的 NFS 掛載、確認 Proxmox 整機備份涵蓋新 VM。<br>B0. 在 VM 上建置 API，只聽 127.0.0.1，只放合成資料。<br>R5. 照 R5 spec 在 VM 上實作並驗證 `SC-BK1`～`SC-BK13`（決策 541）。<br>B. Web、反向代理、HTTPS、防火牆放行 443 與 80。這段等開發者租好網域才做。<br>C. 開 1 台全新的空 VM，照 `production.md` 從零重建，並跑 R5 的 `SC-BK14`（決策 542）。<br>C 通過後，正式資料庫清空，開發者開始用真實資料。                                                                                                                                                                                                                                                                       |
| 531 | **VM 規格**：<br>(a) Debian 13，不裝桌面。q35、UEFI、不開 Secure Boot。<br>(b) 2 vCPU（CPU 類型 host）、4 GB 記憶體（不開 ballooning）、60 GB thin 磁碟。另加 2～4 GB swap，用 LVM 分割。<br>(c) 虛擬硬體：VirtIO SCSI single，磁碟開 discard 與 iothread。<br>(d) 裝 qemu-guest-agent，讓 Proxmox 整機備份前能凍結檔案系統。<br>(e) 開機順序排在 TrueNAS 之後。NFS 掛載加 `nofail` 與 `x-systemd.automount`：NAS 還沒起來時，VM 照樣開機。<br>(f) 理由：在 VM 上建置要 1.5～2 GB 記憶體；資料量小；每月還原演練要放第 2 份資料庫。                                                                                                                                                                                                                              |
| 532 | **主機強化**：<br>(a) SSH 只收金鑰，不准 root 登入。<br>(b) nftables（Linux 內建防火牆）預設拒絕連入。SSH 只放行開發者電腦。443 與 80 只放行家中區網與 WireGuard 網段（B 段才開）。80 只用來導向 https（決策 537 (f)）。<br>(c) 自動安裝安全更新，不自動重開機。需要重開機時，開發者在人工檢查時處理。<br>(d) API 用專用服務帳號執行，這個帳號不能登入。<br>(e) 實際的 IP 與網段只寫在 VM 上的設定檔，repo 只放範本（決策 545）。                                                                                                                                                                                                                                                                                                                                |
| 533 | **PostgreSQL**：<br>(a) PostgreSQL 18，從 PGDG 套件庫安裝。只聽本機。資料庫用 `builtin` locale 與 `C.UTF-8`。<br>(b) 參數依 4 GB 記憶體調整，數值由 plan 定，並記在 `production.md`。<br>(c) API 與 `prisma migrate deploy` 共用 1 個擁有者角色。**風險**：API 被入侵時，入侵者可以改表結構或刪表，不只是讀寫資料。接受理由：第一階段只有 1 個使用者，資料可由 R5 備份還原。家人加入前重新評估分成 migration 角色與執行角色（決策 529 (b)）。<br>(d) 正式資料庫從空的開始，用 `prisma migrate deploy` 建表。                                                                                                                                                                                                                                                     |
| 534 | **建置與發布**：<br>(a) 只部署 `main` 上 CI 全部通過的 commit。<br>(b) 在 VM 上用 HTTPS clone 公開 repo，不需要部署金鑰。<br>(c) 建置順序固定：`pnpm install --frozen-lockfile` → `pnpm --filter @ledger/shared build` → `prisma generate` → API build → Web build。<br>(d) 每個 commit 建在自己的發布目錄。建好後改成服務帳號唯讀。用 1 個「目前版本」連結指向發布目錄，切換版本只改這個連結。<br>(e) 至少保留前 1 版的發布目錄。<br>(f) Node 版本符合 `package.json` 的 `engines`，用官方壓縮檔並比對 SHA-256。pnpm 版本照 `packageManager`。<br>(g) 有 migration 時，先跑 R5 的手動備份，成功才執行 `prisma migrate deploy`（R5 決策 386 (e)）。<br>(h) 切回前一版只適用於沒有 migration 的版本。新版有 migration 時，回復方式是 R5 還原。                    |
| 535 | **API 服務**：<br>(a) systemd 服務，用專用服務帳號執行，從 `/etc` 下的環境設定檔讀設定。設定檔權限 600。<br>(b) 異常結束時自動重啟。日誌寫進 journald（systemd 的日誌系統）。<br>(c) 開啟 systemd 的沙箱選項，例如禁止取得新權限、系統目錄唯讀。實際清單由 plan 定，以 API 能正常啟動為準。<br>(d) R11 的 helmet 與 `enableShutdownHooks` 已在 main（#245），部署時不另外加。                                                                                                                                                                                                                                                                                                                                                                                    |
| 536 | **環境設定**：<br>(a) `NODE_ENV=production` 必設。`env.validation.ts` 不檢查這個值，漏設時 `/docs` 會出現（SEC-5）。<br>(b) `HOST=127.0.0.1`，API 只讓本機的反向代理連。<br>(c) `CORS_ORIGIN` 設成 `https://<網域>`。Web 與 API 同網域，瀏覽器不會發跨來源請求，這個值只是保底。<br>(d) Web 建置時 `VITE_API_BASE_URL` 寫完整網址 `https://<網域>/api`。`vite.config.ts` 用 `new URL()` 解析這個值，寫相對路徑會讓建置失敗。<br>(e) `JWT_SECRET` 照 SEC-6 新產生，與開發環境不同，存開發者的密碼管理器。<br>(f) 不開 AI：`LLM_PROVIDER=vertex-anthropic`，不設 `VERTEX_MODEL`，AI 端點回 503。不可用 `fake`：`fake` 會回假的交易草稿。<br>(g) 開發環境用 impersonation（以開發者身分代理服務帳號），沒有金鑰檔可以沿用。正式環境要開 AI 時，另外核可建服務帳號。 |
| 537 | **反向代理**（nginx）：<br>(a) 提供 Web 的靜態檔，並把 `/api` 轉給 127.0.0.1 上的 API。Web 與 API 同網域。<br>(b) SPA fallback（找不到檔案時回首頁，讓前端路由處理）排除 `/api` 與 `/docs`。`/docs` 直接回 404（SEC-5）。<br>(c) 轉給 API 時覆寫 `X-Forwarded-For`，只放實際連線的來源位址，不沿用使用者送來的值。R10 會依賴這一點。<br>(d) 等待 API 回應的上限設 75～90 秒，要大於 AI 呼叫的 60 秒上限。<br>(e) Web 回應加 `Content-Security-Policy: frame-ancestors 'none'` 與 `X-Frame-Options: DENY`，補上 SEC-3、SEC-4 在 `meta` 做不到的部分。<br>(f) `http://` 一律導向 `https://`（SEC-7）。                                                                                                                                                             |
| 538 | **連線**：<br>(a) 開發者的電腦與手機在家時走區網，在外面時先連 UniFi WireGuard。<br>(b) 路由器不轉送任何連入的埠到記帳 VM。<br>(c) 家中 DNS 把網域解析到 VM 的內網位址。WireGuard 連線時也用家中 DNS。<br>(d) 家中公網 IP 會變動。WireGuard 的連線端點用開發者自己網域的 DDNS 名稱。UniFi 支援哪些 DDNS 服務商，plan 先查證。                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| 539 | **HTTPS 憑證**：<br>(a) 用 Let's Encrypt 的 DNS-01 驗證：在 DNS 加 1 筆暫時的驗證紀錄，證明擁有網域，不需要開放連入。<br>(b) 網域由開發者自己租。選服務商的條件：有 DNS API，而且能發「只能改驗證紀錄」權限的 token。<br>(c) certbot 的 DNS 外掛要能從 Debian 套件庫安裝。開發者選的服務商沒有對應外掛時，改用其他工具屬 Ask first。<br>(d) DNS API token 只放在 VM，權限 600，另存 1 份到密碼管理器。<br>(e) 憑證自動續期。<br>(f) 網域租好前，B 段的 HTTPS 先不做，A、B0、R5 不受影響。                                                                                                                                                                                                                                                                        |
| 540 | **機敏值**：<br>(a) 存在 VM 上的機敏值：API 的環境設定檔、DNS API token、R5 的 Google 授權檔。權限都是 600。<br>(b) 每個機敏值另存 1 份到開發者的密碼管理器，讓新 VM 能重建。<br>(c) repo 與文件只寫預留位置。<br>(d) Proxmox 整機備份含這些檔案。NAS 上的整機備份區要限制存取權限（同 R5 決策 393 (b)）。                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 541 | **R5 在 VM 上驗證**：<br>(a) 用獨立的測試資料庫、測試角色、測試備份目錄，不碰之後的正式資料庫。<br>(b) `SC-BK5`、`SC-BK6` 只用 rclone 的本機資料夾模擬 Google Drive，避免在真的 Drive 上製造同名衝突與刪檔。<br>(c) 測完只刪測試用的資料庫、角色、目錄，刪之前列出清單。<br>(d) R5 spec 的 §0 第 10 條、§5、§6、§8 跟著改成在 VM 上驗證。                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 542 | **空機重建**（C 段）：<br>(a) 開 1 台全新的空 VM。只照 `production.md` 的「從零重建」章節與 R5 的還原文件操作，不參考舊 VM。<br>(b) 同時跑 R5 的 `SC-BK14`。<br>(c) 分開記錄 2 個時刻：API 恢復可用、完整服務恢復可用（含反向代理與 HTTPS）。R5 的 1 小時上限只算前者。<br>(d) 文件缺步驟或寫錯時，先修文件再記錄結果。<br>(e) 演練完，開發者刪掉這台演練用 VM。                                                                                                                                                                                                                                                                                                                                                                                                 |
| 543 | **監控與更新**：<br>(a) 沿用 R5 決策 392：開發者每 2～3 天人工檢查 1 次。檢查項目加上 API 服務狀態、憑證到期日、是否有待重開機的更新。<br>(b) 不加外部告警服務。<br>(c) 更新系統套件或 PostgreSQL 小版本後，開發者確認 API 正常。PostgreSQL 大版本升級另外處理（R5 決策 394 (b)）。                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 544 | **進行方式**：<br>(a) 要 sudo 或密碼的步驟由開發者在 Proxmox 或 VM 上執行。規劃者提供指令，讀回輸出後驗收。<br>(b) 規劃者不持有 VM 的登入方式。<br>(c) 每段的指令與輸出摘要記在 plan，不記內網細節。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| 545 | **repo 結構**：<br>(a) 新增 `ops/deploy/`：systemd 服務、nginx、nftables、sshd 設定的 `*.example` 範本。範本只有預留位置，不含內網 IP、網段、網域、帳號。<br>(b) R5 的 `ops/backup/` 放在同一個 `ops/` 下。<br>(c) 新增 `docs/operations/production.md`：安裝、部署新版、切回前一版、人工檢查、從零重建。<br>(d) 不改 schema、API、CI，不加 npm 相依。                                                                                                                                                                                                                                                                                                                                                                                                           |
| 546 | **R10 的協調**：<br>(a) API 目前沒有設定 `trust proxy`。反向代理後，API 看到的來源位址都是 127.0.0.1，所以所有人共用同一組限流額度。<br>(b) 第一階段只有 1 個使用者，接受這個狀態。<br>(c) R10 要改 API，由 main 決定哪條線做。完成時間要在家人加入前（決策 529 (b)）。<br>(d) 反向代理先照決策 537 (c) 覆寫 `X-Forwarded-For`，R10 完成後不必再改反向代理。                                                                                                                                                                                                                                                                                                                                                                                                     |

---

## 3. 資料模型

不變。不改 schema，不加 migration。

## 4. API

不變。部署只改環境設定。R10 的 API 改動另案處理（決策 546）。

---

## 5. 成功條件

每段的條件在該段結束時驗證。結果記在 plan，A、B0、R5 的結果是 B 段開工的條件。

A 基礎：

- **SC-VM1**（VM 規格）：Proxmox 上的 VM 設定符合決策 531。`qm agent <vmid> ping` 成功。VM 內 `swapon --show` 顯示 swap。開機順序在 TrueNAS 之後。
- **SC-VM2**（主機強化）：
  1. 用密碼登入 SSH 被拒絕，用 root 登入被拒絕。
  2. 從開發者電腦以外的區網裝置連 SSH，連不上。
  3. `nft list ruleset` 的連入預設是拒絕。
  4. 自動安全更新已啟用，自動重開機是關閉的。
- **SC-VM3**（PostgreSQL）：版本是 18。`ss -ltnp` 顯示 PostgreSQL 只聽本機。資料庫的 locale 符合決策 533 (a)。
- **SC-VM4**（NFS 與開機）：
  1. 備份目錄是 NFS 掛載。
  2. NAS 關機時重開記帳 VM，VM 照樣開機完成，SSH 可以登入。
  3. NAS 恢復後，第一次存取備份目錄時自動掛上。
- **SC-VM5**（整機備份）：下一次 Proxmox 每日整機備份的紀錄包含記帳 VM。

B0 只聽本機的 API：

- **SC-VM6**（可重現的建置）：
  1. 在新的發布目錄用指定 commit 跑決策 534 (c) 的順序，全部成功。`pnpm install --frozen-lockfile` 沒有改動 lockfile。
  2. 發布目錄對服務帳號是唯讀。
  3. 切換「目前版本」連結到前 1 版再切回，API 都能啟動。
- **SC-VM7**（API 服務）：
  1. `systemctl is-active` 顯示執行中。`ss -ltnp` 顯示 API 只聽 127.0.0.1。
  2. 從其他裝置連 API 的埠，連不上。
  3. 用 `kill` 結束 API 程序後，systemd 自動重啟。
  4. 在 VM 上 `curl` 本機的 `/docs` 得 404。
  5. 呼叫 AI 解析端點得 503。
  6. 環境設定檔權限是 600，擁有者是服務帳號。
- **SC-VM8**（migration）：對空資料庫跑 `prisma migrate deploy` 成功。`prisma migrate status` 沒有待執行項目。只放合成資料，用 `curl` 完成註冊、登入、新增 1 筆交易。

B Web 與 HTTPS（網域租好後）：

- **SC-VM9**（從裝置使用）：
  1. 家中區網的電腦與手機開 `https://<網域>`，憑證由 Let's Encrypt 簽發，瀏覽器沒有警告。
  2. 手機改用行動網路並連上 WireGuard，可以登入並新增 1 筆交易。
  3. 手機用行動網路但不連 WireGuard，連不上。
- **SC-VM10**（反向代理行為）：
  1. `http://<網域>` 導向 `https://`。
  2. `/docs` 得 404。`/api/不存在的路徑` 得 API 的 JSON 404，不是首頁。
  3. 直接開前端的深層網址（例如交易頁），得到首頁並由前端顯示該頁。
  4. Web 回應有 `frame-ancestors 'none'` 與 `X-Frame-Options: DENY`。API 回應有 helmet 的標頭。
- **SC-VM11**（反向代理設定）：`nginx -T` 的輸出顯示：覆寫 `X-Forwarded-For`；等待上限在 75～90 秒。
- **SC-VM12**（防火牆與公網）：
  1. 從家中網路以外、不連 WireGuard 的裝置掃家中公網 IP，記帳 VM 沒有任何埠可連。
  2. 路由器設定沒有轉送到記帳 VM 的規則。
- **SC-VM13**（憑證續期）：`certbot renew --dry-run` 成功。DNS API token 檔權限是 600。

C 空機重建：

- **SC-VM14**（從零重建）：在全新的空 VM 只照 `production.md` 與 R5 還原文件操作，重建到 SC-VM1～SC-VM13 的狀態。R5 的 `SC-BK14` 同時通過。紀錄表寫上：API 恢復時刻、完整服務恢復時刻、文件修正了哪些地方。

全段：

- **SC-VM15**（不外洩）：
  1. `git grep` 檢查 `ops/` 與營運文件，沒有內網 IP、網段、網域、主機名、帳號名、email。
  2. 日誌不含 `JWT_SECRET`、資料庫密碼、DNS token。
- **SC-VM16**（回歸）：`pnpm format:check`、`lint`、`typecheck`、`test`、`build` 全綠。
- **SC-VM17**（開始使用）：C 通過後，刪除正式資料庫的合成資料，重新跑 `prisma migrate deploy`。開發者註冊自己的帳號，用真實資料記第 1 筆帳。

---

## 6. 測試策略

- 部署步驟沒有自動化測試。每條 SC 用指令輸出驗收，指令與輸出摘要記在 plan。
- 不新增測試框架或 CI job。理由：要加相依，也要改 CI。
- 本步不改程式，API e2e 與 Web e2e 不必重跑。PR 照常跑 CI。
- 從零重建的文件由 SC-VM14 驗證：照文件做出第 2 台 VM，才算文件可用。

---

## 7. 界線

- **Always**：只部署 CI 通過的 commit；migration 前先備份；機敏值權限 600 並另存密碼管理器；repo 只放範本；每段通過驗收才進下一段。
- **Ask first**：路由器轉送任何埠到記帳 VM；讓開發者以外的人使用；開啟 AI 或建任何雲端資源；改用 Docker 或其他反向代理；改 schema、API、CI；加相依。
- **Never**：把資料庫或 API 的埠開給其他裝置；在 repo 寫入內網 IP、網段、網域、帳號、email、`.env` 或 token；`NODE_ENV` 不設就啟動；正式環境用 `LLM_PROVIDER=fake`；在正式 VM 上建置未通過 CI 的 commit。

---

## 8. 部署與回復

1. 本步的 PR 只加範本與文件，不改 dev 環境。dev 照[部署手冊](../operations/dev-deployment.md)繼續在開發者電腦上跑。
2. 正式 VM 照決策 530 的順序建置，由開發者執行指令。
3. 回復：
   - A、B0、R5 段失敗：刪掉 VM 重來，沒有真實資料。
   - B 段失敗：停用 nginx，關閉 443。API 仍只聽本機。
   - 正式使用後的新版失敗：沒有 migration 時切回前一版；有 migration 時照 R5 還原。

---

## 9. 對既有文件的影響

- 新增 `ops/deploy/`：systemd、nginx、nftables、sshd 的範本。
- 新增 `docs/operations/production.md`：安裝、部署新版、切回前一版、人工檢查、從零重建、演練紀錄表。
- 修改 `docs/specs/r5-backup-restore.md`：§0 第 10 條、§5、§6、§8 改成在 VM 上驗證（決策 541）。R5 的 plan 與 todo 跟著改。
- `docs/README.md`：spec 索引與營運文件各加一列。
- `docs/handoff.md`、`docs/handoff/review-specs.md`：更新狀態。
- `docs/specs/security-baseline.md`：SEC-3、SEC-4 的 `frame-ancestors`，SEC-5、SEC-7 標註由本 spec 的反向代理處理，B 段通過後才算達成。
- `.env.example`：不變。正式值只放在 VM 上。

---

## 10. 核可時確認的項目

1. **部署方式**（§0 第 10 條）：直接安裝加 systemd，不用 Docker。
2. **反向代理與憑證工具**（決策 537、539 (c)）：nginx 加 certbot，DNS 外掛從 Debian 套件庫安裝。你租網域時，要選 certbot 有 Debian 外掛的服務商；我會在 plan 列出可選清單。
3. **進行方式**（決策 544）：sudo 步驟由你執行，我不持有 VM 的登入方式。
4. **空機演練 VM**（決策 542 (e)）：演練完刪掉，正式環境繼續用原本的 VM。
