/** 本機監督器追蹤名額，並在確認清理前停收。 */
import { runClaudeCli } from './claude-cli';
import type { ClaudeCliResult } from './claude-cli.types';
import {
  hasClaudeTextTime,
  toClaudeTextCliInput,
  type ClaudeTextRequest,
} from './claude-text-wire';

export interface ClaudeTextSlot<Result = ClaudeCliResult> {
  readonly signal: AbortSignal;
  hasTime(): boolean;
  run(request: ClaudeTextRequest): Promise<Result>;
  release(): void;
}

export class ClaudeTextRunner {
  private busy = false;
  private stopped = false;
  private recover?: () => Promise<boolean>;
  private recovering = false;

  constructor(
    private readonly executable: string,
    private readonly allowedEnv: NodeJS.ProcessEnv = process.env,
  ) {}

  private canAccept(): boolean {
    if (!this.stopped) return !this.busy;
    if (this.recover && !this.recovering) {
      this.recovering = true;
      void this.recover()
        .then((removed) => {
          if (removed) {
            this.stopped = false;
            this.recover = undefined;
          }
        })
        .catch(() => undefined)
        .finally(() => {
          this.recovering = false;
        });
    }
    return false;
  }

  tryAcquire(deadlineAtMs: number, signal: AbortSignal): ClaudeTextSlot | undefined {
    const hasTime = () => hasClaudeTextTime(deadlineAtMs);
    if (signal.aborted || !hasTime() || !this.canAccept()) return undefined;
    this.busy = true;
    let started = false;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', releaseBeforeStart);
      this.busy = false;
    };
    const releaseBeforeStart = () => {
      if (!started) release();
    };
    const timer = setTimeout(releaseBeforeStart, deadlineAtMs - Date.now());
    signal.addEventListener('abort', releaseBeforeStart, { once: true });
    return {
      signal,
      hasTime,
      release: releaseBeforeStart,
      run: async (request) => {
        if (signal.aborted) return { kind: 'aborted', usage: {}, durationMs: 0 };
        if (!hasTime()) return { kind: 'timeout', usage: {}, durationMs: 0 };
        if (started || released) return { kind: 'process_failed', usage: {}, durationMs: 0 };
        started = true;
        clearTimeout(timer);
        try {
          return await this.run({ ...request, deadlineAtMs }, signal);
        } finally {
          release();
        }
      },
    };
  }

  private async run(request: ClaudeTextRequest, signal: AbortSignal): Promise<ClaudeCliResult> {
    const result = await runClaudeCli(
      toClaudeTextCliInput(request, {
        executable: this.executable,
        allowedEnv: this.allowedEnv,
        signal,
        onCleanupRequired: (recover) => {
          this.recover = recover;
        },
      }),
    );
    this.stopped = result.kind === 'cleanup_failed' || result.kind === 'termination_unconfirmed';
    if (result.kind === 'termination_unconfirmed') this.recover = undefined;
    return result;
  }
}
