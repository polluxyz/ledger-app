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
sudo findmnt -T /srv/backup/ledger
sudo -u postgres stat -f -c %T /srv/backup/ledger
sudo -u postgres sh -c 'p=$(mktemp /srv/backup/ledger/.write-test.XXXXXX) && rm -- "$p" && echo 可寫'
sudo -u ledger ls -A /srv/backup/ledger; echo "ledger=$?"
ls -A /srv/backup/ledger; echo "admin=$?"
```

預期：

- `/srv/backup` 是 `root:postgres 750`。
- `findmnt` 的 FSTYPE 是 `nfs` 或 `nfs4`；`stat -f` 印 `nfs`；接著印「可寫」。
- `ledger=2` 和 `admin=2`，都印「Permission denied」。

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
   ssh -L 53682:127.0.0.1:53682 <開發者帳號>@<VM 位址>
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
   sudo -u postgres rclone mkdir --config /var/lib/ledger-backup/rclone.conf <遠端名稱>:<資料夾>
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

下面的指令用這些變數，先在終端機設好：

```sh
B=<備份名稱>          # 例如 ledger-20270101T173000Z
DIR=/var/tmp/ledger-restore
DB=<資料庫>
ROLE=<角色>
```

### 4.1 準備主機（第 1 步）

- VM 還在、只有資料庫壞掉：主機已經準備好，直接到 §4.2。
- VM 壞掉或屋子損毀：照 production.md §7 從零重建，做到 §2.4（API 環境設定）為止，先不建資料庫。另外照 §1.2 裝 rclone 與 age 1.4.0。`api.env` 的內容從密碼管理器取。

停掉 API，還原期間不能有人寫入：

```sh
sudo systemctl stop ledger-api
sudo install -d -o postgres -g postgres -m 700 "$DIR"
```

### 4.2 取得備份（第 2 步）

**VM 壞掉、NAS 還在**：從 NAS 複製。先看有哪幾份：

```sh
sudo -u postgres ls /srv/backup/ledger
sudo -u postgres cp /srv/backup/ledger/"$B".dump /srv/backup/ledger/"$B".globals.sql /srv/backup/ledger/"$B".meta /srv/backup/ledger/"$B".sha256 "$DIR"/
```

**屋子損毀**：從 Google Drive 取。私鑰不放到 VM 上，所以在開發者電腦下載與解密：

1. 在電腦的瀏覽器開 Google Drive，從備份資料夾下載同一份備份的 4 個 `.age` 檔。
2. 確認電腦的 `age --version` 是 `v1.4.0` 以上，舊版解不開後量子金鑰加密的檔。從密碼管理器或離線副本取出私鑰，存成 `ledger-backup-key.txt`。
3. 4 個檔各解密 1 次：

   ```sh
   age --decrypt -i ledger-backup-key.txt -o <備份名稱>.dump <備份名稱>.dump.age
   age --decrypt -i ledger-backup-key.txt -o <備份名稱>.globals.sql <備份名稱>.globals.sql.age
   age --decrypt -i ledger-backup-key.txt -o <備份名稱>.meta <備份名稱>.meta.age
   age --decrypt -i ledger-backup-key.txt -o <備份名稱>.sha256 <備份名稱>.sha256.age
   ```

4. 用 `scp` 把解密後的 4 個檔複製到 VM 上開發者的家目錄，再搬進 `$DIR`：

   ```sh
   sudo install -o postgres -g postgres -m 600 ~/"$B".dump ~/"$B".globals.sql ~/"$B".meta ~/"$B".sha256 "$DIR"/
   rm ~/"$B".dump ~/"$B".globals.sql ~/"$B".meta ~/"$B".sha256
   ```

5. 刪掉電腦上的 `ledger-backup-key.txt` 與解密後的檔。

### 4.3 比對 SHA-256（第 3 步）

```sh
sudo -u postgres bash -c 'cd "$1" && sha256sum --check --strict "$2.sha256"' _ "$DIR" "$B"
```

3 行都要是 `OK`。有任何 1 行不是 `OK`，就回 §4.2 換前一份備份，不要用這一份。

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

2. 讓「目前版本」連結指向同一個 commit 的發布目錄。目錄名的結尾是短 commit：

   ```sh
   ls /opt/ledger/releases
   readlink -f /opt/ledger/current
   ```

   沒有這個 commit 的發布目錄時，照 production.md §2.3 用 `app_commit` 的值建置，再照 §3.3 第 4 步切換連結。

3. 確認沒有待執行的 migration：

   ```sh
   REL="$(readlink -f /opt/ledger/current)"
   sudo -u ledger env PATH=/opt/node/bin:/usr/bin:/bin bash -c 'set -a && . /etc/ledger/api.env && set +a && cd "$1" && node_modules/.bin/prisma migrate status' _ "$REL/apps/api"
   ```

   要印 `Database schema is up to date!`。有待執行的項目代表發布目錄比備份新。這時先確認要不要升級，要升級就照 production.md §3.3 跑 `migrate deploy`。

### 4.6 更換 `JWT_SECRET`，啟動並驗證（第 6、7 步）

**開放使用前一定要換 `JWT_SECRET`**，做法見 §5。理由：還原把登入紀錄帶回備份的時間點。備份之後才登出的憑證，在還原後的資料庫裡又變回「沒有登出」，可以再拿來用。換掉 `JWT_SECRET` 後，所有舊憑證都驗不過。

換完後啟動並驗證：

```sh
sudo systemctl start ledger-api
systemctl is-active ledger-api
```

1. 登入：用任 1 個帳號從網頁登入成功。每個人都要重新登入 1 次。
2. 新增 1 筆交易，再刪掉。
3. 舊憑證得 401。用還原前留在瀏覽器或 App 的憑證測，沒有的話用任意字串代替：

   ```sh
   curl -s -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer <舊憑證>" http://127.0.0.1:3000/api/users/me
   ```

收尾：

```sh
sudo rm -rf "$DIR"
sudo systemctl start ledger-backup.service
sudo -u postgres /usr/local/lib/ledger-backup/ledger-backup-status.sh
```

- 確認資料正確後，刪掉改名留著的舊資料庫：`sudo -u postgres dropdb "${DB}_broken"`。這個指令會永久刪除舊資料庫，執行前先確認名稱。
- 在新主機還原時，照 §1 重新安裝備份。`rclone.conf` 從密碼管理器取回，不用重新授權。
- 把這次還原記進 §6 的紀錄表。

### 4.7 空機演練（決策 394 (b)）

時機：上線前、每季、PostgreSQL 大版本升級後。

- 只用 Google Drive 上的備份、屋外的離線私鑰、密碼管理器、這份文件與 production.md。
- 在全新的 VM 上做。演練用 VM 的隔離規定見 production.md §7：不掛正式的 NAS、不啟用排程、不授權 Google Drive、演練完刪掉。
- 記下 2 個時刻：開始下載備份、API 驗證通過。差距就是實際的還原時間。
- 還原時間超過 1 小時，或超過 spec §0 第 4 條的 RTO 時，回報開發者修正 RTO 或程序（決策 394 (d)）。
- 文件缺步驟或寫錯時，先修文件再繼續。

## 5. 更換 `JWT_SECRET`

`JWT_SECRET` 是 API 簽登入憑證用的密鑰。換掉後所有已發出的憑證都失效，每個人要重新登入 1 次。除了還原，懷疑密鑰外洩時也照這一節做。

1. 產生新值並存進密碼管理器。新值照 [SEC-6](../specs/security-baseline.md)：隨機產生、至少 256 bits、不沿用任何舊值。指令會把新值印在畫面上，複製後清掉終端機的畫面：

   ```sh
   openssl rand -base64 48
   ```

2. 編輯設定檔，只換 `JWT_SECRET=` 那一行。值不加引號：

   ```sh
   sudoedit /etc/ledger/api.env
   sudo stat -c '%U %a' /etc/ledger/api.env   # 要是 ledger 600
   ```

3. 重啟 API 並確認：

   ```sh
   sudo systemctl restart ledger-api
   systemctl is-active ledger-api
   ```

4. 用舊憑證打 `GET /api/users/me`，要得 401（§4.6 的 `curl`）。
5. 更新密碼管理器裡的 `api.env` 副本。

不要把新值貼進聊天、issue、PR 或 commit。

## 6. 演練與還原紀錄

每月自動演練的結果在狀態指令與日誌裡，不用記在這裡。這張表記空機演練與真的還原（決策 394 (c)）。不寫內網位址、主機名、帳號名。

| 日期 | 類型 | 哪一份備份 | 從取得備份到 API 可用 | 文件修正 | 結果 |
| ---- | ---- | ---------- | --------------------- | -------- | ---- |
