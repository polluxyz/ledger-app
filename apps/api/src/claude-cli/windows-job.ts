/** 以 Windows Job Object 持有整棵程序樹，包含主程序先退出的情況。 */
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { win32 } from 'node:path';

// 監督程序先等 Job 確認，再通知 Node 啟動器送出。Job 控制程序即使意外退出，關閉控制代碼也會終止整棵樹。
export const windowsLauncher = `
process.once('message', (keys) => {
  for (const key of Object.keys(process.env)) {
    if (!keys.includes(key.toUpperCase())) delete process.env[key];
  }
  const { spawn } = require('node:child_process');
  const [file, ...args] = process.argv.slice(1);
  const child = spawn(file, args, { stdio: 'inherit', windowsHide: true });
  child.on('error', () => { process.exitCode = 1; });
  child.on('exit', (code) => { process.exitCode = code ?? 1; });
  process.disconnect();
});`;

// 將已停在訊息閘門的啟動器加入 Job。先結束 Job，再查詢作用中程序數，避免只以根程序的退出推定清理完成。
const jobScript = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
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

export function startWindowsJob(pid: number) {
  const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
  const command = Buffer.from(jobScript + `\nexit [CliJob]::Run(${pid})`, 'utf16le').toString(
    'base64',
  );
  return spawn(
    win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', command],
    {
      env: { SystemRoot: systemRoot, TEMP: tmpdir(), TMP: tmpdir() },
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    },
  );
}
