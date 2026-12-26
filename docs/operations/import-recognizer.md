# 匯入辨識服務手冊

本手冊供 Debian 13 上的 T15e 安裝與驗收使用。先取得主機操作核可。T15d 的真實呼叫次數須另行核可。正式開放與開機後的匯入放行依[正式環境手冊](production.md#9-交易匯入的磁碟與開機放行)辦理。

## 服務與連線

| 連線檔                                          | 可由哪個服務帳號發起連線   | 用途                         |
| ----------------------------------------------- | -------------------------- | ---------------------------- |
| `/run/ledger-import-recognizer/recognizer.sock` | `ledger`                   | API 交付待辨識資料           |
| `/run/ledger-upload-gate/control.sock`          | `ledger`                   | API 開立及撤銷上傳額度       |
| `/run/ledger-upload-gate/data.sock`             | `ledger-import-recognizer` | 辨識服務交給限制程式轉送密文 |

systemd 建立連線檔。每個連線檔為 `0600`。上層目錄為 `root:root`、`0711`。服務帳號只可穿越目錄，不能在裡面建立或替換連線檔。Linux 連到檔案型 Unix socket 需要該檔案的寫入權。辨識服務另外遮住控制連線檔，且以唯讀方式掛載系統路徑。限制程式取得 systemd 傳入的 `control`、`data` 共 2 個 fd（檔案描述符，程序使用的連線編號）。兩個連線檔可共用同一個目錄。依據見 [Debian 13 systemd.socket(5)](https://manpages.debian.org/trixie/systemd/systemd.socket.5.en.html) 和 [Linux unix(7)](https://man7.org/linux/man-pages/man7/unix.7.html)。

辨識服務有獨立網路空間。模型程式的本機代理使用該空間自己的迴路介面。代理經檔案型 Unix socket 連到限制程式的資料端。辨識服務無法使用主機的 IP 網路。防火牆另依帳號阻擋辨識服務的 IPv4 與 IPv6 封包。限制程式只允許轉送到核可的 Anthropic 網域。防火牆另限制限制程式的 DNS 與外部 TCP 443。依據見 [Debian 13 systemd.exec(5)](https://manpages.debian.org/trixie/systemd/systemd.exec.5.en.html) 和 [Debian 13 nftables(8)](https://manpages.debian.org/trixie/nftables/nftables.8.en.html)。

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

在核可的發布目錄執行下列指令。辨識的 API 設定先維持停用。主機須已執行正式手冊的核心傾印與交換空間設定。先完成[暫存磁碟準備](production.md#91-首次準備)。日後新增或切換暫存磁碟時，先停用辨識及限制程式。服務重新啟動後，再檢查新掛載的磁碟仍不可讀。

1. 在現有 `/etc/nftables.conf` 合併新版範本的 4 組位址清單、輸出規則及 `upload_gate_output` 鏈。

   只填核可的解析器。未使用的位址清單留空，至少有一個解析器才能啟用辨識。盤點內部使用的可公開路由網段，包含 VPN 路由及主機內部服務。將這些網段填入 `upload_internal_v4` 與 `upload_internal_v6`。保留現有入站與 SSH 設定。帳號規則放在任何全域迴路或既有連線放行規則之前。

2. 檢查整份防火牆規則。

   ```bash
   sudo nft -c -f /etc/nftables.conf
   ```

3. 載入核對過的防火牆規則。

   ```bash
   sudo nft -f /etc/nftables.conf
   ```

   `nft` 會在載入時將帳號名稱換成使用者編號。帳號不存在時整份規則載入失敗。若限制程式已在跑，載入後立即執行 `sudo systemctl restart ledger-upload-gate.service`，讓舊連線與額度一起結束。Debian 13 使用 nftables 1.1.x。輸出鏈用 `meta skuid` 比對；`inet` 同時涵蓋 IPv4/IPv6。DNS 的兩個 53 埠例外必須先於保留位址及本機的封鎖規則。保留位址對照 [IPv4 特殊用途位址](https://www.iana.org/assignments/iana-ipv4-special-registry/) 與 [IPv6 特殊用途位址](https://www.iana.org/assignments/iana-ipv6-special-registry/)。指令及匹配順序依據見 [Debian 13 nftables(8)](https://manpages.debian.org/trixie/nftables/nftables.8.en.html) 和 [nftables 專案手冊](https://wiki.nftables.org/wiki-nftables/index.php/Matching_packet_metainformation)。

4. 建立限制程式的設定目錄。

   ```bash
   sudo install -d -o root -g root -m 0755 /etc/ledger-upload-gate
   ```

5. 安裝專用的 DNS 範本。

   ```bash
   sudo install -o root -g root -m 0644 ops/deploy/ledger-upload-gate-resolv.conf.example /etc/ledger-upload-gate/resolv.conf
   ```

6. 填寫 `/etc/ledger-upload-gate/resolv.conf`。

   每個 `nameserver` 使用同一份防火牆解析器清單的 1 個位址。用 `test -f /etc/resolv.conf && test ! -L /etc/resolv.conf` 確認掛載目的地是一般檔案。若目的地是連結，暫停安裝並由協調者確認該主機的掛載作法。

7. 安裝專用的名稱查詢規則。

   ```bash
   sudo install -o root -g root -m 0644 ops/deploy/ledger-upload-gate-nsswitch.conf.example /etc/ledger-upload-gate/nsswitch.conf
   ```

   限制程式使用這兩份檔案查詢 DNS。若採用本機的 DNS 解析器，先確認該解析器只提供核可的查詢服務。

8. 確認必須遮住的目錄存在。

   ```bash
   sudo stat -c '%F %n' /etc/ledger /run/postgresql /run/dbus /run/systemd/resolve /run/credentials /run/nscd /dev/shm /var/tmp
   ```

   若 `/run` 下的路徑因對應服務未安裝而缺少，使用主機的 `tmpfiles.d` 為缺少的路徑建立空目錄，確保開機後也存在。例：`d /run/systemd/resolve 0755 root root -`。用 `sudo systemd-tmpfiles --create /etc/tmpfiles.d/ledger-import-isolation.conf` 套用新增的主機設定。保留既有目錄的權限。辨識服務的遮蔽路徑缺少且沒有 `-` 時，systemd 會在準備檔案系統時停止啟動。只有 `/var/lib/ledger-import` 可跳過缺席。控制連線檔由服務依賴先建立。依據見 [Debian 13 systemd.exec(5)](https://manpages.debian.org/trixie/systemd/systemd.exec.5.en.html) 和 [Debian 13 tmpfiles.d(5)](https://manpages.debian.org/trixie/systemd/tmpfiles.d.5.en.html)。

9. 安裝開發者核可的固定版本模型程式。

   用 T15c-4 的設定指向該執行檔。檔案由 `root` 擁有，只由管理者更換。核對版本與發布紀錄。模型程式由應用程式關閉自動更新。

10. 安裝訂閱憑證。

    由開發者執行下節的[安裝或更換憑證](#安裝或更換憑證)。

11. 安裝 5 個 systemd 單元（服務或連線入口設定）。

    ```bash
    (
      set -e
      for unit in ledger-upload-gate-control.socket ledger-upload-gate-data.socket ledger-upload-gate.service ledger-import-recognizer.socket ledger-import-recognizer@.service; do
        sudo install -o root -g root -m 0644 "ops/deploy/$unit.example" "/etc/systemd/system/$unit"
      done
    )
    ```

12. 檢查單元語法與相依項目。

    ```bash
    sudo systemd-analyze verify /etc/systemd/system/ledger-upload-gate-{control.socket,data.socket,service} /etc/systemd/system/ledger-import-recognizer{.socket,@.service}
    ```

13. 重新載入 systemd 單元。

    ```bash
    sudo systemctl daemon-reload
    ```

14. 啟動限制程式。

    ```bash
    sudo systemctl start ledger-upload-gate.service
    ```

    systemd 先開啟兩個連線檔。限制程式收到 2 個有名稱的監聽 fd，且初始沒有額度。`systemctl is-active ledger-upload-gate{.service,-control.socket,-data.socket}` 應顯示 3 個 `active`。

15. 開啟辨識連線入口。

    ```bash
    sudo systemctl start ledger-import-recognizer.socket
    ```

16. 執行 [T15e 實機檢查](#t15e-實機檢查)。

17. 依 T15c-4 的發布設定接上 API，再依[正式手冊](production.md#92-開啟與關閉)執行開機放行。

## 憑證管理

### 安裝或更換憑證

開發者沿用既有 Claude 帳號。由開發者在私人且不錄製輸出的終端取得憑證。需要產生新憑證時，依 Anthropic 的 `claude setup-token` 流程。官方文件記載有效期為 1 年。開工前的短句呼叫回覆 `subscription_limit`，因此與 `--safe-mode` 的相容性仍待 T15d 確認。[Claude Code 驗證文件](https://code.claude.com/docs/en/authentication#generate-a-long-lived-token)

1. 更換時先依[停用與回復](#停用與回復)關閉辨識。
2. 在已核可的主機上執行下列指令。開發者將憑證貼到隱藏輸入提示。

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

3. 檢查來源檔的擁有者與權限。

   ```bash
   sudo stat -c '%U:%G %a' /etc/ledger/claude-oauth-token
   ```

   預期為 `root:root 600`。

4. 在主機的維運紀錄登記簽發與到期日期。

   用 `YYYY-MM-DD` 記錄日期與時區。優先採用簽發方顯示的到期日。若未顯示，以簽發日加 1 年作為換發基準，註明依官方期限推算。紀錄只保留用途、日期與更換狀態。

5. 復查服務內的讀取與權限後，依[停用與回復](#停用與回復)恢復辨識。

### 撤銷憑證

來源憑證在系統碟上，整機備份會包含它。若憑證或整機備份外洩，立即撤銷。登出所有裝置會中斷同一 Claude 帳號在其他裝置及工具的登入。官方明列此操作涵蓋 Claude Code 的 `setup-token`。[Anthropic 登出所有工作階段說明](https://support.claude.com/en/articles/10310342-how-do-i-log-out-of-all-active-sessions)

1. 在 Claude 網頁開啟 `Settings` → `Account`。
2. 選擇 `Log out of all devices`。
3. 確認登出。
4. 依[停用與回復](#停用與回復)停止辨識及限制程式。
5. 移除主機上的舊檔。這會刪除本機憑證，登入端須另行依前 3 步撤銷。

   ```bash
   sudo rm -- /etc/ledger/claude-oauth-token
   ```

6. 維運紀錄登記撤銷時間及影響的備份範圍。
7. 要恢復服務時，先換發憑證。

例行換發若要只撤銷某一筆，官方也列出 `Settings` → `Account` → `Where you're logged in` 的逐筆登出方式。畫面找不到時，官方指向 `Settings` → `Claude Code` 的垃圾桶圖示。官方沒有寫如何用憑證內容對應該清單中的單一長效憑證，也沒有寫撤銷傳播需多久。無法辨認舊項目時用登出所有裝置；無法登入時依官方說明聯絡 Anthropic 支援。[Anthropic 撤銷說明](https://support.claude.com/en/articles/10310342-how-do-i-log-out-of-all-active-sessions)

## 限制與復原

目標為 Debian 13 的 systemd 257。`MaxConnections=1` 滿時，systemd 接到後關閉多出的連線。客戶端的 `connect()` 可能成功，隨後收到 EOF 或連線重設。此時沒有新的辨識實例。停用 `TriggerLimit`，以免頻率達上限後整個 `.socket` 進入失敗狀態。保留每 2 秒 150 次的 `PollLimit`，達上限只短暫延後處理。`CollectMode=inactive-or-failed` 讓已停止或失敗的實例可被清除。依據見 [Debian 13 systemd.socket(5)](https://manpages.debian.org/trixie/systemd/systemd.socket.5.en.html) 和 [Debian 13 systemd.unit(5)](https://manpages.debian.org/trixie/systemd/systemd.unit.5.en.html)。

名額在實例到達終止狀態、沒有待執行工作，且 systemd 回收連線時才扣回。API 先關閉 fd 0 的對端不會直接釋放名額。`ExitType=cgroup` 等整個程序組退出。逾時停止時，`KillMode=control-group` 與 `TimeoutStopSec=5s` 讓 systemd 先送結束訊號，再強制終止。若核心仍有無法終止的程序，systemd 可在最後一次等待逾時後標記失敗並釋放名額。下一次連線可能因此啟動一個單元，但 `ExecCondition` 檢查同一專用 slice（程序組的上層分類）內的 `cgroup.events`。前一組仍有程序時，不啟動辨識入口，也不回 `READY` 或開額度。檢查使用 cgroup v2。服務帳號無法改寫程序組。依據見 [systemd 257.13 資源釋放](https://github.com/systemd/systemd/blob/v257.13/src/core/service.c#L5457-L5475)、[停止逾時分支](https://github.com/systemd/systemd/blob/v257.13/src/core/service.c#L4453-L4457)、[歸還連線名額](https://github.com/systemd/systemd/blob/v257.13/src/core/socket.c#L3347-L3360)、[Debian 13 systemd.service(5)](https://manpages.debian.org/trixie/systemd/systemd.service.5.en.html)及 [Linux cgroup v2](https://docs.kernel.org/admin-guide/cgroup-v2.html)。

每個辨識實例使用自己的 `/tmp` 記憶體檔案系統。`noswap` 需要 Linux 6.4 以上。整組程序終止且沒有外部程序持有其掛載空間時，該暫存消失。`ProtectProc=invisible` 保留對同帳號程序的 `/proc/<pid>/stat` 存取，供結束子程序使用。fd 0 傳送回覆。標準輸出明設為 `null`，標準錯誤明設為 `journal`。依據見 [Debian 13 systemd.exec(5)](https://manpages.debian.org/trixie/systemd/systemd.exec.5.en.html) 及 [Linux tmpfs(5)](https://man7.org/linux/man-pages/man5/tmpfs.5.html)。

### 網域查詢卡住

限制程式同時只執行 1 次網域查詢。系統的查詢若一直未返回，後續額度會一直失敗。

1. 核對核可解析器的可用性及防火牆規則。
2. 用 `sudo systemctl restart ledger-upload-gate.service` 重啟限制程式。既有額度會消失。
3. 用 `systemctl is-active ledger-upload-gate.service` 確認服務已啟動。若命中重啟頻率上限，先修正原因，再以 `sudo systemctl reset-failed ledger-upload-gate.service` 清除失敗紀錄後啟動。
4. 下一次由使用者確認後重新開額度。

### 模型程式版本不符

API 會停用文件辨識與欄位建議，直到重啟。表格仍可手動選欄位。

1. 停止辨識連線入口。
2. 從發布紀錄核對應使用的執行檔與版本。
3. 恢復核可的執行檔與路徑。
4. 以 `<核可的模型程式路徑> --version` 核對版本。採用新版本時須先重測自動重送與上傳上限。
5. 依下節回復流程啟動辨識和 API。

### 停用與回復

停用會中止執行中的辨識和額度。文件暫停，表格可手動選欄位。

1. 執行 `sudo systemctl stop ledger-import-recognizer.socket`。
2. 用 `systemctl list-units --all 'ledger-import-recognizer@*.service'` 確認沒有執行中的實例。
3. 執行 `sudo systemctl stop ledger-upload-gate{.service,-control.socket,-data.socket}`。
4. 在 `/etc/ledger/api.env` 清空 `IMPORT_RECOGNIZER_SOCKET`。
5. 執行 `sudo systemctl restart ledger-api.service`。

回復前先修正造成停用的問題。保留使用者重新同意的流程。

1. 啟動 `ledger-upload-gate.service`。
2. 啟動 `ledger-import-recognizer.socket`。
3. 執行下節適用的實機檢查。
4. 依 T15c-4 的發布設定恢復 API 連線檔路徑。
5. 執行 `sudo systemctl restart ledger-api.service`。

## T15e 實機檢查

以下是實機待驗項目。測試期間保持 API 辨識接線關閉。連線測試使用虛構資料、自有的測試端點與空額度。需要真實請求的驗收依 T15d、T15e 的核可執行。

### 實例、名額、暫存與憑證

只在驗收期間加上以下覆寫。它用離線替身取代辨識入口，保留同一組服務限制。替身會在 `/tmp` 寫入 1 個虛構標記，然後建立 1 個忽略結束訊號的子程序。

```bash
sudo install -d -m 0755 /run/systemd/system/ledger-import-recognizer@.service.d
sudo tee /run/systemd/system/ledger-import-recognizer@.service.d/90-offline-check.conf >/dev/null <<'EOF'
[Service]
ExecStart=
ExecStart=/bin/sh -ec '\
  test "$${NODE_DEBUG+x}" != x; \
  /usr/bin/printf "node-debug-unset\\n" >&2; \
  /usr/bin/stat -c "%%a" "$$CREDENTIALS_DIRECTORY/claude-oauth-token" >&2; \
  /opt/node/bin/node -e "const credential = require(\"./dist/claude-cli/import-recognizer-credential.js\"); credential.readRecognizerCredential(process.env.CREDENTIALS_DIRECTORY).then(value => { if (!value) process.exit(1); console.error(\"credential-readable\"); });"; \
  /usr/bin/touch /tmp/t15e-fictional-marker; \
  trap "exit 0" TERM; \
  /bin/sh -c "trap \"\" TERM; exec /usr/bin/sleep 120" & \
  wait'
EOF
sudo systemctl daemon-reload
```

在另一個終端用 API 帳號開第一條連線。它不送請求。

```bash
sudo -u ledger timeout 60 /opt/node/bin/node -e '
  const socket = require("node:net").connect(process.argv[1]);
  socket.on("connect", () => console.log("connected"));
  socket.on("close", () => console.log("closed"));
  socket.on("error", error => console.log(error.code));
' /run/ledger-import-recognizer/recognizer.sock
```

1. 用 `systemctl list-units 'ledger-import-recognizer@*.service'` 取得唯一實例名稱，存成 `unit`。用 `pid=$(systemctl show -p MainPID --value "$unit")` 取得主程序編號。以 `group=$(systemctl show -p ControlGroup --value "$unit")` 取得程序組路徑。
2. 執行 `sudo cat "/sys/fs/cgroup$group/cgroup.procs"`。預期有主程序及 `sleep`。將 `sleep` 的程序編號存為 `child`。執行 `sudo nsenter -t "$pid" -m -- runuser -u ledger-import-recognizer -- test -r "/proc/$child/stat"`，預期成功。執行 `systemctl show "$unit" -p MemoryMax -p MemorySwapMax -p LimitCORE -p RuntimeMaxUSec`。預期 `MemoryMax=1073741824`、`MemorySwapMax=0`、`LimitCORE=0` 及 `RuntimeMaxUSec=5min`。
3. 執行 `sudo findmnt -N "$pid" -T /tmp -o FSTYPE,OPTIONS`。預期為 `tmpfs`，掛載選項含 `noswap`。執行 `sudo test -f "/proc/$pid/root/tmp/t15e-fictional-marker"`。預期成功。執行 `test ! -e /tmp/t15e-fictional-marker`。預期主機上沒有標記。
4. 執行 `sudo journalctl -b -u "$unit" -o cat`。預期看到 `node-debug-unset`、`400` 或 `440`，以及 `credential-readable`。這表示實際的服務環境沒有 `NODE_DEBUG`，而且程式的憑證讀取函式接受該檔。日誌不含憑證內容。
5. 前一條連線仍開啟時，重跑上述連線指令。預期立即 `closed` 或 `ECONNRESET`，且只有第一個實例。接著在第一個實例執行 `sudo systemctl stop --no-block "$unit"`。在 `sudo grep -x 'populated 1' "/sys/fs/cgroup$group/cgroup.events"` 仍成功時，再試一條連線。預期仍沒有第二個可處理資料的實例。
6. 等 `systemctl is-active "$unit"` 回報 `inactive` 或 `unknown`。預期舊程序組消失或 `cgroup.events` 顯示 `populated 0`，舊 `/proc/$pid` 和暫存掛載已消失。用同一條指令再開連線。預期建立新實例。先將替身中的 `touch` 換成 `test ! -e /tmp/t15e-fictional-marker` 再重載，可在新實例的空 `/tmp` 驗證標記已消失。
7. 在實例運行中用 `sudo systemctl kill --signal=KILL --kill-whom=all "$unit"` 重做一次強制終止檢查。預期程序組歸零，舊掛載消失。記下 `systemctl show ledger-import-recognizer.socket -p NConnections -p NAccepted -p NRefused` 的前後值。預期只有真正建立實例的連線增加 `NAccepted`，忙碌連線增加 `NRefused`。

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

| 檢查                 | 指令                                                                                                                                                                                                                                                | 預期結果                                   |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| 辨識空間介面         | `sudo nsenter -t "$pid" -n -- ip -br addr`                                                                                                                                                                                                          | 只有該實例的 `lo`，沒有主機網路介面。      |
| 資料庫連線檔         | `sudo nsenter -t "$pid" -m -n -- runuser -u ledger-import-recognizer -- "$node" -e "$probe" /run/postgresql/.s.PGSQL.5432`                                                                                                                          | 失敗，沒有 `connected`。                   |
| 辨識空間內遮蔽的路徑 | `sudo nsenter -t "$pid" -m -- runuser -u ledger-import-recognizer -- ls /etc/ledger /run/postgresql /run/dbus /run/systemd/resolve /dev/shm /home`                                                                                                  | 每個路徑都不可讀；沒有帳務檔或連線檔可列。 |
| 限制程式的遮蔽       | 用 `gate_pid=$(systemctl show -p MainPID --value ledger-upload-gate.service)` 取得程序編號，再執行 `sudo nsenter -t "$gate_pid" -m -- runuser -u ledger-upload-gate -- ls /etc/ledger /run/credentials /run/postgresql /var/lib/ledger-import /tmp` | 路徑不可讀或不存在。                       |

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

預期辨識在自己的網路空間內連線全部失敗。辨識帳號在主機網路上也連線失敗，證明防火牆有作用。限制程式只接通外部的 TCP 443。每輪以 `sudo nft list chain inet filter output` 及 `sudo nft list chain inet filter upload_gate_output` 檢查對應計數增加。若沒有 IPv6 路由，記為待驗，並用有 IPv6 路由的核可環境補驗。

用核可的 DNS 和另一台自有測試解析器驗證 UDP 及 TCP 53。若驗收主機已有 `dig`，以這組指令測試。設 `APPROVED_DNS` 與 `OTHER_DNS` 後，分別以 IPv4、IPv6 的解析器重跑。

```bash
for resolver in "$APPROVED_DNS" "$OTHER_DNS"; do
  sudo -u ledger-upload-gate dig +notcp +tries=1 +time=2 "@$resolver" example.com A
  sudo -u ledger-upload-gate dig +tcp +tries=1 +time=2 "@$resolver" example.com A
done
sudo nft list chain inet filter upload_gate_output
```

指定解析器的兩種查詢都應收到回覆。未指定解析器的兩種查詢都應逾時，且拒絕計數增加。未設定指定 IPv6 解析器時，IPv6 的 53 埠應全擋。用 `sudo nsenter -t "$gate_pid" -m -- runuser -u ledger-upload-gate -- getent ahosts api.anthropic.com` 確認限制程式自己的查詢設定可工作。這只查 DNS。

### 收尾

1. 停止 `ledger-import-recognizer.socket`，並確認替身已結束。
2. 移除 `/run/systemd/system/ledger-import-recognizer@.service.d/90-offline-check.conf`。
3. 執行 `sudo systemctl daemon-reload`。
4. 重新開啟辨識連線入口。
5. 依核可的 T15e 範圍，核對實際程式的回覆、忙碌時的欄位手選、虛構標記在系統碟及備份中各為 0 份。另確認 2 個匯入服務、API、nginx 的 `MemorySwapMax=0`。
