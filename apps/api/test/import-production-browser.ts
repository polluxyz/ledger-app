/** 啟動正式 API 給瀏覽器使用。只在核可的專庫建立本次虛構資料。 */
import { batchFixturePages } from './import-batch-fixtures';
import { initializeGenerationMarker } from '../src/imports/import-staging-disk';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir } from 'node:fs/promises';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';
import { isDeepStrictEqual, parseEnv } from 'node:util';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { Test } from '@nestjs/testing';
import { PrismaPg } from '@prisma/adapter-pg';
import sharp from 'sharp';
import { referrerPolicy, xContentTypeOptions } from 'helmet';
import type { AuthUser } from '@ledger/shared';
import { AiQuotaService } from '../src/ai/ai-quota.service';
import { markAiRequestDeadline } from '../src/ai/ai-request-context';
import { AllExceptionsFilter } from '../src/common/filters/all-exceptions.filter';
import { corsOptions } from '../src/config/cors-options';
import type { Env } from '../src/config/env.validation';
import { installImportBodyParsers } from '../src/imports/import-body-parser';
import { Prisma, PrismaClient } from '../src/generated/prisma/client';
import { decodeImportFile } from '../src/imports/import-decode';
import { renderImportPage } from '../src/imports/import-preview-image';
import type { ImportPage } from '../src/imports/import-staging.types';
import { PrismaService } from '../src/prisma/prisma.service';
import { ImportStagingService } from '../src/imports/import-staging.service';
import { archiveReviewBaseline, stageReviewSource } from './import-review-acceptance-fixture';
import {
  pageIdentity,
  prepareProductionSources,
  receiptSourceFixture,
} from './import-desktop-source-fixtures';

const database = 'ledger_import_post_empty_test';
const ledgerId = randomUUID();
const password = `Import-${randomUUID()}`;
const actors = ['虛構甲', '虛構乙'].map((name) => ({
  name,
  email: `import-${randomUUID()}@example.invalid`,
  password,
}));
const accountId = randomUUID();
const date = '2026-10-01';

async function verifyDatabase(): Promise<string> {
  const urls = await Promise.all(
    ['.env', '.env.test'].map(async (file) => {
      const value = parseEnv(await readFile(file, 'utf8')).DATABASE_URL;
      const url = value && new URL(value);
      if (
        !url ||
        !['postgres:', 'postgresql:'].includes(url.protocol) ||
        !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
        url.pathname !== `/${database}`
      )
        throw new Error('兩份 env 都須指向核可的本機匯入專庫');
      return url;
    }),
  );
  if (urls[0]!.host !== urls[1]!.host) throw new Error('兩份 env 的資料庫主機及埠須一致');
  return urls[1]!.href;
}

async function checkDatabase(prisma: PrismaClient): Promise<void> {
  const [target] = await prisma.$queryRaw<{ db: string; other: number; migrated: boolean }[]>`
    SELECT current_database() AS db, count(*)::int AS other,
      to_regclass('public."ImportConfirmationGroup"') IS NOT NULL AS migrated
    FROM pg_stat_activity
    WHERE datname = current_database() AND pid <> pg_backend_pid()
      AND backend_type = 'client backend'`;
  if (target?.db !== database || target.other !== 0 || !target.migrated)
    throw new Error('專庫名稱、獨佔狀態或匯入資料表不符');
}

async function tableCounts(prisma: PrismaClient): Promise<Record<string, string>> {
  const tables = await prisma.$queryRaw<{ name: string; identifier: string }[]>`
    SELECT tablename AS name, quote_ident(schemaname) || '.' || quote_ident(tablename) AS identifier
    FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`;
  if (tables.length !== 38) throw new Error(`專庫表數應為 38，實得 ${tables.length}`);
  // 表名由 PostgreSQL 取出並轉義。只讀取每張表的整數筆數。
  const counts = await prisma.$queryRaw<{ name: string; count: string }[]>(
    Prisma.join(
      tables.map(
        ({ name, identifier }) =>
          Prisma.sql`SELECT ${name}::text AS name, count(*)::text AS count FROM ${Prisma.raw(identifier)}`,
      ),
      ' UNION ALL ',
    ),
  );
  return Object.fromEntries(counts.map(({ name, count }) => [name, count]));
}

async function verifyCleanup(prisma: PrismaClient, before: Record<string, string>): Promise<void> {
  await checkDatabase(prisma);
  const after = await tableCounts(prisma);
  if (!isDeepStrictEqual(before, after)) {
    const changed = Object.keys(before).filter((name) => before[name] !== after[name]);
    throw new Error(`驗收前後表筆數不同：${changed.join('、')}`);
  }
}

async function run(): Promise<void> {
  const root = process.argv[2];
  if (!root || !basename(root).startsWith('ledger-import-production-'))
    throw new Error('驗收暫存路徑不符');
  const databaseUrl = await verifyDatabase();
  const preflight = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });
  let beforeCounts: Record<string, string>;
  try {
    await checkDatabase(preflight);
    beforeCounts = await tableCounts(preflight);
  } finally {
    await preflight.$disconnect();
  }
  Object.assign(process.env, {
    DATABASE_URL: databaseUrl,
    JWT_SECRET: randomUUID(),
    JWT_EXPIRES_IN: '1h',
    NODE_ENV: 'test',
    LLM_PROVIDER: 'fake',
  });
  const { AppModule } = createRequire(__filename)(
    '../src/app.module',
  ) as typeof import('../src/app.module');
  const receipt = await sharp({
    create: { width: 200, height: 160, channels: 3, background: '#008000' },
  })
    .png()
    .toBuffer();
  const decoded = await decodeImportFile(receipt);
  const pixels = await renderImportPage(decoded!.pages[0]!, []);
  const expected = pageIdentity(1, pixels);
  const answer: ImportPage = {
    page: 1,
    rows: [
      ...['虛構餐費', '虛構車資'].map((reference, index) => ({
        ordinal: index + 1,
        reference,
        description: reference,
        currency: 'TWD',
        amountMinor: index === 0 ? '-1200' : '-2300',
        disposition: 'keep' as const,
        positions: [
          { page: 1 as const, region: { x: 1, y: 48 + index * 24, width: 48, height: 20 } },
        ],
      })),
      {
        ordinal: 3,
        reference: '合計',
        currency: 'TWD',
        amountMinor: '-3500',
        disposition: 'subtotal',
        positions: [{ page: 1, region: { x: 1, y: 96, width: 48, height: 20 } }],
      },
    ],
    drafts: [1200, 2300].map((amount, index) => ({
      date,
      currency: 'TWD',
      amountMinor: String(-amount),
      rowOrdinals: [index + 1],
      issueCodes: [],
    })),
  };
  const itemized = await receiptSourceFixture();
  const itemizedDecoded = await decodeImportFile(itemized.bytes);
  const itemizedPixels = await renderImportPage(itemizedDecoded!.pages[0]!, []);
  const sources = process.argv[3] === 'sources';
  const rollback = process.argv[3] === 'rollback';
  const corrections = process.argv[3] === 'corrections';
  const answers = new Map<string, ImportPage>();
  const sourceFiles = sources ? await prepareProductionSources(root, answers) : {};
  answers.set(expected, answer);
  answers.set(pageIdentity(1, itemizedPixels), itemized.pages[0]!);
  const staging = join(root, 'staging');
  const generation = randomUUID();
  await mkdir(staging);
  initializeGenerationMarker({ root: staging, generation });
  let initializingUsage = true;
  let app: INestApplication<Server> | undefined;
  let port = 0;
  let recognized = 0;
  let active = 0;
  let peak = 0;
  let started = 0;
  let tableSuggestions = 0;
  let consentsInFlight = 0;
  let gate: { promise: Promise<void>; release: () => void } | undefined;
  let held = false;
  const recognitionState = () => ({
    active,
    peak,
    started,
    finished: recognized,
    tableSuggestions,
    consentsInFlight,
    held,
  });
  let textParses = 0;
  // 即使使用離線模型，額度服務仍會寫入專庫的共用用量。驗收只在程序內計數。
  const textQuota = {
    reserve: () => {
      textParses++;
      return Promise.resolve({ day: date });
    },
    record: () => Promise.resolve(),
  } satisfies Pick<AiQuotaService, 'reserve' | 'record'>;
  const reply = (payload: object) => console.log(JSON.stringify(payload));

  const load = createRequire(__filename);
  let archive: Awaited<ReturnType<typeof archiveReviewBaseline>> | undefined;
  let stagingToken = ImportStagingService;
  async function start(enabled: boolean, baseline = false) {
    const old = baseline ? (archive ??= await archiveReviewBaseline()) : undefined;
    const modules = old
      ? (load(join(old.src, 'app.module.ts')) as typeof import('../src/app.module'))
      : { AppModule };
    const appModule = modules.AppModule;
    const filter = old
      ? (
          load(
            join(old.src, 'common/filters/all-exceptions.filter.ts'),
          ) as typeof import('../src/common/filters/all-exceptions.filter')
        ).AllExceptionsFilter
      : AllExceptionsFilter;
    const installBodyParsers = old
      ? (
          load(
            join(old.src, 'imports/import-body-parser.ts'),
          ) as typeof import('../src/imports/import-body-parser')
        ).installImportBodyParsers
      : installImportBodyParsers;
    const quotaToken = old
      ? (
          load(
            join(old.src, 'ai/ai-quota.service.ts'),
          ) as typeof import('../src/ai/ai-quota.service')
        ).AiQuotaService
      : AiQuotaService;
    stagingToken = old
      ? (
          load(
            join(old.src, 'imports/import-staging.service.ts'),
          ) as typeof import('../src/imports/import-staging.service')
        ).ImportStagingService
      : ImportStagingService;
    const module = enabled
      ? appModule.withImport({
          staging: {
            root: staging,
            generation,
            clock: () => Date.now() - (initializingUsage ? 86_400_000 : 0),
          },
          ...(!(rollback || corrections) && {
            recognition: {
              dailyPageLimit: sources ? 6 : 4,
              recognize: async ({ pages }) => {
                const response = batchFixturePages(
                  pages.map(({ page, png }) => {
                    const answer = answers.get(pageIdentity(page, png));
                    if (!answer) throw new Error('找不到虛構副本');
                    return answer;
                  }),
                );
                active++;
                started++;
                peak = Math.max(peak, active);
                try {
                  if (started === 1 && gate) {
                    held = true;
                    await gate.promise;
                    held = false;
                  }
                  recognized++;
                  return response;
                } finally {
                  active--;
                }
              },
            },
          }),
          ...(sources && {
            tableSuggestion: {
              transport: {
                suggest: () => {
                  tableSuggestions++;
                  throw new Error('固定表格不得送出');
                },
              },
            },
          }),
        })
      : appModule;
    const testing = await Test.createTestingModule({ imports: [module] })
      .overrideProvider(quotaToken)
      .useValue(textQuota)
      .compile();
    const server = testing.createNestApplication<INestApplication<Server>>({
      logger: false,
      bodyParser: !rollback,
    });
    app = server;
    if (sources) {
      server.use((request: IncomingMessage, response: ServerResponse, next: () => void) => {
        if (request.method === 'POST' && request.url?.endsWith('/consents')) {
          consentsInFlight++;
          response.once('close', () => consentsInFlight--);
        }
        next();
      });
    }
    if (rollback) {
      const cors = old
        ? (
            load(
              join(old.src, 'config/cors-options.ts'),
            ) as typeof import('../src/config/cors-options')
          ).corsOptions
        : corsOptions;
      const deadline = old
        ? (
            load(
              join(old.src, 'ai/ai-request-context.ts'),
            ) as typeof import('../src/ai/ai-request-context')
          ).markAiRequestDeadline
        : markAiRequestDeadline;
      server.use(xContentTypeOptions(), referrerPolicy({ policy: 'no-referrer' }));
      server.enableCors(cors(server.get(ConfigService<Env, true>)));
      server.use('/api/ai/parse-transaction', deadline);
      server.use('/api/ai/assistant-turns', deadline);
      installBodyParsers(server);
    }
    server.setGlobalPrefix('api');
    server.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    server.useGlobalFilters(new filter());
    const document = SwaggerModule.createDocument(server, new DocumentBuilder().build());
    SwaggerModule.setup('docs', server, document);
    await server.listen(port, '127.0.0.1');
    if (enabled) initializingUsage = false;
    port = (server.getHttpServer().address() as AddressInfo).port;
    return Object.keys(document.paths).filter((path) =>
      /import-(batches|confirmations|sources)/.test(path),
    ).length;
  }

  try {
    await start(true, rollback);
    const url = `http://127.0.0.1:${port}`;
    const prismaToken = archive
      ? (
          load(
            join(archive.src, 'prisma/prisma.service.ts'),
          ) as typeof import('../src/prisma/prisma.service')
        ).PrismaService
      : PrismaService;
    const prisma = app!.get(prismaToken);
    const [actual] = await prisma.$queryRaw<{ db: string }[]>`SELECT current_database() AS db`;
    if (actual?.db !== database) throw new Error('正式 API 連線未使用匯入專庫');
    const users = await Promise.all(
      actors.map(async (actor) => {
        const response = await fetch(`${url}/api/auth/register`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(actor),
        });
        if (response.status !== 201) throw new Error(`註冊失敗 ${response.status}`);
        const { id } = (await response.json()) as AuthUser;
        const ledger = await prisma.ledgerMember.findFirstOrThrow({
          where: { userId: id, ledger: { kind: 'PERSONAL' } },
          select: { ledgerId: true },
        });
        return { ...actor, id, personalLedgerId: ledger.ledgerId };
      }),
    );
    const ledger = await prisma.ledger.create({
      data: {
        id: ledgerId,
        name: '虛構共享帳本',
        kind: 'SHARED',
        members: {
          create: users.map(({ id }, index) => ({ userId: id, role: index ? 'OWNER' : 'EDITOR' })),
        },
        people: { create: users.map(({ id }) => ({ userId: id })) },
        categories: {
          create: [
            ...['虛構支出', '虛構日用品'].map((name) => ({ name, type: 'EXPENSE' as const })),
            ...(rollback || corrections ? [{ name: '虛構退款', type: 'INCOME' as const }] : []),
          ],
        },
      },
      include: { categories: true },
    });
    await prisma.account.create({
      data: {
        id: accountId,
        userId: users[0]!.id,
        name: '虛構現金',
        type: 'CASH',
        initialBalance: 10000,
      },
    });
    const ownCard =
      rollback || corrections
        ? await prisma.account.create({
            data: {
              userId: users[0]!.id,
              name: '虛構自用卡',
              type: 'CREDIT_CARD',
              institutionId: 'other',
            },
          })
        : undefined;
    await prisma.account.create({
      data: {
        userId: users[1]!.id,
        name: '虛構信用卡',
        type: 'CREDIT_CARD',
        institutionId: 'other',
      },
    });
    reply({
      url,
      actors: users,
      ledgerId,
      accountId,
      ownCardId: ownCard?.id,
      incomeCategoryId: ledger.categories.find(({ type }) => type === 'INCOME')?.id,
      receipt: receipt.toString('base64'),
      itemizedReceipt: itemized.bytes.toString('base64'),
      sourceFiles,
    });
    for await (const command of createInterface({ input: process.stdin })) {
      if (rollback && /^(baseline|baseline-off|current)$/.test(command)) {
        await app!.close();
        app = undefined;
        reply({ routes: await start(command !== 'baseline-off', command !== 'current') });
      } else if (
        (rollback || corrections) &&
        /^seed [0-9a-f-]{36} (old-only|old|new|pair|single|link|expense|receipt)$/.test(command)
      ) {
        const [, batchId, kind] = command.split(' ');
        const stage = app!.get(stagingToken);
        const scope = { batchId: batchId!, ledgerId, uploaderId: users[0]!.id };
        const categoryId = ledger.categories.find(({ name }) => name === '虛構支出')!.id;
        const source = (title: string, amount: number, card = false, date = '2026-10-01') => ({
          title,
          amount,
          accountId: card ? ownCard!.id : accountId,
          date,
        });
        const publish = (rows: Parameters<typeof stageReviewSource>[3], receipt = false) =>
          stageReviewSource(stage, scope, categoryId, rows, receipt);
        const documents = [];
        if (kind === 'old' || kind === 'old-only') {
          const oldDate = kind === 'old-only' ? '2026-09-01' : '2026-10-01';
          documents.push(
            await publish([
              source('虛構同額甲', -1000, false, oldDate),
              source('虛構同額乙', -1000, false, oldDate),
              source('虛構略過', -2000, false, oldDate),
            ]),
          );
        } else if (kind === 'new') {
          documents.push(await publish([source('虛構已入帳', -3000), source('虛構新決定', -4000)]));
        } else if (kind === 'pair') {
          documents.push(await publish([source('虛構銀行扣款', -1500000)]));
          documents.push(await publish([source('虛構卡片繳款', 1500000, true, '2026-10-04')]));
        } else if (kind === 'receipt') {
          documents.push(await publish([{ title: '虛構實付', amount: -50000, accountId }], true));
        } else {
          const rows = {
            single: source('虛構單列扣款', -10000),
            link: source('虛構另一端', 10000, true, '2026-10-03'),
            expense: source('虛構種類更正', -6000),
          };
          documents.push(await publish([rows[kind as keyof typeof rows]]));
        }
        reply({ documents });
      } else if (command === 'restart' || command === 'disable') {
        await app!.close();
        app = undefined;
        const before = await readdir(root, { recursive: true });
        const routes = await start(command === 'restart');
        const after = await readdir(root, { recursive: true });
        reply({ routes, recognized, added: after.filter((path) => !before.includes(path)) });
      } else if (command === 'downgrade') {
        const { role } = await app!.get(PrismaService).ledgerMember.update({
          where: { ledgerId_userId: { ledgerId, userId: users[0]!.id } },
          data: { role: 'VIEWER' },
        });
        reply({ status: role });
      } else if (command === 'expire') {
        await app!.get(PrismaService).authSession.updateMany({
          where: { userId: users[1]!.id },
          data: { expiresAt: new Date(0) },
        });
        reply({ status: 'expired' });
      } else if (command === 'text-state') {
        const transactions = await app!.get(PrismaService).transaction.count({
          where: { ledgerId: users[1]!.personalLedgerId },
        });
        reply({ textParses, transactions });
      } else if (command === 'recognition-state') {
        reply(recognitionState());
      } else if (command === 'hold-recognition' && !gate && started === 0) {
        let release!: () => void;
        const promise = new Promise<void>((resolve) => {
          release = resolve;
        });
        gate = { promise, release };
        reply(recognitionState());
      } else if (command === 'release-recognition' && gate) {
        gate.release();
        gate = undefined;
        reply(recognitionState());
      } else {
        throw new Error('未知驗收操作');
      }
    }
  } finally {
    gate?.release();
    await app?.close();
    try {
      await checkDatabase(preflight);
      await preflight.$transaction(async (tx) => {
        const users = await tx.user.findMany({
          where: { email: { in: actors.map(({ email }) => email) } },
          select: {
            id: true,
            memberships: { where: { ledger: { kind: 'PERSONAL' } }, select: { ledgerId: true } },
          },
        });
        const ids = [
          ledgerId,
          ...users.flatMap(({ memberships }) => memberships.map((entry) => entry.ledgerId)),
        ];
        await tx.transaction.deleteMany({ where: { ledgerId: { in: ids } } });
        await tx.ledger.deleteMany({ where: { id: { in: ids } } });
        await tx.user.deleteMany({ where: { id: { in: users.map(({ id }) => id) } } });
      });
      await verifyCleanup(preflight, beforeCounts);
    } finally {
      try {
        await preflight.$disconnect();
      } finally {
        await archive?.close();
      }
    }
  }
}

void run().catch((error: unknown) => {
  console.error(error instanceof Error ? `${error.name}: ${error.message}` : '未知錯誤');
  process.exitCode = 1;
});
