/** 以單一生命週期監控子程序、輸出及整組程序的退出。 */
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { readFile, readdir } from 'node:fs/promises';
import type { Readable, Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import type { ClaudeCliFailure } from './claude-cli.types';
import { startWindowsJob, windowsLauncher } from './windows-job';

interface ProcessOptions {
  executable: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
  input: string;
  signal: AbortSignal;
  stopAt: number;
  confirmBy: number;
  maxOutputBytes: number;
  onOutput: (chunk: Buffer) => ClaudeCliFailure | undefined;
}

interface ProcessResult {
  code: number | null;
  stopped?: ClaudeCliFailure;
}

function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'ESRCH' || code === 'ENOENT';
}

async function groupExited(pid: number): Promise<boolean> {
  try {
    process.kill(-pid, 0);
  } catch (error) {
    return isMissing(error);
  }

  // Linux 容器的 PID 1 可能晚一點回收已退出的程序。確認群組內沒有仍能執行的成員。
  if (process.platform !== 'linux') return false;
  const entries = await readdir('/proc');
  const live = await Promise.all(
    entries
      .filter((entry) => /^\d+$/.test(entry))
      .map(async (entry) => {
        try {
          const stat = await readFile(`/proc/${entry}/stat`, 'utf8');
          const [state, , group] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
          return Number(group) === pid && state !== 'Z' && state !== 'X';
        } catch (error) {
          if (isMissing(error)) return false;
          throw error;
        }
      }),
  );
  return !live.includes(true);
}

async function stopUnixGroup(pid: number, confirmBy: number): Promise<boolean> {
  try {
    process.kill(-pid, 'SIGKILL');
    while (performance.now() < confirmBy) {
      if (await groupExited(pid)) return true;
      await delay(10);
    }
  } catch (error) {
    return isMissing(error);
  }
  return false;
}

export function runCliProcess(options: ProcessOptions): Promise<ProcessResult> {
  const { executable, args, cwd, env, input, signal, stopAt, confirmBy, onOutput } = options;
  if (signal.aborted) return Promise.resolve({ code: null, stopped: 'aborted' });
  if (performance.now() >= stopAt) return Promise.resolve({ code: null, stopped: 'timeout' });

  const windows = process.platform === 'win32';
  let child: ChildProcessByStdio<Writable, Readable, Readable>;
  try {
    child = windows
      ? (spawn(process.execPath, ['-e', windowsLauncher, '--', executable, ...args], {
          cwd,
          env,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
        }) as typeof child)
      : spawn(executable, args, {
          cwd,
          env,
          detached: true,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
  } catch {
    return Promise.resolve({ code: null, stopped: 'process_failed' });
  }
  const pid = child.pid;

  return new Promise((resolve) => {
    let stopped: ClaudeCliFailure | undefined;
    let closed = false;
    let code: number | null = null;
    let totalBytes = 0;
    let job: ReturnType<typeof startWindowsJob> | undefined;
    let gateSent = false;
    let exited: boolean | undefined = pid === undefined ? true : undefined;
    let stopping = false;
    let finished = false;

    const finish = (result: ProcessResult): void => {
      if (finished) return;
      finished = true;
      clearTimeout(stopTimer);
      clearTimeout(confirmTimer);
      signal.removeEventListener('abort', abort);
      resolve(result);
    };
    const finishIfClosed = (): void => {
      if (!closed || exited === undefined) return;
      finish(exited ? { code, stopped } : { code: null, stopped: 'termination_unconfirmed' });
    };
    const stopTree = (): void => {
      if (stopping || pid === undefined) return;
      stopping = true;
      if (windows) {
        if (job) job.stdin.end();
        else child.kill('SIGKILL');
      } else {
        void stopUnixGroup(pid, confirmBy).then((confirmed) => {
          exited = confirmed;
          finishIfClosed();
        });
      }
    };
    const stop = (failure: ClaudeCliFailure): void => {
      stopped ??= failure;
      stopTree();
    };
    const abort = () => stop('aborted');
    const stopTimer = setTimeout(() => stop('timeout'), Math.max(0, stopAt - performance.now()));
    const confirmTimer = setTimeout(
      () => {
        // 已失去確認能力時仍嘗試關閉控制程序。Job 控制代碼關閉時也會要求 Windows 強制結束整棵樹。
        job?.kill('SIGKILL');
        child.kill('SIGKILL');
        child.stdout.destroy();
        child.stderr.destroy();
        child.stdin.destroy();
        child.unref();
        job?.unref();
        finish({ code: null, stopped: 'termination_unconfirmed' });
      },
      Math.max(0, confirmBy - performance.now()),
    );
    signal.addEventListener('abort', abort, { once: true });

    const observeBytes = (chunk: Buffer): boolean => {
      if (stopped) return false;
      totalBytes += chunk.length;
      if (totalBytes <= options.maxOutputBytes) return true;
      stop('output_too_large');
      return false;
    };
    child.stdout.on('data', (chunk: Buffer) => {
      if (!observeBytes(chunk)) return;
      const failure = onOutput(chunk);
      if (failure) stop(failure);
    });
    child.stderr.on('data', observeBytes);
    // 提前結束時管線也可能報錯。分類採程序與事件的結果，整段 stderr 都不保留。
    child.stdin.on('error', () => undefined);
    child.on('error', () => stop('process_failed'));
    child.on('exit', stopTree);
    child.on('close', (exitCode) => {
      code = exitCode;
      closed = true;
      stopTree();
      finishIfClosed();
    });

    if (windows && pid !== undefined) {
      try {
        job = startWindowsJob(pid);
        job.stdin.on('error', () => undefined);
        job.stdout.on('data', (chunk: Buffer) => {
          if (stopped || gateSent || chunk.toString() !== 'R') return;
          if (signal.aborted) return stop('aborted');
          if (performance.now() >= stopAt) return stop('timeout');
          gateSent = true;
          const keys = Object.keys(env).map((key) => key.toUpperCase());
          child.send(keys, (error) => {
            if (error) stop('process_failed');
            else if (!stopped) child.stdin.end(input);
          });
        });
        job.on('error', () => stop('process_failed'));
        job.on('close', (jobCode) => {
          exited = jobCode === 0 || !gateSent;
          if (jobCode !== 0) {
            stopped ??= 'process_failed';
            child.kill('SIGKILL');
          }
          finishIfClosed();
        });
      } catch {
        exited = true;
        stop('process_failed');
      }
    } else {
      child.stdin.end(input);
    }
    if (signal.aborted) abort();
  });
}
