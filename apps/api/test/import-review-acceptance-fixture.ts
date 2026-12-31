/** 整合驗收的虛構來源與前一版程式。由正式 API 寫入所有核對決定。 */
import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import type { ImportStagingService } from '../src/imports/import-staging.service';
import type { BatchScope, ImportPage } from '../src/imports/import-staging.types';

export const reviewBaseline = '957aaf84';

/** 獨立載入基準提交。用相同結構的本機 Prisma 產物，不安裝套件。 */
export async function archiveReviewBaseline() {
  const cache = resolve('.cache');
  await mkdir(cache, { recursive: true });
  const parent = await realpath(cache);
  const root = await mkdtemp(join(parent, 'import-baseline-'));
  const archive = join(root, 'baseline.tar');
  const api = join(root, 'apps', 'api');
  const close = async (): Promise<void> => {
    const actual = await realpath(root);
    if (actual !== root || dirname(actual) !== parent) throw new Error('基準暫存路徑已變更');
    await rm(actual, { recursive: true, force: true, maxRetries: 3 });
  };
  try {
    // 確認可共用已安裝的相依、共享型別與產生的 Prisma Client。
    const changed = execFileSync(
      'git',
      [
        'diff',
        '--name-only',
        reviewBaseline,
        '--',
        ':(top)pnpm-lock.yaml',
        ':(top)packages/shared',
        ':(top)apps/api/prisma',
      ],
      { encoding: 'utf8' },
    );
    if (changed.trim()) throw new Error('基準與本版的套件、共享程式或資料表不同');
    execFileSync(
      'git',
      [
        'archive',
        '--format=tar',
        `--output=${archive}`,
        reviewBaseline,
        'apps/api/src',
        'apps/api/package.json',
      ],
      { cwd: resolve('../..') },
    );
    // GNU tar 會把 Windows 路徑的磁碟代號當成遠端主機。
    execFileSync('tar', ['-xf', 'baseline.tar'], { cwd: root, windowsHide: true });
    await cp(resolve('src/generated'), join(api, 'src', 'generated'), { recursive: true });
    return { src: join(api, 'src'), close };
  } catch (error) {
    await close();
    throw error;
  }
}

interface Source {
  title: string;
  amount: number;
  accountId: string;
  date?: string;
}

export async function stageReviewSource(
  stage: ImportStagingService,
  scope: BatchScope,
  categoryId: string,
  sources: Source[],
  receipt = false,
): Promise<string> {
  const rows: ImportPage['rows'] = sources.map(({ title, amount }, index) => ({
    ordinal: index + 1,
    reference: title,
    description: title,
    currency: 'TWD',
    amountMinor: String(receipt ? -amount : amount),
    disposition: receipt ? 'receipt-paid' : 'keep',
    positions: [{ sheet: 'CSV', row: index + 2 }],
  }));
  const drafts: ImportPage['drafts'] = sources.map(({ amount, accountId, date }, index) => ({
    ...(date && { date }),
    currency: 'TWD',
    amountMinor: String(amount),
    rowOrdinals: [index + 1],
    issueCodes: [],
    candidateGroups: [
      {
        role: 'ACCOUNT',
        candidates: [
          {
            target: { kind: 'ACCOUNT', id: accountId, ownerId: scope.uploaderId },
            reason: 'VERIFIED',
          },
        ],
        selection: { candidateIndex: 0, reason: 'VERIFIED' },
      },
      ...(amount < 0
        ? [
            {
              role: 'CATEGORY' as const,
              candidates: [
                {
                  target: { kind: 'CATEGORY' as const, id: categoryId, ledgerId: scope.ledgerId },
                  reason: 'VERIFIED' as const,
                },
              ],
              selection: { candidateIndex: 0, reason: 'VERIFIED' as const },
            },
          ]
        : []),
    ],
  }));
  if (!receipt) {
    const total = sources.reduce((sum, { amount }) => sum + amount, 0);
    rows.push({
      ordinal: rows.length + 1,
      reference: '虛構合計',
      disposition: 'subtotal',
      currency: 'TWD',
      amountMinor: String(total),
      positions: [{ sheet: 'CSV', row: rows.length + 2 }],
    });
  }
  const { version } = (await stage.batch(scope)) as { version: number };
  const csv = [
    'name,amount_minor,date,sample',
    ...sources.map(({ title, amount, date }) => `${title},${amount},${date ?? ''},${randomUUID()}`),
  ].join('\n');
  const file = await stage.receive(scope, Readable.from([Buffer.from(csv)]));
  const { documentId } = (await stage.upload(scope, version, 'CSV', file, randomUUID())) as {
    documentId: string;
  };
  await stage.publishPage(await stage.claim({ ...scope, documentId }), { page: 1, rows, drafts });
  return documentId;
}
