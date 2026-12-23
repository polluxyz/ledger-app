// 驗證 T14b 還原演練的資料隔離、差異核對及指令輸出。
import {
  readStaging,
  runRestoreCli,
  simulateRestoreDrill,
  verifyRestore,
} from './import-t14-restore';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

// 用已知結果與各自獨立的故障核對兩次還原。
describe('T14b 離線還原', () => {
  it('第 10 及 31 天從同一備份各還原一次，逐筆核對並檢查殘留', () => {
    const { backup, oldStaging, restores } = simulateRestoreDrill();
    expect(backup.day).toBe(10);
    const backupContents: unknown = JSON.parse(backup.contents);
    expect(backupContents).toMatchObject({ artifacts: [] });
    expect(oldStaging.artifacts.map(({ kind }) => kind)).toEqual(['original', 'copy', 'draft']);
    expect(restores.map(({ day, backupDay }) => [day, backupDay])).toEqual([
      [10, 10],
      [31, 10],
    ]);

    for (const restore of restores) {
      expect(verifyRestore(restore)).toEqual({
        formal: {
          TRANSACTION: { count: 2, differences: 0 },
          SOURCE: { count: 2, differences: 0 },
          CONFIRMATION: { count: 2, differences: 0 },
          DEDUP: { count: 3, differences: 0 },
          UNDO: { count: 1, differences: 0 },
        },
        temporary: {
          ORIGINAL: 0,
          COPY: 0,
          DRAFT: 0,
          OLD_PROGRESS: 0,
          OLD_DISK: 0,
          SYSTEM_DISK: 0,
          LOG: 0,
          DECODED_IMAGE: 0,
        },
        passed: true,
      });
    }
  });

  it('更改第一次還原的深層關聯不會污染另一份結果或備份', () => {
    const { backup, restores } = simulateRestoreDrill();
    const [first, second] = restores;
    first!.official.UNDO[0]!.transactionIds.push('EXTRA-TX');
    expect(verifyRestore(first!).formal.UNDO).toEqual({ count: 1, differences: 1 });
    expect(verifyRestore(second!).passed).toBe(true);
    const backupContents: unknown = JSON.parse(backup.contents);
    expect(backupContents).toMatchObject({ official: { UNDO: [{ transactionIds: ['TX-B'] }] } });
  });

  it('逐筆比對容許順序不同，也能抓到等量的重複交易', () => {
    const { restores } = simulateRestoreDrill();
    const restored = restores[0]!;
    restored.official.TRANSACTION.reverse();
    expect(verifyRestore(restored).passed).toBe(true);
    restored.official.TRANSACTION[1] = { ...restored.official.TRANSACTION[0]! };
    expect(verifyRestore(restored).formal.TRANSACTION).toEqual({ count: 2, differences: 2 });
  });

  it('以原始期限與世代判斷暫存能否讀取', () => {
    const { oldStaging, restores } = simulateRestoreDrill();
    const generation = oldStaging.generation;
    const uploadExpiry = 10 * DAY - HOUR + DAY;
    expect(readStaging(oldStaging, generation, uploadExpiry - 1).map(({ kind }) => kind)).toEqual([
      'original',
      'copy',
      'draft',
    ]);
    expect(readStaging(oldStaging, generation, uploadExpiry).map(({ kind }) => kind)).toEqual([
      'draft',
    ]);
    expect(readStaging(oldStaging, generation, 39 * DAY - 1)).toHaveLength(1);
    expect(readStaging(oldStaging, generation, 39 * DAY)).toEqual([]);
    expect(readStaging(oldStaging, undefined, 10 * DAY)).toEqual([]);
    for (const { day, staging } of restores) {
      expect(
        readStaging(oldStaging, generation, day * DAY).some(({ kind }) => kind === 'draft'),
      ).toBe(true);
      expect(readStaging(oldStaging, staging.generation, day * DAY)).toEqual([]);
    }
    expect(oldStaging.artifacts).toHaveLength(3);
  });
});

// 用固定指令輸出驗證成功、12 種故障及參數拒絕。
describe('T14b 指令介面', () => {
  const successSummary =
    'BACKUP_DAY=10 TRANSACTION=2 TRANSACTION_DIFF=0 SOURCE=2 SOURCE_DIFF=0 CONFIRMATION=2 CONFIRMATION_DIFF=0 DEDUP=3 DEDUP_DIFF=0 UNDO=1 UNDO_DIFF=0 ORIGINAL=0 COPY=0 DRAFT=0 OLD_PROGRESS=0 OLD_DISK=0 SYSTEM_DISK=0 LOG=0 DECODED_IMAGE=0 PASS=1';

  it('無參數時回報固定代號與統計，重跑結果相同', () => {
    const expected = {
      exitCode: 0,
      lines: [`T14B-D10 ${successSummary}`, `T14B-D31 ${successSummary}`],
    };
    expect(runRestoreCli([])).toEqual(expected);
    expect(runRestoreCli([])).toEqual(expected);
  });

  it.each([
    ['keep-copy', 'COPY=0', 'COPY=1'],
    ['swap-source-links', 'SOURCE_DIFF=0', 'SOURCE_DIFF=2'],
    ['drop-undo', 'UNDO=1 UNDO_DIFF=0', 'UNDO=0 UNDO_DIFF=1'],
    ['change-transaction', 'TRANSACTION_DIFF=0', 'TRANSACTION_DIFF=1'],
    ['change-dedup', 'DEDUP_DIFF=0', 'DEDUP_DIFF=1'],
    ['keep-original', 'ORIGINAL=0', 'ORIGINAL=1'],
    ['keep-draft', 'DRAFT=0', 'DRAFT=1'],
    ['resume-old-progress', 'OLD_PROGRESS=0', 'OLD_PROGRESS=1'],
    ['system-disk-residue', 'SYSTEM_DISK=0', 'SYSTEM_DISK=1'],
    ['log-residue', 'LOG=0', 'LOG=1'],
    ['decoded-image-residue', 'DECODED_IMAGE=0', 'DECODED_IMAGE=1'],
    ['accept-old-staging', 'OLD_DISK=0', 'OLD_DISK=1'],
  ])('獨立故障 %s 讓兩次還原都失敗', (fault, original, difference) => {
    const failureSummary = successSummary.replace(original, difference).replace('PASS=1', 'PASS=0');
    expect(runRestoreCli([fault])).toEqual({
      exitCode: 1,
      lines: [`T14B-D10 ${failureSummary}`, `T14B-D31 ${failureSummary}`],
    });
  });

  it.each(
    [['/synthetic/private.txt'], ['keep-copy', 'drop-undo'], ['--keep-copy'], ['']].map((args) => ({
      args,
    })),
  )('以固定代號拒絕無效參數', ({ args }) => {
    expect(runRestoreCli(args)).toEqual({
      exitCode: 2,
      lines: ['T14B_INVALID_ARGUMENT'],
    });
  });
});
