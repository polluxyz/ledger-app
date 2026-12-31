# 正式環境（記帳 VM）

這份文件是記帳 VM 的操作手冊：安裝、部署新版、切回前一版、人工檢查、從零重建。規格見 [部署 spec](../specs/r5-vm-deploy.md)，步驟與參數的理由見 [部署 plan](../../tasks/r5-vm-deploy-plan.md)。備份與還原見 [備份與還原](backup-restore.md)。

> 狀態：A、B0、B 段的指令都在正式 VM 上跑過，2026-12-13 照實際結果修正，紀錄在 plan §7。C 段空機重建還沒做，做完再修正一次。

## 0. 總覽

### 預留位置

文件與 `ops/deploy/` 的範本只寫預留位置，例如 `<開發者帳號>`、`<網域>`。實際值只寫在 VM 上，機敏值另存 1 份到密碼管理器（決策 540）。repo 是公開的，不寫內網 IP、網段、主機名、網域、帳號名、email。

### 帳號

| 帳號           | 用途                              | 登入                |
| -------------- | --------------------------------- | ------------------- |
| `<開發者帳號>` | 開發者操作 VM，可以 sudo。        | SSH 金鑰            |
| `ledger`       | 執行 API 的服務帳號。             | 不能登入            |
| `ledger-build` | 建置帳號，不能 sudo。             | 不能登入            |
| `postgres`     | PostgreSQL 的管理帳號（套件建）。 | 只用 `sudo -u` 切換 |

### 主機上的路徑

| 路徑                                          | 擁有者與權限            | 用途                                                         |
| --------------------------------------------- | ----------------------- | ------------------------------------------------------------ |
| `~/ledger-src`                                | 開發者                  | 開發者 clone 的 repo，用來取範本與建置腳本。                 |
| `/opt/node-v<版本>`、`/opt/node`              | root                    | Node 官方壓縮檔解開的目錄，`/opt/node` 是指向它的連結。      |
| `/usr/local/bin/ledger-build-release`         | root，755               | 從 repo 複製來的 `ops/deploy/build-release.sh`。             |
| `/opt/ledger/releases/<UTC 時間>-<短 commit>` | 建好後 root:ledger，750 | 每次建置 1 個發布目錄。目錄內的 `RELEASE` 檔記建置設定。     |
| `/opt/ledger/releases`                        | root:ledger-build，1775 | 建置帳號能建新目錄，但刪不掉 root 擁有的目錄（sticky bit）。 |
| `/opt/ledger/current`                         | root                    | 「目前版本」連結，指向某個發布目錄。                         |
| `/etc/ledger/api.env`                         | ledger，600             | API 環境設定。                                               |
| `/etc/ledger/web-build.env`                   | root:ledger-build，640  | Web 建置設定（B 段）。                                       |
| `/srv/backup`                                 | root:postgres，750      | 只讓 `postgres` 進入下面的 NAS 掛載點（R5）。                |
| `/srv/backup/ledger`                          | NAS 決定                | NAS 的 NFS 掛載點。                                          |

### 範本

| 範本                                        | 裝到                                         |
| ------------------------------------------- | -------------------------------------------- |
| `ops/deploy/sshd-ledger.conf.example`       | `/etc/ssh/sshd_config.d/00-ledger.conf`      |
| `ops/deploy/nftables.conf.example`          | `/etc/nftables.conf`                         |
| `ops/deploy/postgresql-ledger.conf.example` | `/etc/postgresql/18/main/conf.d/ledger.conf` |
| `ops/deploy/ledger-api.env.example`         | `/etc/ledger/api.env`                        |
| `ops/deploy/ledger-api.service.example`     | `/etc/systemd/system/ledger-api.service`     |
| `ops/deploy/web-build.env.example`          | `/etc/ledger/web-build.env`（B 段）          |
| `ops/deploy/nginx-ledger.conf.example`      | `/etc/nginx/sites-available/ledger`（B 段）  |
| `ops/deploy/build-release.sh`               | `/usr/local/bin/ledger-build-release`        |

## 1. A 段：建 VM

### 1.1 在 Proxmox 建 VM（決策 531）

1. 機器類型 q35，韌體 UEFI（OVMF），不開 Secure Boot。
2. 2 vCPU，CPU 類型 `host`。記憶體 4 GB，不開 ballooning。
3. 磁碟 60 GB thin。控制器用 VirtIO SCSI single，磁碟開 discard 與 iothread。
4. 選項開 QEMU Guest Agent。
5. 開機順序排在 NAS 的 VM 之後。啟動延遲設在 NAS 的 VM 上：Proxmox 的延遲是「這台開機後，等多久才開下一台」。
6. 作業系統類型選 Linux（`6.x - 2.6 Kernel`）。

### 1.2 安裝 Debian 13

1. 不裝桌面。軟體只選「SSH server」與「standard system utilities」。網路在安裝程式裡設成固定 IP，防火牆與 NFS 的允許清單都靠這個位址。
2. 分割用 LVM，另切 2～4 GB swap。
3. 安裝時建 `<開發者帳號>`，不設 root 密碼，讓這個帳號用 sudo。
4. 開機後安裝基本工具：

   ```sh
   sudo apt update && sudo apt full-upgrade
   sudo apt install git curl ca-certificates xz-utils qemu-guest-agent
   sudo systemctl enable --now qemu-guest-agent
   ```

5. clone repo，之後的範本都從這裡取：

   ```sh
   git clone https://github.com/<擁有者>/<repo>.git ~/ledger-src
   ```

### 1.3 SSH 只收金鑰（決策 532 (a)）

先從開發者電腦放公鑰，確認能用金鑰登入。下面的設定會關掉密碼登入，金鑰沒放好會被鎖在外面。被鎖時從 Proxmox 主控台登入修正。

1. 在開發者電腦執行 `ssh-copy-id <開發者帳號>@<VM 位址>`。Windows 沒有 `ssh-copy-id`，在 PowerShell 改用：

   ```powershell
   type $env:USERPROFILE\.ssh\id_ed25519.pub | ssh <開發者帳號>@<VM 位址> "mkdir -p ~/.ssh && chmod 700 ~/.ssh && cat >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys"
   ```

2. 在 VM 安裝設定，並把 `AllowUsers` 改成實際帳號：

   ```sh
   sudo install -o root -g root -m 644 ~/ledger-src/ops/deploy/sshd-ledger.conf.example /etc/ssh/sshd_config.d/00-ledger.conf
   sudoedit /etc/ssh/sshd_config.d/00-ledger.conf
   sudo sshd -t
   sudo sshd -T | grep -Ei 'passwordauth|kbdinteractive|permitroot|allowusers'
   sudo systemctl reload ssh
   ```

3. 不關目前的連線，另開 1 個終端機用金鑰登入，確認成功。

### 1.4 防火牆（決策 532 (b)）

先建立防火牆規則引用的 [2 個匯入服務帳號](import-recognizer.md#服務帳號)。既有主機依[防火牆維護](import-recognizer.md#防火牆維護)保留原規則並更新。首次安裝執行下列指令。

```sh
getent passwd ledger-import-recognizer >/dev/null && getent passwd ledger-upload-gate >/dev/null || exit 1
sudo apt install nftables
sudo install -o root -g root -m 644 ~/ledger-src/ops/deploy/nftables.conf.example /etc/nftables.conf
sudoedit /etc/nftables.conf      # 填 ADMIN_HOSTS，保留 WEB_NETS 定義及規則的註解
sudo nft -c -f /etc/nftables.conf &&
sudo systemctl enable --now nftables &&
sudo nft list ruleset
```

`nft -c` 沒有輸出才套用。套用後同樣另開終端機確認 SSH 能連。

### 1.5 自動安全更新（決策 532 (c)）

Debian 預設的設定也會裝一般的版本更新。下面的檔案清掉預設清單，只留安全更新，並關掉自動重開機。

```sh
sudo apt install unattended-upgrades
sudo tee /etc/apt/apt.conf.d/52ledger-unattended >/dev/null <<'EOF'
#clear Unattended-Upgrade::Origins-Pattern;
Unattended-Upgrade::Origins-Pattern {
  "origin=Debian,codename=${distro_codename}-security,label=Debian-Security";
  "origin=Debian,codename=${distro_codename},label=Debian-Security";
};
Unattended-Upgrade::Automatic-Reboot "false";
EOF
sudo dpkg-reconfigure -plow unattended-upgrades   # 選 Yes，啟用每日執行
sudo unattended-upgrade --dry-run --debug 2>&1 | grep -E 'Allowed origins|Automatic-Reboot'
```

PGDG 套件庫的 PostgreSQL 小版本不在自動更新範圍。開發者在人工檢查時手動更新（§5）。

### 1.6 PostgreSQL 18（決策 533）

1. 加 PGDG 套件庫並安裝。`apt.postgresql.org.sh` 是 PostgreSQL 官方提供的設定腳本，由 `postgresql-common` 套件附帶：

   ```sh
   sudo apt install postgresql-common
   sudo /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh
   sudo apt install postgresql-18
   ```

2. 裝參數檔，重啟後確認：

   ```sh
   sudo install -o root -g root -m 644 ~/ledger-src/ops/deploy/postgresql-ledger.conf.example /etc/postgresql/18/main/conf.d/ledger.conf
   sudo systemctl restart postgresql
   sudo -u postgres psql -c 'SHOW shared_buffers;' -c 'SHOW listen_addresses;'
   sudo ss -ltnp | grep 5432
   ```

3. 確認 `ss` 只顯示本機位址。資料庫在 B0 段建（§2.5），建時指定 `builtin` locale。

### 1.7 NAS 的 NFS 掛載（決策 531 (e)）

先在 NAS 上準備匯出的目錄：

1. 建 1 個專用帳號，只給這份備份用。
2. 建 1 個專用的 dataset，擁有者是這個帳號，權限 700，關掉 `exec`。
3. 空間上限用 `refquota` 設，它只算這個 dataset 自己的資料，不含快照。
4. 建 NFS 匯出，只允許這台 VM 的位址，Mapall 設成這個專用帳號。不要開「允許非 root 掛載」（Allow non-root mount），否則 VM 上的一般帳號可以不經過下面的目錄權限，直接連 NAS。

再回到 VM 掛載。`nofail` 讓 NAS 沒開時 VM 照樣開機。`x-systemd.automount` 讓第一次存取目錄時才掛上。

```sh
sudo apt install nfs-common
sudo install -d -o root -g postgres -m 0750 /srv/backup
sudo mkdir /srv/backup/ledger
echo '<NAS 位址>:<NAS 匯出路徑>  /srv/backup/ledger  nfs  nofail,x-systemd.automount,x-systemd.mount-timeout=30,_netdev,noatime  0  0' | sudo tee -a /etc/fstab
sudo systemctl daemon-reload
sudo systemctl restart remote-fs.target
sudo ls /srv/backup/ledger
sudo findmnt -T /srv/backup/ledger
```

`findmnt` 的 FSTYPE 要是 `nfs` 或 `nfs4`。NAS 關機時不要用 `ls` 或 `findmnt -T` 檢查，它們會觸發掛載並等到逾時。改看 `grep /srv/backup/ledger /proc/mounts`。

Mapall 讓 NAS 把 VM 上每個帳號都當成同一個專用帳號，所以掛載點本身的權限擋不住 VM 上的其他帳號。上層的 `/srv/backup` 因此只讓 `postgres` 群組進入，其他帳號（例如 `ledger`、`ledger-build`）連目錄都進不去。管理帳號看這個目錄要加 `sudo`。在 VM 上 `stat` 掛載點，擁有者會印 `UNKNOWN`，因為 VM 沒有和 NAS 專用帳號同編號的帳號，這是正常的。

### 1.8 Proxmox 整機備份

在 Proxmox 的「資料中心 → 備份」確認每日工作包含新 VM。

### 1.9 A 段驗收（SC-VM1～SC-VM5）

| 條件   | 指令或做法                                                                                                                                                       |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SC-VM1 | Proxmox 上 `qm config <vmid>`、`qm agent <vmid> ping`。VM 內 `sudo swapon --show`。                                                                              |
| SC-VM2 | 用密碼與 root 各登入 1 次，都被拒絕。從其他區網裝置連 22 埠，連不上。`sudo nft list ruleset`。`apt-config dump \| grep -E 'Origins-Pattern\|Automatic-Reboot'`。 |
| SC-VM3 | `sudo -u postgres psql -c 'SELECT version();'`。`sudo ss -ltnp \| grep 5432`。locale 在 §2.5 建庫後驗。                                                          |
| SC-VM4 | `sudo findmnt -T /srv/backup/ledger`。關 NAS 後重開 VM，確認 SSH 能登入（這時只看 `/proc/mounts`）。NAS 開回後 `sudo ls /srv/backup/ledger`。                    |
| SC-VM5 | 隔天看 Proxmox 備份紀錄有這台 VM。                                                                                                                               |

## 2. B0 段：只聽本機的 API

### 2.1 帳號與目錄

```sh
sudo useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin ledger
sudo useradd --system --create-home --home-dir /var/lib/ledger-build --shell /usr/sbin/nologin ledger-build
sudo install -d -o root -g root -m 755 /opt/ledger /etc/ledger
sudo install -d -o root -g ledger-build -m 1775 /opt/ledger/releases
```

`ledger-build` 的家目錄放 pnpm 的套件快取與 corepack（Node 附帶的套件管理器啟動工具）下載的 pnpm。

### 2.2 Node 與 pnpm（決策 534 (g)）

1. 版本照 repo 的 `.node-version`。下載官方壓縮檔，比對 SHA-256 後解開：

   ```sh
   NODE_VERSION="$(cat ~/ledger-src/.node-version)"
   cd "$(mktemp -d)"
   curl -fsSLO "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz"
   curl -fsSLO "https://nodejs.org/dist/v${NODE_VERSION}/SHASUMS256.txt"
   grep " node-v${NODE_VERSION}-linux-x64.tar.xz\$" SHASUMS256.txt | sha256sum -c -
   sudo mkdir "/opt/node-v${NODE_VERSION}"
   sudo tar -xJf "node-v${NODE_VERSION}-linux-x64.tar.xz" -C "/opt/node-v${NODE_VERSION}" --strip-components=1 --no-same-owner
   sudo ln -sfn "/opt/node-v${NODE_VERSION}" /opt/node
   /opt/node/bin/node --version
   ```

2. 用 corepack 建 `pnpm` 指令。實際的 pnpm 版本由 repo 的 `packageManager` 決定，corepack 第一次執行時下載：

   ```sh
   sudo env PATH=/opt/node/bin:/usr/bin:/bin /opt/node/bin/corepack enable --install-directory /opt/node/bin pnpm
   ```

   `corepack` 本身用 Node 執行。`sudo` 的 PATH 沒有 `/opt/node/bin`，所以要明確指定。

### 2.3 建置

1. 安裝建置腳本。腳本改版時，先在 `~/ledger-src` 執行 `git pull`，看過差異再重裝：

   ```sh
   sudo install -o root -g root -m 755 ~/ledger-src/ops/deploy/build-release.sh /usr/local/bin/ledger-build-release
   ```

2. 取 `main` 最新的完整 commit，確認 GitHub 上這個 commit 的 CI 已跑完：

   ```sh
   git -C ~/ledger-src pull --ff-only
   COMMIT="$(git -C ~/ledger-src rev-parse origin/main)"
   ```

3. 用建置帳號建置。換 Node 時先依 §4 設定 `NODE_BIN`。B0 段不加 `--web`，B 段起一律加：

   ```sh
   sudo -u ledger-build -H env PATH="${NODE_BIN:-/opt/node/bin}:/usr/bin:/bin" LEDGER_REPO=<擁有者>/<repo> /usr/local/bin/ledger-build-release "$COMMIT"
   ```

   腳本依序做下面的事，任一步失敗就中止，並刪掉做到一半的目錄：
   - 查 GitHub 上這個 commit 的檢查結果。全部完成、沒有失敗，而且「Lint, typecheck, test, build」成功，才繼續。
   - clone 到新的發布目錄，確認 commit 在 `main` 上。
   - 確認 Node 與 pnpm 版本和 repo 指定的一致。
   - 照決策 534 (c) 的順序建置，建置時不設 `NODE_ENV`。
   - 含辨識時，用同一個 Node 與快取保存正式相依清單。
   - 確認 `git status --porcelain` 是空的，再寫 `RELEASE` 檔。

4. 把發布目錄改成 root 擁有，服務帳號只能讀：

   ```sh
   REL=/opt/ledger/releases/<腳本印出的目錄名>
   sudo chown -R root:ledger "$REL"
   sudo chmod -R u=rwX,g=rX,o= "$REL"
   sudo cat "$REL/RELEASE"
   ```

   腳本用複製把套件放進發布目錄，所以改擁有者不會動到建置帳號的套件快取。

   B 段起加了 `--web`，再讓 nginx 讀得到 Web 的檔案。nginx 用 `www-data` 帳號執行，不在 `ledger` 群組：

   ```sh
   sudo chmod o+x "$REL" "$REL/apps" "$REL/apps/web"
   sudo chmod -R o+rX "$REL/apps/web/dist"
   ```

   nginx 只能讀 Web 成品。發布版本包含匯入辨識時，再依下節授權指定的 2 個服務帳號。

#### 匯入服務的發布檔權限

安裝 `acl` 套件後，在 §2.3 的 `chown`、`chmod` 後執行。每次部署與切回都核對。使用建置時的 `NODE_BIN`。舊版缺少 `RECOGNIZER-PACKAGES.json` 時，以新版建置腳本重建該 commit。

下列指令先驗整份清單，再授權。套用出錯時恢復原權限。兩個帳號各用自己的群組，發布檔仍由 root 擁有。[Debian 13 setfacl(1)](https://manpages.debian.org/trixie/acl/setfacl.1.en.html)

```bash
sudo /bin/bash -euo pipefail -s -- "$REL" "${NODE_BIN:-/opt/node/bin}" <<'BASH'
release=$(realpath -e -- "$1")
test "$(dirname -- "$release")" = /opt/ledger/releases
cd "$release"
test -f RECOGNIZER-PACKAGES.json
test ! -L RECOGNIZER-PACKAGES.json
api=apps/api
recognizer=ledger-import-recognizer
gate=ledger-upload-gate

paths=$("$2/node" -e '
  const fs = require("node:fs");
  const path = require("node:path");
  const projects = JSON.parse(fs.readFileSync("RECOGNIZER-PACKAGES.json", "utf8"));
  if (!Array.isArray(projects) || projects.length !== 1) throw Error("清單須包含 1 個 API 專案");
  const [api] = projects;
  const release = process.cwd() + path.sep;
  const store = path.resolve("node_modules/.pnpm") + path.sep;
  const shared = path.resolve("packages/shared");
  const graph = new Map();
  function collect(entry) {
    const directory = entry.path;
    if (!path.isAbsolute(directory) || !path.resolve(directory).startsWith(release) ||
        /[\r\n]/.test(directory)) throw Error("相依路徑不在發布目錄");
    let real;
    try {
      real = fs.realpathSync(directory);
    } catch (error) {
      // pnpm 也會列出本平台未安裝的選用套件。
      if (error.code !== "ENOENT") throw error;
    }
    if (real && (!real.startsWith(release) || /[\r\n]/.test(real) || !fs.statSync(real).isDirectory())) {
      throw Error("相依的實際路徑不符");
    }
    const children = [entry.dependencies, entry.optionalDependencies]
      .flatMap(group => Object.values(group ?? {}).map(collect)).filter(Boolean);
    if (real) {
      // 同一路徑可能另有一份省略子相依的項目。
      const edges = graph.get(real) ?? new Set();
      for (const child of children) edges.add(child);
      graph.set(real, edges);
    }
    return real;
  }
  if (api.name !== "@ledger/api" || collect(api) !== path.resolve("apps/api")) throw Error("發布版不符");
  const installed = new Set();
  function select(directory) {
    if (directory === shared || installed.has(directory)) return;
    if (!directory.startsWith(store)) throw Error("相依路徑不在套件目錄");
    installed.add(directory);
    for (const child of graph.get(directory)) select(child);
  }
  for (const name of ["@ledger/shared", "@nestjs/common", "saxes", "sharp", "yauzl", "zod"]) {
    select(fs.realpathSync(api.dependencies[name].path));
  }
  if (!installed.size) throw Error("缺少執行套件");
  for (const directory of installed) console.log(directory);
')
mapfile -t dependencies <<<"$paths"
both=(/opt/ledger /opt/ledger/releases "$release" apps "$api")
traverse=(packages packages/shared "$api/node_modules" node_modules node_modules/.pnpm)
for directory in "${dependencies[@]}"; do
  parent=$(dirname -- "$directory")
  while [[ "$parent" != "$release/node_modules/.pnpm" ]]; do
    traverse+=("$parent")
    parent=$(dirname -- "$parent")
  done
done
gate_files=("$api/dist/upload-gate.js" "$api"/dist/claude-cli/upload-gate{,-address,-protocol}.js)
trees=("$api/dist" packages/shared/dist "${dependencies[@]}")
manifests=("$api/package.json" packages/shared/package.json)
for target in "${both[@]}" "${traverse[@]}" "${gate_files[@]}" "${trees[@]}" "${manifests[@]}"; do
  test "$(realpath -e -- "$target")" = "$(realpath -ms -- "$target")"
done
getent passwd "$recognizer" >/dev/null
getent passwd "$gate" >/dev/null

backup=$(mktemp)
restore=false
trap 'if $restore && ! setfacl --restore="$backup"; then
  printf "權限還原失敗，保留快照 %s。停止切版。\n" "$backup" >&2
  exit 1
fi
rm -f -- "$backup"' EXIT
trap 'exit 1' HUP INT TERM
getfacl -Pp -- "${both[@]}" "${traverse[@]}" "${manifests[@]}" >"$backup"
getfacl -RPp -- "${trees[@]}" >>"$backup"
restore=true
setfacl -m "u:$recognizer:--x,u:$gate:--x" -- "${both[@]}"
setfacl -m "u:$recognizer:--x" -- "${traverse[@]}"
setfacl -R -P -m "u:$recognizer:r-X" -- "${trees[@]}"
setfacl -m "u:$recognizer:r--" -- "${manifests[@]}"
setfacl -m "u:$gate:--x" -- "$api/dist" "$api/dist/claude-cli"
setfacl -m "u:$gate:r--" -- "$api/package.json" "${gate_files[@]}"
restore=false
BASH
```

核對兩個帳號能切入工作目錄並載入入口。辨識帳號另以 `sharp` 在記憶體產生並讀回 1 張小圖。下列檢查全部成功才能切版。

```bash
(
  set -e
  node_bin=${NODE_BIN:-/opt/node/bin}
  sudo -u ledger-import-recognizer /bin/sh -ec 'cd "$1/apps/api"; exec "$2/node" -' _ "$REL" "$node_bin" <<'JS'
require('./dist/import-recognizer.js');
const sharp = require('sharp');
async function checkImage() {
  const png = await sharp({ create: { width: 2, height: 3, channels: 3, background: 'black' } }).png().toBuffer();
  const { width, height } = await sharp(png).raw().toBuffer({ resolveWithObject: true }).then(result => result.info);
  if (width !== 2 || height !== 3) throw Error('圖片讀回失敗');
  console.log('sharp 2x3 OK');
}
checkImage().catch(() => { console.error('sharp check failed'); process.exitCode = 1; });
JS
  sudo -u ledger-upload-gate /bin/sh -ec 'cd "$1/apps/api"; exec "$2/node" -e "$3"' _ "$REL" "$node_bin" 'require("./dist/upload-gate.js")'
  sudo -u nobody test ! -r "$REL/apps/api/dist/upload-gate.js"
  sudo getfacl -cp "$REL/apps/api/dist/import-recognizer.js" "$REL/apps/api/dist/upload-gate.js"
)
```

### 2.4 API 環境設定（決策 536）

1. 建空檔並設好權限，再照 `ops/deploy/ledger-api.env.example` 填值：

   ```sh
   sudo install -o ledger -g ledger -m 600 /dev/null /etc/ledger/api.env
   sudoedit /etc/ledger/api.env
   ```

2. `JWT_SECRET` 用 `openssl rand -base64 48` 產生，存進密碼管理器。
3. 值不加引號、不含空白與 `$`。systemd 與 §2.5 的 `bash` 都要讀這個檔，兩邊解析引號的方式不同。

### 2.5 資料庫（決策 533）

1. 建角色與資料庫。密碼用 `openssl rand -hex 24` 產生，只有英數字，寫進 `DATABASE_URL` 不用編碼：

   ```sh
   sudo -u postgres createuser --pwprompt ledger
   sudo -u postgres createdb --owner=ledger --template=template0 --encoding=UTF8 --locale-provider=builtin --locale=C.UTF-8 ledger
   sudo -u postgres psql -c "SELECT datname, datlocprovider, datlocale, datcollate, datctype FROM pg_database WHERE datname = 'ledger';"
   ```

2. 把角色與密碼填進 `/etc/ledger/api.env` 的 `DATABASE_URL`，資料庫名填 `ledger`。
3. 用發布目錄的 Prisma 建表。指令從 `api.env` 讀 `DATABASE_URL`，不把連線字串打在指令列：

   ```sh
   sudo -u ledger env PATH=/opt/node/bin:/usr/bin:/bin bash -c 'set -a && . /etc/ledger/api.env && set +a && cd "$1" && node_modules/.bin/prisma migrate deploy && node_modules/.bin/prisma migrate status' _ "$REL/apps/api"
   ```

### 2.6 systemd 服務（決策 535）

```sh
sudo install -o root -g root -m 644 ~/ledger-src/ops/deploy/ledger-api.service.example /etc/systemd/system/ledger-api.service
sudo ln -s "$REL" /opt/ledger/current.new && sudo mv -T /opt/ledger/current.new /opt/ledger/current
sudo systemctl daemon-reload
sudo systemctl enable --now ledger-api
systemctl status ledger-api --no-pager
```

API 起不來時看 `journalctl -u ledger-api -n 50 --no-pager`。原因是沙箱選項時，一次拿掉 1 個選項重試，拿掉的選項記在 plan §7。

### 2.7 B0 段驗收（SC-VM6～SC-VM8）

```sh
systemctl is-active ledger-api
sudo ss -ltnp | grep 3000                         # 只有 127.0.0.1:3000
PID="$(systemctl show -p MainPID --value ledger-api)"
sudo readlink -f "/proc/$PID/cwd"                 # 指向目前發布目錄下的 apps/api
sudo kill -9 "$PID"; sleep 8; systemctl is-active ledger-api
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3000/docs        # 404
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3000/docs-json   # 404
sudo stat -c '%U %a %n' /etc/ledger/api.env      # ledger 600
```

- SC-VM6 要用 2 個不同的 commit 各建 1 次，再照 [§3.4](#34-切回前一版只限沒有-migration-的版本) 切到前 1 版、切回來。
- SC-VM7 第 5 項與 SC-VM8 的註冊、登入、新增交易，用合成資料以 `curl` 呼叫 `/api/auth/register`、`/api/auth/login` 等端點。完整指令在 VB0 驗收時提供，結果記在 plan §7。

## 3. 部署新版

先依 §2.3 建置。換 Node 時先依 §4 準備新版。一般部署、執行 migration、切回與換 Node 都走 §3.2。

### 3.1 判斷有沒有 migration

依 §3.2 第 1 步設定目標發布目錄與 Node，再查正式資料庫。

```sh
sudo -u ledger env PATH="${NODE_BIN:-/opt/node/bin}:/usr/bin:/bin" bash -c 'set -a && . /etc/ledger/api.env && set +a && cd "$1" && node_modules/.bin/prisma migrate status' _ "$REL/apps/api"
```

顯示 `Database schema is up to date` 時直接走 §3.2。列出待執行的 migration 時，在停接後執行 §3.3。

### 3.2 共用維護流程

1. 設 `REL` 為目標發布目錄。依該版 `RELEASE` 的 `node=v<版本>` 設定 `NODE_BIN=/opt/node-v<版本>/bin`，並核對 `"$NODE_BIN/node" --version`。目標版含辨識時，完成[發布檔權限](#匯入服務的發布檔權限)。
2. 依[停接](import-recognizer.md#停接)停止匯入。一般維護記錄原模式。核對補件退版維持 `IMPORT_ENABLED=false`，不使用原模式。以 `systemctl cat ledger-upload-gate{.service,-control.socket,-data.socket} ledger-import-recognizer{.socket,@.service} >/dev/null` 核對 5 個單元都已安裝。再核對 `findmnt --mountpoint /var/lib/ledger-import` 與 T15e 驗收紀錄，確認主機已完成設定。若主機未就緒或目標版沒有辨識接線，將 `IMPORT_ENABLED` 設為 `false` 並清空 `IMPORT_RECOGNIZER_SOCKET`。用下列指令記錄原發布目錄與 Node。需要 migration 時，再完成 §3.3。

   ```bash
   PREV="$(readlink -e /opt/ledger/current)" && PREV_NODE="$(readlink -e /opt/node)" &&
   printf '原發布目錄：%s\n原 Node：%s\n' "$PREV" "$PREV_NODE"
   ```

3. 確認已記錄原路徑。停止 API，再切換並核對兩條連結。整段成功才繼續。

   ```bash
   (
     set -eu
     release=$(readlink -e "$REL")
     node=$(readlink -e "$(dirname -- "$NODE_BIN")")
     test -n "$PREV" && test -n "$PREV_NODE" || exit 1
     sudo systemctl stop ledger-api

     replace_link() {
       sudo ln -sfnT -- "$2" "$1.new" && sudo mv -T -- "$1.new" "$1"
     }
     check_links() {
       test "$(readlink -e /opt/ledger/current)" = "$1" &&
       test "$(readlink -e /opt/node)" = "$2"
     }
     if replace_link /opt/ledger/current "$release" &&
        replace_link /opt/node "$node" && check_links "$release" "$node"; then
       exit 0
     fi

     restored=1
     replace_link /opt/ledger/current "$PREV" || restored=0
     replace_link /opt/node "$PREV_NODE" || restored=0
     if check_links "$PREV" "$PREV_NODE" && test "$restored" = 1; then
       printf '切換失敗，已恢復原連結。API 維持停止。\n' >&2
     else
       printf '恢復失敗，API 維持停止。原發布目錄：%s；原 Node：%s\n' "$PREV" "$PREV_NODE" >&2
     fi
     exit 1
   )
   ```

4. 執行 `sudo systemctl start ledger-api`。依 §2.7 核對服務、監聽位址、工作目錄、文件端點和設定檔權限。略過強制終止與切版演練。
5. 核對補件退版略過本步，回[期限及清空檢查](#期限及清空檢查)。其他切版只有在目標版有辨識接線，且主機已裝好匯入單元並完成設定時，才依[恢復原模式](import-recognizer.md#恢復原模式)辦理。任一條件不成立時，匯入與辨識維持關閉，切版到第 4 步完成。首次開放依 [§9.1](#91-首次開放)辦理。

切換連結失敗時保持停接和 API 停止。沒有 migration 時，先確認兩條連結已恢復到記錄的原路徑。核對補件退版以 `IMPORT_ENABLED=false` 啟動 API，回[切版與重新開放](#切版與重新開放)。其他維護可恢復原設定並啟動舊版。已執行 migration 時，依 §3.3 先還原。新版已啟動才發現問題時，沒有 migration 就依 §3.4 切回。

維護途中若主機重開，API 會自動啟動。先停 API，核對兩條連結是同一版再繼續。

### 3.3 有 migration（決策 534 (h)）

在 §3.2 停接完成後執行。舊版不一定能使用新的資料庫結構。執行 migration 後若須退回，保持 API 停止，先依 [R5 還原](backup-restore.md#4-還原決策-393)恢復資料庫。到 R5 §4.5 時，依 §3.2 第 3 步切換並核對備份對應的發布版與 Node，再依 R5 啟動。

1. 先用 `systemctl cat ledger-backup.service >/dev/null` 與 `findmnt --mountpoint /srv/backup/ledger --types nfs,nfs4` 核對備份單元和掛載點。兩項通過才用 `sudo systemctl stop ledger-api` 停止寫入。
2. 手動備份。確認結果是 `success`。

   ```sh
   sudo systemctl start ledger-backup.service &&
   systemctl show -p Result --value ledger-backup.service
   ```

3. 用目標發布版與 Node 執行 migration。成功後回 §3.2 第 3 步。

   ```sh
   sudo -u ledger env PATH="$NODE_BIN:/usr/bin:/bin" bash -c 'set -a && . /etc/ledger/api.env && set +a && cd "$1" && node_modules/.bin/prisma migrate deploy' _ "$REL/apps/api"
   ```

`ledger-backup.service` 在 R5 安裝。R5 裝好前，正式資料庫只有合成資料。

### 3.4 切回前一版（只限沒有 migration 的版本）

已配置匯入時，先核對 §9.3 的暫存相容條件。把 `REL` 設為 `$PREV`，或從 `/opt/ledger/releases` 選定前一版。用該版的 `RELEASE` 決定 `NODE_BIN`，再走 §3.2。

核對補件退版只走 §3.2 第 1 至 4 步。接著回 [§9.3 的期限及清空檢查](#期限及清空檢查)，維持匯入停用。

### 3.5 清掉舊版

至少保留目前版本與前 1 版（決策 534 (f)）。刪之前確認不是目前版本：

```sh
readlink -f /opt/ledger/current
ls -1 /opt/ledger/releases
sudo rm -rf /opt/ledger/releases/<要刪的目錄>
```

## 4. Node 與 pnpm 升級

照 §2.2 的下載與解壓指令將 Node 裝到獨立目錄，略過切連結的指令。為新版準備 pnpm 啟動指令，再依 §2.3 建置。

```sh
NODE_BIN=/opt/node-v<新版本>/bin
sudo env PATH="$NODE_BIN:/usr/bin:/bin" "$NODE_BIN/corepack" enable --install-directory "$NODE_BIN" pnpm
```

等 §3.2 維護流程才切連結。舊版 Node 保留到前一版發布目錄刪除為止。Corepack 依 `packageManager` 取得固定版 pnpm，實際版本記在 `RELEASE`。

## 5. 人工檢查（決策 543）

開發者每 2～3 天檢查 1 次：

```sh
systemctl is-active ledger-api
systemctl --failed --no-pager
journalctl -u ledger-api --since '3 days ago' -p warning --no-pager
test -f /run/reboot-required && cat /run/reboot-required.pkgs
apt list --upgradable 2>/dev/null
sudo df -h / /srv/backup/ledger
```

- 有待重開機的更新：找方便的時間 `sudo reboot`，開機後確認 API 正常。
- 有 PostgreSQL 小版本更新：`sudo apt upgrade`，再確認 API 正常。大版本升級另外處理（R5 決策 394 (b)）。
- 備份狀態照 [備份與還原](backup-restore.md) §2 檢查。
- `age` 是官方執行檔，不會隨 `apt` 更新。執行 `age --version`，再看 [age 發行頁](https://github.com/FiloSottile/age/releases) 有沒有新版。有安全修正時，照 [備份與還原](backup-restore.md) §1.2 換成新版，雜湊值改用新版公布的值。
- B 段起加查憑證到期日：`sudo certbot certificates`。

## 6. B 段：Web、nginx、HTTPS

網域租好後才做這一章（決策 539 (f)）。內容照 plan §2.4。照下面的順序做：先取憑證，nginx 設定要讀憑證檔。

`<網域>` 指記帳服務用的完整名稱，也就是中性子網域，不是主網域（決策 539 (g)）。

先做 §6.4 第 1 步裝 nginx，再取憑證。nginx 沒裝時，第 1 次取憑證的 deploy hook 會報 `Unit nginx.service not found`。憑證照樣存下，不用重來。

這一章在 VM 上新增的檔案：

| 路徑                                   | 擁有者與權限           | 用途                                     |
| -------------------------------------- | ---------------------- | ---------------------------------------- |
| `/etc/letsencrypt/dns-<服務商>.ini`    | root，600              | DNS API token（決策 539 (d)、540）。     |
| `/etc/letsencrypt/live/<網域>/`        | certbot 管理           | 憑證與私鑰。                             |
| `/etc/letsencrypt/renewal/<網域>.conf` | certbot 管理           | 續期設定，記有 deploy hook。             |
| `/etc/nginx/sites-available/ledger`    | root，644              | 站台設定，`sites-enabled` 有連結指向它。 |
| `/etc/ledger/web-build.env`            | root:ledger-build，640 | Web 建置設定。                           |

### 6.1 網域與 DNS token

1. 網域與 DNS 服務照 plan §2.6 選，首選 deSEC。網域與子網域不用真名、專案名，因為憑證會公開記在 CT log（決策 539 (g)）。主網域留給以後的首頁。記帳用 1 個中性子網域，公開 DNS 不加這個子網域的紀錄。
2. 在 DNS 服務建 1 個憑證驗證專用的 token，只能改 `_acme-challenge.<網域>` 的 TXT 紀錄（決策 539 (i)）。每個服務各用 1 個 token，不共用。
   - deSEC：用 token 的權限政策限定子網域名稱與紀錄類型。預設規則不給寫入，例外規則的 Subname 填 `_acme-challenge.<子網域名稱>`，類型 TXT。建立、刪除網域與管理 token 的權限都關閉。
   - deSEC 的閒置期限（Maximum unused period）要大於續期間隔 60 天。VM 停用超過閒置期限時，token 會失效，要重建。
   - Cloudflare：另開 1 個專用 zone，原網域的 `_acme-challenge` 用 CNAME 指過去，token 只給專用 zone。Debian 13 的 Cloudflare 外掛不會跟著 CNAME 改專用 zone（plan §2.6），要用這個做法得換工具，所以本案選 deSEC。
3. token 存進密碼管理器（決策 540 (b)）。WireGuard 端點的 DDNS 不用這個 token，改用 No-IP 的 DDNS Key（決策 539 (h)、plan §2.7）。

### 6.2 憑證（決策 539）

1. 裝 certbot 與對應的 DNS 外掛，套件名稱見 plan §2.6：

   ```sh
   sudo apt install certbot python3-certbot-dns-<服務商>
   ```

2. 建 token 檔，再照外掛說明填入 token。deSEC 外掛的格式是 `dns_desec_token = <token>`：

   ```sh
   sudo install -d -o root -g root -m 755 /etc/letsencrypt
   sudo install -o root -g root -m 600 /dev/null /etc/letsencrypt/dns-<服務商>.ini
   sudoedit /etc/letsencrypt/dns-<服務商>.ini
   ```

3. 取憑證。第 1 次執行會問 email 與服務條款。續期成功後，deploy hook 重新載入 nginx（決策 539 (e)）。先加 `--dry-run` 跑 1 次：它向 Let's Encrypt 的測試環境申請，不存憑證，也不占正式環境的申請次數上限。成功後拿掉 `--dry-run` 再跑。deSEC 外掛預設只等 80 秒讓紀錄傳播，實測會失敗，要加 `--dns-desec-propagation-seconds 180`：

   ```sh
   sudo certbot certonly --authenticator dns-<服務商> --dns-<服務商>-credentials /etc/letsencrypt/dns-<服務商>.ini -d <網域> --dns-desec-propagation-seconds 180 --deploy-hook "systemctl reload nginx"
   ```

4. 確認憑證、續期排程與 hook：

   ```sh
   sudo certbot certificates
   systemctl list-timers certbot.timer --no-pager
   sudo grep -E 'renew_hook|propagation' /etc/letsencrypt/renewal/<網域>.conf   # systemctl reload nginx、180
   ```

### 6.3 Web 建置（決策 536 (d)）

1. 建 Web 建置設定，照 `ops/deploy/web-build.env.example` 填網域：

   ```sh
   sudo install -o root -g ledger-build -m 640 /dev/null /etc/ledger/web-build.env
   sudoedit /etc/ledger/web-build.env
   ```

2. 確認 `/etc/ledger/api.env` 的 `CORS_ORIGIN` 是 `https://<網域>`。改過時，下一步切換版本會重啟 API。
3. 照 §2.3 建置，這次起一律加 `--web`。第 4 步的 `www-data` 權限也要做。
4. 照 §3 切到新版。

### 6.4 nginx（決策 537）

1. 安裝。Debian 套件裝好會啟動附帶的預設站台，port 80 還被防火牆擋著：

   ```sh
   sudo apt install nginx
   ```

2. 裝站台設定，換掉 `<網域>` 與 `<API 埠>`，再停用預設站台：

   ```sh
   sudo install -o root -g root -m 644 ~/ledger-src/ops/deploy/nginx-ledger.conf.example /etc/nginx/sites-available/ledger
   sudoedit /etc/nginx/sites-available/ledger
   sudo ln -s /etc/nginx/sites-available/ledger /etc/nginx/sites-enabled/ledger
   sudo rm /etc/nginx/sites-enabled/default
   ```

3. 檢查語法再套用：

   ```sh
   sudo nginx -t
   sudo systemctl reload nginx
   ```

   `nginx -t` 印出 `test is successful` 才套用。

### 6.5 防火牆與家中 DNS

1. 開 80 與 443。填寫 `WEB_NETS`，一起取消定義與 Web 入站規則的註解。既有主機依[防火牆維護](import-recognizer.md#防火牆維護)核對要保留的規則。只改入站時可直接重載。

   ```sh
   sudoedit /etc/nftables.conf
   sudo nft -c -f /etc/nftables.conf &&
   sudo systemctl reload nftables &&
   sudo nft list ruleset
   ```

   `nft -c` 沒有輸出才套用。套用後另開終端機確認 SSH 能連。

2. 把 `WEB_NETS` 的網段遮蔽後記到 plan §7。開發者確認這些網段只有信任的裝置（SC-VM9 第 4 項）。
3. 在家中路由器的 DNS 加 1 筆紀錄，把 `<網域>` 指到 VM 的區網位址。VM 的區網位址先在路由器做 DHCP 保留，位址才不會變。公開的 DNS 不加指向 VM 的紀錄。
4. WireGuard 的用戶端設定把 DNS 指到家中路由器，連上時才查得到 `<網域>`。路由器位址要在用戶端的 `AllowedIPs` 範圍內，否則 DNS 查詢不會走 WireGuard。
   - 用戶端的 Endpoint 填 DDNS 名稱，不填 IP（決策 538 (d)、plan §2.7）。家中 IP 改變後，關掉再開 WireGuard 就會重新解析。
5. 路由器不設任何轉送到 VM 的規則（SC-VM12）。

### 6.6 B 段驗收（SC-VM9～SC-VM13）

在 VM 上：

```sh
sudo nginx -T 2>/dev/null | grep -E 'X-Forwarded-For|proxy_read_timeout'   # $remote_addr、90s
sudo stat -c '%U %a %n' /etc/letsencrypt/dns-<服務商>.ini                  # root 600
sudo certbot renew --dry-run --run-deploy-hooks
sudo journalctl -u nginx --since '-10 min' --no-pager | grep -i reload   # 剛才有 Reloaded
```

`certbot renew --dry-run` 預設不跑 deploy hook，`--run-deploy-hooks` 讓它跑，才驗得到 nginx 會重新載入。Debian 13 的 certbot 4.0.0 支援這個選項。

在家中區網的電腦上（Git Bash）：

```sh
curl -sI http://<網域>/ | grep -i '^location'                       # https://<網域>/
for p in /docs /docs/ /docs-json /docs-yaml; do curl -s -o /dev/null -w "$p %{http_code}\n" "https://<網域>$p"; done   # 都是 404
for p in /api /api/ /api/no-such-path; do curl -s "https://<網域>$p"; echo; done   # API 的 JSON，不是 HTML
curl -s "https://<網域>/transactions" | head -c 100; echo           # 首頁的 HTML
curl -sI "https://<網域>/" | grep -iE 'content-security-policy|x-frame-options'
curl -sI "https://<網域>/api/no-such-path" | grep -iE 'referrer-policy|x-content-type-options'
```

同樣的檢查，PowerShell 版。PowerShell 的 `curl` 是別的指令，要寫 `curl.exe`：

```powershell
curl.exe -sI http://<網域>/ | Select-String '^location'
foreach ($p in '/docs','/docs/','/docs-json','/docs-yaml') { curl.exe -s -o NUL -w "$p %{http_code}`n" "https://<網域>$p" }
foreach ($p in '/api','/api/','/api/no-such-path') { curl.exe -s "https://<網域>$p"; '' }
(curl.exe -s "https://<網域>/transactions" | Out-String).Substring(0, 100)
curl.exe -sI "https://<網域>/" | Select-String 'content-security-policy|x-frame-options'
curl.exe -sI "https://<網域>/api/no-such-path" | Select-String 'referrer-policy|x-content-type-options'
```

回應標頭的 CSP 只有 `frame-ancestors 'none'`。`connect-src` 等其他 CSP 規則在建置時寫進 `index.html` 的 `<meta>`，要看 HTML 才找得到。

- SC-VM9：家中區網的電腦與手機用瀏覽器開 `https://<網域>`，沒有憑證警告。手機改用行動網路並連上 WireGuard，登入後新增 1 筆交易。斷開 WireGuard 後連不上。
- SC-VM10：上面的 `curl` 結果。深層網址再用瀏覽器開 1 次，確認前端顯示該頁。
- SC-VM12：從家外、不連 WireGuard 的裝置掃家中公網 IP，記帳 VM 沒有任何埠可連。路由器沒有轉送到 VM 的規則。
  - 2026-12-13 的做法：在 Google Cloud Shell 裝 nmap，對 DDNS 名稱先掃常用的埠，再掃全部 TCP 埠。DDNS 名稱解析到家中公網 IP。Cloud Shell 閒置會斷線，用 `nohup` 在背景跑，`-oN` 把結果寫檔。看完刪掉結果檔。

    ```sh
    sudo apt-get install -y nmap
    nmap -Pn -p 22,80,443,3000,5173,5432,8006 -oN ~/scan-key.txt <DDNS 名稱>
    nohup nmap -Pn -p- --open --min-rate 2000 --max-retries 1 -oN ~/scan-full.txt <DDNS 名稱> >/dev/null 2>&1 &
    ```

  - 不掃 UDP。WireGuard 的 UDP 埠由路由器接收，不會轉到 VM。
- 結果遮蔽網域、IP 後記到 plan §7。

## 7. 從零重建

C 段用這一章驗證文件（決策 542）。照下面的順序執行，服務帳號依 §1.4 的連結建立：

1. §1 A 段，§2 B0 段，§6 B 段。依 §1.4 先核對匯入服務帳號，再載入防火牆。
2. 照 [備份與還原](backup-restore.md) §4 從 Google Drive 的備份還原。
3. 驗收 SC-VM1～SC-VM13，與 R5 的 SC-BK14。

演練用 VM 要和正式環境隔開（決策 542 (e)～(g)）：

- 不掛正式的 NAS 備份區，不啟用備份排程，不加入 Proxmox 整機備份排程。
- 不授權 Google Drive。開發者在自己的電腦下載、解密備份，再複製到演練用 VM。私鑰不留在演練用 VM。
- 不用正式 VM 的 IP 與 DDNS 名稱。不改家中 DNS，演練用電腦改 hosts 檔。
- certbot 加 `--staging`。
- 演練完先撤銷演練用的暫時授權，再刪掉演練用 VM。

文件缺步驟或寫錯時，先修文件再繼續。修正用 docs PR，也套回正式 VM。

## 8. 演練紀錄

| 日期 | 類型 | 發布 commit | API 恢復時刻 | 完整服務恢復時刻 | 文件修正 | 結果 |
| ---- | ---- | ----------- | ------------ | ---------------- | -------- | ---- |

## 9. 交易匯入的磁碟與開機放行

辨識服務與上傳量限制程式的設定、憑證及 T15e 檢查，見[辨識服務手冊](import-recognizer.md)。

安裝、套用範本與操作正式主機須另案核可（T15e）。這批可本機讀取固定欄位及手動選欄的表格。PDF 與圖片可預覽，辨識停在等待狀態。

### 9.1 首次開放

先完成 [§2](#2-b0-段只聽本機的-api) 與 [§6](#6-b-段webnginxhttps)。若目前版本尚無辨識接線，依 [§3](#3-部署新版) 切到含接線的版本。切版時保持匯入與辨識關閉。確認 API 以 `IMPORT_ENABLED=false` 和空白的 `IMPORT_RECOGNIZER_SOCKET` 運行，匯入許可維持撤銷。以 `ledger` 身分核對下列 3 個檔案皆可讀，全部通過才準備磁碟。

```sh
sudo -u ledger /usr/bin/test -r /opt/ledger/current/apps/api/dist/imports/import-staging-init.mjs &&
sudo -u ledger /usr/bin/test -r /opt/ledger/current/apps/api/dist/imports/import-release.mjs &&
sudo -u ledger /usr/bin/test -r /opt/ledger/current/apps/api/dist/imports/import-staging-worker.mjs
```

1. 準備獨立磁碟，且從整機備份排除。把磁碟掛載在 `/var/lib/ledger-import`。未掛載時，讓底下的掛載目錄由 root 持有，並禁止 API 帳號寫入。
2. 確認磁碟根目錄只有檔案系統建立的 `lost+found`，或完全為空。讓掛載後的目錄由 `ledger` 持有且權限為 `0700`。
3. 以 `ledger` 身分初始化磁碟。保留同一個終端的路徑與世代值，供後面填入 `api.env`。初始化會記錄世代及建立時間。未掛載、已有標記或已有暫存資料時會拒絕初始化。

   ```sh
   staging_root=/var/lib/ledger-import
   staging_generation=$(openssl rand -hex 32) &&
   sudo -u ledger /usr/bin/env -i \
     IMPORT_STAGING_ROOT="$staging_root" IMPORT_STAGING_GENERATION="$staging_generation" \
     /opt/node/bin/node /opt/ledger/current/apps/api/dist/imports/import-staging-init.mjs
   ```

4. 先執行 `sudo mkdir -p /etc/systemd/system/nginx.service.d`。將 nginx 服務附加設定放到 `/etc/systemd/system/nginx.service.d/ledger-import.conf`。套用 API 與 nginx 服務範本、nginx 站台範本及全主機核心傾印範本。nginx 站台沿用 §6.4 的網域與 API 埠。核心傾印設定放到 `/etc/sysctl.d/99-zz-ledger-no-core.conf`，用 `sudo sysctl --system` 套用。
5. 核對 `/usr/sbin/sysctl -n kernel.core_pattern` 回傳 `/dev/null`。執行 `sudo nginx -t` 後才套用 nginx。執行 `sudo systemctl daemon-reload` 後重啟 API 與 nginx。確認兩個服務的 `MemorySwapMax` 都是 `0`。
6. 依[辨識手冊](import-recognizer.md#防火牆與檔案)安裝檔案與單元。API 維持匯入關閉。完成 [T15e 離線檢查](import-recognizer.md#t15e-實機檢查)，包括隔離、名額、暫存、連線與防火牆。依[替身收尾](import-recognizer.md#替身收尾)移除替身。
7. 在 `/etc/ledger/api.env` 以不加引號的 `名稱=值` 格式填好 `IMPORT_STAGING_ROOT` 與 `IMPORT_STAGING_GENERATION`，沿用初始化的路徑與世代。`IMPORT_ALLOWED_USER_IDS` 只填 1 位驗收者的 UUID。以正整數設定 `IMPORT_DAILY_PAGE_LIMIT`，預設 100。設 `IMPORT_ENABLED=true`，並設 `IMPORT_RECOGNIZER_SOCKET=/run/ledger-import-recognizer/recognizer.sock`。此時許可仍撤銷。
8. 用 `sudo systemctl restart ledger-api` 載入設定。依 §3.2 第 4 步核對 API。再確認這次啟動的 API 日誌沒有 `IMPORT_STORAGE_UNAVAILABLE` 或 `IMPORT_CONFIG_INVALID`。出現時匯入已停用，API 的其他功能仍正常，須先排除原因再重啟。首次確認暫存正常後，記下該次啟動的台灣日期。程式從那次啟動起算新的暫存世代。
9. 依[啟動並查驗](import-recognizer.md#啟動並查驗)核對正式入口。
10. 等到第 8 步所記日期的下一個台灣日期。新的暫存世代在首次啟動當天不開放辨識，重啟也不會提前開放。確認 T15d 核可的次數尚足，且 T15e 核可本次主機操作與請求。依 [§9.2](#92-放行匯入)為驗收放行 1 次。完成同節的放行後檢查，以及[正式辨識驗收](import-recognizer.md#正式辨識驗收)。2 個辨識案例都會送真實請求，須計入核可次數。
11. 2 個案例都通過後，立即依[停接](import-recognizer.md#停接)撤銷許可並停止匯入單元。第 10 步任一項失敗，或撤銷、停接未成功時，改走[失敗收尾](#失敗收尾)。確認已關閉後，才依[系統碟與備份標記](import-recognizer.md#系統碟與備份標記)掃描，並完成[掃描後收尾](import-recognizer.md#掃描後收尾)。
12. 掃描與其餘驗收全部通過，才依 [§9.2](#92-放行匯入)正式放行。若正式名單與驗收名單不同，先將 `IMPORT_ALLOWED_USER_IDS` 改成核可的正式名單，再依第 8 步載入。正式名單以逗號分隔使用者 UUID，空名單表示無人可用。掃描、其餘驗收或正式放行後的檢查有任一項失敗，都走[失敗收尾](#失敗收尾)。

### 9.2 放行匯入

核對補件退版後，先通過 [§9.3 的期限及清空檢查](#期限及清空檢查)。兩項通過後，在 `/etc/ledger/api.env` 設 `IMPORT_ENABLED=true` 並保留現有名單。原本未開辨識時，保持 `IMPORT_RECOGNIZER_SOCKET` 為空白。重啟 API，依 [§3.2 第 4 步](#32-共用維護流程)查驗，再確認本次啟動沒有 `IMPORT_STORAGE_UNAVAILABLE` 或 `IMPORT_CONFIG_INVALID`。這段期間保持許可撤銷。

主機開機後，匯入許可保持關閉。先確認主機未還原，或已按還原手冊換世代。確認暫存磁碟已掛載。要提供匯入時，API 須以 `IMPORT_ENABLED=true` 啟動。若 `IMPORT_RECOGNIZER_SOCKET` 有值，在 API 啟動後完成[啟動並查驗](import-recognizer.md#啟動並查驗)。

沿用同一輪已通過的查驗。變更設定後，重查受影響的項目。辨識連線有設定且單元曾停接時，仍須先啟動並核對運行狀態。

查驗或放行指令失敗時，立即走[失敗收尾](#失敗收尾)。

1. 通過查驗後，以管理者身分放行 1 次。下列指令只從 `api.env` 傳入暫存路徑與世代。

   ```sh
   staging_root=$(sudo /usr/bin/sed -n 's/^IMPORT_STAGING_ROOT=//p' /etc/ledger/api.env) &&
   staging_generation=$(sudo /usr/bin/sed -n 's/^IMPORT_STAGING_GENERATION=//p' /etc/ledger/api.env) &&
   sudo /usr/bin/env -i \
     IMPORT_STAGING_ROOT="$staging_root" IMPORT_STAGING_GENERATION="$staging_generation" \
     /opt/node/bin/node /opt/ledger/current/apps/api/dist/imports/import-release.mjs \
     --confirm-no-restore-or-restore-complete
   ```

2. 用名單內帳號開啟匯入頁，並確認名單外帳號顯示「匯入尚未開放」。確認兩者都可依原有權限查自己的歷史紀錄與撤銷。測試慢速上傳 16 MiB 檔案時，以及開啟預覽後，檢查 nginx 的 `client_body_temp_path` 與 `proxy_temp_path` 沒有新增檔案。檢查原有的 2 個防嵌入標頭都隨匯入回應送出。任何放行後的檢查失敗，立即走[失敗收尾](#失敗收尾)。

#### 失敗收尾

驗收與正式放行共用這一段。前一步失敗時仍要做完後面各步。

1. 執行 [§9.3](#93-停用切回與還原) 的撤銷指令。
2. 在 `/etc/ledger/api.env` 設 `IMPORT_ENABLED=false`，再重啟 API。這會關閉 API 的匯入入口，不受撤銷結果影響。無法改檔或重啟失敗時，執行 `sudo systemctl stop ledger-api`。
3. 執行[停接](import-recognizer.md#停接)的停止單元指令。
4. 核對關閉狀態。`sudo test ! -e /run/ledger-import/permit` 須成功。API 須以 `IMPORT_ENABLED=false` 運行，或已停止。停接指令須成功結束。
5. 許可檔刪不掉時，保持 `IMPORT_ENABLED=false`。排除原因並撤銷成功前，不可再設為 `true`。
6. 將這次查驗記為失敗。之後的掃描沒有命中，也不能改判為通過。首次開放修正後，從 [§9.1 第 7 步](#91-首次開放)重做。退版後重新開放失敗，修正後先回 [§9.3 的期限及清空檢查](#期限及清空檢查)，再執行 [§9.2 的查驗與放行](#92-放行匯入)。沿用現有名單與辨識設定，原本未開辨識時維持關閉。

第 4 步未確認前，不開始掃描，也不重新放行。退版後若 API 曾停止，修正後以 `IMPORT_ENABLED=false` 啟動 API，再做 §9.3 的期限及清空檢查。

### 9.3 停用、切回與還原

隨時可執行下列指令撤銷。放行與撤銷對執行中的 API 生效。許可放在 `/run/ledger-import/`，可跨 API 重啟保留，到主機開機時消失。入帳最後一次核對許可與資料庫提交之間仍有極短空隙。

```sh
sudo /usr/bin/env -i /opt/node/bin/node /opt/ledger/current/apps/api/dist/imports/import-release.mjs --revoke
```

要持續停用時，依[停接](import-recognizer.md#停接)停止相關服務。把 `IMPORT_ENABLED` 改成 `false` 並重啟 API。保留路徑及世代設定可繼續清除到期暫存。

磁碟滿等儲存錯誤會停用匯入，排除原因後須重啟 API。

#### 核對補件的退版順序

適用於退回[核對補件](../specs/phase-4d-review-corrections.md)之前的版本。這次補件沒有資料表遷移。

1. 通知所有上傳者停止新增匯入和修改核對決定。每位上傳者在新版逐一切換自己的帳本，從「續辦」盤點未完成批次。批次只對原上傳者可見。正式介面與維運指令沒有跨上傳者的盤點功能。
2. 各上傳者列出含新種類、轉帳配對與連結、帶交易編號的略過、空品項收據或手續費標記的批次。部分入帳時，另記下已入帳交易及來源位置。重傳前用匯入紀錄比對文件與列號，只處理剩餘來源。
3. 確認受影響的上傳者仍有原檔，並取得開發者同意。請原上傳者在新版完成可入帳的批次，只處理已盤點的資料。用匯入紀錄核對已入帳來源及交易仍在。
4. 遇到無法入帳或上傳者決定不入帳的批次，記下批次及已入帳來源，留待到期清理。原檔與工作副本從上傳起最多保留 24 小時。其餘暫存依各自的期限最多保留 30 天。上傳者回報結果後停止操作。
5. 執行本節的撤銷指令，再執行[停接](import-recognizer.md#停接)的停止單元指令。設 `IMPORT_ENABLED=false` 並重啟 API，讓 API 清理到期的暫存。撤銷、停接或重啟失敗時，執行[失敗收尾](#失敗收尾)第 1 至 5 步，修正後回本步。若有人無法完成盤點，維持新版停用，等暫存清空後再切回。接著走[切版與重新開放](#切版與重新開放)，通過期限與清空檢查後才能重新開放。

網頁目前沒有整批取消功能。整批取消是 API 端點的行為，隔離演練用它代替等待到期。該端點會刪除該批暫存的來源列、草稿、提案、核對決定及選取，並清理剩餘的原檔及工作副本。撤銷放行後，端點會拒絕取消請求。

原檔、處理中間檔、預覽與外送副本在來源處理成功時即清理。完成入帳會保存正式交易、已入帳來源位置及撤銷關聯，並同步入帳進度。入帳本身不會刪除整批核對暫存。

部分入帳後，剩餘來源、草稿、提案、核對決定與選取可在停用前續辦。已入帳列的暫存也可能尚未到期。各筆到期後由 API 清理，最長保留 30 天。正式入帳紀錄在暫存清理與切版後仍會保留。

隔離演練使用虛構帳本。執行前先核對[測試環境](test-environment.md)，並確認工作區有 `957aaf84`。在該工作區執行：

```sh
pnpm --filter @ledger/web exec playwright test --config e2e/import-review-rollback.config.mts
```

演練以 `git archive` 將基準 API 取到忽略的暫存目錄。基準 API 以正式路由保存選取、略過與保留兩筆的決定。演練用同一份虛構暫存切換版本，登入密鑰在每次執行時產生。
測試會在 `apps/web/test-results/import-review-rollback/` 下輸出 `baseline-read.json`。檔案記錄舊版讀取新決定的 HTTP 狀態與核對列狀態。

隔離演練中，`957aaf84` 讀取兩個含新決定的批次都回 HTTP 200。新版的單列轉帳在舊版顯示「待配對」。演練程式呼叫 API 取消兩批暫存後，切回基準版再次核對了 3 筆交易及部分入帳的來源。兩者與取消前完全相同。

#### 切版與重新開放

停用期間保留暫存磁碟掛載、路徑及世代設定。只要磁碟與世代標記有效，API 會在維護模式清理到期暫存。若前一版無法維護現有格式，留在新版停用，直到暫存清空。

確認前一版能接手清理，或已確認暫存清空後，依 [§3.4](#34-切回前一版只限沒有-migration-的版本) 切回。共用流程只做 §3.2 第 1 至 4 步。切回後維持匯入停用，不沿用停接前的開放模式。

#### 期限及清空檢查

等剩餘暫存超過各自的期限，再確認已清空。原檔上限為 24 小時。來源列、草稿與核對決定上限為 30 天。兩項檢查都通過後，才依 [§9.2](#92-放行匯入) 重新開放。

保持 API 服務運行，只停用匯入。用下列唯讀檢查確認資料列及暫存檔筆數為 0。指令只列總筆數。若任何一項大於 0，先依盤點紀錄向上傳者確認是否仍有未入帳、部分入帳，或已入帳但暫存尚未到期的批次。到期後仍有殘留或檢查無法讀取時，再檢查 API 的清理日誌。結果確認前維持停用。

```sh
staging_root=$(sudo sed -n 's/^IMPORT_STAGING_ROOT=//p' /etc/ledger/api.env) &&
sudo -u ledger /opt/node/bin/node - "$staging_root" <<'JS'
const { readdirSync } = require('node:fs');
const { isAbsolute, join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const root = process.argv[2];
if (!isAbsolute(root)) throw new Error('Expected absolute staging path');
const db = new DatabaseSync(join(root, 'staging.sqlite'), { readOnly: true });
try {
  const tables = [
    'files', 'incoming', 'source_rows', 'positions', 'drafts', 'matches',
    'proposals', 'review_decisions', 'review_selections'
  ];
  const counts = Object.fromEntries(
    tables.map((table) => [table, db.prepare(`SELECT count(*) AS total FROM ${table}`).get().total])
  );
  for (const directory of ['files', 'work'])
    counts[`directory_${directory}`] = readdirSync(join(root, directory)).length;
  console.table(counts);
  if (Object.values(counts).some((count) => count !== 0)) process.exitCode = 1;
} finally {
  db.close();
}
JS
```

啟用匯入後禁止使用含記憶體的 VM 快照。這類快照會保存匯入資料及開機許可。只還原資料庫時也要在還原前撤銷許可，並依還原手冊換世代。
