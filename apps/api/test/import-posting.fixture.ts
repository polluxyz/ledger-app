/** 專用空庫路徑與真實暫存夾具。只直接建立並清理本輪的虛構樣本。 */
import { initializeGenerationMarker } from '../src/imports/import-staging-disk';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { parseEnv } from 'node:util';
import { ConfigService } from '@nestjs/config';
import { AccountsService } from '../src/accounts/accounts.service';
import type { Env } from '../src/config/env.validation';
import {
  ImportPostingService,
  type PostingApproval,
  type PostingPoint,
} from '../src/imports/import-posting.service';
import type { ReceiptControl, RowPointer } from '../src/imports/import-reconciliation.types';
import type { ReviewDecision } from '../src/imports/import-review-session.types';
import { ImportStagingService, type StagingOptions } from '../src/imports/import-staging.service';
import type {
  BatchScope,
  DraftInput,
  ImportPage,
  SourceRow,
} from '../src/imports/import-staging.types';
import { PrismaService } from '../src/prisma/prisma.service';

const all = { filter: 'ALL' } as const;
const ready = { filter: 'READY' } as const;
const expectedDatabase = 'ledger_import_post_empty_test';
const day = '2026-01-31';

function connectionString() {
  const urls = ['.env', '.env.test'].map((file) => {
    const value = parseEnv(readFileSync(file, 'utf8')).DATABASE_URL;
    const url = value && new URL(value);
    if (
      !url ||
      decodeURIComponent(url.pathname.slice(1)) !== expectedDatabase ||
      !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    )
      throw new Error('匯入整合測試只允許指定本機測試庫');
    return url;
  });
  if (urls[0]!.origin !== urls[1]!.origin || urls[0]!.host !== urls[1]!.host)
    throw new Error('兩份 env 須指向同一本機測試庫');
  return urls[1]!.href;
}

export function postingSource(ordinal: number, amount: number, disposition = 'keep'): SourceRow {
  return {
    ordinal,
    reference: `虛構來源 ${ordinal}`,
    positions: [{ sheet: 'CSV', row: ordinal }],
    currency: 'TWD',
    amountMinor: String(amount),
    disposition,
  };
}

export class ImportPostingFixture {
  readonly empty = {
    transactions: 0,
    groups: 0,
    claims: 0,
    keys: 0,
    accounts: 0,
    categories: 0,
    resolutions: 0,
    sourceLinks: 0,
    batches: 0,
    confirmations: 0,
  };
  readonly prisma = new PrismaService(
    new ConfigService<Env, true>({
      DATABASE_URL: connectionString(),
    }),
  );
  readonly uploaderId = randomUUID();
  readonly ledgerId = randomUUID();
  readonly strangerId = randomUUID();
  readonly otherLedgerId = randomUUID();
  readonly generation = randomUUID();
  now = Date.UTC(2026, 11, 18);
  scope!: BatchScope;
  posting!: ImportPostingService;
  staging?: ImportStagingService;
  root?: string;
  ownsFixture = false;
  proposalDocument?: string;
  selectedRows: RowPointer[] = [];
  private hook?: { point: PostingPoint; run: () => void | Promise<void> };

  async start() {
    const [target] = await this.prisma.$queryRaw<{ db: string; other: number }[]>`
      SELECT current_database() AS db, count(*)::int AS other
      FROM pg_stat_activity
      WHERE datname = current_database() AND pid <> pg_backend_pid()
        AND backend_type = 'client backend'`;
    if (target?.db !== expectedDatabase || target.other !== 0)
      throw new Error('指定測試庫驗證失敗，或仍有其他用戶端');
    await this.prisma.$transaction(async (tx) => {
      await tx.user.createMany({
        data: [this.uploaderId, this.strangerId].map((id) => ({
          id,
          email: `${id}@example.invalid`,
          name: '虛構入帳使用者',
          passwordHash: 'fixture-cannot-login',
        })),
      });
      await tx.ledger.createMany({
        data: [
          { id: this.ledgerId, name: '虛構共享測試帳本', kind: 'SHARED' },
          { id: this.otherLedgerId, name: '虛構隔離測試帳本' },
        ],
      });
      await tx.ledgerMember.createMany({
        data: [
          { ledgerId: this.ledgerId, userId: this.uploaderId, role: 'EDITOR' },
          { ledgerId: this.ledgerId, userId: this.strangerId, role: 'OWNER' },
          { ledgerId: this.otherLedgerId, userId: this.strangerId, role: 'OWNER' },
        ],
      });
      await tx.ledgerPerson.create({ data: { ledgerId: this.ledgerId, userId: this.uploaderId } });
    });
    this.ownsFixture = true;
    this.root = await mkdtemp(join(tmpdir(), 'ledger-t10c-'));
    initializeGenerationMarker({ root: this.root, generation: this.generation });
    await this.restart();
    await this.newBatch();
  }

  async newBatch(ledgerId = this.ledgerId) {
    const owner = { ledgerId, uploaderId: this.uploaderId };
    const { id } = (await this.stage().mutate(
      { action: 'create', scope: owner },
      randomUUID(),
    )) as { id: string };
    this.scope = { ...owner, batchId: id };
  }

  async restart(policy?: StagingOptions['policy']) {
    await this.staging?.onModuleDestroy();
    const staging = new ImportStagingService(
      {
        root: this.root!,
        generation: this.generation,
        clock: () => this.now,
        policy,
      },
      this.prisma,
    );
    this.staging = staging;
    await staging.onModuleInit();
    if (policy && !(await staging.allows(this.uploaderId))) throw new Error('測試匯入未開放');
    this.posting = new ImportPostingService(this.prisma, staging, {
      clock: () => this.now,
      // 未提供測試提案時，和正式核對入口使用相同的來源快照。
      hints: () =>
        this.proposalDocument
          ? [
              {
                documentId: this.proposalDocument,
                direction: 'EXPENSE',
                account: { name: '匯入旅行卡', type: 'CREDIT_CARD', institutionId: 'taishin' },
                categoryName: '匯入旅費',
              },
            ]
          : undefined,
      interrupt: async (point) => {
        if (this.hook?.point !== point) return;
        const { run } = this.hook;
        this.hook = undefined;
        await run();
      },
    });
  }

  async close() {
    try {
      if (this.ownsFixture)
        await this.prisma.$transaction(async (tx) => {
          await tx.transaction.deleteMany({
            where: { ledgerId: { in: [this.ledgerId, this.otherLedgerId] } },
          });
          await tx.split.deleteMany({ where: { ledgerId: this.ledgerId } });
          await tx.ledger.deleteMany({
            where: { id: { in: [this.ledgerId, this.otherLedgerId] } },
          });
          await tx.user.deleteMany({ where: { id: { in: [this.uploaderId, this.strangerId] } } });
        });
    } finally {
      try {
        await this.staging?.onModuleDestroy();
        if (this.root) await rm(this.root, { recursive: true, force: true });
      } finally {
        await this.prisma.$disconnect();
      }
    }
  }

  stage() {
    if (!this.staging) throw new Error('暫存尚未啟動');
    return this.staging;
  }

  createCategory(name: string) {
    return this.prisma.category.create({
      data: { ledgerId: this.ledgerId, name, type: 'EXPENSE' },
    });
  }

  createAccount(name: string, card = false) {
    return this.prisma.account.create({
      data: {
        userId: this.uploaderId,
        name,
        type: card ? 'CREDIT_CARD' : 'CASH',
        institutionId: card ? 'taishin' : null,
      },
    });
  }

  createTemporaryAccount() {
    return this.prisma.account.create({
      data: { userId: this.uploaderId, isTemporary: true, name: '虛構臨時帳戶' },
    });
  }

  match(
    accountId: string,
    role: 'ACCOUNT' | 'TRANSFER_ACCOUNT' = 'ACCOUNT',
  ): NonNullable<DraftInput['candidateGroups']>[number] {
    return {
      role,
      candidates: [
        {
          target: { kind: 'ACCOUNT', id: accountId, ownerId: this.uploaderId },
          reason: 'VERIFIED',
        },
      ],
      selection: { candidateIndex: 0, reason: 'VERIFIED' },
    };
  }

  categoryMatch(categoryId: string): NonNullable<DraftInput['candidateGroups']>[number] {
    return {
      role: 'CATEGORY',
      candidates: [
        {
          target: { kind: 'CATEGORY', id: categoryId, ledgerId: this.ledgerId },
          reason: 'VERIFIED',
        },
      ],
      selection: { candidateIndex: 0, reason: 'VERIFIED' },
    };
  }

  async publish(page: ImportPage, pdf?: Buffer): Promise<string> {
    const stage = this.stage();
    const { version } = (await stage.batch(this.scope)) as { version: number };
    const file = await stage.receive(
      this.scope,
      Readable.from([pdf ?? Buffer.from('name,amount\nsynthetic,50\n')]),
    );
    const { documentId } = (await stage.upload(
      this.scope,
      version,
      pdf ? 'PDF' : 'CSV',
      file,
      randomUUID(),
    )) as {
      documentId: string;
    };
    await stage.publishPage(await stage.claim({ ...this.scope, documentId }), page);
    return documentId;
  }

  async decide(decision: ReviewDecision) {
    const session = this.posting.reviewSession();
    const { version } = await session.preview(this.scope, all);
    await session.setDecision(this.scope, { ...all, version, decision });
  }

  async control(documentId: string, subtotal: number) {
    await this.decide({
      documentId,
      kind: 'CONTROL',
      origin: 'SOURCE',
      control: { currency: 'TWD', kind: 'NET', subtotalOrdinals: [subtotal] },
    });
  }

  async pick(rows: readonly RowPointer[]) {
    const session = this.posting.reviewSession();
    const { version } = await session.preview(this.scope, ready);
    await session.select(this.scope, { ...ready, version, mode: 'EXPLICIT', rows });
    const selected = await session.preview(this.scope, ready);
    return this.posting.preview(this.uploaderId, this.scope, {
      ...ready,
      version: selected.version,
    });
  }

  async prepare(
    count: number,
    options: { selected?: number; proposals?: boolean; equal?: boolean } = {},
  ) {
    const matches = options.proposals
      ? []
      : [
          this.match((await this.createAccount('虛構現金')).id),
          this.categoryMatch((await this.createCategory('虛構支出')).id),
        ];
    const amounts = Array.from({ length: count }, (_, i) => (options.equal ? -500 : -100 - i));
    const rows = amounts.map((amount, i) => postingSource(i + 1, amount));
    const documentId = await this.publish({
      page: 1,
      rows: [
        ...rows,
        postingSource(
          count + 1,
          amounts.reduce((sum, amount) => sum + amount, 0),
          'subtotal',
        ),
      ],
      drafts: rows.map(({ ordinal, amountMinor }) => ({
        date: options.equal ? day : `2026-01-${String(((ordinal - 1) % 31) + 1).padStart(2, '0')}`,
        currency: 'TWD',
        amountMinor,
        rowOrdinals: [ordinal],
        issueCodes: [],
        candidateGroups: matches,
      })),
    });
    if (options.proposals) {
      this.proposalDocument = documentId;
      const session = this.posting.reviewSession();
      const { version, matching } = await session.preview(this.scope, all);
      await session.applyMatching(this.scope, {
        ...all,
        version,
        selections: matching.groups.map(({ id, drafts }) => ({
          groupId: id,
          draftIds: drafts.map(({ draftId }) => draftId),
          choice: { kind: 'PROPOSAL' },
        })),
      });
    }
    await this.control(documentId, count + 1);
    if (options.equal) {
      const review = this.posting.reviewSession();
      const { rows: before } = await review.preview(this.scope, all);
      for (const row of before.filter(({ ordinal }) => ordinal <= count)) {
        await this.decide({
          documentId,
          draftId: row.draftIds[0]!,
          kind: 'DETAIL',
          detail: { merchant: '虛構同店' },
        });
      }
      const { rows: duplicates } = await review.preview(this.scope, all);
      expect(duplicates.filter(({ status }) => status === 'DUPLICATE')).toHaveLength(count);
      for (const row of duplicates.filter(({ ordinal }) => ordinal <= count)) {
        await this.decide({ documentId, draftId: row.draftIds[0]!, kind: 'DUPLICATE', keep: true });
      }
    }
    this.selectedRows = rows.map(({ ordinal }) => ({ documentId, ordinal }));
    return this.pick(this.selectedRows.slice(0, options.selected ?? count));
  }

  async seedReceipt() {
    const account = await this.createAccount('虛構收據帳戶');
    const food = await this.createCategory('虛構食品');
    const supplies = await this.createCategory('虛構日用品');
    const documentId = await this.publish({
      page: 1,
      rows: [
        { ...postingSource(1, 50_000, 'subtotal'), reference: 'Paid', description: '實付' },
        { ...postingSource(2, 10_000, 'receipt-component'), description: '虛構品項' },
        postingSource(3, 8_000, 'receipt-component'),
        postingSource(4, 12_000, 'receipt-component'),
        { ...postingSource(5, 21_000, 'receipt-component'), reference: '虛構末項' },
        { ...postingSource(6, -1_000, 'receipt-component'), reference: 'Discount on 虛構末項' },
      ],
      drafts: [
        {
          purchaseDate: '2025-12-31',
          postingDate: '2026-01-01',
          dateBasis: 'POSTING',
          currency: 'TWD',
          amountMinor: '-50000',
          rowOrdinals: [1],
          issueCodes: [],
          candidateGroups: [this.match(account.id), this.categoryMatch(food.id)],
        },
      ],
    });
    return { documentId, food, supplies };
  }

  async prepareReceipt(mode: ReceiptControl['mode'], merchant?: string) {
    const { documentId, food, supplies } = await this.seedReceipt();
    const beforeReceipt = await this.posting.reviewSession().preview(this.scope, all);
    const draftId = beforeReceipt.rows[0]!.draftIds[0]!;
    if (merchant !== undefined)
      await this.decide({ documentId, draftId, kind: 'DETAIL', detail: { merchant } });
    const receipt = {
      draftId,
      paidOrdinal: 1,
      mode,
      items: [
        { ordinal: 2, categoryId: food.id },
        { ordinal: 3, categoryId: food.id },
        { ordinal: 4, categoryId: supplies.id },
        { ordinal: 5, categoryId: supplies.id },
      ],
      adjustments: [{ ordinal: 6, itemOrdinal: 5, kind: 'DISCOUNT' as const }],
    };
    await this.decide({ documentId, kind: 'RECEIPT', receipt });
    const sources = Array.from({ length: 6 }, (_, index) => ({ documentId, ordinal: index + 1 }));
    return { documentId, receipt, sources, beforeReceipt, preview: await this.pick(sources) };
  }

  async prepareTransfer(
    existing: boolean,
    titles?: { debit?: string; credit?: string; editedDebit?: string; editedCredit?: string },
  ) {
    const from = await this.createAccount('虛構銀行');
    const to = await this.createAccount('虛構信用卡', true);
    const prior = existing
      ? await this.prisma.transaction.create({
          data: {
            type: 'TRANSFER',
            ledgerId: this.ledgerId,
            creatorId: this.uploaderId,
            accountId: from.id,
            toAccountId: to.id,
            amount: 1_500_000,
            date: new Date(day),
          },
        })
      : undefined;
    const documentId = await this.publish({
      page: 1,
      rows: [
        { ...postingSource(1, -1_500_000), description: titles?.debit },
        { ...postingSource(2, 1_500_000), description: titles?.credit },
        postingSource(3, 0, 'subtotal'),
      ],
      drafts: [
        [from.id, to.id],
        [to.id, from.id],
      ].map(([account, other], i) => ({
        date: day,
        amountMinor: String(i ? 1_500_000 : -1_500_000),
        currency: 'TWD',
        rowOrdinals: [i + 1],
        issueCodes: [],
        candidateGroups: [this.match(account!), this.match(other!, 'TRANSFER_ACCOUNT')],
      })),
    });
    await this.control(documentId, 3);
    const { rows } = await this.posting.reviewSession().preview(this.scope, all);
    await this.decide({
      documentId,
      kind: 'TRANSFER',
      draftId: rows[0]!.draftIds[0]!,
      toDraftId: rows[1]!.draftIds[0]!,
      existingId: prior?.id,
    });
    for (const [index, merchant] of [titles?.editedDebit, titles?.editedCredit].entries()) {
      if (merchant !== undefined)
        await this.decide({
          documentId,
          draftId: rows[index]!.draftIds[0]!,
          kind: 'DETAIL',
          detail: { merchant },
        });
    }
    return {
      preview: await this.pick([
        { documentId, ordinal: 1 },
        { documentId, ordinal: 2 },
      ]),
      prior,
      documentId,
    };
  }

  confirm(preview: PostingApproval, key: string = randomUUID(), resume = false) {
    const { review, previewId, groupIds } = preview;
    return this.posting.confirm(this.uploaderId, this.scope, {
      review,
      previewId,
      groupIds,
      key,
      resume,
      confirmed: true,
    });
  }

  async assertUnauthorized(preview: PostingApproval, key: string) {
    const { review, previewId, groupIds } = preview;
    const command = { review, previewId, groupIds, key, confirmed: true } as const;
    await expect(this.posting.confirm(this.strangerId, this.scope, command)).rejects.toMatchObject({
      errorCode: 'NOT_FOUND',
    });
    await expect(
      this.posting.confirm(
        this.strangerId,
        { ...this.scope, uploaderId: this.strangerId },
        command,
      ),
    ).rejects.toMatchObject({ errorCode: 'NOT_FOUND' });
    await expect(
      this.posting.confirm(
        this.strangerId,
        { ...this.scope, uploaderId: this.strangerId, ledgerId: this.otherLedgerId },
        command,
      ),
    ).rejects.toMatchObject({ errorCode: 'NOT_FOUND' });
    const where = { ledgerId_userId: { ledgerId: this.ledgerId, userId: this.uploaderId } };
    await this.prisma.ledgerMember.update({ where, data: { role: 'VIEWER' } });
    await expect(this.confirm(preview, key)).rejects.toMatchObject({ errorCode: 'FORBIDDEN' });
    await this.prisma.ledgerMember.update({ where, data: { role: 'EDITOR' } });
  }

  async revoke() {
    await this.prisma.ledgerMember.delete({
      where: { ledgerId_userId: { ledgerId: this.ledgerId, userId: this.uploaderId } },
    });
  }

  async changeAccess(change: 'archive' | 'revoke') {
    if (change === 'revoke') await this.revoke();
    else
      await this.prisma.ledger.update({
        where: { id: this.ledgerId },
        data: { archivedAt: new Date(this.now) },
      });
  }

  at(point: PostingPoint, run: () => void | Promise<void>) {
    this.hook = { point, run };
  }

  interrupt(point: PostingPoint) {
    this.at(point, () => {
      throw new Error('中斷驗收');
    });
  }

  progress() {
    return this.stage().readPostingProgress(this.scope);
  }

  remaining() {
    return this.posting.remaining(this.uploaderId, this.scope, this.selectedRows);
  }

  async selectRemaining() {
    return this.pick(await this.remaining());
  }

  transactions() {
    return this.prisma.transaction.findMany({
      where: { ledgerId: this.ledgerId },
      orderBy: { id: 'asc' },
    });
  }

  async balances() {
    const accounts = await this.prisma.account.findMany({
      where: { userId: this.uploaderId },
      orderBy: { type: 'asc' },
    });
    const { balances } = await new AccountsService(this.prisma).calculateBalances(accounts);
    return [...balances.values()];
  }

  async dispositions() {
    return (
      await this.prisma.importGroupTransaction.findMany({ where: { ledgerId: this.ledgerId } })
    ).map(({ disposition }) => disposition);
  }

  async counts() {
    const db = this.prisma;
    const where = { ledgerId: this.ledgerId };
    return {
      transactions: await db.transaction.count({ where }),
      groups: await db.importConfirmationGroup.count({ where }),
      claims: await db.importSourceClaim.count({ where }),
      keys: await db.idempotencyKey.count({ where: { userId: this.uploaderId } }),
      accounts: await db.account.count({ where: { userId: this.uploaderId } }),
      categories: await db.category.count({ where }),
      resolutions: await db.importProposalResolution.count({ where }),
      sourceLinks: await db.importSourceTransaction.count({ where }),
      batches: await db.importBatch.count({ where }),
      confirmations: await db.importConfirmation.count({ where }),
    };
  }
}
