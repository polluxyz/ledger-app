/** 啟動正式登入及帳務模組，只使用已遷移的專屬本機測試庫。 */
import { initializeGenerationMarker } from '../src/imports/import-staging-disk';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { parseEnv } from 'node:util';
import { Module, ValidationPipe, type DynamicModule, type INestApplication } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { PrismaPg } from '@prisma/adapter-pg';
import type { AuthTokenResponse, AuthUser } from '@ledger/shared';
import request from 'supertest';
import { AllExceptionsFilter } from '../src/common/filters/all-exceptions.filter';
import { validateEnv } from '../src/config/env.validation';
import { PrismaClient, type Prisma } from '../src/generated/prisma/client';
import { ImportAccountingModule } from '../src/imports/import-accounting.module';
import { ImportIntakeModule } from '../src/imports/import-intake.module';
import { AuthModule } from '../src/auth/auth.module';
import { PrismaModule } from '../src/prisma/prisma.module';
import { installImportBodyParsers } from '../src/imports/import-body-parser';
import { ImportPostingService } from '../src/imports/import-posting.service';
import {
  IMPORT_STAGING_OPTIONS,
  ImportStagingService,
  type StagingOptions,
} from '../src/imports/import-staging.service';
import type { ReviewVersion } from '../src/imports/import-review-session.types';
import type { BatchScope, ImportPage } from '../src/imports/import-staging.types';
import { PrismaService } from '../src/prisma/prisma.service';

const database = 'ledger_import_post_empty_test';
const password = 'Synthetic-Import-Test-01';

function testDatabase(): string {
  const urls = ['.env', '.env.test'].map((file) => {
    const value = parseEnv(readFileSync(file, 'utf8')).DATABASE_URL;
    const url = value && new URL(value);
    if (
      !url ||
      !['postgres:', 'postgresql:'].includes(url.protocol) ||
      !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
      url.pathname !== `/${database}`
    )
      throw new Error('兩份 env 都須指向核可的本機匯入專庫');
    return url;
  });
  if (urls[0]!.host !== urls[1]!.host) throw new Error('兩份 env 的資料庫主機及埠須一致');
  return urls[1]!.href;
}

/** 模擬正式暫存模組的匯出契約，注入真正的暫存服務。 */
@Module({})
class FixtureStagingModule {
  static register(root: string, clock: () => number, withReviewRoutes: boolean): DynamicModule {
    const generation = randomUUID();
    initializeGenerationMarker({ root, generation });
    const staging = { root, clock, generation };
    if (withReviewRoutes)
      return ImportIntakeModule.register({ imports: [PrismaModule, AuthModule], staging });
    return {
      module: FixtureStagingModule,
      providers: [{ provide: IMPORT_STAGING_OPTIONS, useValue: staging }, ImportStagingService],
      exports: [ImportStagingService],
    };
  }
}

export class ImportAccountingFixture {
  readonly ledgerId = randomUUID();
  private readonly emails: string[] = [];
  private root?: string;
  private app?: INestApplication;
  private readonly signingKey = randomUUID();
  queries?: Prisma.QueryEvent[];
  prisma!: PrismaService;
  staging!: ImportStagingService;
  posting!: ImportPostingService;
  now = Date.UTC(2026, 11, 18);

  async start(withReviewRoutes = false): Promise<void> {
    this.root = await mkdtemp(join(tmpdir(), 'ledger-import-accounting-'));
    await this.boot(undefined, undefined, false, withReviewRoutes);
  }

  async restartProduction(
    settings: Record<string, unknown>,
    overrides?: Pick<NonNullable<StagingOptions['policy']>, 'mount' | 'permit'>,
  ): Promise<void> {
    await this.app?.close();
    await this.boot(settings, overrides);
  }

  async restartWithProductionConfig(settings: Record<string, unknown>): Promise<void> {
    await this.app?.close();
    await this.boot(settings, undefined, true);
  }

  private async boot(
    settings?: Record<string, unknown>,
    overrides?: Pick<NonNullable<StagingOptions['policy']>, 'mount' | 'permit'>,
    realConfig = false,
    withReviewRoutes = false,
  ): Promise<void> {
    const databaseUrl = testDatabase();
    const env = validateEnv({
      ...settings,
      DATABASE_URL: databaseUrl,
      JWT_SECRET: this.signingKey,
      JWT_EXPIRES_IN: '1h',
      LLM_PROVIDER: 'fake',
    });
    const client = new PrismaClient({
      adapter: new PrismaPg({ connectionString: databaseUrl }),
      log: [{ level: 'query', emit: 'event' }],
    });
    client.$on('query', (event) => this.queries?.push(event));
    const clock = () => this.now;
    let imports: (DynamicModule | Promise<DynamicModule>)[];
    if (realConfig) {
      imports = [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          skipProcessEnv: true,
          validate: () => env,
        }),
        ImportAccountingModule.register(
          ImportIntakeModule.register({ imports: [PrismaModule, AuthModule] }),
        ),
      ];
    } else if (settings) {
      // 根模組載入時也驗證環境。兩份檔案已核對使用同一個測試庫。
      process.env.JWT_SECRET = this.signingKey;
      const { AppModule } = await import('../src/app.module.js');
      imports = [AppModule.withImport()];
    } else {
      imports = [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          skipProcessEnv: true,
          load: [
            () => ({
              DATABASE_URL: databaseUrl,
              JWT_SECRET: this.signingKey,
              JWT_EXPIRES_IN: '1h',
            }),
          ],
        }),
        ImportAccountingModule.register(
          FixtureStagingModule.register(this.root!, clock, withReviewRoutes),
          {
            clock,
          },
        ),
      ];
    }
    const builder = Test.createTestingModule({ imports })
      .overrideProvider(PrismaService)
      .useValue(Object.assign(client, { onModuleDestroy: () => client.$disconnect() }));
    if (settings && !realConfig)
      builder.overrideProvider(ConfigService).useValue(new ConfigService(env));
    if (overrides) {
      builder.overrideProvider(IMPORT_STAGING_OPTIONS).useValue({
        root: '',
        generation: '',
        ...env.importSettings.disk,
        clock,
        policy: { ...env.importSettings, ...overrides },
      } satisfies StagingOptions);
    }
    const testingModule = await builder.compile();
    this.app = testingModule.createNestApplication({ logger: false, bodyParser: false });
    this.prisma = this.app.get(PrismaService);
    this.staging = this.app.get(ImportStagingService);
    this.posting = this.app.get(ImportPostingService);
    const [target] = await this.prisma.$queryRaw<{ db: string; other: number }[]>`
      SELECT current_database() AS db, count(*)::int AS other
      FROM pg_stat_activity
      WHERE datname = current_database() AND pid <> pg_backend_pid()
        AND backend_type = 'client backend'`;
    if (target?.db !== database || target.other !== 0)
      throw new Error('實際庫名錯誤或專庫有其他用戶端');
    this.app.setGlobalPrefix('api');
    installImportBodyParsers(this.app);
    this.app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    this.app.useGlobalFilters(new AllExceptionsFilter());
    await this.app.listen(0, '127.0.0.1');
  }

  application(): INestApplication {
    if (!this.app) throw new Error('測試應用程式尚未建立');
    return this.app;
  }

  http(): ReturnType<typeof request> {
    return request(this.application().getHttpServer() as Server);
  }

  async login(): Promise<{ userId: string; token: string }> {
    const email = `import-${randomUUID()}@example.invalid`;
    const registered = await this.http()
      .post('/api/auth/register')
      .send({ email, password, name: '虛構匯入測試' })
      .expect(201);
    this.emails.push(email);
    const login = await this.http().post('/api/auth/login').send({ email, password }).expect(200);
    return {
      userId: (registered.body as AuthUser).id,
      token: (login.body as AuthTokenResponse).accessToken,
    };
  }

  async prepare(
    uploaderId: string,
    count: number,
    ledgerId: string = this.ledgerId,
  ): Promise<{ scope: BatchScope; review: ReviewVersion }> {
    const { id: accountId } = await this.prisma.account.create({
      data: { userId: uploaderId, name: `虛構現金 ${randomUUID()}`, type: 'CASH' },
    });
    const { id: categoryId } = await this.prisma.category.create({
      data: { ledgerId, name: `虛構支出 ${randomUUID()}`, type: 'EXPENSE' },
    });
    const amounts = Array.from({ length: count }, (_, index) => -(index + 1) * 100);
    const rows = [...amounts, amounts.reduce((sum, amount) => sum + amount, 0)];
    const page: ImportPage = {
      page: 1,
      rows: rows.map((amount, index) => ({
        ordinal: index + 1,
        reference: '虛構來源原文',
        positions: [{ sheet: 'CSV', row: index + 2 }],
        currency: 'TWD',
        amountMinor: String(amount),
        disposition: index < count ? 'keep' : 'subtotal',
      })),
      drafts: amounts.map((amount, index) => ({
        date: '2026-01-31',
        currency: 'TWD',
        amountMinor: String(amount),
        rowOrdinals: [index + 1],
        issueCodes: [],
        candidateGroups: [
          {
            role: 'ACCOUNT',
            candidates: [
              {
                target: { kind: 'ACCOUNT', id: accountId, ownerId: uploaderId },
                reason: 'VERIFIED',
              },
            ],
            selection: { candidateIndex: 0, reason: 'VERIFIED' },
          },
          {
            role: 'CATEGORY',
            candidates: [
              {
                target: { kind: 'CATEGORY', id: categoryId, ledgerId },
                reason: 'VERIFIED',
              },
            ],
            selection: { candidateIndex: 0, reason: 'VERIFIED' },
          },
        ],
      })),
    };
    const { scope, documentId } = await this.publishStatement({ ledgerId, uploaderId }, page);
    const session = this.posting.reviewSession();
    const first = await session.preview(scope, { filter: 'ALL' });
    await session.setDecision(scope, {
      filter: 'ALL',
      version: first.version,
      decision: {
        documentId,
        kind: 'CONTROL',
        origin: 'SOURCE',
        control: { currency: 'TWD', kind: 'NET', subtotalOrdinals: [count + 1] },
      },
    });
    const ready = await session.preview(scope, { filter: 'READY' });
    await session.select(scope, { filter: 'READY', version: ready.version, mode: 'ALL_FILTERED' });
    const selected = await session.preview(scope, { filter: 'READY' });
    return { scope, review: { filter: 'READY', version: selected.version } };
  }

  /** 將虛構辨識結果放進暫存，後續審核與入帳可走正式路由。 */
  async publishStatement(owner: Pick<BatchScope, 'ledgerId' | 'uploaderId'>, page: ImportPage) {
    const { id: batchId } = (await this.staging.mutate(
      { action: 'create', scope: owner },
      randomUUID(),
    )) as { id: string };
    const scope = { ...owner, batchId };
    const { version } = (await this.staging.batch(scope)) as { version: number };
    const file = await this.staging.receive(scope, Readable.from(['name,amount\nsynthetic,50\n']));
    const { documentId } = (await this.staging.upload(
      scope,
      version,
      'CSV',
      file,
      randomUUID(),
    )) as { documentId: string };
    await this.staging.publishPage(await this.staging.claim({ ...scope, documentId }), page);
    return { scope, documentId };
  }

  async close(): Promise<void> {
    try {
      if (this.emails.length)
        await this.prisma.$transaction(async (tx) => {
          const users = await tx.user.findMany({
            where: { email: { in: this.emails } },
            select: {
              id: true,
              memberships: { where: { ledger: { kind: 'PERSONAL' } }, select: { ledgerId: true } },
            },
          });
          const ledgerIds = [
            this.ledgerId,
            ...users.flatMap(({ memberships }) => memberships.map(({ ledgerId }) => ledgerId)),
          ];
          await tx.transaction.deleteMany({ where: { ledgerId: { in: ledgerIds } } });
          await tx.ledger.deleteMany({ where: { id: { in: ledgerIds } } });
          await tx.user.deleteMany({ where: { id: { in: users.map(({ id }) => id) } } });
        });
    } finally {
      try {
        await this.app?.close();
      } finally {
        if (this.root) await rm(this.root, { recursive: true, force: true });
      }
    }
  }
}
