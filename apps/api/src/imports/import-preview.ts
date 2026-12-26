/** 管理單份匯入文件的預覽、逐頁確認與離線外送驗證。 */
import { createHash, randomUUID } from 'node:crypto';
import { decodeImportFile, MAX_OUTPUT } from './import-decode';
import type { DecodedImportPage } from './import-decode';
import { renderImportPage, snapshotRectangles } from './import-preview-image';
import type { RedactionRectangle } from './import-preview-image';

const UPLOAD_LIFETIME_MS = 24 * 60 * 60 * 1000;

export interface ImportPreviewScope {
  readonly uploaderId: string;
  readonly ledgerId: string;
  readonly documentId: string;
}

export interface ImportPreviewCopy {
  readonly version: string;
  readonly pages: readonly Buffer[];
}

interface Review {
  readonly version: string;
  readonly digest: string;
  confirmed: boolean;
}

/** 每頁先各自計算固定長度的摘要，使頁序及頁面邊界參與驗證。 */
function digestPages(pages: readonly Buffer[]): string {
  const digest = createHash('sha256');
  for (const page of pages) digest.update(createHash('sha256').update(page).digest());
  return digest.digest('hex');
}

/** 確認清單的每個位置都須有值，且須涵蓋文件的每一頁。 */
function hasCompleteReview(
  pages: readonly DecodedImportPage[],
  reviewedPages: readonly number[],
): boolean {
  if (!Array.isArray(reviewedPages) || reviewedPages.length !== pages.length) return false;
  const seen = new Set<number>();
  for (let position = 0; position < pages.length; position += 1) {
    if (!Object.hasOwn(reviewedPages, position)) return false;
    const pageIndex: unknown = reviewedPages[position];
    if (typeof pageIndex !== 'number') return false;
    seen.add(pageIndex);
  }
  return pages.every((page) => seen.has(page.index));
}

/**
 * 只由後端建立。綁定資料與上傳時間須取自伺服器。
 * 操作身分須取自已驗證的請求。驗權函式須查當下權限，不能採用前端旗標。
 */
export class ImportPreview {
  readonly #scope: ImportPreviewScope;
  readonly #redactions = new Map<number, readonly RedactionRectangle[] | undefined>();
  #hasInvalidRedactionPage = false;
  #pages?: readonly DecodedImportPage[];
  #sourceDigest?: string;
  #review?: Review;
  #revision = 0;

  constructor(
    scope: ImportPreviewScope,
    private readonly uploadedAt: number,
    private readonly canAccess: (scope: Readonly<ImportPreviewScope>) => boolean,
    private readonly now: () => number = Date.now,
    private readonly decode?: typeof decodeImportFile,
    private completedPages = 0,
  ) {
    this.#scope = Object.freeze({ ...scope });
  }

  /** 即使換檔失敗，也不能沿用舊副本。 */
  async replace(scope: ImportPreviewScope, input: unknown): Promise<boolean> {
    if (!this.isAllowed(scope)) return false;
    this.#sourceDigest = undefined;
    this.releasePixels();
    this.resetReview();
    return this.restore(scope, input);
  }

  get pixelBytes(): number {
    return this.#pages?.reduce((bytes, { png }) => bytes + png.length, 0) ?? 0;
  }

  get version(): string | undefined {
    return this.#review?.version;
  }

  releasePixels(): void {
    this.#pages = undefined;
  }

  revokeConsent(): void {
    if (this.#review) this.#review.confirmed = false;
  }

  /** 保留未發布頁的遮蔽框，並要求重新預覽及同意。 */
  skipPublishedPages(count: number): void {
    if (count > 0) {
      this.completedPages += count;
      this.#pages = this.#pages?.slice(count).map((page, index) => ({ ...page, index }));
      const redactions = [...this.#redactions];
      this.#redactions.clear();
      for (const [index, rectangles] of redactions) {
        if (index >= count) this.#redactions.set(index - count, rectangles);
      }
    }
    this.#review = undefined;
    this.#revision += 1;
  }

  private resetReview(): void {
    this.#review = undefined;
    this.#redactions.clear();
    this.#hasInvalidRedactionPage = false;
    this.#revision += 1;
  }

  /** 同一原檔重製後，只有摘要一致才保留框選及同意。 */
  async restore(scope: ImportPreviewScope, input: unknown): Promise<boolean> {
    if (!this.isAllowed(scope)) return false;
    const revision = this.#revision;
    try {
      const decoded = await (this.decode ?? decodeImportFile)(input);
      if (!decoded || !this.isAllowed(scope) || revision !== this.#revision) return false;
      const pages = decoded.pages.map(({ png }) => png);
      const bytes = pages.reduce((total, png) => total + png.length, 0);
      if (!bytes || bytes > MAX_OUTPUT) return false;
      const digest = digestPages(pages);
      if (this.#sourceDigest !== undefined && this.#sourceDigest !== digest) this.resetReview();
      this.#sourceDigest = digest;
      this.#pages = decoded.pages
        .slice(this.completedPages)
        .map((page, index) => ({ ...page, index }));
      return true;
    } catch {
      return false;
    }
  }

  /** 提交整頁的新框選；清空框選可復原。 */
  setRedactions(
    scope: ImportPreviewScope,
    pageIndex: number,
    rectangles: readonly RedactionRectangle[],
  ): boolean {
    if (!this.isAllowed(scope)) return false;
    this.#review = undefined;
    this.#revision += 1;
    const pages = this.#pages;
    if (!pages || !Number.isSafeInteger(pageIndex) || pageIndex < 0 || pageIndex >= pages.length) {
      // 無效頁碼無法記入某一頁，須阻擋整份文件直到收到有效框選。
      this.#hasInvalidRedactionPage = true;
      return false;
    }
    const page = pages[pageIndex]!;
    const snapshot = snapshotRectangles(page, rectangles);
    this.#redactions.set(pageIndex, snapshot);
    if (snapshot !== undefined) this.#hasInvalidRedactionPage = false;
    return snapshot !== undefined;
  }

  async preview(scope: ImportPreviewScope): Promise<ImportPreviewCopy | undefined> {
    if (!this.isAllowed(scope)) return;
    const revision = this.#revision;
    const pages = await this.renderPages(revision);
    if (!pages || !this.isAllowed(scope) || revision !== this.#revision) return;
    const digest = digestPages(pages);
    if (this.#review?.digest !== digest)
      this.#review = { version: randomUUID(), digest, confirmed: false };
    return { version: this.#review.version, pages };
  }

  confirm(
    scope: ImportPreviewScope,
    version: string,
    reviewedPages: readonly number[],
    consent: boolean,
  ): boolean {
    if (!this.isAllowed(scope)) return false;
    const review = this.#review;
    if (!review || review.version !== version) return false;
    if (consent !== true) {
      this.#revision += 1;
      this.#review = undefined;
      return false;
    }
    review.confirmed = this.#pages !== undefined && hasCompleteReview(this.#pages, reviewedPages);
    return review.confirmed;
  }

  /** 只有重新產生且逐頁相同的副本能交給同步的本機模擬接收端。 */
  async simulateSend(
    scope: ImportPreviewScope,
    candidate: ImportPreviewCopy,
    accept: (pages: readonly Buffer[]) => undefined,
  ): Promise<boolean> {
    if (!this.isAllowed(scope)) return false;
    const review = this.#review;
    if (
      !review?.confirmed ||
      candidate?.version !== review.version ||
      !Array.isArray(candidate.pages)
    ) {
      return false;
    }
    const revision = this.#revision;
    const pages = await this.renderPages(revision);
    if (
      !pages ||
      pages.length !== candidate.pages.length ||
      !pages.every((page, index) => {
        const supplied = candidate.pages[index];
        return Buffer.isBuffer(supplied) && page.equals(supplied);
      }) ||
      digestPages(pages) !== review.digest
    )
      return false;

    // 重製可能耗時。交付前再次查驗時限及當下權限。
    if (!this.isAllowed(scope) || this.#review !== review || !review.confirmed) return false;
    accept(pages);
    return true;
  }

  private isAllowed(scope: ImportPreviewScope): boolean {
    if (
      scope.uploaderId !== this.#scope.uploaderId ||
      scope.ledgerId !== this.#scope.ledgerId ||
      scope.documentId !== this.#scope.documentId
    )
      return false;
    try {
      if (this.canAccess(this.#scope) !== true) return false;
      const elapsed = this.now() - this.uploadedAt;
      return elapsed >= 0 && elapsed < UPLOAD_LIFETIME_MS;
    } catch {
      return false;
    }
  }

  private async renderPages(revision: number): Promise<readonly Buffer[] | undefined> {
    const source = this.#pages;
    if (
      !source ||
      this.#hasInvalidRedactionPage ||
      [...this.#redactions.values()].includes(undefined)
    )
      return;
    try {
      const pages: Buffer[] = [];
      for (const page of source) {
        pages.push(await renderImportPage(page, this.#redactions.get(page.index) ?? []));
        if (revision !== this.#revision) return;
      }
      return pages;
    } catch {
      if (revision === this.#revision) {
        this.#revision += 1;
        this.#review = undefined;
      }
      return undefined;
    }
  }
}
