/** 本機監督器追蹤名額，並在確認清理前停收。 */
import { runClaudeCli } from './claude-cli';
import type { ClaudeCliResult } from './claude-cli.types';
import { toClaudeTextCliInput, type ClaudeTextRequest } from './claude-text-wire';

export class ClaudeTextRunner {
  private busy = false;
  private stopped = false;
  private recover?: () => Promise<boolean>;
  private recovering = false;

  constructor(
    private readonly executable: string,
    private readonly allowedEnv: NodeJS.ProcessEnv = process.env,
  ) {}

  canAccept(): boolean {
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

  async run(request: ClaudeTextRequest, signal: AbortSignal): Promise<ClaudeCliResult> {
    if (!this.canAccept()) return { kind: 'process_failed', usage: {}, durationMs: 0 };
    this.busy = true;
    try {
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
    } finally {
      this.busy = false;
    }
  }
}
