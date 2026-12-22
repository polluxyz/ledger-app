/** 限制 API 程序保留的解碼頁面。核對與同意留在各自的預覽物件。 */
import { MAX_OUTPUT } from './import-decode';
import type { ImportPreview } from './import-preview';

const MAX_PREVIEW_BYTES = 128 * 1024 * 1024;

interface Pixels {
  bytes: number;
  users: number;
  discarded: boolean;
  loaded: Promise<boolean>;
}

/** 先按單件最大值預留，取回實際頁面後改按 Buffer 大小記帳。 */
export class ImportPreviewPixels {
  private readonly entries = new Map<ImportPreview, Pixels>();
  private readonly waiters = new Set<() => void>();
  private bytes = 0;

  get usedBytes(): number {
    return this.bytes;
  }

  async acquire(
    preview: ImportPreview,
    load: () => Promise<boolean>,
    current: () => boolean,
  ): Promise<(() => void) | undefined> {
    while (current()) {
      let entry = this.entries.get(preview);
      if (!entry) {
        if (!this.makeRoom()) {
          await new Promise<void>((resolve) => this.waiters.add(resolve));
          continue;
        }
        entry = this.reserve(preview, load);
      }
      const pixels = entry;
      pixels.users += 1;
      this.entries.delete(preview);
      this.entries.set(preview, pixels);
      const release = () => {
        pixels.users -= 1;
        if (pixels.discarded && pixels.users === 0) this.evict(preview, pixels);
        else this.notify();
      };
      let acquired = false;
      try {
        acquired = (await pixels.loaded) && !pixels.discarded && current();
        if (acquired) return release;
      } finally {
        if (!acquired) release();
      }
      return;
    }
  }

  discard(preview: ImportPreview): void {
    const entry = this.entries.get(preview);
    if (entry) {
      entry.discarded = true;
      if (entry.users === 0) this.evict(preview, entry);
    }
    this.notify();
  }

  private reserve(preview: ImportPreview, load: () => Promise<boolean>): Pixels {
    const entry: Pixels = {
      bytes: MAX_OUTPUT,
      users: 0,
      discarded: false,
      loaded: Promise.resolve().then(async () => {
        try {
          if (!entry.discarded && (await load())) {
            const bytes = preview.pixelBytes;
            this.bytes -= entry.bytes - bytes;
            entry.bytes = bytes;
            this.notify();
            return true;
          }
          return false;
        } finally {
          if (!preview.pixelBytes) entry.discarded = true;
        }
      }),
    };
    this.bytes += entry.bytes;
    return entry;
  }

  private makeRoom(): boolean {
    for (const [preview, entry] of this.entries) {
      if (this.bytes + MAX_OUTPUT <= MAX_PREVIEW_BYTES) break;
      if (entry.users === 0) this.evict(preview, entry);
    }
    return this.bytes + MAX_OUTPUT <= MAX_PREVIEW_BYTES;
  }

  private evict(preview: ImportPreview, entry: Pixels): void {
    preview.releasePixels();
    this.entries.delete(preview);
    this.bytes -= entry.bytes;
    this.notify();
  }

  private notify(): void {
    for (const resolve of this.waiters) resolve();
    this.waiters.clear();
  }
}

/** 同一 API 程序可能同時載入正式匯入與桌機測試入口。 */
export const importPreviewPixels = new ImportPreviewPixels();
