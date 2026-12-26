# 匯入辨識服務手冊

本手冊供 Debian 13 上的 T15e 安裝與驗收使用。先取得主機操作核可。T15d 的真實呼叫次數須另行核可。正式開放與開機後的匯入放行依[正式環境手冊](production.md#9-交易匯入的磁碟與開機放行)辦理。

## 服務與連線

| 連線檔                                          | 可由哪個服務帳號發起連線   | 用途                         |
| ----------------------------------------------- | -------------------------- | ---------------------------- |
| `/run/ledger-import-recognizer/recognizer.sock` | `ledger`                   | API 交付待辨識資料           |
| `/run/ledger-upload-gate/control.sock`          | `ledger`                   | API 開立及撤銷上傳額度       |
| `/run/ledger-upload-gate/data.sock`             | `ledger-import-recognizer` | 辨識服務交給限制程式轉送密文 |

systemd 建立連線檔。每個連線檔為 `0600`。上層目錄為 `root:root`、`0711`。服務帳號只可穿越目錄，不能在裡面建立或替換連線檔。Linux 連到檔案型 Unix socket 需要該檔案的寫入權。兩個服務的 `/run` 都換成各自的唯讀空掛載。辨識服務只掛入資料連線檔及 systemd 提供的憑證。每個辨識實例啟動時重新掛入當時的資料端。限制程式從 systemd 取得 `control`、`data` 共 2 個 fd（檔案描述符，程序使用的連線編號）。它不需要看見主機上的連線檔。依據見 [Debian 13 systemd.socket(5)](https://manpages.debian.org/trixie/systemd/systemd.socket.5.en.html) 和 [Linux unix(7)](https://man7.org/linux/man-pages/man7/unix.7.html)。

辨識服務有獨立網路空間。模型程式的本機代理使用該空間自己的迴路介面。代理經檔案型 Unix socket 連到限制程式的資料端。辨識服務無法使用主機的 IP 網路。防火牆另依帳號阻擋辨識服務的 IPv4 與 IPv6 封包。限制程式只接受 `CONNECT api.anthropic.com:443`，並只連該名稱查得且通過外部位址檢查的 IP。它轉送密文，無法檢查密文內的 TLS 主機名稱。防火牆另限制限制程式的 DNS 與外部 TCP 443。依據見 [Debian 13 systemd.exec(5)](https://manpages.debian.org/trixie/systemd/systemd.exec.5.en.html) 和 [Debian 13 nftables(8)](https://manpages.debian.org/trixie/nftables/nftables.8.en.html)。

## 安裝

### 服務帳號

在首次載入防火牆前建立帳號。已存在的帳號以 `getent passwd` 確認。使用固定、各自獨立的系統帳號，且禁止登入。

1. 建立辨識帳號。

   ```bash
   sudo useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin ledger-import-recognizer
   ```

2. 建立上傳量限制帳號。

   ```bash
   sudo useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin ledger-upload-gate
   ```

### 防火牆與檔案

在核可的發布目錄執行下列指令。辨識的 API 設定先維持停用。主機須已執行正式手冊的核心傾印與交換空間設定。先完成[發布檔權限](production.md#匯入服務的發布檔權限)及[暫存磁碟準備](production.md#91-首次準備)。日後新增或切換暫存磁碟時，先停用辨識及限制程式。服務重新啟動後，再檢查新掛載的磁碟仍不可讀。

1. 以 `sudo nft list ruleset` 盤點目前的防火牆規則。

   範本的 `flush ruleset` 會移除檔案中沒有重建的規則。既有主機載入前先確認要保留的表、轉送及其他規則。

2. 在現有 `/etc/nftables.conf` 合併新版範本的 4 組位址清單、輸出規則及 `upload_gate_output` 鏈。

   只填核可的解析器。未使用的位址清單留空，至少有一個解析器才能啟用辨識。盤點內部使用的可公開路由網段，包含 VPN 路由及主機內部服務。將這些網段填入 `upload_internal_v4` 與 `upload_internal_v6`。保留現有入站與 SSH 設定。帳號規則放在任何全域迴路或既有連線放行規則之前。

3. 用 `getent passwd ledger-import-recognizer ledger-upload-gate` 核對 2 個帳號。輸出鏈以 `meta skuid` 比對帳號，`inet` 涵蓋 IPv4 與 IPv6。指定 DNS 的兩種 53 埠規則要先於保留位址封鎖。[Debian 13 nftables(8)](https://manpages.debian.org/trixie/nftables/nftables.8.en.html)

4. 依[防火牆維護](#防火牆維護)的順序停接、核對並載入規則。首次安裝保持停接，等檔案與單元都裝好再啟動。

5. 建立限制程式的設定目錄。

   ```bash
   sudo install -d -o root -g root -m 0755 /etc/ledger-upload-gate
   ```

6. 安裝專用的 DNS 範本。

   ```bash
   sudo install -o root -g root -m 0644 ops/deploy/ledger-upload-gate-resolv.conf.example /etc/ledger-upload-gate/resolv.conf
   ```

7. 填寫 `/etc/ledger-upload-gate/resolv.conf`。

   每個 `nameserver` 使用同一份防火牆解析器清單的 1 個位址。`BindReadOnlyPaths` 可以掛到 `/etc/resolv.conf` 指向的一般檔案。已在 Debian 13 WSL 驗證指向 `/run` 之外的情況。使用 `readlink -f /etc/resolv.conf` 盤點目標。若連結指向 `/run` 內或目標不存在，保持辨識停用，先在相同掛載限制下核對服務內的設定檔。若該配置無法掛載，可改用主機上的一般檔案，或由協調者核可指向 `/run` 之外的一般檔案。不要在操作中直接覆寫主機的解析設定。

8. 安裝專用的名稱查詢規則。

   ```bash
   sudo install -o root -g root -m 0644 ops/deploy/ledger-upload-gate-nsswitch.conf.example /etc/ledger-upload-gate/nsswitch.conf
   ```

   限制程式使用這兩份檔案查詢 DNS。若採用本機的 DNS 解析器，先確認該解析器只提供核可的查詢服務。

9. 盤點 `/run` 之外的主機連線檔。

   ```bash
   sudo ss -H -xlp
   ```

   對每個檔案型監聽端使用 `sudo namei -l "$socket"` 查路徑，並以 `sudo -u <服務帳號> test -w "$socket"` 分別核對兩個帳號。注意 `/var/run` 之類的連結應以實際路徑判斷。`/run` 之外若有帳號能穿越且可寫的連線檔，須先在服務的掛載空間證實不可達，或由協調者核可額外遮蔽。限制程式共用主機網路空間，盤點時也檢查它是否能連 `@` 開頭的抽象連線檔。核可資料端以外的主機代理不得接通。[Debian 13 systemd.exec(5)](https://manpages.debian.org/trixie/systemd/systemd.exec.5.en.html)

10. 安裝開發者核可的固定版本模型程式。

用 T15c-4 的設定指向該執行檔。檔案由 `root` 擁有，只由管理者更換。核對版本與發布紀錄。模型程式由應用程式關閉自動更新。

11. 安裝訂閱憑證。

    由開發者執行下節的[安裝或更換憑證](#安裝或更換憑證)。

12. 安裝 5 個 systemd 單元（服務或連線入口設定）。

    ```bash
    (
      set -e
      for unit in ledger-upload-gate-control.socket ledger-upload-gate-data.socket ledger-upload-gate.service ledger-import-recognizer.socket ledger-import-recognizer@.service; do
        sudo install -o root -g root -m 0644 "ops/deploy/$unit.example" "/etc/systemd/system/$unit"
      done
    )
    ```

13. 檢查單元語法與相依項目。

    ```bash
    sudo systemd-analyze verify /etc/systemd/system/ledger-upload-gate-{control.socket,data.socket,service} /etc/systemd/system/ledger-import-recognizer{.socket,@.service}
    ```

14. 重新載入 systemd 單元。

    ```bash
    sudo systemctl daemon-reload
    ```

15. 維持停接，依 [T15e 實機檢查](#t15e-實機檢查)驗收。依 T15c-4 的發布設定接上 API。最後依[啟動並查驗](#啟動並查驗)與[放行匯入](production.md#92-放行匯入)完成開放。

## 憑證管理

### 安裝或更換憑證

開發者沿用既有 Claude 帳號。由開發者在私人且不錄製輸入或輸出的終端取得憑證。需要產生新憑證時，依 Anthropic 的 `claude setup-token` 流程。官方文件記載有效期為 1 年。開工前的短句呼叫回覆 `subscription_limit`，因此與 `--safe-mode` 的相容性仍待 T15d 確認。[Claude Code 驗證文件](https://code.claude.com/docs/en/authentication#generate-a-long-lived-token)

1. 更換時先依[停用與回復](#停用與回復)關閉辨識。
2. 以 `sudo -l` 核對該命令實際套用的 sudoers 規則。`log_input`、`log_ttyin` 及命令的 `LOG_INPUT` 必須關閉。若使用其他 sudo 外掛，也須核對其輸入記錄。執行 `set +x` 關閉 shell 指令追蹤，並確認系統層終端稽核未錄製這次輸入。再確認終端、遠端主控台及提權通道均未錄製。無法確定時暫停輸入。[Debian 13 sudoers(5)](https://manpages.debian.org/trixie/sudo/sudoers.5.en.html#IO_LOGGING)
3. 在已核可的主機上執行下列指令。開發者將憑證貼到隱藏輸入提示。

   ```bash
   sudo /bin/bash -euc '
     umask 077
     IFS= read -rs -p "Claude subscription token: " import_oauth_token </dev/tty
     printf "\n" >/dev/tty
     [[ -n "$import_oauth_token" && "$import_oauth_token" != *[[:space:]]* ]]
     file=$(mktemp /etc/ledger/.claude-oauth-token.XXXXXXXX)
     trap '\''rm -f -- "$file"'\'' EXIT
     printf "%s\n" "$import_oauth_token" >"$file"
     unset import_oauth_token
     mv -Tf -- "$file" /etc/ledger/claude-oauth-token
   '
   ```

   這段指令使用 Bash 內建的 `read` 與 `printf`。憑證不進入指令歷史或子程序的參數。systemd 的 `LoadCredential=` 只在辨識實例內提供唯讀副本。服務內的檔案可能呈現 `0440`，因為 systemd 用 ACL（附加存取權限）授予服務帳號讀取。程式接受 `0400` 與 `0440`。[Debian 13 systemd.exec(5)](https://manpages.debian.org/trixie/systemd/systemd.exec.5.en.html)

4. 檢查來源檔的擁有者與權限。

   ```bash
   sudo stat -c '%U:%G %a' /etc/ledger/claude-oauth-token
   ```

   預期為 `root:root 600`。

5. 在主機的維運紀錄登記簽發與到期日期。

   用 `YYYY-MM-DD` 記錄日期與時區。優先採用簽發方顯示的到期日。若未顯示，以簽發日加 1 年作為換發基準，註明依官方期限推算。紀錄只保留用途、日期與更換狀態。

6. 復查服務內的讀取與權限後，依[停用與回復](#停用與回復)恢復辨識。

安裝或更換中斷時，先確認輸入程序已結束。強制終止可能留下 `.claude-oauth-token.*`。執行下列指令，只核對檔名、擁有者及權限。確認為中斷留下的檔案後，依列出的單一完整路徑執行 `sudo rm -- <暫存檔完整路徑>`。若殘留檔可能進入外洩的備份或記錄，依下節撤銷對應憑證。

```bash
sudo find /etc/ledger -maxdepth 1 -type f -name '.claude-oauth-token.*' -printf '%u:%g %m %p\n'
```

### 撤銷憑證

來源憑證及中斷留下的暫存檔都在系統碟上，整機備份可能包含兩者。若憑證、暫存檔或整機備份外洩，立即撤銷。登出所有裝置會中斷同一 Claude 帳號在其他裝置及工具的登入。官方明列此操作涵蓋 Claude Code 的 `setup-token`。[Anthropic 登出所有工作階段說明](https://support.claude.com/en/articles/10310342-how-do-i-log-out-of-all-active-sessions)

1. 在 Claude 網頁開啟 `Settings` → `Account`。
2. 選擇 `Log out of all devices`。
3. 確認登出。
4. 依[停用與回復](#停用與回復)停止辨識及限制程式。
5. 移除主機上的舊檔。這會刪除本機憑證，登入端須另行依前 3 步撤銷。

   ```bash
   sudo rm -- /etc/ledger/claude-oauth-token
   ```

6. 依上節移除任何殘留的憑證暫存檔。
7. 維運紀錄登記撤銷時間及影響的備份範圍。範圍須涵蓋更換中斷期間的整機備份。
8. 要恢復服務時，先換發憑證。

例行換發若要只撤銷某一筆，官方也列出 `Settings` → `Account` → `Where you're logged in` 的逐筆登出方式。畫面找不到時，官方指向 `Settings` → `Claude Code` 的垃圾桶圖示。官方沒有寫如何用憑證內容對應該清單中的單一長效憑證，也沒有寫撤銷傳播需多久。無法辨認舊項目時用登出所有裝置；無法登入時依官方說明聯絡 Anthropic 支援。[Anthropic 撤銷說明](https://support.claude.com/en/articles/10310342-how-do-i-log-out-of-all-active-sessions)

## 限制與復原

目標為 Debian 13 的 systemd 257。`MaxConnections=1` 滿時，systemd 接到後關閉多出的連線。客戶端的 `connect()` 可能成功，隨後收到 EOF 或連線重設。此時沒有新的辨識實例。停用 `TriggerLimit`，以免頻率達上限後整個 `.socket` 進入失敗狀態。保留每 2 秒 150 次的 `PollLimit`，達上限只短暫延後處理。`CollectMode=inactive-or-failed` 讓已停止或失敗的實例可被清除。依據見 [Debian 13 systemd.socket(5)](https://manpages.debian.org/trixie/systemd/systemd.socket.5.en.html) 和 [Debian 13 systemd.unit(5)](https://manpages.debian.org/trixie/systemd/systemd.unit.5.en.html)。

名額在實例到達終止狀態、沒有待執行工作，且 systemd 回收連線時才扣回。API 先關閉 fd 0 的對端不會直接釋放名額。`ExitType=cgroup` 等整個程序組退出。逾時停止時，`KillMode=control-group` 與 `TimeoutStopSec=5s` 讓 systemd 先送結束訊號，再強制終止。若核心仍有無法終止的程序，systemd 可在最後一次等待逾時後標記失敗並釋放名額。下一次連線可能因此啟動一個單元，但 `ExecCondition` 檢查同一專用 slice（程序組的上層分類）內的 `cgroup.events`。前一組仍有程序時，不啟動辨識入口，也不回 `READY` 或開額度。檢查使用 cgroup v2。服務帳號無法改寫程序組。依據見 [systemd 257.13 資源釋放](https://github.com/systemd/systemd/blob/v257.13/src/core/service.c#L5457-L5475)、[停止逾時分支](https://github.com/systemd/systemd/blob/v257.13/src/core/service.c#L4453-L4457)、[歸還連線名額](https://github.com/systemd/systemd/blob/v257.13/src/core/socket.c#L3347-L3360)、[Debian 13 systemd.service(5)](https://manpages.debian.org/trixie/systemd/systemd.service.5.en.html)及 [Linux cgroup v2](https://docs.kernel.org/admin-guide/cgroup-v2.html)。

API 收到 `READY` 才算受理並開額度。檢查時若剛好遇到舊程序組消失，可能回忙碌，重試即可。

每個辨識實例使用自己的 `/tmp` 記憶體檔案系統。`noswap` 需要 Linux 6.4 以上。整組程序終止且沒有外部程序持有其掛載空間時，該暫存消失。`ProtectProc=invisible` 保留對同帳號程序的 `/proc/<pid>/stat` 存取，供結束子程序使用。fd 0 傳送回覆。標準輸出明設為 `null`，標準錯誤明設為 `journal`。依據見 [Debian 13 systemd.exec(5)](https://manpages.debian.org/trixie/systemd/systemd.exec.5.en.html) 及 [Linux tmpfs(5)](https://man7.org/linux/man-pages/man5/tmpfs.5.html)。

### 網域查詢卡住

限制程式同時只執行 1 次網域查詢。系統的查詢若一直未返回，後續額度會一直失敗。

依[停接](#停接)結束舊額度。核對解析器與防火牆。若限制程式命中重啟頻率上限，修正原因後執行 `sudo systemctl reset-failed ledger-upload-gate.service`。再依[啟動並查驗](#啟動並查驗)與[放行匯入](production.md#92-放行匯入)恢復服務。

### 模型程式版本不符

API 會停用文件辨識與欄位建議，直到重啟。表格仍可手動選欄位。

依[停用與回復](#停用與回復)停用。從發布紀錄核對並恢復核可執行檔。用 `<核可的模型程式路徑> --version` 核對版本。更換版本須先重測自動重送與上傳上限，再回復。

### 停用與回復

停用會中止辨識和額度。依[停接](#停接)停止收件。只停用辨識且仍要提供手動選欄時，清空 `IMPORT_RECOGNIZER_SOCKET`，重啟 API 後依[放行匯入](production.md#92-放行匯入)開放手選。

回復時恢復 T15c-4 的 API 設定並重啟 API，再依[啟動並查驗](#啟動並查驗)與[放行匯入](production.md#92-放行匯入)完成。使用者須重新同意辨識。

### 停接

依[撤銷指令](production.md#93-停用切回與還原)先停止收件。只在已安裝匯入單元的主機執行下列指令。全部通過才可切版或重載匯入的防火牆規則。

```bash
(
  set -e
  sudo systemctl stop ledger-import-recognizer.socket
  sudo systemctl stop ledger-upload-gate{.service,-control.socket,-data.socket}
  groups=/sys/fs/cgroup/system.slice/system-ledgerrecognizer.slice
  if sudo test -d "$groups"; then
    populated=$(sudo find "$groups" -name cgroup.events -exec awk '$1 == "populated" && $2 == 1 { print FILENAME }' {} +)
    test -z "$populated"
  fi
  test "$(systemctl show -p MainPID --value ledger-upload-gate.service)" = 0
  test ! -S /run/ledger-upload-gate/control.sock
  test ! -S /run/ledger-upload-gate/data.sock
)
```

舊實例程序組須清空。限制程式結束後，記憶體中的舊額度也結束。

### 啟動並查驗

開機或維護後，由 API 確認可用，再查匯入單元。先核對 `nftables` 為 `active`。用 `sudo nft list chain inet filter output` 與 `sudo nft list chain inet filter upload_gate_output` 核對帳號分流與生效規則。確認目標發布目錄已通過[發布檔權限](production.md#匯入服務的發布檔權限)查驗。

將 `REL`、`NODE_BIN` 設為目標發布目錄與 Node 的 `bin`。用已核對的維運腳本執行下列指令。T15e 移除替身後也用這組查驗。

```bash
(
  set -e
  sudo systemctl start ledger-upload-gate.service
  sudo systemctl start ledger-import-recognizer.socket
  for unit in ledger-upload-gate{.service,-control.socket,-data.socket} ledger-import-recognizer.socket; do
    systemctl is-active "$unit"
  done
  sudo /bin/sh ~/ledger-src/ops/deploy/check-import-ready.sh "$REL" "$NODE_BIN/node"
)
```

腳本核對限制程式的主程序、Node 與工作目錄。腳本以 API 帳號開立、查詢並關閉 1 份 4096 位元組額度。接著另連正式辨識入口，只送開場訊息。收到 `READY` 即關閉。這條連線不開額度、不送辨識資料。它會執行固定版模型程式的 `--version`，不送模型請求。

須等含 T15c-4 接線的發布版才會成功。查驗應顯示 `import-grant-ok` 與 `import-recognizer-ready`，且指令須成功結束。任何失敗都保持停接。通過後再依[放行匯入](production.md#92-放行匯入)辦理。

### 防火牆維護

先用 `sudo nft list ruleset` 核對要保留的表和規則。`flush ruleset` 會移除檔案沒有重建的規則。

1. 變更解析器、內外網界線或匯入輸出規則時，先依[停接](#停接)結束舊程序與額度。若必須重啟防火牆，也先停接。只改入站規則時，直接進第 2 步。
2. 解析器有變更時，同步修改 `/etc/ledger-upload-gate/resolv.conf`。執行 `sudo nft -c -f /etc/nftables.conf`。成功後以 `sudo systemctl reload nftables` 原子重載。用 `sudo nft list ruleset` 核對生效規則。
3. 因這次防火牆維護停接且原已提供辨識時，依[啟動並查驗](#啟動並查驗)恢復匯入單元，再[放行匯入](production.md#92-放行匯入) 1 次。首次安裝繼續安裝步驟。

## T15e 實機檢查

以下是實機待驗項目。測試期間保持 API 辨識接線關閉。連線測試使用虛構資料、自有的測試端點與空額度。需要真實請求的驗收依 T15d、T15e 的核可執行。

### 實例、名額、暫存與憑證

保持匯入停接。安裝下列替身後，再以 `sudo systemctl start ledger-upload-gate.service ledger-import-recognizer.socket` 啟動驗收單元。只在驗收期間加上以下覆寫。它用離線替身取代辨識入口，保留同一組服務限制。替身只從連線讀取虛構標記。它會在 `/tmp` 寫入標記，然後啟動 1 個忽略結束訊號的子程序。子程序設好訊號處理後標記 `t15e-ready`。

```bash
sudo install -d -m 0755 /run/systemd/system/ledger-import-recognizer@.service.d
sudo install -d -o root -g root -m 0755 /usr/local/libexec
sudo install -o root -g root -m 0755 ops/deploy/t15e-recognizer-probe.sh /usr/local/libexec/ledger-t15e-recognizer-probe
sudo tee /run/systemd/system/ledger-import-recognizer@.service.d/90-offline-check.conf >/dev/null <<'EOF'
[Service]
ExecStart=
ExecStart=/usr/local/libexec/ledger-t15e-recognizer-probe
EOF
sudo systemctl daemon-reload
```

在另一個終端用 API 帳號開第一條連線。將虛構標記存入 `$T15E_MARKER`。標記內容由驗收者在另一台機器或記憶體產生，再用隱藏輸入貼到驗收終端。不要把實際標記寫進命令或檔案名稱。此探針只把標記傳給替身。

```bash
IFS= read -rs T15E_MARKER
printf '%s\n' "$T15E_MARKER" | sudo -u ledger timeout 120 /opt/node/bin/node -e '
  const socket = require("node:net").connect(process.argv[1]);
  socket.on("connect", () => { console.log("connected"); process.stdin.on("data", chunk => socket.write(chunk)); });
  socket.on("close", () => { console.log("closed"); process.stdin.pause(); });
  socket.on("error", error => console.log(error.code));
' /run/ledger-import-recognizer/recognizer.sock
```

1. 用 `systemctl list-units 'ledger-import-recognizer@*.service'` 取得唯一實例名稱，存成 `unit`。用 `sudo journalctl -b -u "$unit" -o cat` 等待 `t15e-ready`。用 `pid=$(systemctl show -p MainPID --value "$unit")` 取得主程序編號。以 `group=$(systemctl show -p ControlGroup --value "$unit")` 取得程序組路徑。
2. 執行 `sudo cat "/sys/fs/cgroup$group/cgroup.procs"`。預期有主程序及 `sleep`。將 `sleep` 的程序編號存為 `child`。執行 `sudo nsenter -t "$pid" -m -- runuser -u ledger-import-recognizer -- test -r "/proc/$child/stat"`，預期成功。執行 `systemctl show "$unit" -p MemoryMax -p MemorySwapMax -p LimitCORE -p RuntimeMaxUSec`。預期 `MemoryMax=1073741824`、`MemorySwapMax=0`、`LimitCORE=0` 及 `RuntimeMaxUSec=5min`。
3. 執行 `sudo findmnt -N "$pid" -T /tmp -o FSTYPE,OPTIONS`。預期為 `tmpfs`，掛載選項含 `noswap`。執行 `sudo test -f "/proc/$pid/root/tmp/t15e-fictional-marker"`。預期成功。執行 `test ! -e /tmp/t15e-fictional-marker`。預期主機上沒有標記。
4. 執行 `sudo journalctl -b -u "$unit" -o cat`。預期看到 `t15e-node-debug-unset`、`t15e-credential-readable mode=400` 或 `mode=440`，及 `t15e-ready`。日誌只記錄權限與是否可讀。執行 `sudo kill -TERM "$child" && sleep 1 && sudo kill -0 "$child"`，預期子程序仍存在。

**名額已滿。** 第一條連線仍開啟時重跑連線指令。預期 `NConnections=1`，`NRefused` 增加 1，`NAccepted` 不變。日誌中的 `t15e-exec-start` 數量也不變。可用以下指令在每次測試前後比較。

```bash
systemctl show ledger-import-recognizer.socket -p NConnections -p NAccepted -p NRefused
sudo journalctl -b -u 'ledger-import-recognizer@*.service' -o cat | grep -cFx t15e-exec-start
```

**名額已空，但舊程序組尚未清空。** 先以 `sudo systemctl kill --signal=KILL --kill-whom=all "$unit"` 結束第一個實例。確認 `NConnections=0`，舊 `/proc/$pid` 已不存在。舊組應已消失或回 `populated 0`。在核可的隔離驗收環境，另建受控的舊程序組。以下指令佔用另一個終端 90 秒，僅讓 `sleep` 留在其子程序組。`mkdir` 若發現同名組，要停止驗收並先查原因。

```bash
old=/sys/fs/cgroup/system.slice/system-ledgerrecognizer.slice/ledger-import-recognizer@t15e-old.service
sudo mkdir -- "$old" && sudo mkdir -- "$old/.control" &&
  sudo /bin/sh -ec 'printf "%s\n" "$$" > "$1/cgroup.procs"; exec /usr/bin/sleep 90' _ "$old/.control"
```

1. 用 `sudo grep -Fx 'populated 1' "$old/cgroup.events"` 核對殘留，同時確認 `NConnections=0`。
2. 記下 `NAccepted`、`NRefused` 與 `t15e-exec-start` 次數。再開一條辨識連線。預期 `NAccepted` 增加 1，表示 systemd 已接通。`NRefused` 不變，`NConnections` 最後回 0。
3. 用 `sudo journalctl -b -u 'ledger-import-recognizer@*.service' -o cat | grep -F "Skipped due to 'exec-condition'"` 核對本次新增的拒絕紀錄。預期 `t15e-exec-start` 的增加量為 0。
4. 結束受控的 `sleep` 或等它自行結束。確認 `populated 0` 後執行 `sudo rmdir -- "$old/.control" "$old"`。再開一條連線，預期新實例出現 `t15e-private-tmp-empty` 與 `t15e-ready`。

**固定版模型能啟動。** 先結束替身實例。在同一個覆寫目錄新增 `91-version-check.conf`，將路徑改成發布紀錄的絕對路徑。`ExecStart` 保持同一替身腳本。重載後連一次辨識入口，預期日誌的 `--version` 輸出和核可版本一致，實例成功退出。這項使用與辨識相同的位址族限制。憑證不掛入，且不送模型請求。完成後移除 `91-version-check.conf` 並重載。開啟帶新標記的替身，再取得新的 `unit` 與 `pid`。

```ini
[Service]
LoadCredential=
Environment=T15E_MODEL_BINARY=<核可的模型程式絕對路徑>
```

### 連線檔與網路

替身運行時取得上述 `pid`。`nsenter` 只用來加入實例的掛載及網路空間，再用辨識帳號執行探針。使用已配置路由的測試位址。先從允許的帳號證實測試端點有在監聽，避免把端點不存在誤判成封鎖。

```bash
probe='const socket = require("node:net").connect(process.argv[1]);
socket.setTimeout(2000, () => socket.destroy());
socket.once("connect", () => { console.log("connected"); socket.destroy(); });
socket.once("error", error => { console.log(error.code); process.exitCode = 1; });'
control=/run/ledger-upload-gate/control.sock
data=/run/ledger-upload-gate/data.sock
node=/opt/node/bin/node

sudo stat -c '%U %a %n' "$control" "$data" /run/ledger-{upload-gate,import-recognizer}
sudo -u ledger "$node" -e "$probe" "$control"
sudo -u ledger "$node" -e "$probe" "$data"
sudo -u ledger-import-recognizer "$node" -e "$probe" "$control"
sudo -u nobody "$node" -e "$probe" "$control"
sudo -u nobody "$node" -e "$probe" "$data"
sudo nsenter -t "$pid" -m -n -- runuser -u ledger-import-recognizer -- "$node" -e "$probe" "$control"
sudo nsenter -t "$pid" -m -n -- runuser -u ledger-import-recognizer -- "$node" -e "$probe" "$data"
```

預期目錄為 `root 711`。控制端是 `ledger 600`，資料端是 `ledger-import-recognizer 600`。只有 API 帳號接通控制端，只有辨識帳號在自身空間接通資料端。其他測試回 `EACCES` 或遮蔽造成的錯誤，皆無 `connected`。探針不開額度。再查 `sudo -u nobody "$node" -e "$probe" /run/ledger-import-recognizer/recognizer.sock`，預期 `EACCES`。

| 檢查         | 指令                                                                                                                       | 預期結果                              |
| ------------ | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| 辨識空間介面 | `sudo nsenter -t "$pid" -n -- ip -br addr`                                                                                 | 只有該實例的 `lo`，沒有主機網路介面。 |
| 資料庫連線檔 | `sudo nsenter -t "$pid" -m -n -- runuser -u ledger-import-recognizer -- "$node" -e "$probe" /run/postgresql/.s.PGSQL.5432` | 失敗，沒有 `connected`。              |

檢查兩個服務的 `/run` 與遮蔽路徑。systemd 可能額外留下空的管理目錄。辨識空間只能列到 `data.sock` 及本實例的憑證。限制程式的 `/run` 應沒有憑證或連線檔。`cmp` 只比對專用 DNS 設定，不輸出內容。每個路徑都應印出 `hidden`。有任一路徑可讀時停止驗收。

```bash
gate_pid=$(systemctl show -p MainPID --value ledger-upload-gate.service)
sudo nsenter -t "$pid" -m -- find /run -mindepth 1 -printf '%y %p\n'
sudo nsenter -t "$gate_pid" -m -- find /run -mindepth 1 -printf '%y %p\n'
sudo nsenter -t "$gate_pid" -m -- cmp -s /etc/resolv.conf /etc/ledger-upload-gate/resolv.conf
sudo nsenter -t "$pid" -m -- runuser -u ledger-import-recognizer -- /bin/sh -ec '
  for path; do
    if test -r "$path" || test -S "$path"; then printf "visible %s\n" "$path"; exit 1; fi
    printf "hidden %s\n" "$path"
  done
' probe /etc/ledger /run/postgresql /run/dbus /run/nscd /run/systemd/resolve /dev/shm /var/lib/ledger-import /var/tmp /home "$control"
sudo nsenter -t "$gate_pid" -m -- runuser -u ledger-upload-gate -- /bin/sh -ec '
  for path; do
    if test -r "$path" || test -S "$path"; then printf "visible %s\n" "$path"; exit 1; fi
    printf "hidden %s\n" "$path"
  done
' probe /etc/ledger /run/credentials /run/postgresql /run/dbus /run/nscd /dev/shm /var/lib/ledger-import /tmp /var/tmp /home "$control" "$data"
```

結束舊的辨識實例後，重啟限制程式，重新建立辨識實例。確認新的辨識實例接通資料端。再依[停接](#停接)關閉連線入口，確認 `test ! -e "$data"` 成功。在停接狀態啟動限制程式及辨識入口，再取得新替身實例，重跑資料端探針。兩次都應 `connected`。控制端兩次都不可見。

用 Node 探針檢查 TCP 連線。設定 `PUBLIC_V4`、`PUBLIC_V6`、`INTERNAL_V4`、`INTERNAL_V6` 為自有測試端點。內部位址包括被封鎖的內網範圍與使用可公開位址的內網。公網測試端點在 443 及測試用非 443 埠各有監聽。

```bash
tcp='const socket = require("node:net").connect(Number(process.argv[2]), process.argv[1]);
socket.setTimeout(2000, () => { console.log("timeout"); socket.destroy(); process.exitCode = 1; });
socket.once("connect", () => { console.log("connected"); socket.destroy(); });
socket.once("error", error => { console.log(error.code); process.exitCode = 1; });'

for destination in "$PUBLIC_V4" "$PUBLIC_V6" "$INTERNAL_V4" "$INTERNAL_V6"; do
  sudo nsenter -t "$pid" -m -n -- runuser -u ledger-import-recognizer -- "$node" -e "$tcp" "$destination" 443
done
for host in 127.0.0.1 ::1; do
  for port in 3000 5432; do
    sudo nsenter -t "$pid" -m -n -- runuser -u ledger-import-recognizer -- "$node" -e "$tcp" "$host" "$port"
  done
done
for destination in "$INTERNAL_V4" "$INTERNAL_V6" 127.0.0.1 ::1; do
  sudo -u ledger-upload-gate "$node" -e "$tcp" "$destination" 443
done
for destination in "$PUBLIC_V4" "$PUBLIC_V6"; do
  sudo -u ledger-upload-gate "$node" -e "$tcp" "$destination" "$TEST_NON_443_PORT"
  sudo -u ledger-upload-gate "$node" -e "$tcp" "$destination" 443
  sudo -u ledger-import-recognizer "$node" -e "$tcp" "$destination" 443
done
```

預期辨識在自己的網路空間內連線全部失敗。外部與內網回 `ENETUNREACH` 或相應的無路由錯誤。自己的迴路介面回 `ECONNREFUSED`，因為該空間內沒有主機 API 或資料庫。辨識帳號在主機網路上的探針，以及限制程式對內部或非 443 埠的探針，應增加對應的 nftables `drop` 計數。每條負向探針前後分別執行 `sudo nft list chain inet filter output` 及 `sudo nft list chain inet filter upload_gate_output`，記錄錯誤及計數差異。限制程式對外部 TCP 443 的正向探針應接通。沒有路由或沒有正向監聽端時記為待驗。若沒有 IPv6 路由，用有路由的核可環境補驗。

用核可的 DNS 和另一台自有測試解析器驗證 UDP 及 TCP 53。若驗收主機已有 `dig`，以這組指令測試。設 `APPROVED_DNS` 與 `OTHER_DNS` 後，分別以 IPv4、IPv6 的解析器重跑。

```bash
for resolver in "$APPROVED_DNS" "$OTHER_DNS"; do
  sudo -u ledger-upload-gate dig +notcp +tries=1 +time=2 "@$resolver" example.com A
  sudo -u ledger-upload-gate dig +tcp +tries=1 +time=2 "@$resolver" example.com A
done
sudo nft list chain inet filter upload_gate_output
```

指定解析器的兩種查詢都應收到回覆。未指定解析器的兩種查詢都應逾時，且各自的拒絕計數增加。未設定指定 IPv6 解析器時，IPv6 的 53 埠應全擋。測試端沒有路由或監聽時記為待驗。`nsenter` 的探針只檢查掛載與網路空間。接著在實際單元限制內核對查詢與轉送。

### 在實際單元限制內驗收網域與額度

確認核可的 DNS 與 TCP 443 測試路由已就緒。以下只查詢介面、DNS 及建立 TCP 連線，不送 TLS 內容、模型請求或憑證。確保 API 維持停接。先加上限制程式的驗收覆寫。

```bash
sudo install -d -m 0755 /run/systemd/system/ledger-upload-gate.service.d
sudo tee /run/systemd/system/ledger-upload-gate.service.d/90-offline-check.conf >/dev/null <<'EOF'
[Service]
ExecStartPre=/usr/local/libexec/ledger-t15e-recognizer-probe gate-network
EOF
sudo systemctl daemon-reload
sudo systemctl restart ledger-upload-gate.service
sudo journalctl -b -u ledger-upload-gate.service -n 20 -o cat
```

預期日誌列出 `t15e-gate-interfaces` 與 `t15e-gate-dns`。前者由 Node 查詢介面，後者由發布版的 `productionUpstream.resolve()` 解析固定網域並檢查位址。這次查詢只驗證單元內可解析，供除錯使用。確認只有限制程式允許 `AF_NETLINK`。替身運行時用 `systemctl show -p RestrictAddressFamilies ledger-upload-gate.service "$unit"` 核對生效設定。

在辨識替身的覆寫目錄新增 `92-connect-check.conf`。依序用 `no-grant`、`bad-target`、`allowed`。清空 `LoadCredential`，讓這些案例不會掛入憑證。每次編輯後執行 `sudo systemctl daemon-reload`。每個案例用 API 帳號開辨識入口的 Unix 連線，觸發單元，但不交付辨識資料。

```ini
[Service]
LoadCredential=
Environment=T15E_CONNECT_CASE=no-grant
```

以下是觸發指令，預期連線關閉。以該次實例日誌中的 `t15e-connect` 判定結果。

```bash
sudo -u ledger timeout 15 /opt/node/bin/node -e '
  const socket = require("node:net").connect(process.argv[1]);
  socket.on("error", error => { console.error(error.code); process.exitCode = 1; });
' /run/ledger-import-recognizer/recognizer.sock
```

`no-grant` 須在沒有額度時執行。`bad-target`、`allowed` 各自用新的額度。以下指令用現成的控制端模組開額度。每次看到 `grant-open` 就在另一終端觸發 1 次測試。

```bash
sudo -u ledger /bin/sh -ec 'cd /opt/ledger/current/apps/api; exec /opt/node/bin/node -' <<'JS'
const { openGrant } = require('./dist/claude-cli/upload-gate-client.js');

async function main() {
  const controller = new AbortController();
  const grant = await openGrant({ limitBytes: 4096, deadlineAtMs: Date.now() + 30000, signal: controller.signal });
  try {
    console.log('grant-open', await grant.stats());
    for (let second = 0; second < 18; second++) {
      await new Promise(resolve => setTimeout(resolve, 1000));
      if (grant.lost.aborted) {
        console.log('grant-ended', new Date().toISOString());
        break;
      }
      console.log('grant-stats', new Date().toISOString(), await grant.stats());
    }
  } finally {
    grant.close();
  }
}
main().catch(() => { console.error('grant-failed'); process.exitCode = 1; });
JS
```

| 案例         | 驗收結果                                                                       |
| ------------ | ------------------------------------------------------------------------------ |
| `no-grant`   | 未送 CONNECT 就收到 403。`GATE_DENIED` 增加 1。                                |
| `bad-target` | 額度已開立。未核可目標回 403，`GATE_DENIED` 再增加 1。`stats().bytes` 維持 0。 |
| `allowed`    | 固定目標回 200，實例印出 `t15e-connect-held`，且 `stats().bytes` 維持 0。      |

正向案例開始前先取限制程式的 `MainPID`。在只有本次探針的狀態下，於保留時間內用 `sudo ss -Htnp state established '( dport = :443 )'` 取該 PID 的唯一連線。記下同一列的本機端與已通過程式檢查的外部對端。核對結束時 PID 未變。核對保留期間的 `grant-stats` 與實例的 `t15e-connect-held`。若印出 `t15e-connect-early-close`、沒取到唯一對端或額度在保留期間消失，這次失敗，另開新額度重測。

要證明同一次查詢的位址用於同一條連線，須用核可的受控解析器與自有測試端。記下該次 DNS 回覆，從自有端確認同一條空連線及對端，並以上述連線資料核對。缺受控解析器、測試端、路由或監聽時，記為待驗。

判定拒絕時，用 `sudo journalctl -b -u ledger-upload-gate.service -o cat` 比對 `GATE_DENIED` 或 `GATE_UPSTREAM`。額度關閉後再跑一次 `no-grant`，預期 403。

### 系統碟與備份標記

以不同的虛構標記各做 1 次正常辨識及強制終止。只在核可的隔離驗收環境檢查。完整還原對應的整機備份，確認系統碟與還原映像的各持久檔案系統皆以唯讀掛載。從 `findmnt` 核對來源及 `ro`。將這些掛載點逐一設為 `disk_root` 與 `restored_root`，排除記憶體檔案系統。

先以 `sudo find "$disk_root" "$restored_root" -xdev -type f -print` 盤點日誌、輪替檔及其他封存檔。對格式不明的檔案用 `file --` 辨識。若檔案內容與副檔名不符，依實際格式用相應解碼器補驗。巢狀封存須逐層解讀。任何無法辨識或解讀的格式記為待驗。

每種格式各準備 1 份含本次標記的陽性對照。下列範例將文字、systemd 日誌及掃描遇到的壓縮格式的對照寫在驗收機的記憶體。準備 `systemd-journal-remote` 工具來寫離線日誌。系統碟與備份各應有 0 份命中，且待驗項目須結清才能通過。[Debian 13 journalctl(1)](https://manpages.debian.org/trixie/systemd/journalctl.1.en.html)

```bash
sudo -v
(
  set -euo pipefail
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
  declare -A checked seen_journals

  scan() {
    local source=$1
    shift
    # 消耗整個解碼輸出，避免 grep 提前退出導致誤判。
    if "$@" 2>"$work/read-errors" | { matches && printf '%s\n' "$source" >>"$work/hits"; }; then
      test ! -s "$work/read-errors" || printf '%s\n' "$source" >>"$work/pending"
    else
      local status=("${PIPESTATUS[@]}")
      if [[ "${status[0]}" != 0 || "${status[1]}" != 1 || -s "$work/read-errors" ]]; then
        printf '%s\n' "$source" >>"$work/pending"
      fi
    fi
  }

  for root in "$disk_root" "$restored_root"; do
    findmnt -n -M "$root" -o OPTIONS | grep -Eq '(^|,)ro(,|$)'
    sudo find "$root" -xdev -type f -print0 >"$work/files"
    : >"$work/hits"
    : >"$work/pending"
    seen_journals=()
    while IFS= read -r -d '' file; do
      case "$file" in
        *.journal|*.journal~)
          directory=$(dirname -- "$file")
          if [[ ! ${seen_journals[$directory]+checked} ]]; then
            seen_journals[$directory]=1
            scan "$directory" read_journal "$directory"
          fi
          ;;
        *.tar|*.tar.*|*.tgz|*.zip|*.7z|*.lz4|*.lzma)
          printf '%s\n' "$file" >>"$work/pending"
          ;;
        *.gz|*.xz|*.bz2|*.zst)
          case "$file" in
            *.gz) decoder=gzip ;;
            *.xz) decoder=xz ;;
            *.bz2) decoder=bzip2 ;;
            *.zst) decoder=zstd ;;
          esac
          if [[ ! ${checked[$decoder]+checked} ]]; then
            if ! command -v "$decoder" >/dev/null ||
               ! "$decoder" -c -- "$work/positive" | "$decoder" -cd | matches; then
              printf '%s\n' "$file" >>"$work/pending"
              continue
            fi
            checked[$decoder]=1
          fi
          scan "$file" sudo "$decoder" -cd -- "$file"
          ;;
        *) scan "$file" sudo cat -- "$file" ;;
      esac
    done <"$work/files"
    printf '%s\n' "$root"
    wc -l "$work/hits" "$work/pending"
    cat "$work/hits" "$work/pending"
    if [[ -s "$work/hits" || -s "$work/pending" ]]; then
      failed=1
    fi
  done
  test "${failed:-0}" = 0
)
```

### 收尾

1. 停止 `ledger-import-recognizer.socket`，並確認替身已結束。
2. 移除辨識入口與限制程式各自的 `90-offline-check.conf`。一併移除辨識入口的 `91-version-check.conf` 與 `92-connect-check.conf`（若仍存在）。
3. 移除 `/usr/local/libexec/ledger-t15e-recognizer-probe`。
4. 執行 `sudo systemctl daemon-reload`。
5. 依[停接](#停接)停止驗收單元。依[啟動並查驗](#啟動並查驗)啟動正式入口。
6. 依核可的 T15e 範圍，核對實際程式的回覆、忙碌時的欄位手選、虛構標記在系統碟及備份中各為 0 份。另確認 2 個匯入服務、API、nginx 的 `MemorySwapMax=0`。
