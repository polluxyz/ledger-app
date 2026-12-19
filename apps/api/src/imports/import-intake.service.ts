/** 正式暫存服務。所有文件操作綁定當下成員權限與登入紀錄。 */
import {
  Inject,
  Injectable,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import type { JwtPayload } from '@ledger/shared';
import { AppException } from '../common/exceptions/app.exception';
import { requireLedgerAccess } from '../ledgers/require-ledger-access';
import { PrismaService } from '../prisma/prisma.service';
import { ImportDocumentReview, type PageChange } from './import-document-review';
import type { ApplyMatching } from './import-matching.service';
import type { ColumnFields, ReviewViewAction, ReviewViewScope } from './import-review-view.types';
import { hasPostedReceiptSource, postingCatalog, postingReferences } from './import-posting-data';
import { createStagedReviewSession } from './import-review-staging';
import { ImportReviewViewService, matchingView } from './import-review-view.service';
import { filters, reviewPage } from './import-review-view';
import { ImportStagingService } from './import-staging.service';
import type { BatchScope, DocumentScope } from './import-staging.types';
import type { ImportIntakeOptions } from './import-intake.module';

export const IMPORT_INTAKE_OPTIONS = Symbol('import-intake-options');

const notFound = () => new AppException(404, 'NOT_FOUND', '找不到匯入文件');
const expired = () => new AppException(409, 'IMPORT_DOCUMENT_REQUIRED', '請補上原始匯入文件');
const noSession = () => new AppException(401, 'UNAUTHORIZED', '登入已失效');

/** 全部工作共用一個領件者。SQLite 保留實際工作與審核狀態。 */
@Injectable()
export class ImportIntakeService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly files: ImportDocumentReview;
  private readonly views: ImportReviewViewService;
  private readonly clock: () => number;
  private turn: Promise<unknown> = Promise.resolve();
  private drainScheduled = false;
  private closed = false;

  constructor(
    staging: ImportStagingService,
    private readonly prisma: PrismaService,
    @Inject(IMPORT_INTAKE_OPTIONS) options: ImportIntakeOptions,
  ) {
    this.clock = options.staging.clock;
    this.files = new ImportDocumentReview(staging, prisma, {
      ...options.recognition,
      ...options.tableSuggestion,
      accessVersion: (scope) => this.accessVersion(scope),
      clock: this.clock,
    });
    const ledgerCurrency = async ({ ledgerId }: BatchScope) => {
      const ledger = await prisma.ledger.findUnique({
        where: { id: ledgerId },
        select: { currency: true },
      });
      if (!ledger) throw new AppException(404, 'NOT_FOUND', '找不到帳本');
      return ledger.currency;
    };
    const review = createStagedReviewSession(staging, {
      clock: this.clock,
      canEdit: async (scope) => {
        await requireLedgerAccess(prisma, scope.uploaderId, scope.ledgerId, 'EDITOR', false);
        return true;
      },
      // 與 T10 共用目錄與可見交易查詢，人工核對及入帳使用同一份版本依據。
      readCatalog: (scope) => postingCatalog(prisma, scope),
      readLedgerCurrency: ledgerCurrency,
      references: async (scope) =>
        (await postingReferences(prisma, scope, await ledgerCurrency(scope))).references,
      hasPostedReceiptSource: (scope, documentId) =>
        hasPostedReceiptSource(prisma, scope, documentId),
    });
    this.views = new ImportReviewViewService(staging, review, (scope) =>
      this.files.declined(scope),
    );
  }

  onApplicationBootstrap(): void {
    this.processQueued();
  }

  onModuleDestroy(): void {
    this.closed = true;
    this.files.close();
  }

  processQueued(): void {
    if (this.closed || this.drainScheduled) return;
    this.drainScheduled = true;
    void this.serialize(async () => {
      this.drainScheduled = false;
      if (!this.closed) await this.files.drain();
    }).catch(() => {
      // 失敗的文件或暫存服務會各自保留固定狀態。背景程序不記原始錯誤內容。
    });
  }

  removeBatch(scope: BatchScope): void {
    this.files.invalidateBatch(scope);
  }

  cancelDocument(scope: DocumentScope): void {
    this.files.invalidate(scope);
  }

  review(scope: BatchScope, query: ReviewViewScope) {
    return this.views.view(scope, query);
  }

  async resume(scope: BatchScope): Promise<ReviewViewScope> {
    const saved = await this.views.review.resumePage(scope);
    const filter = (Object.keys(filters) as ReviewViewScope['filter'][]).find(
      (key) => filters[key] === saved.filter,
    );
    return { filter: filter ?? 'all', documentId: saved.documentId ?? '', page: 1 };
  }

  async matching(scope: BatchScope, query: ReviewViewScope, version: string) {
    const current = await this.views.current(scope, query, version);
    const { groups, accountOptions, categoryOptions } = current.matching;
    return {
      ...matchingView(current),
      accountOptions: accountOptions.map(({ id, name, type, institutionId }) => ({
        id,
        name,
        type,
        institutionId,
      })),
      categoryOptions: categoryOptions.map(({ id, name, type }) => ({ id, name, type })),
      groups: groups.map(({ id, role, drafts, candidates, recommendedId, proposal, issue }) => ({
        id,
        role,
        candidates: candidates.map(({ id, name, reason }) => ({ id, name, reason })),
        recommendedId,
        proposal,
        issue,
        drafts: drafts.map(({ draftId, documentId, issue }) => ({ draftId, documentId, issue })),
      })),
    };
  }

  apply(scope: BatchScope, query: ReviewViewScope, version: string, action: ReviewViewAction) {
    return this.views.apply(scope, query, version, action);
  }

  async applyMatching(
    scope: BatchScope,
    query: ReviewViewScope,
    version: string,
    selections: ApplyMatching['selections'],
  ) {
    await this.views.review.applyMatching(scope, { ...reviewPage(query), version, selections });
    return this.views.view(scope, query);
  }

  page(scope: DocumentScope, actor: JwtPayload, page: number, change?: PageChange) {
    return this.withDocument(scope, actor, (document, viewer) =>
      this.files.preview(scope, document, viewer, page, change),
    );
  }

  async consent(
    scope: DocumentScope,
    actor: JwtPayload,
    input: { revision: string; consent: boolean; reviewedPages: number[] },
  ) {
    await this.withDocument(scope, actor, async (_, viewer) => {
      await this.files.consent(scope, viewer, input, async () => {
        return (await this.viewer(scope, actor)) === viewer;
      });
    });
    return { consent: input.consent };
  }

  columns(
    scope: DocumentScope,
    actor: JwtPayload,
    input: { sheet?: string; headerRow?: number; suggestRevision?: string },
  ) {
    return this.withDocument(scope, actor, (document, viewer) =>
      this.files.readColumns(scope, document, viewer, input, async () => {
        return (await this.viewer(scope, actor)) === viewer;
      }),
    );
  }

  async applyColumns(
    scope: DocumentScope,
    actor: JwtPayload,
    input: { revision: string; fields: ColumnFields },
  ) {
    await this.withDocument(scope, actor, (document, viewer) =>
      this.files.applyColumns(scope, document, viewer, input),
    );
    return { published: true };
  }

  private async accessVersion({ ledgerId, uploaderId }: BatchScope): Promise<number | undefined> {
    const member = await this.prisma.ledgerMember.findUnique({
      where: { ledgerId_userId: { ledgerId, userId: uploaderId } },
      select: { role: true, updatedAt: true, ledger: { select: { archivedAt: true } } },
    });
    if (!member || member.role === 'VIEWER' || member.ledger.archivedAt !== null) return;
    return member.updatedAt.getTime();
  }

  private async viewer(scope: DocumentScope, actor: JwtPayload): Promise<string | undefined> {
    if (scope.uploaderId !== actor.sub) return;
    const version = await this.accessVersion(scope);
    if (version === undefined) return;
    const session = await this.prisma.authSession.findUnique({ where: { id: actor.sid } });
    if (
      !session ||
      session.userId !== actor.sub ||
      session.revokedAt !== null ||
      session.expiresAt.getTime() <= this.clock()
    )
      return;
    return JSON.stringify([actor.sid, version]);
  }

  private withDocument<T>(
    scope: DocumentScope,
    actor: JwtPayload,
    run: (
      document: Awaited<ReturnType<ImportReviewViewService['documents']>>[number],
      viewer: string,
    ) => Promise<T>,
  ): Promise<T> {
    if (scope.uploaderId !== actor.sub) throw notFound();
    return this.serialize(async () => {
      const documents = await this.views.documents(scope);
      const document = documents.find((item) => item.documentId === scope.documentId);
      if (!document || document.status === 'CANCELLED') {
        this.files.invalidate(scope);
        throw notFound();
      }
      if (document.expiresAt <= this.clock()) {
        this.files.invalidate(scope);
        throw expired();
      }
      const viewer = await this.viewer(scope, actor);
      if (!viewer) {
        this.files.invalidate(scope);
        await requireLedgerAccess(this.prisma, scope.uploaderId, scope.ledgerId, 'EDITOR', false);
        throw noSession();
      }
      const result = await run(document, viewer);
      if ((await this.viewer(scope, actor)) !== viewer) {
        this.files.invalidate(scope);
        await requireLedgerAccess(this.prisma, scope.uploaderId, scope.ledgerId, 'EDITOR', false);
        throw new AppException(409, 'IMPORT_VERSION_CONFLICT', '匯入授權已變更');
      }
      return result;
    });
  }

  private serialize<T>(run: () => Promise<T>): Promise<T> {
    const result = this.turn.then(run);
    this.turn = result.catch(() => undefined);
    return result;
  }
}
