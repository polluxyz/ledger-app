/** 以 Windows Job Object 持有整棵程序樹，包含主程序先退出的情況。 */
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { win32 } from 'node:path';

// 監督程序先等 Job 確認，再通知 Node 啟動器送出。Job 控制程序即使意外退出，關閉控制代碼也會終止整棵樹。
export const windowsLauncher = `
process.once('message', ({ keys, promptFile, hasInput }) => {
  for (const key of Object.keys(process.env)) {
    if (!keys.includes(key.toUpperCase())) delete process.env[key];
  }
  const { spawn } = require('node:child_process');
  const [file, ...args] = process.argv.slice(1);
  try {
    if (promptFile) require('node:fs').writeFileSync(promptFile.path, promptFile.text, { flag: 'wx', mode: 0o600 });
    const child = spawn(file, args, { stdio: ['pipe', 'inherit', 'inherit'], windowsHide: true });
    const fail = () => process.exit(1);
    child.on('error', fail);
    child.stdin.on('error', () => { if (hasInput) fail(); });
    process.stdin.on('error', fail);
    child.on('exit', (code) => {
      // 也檢查到真正 CLI 的管線。作業系統已緩衝但對方沒讀的少量資料無法辨識。
      process.stdin.destroy();
      process.exitCode = hasInput && !child.stdin.writableFinished ? 1 : (code ?? 1);
    });
    if (hasInput) process.stdin.pipe(child.stdin);
    else child.stdin.end();
    process.disconnect();
  } catch {
    process.exit(1);
  }
});`;

// 將已停在訊息閘門的啟動器加入 Job。先結束 Job，再查詢作用中程序數，避免只以根程序的退出推定清理完成。
const jobScript = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Threading;

public static class CliJob {
    [StructLayout(LayoutKind.Sequential)]
    struct Accounting {
        public long TotalUserTime, TotalKernelTime, PeriodUserTime, PeriodKernelTime;
        public uint PageFaults, Total, Active, Terminated;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll")]
    static extern bool SetInformationJobObject(IntPtr job, int kind, byte[] data, int size);
    [DllImport("kernel32.dll")]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")]
    static extern bool TerminateJobObject(IntPtr job, uint exitCode);
    [DllImport("kernel32.dll")]
    static extern bool QueryInformationJobObject(IntPtr job, int kind, out Accounting info, int size, IntPtr returned);
    [DllImport("kernel32.dll")]
    static extern bool CloseHandle(IntPtr handle);

    public static int Run(int pid) {
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero) return 1;
        try {
            // JobObjectExtendedLimitInformation 的 LimitFlags 在 2 個 64 位元時間欄位之後。
            byte[] limits = new byte[IntPtr.Size == 8 ? 144 : 112];
            BitConverter.GetBytes(0x2000).CopyTo(limits, 16); // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            if (!SetInformationJobObject(job, 9, limits, limits.Length)) return 1;
            using (var root = Process.GetProcessById(pid)) {
                if (!AssignProcessToJobObject(job, root.Handle)) return 1;
            }
            // Windows 檔案模式不支援 0600。先保護目錄，讓提示檔建立時即繼承權限。
            var acl = new DirectorySecurity();
            acl.SetAccessRuleProtection(true, false);
            using (var identity = WindowsIdentity.GetCurrent()) {
                acl.AddAccessRule(new FileSystemAccessRule(identity.User, FileSystemRights.FullControl,
                    InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
                    PropagationFlags.None, AccessControlType.Allow));
            }
            Directory.SetAccessControl(Environment.GetEnvironmentVariable("LEDGER_CLI_JOB_WORK_DIRECTORY"), acl);
            Console.Write("R");
            Console.Out.Flush();
            Console.OpenStandardInput().ReadByte();
            if (!TerminateJobObject(job, 1)) return 1;
            Accounting info;
            do {
                if (!QueryInformationJobObject(job, 1, out info, Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero))
                    return 1;
                if (info.Active != 0) Thread.Sleep(10);
            } while (info.Active != 0);
            return 0;
        } finally {
            CloseHandle(job);
        }
    }
}
'@
`;

export function startWindowsJob(pid: number, cwd: string) {
  const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
  const tempRoot = tmpdir();
  const command = Buffer.from(jobScript + `\nexit [CliJob]::Run(${pid})`, 'utf16le').toString(
    'base64',
  );
  return spawn(
    win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', command],
    {
      // 控制程序不可占用請求目錄，否則逾時強制結束時仍可能擋住目錄的刪除。
      cwd: tempRoot,
      env: {
        SystemRoot: systemRoot,
        TEMP: tempRoot,
        TMP: tempRoot,
        LEDGER_CLI_JOB_WORK_DIRECTORY: cwd,
      },
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    },
  );
}
