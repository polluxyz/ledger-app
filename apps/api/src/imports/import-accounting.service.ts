/** 組裝帳務 API 的預覽和歷史分頁，驗權及提交沿用核心服務。 */
import { Injectable } from '@nestjs/common';
import { ImportHistoryService } from './import-history.service';
import { ImportPostingService } from './import-posting.service';
import type { ReviewVersion } from './import-review-session.types';
import type { BatchScope } from './import-staging.types';

@Injectable()
export class ImportAccountingService {
  constructor(
    private readonly posting: ImportPostingService,
    private readonly history: ImportHistoryService,
  ) {}

  async preview(actorId: string, scope: BatchScope, review: ReviewVersion) {
    const { summary, ...approval } = await this.posting.preview(actorId, scope, review);
    return { approval, summary };
  }

  async list(actorId: string, ledgerId: string, page: number, limit: number) {
    return this.history.list(actorId, ledgerId, page, limit);
  }
}
