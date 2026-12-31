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
import {
  formalSourceClaims,
  hasPostedReceiptSource,
  postingCatalog,
  postingReferences,
} from './import-posting-data';
import type { RecognitionAuthorization } from './import-recognition';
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
const lostAccess = new Set(['FORBIDDEN', 'NOT_FOUND', 'LEDGER_ARCHIVED', 'UNAUTHORIZED']);

/** 全部工作共用一個領件者。SQLite 保留實際工作與審核狀態。 */
@Injectable()
export class ImportIntakeService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly files: ImportDocumentReview;
  private readonly views: ImportReviewViewService;
  private readonly clock: () => number;
  private readonly turns = new Map<string, Promise<unknown>>();
  private readonly pendingResponses = new Set<{ scope: DocumentScope; cancelled: boolean }>();
  private drainRequested = false;
  private draining = false;
  private closed = false;

  constructor(
    private readonly staging: ImportStagingService,
    private readonly prisma: PrismaService,
    @Inject(IMPORT_INTAKE_OPTIONS) options: ImportIntakeOptions,
  ) {
    this.clock = options.staging.clock;
    this.files = new ImportDocumentReview(staging, prisma, {
      ...options.recognition,
      ...options.tableSuggestion,
      dailyPageLimit:
        options.recognition?.dailyPageLimit ?? options.staging.policy?.dailyPageLimit ?? 100,
      accessVersion: (scope) => this.accessVersion(scope),
      clock: this.clock,
      documentTurn: (scope, run) => this.serialize(scope, run),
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
      formalTransferCandidates: true,
      clock: this.clock,
      canEdit: async (scope) => {
        await requireLedgerAccess(prisma, scope.uploaderId, scope.ledgerId, 'EDITOR', false);
        return true;
      },
      // 與 T10 共用目錄與可見交易查詢，人工核對及入帳使用同一份版本依據。
      readCatalog: (scope) => postingCatalog(prisma, scope),
      readLedgerCurrency: ledgerCurrency,
      readSourceClaims: (scope) => formalSourceClaims(prisma, scope),
      references: async (scope, drafts, currency) =>
        (await postingReferences(prisma, scope, currency, drafts)).references,
      hasPostedReceiptSource: (scope, documentId) =>
        hasPostedReceiptSource(prisma, scope, documentId),
    });
    this.views = new ImportReviewViewService(staging, review, (scope) =>
      this.files.declined(scope),
    );
  }

  onApplicationBootstrap(): void {
    this.staging.processWhenOpen(() => this.processQueued());
  }

  onModuleDestroy(): void {
    this.closed = true;
    this.files.close();
  }

  processQueued(): void {
    if (this.closed) return;
    this.drainRequested = true;
    if (!this.draining) void this.drain();
  }

  private async drain(): Promise<void> {
    this.draining = true;
    try {
      while (!this.closed && this.drainRequested) {
        this.drainRequested = false;
        await this.files.drain().catch(() => {
          // 暫存保存固定的失敗狀態。背景程序不記錄原始錯誤。
        });
      }
    } finally {
      this.draining = false;
    }
  }

  removeBatch(scope: BatchScope): void {
    this.cancelResponses(scope);
    this.files.invalidateBatch(scope);
  }

  cancelDocument(scope: DocumentScope): void {
    this.cancelResponses(scope);
    this.files.invalidate(scope);
  }

  private cancelResponses(scope: BatchScope & { documentId?: string }): void {
    for (const response of this.pendingResponses) {
      const candidate = response.scope;
      if (
        candidate.uploaderId === scope.uploaderId &&
        candidate.ledgerId === scope.ledgerId &&
        candidate.batchId === scope.batchId &&
        (scope.documentId === undefined || candidate.documentId === scope.documentId)
      )
        response.cancelled = true;
    }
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

  async page(scope: DocumentScope, actor: JwtPayload, page: number, change?: PageChange) {
    if (change) await this.interruptApproval(scope, actor, change.revision);
    return this.withDocument(scope, actor, (document, viewer) =>
      this.files.preview(scope, document, viewer, page, change),
    );
  }

  async consent(
    scope: DocumentScope,
    actor: JwtPayload,
    input: { revision: string; consent: boolean; reviewedPages: number[] },
  ) {
    if (!input.consent) await this.interruptApproval(scope, actor, input.revision);
    await this.withDocument(scope, actor, (_, viewer, _verifyResponse, stillAuthorized) =>
      this.files.consent(scope, viewer, input, stillAuthorized),
    );
    if (input.consent) this.processQueued();
    return { consent: input.consent };
  }

  columns(
    scope: DocumentScope,
    actor: JwtPayload,
    input: { sheet?: string; headerRow?: number; suggestRevision?: string },
  ) {
    if (scope.uploaderId !== actor.sub) throw notFound();
    const opening = input.suggestRevision
      ? this.staging.captureRecognitionOpening(scope)
      : undefined;
    return this.withDocument(
      scope,
      actor,
      (document, viewer, verifyResponse, stillAuthorized) =>
        this.files.readColumns(
          scope,
          document,
          viewer,
          input,
          stillAuthorized,
          opening && { opening, verifyResponse },
        ),
      !input.suggestRevision,
    );
  }

  async applyColumns(
    scope: DocumentScope,
    actor: JwtPayload,
    input: { revision: string; fields: ColumnFields },
  ) {
    await this.withDocument(scope, actor, (document, viewer, _verifyResponse, stillAuthorized) =>
      this.files.applyColumns(scope, document, viewer, input, stillAuthorized),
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

  private async checkDelivery(
    { ledgerId }: DocumentScope,
    actor: JwtPayload,
    version: number,
  ): Promise<boolean> {
    // 關聯條件由同一個 SELECT 判定，避免兩次讀取之間登出。
    const member = await this.prisma.ledgerMember.findFirst({
      where: {
        ledgerId,
        userId: actor.sub,
        updatedAt: new Date(version),
        role: { in: ['OWNER', 'EDITOR'] },
        ledger: { archivedAt: null },
        user: {
          authSessions: {
            some: { id: actor.sid, revokedAt: null, expiresAt: { gt: new Date(this.clock()) } },
          },
        },
      },
      select: { userId: true },
    });
    return member !== null;
  }

  private async interruptApproval(scope: DocumentScope, actor: JwtPayload, revision: string) {
    if (scope.uploaderId !== actor.sub) throw notFound();
    if (!this.files.hasImageApproval(scope, revision)) return;
    // 背景工作仍占用排程。在排程外完成驗權，再同步中止相同版本的核可。
    // 預檢只讀取狀態。由排程內的正式操作負責清理預覽。
    const document = await this.currentDocument(scope, () => false);
    const viewer = await this.viewer(scope, actor);
    if (!viewer || !(await this.checkDelivery(scope, actor, viewer.accessVersion))) {
      await requireLedgerAccess(this.prisma, scope.uploaderId, scope.ledgerId, 'EDITOR', false);
      throw noSession();
    }
    const now = this.clock();
    if (now >= viewer.sessionExpiresAt) throw noSession();
    if (now >= document.expiresAt) throw expired();
    this.files.interruptApproval(scope, viewer.key, revision, document.contentVersion);
  }

  private async viewer(
    scope: DocumentScope,
    actor: JwtPayload,
  ): Promise<{ key: string; accessVersion: number; sessionExpiresAt: number } | undefined> {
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
    return {
      key: JSON.stringify([actor.sid, version]),
      accessVersion: version,
      sessionExpiresAt: session.expiresAt.getTime(),
    };
  }

  private withDocument<T>(
    scope: DocumentScope,
    actor: JwtPayload,
    run: (
      document: Awaited<ReturnType<ImportReviewViewService['documents']>>[number],
      viewer: string,
      verifyResponse: (current?: () => boolean) => Promise<void>,
      stillAuthorized: RecognitionAuthorization,
    ) => Promise<T>,
    serialize = true,
  ): Promise<T> {
    if (scope.uploaderId !== actor.sub) throw notFound();
    const operate = async () => {
      const response = { scope, cancelled: false };
      this.pendingResponses.add(response);
      try {
        const document = await this.currentDocument(scope);
        const viewer = await this.viewer(scope, actor);
        if (!viewer) {
          await requireLedgerAccess(this.prisma, scope.uploaderId, scope.ledgerId, 'EDITOR', false);
          throw noSession();
        }
        if (response.cancelled) throw notFound();
        const stillAuthorized: RecognitionAuthorization = Object.assign(
          async () => (await this.viewer(scope, actor))?.key === viewer.key,
          {
            sessionExpiresAt: viewer.sessionExpiresAt,
            checkDelivery: async (accessVersion = viewer.accessVersion) => {
              if (accessVersion !== viewer.accessVersion) return false;
              return this.checkDelivery(scope, actor, accessVersion);
            },
          },
        );
        const verifyResponse = async (isCurrent = () => true) => {
          if (!isCurrent()) return;
          const current = await this.currentDocument(scope, isCurrent);
          if (!isCurrent()) return;
          const currentViewer = await this.viewer(scope, actor);
          if (!isCurrent()) return;
          if (
            currentViewer?.key !== viewer.key ||
            current.contentVersion !== document.contentVersion
          ) {
            if (!response.cancelled) this.files.invalidate(scope);
            await requireLedgerAccess(
              this.prisma,
              scope.uploaderId,
              scope.ledgerId,
              'EDITOR',
              false,
            );
            throw new AppException(409, 'IMPORT_VERSION_CONFLICT', '匯入授權已變更');
          }
          if (response.cancelled) throw notFound();
          if (current.expiresAt <= this.clock()) {
            this.files.invalidate(scope);
            throw expired();
          }
        };
        const result = await run(document, viewer.key, verifyResponse, stillAuthorized);
        // 建議在採用前完成回應驗權，這段驗權也受 60 秒時限限制。
        if (serialize) await verifyResponse();
        return result;
      } catch (error) {
        if (error instanceof AppException && lostAccess.has(error.errorCode))
          this.files.invalidate(scope);
        throw error;
      } finally {
        this.pendingResponses.delete(response);
      }
    };
    // 欄位建議已有名額與副本版本檢查。人工操作可在建議期間取消該副本。
    return serialize ? this.serialize(scope, operate) : operate();
  }

  private async currentDocument(scope: DocumentScope, isCurrent = () => true) {
    const documents = await this.views.documents(scope);
    const document = documents.find((item) => item.documentId === scope.documentId);
    if (!document || document.status === 'CANCELLED') {
      if (isCurrent()) this.files.invalidate(scope);
      throw notFound();
    }
    if (document.expiresAt <= this.clock()) {
      if (isCurrent()) this.files.invalidate(scope);
      throw expired();
    }
    return document;
  }

  private serialize<T>(scope: DocumentScope, run: () => Promise<T>): Promise<T> {
    const key = JSON.stringify([scope.uploaderId, scope.ledgerId, scope.batchId, scope.documentId]);
    const result = (this.turns.get(key) ?? Promise.resolve()).then(run);
    const turn = result.catch(() => undefined);
    this.turns.set(key, turn);
    return result.finally(() => {
      if (this.turns.get(key) === turn) this.turns.delete(key);
    });
  }
}
