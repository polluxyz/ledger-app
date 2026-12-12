# R5 實作計畫：資料庫備份與還原

spec：`docs/specs/r5-backup-restore.md`（決策 385～394、SC-BK1～SC-BK14）。本步只加腳本與文件，不改 `apps/`、`packages/`、schema、API、CI。

> 核可：spec 由開發者 2026-11-25 回「核可」（含 §10 的 4 項）。2026-12-07 開發者同意改在記帳 VM 上驗證（[`r5-vm-deploy.md`](../../docs/specs/r5-vm-deploy.md) 決策 541），本 plan 已跟著改。開發者 2026-12-07 核可本 plan 與 `tasks/archive/r5-backup-restore-todo.md`。

## 0. 起點

- 先開 docs PR：spec、plan、todo、`docs/README.md` 索引、`docs/handoff.md`、`docs/handoff/review-specs.md`、審查報告的進度註記。分支用現在的 `docs/r5-backup-restore`。合進 `main` 後才開始實作。
- 實作分支 `feature/r5-backup-restore`，從合併後的 `main` 開，用 `review-specs` worktree。
- 由本 worker 自己做，不再派 worker。理由：
  - 腳本彼此共用設定與函式，拆給多人要多花交接成本。
  - 不碰 `apps/web`，不屬於只交給 Codex 的範圍。
- 驗證環境是記帳 VM。開工條件：部署 spec 的 A、B0 段通過（`SC-VM1`～`SC-VM8`）。PostgreSQL 18 與 NFS 掛載由 A 段裝好。
- 開發者在 VM 上用 apt 安裝 `age`、`rclone`（Debian 套件）。這些不是 repo 的相依，也不進 CI。
- `shellcheck`（檢查 bash 寫法的工具）裝在 VM 上，只在驗證時跑。
- 要 sudo 的步驟由開發者執行，我提供指令並讀回輸出（部署 spec 決策 544）。
- 一律用合成資料，不讀 `ledger_dev`，也不碰正式資料庫。

## 1. 檔案

全部放在新目錄 `ops/backup/`：

| 檔案                             | 內容                                                            |
| -------------------------------- | --------------------------------------------------------------- |
| `lib.sh`                         | 共用函式：讀設定、寫日誌、檢查檔案系統類型與空間、寫狀態檔。    |
| `ledger-backup.sh`               | 每日備份（決策 386～391）。                                     |
| `ledger-backup-status.sh`        | 檢查指令（決策 392）。                                          |
| `ledger-restore-drill.sh`        | 每月還原演練（決策 394 (a)）。                                  |
| `backup.conf.example`            | 設定檔範例，只有預留位置。                                      |
| `systemd/ledger-backup.*`        | 每日備份的 service 與 timer。                                   |
| `systemd/ledger-restore-drill.*` | 每月演練的 service 與 timer。                                   |
| `test/local-check.sh`            | 在 VM 上重跑 SC-BK1～SC-BK9 的情境腳本。不進 CI，不是測試框架。 |

文件：新增 `docs/operations/backup-restore.md`（§2.6）。

### 主機上的路徑

| 用途                  | 路徑                                 | 擁有者與權限  |
| --------------------- | ------------------------------------ | ------------- |
| 設定檔（不含密鑰）    | `/etc/ledger-backup/backup.conf`     | postgres，600 |
| NAS 備份目錄（NFS）   | `/srv/backup/ledger`                 | postgres，700 |
| 狀態檔與加密暫存      | `/var/lib/ledger-backup/`            | postgres，700 |
| rclone 設定（含授權） | `/var/lib/ledger-backup/rclone.conf` | postgres，600 |

rclone 刷新授權時會改寫自己的設定檔，所以 rclone 設定放在可寫的狀態目錄，不放 `/etc`。

設定檔用 600 符合 SC-BK11。擁有者是 `postgres`，因為備份以 `postgres` 執行，要能讀設定檔。

腳本預設讀 `/etc/ledger-backup/backup.conf`。環境變數 `LEDGER_BACKUP_CONF` 可以指定別的設定檔，正式與測試都用同一個機制，不算測試專用參數。

## 2. 元件

### 2.1 設定檔（`backup.conf.example`）

bash 可直接 `source` 的 `KEY=value` 格式。欄位：

- `DATABASE`、`PGPORT`：要備份的資料庫與 port。
- `PG_BIN`：預設 `/usr/lib/postgresql/18/bin`，明確指定大版本，不經過 Debian 的版本切換程式。
- `BACKUP_DIR`：NAS 備份目錄。
- `BACKUP_FS_TYPE`：預設 `nfs`。只有本機測試會改成 `ext4` 或 `tmpfs`。
- `STATE_DIR`：狀態目錄。
- `AGE_RECIPIENT`：`age` 公鑰。
- `RCLONE_REMOTE`：例如 `gdrive:ledger-backup`，資料夾名稱由開發者定。
- `APP_DIR`：API 的「目前版本」連結，用來讀 commit。腳本先用 `readlink -f` 取得實際的發布目錄。
- `KEEP_LOCAL=7`、`KEEP_MIN=3`、`OFFSITE_DAILY_DAYS=14`、`OFFSITE_MONTHS=6`、`STALE_HOURS=26`。

腳本啟動時先檢查必要欄位都有值，缺一個就回傳非 0。

### 2.2 每日備份（`ledger-backup.sh`）

以 `postgres` 系統帳號執行，用 peer 認證（作業系統帳號就是資料庫帳號，不需要密碼）。`set -Eeuo pipefail`、`umask 077`。步驟：

1. **前置檢查**（決策 388 第 1 步）：
   - 先列一次目錄，觸發自動掛載。再用 `stat -f -c %T` 確認是 `BACKUP_FS_TYPE`。
   - 剩餘空間至少是 `pg_database_size` 的 2 倍。不到就中止。
   - 刪除上次中斷留下的 `*.partial`（SC-BK7）。
2. **名稱**：`ledger-YYYYMMDDTHHMMSSZ`（UTC）。正式檔已存在就中止，不覆寫。
3. **同一個資料庫快照**（決策 387 (c)）：用 bash 的 `coproc`（在背景開著一個程式，持續和它對話）開 1 個 `psql`：
   1. `BEGIN ISOLATION LEVEL REPEATABLE READ; SELECT pg_export_snapshot();`，取得快照代號。
   2. `pg_dump --snapshot=<代號> --format=custom --compress=zstd:3`，寫成 `.dump.partial`。
   3. 在同一個交易裡查最新的 migration 名稱（`_prisma_migrations` 裡已完成的最後 1 筆），以及 `public` 裡每張表的筆數。還沒跑過 migration 的空資料庫沒有 `_prisma_migrations`，這時寫 `migration=none` 並在日誌留警告，不中止備份。
   4. `COMMIT`，關掉 `psql`。
4. **角色**：`pg_dumpall --globals-only --no-role-passwords`，寫成 `.globals.sql.partial`。
5. **說明檔** `.meta.partial`，每行 `key=value`：`created_at`、`database`、`app_commit`、`migration`、`pg_version`、`table.<表名>=<筆數>`。
   - `app_commit` 先用發布目錄記的 commit（部署 spec 決策 534 (d)）。沒有時用 `git -c safe.directory=<實際目錄> -C <實際目錄> rev-parse HEAD` 讀，`<實際目錄>` 是 `readlink -f` 的結果。`safe.directory` 不接受連結路徑。讀不到時寫 `unknown`，並在日誌留警告，不中止備份。理由：缺 commit 時還能靠 migration 名稱對回版本，少 1 份備份的損失比較大。
   - 用 `key=value` 不用 JSON。理由：bash 直接解析，不必另裝 `jq`。
6. **檢查**（決策 388 第 3、4 步）：
   - `pg_restore -f /dev/null` 讀完整個 `.dump.partial`。
   - `.globals.sql.partial` 至少要有 1 行 `CREATE ROLE`。
   - 算 3 個檔的 SHA-256，寫成 `.sha256.partial`，內容用正式檔名。
   - 依序改成正式檔名。`.sha256` 最後改，有 `.sha256` 才代表這份完整。
7. **本機狀態**：寫 `last-local-success`（UTC 時間與備份名稱）。
8. **NAS 保留**（決策 391 (a)、(c)）：依檔名排序，保留最新 `KEEP_LOCAL` 份，而且至少 `KEEP_MIN` 份。只看有 `.sha256` 的備份。
9. **加密**（決策 389）：把 3 個檔和 `.sha256` 用 `age -r <公鑰>` 加密，寫到 `STATE_DIR/outgoing/`，副檔名加 `.age`。
10. **上傳**（決策 390 (c)）：`rclone copy --immutable --config <rclone 設定> outgoing/ <RCLONE_REMOTE>`。
    - 不用 `sync`，也不用 `--drive-use-trash=false`。
11. **讀回比對**（決策 388 第 5 步）：`rclone check --one-way` 比對 `outgoing/` 與遠端。比對的是雲端記錄的雜湊，不是檔案大小。
12. **異地狀態**：寫 `last-offsite-success`，再清空 `outgoing/`。
13. **異地保留**（決策 391 (b)、(c)）：用 `rclone lsf` 列出遠端檔名，依檔名裡的 UTC 時間決定要留哪些：
    - 14 天內的每一份。
    - 6 個月內，每個月份（UTC）最早的 1 份。
    - 不論多舊，最新 3 份。
    - 其餘用 `rclone deletefile` 刪除，刪除的檔進 Drive 垃圾桶。
    - 只在第 11 步通過後才執行。

錯誤處理：

- 任何一步失敗：`ERR` trap 寫 1 行錯誤與步驟名稱，回傳非 0。不改正式檔名、不刪舊檔、不寫該層狀態。
- 第 9～13 步失敗時：本機那一層已完成，`last-local-success` 已更新（決策 388 (b)）。`outgoing/` 留著，下次執行前清掉。
- 日誌只寫檔名、大小、秒數、雜湊。不寫連線字串、授權、公鑰以外的金鑰資料。
- 保留的挑選邏輯寫成 `lib.sh` 的函式：輸入檔名清單與現在時間，輸出要刪的檔名。腳本不提供任何測試專用的參數。

### 2.3 檢查指令（`ledger-backup-status.sh`）

- 印出 3 行：本機、異地、每月演練。每行包含最後成功時間（UTC 與台北時間）、距今幾小時、備份名稱。
- 本機或異地任一項超過 `STALE_HOURS`（26 小時）或狀態檔不存在：印「警告」，回傳 1。
- 每月演練最後 1 次失敗，或超過 40 天沒跑：同樣印警告、回傳 1。這是決策 394 (a)「結果寫進狀態檔」的讀取端。40 天是月排程加 1 週寬限。
- 不需要 root。`backup-restore.md` 寫明用 `sudo -u postgres` 執行。

### 2.4 每月演練（`ledger-restore-drill.sh`）

以 `postgres` 執行。只會建立與刪除固定名稱的暫存資料庫 `ledger_restore_drill`，這個名稱寫死在腳本裡，不能用參數或環境變數改。

1. `trap` 在 `EXIT` 時 `dropdb --force --if-exists ledger_restore_drill`。service 另設 `ExecStopPost` 再刪 1 次，處理腳本被強制結束的情況。
2. 找 NAS 上最新、有 `.sha256` 的備份，執行 `sha256sum -c`。
3. 檢查剩餘空間至少是正式資料庫的 1.5 倍。
4. `createdb`，再 `pg_restore --no-owner --exit-on-error`。每月演練只比對內容，不建角色，所以用 `--no-owner`。SC-BK10 照決策 393 先建角色，還原時保留擁有者。
5. 比對說明檔的 `migration` 與每張表的筆數，也比對表的數量。有任何不同就失敗。
6. 寫 `last-drill`：時間、備份名稱、結果（成功或失敗）、還原秒數。

### 2.5 systemd

- `ledger-backup.service`：
  - `Type=oneshot`、`User=postgres`、`RequiresMountsFor=/srv/backup/ledger`。
  - `ProtectSystem=strict`、`ReadWritePaths=/srv/backup/ledger /var/lib/ledger-backup`、`ProtectHome=yes`、`PrivateTmp=yes`、`NoNewPrivileges=yes`。
  - `TimeoutStartSec=1h`。
- `ledger-backup.timer`：`OnCalendar=*-*-* 01:30:00 Asia/Taipei`、`Persistent=true`。
  - 時區寫在排程裡，不依賴 VM 的時區設定。
  - 01:30 避開 03:00 的整機備份，也早於 06:00 的 NAS 快照。
  - 和家中另一個專案 01:00 的備份錯開 30 分鐘。那個專案的資料庫很小，備份在 1 分鐘內就結束。
- `ledger-restore-drill.service`：同樣的權限設定，加 `ExecStopPost`。
- `ledger-restore-drill.timer`：`OnCalendar=Wed *-*-15..21 02:30:00 Asia/Taipei`、`Persistent=true`。
  - 每月第 3 個週三。
  - `Persistent=true`：那天 VM 沒開機時，開機後補跑。這點和另一個專案不同，理由是這樣才確保每月至少 1 次。
- 手動備份一律用 `systemctl start ledger-backup.service`（決策 386 (c)），不直接執行腳本。

### 2.6 文件（`docs/operations/backup-restore.md`）

1. **安裝**：
   - NAS 上建 NFS 備份區，只允許記帳 VM 寫入，設容量上限。
   - VM 上安裝套件、腳本、設定檔、systemd 單元。
   - 產生 `age` 金鑰：私鑰存密碼管理器與屋外離線副本；VM 只放公鑰。
   - rclone 授權 Google Drive：權限範圍 `drive.file`，建專用資料夾。授權檔另存密碼管理器。
2. **日常檢查**：每 2～3 天執行檢查指令。看到警告時怎麼查日誌。
3. **`migrate deploy` 前備份**：`systemctl start`，確認成功才繼續。
4. **還原程序**：照決策 393 的 7 步，每步附指令，IP、主機名、帳號名都用預留位置。
5. **更換 `JWT_SECRET`**：產生 256 bits 以上的值（SEC-6），改 `.env`，重啟 API。
6. **演練紀錄表**：日期、哪一份備份、花多少時間、結果。

## 3. VM 上的驗證方式

`test/local-check.sh` 在記帳 VM 上跑。它在自己的測試環境裡跑，不碰正式 cluster（部署 spec 決策 541）：

- 測試 cluster：開發者先用 `pg_createcluster 18 bktest --port <測試埠>` 建 1 個暫時的 PostgreSQL cluster，只聽本機。理由：`pg_dumpall --globals-only` 備份整個 cluster 的角色，和正式 cluster 分開才測得準，還原角色時也不會動到正式 cluster。
- 測試 cluster 裡有來源資料庫 `ledger_bk_src`、還原目標 `ledger_bk_restore`，擁有者是測試角色 `ledger_bk_test`（不是 superuser）。
- 測試設定檔、測試用的 `STATE_DIR`、rclone 設定都放在 1 個獨立的測試目錄。設定檔用 `LEDGER_BACKUP_CONF` 指定。
- 異地端用 rclone 的本機資料夾模擬 Google Drive，名稱 `fake-drive`。
- 測試備份目錄放在 NFS 掛載下的獨立子目錄 `bk-test/`，不和正式備份混在一起。測 SC-BK2 時另外用 `/tmp`。
- 用 1 組測試專用的 `age` 金鑰，不用正式公鑰。
- 腳本結束前印出測試物清單（測試 cluster、測試目錄、`bk-test/`、`fake-drive`、測試金鑰）。開發者確認後只刪這些。

來源資料庫的 schema：用 B0 發布目錄執行 `prisma migrate deploy`，明確帶指向 `ledger_bk_src` 的 `DATABASE_URL`，再寫入合成資料。不從開發者電腦複製資料庫。R5 spec §6 已跟著改。

各條成功條件的做法：

| SC      | 做法                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SC-BK1  | 跑 1 次備份，列出備份目錄與 `fake-drive` 的檔案，檢查 2 個狀態檔。                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| SC-BK2  | `BACKUP_FS_TYPE=nfs` 對 `/tmp` 跑；再掛 1 MB 的 tmpfs 當備份目錄，測空間不足。2 次都比對前後的檔案清單與狀態檔。                                                                                                                                                                                                                                                                                                                                                                                        |
| SC-BK3  | 測試設定的 `PG_BIN` 指向 1 個測試目錄。目錄裡的 `pg_dump` 先呼叫真的 `pg_dump`，再把輸出截掉一半。正式腳本不需要任何測試專用的開關。                                                                                                                                                                                                                                                                                                                                                                    |
| SC-BK4  | 用錯誤的金鑰解密失敗；用正確金鑰解密後，SHA-256 與本機相同。                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| SC-BK5  | 把 `fake-drive` 上 1 個檔改成不同內容的同名檔，再上傳，確認失敗且雲端檔不變。刪本機檔後再跑 1 次，確認雲端舊檔還在。                                                                                                                                                                                                                                                                                                                                                                                    |
| SC-BK6  | 在 `fake-drive` 與備份目錄放不同日期的空檔，由測試腳本載入 `lib.sh`，直接呼叫挑選保留檔案的函式，比對留下的檔名。                                                                                                                                                                                                                                                                                                                                                                                       |
| SC-BK7  | 放 1 個 `.partial` 後跑備份。                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| SC-BK8  | 改狀態檔的時間為 25、27 小時前，看結束碼。                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| SC-BK9  | 跑演練；再改壞說明檔的筆數重跑；2 次後都用 `psql -l` 確認暫存資料庫不在。                                                                                                                                                                                                                                                                                                                                                                                                                               |
| SC-BK10 | 手動做，指令記在 §7。先停 B0 的 API 服務。用 B0 的發布目錄另起 1 個 API 程序，只對這個程序注入測試設定：`DATABASE_URL`、`JWT_SECRET`、`PORT=3190`、`HOST=127.0.0.1`、`NODE_ENV=production`、不開 AI。啟動前用 `psql` 確認 `current_database()`、`current_user` 與發布 commit。流程：登入取得憑證 T → 備份 → 用 T 登出 → 照決策 393 建角色並還原到 `ledger_bk_restore` → API 改連還原資料庫 → T 得 200 → 換 `JWT_SECRET` → T 得 401 → 重新登入、新增 1 筆。不改 `/etc` 的 API 設定檔與「目前版本」連結。 |
| SC-BK11 | 用 `grep` 檢查日誌與說明檔沒有密碼、授權、私鑰；`stat` 看權限；`git grep` 檢查 `ops/` 與文件沒有私有 IP 格式、主機名、email。                                                                                                                                                                                                                                                                                                                                                                           |
| SC-BK12 | 在開發者電腦跑 `pnpm lint`、`typecheck`、`test`、`format:check`；API e2e 用自己的 `*_test` 資料庫跑 1 次，不在 VM 上跑。                                                                                                                                                                                                                                                                                                                                                                                |

另外用測試設定裝 1 次 systemd 單元，確認 `systemctl start` 在執行中不會啟動第 2 次。測完停用測試用的 timer，刪掉測試狀態檔。正式設定與排程在 T6 安裝，SC-BK13 再驗 1 次。

## 4. 順序與相依

1. **D**：docs PR 合併。
2. **T0**：VM 上的驗證環境。依賴 D 與部署 spec 的 A、B0 段。
3. **T1**：`lib.sh`、設定檔範例、每日備份的第 1～8 步。依賴 T0。
4. **T2**：加密、上傳、讀回、異地保留（第 9～13 步）。依賴 T1。
5. **T3**：檢查指令、每月演練、systemd 單元。依賴 T1。可以和 T2 交錯做，但都在同一條分支。
6. **T4**：`backup-restore.md` 與 SC-BK10。依賴 T2、T3。
7. **T5**：VM 上全部驗證、PR、合併、文件收尾。依賴 T4。
8. **T6**：合併後在正式 cluster 安裝設定與排程，通過 SC-BK13。依賴 T5。

## 5. 風險與替代做法

| 風險                                                                      | 處理                                                                                                                                                |
| ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `coproc` 保持同一個快照的寫法容易出錯（等不到輸出、卡住）。               | 每段查詢後印 1 個結束標記，讀到標記才往下。整段設逾時。若做不出穩定的版本，替代做法是只在每月演練時記筆數，但這會改到決策 387 (c)，要先回報開發者。 |
| Debian 的 rclone 版本較舊。                                               | 本機驗證用 Debian 套件。VM 安裝時記下版本；SC-BK13 用真的 Drive 再驗 1 次 `--immutable` 與 `check`。                                                |
| 測試物誤刪到正式資料或正式備份。                                          | 測試用獨立的 cluster 與目錄，名稱固定；刪除前列清單給開發者確認。正式資料庫在 C 段之前只有合成資料。                                                |
| 驗證期間 VM 只有 4 GB 記憶體，同時跑正式與測試 2 個 cluster、API 與還原。 | 驗證時停掉 B0 的 API 服務。測試 cluster 用較小的記憶體參數。記憶體不足時記在 §7，回報開發者是否加記憶體。                                           |
| PGDG 套件庫的 PostgreSQL 18 小版本和 dev 不同。                           | 備份與還原只要求同一個大版本，不影響。                                                                                                              |

不採用的做法：

- 用 bats 寫測試：要新增相依，也要改 CI（spec §6）。
- 每月的 Drive 副本另外上傳 1 份到 `monthly/` 資料夾：會多 1 次上傳。改成同一個資料夾，用檔名的日期決定留哪些。
- 說明檔用 JSON：要另裝 `jq`。

## 6. 完成條件

- VM 上的 SC-BK1～SC-BK12 全部通過，指令與輸出記在 §7。
- PR 的 CI 全綠，squash merge。
- 測試 cluster 與測試物已由開發者確認後刪除。
- 合併後：
  - T6 通過 SC-BK13。
  - spec 狀態改成「已實作，待開始使用前驗證（SC-BK14）」。
  - 審查報告 R5 標註同樣的狀態。
  - SC-BK13、SC-BK14 寫進 `backup-restore.md` 的檢查清單。SC-BK14 在部署 spec 的 C 段執行。
  - plan 與 todo 移到 `tasks/archive/`。

## 7. 執行紀錄

測試都在記帳 VM 上做，只用測試 cluster 與測試目錄。指令由開發者執行，輸出貼回後記在這裡。

### T0（2026-12-09）

- 工具版本：`age` 1.2.1、`rclone` v1.60.1-DEV、`shellcheck` 0.10.0。
- `pg_lsclusters` 顯示正式與測試 2 個 cluster。測試 cluster 只聽本機。`ledger_bk_test` 不是 superuser。
- `ledger_bk_src`：`prisma migrate status` 印出 34 個 migration、`Database schema is up to date!`。
- 測試備份目錄的 `stat -f -c %T` 印出 `nfs`。`postgres` 可以在 NFS 掛載下建目錄。

### T1（2026-12-09，commit `15b1fcb`）

| 項目          | 做法                                                                  | 結果                                                                                                                                                  |
| ------------- | --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `shellcheck`  | `shellcheck -x ops/backup/lib.sh ops/backup/ledger-backup.sh`         | 結束碼 0，沒有輸出。                                                                                                                                  |
| SC-BK1        | 放 3 筆合成使用者，跑 1 次備份。                                      | 結束碼 0。備份目錄 4 個檔（權限 600）。`fake-drive` 4 個 `.age` 檔。2 個狀態檔都寫了。說明檔有 `migration=`、`app_commit=`、`table.User=3`。          |
| 缺必要欄位    | 設定檔拿掉 `AGE_RECIPIENT`。                                          | 「中止：設定檔缺少 AGE_RECIPIENT。」，結束碼 1。                                                                                                      |
| SC-BK2 非 NFS | `BACKUP_DIR` 指向測試目錄下的本機目錄。                               | 「…的檔案系統是 ext2/ext3，不是 nfs。」，結束碼 1，目錄是空的。                                                                                       |
| SC-BK2 空間   | 掛 1 MB 的 tmpfs 當備份目錄，`BACKUP_FS_TYPE=tmpfs`。                 | 「剩餘 1048576 bytes，不到資料庫大小 9770687 bytes 的 2 倍。」，結束碼 1，目錄是空的。                                                                |
| SC-BK3        | `PG_BIN` 指向測試目錄，裡面的 `pg_dump` 匯出後把檔案截掉一半。        | `pg_restore: error: could not read from input file: end of file`，「失敗：步驟「檢查備份檔」」，結束碼 1。前後 2 個狀態檔相同，本機與異地檔數都不變。 |
| SC-BK7        | 先放 1 個 `.dump.partial` 再跑備份。                                  | 「已刪除上次留下的暫存檔」，結束碼 0。備份目錄沒有 `.partial`，`fake-drive` 只多這次的 4 個檔。                                                       |
| 同一個快照    | `PG_BIN` 指向測試目錄，裡面的 `pg_dump` 在匯出前先新增第 4 筆使用者。 | 來源資料庫 4 筆。說明檔 `table.User=3`。把這份 `.dump` 還原到暫時的資料庫後是 3 筆。                                                                  |

和計畫不同的地方：

- `app_commit`：`postgres` 讀不進發布目錄（擁有者 root、群組 `ledger`、權限 750），所以讀不到 `RELEASE` 檔與 git 紀錄。腳本改用發布目錄名稱結尾的 7 碼，結果與實際發布的 commit 相同。
- SC-BK2 的非 NFS 目錄用測試目錄下的子目錄，不用 `/tmp`。理由：服務的 `PrivateTmp=yes` 會讓 `/tmp` 在 systemd 下變成另一個目錄，用固定的測試目錄比較一致。
- `shellcheck` 第 1 次有 3 類警告（SC2034、SC2015、SC2153），已修正或加註記關閉。

### T2（2026-12-09，commit `15b1fcb`）

| 項目              | 做法                                                                   | 結果                                                                                                 |
| ----------------- | ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| SC-BK5 不覆寫     | 用 `rclone copy --immutable` 上傳同名但內容不同的檔。                  | 「immutable file modified」，結束碼 6。異地那個檔的 SHA-256 前後相同。                               |
| SC-BK5 不跟著刪   | 刪掉 NAS 上 1 份備份的 4 個檔，再跑 1 次備份。                         | 結束碼 0。異地那份的 4 個檔都還在。                                                                  |
| 上傳失敗          | `RCLONE_REMOTE` 指向不存在的 remote。                                  | 「失敗：步驟「上傳」」，結束碼 1。本機狀態檔更新成這次的備份，異地狀態檔停在上一次（決策 388 (b)）。 |
| SC-BK6 本機       | 10 個連續日期的名稱餵給 `select_local_deletions 7 3`。                 | 列出最舊的 3 個。                                                                                    |
| SC-BK6 最少 3 份  | 3 個很舊的名稱餵給本機與異地 2 個函式。                                | 都列出 0 個。                                                                                        |
| SC-BK6 異地       | 222 個連續日期的名稱餵給 `select_offsite_deletions`（14 天、6 個月）。 | 列出 203 個。留下 19 個：最近 14 天的 14 份，加上之前 5 個月各自 1 日的那份。                        |
| SC-BK6 失敗時不刪 | `KEEP_LOCAL=1`、`KEEP_MIN=1`，讓備份在「檢查備份檔」失敗。             | 結束碼 1。備份目錄前後都是 16 個檔。                                                                 |

SC-BK4：用另一把私鑰解密異地的 `.dump.age`，印出「no identity matched any of the recipients」，結束碼 1。用正確的私鑰解密後，SHA-256 與 NAS 上的 `.dump` 相同。`fake-drive` 裡不是 `.age` 結尾的檔有 0 個。

已知但這次不處理的情況：

- 沒有 `.sha256` 的不完整備份不會被當成 1 份，也不會被自動刪除。
- 上傳失敗後，狀態目錄的 `outgoing/` 會留到下次執行才清掉。

### T3（2026-12-09，commit `d9320b7`）

systemd（用 drop-in 把設定檔與可寫目錄換成測試用的，timer 不啟用）：

| 項目                | 做法                                                                         | 結果                                                                                         |
| ------------------- | ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `systemd-analyze`   | `systemd-analyze verify` 4 個單元。                                          | 結束碼 0，沒有輸出。2 個 timer 都是 `disabled`。                                             |
| 執行中不啟動第 2 次 | 備份前先等 20 秒；`systemctl start --no-block` 後 3 秒再 `systemctl start`。 | 第 2 次結束碼 0。備份目錄從 16 個檔變 20 個檔。日誌裡「本機備份完成」只有 1 次。             |
| 沙箱下的備份        | 同上那 1 次執行。                                                            | 本機、上傳、讀回比對（4 matching files）都完成。                                             |
| 沙箱下的演練        | `systemctl start ledger-restore-drill.service`。                             | 結束碼 0，「演練成功（28 張表，還原 1 秒）」。結束後 `ledger_restore_drill` 不在資料庫清單。 |

腳本（直接用 `sudo -u postgres` 執行，測試設定）：

| 項目         | 做法                                    | 結果                                                                                                              |
| ------------ | --------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `shellcheck` | `shellcheck -x ops/backup/*.sh`         | 結束碼 0，沒有輸出。                                                                                              |
| SC-BK8       | 本機 1 小時前、異地 25 小時前。         | 3 行都沒有警告，結束碼 0。                                                                                        |
| SC-BK8       | 異地改成 27 小時前。                    | 異地那行「警告（超過 26 小時）」，結束碼 1。                                                                      |
| SC-BK8       | 本機改成 27 小時前，異地 1 小時前。     | 本機那行「警告（超過 26 小時）」，結束碼 1。                                                                      |
| SC-BK9       | 對最新的備份跑演練。                    | 「演練成功（28 張表）」，結束碼 0，`last-drill` 的 `result=ok`。暫存資料庫不在。                                  |
| SC-BK9       | 只把說明檔的 `table.User` 改成 999。    | `.meta: FAILED`，「失敗：步驟「比對 SHA-256」」，結束碼 1，`result=failed`。暫存資料庫不在。                      |
| SC-BK9       | 再把 `.sha256` 裡說明檔的雜湊改成相符。 | 印出 `table.User=999` 與 `table.User=4` 的差異，「筆數與說明檔不同」，結束碼 1，`result=failed`。暫存資料庫不在。 |
| 演練失敗警告 | 上一項之後跑檢查指令。                  | 演練那行「警告（最後 1 次失敗）」，結束碼 1。把 2 個檔改回來再演練 1 次後，檢查指令結束碼 0。                     |

驗證時發現「比對 SHA-256」失敗的訊息印了 2 次。原因：比對放在子 shell 裡，子 shell 繼承了 ERR 的處理。已改成不用子 shell，這個修改在 T5 重跑情境腳本時一起驗證。

和計畫不同的地方：

- 腳本的安裝位置：計畫沒寫，用 `/usr/local/lib/ledger-backup/`（擁有者 root，腳本 755、`lib.sh` 644）。
- `ExecStopPost` 呼叫 `ledger-restore-drill.sh --cleanup`，不直接呼叫 `dropdb`。理由：連線埠跟著設定檔走，測試時不會連到正式 cluster。資料庫名稱仍然寫死。
- 說明檔在 `.sha256` 的範圍內，只改說明檔會在「比對 SHA-256」就失敗。SC-BK9 分 2 步：只改說明檔；連雜湊一起改，才會走到「比對筆數」。

### T4（2026-12-09，commit `6036b53`）

文件 `docs/operations/backup-restore.md` 與 4 個連結在 `6036b53`。SC-BK10 照文件 §4 在 VM 上做，全部用合成資料。正式的 `ledger-api` 在測試期間停著，測試用的 API 是 `systemd-run` 起的暫時單元，只聽 `127.0.0.1:3190`。

啟動前的確認：

| 項目           | 做法                                            | 結果                                                                               |
| -------------- | ----------------------------------------------- | ---------------------------------------------------------------------------------- |
| 資料庫與角色   | 用測試設定檔的連線查 `current_database()` 等。  | `ledger_bk_src`、`ledger_bk_test`、port 5433。                                     |
| 發布 commit    | 讀「目前版本」目錄的 `RELEASE`。                | `60d9ce73df3102016c67ba4d800dbff411e40844`。                                       |
| 測試設定檔     | `stat`、算行數。                                | 9 行，`root 600`，放在 `/run` 下，不在版本庫。                                     |
| 正式設定沒有改 | 測試後 `stat /etc/ledger/api.env`、`readlink`。 | 設定檔的修改時間早於測試開始，仍是 `ledger 600`。連結仍指向 `60d9ce7` 的發布目錄。 |

第 1 段（備份前後的憑證）：

| 步驟                          | 結果                                             |
| ----------------------------- | ------------------------------------------------ |
| 註冊測試使用者                | `register=201`                                   |
| 登入，取得憑證 T              | `token_bytes=285`                                |
| 用 T 打 `GET /api/users/me`   | `me_before_backup=200`                           |
| 跑 `ledger-backup.service`    | `backup=success`，備份 `ledger-20261209T144226Z` |
| 用 T 登出                     | `logout=204`                                     |
| 再用 T 打 `GET /api/users/me` | `me_after_logout=401`                            |

第 2 段（還原，照文件 §4.2～§4.6，每個 PostgreSQL 指令加 `-p 5434`）：

| 文件步驟             | 做法                                                                              | 結果                                                                                             |
| -------------------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| §4.2 取得備份        | 從 NAS 的測試目錄複製 4 個檔到 `/var/tmp/ledger-restore`。                        | 複製成功。                                                                                       |
| §4.3 比對 SHA-256    | `sha256sum --check --strict`                                                      | `.dump`、`.globals.sql`、`.meta` 3 行都是 `OK`。                                                 |
| §4.4 建角色          | `grep '^CREATE ROLE'`；在空的 cluster 建 `ledger_bk_test`。                       | 清單是 `ledger_bk_test`、`postgres`。`role=ok`。                                                 |
| §4.4 還原            | `createdb`（`template0`、`builtin`、`C.UTF-8`）、`pg_restore --exit-on-error`     | `createdb=0`、`restore=0`。                                                                      |
| §4.4 比對筆數        | 文件的 `diff` 指令。                                                              | 「筆數相同」。                                                                                   |
| §4.5 migration       | 以 `ledger` 身分跑 `prisma migrate status`，`DATABASE_URL` 明確指向還原的資料庫。 | `34 migrations found`、`Database schema is up to date!`，結束碼 0。                              |
| SC-BK10-2            | API 改連還原的資料庫，`JWT_SECRET` 不變。用 T 打 `GET /api/users/me`。            | `me_restored_old_secret=200`。備份之後才登出的憑證在還原後又能用，和決策 393 第 6 步的理由相符。 |
| SC-BK10-3 舊憑證     | 只換 `JWT_SECRET`（其他 8 行相同），重啟測試 API，再用 T。                        | `me_after_rotate=401`。                                                                          |
| SC-BK10-3 登入與新增 | 重新登入；`POST /api/ledgers/{id}/transactions` 新增 1 筆支出。                   | `login=200`、`me_new_token=200`、`create_tx=201`。                                               |
| 新增有寫進資料庫     | 再跑 1 次筆數比對。                                                               | `AuthSession` 1→2、`Category` 12→13、`IdempotencyKey` 0→1、`Transaction` 0→1，其他表不變。       |
| 開回正式 API         | 停掉暫時單元，`systemctl start ledger-api`。                                      | `active`，只有 `127.0.0.1:3000` 在聽，沒帶憑證打 `GET /api/users/me` 得 401。                    |

SC-BK10 的 3 項都通過。文件 §4 的指令照做沒有出錯，文件沒有修改。

和計畫不同的地方：

- 還原目標：§3 寫的是同一個測試 cluster 的 `ledger_bk_restore`。實際另開 1 個暫時的測試 cluster（port 5434）。理由：原本的測試 cluster 已經有 `ledger_bk_test` 角色，「建角色」那一步測不到。
- 建角色的指令：文件用 `createuser --pwprompt` 手動輸入密碼。測試改成由 root 從測試密碼檔讀出，經標準輸入送進 `psql` 的 `CREATE ROLE ... PASSWORD`。理由：開發者不用看到或貼出密碼。`createuser --pwprompt` 這個指令本身沒有在這次驗證到。
- 文件 §4.5 第 2 步（切換「目前版本」連結）沒有做：備份的 `app_commit` 與目前的發布相同，而且測試不能動連結。
- 文件 §4.2 的 Google Drive 路徑與 `age` 解密沒有在這次做，留到 SC-BK14 的空機演練。

T5 要清掉的測試物多了：測試 cluster `18 bk10`、`/run/ledger-bk10/`、`/var/tmp/ledger-restore/`。

### T5（2026-12-10，commit `8cf8caa`）

`ops/backup/test/local-check.sh` 在記帳 VM 上以 root 執行 1 次，參數是測試 cluster 的埠、來源資料庫、NAS 的測試目錄。結果：通過 86 項，失敗 0 項。

| 段落                | 項數 | 結果                                                                                                                            |
| ------------------- | ---- | ------------------------------------------------------------------------------------------------------------------------------- |
| shellcheck          | 1    | 4 個腳本沒有警告。                                                                                                              |
| SC-BK1 完整流程     | 8    | NAS 剛好 4 個檔、權限 600；異地 4 個 `.age` 檔；2 個狀態檔記同一份；SHA-256 比對通過。                                          |
| SC-BK2 掛載與空間   | 7    | 非 NFS 目錄與 1 MB 的 tmpfs 都中止，目的地沒有新檔，2 個狀態檔沒變。                                                            |
| SC-BK3 截斷檔       | 5    | 失敗在「檢查備份檔」；NAS 與異地的檔案清單不變，2 個狀態檔沒變。                                                                |
| SC-BK7 中斷殘檔     | 5    | `.partial` 被刪掉並印出訊息；異地只多這次的 4 個檔。                                                                            |
| SC-BK4 加密         | 3    | 另一把私鑰解不開；正確的私鑰解開後 SHA-256 與 NAS 上的相同。                                                                    |
| SC-BK5 不覆寫       | 5    | 同名但內容不同的檔上傳失敗，異地的檔不變；刪掉 NAS 上第 1 份再備份，異地第 1 份的 4 個檔還在。                                  |
| 上傳失敗            | 5    | 失敗在「上傳」；本機狀態檔更新，異地狀態檔停在上一次。                                                                          |
| SC-BK6 保留         | 14   | 本機 10 份刪最舊 3 份；3 份很舊的刪 0 份；異地 222 份刪 203 份、留 19 份；備份失敗時不刪舊檔。                                  |
| SC-BK8 檢查指令     | 10   | 25 小時回傳 0、沒有警告；27 小時與缺狀態檔都回傳 1，只有對應那行有警告。                                                        |
| SC-BK9 每月演練     | 18   | 演練成功；只改筆數時失敗在「比對 SHA-256」，失敗訊息只印 1 次；連雜湊一起改時印「筆數與說明檔不同」；每次結束暫存資料庫都已刪。 |
| SC-BK11（主機部分） | 5    | 執行紀錄、說明檔、角色檔沒有密碼、授權、私鑰的字樣；NAS 的檔與狀態檔權限都是 600。                                              |

SC-BK11 的版本庫部分：`git grep` 掃 `ops/`、`docs/operations/backup-restore.md`、R5 的 spec、plan、todo，私人 IP 範圍、帳號名、email 都沒有命中。

SC-BK12（開發者電腦，commit `8cf8caa`）：`pnpm format:check`、`pnpm lint`、`pnpm typecheck` 通過；`pnpm test` 的 API 1319 項、Web 144 個檔 1386 項通過。API e2e 沒有在本機跑，由 PR 的 CI 跑：這個分支沒有改 `apps/` 與 `packages/`。

和計畫不同的地方：

- 檢查腳本每次執行都新建 1 個工作目錄與 1 個 NAS 子目錄，金鑰、設定檔、模擬的異地資料夾都自己產生，沒有沿用 T1～T3 手動測試留下的設定檔。理由：之後重跑不需要先準備測試物。
- 腳本要用 root 執行。理由：空間不足的情境要掛 tmpfs。備份、演練、檢查指令都換成 `postgres` 執行。
- 腳本多檢查 1 段「上傳失敗時只更新本機狀態」（決策 388 (b)），§3 原本沒有列。

T5 要清掉的測試物多了：`/var/lib/ledger-bk-check.*`、NAS 測試目錄下的 `local-check-*`。

PR #275 的 CI 全綠（head `31a5c06`），squash merge 成 `f5413a6`。

清除測試物（2026-12-10，開發者確認清單後在記帳 VM 執行）：

- 刪掉的：測試 cluster `18 bktest`、`18 bk10`；`/var/lib/ledger-bk-test/`、`/var/lib/ledger-bk-check.*`、`/run/ledger-bk10/`、`/var/tmp/ledger-restore/`、`/usr/local/lib/ledger-backup/`；NAS 的 `bk-test/`（32 個檔）；測試時裝的 2 個 service、2 個 timer 與 2 個 `test.conf`。
- 刪除後：`pg_lsclusters` 只剩 `18 main`，只有 5432 在聽；上面的路徑都不存在；NAS 的備份目錄是空的；`ledger-*` 的單元只剩 `ledger-api.service`。
- 正式環境沒有變：`ledger-api` 與 `postgresql@18-main` 都是 `active`；API 設定檔的擁有者、權限、修改時間與清除前相同；「目前版本」連結沒有變；不帶登入資訊呼叫 API 回 401。
- `/etc/ledger-backup/` 還沒有建立，留到 T6。

T6 第 1 步（2026-12-10，記帳 VM）：照 `backup-restore.md` §1.2 裝好腳本與 3 個目錄，7 個路徑的擁有者與權限都符合；NAS 掛載可寫，`stat -f` 印 `nfs`。

T6 發現：NAS 匯出用 Mapall，VM 上 `ledger` 與管理帳號（不加 `sudo`）都讀得到 NAS 備份目錄；原本的上層 `/srv/backup` 是 `root:root 755`。文件原本預期掛載點 `stat` 印 `postgres 700`，實際印 `UNKNOWN 700`。

- 2 位 advisor 與 worker 都選「只在 VM 收緊上層目錄」，開發者採用。NAS 設定不動。
- 改法：`/srv/backup` 改成 `root:postgres 750`。
- 套用後：`postgres` 讀寫正常（`nfs`、可寫）；`ledger` 與管理帳號都是 Permission denied；`ledger-api` 與 `postgresql@18-main` 都是 `active`。
- 文件：`production.md` 的路徑表、§1.7、SC-VM4、每日檢查；`backup-restore.md` 的路徑表、§1.1 驗證指令、前置檢查加 `sudo`；`backup.conf.example` 的註解。
- 留到 VB 段：API 的 systemd 單元加 `InaccessiblePaths=/srv/backup`。
- NAS 的匯出設定沒有 `insecure`（`grep -c insecure /etc/exports` 印 `0`），也就是沒有開「允許非 root 掛載」。

T6 第 2、3 步（2026-12-10）：開發者在自己的電腦產生 `age` 金鑰，私鑰存進密碼管理器並做了離線副本，然後刪掉電腦上的檔案。`backup.conf` 已填正式值，擁有者與權限是 `postgres:postgres 600`，沒有漏填的預留位置，公鑰試加密成功。

T6 第 4 步受阻：rclone 內建的 OAuth 用戶端被 Google 擋下（`403 rate_limit_exceeded`，新增使用者的速度超過上限）。先擇時重試；一直被擋才改建自有用戶端（決策 390 (e)，要另外核可）。

T6 第 4 步改走自有用戶端（2026-12-10）：重試 1 次仍被擋。2 位 advisor（Codex、Gemini）都建議建自有用戶端，開發者核可。做法：

- 新建 1 個不綁帳單的 Google Cloud 專案，名稱去識別化。只啟用 Google Drive API。
- OAuth 同意畫面選「外部」，scope 只用 `drive.file`，發布成「正式」，不送審查。發布時若要求首頁或隱私權網址，先停下來，不填假網址。
- 用戶端類型選「電腦版應用程式」。client_id、client_secret 與整份 `[gdrive]` 設定存密碼管理器。
- 不刪專案、不換用戶端：`drive.file` 只讓建立檔案的用戶端看到檔案，換了就看不到舊備份。重建主機時用同一組。

進度（2026-12-10）：專案、Drive API、品牌、目標對象「外部」、`drive.file`（非機密範圍）都已完成，用戶端還沒建。「發布應用程式」按鈕停用。Google 的提示說明，要發布成正式，必須先填首頁網址和隱私權政策網址。依約定先停下來，不填假網址，並再次徵詢 2 位 advisor。

advisor 結果（2026-12-10）：2 位都建議改用 Google Auth Platform 的 Personal mode（個人模式）。Google 說明頁（support.google.com/cloud/answer/15544987、13464323）載明 4 點：

- 只有建立專案的那個帳號能授權。
- 不需要應用程式驗證。
- 不受 7 天測試權杖期限限制。
- 支援電腦版應用程式。

既有的「外部」專案不能轉成個人模式，要另建新專案。說明頁沒有提到首頁、隱私權網址或帳單，要實際操作才能確認。

個人模式不可行時的備案有 2 個：改用 B2（推翻 390 (g)），或把真實頁面放在 GitHub Pages（會公開對應 GitHub 帳號）。其他選項排除：維持測試狀態，授權 7 天就失效；先不做異地，會卡住 SC-BK13 和 SC-BK14；重試內建用戶端，結果不穩定；服務帳戶在個人帳號下沒有儲存配額。

開發者 2026-12-10 核可：另建 1 個個人模式專案（不綁帳單、名稱去識別化），並在專案裡建 1 個電腦版應用程式用戶端。舊的外部專案先保留，確認個人模式可用後再決定是否刪除。

T6 第 4 步完成（2026-12-10）：個人模式專案建立時不需要首頁、隱私權網址或帳單；專案名稱由 Google 固定，不能改，名稱本身不含個人資訊。啟用 Drive API，建電腦版應用程式用戶端，client_id 和 client_secret 存進密碼管理器。VM 上以 postgres 身分跑 `rclone config`（v1.60.1），填自有用戶端、scope `drive.file`，透過 SSH 轉送 53682 埠在電腦瀏覽器授權，瀏覽器顯示 `Success!`。之後 `rclone mkdir gdrive:ledger-backup` 成功，`rclone lsf gdrive:` 列出 `ledger-backup/`，`rclone.conf` 權限為 `postgres 600`。完整 `[gdrive]` 設定另存進密碼管理器。

T6 §1.6 完成（2026-12-11）：裝好 4 個 systemd 單元，`systemd-analyze verify` 結果 0。手動備份 `ledger-20261211T001509Z` 結果 `success`，共 11 秒，上傳到 Google Drive 後讀回比對 4 個檔相同。Drive 的 `ledger-backup` 資料夾列出這份備份的 4 個 `.age` 檔。手動演練還原同一份，28 張表，結果 `success`。狀態指令 3 行都正常，`status=0`。2 個排程已啟用：每日備份下次在 12-12 01:30（17 小時後），每月演練下次在 12-16 02:30。SC-BK13-1 通過。

SC-BK13-5 通過（2026-12-11）：用 `--no-block` 背景啟動 1 次備份，2 秒後服務狀態是 `activating`。這時再執行 `systemctl start`，指令等第 1 次跑完才返回，結束碼 0，結果 `success`。日誌在這段時間只有 1 次「開始備份」。排程紀錄檔 `stamp-ledger-*.timer` 在啟用時建立，時間是 12-11 08:19:47，所以今晚可以測開機補跑。VM 上的 age 是 Debian 套件 1.2.1。

後量子金鑰（2026-12-11）：2 位 advisor 都建議寫入真實資料前改用 age 原生的混合後量子金鑰（X25519 加 ML-KEM-768）。理由：目前 Drive 上只有 2 份合成資料的備份，換鑰成本最低；「先存後解」的密文事後無法收回；age 1.4.0 已預設產生後量子金鑰，並預告之後預設拒絕舊式加密。Debian 13 的 age 是 1.2.1，不支援後量子金鑰，trixie-backports 沒有 age，所以 VM 改裝 age 官方發行的 1.4.0 靜態執行檔，安裝前驗證雜湊值；代價是不隨 Debian 自動安全更新，要在人工檢查時追新版。分歧：Gemini 建議馬上刪舊密文、腳本不改；Codex 建議新備份驗證後再刪、腳本加檢查拒絕舊格式公鑰。採用：新備份通過 SC-BK13-3 後刪 Drive 上 2 份舊的合成備份並退役舊私鑰；腳本這次不改，列為後續項目。

開發者 2026-12-11 核可：換成後量子金鑰、VM 改用官方 age 1.4.0；SC-BK13-3 通過後刪除 Drive 上 2 份舊的合成備份並退役舊私鑰。

VM 換裝 age 1.4.0（2026-12-11）：下載官方 `age-v1.4.0-linux-amd64.tar.gz`，SHA-256 與 GitHub 發行頁公布的值相同（`sha256sum --check` 結果 `OK`）。裝 `age`、`age-keygen`、`age-inspect` 到 `/usr/local/bin`（root 755），移除 Debian 套件 `age 1.2.1-1+b5`。`command -v age` 是 `/usr/local/bin/age`，版本 `v1.4.0`。官方另有 Sigsum 簽章證明，驗證要另裝 Go 工具，這次沒有驗。Windows 版的 SHA-256 在 GitHub 與 winget 兩處公布的值相同。

已解決（12-11 核可換後量子金鑰，見上方）：開發者電腦沒有 `age`。winget 上的 age 1.4.0 發行說明指出，原本的 X25519 金鑰不足以長期防量子破解，建議改用後量子金鑰並重新加密。VM 原本的金鑰是 X25519。

換鑰與第一份後量子備份（2026-12-11）：開發者依步驟在自己電腦用 winget 裝的 age 1.4.0 產生後量子金鑰，私鑰存密碼管理器（電腦端輸出沒有貼回）。`backup.conf` 的 `AGE_RECIPIENT` 換成 `age1pq1` 開頭的公鑰（長度 1959 字元，格式檢查通過），檔案權限仍是 `postgres:postgres 600`。手動跑一次 `ledger-backup.service`，結束碼 0、`success`，17 秒產生 `ledger-20261211T031946Z`，Drive 上 4 個 `.age` 檔都在。Drive 現有 3 份備份共 12 檔：2 份舊的 X25519 合成備份（`…T001509Z`、`…T002401Z`）與這份後量子備份。未確認：`backup.conf` 行數（`sudo wc -l < 檔案` 因轉向不經 sudo 而被拒，正確寫法 `sudo wc -l 檔案`）；開發者電腦上 `age --version`、公鑰長度與暫存 `key.txt` 已刪除的輸出沒有貼回。

SC-BK13-3 通過（2026-12-11，開發者電腦）：從 Drive 下載 `ledger-20261211T031946Z` 的 4 個 `.age` 檔，`age --version` 印 `v1.4.0`。`age-inspect` 顯示 4 檔都是 `mlkem768x25519`，並標示 post-quantum encryption。私鑰從密碼管理器暫存成 `key.txt`，解密 4 檔後立即刪除，`Test-Path key.txt` 印 `False`。解密出的 `.sha256` 內容、電腦用 `Get-FileHash` 算出的 3 個值、NAS 上同名 `.sha256` 的 3 個值，三方完全相同。

SC-BK13-3 後的清理（2026-12-11）：電腦上的下載檔與解密檔連同資料夾已刪除，`Test-Path` 印 `False`。Drive 上 2 份舊的 X25519 合成備份先用 `rclone delete --dry-run` 預覽，數到 8 個檔，再加 `--drive-use-trash=false` 永久刪除。這樣不進垃圾桶，所以不用清空整個 Drive 垃圾桶。刪除後 `rclone lsf` 只列出 `ledger-20261211T031946Z` 的 4 個 `.age` 檔。開發者接著刪除密碼管理器裡的舊 X25519 私鑰，並銷毀舊的離線副本。後量子私鑰已存進密碼管理器，離線副本還沒做，預定存在隨身碟。

T6 剩下的步驟：

1. SC-BK13-2：通過（2026-12-13）。12-12 第 1 次沒驗到：那次輸出同時有 12-11 與 12-12 的紀錄，代表 VM 沒關機，01:30:05 那次是排程準時執行，只能算每日排程正常的證據。12-13 01:30 前關機，01:4x 開機。`journalctl -u ledger-backup.service -b` 只有 1 次備份，01:45:34 開始、01:45:46「備份全部完成」，共 12 秒，異地副本完成。`list-timers` 的上次觸發是 01:45:31，下次是 12-14 01:30。所以錯過的 01:30 排程在開機後自動補跑並成功。
2. SC-BK13-3：已完成（見上方）。
3. 刪 Drive 上 2 份舊備份、退役舊 X25519 私鑰：已完成。後量子私鑰的離線副本由開發者之後從密碼管理器複製到隨身碟；用離線副本試解 1 次留在開始使用前（`backup-restore.md` §1.7，決策 389 (d)）。在那之前，後量子私鑰只有密碼管理器 1 份。
4. 改文件與 spec：已完成（2026-12-11）。spec 改了檔頭、§0 第 6 條、決策 389 (d)(e)、390 (e)、390 (f) 2、393 第 1～2 步、394 (b)、SC-BK4、SC-BK13-3、SC-BK14、§7 Ask first、§8 第 2.3～2.4 步、§10 第 2 項。操作手冊改了檔頭狀態、§0 密鑰表、§1.2 改裝官方 age 1.4.0（含 SHA-256）、§1.3 後量子金鑰、§1.5 個人模式專案、§1.7 檢查清單、§4.1、§4.2。`production.md` §5 加追 age 新版；`backup.conf.example` 註解改成後量子公鑰。
5. 標記與封存：已完成（2026-12-11）。spec、審查報告、`docs/README.md` 標「已實作，待開始使用前驗證（SC-BK14）」；plan 與 todo 移到 `tasks/archive/`，連結已改。PR 先開，SC-BK13-2 結果記進來後再合併。

開發者 2026-12-11 核可刪除沒用到的第 1 個 GCP 專案（目標對象「外部」，沒有建用戶端，所以 Drive 上沒有它建立的檔案）。刪除前先確認該專案沒有 OAuth 用戶端、目標對象是「外部」，避免誤刪個人模式專案。同日已刪除：專案選單只剩個人模式專案與 Google 預設建立的專案。被刪的專案 30 天內仍可從「待刪除的資源」復原，之後永久刪除。

後續項目（不在 T6）：腳本拒絕非 `age1pq1` 公鑰、Sigsum 驗證、追 age 上游更新、VB 時 API 服務加 `InaccessiblePaths=/srv/backup`。
