# 備份與還原（記帳 VM）

這份文件是記帳資料庫的備份操作手冊：安裝、日常檢查、`migrate deploy` 前備份、還原、更換 `JWT_SECRET`、演練紀錄。規格見 [R5 備份 spec](../specs/r5-backup-restore.md)，步驟與參數的理由見 [R5 備份 plan](../../tasks/archive/r5-backup-restore-plan.md)。VM 本身的安裝與部署見 [正式環境](production.md)。

> 狀態：§1 在 2026-12-10～11 的 T6 照實際結果修正過，§4.2 從 Google Drive 下載並解密也在 SC-BK13-3 做過。§4 其餘步驟在第 1 次空機演練（SC-BK14）時照實際結果修正。T6 的紀錄見 [R5 備份 plan](../../tasks/archive/r5-backup-restore-plan.md) §7。

## 0. 總覽

### 預留位置

文件與 `ops/backup/` 的範本只寫預留位置，例如 `<資料庫>`、`<角色>`、`<遠端名稱>`。實際值只寫在 VM 上，機敏值另存 1 份到密碼管理器（決策 393 (a)、(b)）。repo 是公開的，不寫內網 IP、網段、主機名、網域、帳號名、email。

### 備份放在哪裡

| 位置         | 內容                           | 保留                               |
| ------------ | ------------------------------ | ---------------------------------- |
| NAS（NFS）   | 每份 4 個檔，不加密。          | 最新 7 份，另有 NAS 快照 14 天。   |
| Google Drive | 同樣 4 個檔，各自用 `age` 加密 | 14 天內每份都留，6 個月內每月 1 份 |

每份備份的名稱是 `ledger-<UTC 時間>`，例如 `ledger-20270101T173000Z`。4 個檔的副檔名與用途：

| 副檔名         | 用途                                                          |
| -------------- | ------------------------------------------------------------- |
| `.dump`        | 資料庫內容（`pg_dump` 的 custom 格式）。                      |
| `.globals.sql` | 角色清單，不含密碼。                                          |
| `.meta`        | 說明檔：備份時間、API 的 commit、最新的 migration、每表筆數。 |
| `.sha256`      | 前 3 個檔的 SHA-256。有這個檔才代表這份備份完整。             |

### 主機上的路徑

| 路徑                                 | 擁有者與權限       | 用途                                          |
| ------------------------------------ | ------------------ | --------------------------------------------- |
| `/usr/local/lib/ledger-backup/`      | root，755          | 從 repo 複製來的 `ops/backup/` 腳本。         |
| `/etc/ledger-backup/backup.conf`     | postgres，600      | 設定檔。不放密碼、私鑰、Google 授權。         |
| `/srv/backup`                        | root:postgres，750 | 只讓 `postgres` 進入下面的掛載點。            |
| `/srv/backup/ledger`                 | NAS 專用帳號，700  | NAS 的 NFS 掛載點，放備份。                   |
| `/var/lib/ledger-backup/`            | postgres，700      | 狀態檔、加密暫存。                            |
| `/var/lib/ledger-backup/rclone.conf` | postgres，600      | rclone 設定，含 Google 授權。                 |
| `/etc/systemd/system/ledger-*`       | root，644          | 每日備份與每月演練的 service、timer 各 1 組。 |

### 密鑰放在哪裡

| 密鑰                          | VM                    | 密碼管理器 | 屋外離線副本 |
| ----------------------------- | --------------------- | ---------- | ------------ |
| `age` 公鑰（`age1pq1` 開頭）  | `backup.conf`         | 有         | 不需要       |
| `age` 私鑰                    | **不放**              | 有         | 有           |
| Google 授權（`rclone.conf`）  | 狀態目錄，600         | 有         | 不需要       |
| 自有 OAuth 用戶端的 ID 與密鑰 | 只在 `rclone.conf` 裡 | 有         | 不需要       |
| `/etc/ledger/api.env`         | 有，600               | 有         | 不需要       |
| 資料庫角色的密碼              | 只在 `api.env` 裡     | 有         | 不需要       |

`age` 私鑰也不放在 NAS（決策 389 (c)）。私鑰遺失時，Google Drive 上的備份全部無法解密。

OAuth 用戶端建在 Google Auth Platform 的個人模式專案裡（§1.5）。不要刪這個專案，也不要換用戶端：`drive.file` 只讓建立檔案的用戶端看到檔案，換了就看不到舊備份。

### 排程

| 排程                         | 時間（台北）          | 做什麼                                    |
| ---------------------------- | --------------------- | ----------------------------------------- |
| `ledger-backup.timer`        | 每天 01:30            | 備份到 NAS，加密後上傳 Google Drive。     |
| `ledger-restore-drill.timer` | 每月第 3 個週三 02:30 | 把最新的 NAS 備份還原到暫存資料庫再比對。 |

2 個排程都設了 `Persistent=true`：那個時間 VM 沒開機時，開機後補跑。

## 1. 安裝

前提：[正式環境](production.md) 的 A 段與 B0 段已完成，`/srv/backup/ledger` 已掛上 NAS（production.md §1.7）。

### 1.1 NAS 上的備份區

在 NAS 的管理介面設定，production.md §1.7 匯出的就是這個目錄：

1. 匯出的對象只填記帳 VM 的位址，其他主機不能掛載。
2. 設容量上限。資料庫很小，上限設成 NAS 管理者覺得合理的值即可，目的是備份失控時不佔滿 NAS。
3. 開每日快照，保留 14 天（決策 391 (a)）。
4. 這個目錄的擁有者是 production.md §1.7 的 NAS 專用帳號，權限 700；匯出用 Mapall，不開「允許非 root 掛載」。

Mapall 讓 VM 上每個帳號寫進 NAS 時都變成同一個帳號，掛載點的權限擋不住 VM 上的其他帳號。所以靠上層的 `/srv/backup`（`root:postgres`，750）擋：只有 `postgres` 進得去。

回到 VM 確認：

```sh
sudo stat -c '%U:%G %a' /srv/backup
sudo findmnt --mountpoint /srv/backup/ledger --types nfs,nfs4
sudo -u postgres stat -f -c %T /srv/backup/ledger
sudo -u postgres sh -c 'p=$(mktemp /srv/backup/ledger/.write-test.XXXXXX) && rm -- "$p" && echo 可寫'
sudo -u ledger ls -A /srv/backup/ledger; echo "ledger=$?"
ls -A /srv/backup/ledger; echo "admin=$?"
```

預期：

- `/srv/backup` 是 `root:postgres 750`。
- `findmnt` 的 FSTYPE 是 `nfs` 或 `nfs4`；`stat -f` 印 `nfs`；接著印「可寫」。
- `ledger=2` 和 `admin=2`，都印「Permission denied」。

從雲端還原的新主機先依 production.md §1.7 掛載 NAS，再完成上述核對。掛載與核對成功後才能執行首次備份。NAS 尚未備妥時，記為「首次備份待完成」。

在 VM 上 `stat` 掛載點，擁有者會印 `UNKNOWN`：VM 沒有和 NAS 專用帳號同編號的帳號。這是正常的。

### 1.2 套件與腳本

`age` 要 1.4.0 以上才支援後量子金鑰（§1.3）。Debian 13 的套件是 1.2.1，所以改裝 age 官方發行的靜態執行檔，先比對 SHA-256 再安裝。下面的雜湊值是 [GitHub 發行頁](https://github.com/FiloSottile/age/releases/tag/v1.4.0) 公布的 `age-v1.4.0-linux-amd64.tar.gz`：

```sh
sudo apt install rclone
cd "$(mktemp -d)"
curl -fsSLO https://github.com/FiloSottile/age/releases/download/v1.4.0/age-v1.4.0-linux-amd64.tar.gz
echo '63d2f666efd5456eff86c956449ecb322f2b6eb6c5a5af4714ebb318650867cd  age-v1.4.0-linux-amd64.tar.gz' | sha256sum --check --strict \
  && tar -xzf age-v1.4.0-linux-amd64.tar.gz \
  && sudo install -o root -g root -m 755 age/age age/age-keygen age/age-inspect /usr/local/bin/
cd ~
command -v age && age --version   # 要印 /usr/local/bin/age 與 v1.4.0
```

`sha256sum` 沒印 `OK` 時，後面的解壓與安裝不會執行。這時停下來，不要手動安裝。官方執行檔不會隨 Debian 自動更新，人工檢查時要追 age 的新版（production.md §5）。已經裝了 Debian 的 `age` 套件時，先 `sudo apt-get remove age`。

```sh
git -C ~/ledger-src pull --ff-only
sudo install -d -o root -g root -m 755 /usr/local/lib/ledger-backup
sudo install -o root -g root -m 755 ~/ledger-src/ops/backup/ledger-backup.sh ~/ledger-src/ops/backup/ledger-backup-status.sh ~/ledger-src/ops/backup/ledger-restore-drill.sh /usr/local/lib/ledger-backup/
sudo install -o root -g root -m 644 ~/ledger-src/ops/backup/lib.sh /usr/local/lib/ledger-backup/
sudo install -d -o postgres -g postgres -m 700 /var/lib/ledger-backup
sudo install -d -o root -g postgres -m 750 /etc/ledger-backup
```

腳本改版時，先看過 `git diff`，再重跑上面 2 行 `install` 腳本的指令。

### 1.3 `age` 金鑰（決策 389）

用後量子金鑰（X25519 加 ML-KEM-768 的混合金鑰）。理由：Google Drive 上的密文可能被人先存下來，等日後有量子電腦再解。金鑰在開發者電腦產生，不在 VM 上產生。電腦也要裝 age 1.4.0 以上，Windows 可以用 `winget install FiloSottile.age`。

1. 執行 `age --version`，要印 `v1.4.0` 或更新的版本。
2. 執行 `age-keygen -o ledger-backup-key.txt`。1.4.0 起預設產生後量子金鑰，指令會印出 `Public key: age1pq1...`。開頭不是 `age1pq1` 就停下來，先檢查 age 的版本。
3. 把整個 `ledger-backup-key.txt` 的內容存進密碼管理器。
4. 另做 1 份離線副本（例如存在不連網的隨身碟），放在屋外。
5. 記下公鑰，§1.4 要填。公鑰可以公開，但很長，用複製的。
6. 刪掉電腦上的 `ledger-backup-key.txt`。

私鑰以 `AGE-SECRET-KEY-PQ-1` 開頭。開頭是 `AGE-SECRET-KEY-1` 的是舊式 X25519 金鑰，不要用。

### 1.4 設定檔

```sh
sudo install -o postgres -g postgres -m 600 ~/ledger-src/ops/backup/backup.conf.example /etc/ledger-backup/backup.conf
sudoedit /etc/ledger-backup/backup.conf
```

要填的值：

| 欄位            | 填什麼                                              |
| --------------- | --------------------------------------------------- |
| `DATABASE`      | 正式資料庫的名稱（production.md §2.5 建的那一個）。 |
| `AGE_RECIPIENT` | §1.3 的公鑰。                                       |
| `RCLONE_REMOTE` | `<遠端名稱>:<資料夾>`，§1.5 設定時用同一組名稱。    |

其他欄位用範例的值。

### 1.5 Google Drive 授權（決策 390）

授權檔含 refresh token（讓程式免重新登入的憑證），只放在 VM 與密碼管理器。

rclone 內建的 OAuth 用戶端在 T6 被 Google 限流（`403 rate_limit_exceeded`），所以改用自有用戶端。用戶端建在個人模式專案裡。個人模式是 Google Auth Platform 的一種專案：只有建立專案的帳號能授權，不需要應用程式審查，授權也不會每 7 天失效。

先在開發者電腦的瀏覽器準備用戶端。用要放備份的 Google 帳號登入 Google Cloud 主控台：

1. 用個人模式建 1 個新專案。不綁帳單。專案名稱由 Google 決定，不能改。
2. 在這個專案啟用 Google Drive API。
3. 在 Google Auth Platform 建 1 個用戶端，類型選「電腦版應用程式」。
4. 把 client_id 與 client_secret 存進密碼管理器。

一般的「外部」專案要發布成「正式」，必須先填首頁與隱私權政策網址，所以不用它。不要用「測試」狀態，授權 7 天就失效。

接著在 VM 上授權：

1. 從開發者電腦開 1 條 SSH 連線，把 VM 的 53682 埠轉到電腦。rclone 的授權網頁會開在這個埠：

   ```sh
   ssh -L 53682:127.0.0.1:53682 '<開發者帳號>@<VM 位址>'
   ```

2. 在這條連線裡啟動設定精靈：

   ```sh
   sudo -u postgres rclone config --config /var/lib/ledger-backup/rclone.conf
   ```

3. 照下表回答，表上沒有的問題直接按 Enter：

   | 問題                      | 回答                                |
   | ------------------------- | ----------------------------------- |
   | 第 1 個選單               | `n`（新增遠端）                     |
   | name                      | `<遠端名稱>`                        |
   | Storage                   | `drive`                             |
   | client_id、client_secret  | 上面第 4 步存的值，從密碼管理器貼上 |
   | scope                     | `drive.file`                        |
   | Edit advanced config      | `n`                                 |
   | Use auto config           | `y`                                 |
   | Configure as Shared Drive | `n`                                 |

4. 精靈印出 1 個 `http://127.0.0.1:53682/auth?...` 的網址。在開發者電腦的瀏覽器開這個網址，登入建立專案的同一個 Google 帳號並同意。瀏覽器顯示 `Success!` 就是完成。
5. 回到精靈確認並離開（`y`，再 `q`）。
6. 用 rclone 建資料夾。**不要在 Google Drive 網頁上手動建**：`drive.file` 只看得到 rclone 自己建的檔案，手動建的資料夾 rclone 看不到，會再建 1 個同名的。

   ```sh
   sudo -u postgres rclone mkdir --config /var/lib/ledger-backup/rclone.conf '<遠端名稱>:<資料夾>'
   sudo -u postgres rclone lsf --config /var/lib/ledger-backup/rclone.conf <遠端名稱>:
   sudo stat -c '%U %a' /var/lib/ledger-backup/rclone.conf
   ```

   `stat` 要印 `postgres 600`。

7. 把 `rclone.conf` 的內容存進密碼管理器。下面的指令會把授權印在畫面上，複製後清掉終端機的畫面：

   ```sh
   sudo cat /var/lib/ledger-backup/rclone.conf
   ```

授權失效時（rclone 回報 `invalid_grant`），重做 VM 上的第 1～5 步，在選單選 `e` 編輯原來的遠端並重新授權。用戶端不換，沿用密碼管理器裡的 client_id 與 client_secret。在新主機重建時同樣用這一組（決策 390 (e)）。

### 1.6 systemd 單元與第 1 次備份

```sh
sudo install -o root -g root -m 644 ~/ledger-src/ops/backup/systemd/ledger-backup.service ~/ledger-src/ops/backup/systemd/ledger-backup.timer ~/ledger-src/ops/backup/systemd/ledger-restore-drill.service ~/ledger-src/ops/backup/systemd/ledger-restore-drill.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemd-analyze verify /etc/systemd/system/ledger-backup.service /etc/systemd/system/ledger-restore-drill.service
```

先手動跑 1 次備份與 1 次演練，都成功才啟用排程：

```sh
sudo systemctl start ledger-backup.service
systemctl show -p Result --value ledger-backup.service   # 要是 success
sudo systemctl start ledger-restore-drill.service
systemctl show -p Result --value ledger-restore-drill.service   # 要是 success
sudo -u postgres /usr/local/lib/ledger-backup/ledger-backup-status.sh
sudo systemctl enable --now ledger-backup.timer ledger-restore-drill.timer
systemctl list-timers 'ledger-*' --no-pager
```

### 1.7 開始使用前的檢查清單

寫入真實資料前，下面每一項都要做過，結果記在 plan §7 與 §6 的紀錄表：

- [ ] SC-BK13-1：`systemctl list-timers 'ledger-*'` 顯示每日備份的下次時間在 24 小時內。
- [ ] SC-BK13-2：在 01:30 前把 VM 關機，過了 01:30 再開機。開機後 `journalctl -u ledger-backup.service --since today` 有 1 次成功的備份。
- [ ] SC-BK13-3：備份真的上傳到 Google Drive。在開發者電腦下載 1 份。`age-inspect` 顯示 4 個檔都是 `mlkem768x25519`。用私鑰解密後，SHA-256 與 NAS 上的檔相同（§4.2 與 §4.3 的指令）。
- [ ] SC-BK13-4：照 §3 在 `migrate deploy` 前手動備份 1 次，結果是 `success`。
- [ ] SC-BK13-5：備份執行中再執行 1 次 `sudo systemctl start ledger-backup.service`，NAS 上只多 1 份備份。
- [ ] SC-BK14：做第 1 次空機演練（§4.7），從取得備份到 API 可用不超過 1 小時。
- [ ] `age` 私鑰的 2 份副本、`rclone.conf`、`api.env`、資料庫角色的密碼都已存好（§0 的表）。
- [ ] 用屋外的離線私鑰實際解密過 1 次（決策 389 (d)）。確認離線副本是後量子私鑰（`AGE-SECRET-KEY-PQ-1` 開頭）。
- [ ] 舊式 X25519 金鑰都已退役，Google Drive 上沒有用舊金鑰加密的備份。

## 2. 日常檢查（決策 392）

備份失敗不會主動通知。開發者每 2～3 天執行 1 次，和 production.md §5 的人工檢查一起做：

```sh
sudo -u postgres /usr/local/lib/ledger-backup/ledger-backup-status.sh; echo "status=$?"
```

指令印 3 行：本機備份（NAS）、異地副本（Google Drive）、每月演練各自最後 1 次成功的時間、距今幾小時、備份名稱。全部正常時 `status=0`。任一行開頭是「警告」時 `status=1`。

| 警告          | 意思                                           |
| ------------- | ---------------------------------------------- |
| 超過 26 小時  | 本機備份或異地副本最後 1 次成功已經超過 1 天。 |
| 沒有紀錄      | 這一層從來沒有成功過，或狀態檔被刪了。         |
| 最後 1 次失敗 | 最近 1 次每月演練失敗。                        |
| 超過 960 小時 | 每月演練超過 40 天沒跑。                       |

看到警告時查日誌。日誌的最後幾行會有「失敗：步驟「…」」，寫出停在哪一步：

```sh
journalctl -u ledger-backup.service -n 60 --no-pager
journalctl -u ledger-restore-drill.service -n 60 --no-pager
systemctl list-timers 'ledger-*' --no-pager
```

| 停在哪一步           | 先查什麼                                                                                  |
| -------------------- | ----------------------------------------------------------------------------------------- |
| 前置檢查             | NAS 有沒有開機：`grep /srv/backup/ledger /proc/mounts`、`sudo df -h /srv/backup/ledger`。 |
| 匯出資料庫、匯出角色 | PostgreSQL 有沒有在跑：`systemctl status postgresql --no-pager`。                         |
| 上傳、讀回比對       | VM 能不能上網；授權有沒有失效（§1.5 最後 1 段）。                                         |
| 比對 SHA-256         | NAS 上最新 1 份備份的檔案壞了或被改過。手動再備份 1 次，然後重跑演練。                    |

排除原因後手動補 1 次：`sudo systemctl start ledger-backup.service`。只有上傳失敗時，NAS 那一層已經完成，下次備份會連同新的一份一起處理。

## 3. `migrate deploy` 前備份

有 migration 的部署照 production.md §3.3。其中第 2 步的手動備份：

```sh
sudo systemctl start ledger-backup.service
systemctl show -p Result --value ledger-backup.service   # 要是 success
sudo -u postgres /usr/local/lib/ledger-backup/ledger-backup-status.sh
```

- 結果不是 `success` 就不要跑 migration。先照 §2 查原因。
- 手動備份一律用 `systemctl start`，不直接執行腳本（決策 386 (c)）。systemd 不會在備份執行中再啟動第 2 次。
- 記下狀態指令印出的備份名稱。migration 失敗要還原時，§4 用這一份。

## 4. 還原（決策 393）

還原會用備份時間點的資料取代目前的資料。那個時間點之後新增的交易都會消失。

**正式還原**依 §4.1 至 §4.6 操作。曾啟用匯入時，另做 §4.8 的暫存世代步驟。正式還原使用備份的摘要與筆數，無需演練的虛構標記或逐列清單。

**隔離演練**依 §4.7 或 §4.9 選擇演練流程。這兩條流程只引用適用的共用步驟。演練不得啟動正式備份服務。

下面的指令用這些變數，先在終端機設好：

```sh
B=''                 # 填備份名稱
DIR=/var/tmp/ledger-restore
DB=''                # 填資料庫名稱
ROLE=''              # 填資料庫角色
```

### 4.1 正式還原準備主機（第 1 步）

正式還原依 §4.6 核對密鑰與 API 重啟時間。保持 API 停止，直到還原與密鑰核對通過。

**以下匯入步驟僅在曾啟用匯入後適用。** 還原時保持匯入停用。每次開機後都要由管理者重新放行。禁止還原包含記憶體狀態的快照，這種快照會帶回許可。

- **只還原資料庫，主機沒有重新開機**：第一步以 root 撤銷本次開機的許可，再停 API。設定 `IMPORT_ENABLED=false`，卸下舊暫存磁碟。

  ```sh
  REL="$(readlink -f /opt/ledger/current)"
  sudo /usr/bin/env -i /opt/node/bin/node "$REL/apps/api/dist/imports/import-release.mjs" --revoke
  sudo systemctl stop ledger-api
  sudoedit /etc/ledger/api.env
  ```

  撤銷失敗時保持 API 停止。修正後再繼續還原。

- **還原整台 VM**：在第一次開機前先卸下舊暫存磁碟。保留舊磁碟供 §4.8 核對。先斷網，再離線停用 API 開機自啟，做法見 §4.9 整機還原第 2 步。在還原的設定中設 `IMPORT_ENABLED=false`。

- VM 還在、只有資料庫壞掉：先依下方步驟停止 API 並建立還原目錄，再到 §4.2。
- VM 壞掉或屋子損毀：照下一段準備空機。若從 NAS 取檔，先做 production.md §1.7 的 NAS 掛載。掛載後確認可以讀取備份。若從 Google Drive 取檔，在操作者電腦裝 age。NAS 掛載留到 §4.6「正式還原收尾」。

**空機準備（正式還原與演練共用）**。準備期間先做 production.md §1.1 至 §1.6 與 §2.1 至 §2.4。演練全程遵守 production.md §7 的隔離規定。先保留空的 PostgreSQL 叢集。正式還原從密碼管理器取 `api.env`。演練只用測試設定。照本手冊 §1.2 安裝 `lib.sh`，供 §4.4 核對筆數。備份排程與依賴排程的驗收留到 §4.6「正式還原收尾」。

依 production.md §2.6 安裝 `ledger-api.service` 並執行 `systemctl daemon-reload`。由 §4.5 選定備份版本後才建立 `/opt/ledger/current`。略過 `enable --now`。還原與換密鑰完成前保持服務停止。全新主機在服務檔安裝前可略過 `stop`。

曾啟用匯入的空機還原，須依 §4.8 套用 production.md §9.1 的磁碟、服務與核心傾印設定。保持匯入停用，直到 §4.8 的防護核對通過。

既有主機先停掉 API。所有路線都要先建立還原目錄。

```sh
sudo systemctl stop ledger-api
```

```sh
sudo install -d -o postgres -g postgres -m 700 "$DIR"
```

### 4.2 取得備份（第 2 步）

**VM 壞掉、NAS 還在**：從 NAS 複製。先看有哪幾份：

```sh
sudo -u postgres ls /srv/backup/ledger
sudo -u postgres cp /srv/backup/ledger/"$B".dump /srv/backup/ledger/"$B".globals.sql /srv/backup/ledger/"$B".meta /srv/backup/ledger/"$B".sha256 "$DIR"/
```

複製成功後直接到 §4.3。NAS 路線的檔案已在還原目錄。

**屋子損毀**：從 Google Drive 取。私鑰不放到 VM 上，所以在開發者電腦下載與解密：

1. 在電腦的瀏覽器開 Google Drive，從備份資料夾下載同一份備份的 4 個 `.age` 檔。
2. 確認電腦的 `age --version` 是 `v1.4.0` 以上，舊版解不開後量子金鑰加密的檔。從密碼管理器或離線副本取出私鑰，存成 `ledger-backup-key.txt`。
3. 4 個檔各解密 1 次：

   ```sh
   for suffix in dump globals.sql meta sha256; do
     age --decrypt -i ledger-backup-key.txt -o "$B.$suffix" "$B.$suffix.age" || break
   done
   ```

4. 用 `scp` 把解密後的 4 個檔複製到 VM 上開發者的家目錄，再依下方步驟放入 `$DIR`。

5. 刪掉電腦上的 `ledger-backup-key.txt` 與解密後的工作副本。

**把工作副本放入還原目錄**。Google Drive 與本機測試副本使用這一步。4 個檔都到齊後，從操作者在還原環境的家目錄安裝到 `$DIR`。演練保留原始測試副本。

```sh
sudo install -o postgres -g postgres -m 600 ~/"$B".dump ~/"$B".globals.sql ~/"$B".meta ~/"$B".sha256 "$DIR"/ &&
  rm ~/"$B".dump ~/"$B".globals.sql ~/"$B".meta ~/"$B".sha256
```

### 4.3 比對 SHA-256（第 3 步）

```sh
sudo -u postgres bash -c 'cd "$1" && sha256sum --check --strict "$2.sha256"' _ "$DIR" "$B"
```

3 行都要是 `OK`。有任何 1 行不是 `OK`，正式還原回 §4.2 換前一份備份。§4.9 的演練則停止，按驗收方案處理。

### 4.4 建角色，還原資料庫（第 4 步）

1. 看備份裡有哪些角色。`postgres` 是套件建的，不用建：

   ```sh
   sudo -u postgres grep '^CREATE ROLE' "$DIR/$B.globals.sql"
   ```

2. 建角色。密碼從密碼管理器取，和 `api.env` 的 `DATABASE_URL` 裡那一個相同。備份不含密碼：

   ```sh
   sudo -u postgres createuser --pwprompt "$ROLE"
   ```

   角色已經存在時（VM 還在的情況）跳過這一步。

3. 目標資料庫必須是空的。舊的資料庫還在時先改名留著，確認還原成功後再刪：

   ```sh
   sudo -u postgres psql -c "ALTER DATABASE \"$DB\" RENAME TO \"${DB}_broken\";"
   ```

4. 建空的資料庫並還原：

   ```sh
   sudo -u postgres createdb --owner="$ROLE" --template=template0 --encoding=UTF8 --locale-provider=builtin --locale=C.UTF-8 "$DB"
   sudo -u postgres pg_restore --exit-on-error -d "$DB" "$DIR/$B.dump"; echo "restore=$?"
   ```

   `restore=0` 才算成功。

5. 比對每張表的筆數與說明檔：

   ```sh
   sudo -u postgres bash -c '. /usr/local/lib/ledger-backup/lib.sh && diff <(grep "^table\." "$2") <(/usr/lib/postgresql/18/bin/psql -X -q -A -t -d "$1" -c "$TABLE_COUNT_SQL") && echo 筆數相同' _ "$DB" "$DIR/$B.meta"
   ```

   要印「筆數相同」。有差異時 `<` 是說明檔，`>` 是還原後。

### 4.5 確認 API 版本與 migration（第 5 步）

1. 看備份當時的 API 版本與最新的 migration：

   ```sh
   sudo -u postgres grep -E '^(created_at|app_commit|migration)=' "$DIR/$B.meta"
   ```

2. 選擇同一個 commit 的發布目錄。目錄名的結尾是短 commit。

   ```sh
   ls /opt/ledger/releases
   readlink -f /opt/ledger/current   # 空機可能沒有連結
   ```

   找不到相符的發布目錄時，照 production.md §2.3 用 `app_commit` 的值建置。正式新主機先依 production.md §6.3 第 1、2 步準備 Web 設定。正式還原需要含 Web 的發布目錄，缺少時用同一個 commit 加 `--web` 建置。照 production.md §2.3 第 4 步設定權限。再把 `REL` 設為選定的發布目錄。照 production.md §2.6 的 `ln` 與 `mv` 那一行建立或更換連結。保持服務停止。

3. 確認沒有待執行的 migration：

   ```sh
   REL="$(readlink -f /opt/ledger/current)"
   sudo -u ledger env PATH=/opt/node/bin:/usr/bin:/bin bash -c 'set -a && . /etc/ledger/api.env && set +a && cd "$1" && node_modules/.bin/prisma migrate status' _ "$REL/apps/api"
   ```

   要印 `Database schema is up to date!`。有待執行的項目代表發布目錄比備份新。這時先確認要不要升級，要升級就照 production.md §3.3 跑 `migrate deploy`。

### 4.6 正式還原更換 `JWT_SECRET`，啟動並驗證（第 6、7 步）

**開放使用前一定要換 `JWT_SECRET`**。還原會把登入紀錄帶回備份的時間點。換密鑰可讓還原帶回的舊憑證失效。先在下方載入核對函式，再執行 `jwt_secret_check before`。看到 `JWT_BASELINE_SAVED` 才能更換密鑰。未曾啟用匯入時，只用 §5 第 1 步的產生指令與第 2 步的編輯方法。

曾啟用匯入時，依 §4.8 同一次更換 `JWT_SECRET` 與 `IMPORT_STAGING_GENERATION`。保持匯入停用，接上並初始化空白暫存磁碟。

換完後在同一個 Bash 終端機執行 `restart_api_after_jwt_rotation`。必須看到 `JWT_SECRET_CHANGED` 和 `JWT_API_RESTART_VERIFIED`。成功後更新正式密碼管理器副本。

```sh
restart_api_after_jwt_rotation
```

正式新主機在網頁登入前完成 production.md §6.1、§6.2 的網域與憑證。§4.5 已準備 §6.3 的 Web 檔。接著依 production.md §6.4 設定 nginx。曾啟用匯入時，保留 §4.8 裝好的 nginx 附加設定。用 `nginx -t` 驗證後重新啟動 nginx，使服務套用防護。依 §6.5 限定網頁的可存取範圍。依 §6.6 驗證站台。

1. 從網頁登入。每個人都要重新登入 1 次。
2. 新增 1 筆交易，再刪掉。
3. 若留有換密鑰前的舊憑證，用 `local_auth observe` 觀察回應。得到 200 表示舊憑證仍可使用。這時立刻停止收尾與放行，並保持匯入停用。先確認輸入的是舊憑證，再核對 API 服務與設定。排除原因後重新驗證。得到 401 只供參考，因為還原可能已移除備份後的登入紀錄。密鑰更換以摘要與重啟時間核對為準。

#### 核對密鑰與重啟時間

在同一個 Bash 終端機載入下方函式一次。保持命令追蹤關閉。執行函式前用 `sudo -v` 確認管理權限。先執行 `jwt_secret_check before`，再編輯 `JWT_SECRET`。設定檔只放一行 `JWT_SECRET=值`。值不加引號，不含空白或反斜線。函式只在終端機記憶體保留舊摘要。`restart_api_after_jwt_rotation` 先核對新值至少 32 字元，且摘要與舊值不同。它才會重啟 `ledger-api`，並核對主程序啟動時間晚於設定檔修改時間。只記錄固定代號。任何失敗都須停止流程並排除原因。需要放行匯入時，保留此終端機到 §4.8 第 3 步完成。不需放行時，還原核對完成後就關閉。

```sh
unset jwt_previous_sha
jwt_secret_check() {
  set +x +a
  local phase=${1-}
  local +x entry='' secret='' digest=''
  case "$phase" in
    before) unset jwt_previous_sha ;;
    after)
      if [ -z "${jwt_previous_sha-}" ]; then printf '%s\n' JWT_BASELINE_MISSING; return 1; fi ;;
    *) printf '%s\n' JWT_CHECK_FAILED; return 1 ;;
  esac

  entry=$(sudo -n /usr/bin/sed -nE '/^[[:blank:]]*(export[[:blank:]]+)?JWT_SECRET[[:blank:]]*=/p' /etc/ledger/api.env 2>/dev/null) ||
    { printf '%s\n' JWT_CONFIG_READ_FAILED; return 1; }
  case "$entry" in
    '') printf '%s\n' JWT_SECRET_MISSING; return 1 ;;
    *$'\n'*) printf '%s\n' JWT_SECRET_DUPLICATE; return 1 ;;
    JWT_SECRET=*) secret=${entry#JWT_SECRET=} ;;
    *) printf '%s\n' JWT_SECRET_INVALID; return 1 ;;
  esac
  case "$secret" in
    '') printf '%s\n' JWT_SECRET_EMPTY; return 1 ;;
    *[[:space:]\'\"\\]*) printf '%s\n' JWT_SECRET_INVALID; return 1 ;;
  esac
  if [ "$phase" = after ] && [ "${#secret}" -lt 32 ]; then
    printf '%s\n' JWT_SECRET_TOO_SHORT
    return 1
  fi
  digest=$(builtin printf '%s' "$secret" | sha256sum 2>/dev/null) ||
    { printf '%s\n' JWT_CHECK_FAILED; return 1; }
  digest=${digest%% *}
  if [ "$phase" = before ]; then
    jwt_previous_sha=$digest
    printf '%s\n' JWT_BASELINE_SAVED
  elif [ "$digest" = "$jwt_previous_sha" ]; then
    printf '%s\n' JWT_SECRET_UNCHANGED
    return 1
  else
    printf '%s\n' JWT_SECRET_CHANGED
  fi
}

restart_api_after_jwt_rotation() {
  jwt_secret_check after || return 1
  local started_at modified_at
  # 系統時間以秒比較。等 1 秒避免剛寫檔就重啟時同秒。
  if {
    sleep 1 && sudo -n systemctl restart ledger-api && systemctl is-active --quiet ledger-api &&
      started_at=$(LC_ALL=C TZ=UTC systemctl show --property=ExecMainStartTimestamp --value ledger-api) &&
      test -n "$started_at" && started_at=$(LC_ALL=C date -d "$started_at" +%s) &&
      modified_at=$(sudo -n stat -c %Y /etc/ledger/api.env) && test "$started_at" -gt "$modified_at"
  } >/dev/null 2>&1; then
    printf '%s\n' JWT_API_RESTART_VERIFIED
  else
    sudo -n systemctl stop ledger-api >/dev/null 2>&1 || { printf '%s\n' JWT_API_STOP_FAILED; return 1; }
    printf '%s\n' JWT_API_RESTART_UNVERIFIED
    return 1
  fi
}
```

#### 本機登入與舊憑證驗證

可從主控台驗證登入。把 `API_PORT` 設為 API 埠。在同一個 Bash 終端機載入函式一次。保持命令追蹤關閉。用 `local_auth login` 驗證登入及本人資料，預期輸出 `200`。正式還原的 `local_auth observe` 只接受 401。得到 200 會輸出 `OLD_TOKEN_STILL_ACCEPTED` 並以失敗結束。§4.9 與 §5 用同一個資料庫驗證舊憑證。換密鑰前用 `local_auth before` 確認 200。換密鑰後用 `local_auth after` 重輸同一枚憑證。摘要相同才會送出請求。請只記錄回應碼或固定錯誤代號。需要放行匯入時，保留此終端機到 §4.8 第 3 步完成。不需放行時，驗證結束後就關閉。

```sh
unset local_auth_verified_sha
local_auth() {
  set +x +a
  local mode=${1-} status=''
  local +x identity='' secret='' digest=''
  case "$mode" in
    login) IFS= read -rs -p '登入識別值：' identity || identity='' ;;
    before) unset local_auth_verified_sha ;;
    after | observe) ;;
    *) printf '%s\n' AUTH_CHECK_FAILED; return 1 ;;
  esac
  if [ "$mode" = login ]; then
    printf '\n'
    if [ -n "$identity" ]; then IFS= read -rs -p '密碼：' secret || secret=''; fi
  else
    IFS= read -rs -p '舊憑證：' secret || secret=''
  fi
  printf '\n'
  if [ -z "$secret" ]; then printf '%s\n' AUTH_CHECK_FAILED; return 1; fi
  if [ "$mode" = before ] || [ "$mode" = after ]; then
    digest=$(printf '%s' "$secret" | sha256sum) || { printf '%s\n' AUTH_CHECK_FAILED; return 1; }
    digest=${digest%% *}
  fi
  if [ "$mode" = after ]; then
    if [ -z "${local_auth_verified_sha-}" ]; then printf '%s\n' AUTH_BASELINE_MISSING; return 1; fi
    if [ "$digest" != "$local_auth_verified_sha" ]; then printf '%s\n' AUTH_TOKEN_MISMATCH; return 1; fi
  fi

  status=$(printf '%s\0%s\0' "$identity" "$secret" | /opt/node/bin/node --input-type=module -e '
    try {
      const chunks = [];
      for await (const chunk of process.stdin) chunks.push(chunk);
      const [email, secret] = Buffer.concat(chunks).toString().split("\0");
      const [mode, port] = process.argv.slice(1);
      const base = `http://localhost:${Number(port)}/api`;
      const options = { redirect: "error", signal: AbortSignal.timeout(10000) };
      let token = secret;
      if (mode === "login") {
        const login = await fetch(`${base}/auth/login`, {
          ...options, method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ email, password: secret }),
        });
        if (!login.ok) throw new Error();
        token = (await login.json()).accessToken;
        if (typeof token !== "string" || !token) throw new Error();
      }
      const response = await fetch(`${base}/users/me`, {
        ...options, headers: { Authorization: `Bearer ${token}` },
      });
      await response.body?.cancel();
      console.log(response.status);
    } catch {
      console.error("AUTH_CHECK_FAILED");
      process.exitCode = 1;
    }
  ' "$mode" "$API_PORT") || return 1
  printf '%s\n' "$status"
  case "$mode:$status" in
    before:200) local_auth_verified_sha=$digest ;;
    login:200 | after:401 | observe:401) ;;
    observe:200) printf '%s\n' OLD_TOKEN_STILL_ACCEPTED; return 1 ;;
    *) return 1 ;;
  esac
}
```

#### 正式還原收尾

曾啟用匯入時，在上述檢查完成後依 §4.8 放行。正式還原確認通過後才清理還原檔，並在正式主機恢復備份。

正式新主機驗證通過後，以 `sudo systemctl enable ledger-api` 恢復開機自啟。曾在整機還原時停用開機自啟，也做這一步。

在新主機還原時，先依 production.md §1.7 掛載 NAS。若已從 NAS 取檔，仍依本手冊 §1.1 核對掛載與權限。通過後依 §1 安裝備份並完成首次備份。`rclone.conf` 從密碼管理器取回。依 production.md §1.8 啟用整機備份排程。再做 §1.9 中依賴備份排程的驗收。NAS 尚未備妥時，記錄「首次備份待完成」，備份狀態保持未恢復。

在原主機還原時，執行下列 `systemctl start` 恢復備份。成功執行首次備份的新主機也要核對備份狀態。

```sh
sudo rm -rf "$DIR"
sudo systemctl start ledger-backup.service  # 原主機適用
sudo -u postgres /usr/local/lib/ledger-backup/ledger-backup-status.sh
```

- 確認資料正確後，刪掉改名留著的舊資料庫：`sudo -u postgres dropdb "${DB}_broken"`。這個指令會永久刪除舊資料庫，執行前先確認名稱。
- 把這次還原記進 §6 的紀錄表。

### 4.7 空機演練（決策 394 (b)）

時機：上線前、每季、PostgreSQL 大版本升級後。

只用 Google Drive 上的備份、屋外的離線私鑰、密碼管理器、這份文件與 production.md。要驗收匯入時走 §4.9。

1. 依 §4.1 準備空機，先裝 `lib.sh`。停住 API 並建立還原目錄。依 production.md §7 隔離 VM，保持 NAS 未掛載，且不授權 Google Drive。
2. 由操作者依 §4.2 取得 Google Drive 備份。依 §4.3 至 §4.5 校驗備份、還原資料庫與核對版本。
3. 依 §4.6 載入核對函式，執行 `jwt_secret_check before`。看到 `JWT_BASELINE_SAVED` 才能更換測試密鑰。只用 §5 第 1 步的指令產生密鑰。用第 2 步的方法編輯測試設定。若備份曾啟用匯入，改用 §4.8 第 1、2 步同次換值並初始化磁碟。演練不更新正式密碼管理器副本。
4. 在同一個終端機執行 `restart_api_after_jwt_rotation`。看到 `JWT_SECRET_CHANGED` 和 `JWT_API_RESTART_VERIFIED` 才繼續。用 `local_auth login` 驗證登入。若用舊憑證觀察，得到 200 就停止演練，得到 401 只供參考。保持隔離。匯入與正式備份維持停用。
5. 驗證通過後清理還原檔與演練環境。

- 記下 2 個時刻：開始下載備份、API 驗證通過。差距就是實際的還原時間。
- 還原時間超過 1 小時，或超過 spec §0 第 4 條的 RTO 時，回報開發者修正 RTO 或程序（決策 394 (d)）。
- 文件缺步驟或寫錯時，先修文件再繼續。

### 4.8 換暫存世代及放行（僅在曾啟用匯入後適用）

在同一個 Bash 終端機載入以下函式。兩個設定各寫一行 `名稱=值`。值不加引號、不含空白。函式會拒絕重複設定、非絕對路徑、無效世代及未掛載的路徑。

```sh
read_staging_settings() {
  REL="$(readlink -f /opt/ledger/current)" &&
  root="$(sudo /usr/bin/sed -n '/^[[:space:]]*IMPORT_STAGING_ROOT[[:space:]]*=/p' /etc/ledger/api.env)" &&
  generation="$(sudo /usr/bin/sed -n '/^[[:space:]]*IMPORT_STAGING_GENERATION[[:space:]]*=/p' /etc/ledger/api.env)" ||
    return 1
  case "$root" in IMPORT_STAGING_ROOT=/*) ;; *) return 1 ;; esac
  case "$generation" in IMPORT_STAGING_GENERATION=?*) ;; *) return 1 ;; esac
  root=${root#IMPORT_STAGING_ROOT=}
  generation=${generation#IMPORT_STAGING_GENERATION=}
  case "$root" in *[[:space:]\'\"\\]*) return 1 ;; esac
  case "$generation" in *$'\n'*) return 1 ;; esac
  printf '%s\n' "$generation" | LC_ALL=C grep -Eq '^[A-Za-z0-9_-]{1,128}$' &&
    mountpoint -q -- "$root"
}

release_staging() {
  sudo /usr/bin/env -i IMPORT_STAGING_ROOT="$root" IMPORT_STAGING_GENERATION="$generation" \
    /opt/node/bin/node "$REL/apps/api/dist/imports/import-release.mjs" --confirm-no-restore-or-restore-complete
}
```

1. 保持 API 停止。確認已依所屬路線執行 `jwt_secret_check before` 並看到 `JWT_BASELINE_SAVED`。只用 §5 第 1 步的指令產生新的 `JWT_SECRET`。另用 `openssl rand -hex 32` 產生新世代。同一次編輯寫入 `JWT_SECRET` 與 `IMPORT_STAGING_GENERATION`，並保留 `IMPORT_ENABLED=false`。演練只改測試設定。除 §4.9 的舊磁碟拒絕檢查外，換值前卸下舊磁碟。
2. 初始化前，依 production.md §9.1 掛載專用空白磁碟並設定擁有者與權限。確認裝置識別值與備份排除設定。正式新主機若還沒有 nginx，先依 production.md §6.4 安裝套件。依 production.md §9.1 套用 API 與 nginx 服務範本，包含 nginx 的服務附加設定。無 Web 的隔離演練只裝 API 服務範本，並記錄 nginx 未驗證。執行 `systemctl daemon-reload`。依同節套用全主機核心傾印範本，並執行 `sudo sysctl --system`。保持 API 停止。載入上述函式後執行下列指令。已有標記或暫存內容時，初始化會拒絕。初始化成功後才啟動 API。

   ```sh
   read_staging_settings &&
     sudo -u ledger /usr/bin/env -i IMPORT_STAGING_ROOT="$root" IMPORT_STAGING_GENERATION="$generation" \
       /opt/node/bin/node "$REL/apps/api/dist/imports/import-staging-init.mjs"
   ```

3. 完成 §4.6 的正式檢查或 §4.9 的換密鑰檢查後，先核對防護。正式還原或有 Web 的演練把 `RESTORE_WEB_MODE` 設為 `web`。無 Web 的隔離演練設為 `no-web`。有任何防護不符就停止，保持 `IMPORT_ENABLED=false`。全部符合才編輯設定，把 `IMPORT_ENABLED` 設為 `true`。在保留舊摘要的終端機重新核對密鑰與重啟時間。通過後才以 root 放行。放行只對本次開機有效。

   ```sh
   check_import_protection() {
     test "$(/usr/sbin/sysctl -n kernel.core_pattern)" = /dev/null &&
       test "$(systemctl show --property=MemorySwapMax --value ledger-api)" = 0 || return 1
     case "$1" in
       web) systemctl is-active --quiet nginx &&
         test "$(systemctl show --property=MemorySwapMax --value nginx)" = 0 ;;
       no-web) printf '%s\n' NGINX_UNVERIFIED ;;
       *) return 1 ;;
     esac
   }
   check_import_protection "$RESTORE_WEB_MODE" &&
     sudoedit /etc/ledger/api.env && restart_api_after_jwt_rotation &&
     read_staging_settings && release_staging
   ```

新的暫存世代要等到下一個台灣日期才開放辨識。還原當天保持辨識停用。

**檢查完成後清理舊磁碟。** 先保持舊磁碟隔離。以唯讀方式核對裝置、世代、檔案及資料庫內容，確認只含可清除的暫存資料。原檔、預覽及工作副本從各自的上傳時間起算 24 小時。未確認草稿從原建立時間起算 30 天。到期當天清除，還原不重新計時。清除前核對裝置與副本。獲准後從虛擬化平台刪除指定舊磁碟、快照及副本，並記錄範圍與結果。

### 4.9 匯入隔離演練（僅在曾啟用匯入後適用）

兩條路線都保留備份版本的測試設定與一枚仍有效的舊憑證。事先備妥相同版本的發布目錄與安裝資材。兩台 VM 都維持隔離。正式備份服務與排程保持停用。

先依各路線完成還原。換密鑰前只在隔離主控台手動啟動 API，取得舊憑證的 200。只在這個階段使用下列指令。往後的憑證核對沿用同一個還原資料庫。

```sh
sudo systemctl start ledger-api && systemctl is-active ledger-api
```

#### 整機還原

第 10 天與第 31 天都要先核對第 10 天整機備份的 SHA-256。將 `WHOLE_BACKUP` 設為整機備份檔。將 `DAY10_WHOLE_SHA256` 設為第 10 天備份時記下的摘要。以下核對失敗或摘要不符就停止，不能開始還原。

```sh
actual=$(sha256sum < "$WHOLE_BACKUP") && test "${actual%% *}" = "$DAY10_WHOLE_SHA256"
```

1. 建立新的 VM 編號。第一次開機前先斷網，並卸下舊暫存磁碟副本。按下節用唯讀方式掃描還原的系統碟及掛載目錄。兩個目標都要通過。
2. 掃描通過後，在離線環境以可寫方式掛載還原的系統碟。把 `OS_ROOT` 設為還原系統的根目錄。用 `sudo systemctl --root="$OS_ROOT" disable ledger-api` 停用開機自啟。用 `systemctl --root` 查 `is-enabled`，確認為 `disabled`。卸載系統碟後從主控台進入救援模式（`systemd.unit=rescue.target`）。只手動啟動 PostgreSQL。在 VM 內依 §4.1 建立還原目錄。用下方的離線介質送入驗收資料。對整機帶回的原資料庫做 `scan-db` 與 `compare`。兩項都要通過才可啟動 API。
3. 接上並掛載舊暫存磁碟副本。保留舊設定的 `IMPORT_ENABLED=true` 與舊世代。依本節的指令手動啟動 API。確認開機後未放行時匯入仍關閉。確認未到期的舊內容沒有變動。依 §4.6 載入兩組核對函式。用 `local_auth before` 確認先得 200，再停止 API。保留同一個終端機供 §4.8 與換密鑰後核對。
4. 執行 `jwt_secret_check before`，確認看到 `JWT_BASELINE_SAVED`。依 §4.8 第 1 步換密鑰與世代，暫時保留舊磁碟副本的掛載。完成下方的舊磁碟拒絕檢查後卸載副本。依 §4.8 第 2 步初始化空白磁碟。做下方的換密鑰與重送檢查。新磁碟須用同一個 `release_staging` 函式成功放行，才能確認拒絕只發生在舊磁碟。

#### 資料庫還原

1. 依 §4.1 準備隔離空機，安裝 `lib.sh` 並建立還原目錄。由操作者取主機本機保存的測試副本。用 §4.2「把工作副本放入還原目錄」的步驟放入 4 個檔。此路線的來源是主機本機專用目錄。
2. 依 §4.3 至 §4.5 校驗備份、還原並核對版本。按下節做 `scan-db` 與 `compare`。兩項通過後才依本節手動啟動 API。保持匯入停用。依 §4.6 載入兩組核對函式。用 `local_auth before` 確認先得 200，再停止 API。保留同一個終端機供 §4.8 與換密鑰後核對。
3. 執行 `jwt_secret_check before`，確認看到 `JWT_BASELINE_SAVED`。依 §4.8 第 1、2 步換密鑰、換世代並初始化空白磁碟。做下方的換密鑰與重送檢查。舊磁碟拒絕檢查只適用整機還原。

#### 舊磁碟拒絕檢查

保持 API 停止及匯入停用。載入 §4.8 的兩個函式。

把 `OLD_STAGING_DEVICE` 設為副本在 VM 內的裝置路徑。先用虛擬化平台的磁碟識別值確認這是舊磁碟副本。把 `OLD_STAGING_GENERATION` 設為備份時記下的舊世代。以下區塊須一次執行。舊磁碟必須先通過程式的完整唯讀檢查，才會用新世代嘗試放行。

```sh
(
  if ! {
    read_staging_settings &&
      test -n "$OLD_STAGING_DEVICE" &&
      test "$(findmnt -n -o SOURCE --mountpoint "$root")" = "$OLD_STAGING_DEVICE" &&
      test -n "$OLD_STAGING_GENERATION" && test "$OLD_STAGING_GENERATION" != "$generation" &&
      sudo /usr/bin/env -i /opt/node/bin/node --input-type=commonjs -e '
        const [modulePath, root, generation] = process.argv.slice(1);
        require(modulePath).readStagingDisk({ root, generation });
      ' "$REL/apps/api/dist/imports/import-staging-disk.js" "$root" "$OLD_STAGING_GENERATION"
  } >/dev/null 2>&1; then
    printf '%s\n' OLD_STAGING_CHECK_FAILED
    exit 1
  fi
  result=0
  output=$(release_staging 2>&1) || result=$?
  if [ "$result" -eq 1 ] && [ "$output" = IMPORT_RELEASE_REFUSED ]; then
    printf '%s\n' IMPORT_RELEASE_REFUSED
  else
    if [ "$result" -eq 0 ]; then
      sudo /usr/bin/env -i /opt/node/bin/node "$REL/apps/api/dist/imports/import-release.mjs" --revoke >/dev/null 2>&1 ||
        { printf '%s\n' IMPORT_REVOKE_FAILED; exit 1; }
    fi
    printf '%s\n' OLD_STAGING_TEST_FAILED
    exit 1
  fi
)
```

只有輸出 `IMPORT_RELEASE_REFUSED` 且區塊結束碼為 0 才通過。任何其他結果都要停止演練。若誤放行，區塊會先撤銷許可。通過後才卸下舊磁碟。放行新磁碟前，確認同一掛載點改由新磁碟提供。

#### 兩條路線共用的換密鑰與重送檢查

1. 在原本驗得 200 的終端機執行 `restart_api_after_jwt_rotation`。看到 `JWT_SECRET_CHANGED` 和 `JWT_API_RESTART_VERIFIED` 才繼續。在同一個還原資料庫用 `local_auth after` 核對同一枚舊憑證，必須得 401。若無法先驗得 200，舊憑證這一項列為未驗證。
2. 依 §4.8 第 3 步放行新世代，再重新登入。用 T16b 起提供的本機驗收程式執行後續檢查。確認舊草稿與舊審核版本遭拒。重送備份前已完成的確認，交易筆數不得增加。驗證新增、編輯與撤銷都正常。本機驗收程式目前還未提供。缺少程式時，將本步記為未驗證，整次演練不算通過。
3. 第 10 天只清理還原環境與工作副本。保留原始備份副本、`.sha256`、逐列清單、標記檔與校驗資料，供第 31 天用同一份資料重跑。第 31 天驗收完成後，按驗收清單清理留存資料。舊磁碟副本依 §4.8 核對清理範圍及期限。

#### 掃描工具與逐列清單

使用發布目錄內的 `ops/import-restore/check.mjs`。工具需要 Node 24。資料庫檢查使用 `psql`。系統日誌使用 `journalctl`，其他壓縮格式使用對應的系統工具。

工具的檢查範圍有以下限制。

- Brotli 沒有檔頭特徵，須以 `.br` 檔案掃描。若透過標準輸入傳入，先解壓。
- tar 一律回報未證明。先完整解開所有成員，再掃描解開的內容。工具仍會比對原始位元組中的標記。
- 工具會把認不得的壓縮格式當成一般內容。操作者須先列出掃描範圍內的壓縮檔。把工具認不得的格式解開再掃。
- gzip 只接受 1 個成員。zstd 串流不會辨識後續 frame 的個別檔頭。已知含多個 frame 或來源無法確認時，先逐一解開再掃描，直接掃描的 `PASS` 不列為證據。
- 文字標記比對原文及 JSON 文字，也涵蓋非 ASCII 字元全部寫成 `\u` 的 JSON。只跳脫部分字元，或連英文字母也用 `\u` 跳脫的寫法，超出檢查範圍。
- `compare` 不比對 PostgreSQL 陣列的起始索引。
- `scan-db` 不展開二進位欄位內的壓縮資料。目前資料庫沒有這種欄位。

1. 在操作者電腦以虛構樣本建立標記清單及校驗資料。每份原檔與每張解碼後的 PNG 各加一次 `--file`。每個標記文字檔各加一次 `--text`，用至少 24 位元組的獨特文字。標記清單保存整檔與片段摘要。`controls.bin` 含每個 `--file` 的完整副本及各種校驗片段。原始檔只留在受控的操作者電腦。`LOW_VARIATION` 表示至少有一個區塊或編碼找不到可辨識片段。換用能覆蓋該階段的虛構樣本後重建清單。

   ```sh
   umask 077
   node ops/import-restore/check.mjs fingerprint controls.bin \
     --file upload.pdf --file decoded-1.png --text marker.txt > markers.txt
   ```

2. 掃描端從標準輸入依序接收 `markers.txt` 和 `controls.bin`。可在隔離網路內用 `cat markers.txt controls.bin | ssh -T …` 傳入。斷網時用下方的唯讀介質。標記不得落地在掃描端的可寫磁碟，也不得放進引數或環境變數。工具先找回校驗資料中的每個標記，再開始掃描。若另外串接掃描內容，使用 `scan - --expect-bytes <長度>`。長度只計掃描內容，用來源的已知長度查出串流中斷。
3. 整機還原輸入 `scan <唯讀裝置或映像> <唯讀掛載目錄>`。兩個目標都要掃。原始裝置包含未配置區塊及交換空間。掛載目錄可檢查輪替日誌。連結到卷外的目標要另列入範圍。把 tar 及多成員 gzip 完整解開後再掃。對 `UNPROVEN`，用原因代號縮小範圍。操作者可用 `find` 私下列出候選檔案，再以相同標記分批掃描。對 `NESTED_FORMAT` 或 `UNSUPPORTED_FORMAT`，在隔離工作目錄逐層解開容器。依容器清單核對成員，並掃描解開的備份與衍生副本。解開的內容無法確認完整時，該項仍列未證明。結果只記代號與計數。
4. 用 `scan-db "$DB"` 查還原資料庫。發布目錄只開放 root 與 `ledger` 群組。演練時由 root 將下列程式複製到受保護的還原目錄。以本機 `postgres` 帳號執行，讓同一個帳號讀到程式並查所有資料列。工具會檢查非系統結構中的資料表、具體化檢視及序列。外部資料表或讀取失敗會回報未證明。

   ```sh
   REL="$(readlink -f /opt/ledger/current)"
   sudo install -d -o postgres -g postgres -m 700 "$DIR/import-restore"
   sudo install -o postgres -g postgres -m 400 \
     "$REL"/ops/import-restore/{check,database,markers,sources}.mjs "$DIR/import-restore/"
   # 由操作者端把標記資料串流送入此指令的標準輸入
   sudo -u postgres /opt/node/bin/node "$DIR/import-restore/check.mjs" scan-db "$DB"
   ```

5. 在隔離驗收環境建立備份時，暫停所有正式資料的寫入。從備份開始到產生清單完成都維持停止。兩份備份和清單核對為同一時點。把清單與對應備份一起保管。在還原端比較後依驗收清單清除副本。

   ```sh
   # 備份時，在相同權限的來源演練環境執行
   sudo -u postgres /opt/node/bin/node "$DIR/import-restore/check.mjs" manifest "$DB" > official.manifest
   # 還原後，有隔離網路時把對應清單放進受保護的還原目錄。
   # 使用唯讀介質時，將下行的來源改成 "$MEDIA/official.manifest"。
   sudo install -o postgres -g postgres -m 400 official.manifest "$DIR/official.manifest"
   sudo -u postgres /opt/node/bin/node "$DIR/import-restore/check.mjs" compare "$DB" "$DIR/official.manifest"
   ```

#### 離線傳送標記與逐列清單

在操作者電腦建立一次性的唯讀光碟映像。從第 5 步取得對應的逐列清單。把標記與校驗資料串成一個檔案。逐列清單另作一個檔案。兩個檔各自記下位元組數及 SHA-256，供另一端核對。下列指令使用已裝有 `xorriso` 的操作者端。`VERIFY_ISO` 指向專用目錄中的新映像檔。

```sh
umask 077
cat markers.txt controls.bin > markers.bin &&
  wc -c < markers.bin && sha256sum < markers.bin &&
  wc -c < official.manifest && sha256sum < official.manifest &&
  xorriso -as mkisofs -R -o "$VERIFY_ISO" -graft-points \
    markers.bin=markers.bin official.manifest=official.manifest
```

從虛擬化主機把映像接為唯讀 CD-ROM。掃磁碟前，把它接到離線檢查環境。掃資料庫時，改接到救援模式中的還原 VM。用主控台確認裝置對應，將 `VERIFY_DEVICE` 設為光碟裝置。掛載點必須在被掃描目錄之外。

```sh
MEDIA=/mnt/ledger-verify
sudo install -d -m 700 "$MEDIA" &&
  sudo mount -t iso9660 -o ro,nodev,nosuid,noexec "$VERIFY_DEVICE" "$MEDIA" &&
  sudo stat -c '%s' "$MEDIA/markers.bin" "$MEDIA/official.manifest" &&
  sudo sh -c 'sha256sum < "$1/markers.bin" && sha256sum < "$1/official.manifest"' _ "$MEDIA"
```

兩個檔的長度及摘要要和操作者端各自相符。掃系統碟時，讓可信的離線檢查環境提供 `NODE_BIN` 與 `RESTORE_TOOL`。分別指定 Node 及這次驗收版本的 `check.mjs`。用 `SYSTEM_DISK` 與 `SYSTEM_MOUNT` 指定唯讀裝置或映像與掛載目錄。

```sh
set -o pipefail
sudo cat "$MEDIA/markers.bin" |
  sudo "$NODE_BIN" "$RESTORE_TOOL" scan "$SYSTEM_DISK" "$SYSTEM_MOUNT"
```

在還原 VM 內先按第 4 步安裝工具。用下列管線取代第 4 步的最後一行。`cat` 讀完檔案就會關閉管線，交付完整輸入。管線失敗或工具校驗失敗都要停止。逐列清單另按第 5 步安裝及比對。

```sh
set -o pipefail
sudo cat "$MEDIA/markers.bin" |
  sudo -u postgres /opt/node/bin/node "$DIR/import-restore/check.mjs" scan-db "$DB"
```

每次完成讀取後執行 `sudo umount "$MEDIA"`。在虛擬化主機退出光碟。最後刪除本次光碟映像及臨時的 `markers.bin`。第 31 天仍用保留的原始資料重建。光碟建立、掛載與救援環境的可用性由 T16b 起的主機演練驗證。

| 結果碼 | 輸出                                 | 判讀                               |
| ------ | ------------------------------------ | ---------------------------------- |
| 0      | `PASS`                               | 掃描範圍無標記，或正式資料逐列相同 |
| 1      | `RESIDUE` 或 `DIFFERENCE`            | 有殘留或資料差異                   |
| 2      | `UNPROVEN`                           | 至少一處無法確認，可能也找到殘留   |
| 3      | `INVALID_SELF_CHECK` 或 `TOOL_ERROR` | 校驗失敗或工具無法完成             |

比對須為 `PASS`。若掛載目錄含工具未支援的封存檔，保留第一次的 `UNPROVEN`。逐項記錄原掃描範圍、各封存檔的解開範圍及補掃結果。只有全部範圍都補齊，且無殘留或未證明的項目，整次演練才通過。掃描驗收只用虛構資料。各階段的測試檔與第 10、31 天的驗收範圍見 [匯入中心備份還原驗收方案](../../tasks/phase-4d-transaction-import-restore.md)。

## 5. 更換 `JWT_SECRET`

`JWT_SECRET` 是 API 簽登入憑證用的密鑰。換掉後所有已發出的憑證都失效，每個人要重新登入 1 次。除了還原，懷疑密鑰外洩時也照這一節做。

依 §4.6 載入兩組核對函式。執行 `jwt_secret_check before`。看到 `JWT_BASELINE_SAVED` 才能更換密鑰。保留同一個終端機。舊憑證的前後核對沿用同一個資料庫。更換前用 `local_auth before` 驗得 200，換密鑰後的 401 才能記為舊憑證失效的證據。

1. 產生新值。新值照 [SEC-6](../specs/security-baseline.md)：隨機產生、至少 256 bits、不沿用任何舊值。指令會把新值印在畫面上，複製後清掉終端機的畫面：

   ```sh
   openssl rand -base64 48
   ```

2. 編輯設定檔，只換 `JWT_SECRET=` 那一行。值不加引號：

   ```sh
   sudoedit /etc/ledger/api.env
   sudo stat -c '%U %a' /etc/ledger/api.env   # 要是 ledger 600
   ```

3. 在原本的終端機執行下列指令。必須看到 `JWT_SECRET_CHANGED` 和 `JWT_API_RESTART_VERIFIED`。

   ```sh
   restart_api_after_jwt_rotation
   ```

4. 若換密鑰前已用 §4.6 的 `local_auth before` 在同一終端機驗得 200，用 `local_auth after` 驗證舊憑證回 401。若無先前的 200，記錄無法驗證。
5. 更新密碼管理器裡的 `api.env` 副本。

不要把新值貼進聊天、issue、PR 或 commit。

## 6. 演練與還原紀錄

每月自動演練的結果在狀態指令與日誌裡，不用記在這裡。這張表記空機演練與真的還原（決策 394 (c)）。不寫內網位址、主機名、帳號名。

| 日期 | 類型 | 哪一份備份 | 從取得備份到 API 可用 | 文件修正 | 結果 |
| ---- | ---- | ---------- | --------------------- | -------- | ---- |
