/** 只供隔離桌機測試的操作入口。以共同服務處理暫存和審核。 */
import { Inject, Injectable, type OnModuleDestroy } from '@nestjs/common';
import { AppException } from '../common/exceptions/app.exception';
import { PrismaService } from '../prisma/prisma.service';
import type { DesktopCommand } from './import-desktop-test.dto';
import { ImportDocumentReview, type DocumentReviewOptions } from './import-document-review';
import { ImportReviewViewService, matchingView } from './import-review-view.service';
import { filters, invalidDesktop, reviewPage, summaryView } from './import-review-view';
import { createStagedReviewSession, type StagedReviewSessionInputs } from './import-review-staging';
import { ImportStagingService } from './import-staging.service';
import type { BatchScope } from './import-staging.types';
import type { ReviewViewAction } from './import-review-view.types';

export const DESKTOP_TEST_OPTIONS = Symbol('desktop-import-test');
export type DesktopTestOptions = DocumentReviewOptions & Omit<StagedReviewSessionInputs, 'clock'>;

/** 測試控制器只可透過 register 的測試選項建立。 */
@Injectable()
export class ImportDesktopTestService implements OnModuleDestroy {
  private readonly views: ImportReviewViewService;
  private readonly files;

  constructor(
    private readonly staging: ImportStagingService,
    prisma: PrismaService,
    @Inject(DESKTOP_TEST_OPTIONS) private readonly options: DesktopTestOptions,
  ) {
    this.files = new ImportDocumentReview(staging, prisma, {
      ...options,
      previewPolicy: {
        requireMask: true,
        defaultRectangle: (width, height) => ({
          left: 0,
          top: 0,
          right: Math.max(1, Math.floor(width / 4)),
          bottom: Math.max(1, Math.floor(height / 8)),
        }),
      },
      reportProviderError(error: unknown) {
        if (error instanceof AppException) throw error;
        throw new AppException(
          422,
          'IMPORT_PROVIDER_ERROR',
          error instanceof Error ? error.message : String(error),
        );
      },
      dailyPageLimit: 256,
      disclosure: {
        recipient: '本機離線替身',
        purpose: '將核對過的影像轉為草稿',
        fields: '逐頁遮蔽後的圖片',
        retention: '暫存在本次程序記憶體',
      },
    });
    this.views = new ImportReviewViewService(
      staging,
      createStagedReviewSession(staging, options),
      (scope) => this.files.declined(scope),
    );
  }

  onModuleDestroy(): void {
    this.files.close();
  }

  async operate(scope: BatchScope, command: DesktopCommand) {
    const { operation: op, scope: query, viewer } = command;
    if (op.kind === 'review') return this.views.view(scope, query);
    if (op.kind === 'resume') {
      const saved = await this.views.review.resumePage(scope);
      const filter =
        (Object.keys(filters) as (keyof typeof filters)[]).find(
          (key) => filters[key] === saved.filter,
        ) ?? 'all';
      return this.views.view(scope, { filter, documentId: saved.documentId ?? '', page: 1 });
    }
    if (op.kind === 'process') {
      await this.staging.batch(scope);
      await this.files.drain();
      return this.views.view(scope, query);
    }
    const current = await this.views.current(scope, query, op.version);
    const request = { ...reviewPage(query), version: current.version };
    if (op.kind === 'matching') return matchingView(current);
    if (op.kind === 'confirmation')
      return summaryView(await this.views.review.summary(scope, request), query);
    if (
      op.kind === 'preview' ||
      op.kind === 'columns' ||
      (op.kind === 'apply' && 'documentId' in op.action)
    ) {
      const documentId =
        op.kind === 'apply'
          ? 'documentId' in op.action
            ? op.action.documentId
            : ''
          : op.documentId;
      const document = (await this.views.documents(scope)).find(
        (item) => item.documentId === documentId,
      );
      if (!document || document.status === 'CANCELLED')
        throw new AppException(404, 'NOT_FOUND', '找不到匯入文件');
      const docScope = { ...scope, documentId };
      if (op.kind === 'preview' || op.kind === 'columns') {
        const result =
          op.kind === 'preview'
            ? await this.files.preview(docScope, document, viewer, op.page, op.change)
            : await this.files.readColumns(docScope, document, viewer, op);
        return {
          ...result,
          reviewVersion: (await this.views.review.preview(scope, reviewPage(query))).version,
        };
      }
      if (op.action.kind === 'applyColumns')
        await this.files.applyColumns(docScope, document, viewer, op.action);
      if (op.action.kind === 'consent' || op.action.kind === 'decline')
        await this.files.consent(docScope, viewer, {
          revision: op.action.revision,
          consent: op.action.kind === 'consent',
        });
      return this.views.view(scope, query);
    }
    if (op.kind !== 'apply') throw invalidDesktop('無法辨識匯入操作');
    return this.views.apply(scope, query, op.version, op.action as ReviewViewAction);
  }
}
