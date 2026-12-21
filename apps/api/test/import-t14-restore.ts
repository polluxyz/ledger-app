// T14b 以記憶體模擬備份與還原，並以獨立的逐筆答案核對結果。
import { isDeepStrictEqual } from 'node:util';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const BACKUP_DAY = 10;
const RESTORE_DAYS = [10, 31] as const;
const FAULTS = [
  'keep-copy',
  'swap-source-links',
  'drop-undo',
  'change-transaction',
  'change-dedup',
  'keep-original',
  'keep-draft',
  'resume-old-progress',
] as const;

type RestoreDay = (typeof RESTORE_DAYS)[number];
type Fault = (typeof FAULTS)[number];
type Artifact =
  | { id: string; kind: 'original' | 'copy'; uploadedAt: number }
  | { id: string; kind: 'draft'; createdAt: number };
type ArtifactKind = Artifact['kind'];
type Staging = { generation: string; artifacts: Artifact[] };

type OfficialData = {
  TRANSACTION: {
    id: string;
    ledgerId: string;
    accountId: string;
    day: number;
    amountMinor: number;
    deletedDay: number | null;
  }[];
  SOURCE: {
    id: string;
    documentId: string;
    page: number;
    row: number;
    groupId: string;
    transactionId: string;
  }[];
  CONFIRMATION: { id: string; batchId: string; groupId: string; transactionId: string }[];
  DEDUP: { id: string; operation: 'IMPORT_CONFIRM' | 'IMPORT_UNDO'; resultId: string }[];
  UNDO: { id: string; groupId: string; transactionIds: string[]; day: number }[];
};

type BackupContents = { official: OfficialData; artifacts: Artifact[] };
type Backup = { day: typeof BACKUP_DAY; contents: string };
type RestoreObservation = {
  day: RestoreDay;
  backupDay: Backup['day'];
  official: OfficialData;
  staging: Staging;
  resumableOldDrafts: Artifact[];
};

function createOfficialData(): OfficialData {
  const postings = [
    { label: 'A', day: 6, page: 1, row: 3 },
    { label: 'B', day: 6, page: 2, row: 4 },
  ];
  const official: OfficialData = {
    TRANSACTION: [],
    SOURCE: [],
    CONFIRMATION: [],
    DEDUP: [],
    UNDO: [],
  };
  for (const { label, day, page, row } of postings) {
    const transactionId = `TX-${label}`;
    const groupId = `GROUP-${label}`;
    const confirmationId = `CONFIRM-${label}`;
    official.TRANSACTION.push({
      id: transactionId,
      ledgerId: 'L-1',
      accountId: 'ACC-1',
      day,
      amountMinor: -150,
      deletedDay: null,
    });
    official.SOURCE.push({
      id: `SOURCE-${label}`,
      documentId: 'DOC-1',
      page,
      row,
      groupId,
      transactionId,
    });
    official.CONFIRMATION.push({ id: confirmationId, batchId: 'BATCH-1', groupId, transactionId });
    official.DEDUP.push({
      id: `KEY-${label}`,
      operation: 'IMPORT_CONFIRM',
      resultId: confirmationId,
    });
  }
  const undone = official.TRANSACTION.find(({ id }) => id === 'TX-B');
  if (!undone) throw new Error('FIXTURE_INVALID');
  undone.deletedDay = 9;
  official.UNDO.push({ id: 'UNDO-B', groupId: 'GROUP-B', transactionIds: [undone.id], day: 9 });
  official.DEDUP.push({ id: 'KEY-UNDO', operation: 'IMPORT_UNDO', resultId: 'UNDO-B' });
  return official;
}

function expectedDay10Data(): OfficialData {
  // 直接列出預期關聯，讓核對不重用模擬入帳或還原的組合邏輯。
  return {
    TRANSACTION: [
      {
        id: 'TX-A',
        ledgerId: 'L-1',
        accountId: 'ACC-1',
        day: 6,
        amountMinor: -150,
        deletedDay: null,
      },
      { id: 'TX-B', ledgerId: 'L-1', accountId: 'ACC-1', day: 6, amountMinor: -150, deletedDay: 9 },
    ],
    SOURCE: [
      {
        id: 'SOURCE-A',
        documentId: 'DOC-1',
        page: 1,
        row: 3,
        groupId: 'GROUP-A',
        transactionId: 'TX-A',
      },
      {
        id: 'SOURCE-B',
        documentId: 'DOC-1',
        page: 2,
        row: 4,
        groupId: 'GROUP-B',
        transactionId: 'TX-B',
      },
    ],
    CONFIRMATION: [
      { id: 'CONFIRM-A', batchId: 'BATCH-1', groupId: 'GROUP-A', transactionId: 'TX-A' },
      { id: 'CONFIRM-B', batchId: 'BATCH-1', groupId: 'GROUP-B', transactionId: 'TX-B' },
    ],
    DEDUP: [
      { id: 'KEY-A', operation: 'IMPORT_CONFIRM', resultId: 'CONFIRM-A' },
      { id: 'KEY-B', operation: 'IMPORT_CONFIRM', resultId: 'CONFIRM-B' },
      { id: 'KEY-UNDO', operation: 'IMPORT_UNDO', resultId: 'UNDO-B' },
    ],
    UNDO: [{ id: 'UNDO-B', groupId: 'GROUP-B', transactionIds: ['TX-B'], day: 9 }],
  };
}

export function readStaging(
  staging: Staging,
  expectedGeneration: string | undefined,
  now: number,
): Artifact[] {
  // 還原先判斷世代，避免讀取或清除仍在期限內的舊暫存。
  if (!expectedGeneration || staging.generation !== expectedGeneration) return [];
  return staging.artifacts.filter((artifact) => {
    if (artifact.kind === 'draft') {
      return now >= artifact.createdAt && now < artifact.createdAt + 30 * DAY;
    }
    return now >= artifact.uploadedAt && now < artifact.uploadedAt + DAY;
  });
}

function createBackup(official: OfficialData, staging: Staging, fault?: Fault): Backup {
  const leakedKinds: Partial<Record<Fault, ArtifactKind>> = {
    'keep-original': 'original',
    'keep-copy': 'copy',
    'keep-draft': 'draft',
  };
  const leakedKind = fault && leakedKinds[fault];
  const leakedArtifacts = staging.artifacts.filter(({ kind }) => kind === leakedKind);
  const contents: BackupContents = { official, artifacts: leakedArtifacts };
  return { day: BACKUP_DAY, contents: JSON.stringify(contents) };
}

function restoreBackup(
  backup: Backup,
  oldStaging: Staging,
  day: RestoreDay,
  fault?: Fault,
): RestoreObservation {
  // 備份由本模組編碼。每次解碼都會建立獨立的還原物件。
  const { official, artifacts } = JSON.parse(backup.contents) as BackupContents;
  if (fault === 'change-transaction') {
    official.TRANSACTION = official.TRANSACTION.map((row) =>
      row.id === 'TX-A' ? { ...row, amountMinor: row.amountMinor - 1 } : row,
    );
  }
  if (fault === 'swap-source-links') {
    // 交換等額交易的來源連結，筆數、位置與金額合計都不變。
    official.SOURCE = official.SOURCE.map((row) => ({
      ...row,
      transactionId: row.transactionId === 'TX-A' ? 'TX-B' : 'TX-A',
    }));
  }
  if (fault === 'change-dedup') {
    official.DEDUP = official.DEDUP.map((key) =>
      key.id === 'KEY-B' ? { ...key, resultId: 'CONFIRM-A' } : key,
    );
  }
  if (fault === 'drop-undo') official.UNDO.pop();

  const staging = { generation: `RESTORE-${day}`, artifacts };
  const expectedGeneration =
    fault === 'resume-old-progress' ? oldStaging.generation : staging.generation;
  return {
    day,
    backupDay: backup.day,
    official,
    staging,
    resumableOldDrafts: readStaging(oldStaging, expectedGeneration, day * DAY).filter(
      ({ kind }) => kind === 'draft',
    ),
  };
}

export function simulateRestoreDrill(fault?: Fault): {
  backup: Backup;
  oldStaging: Staging;
  restores: RestoreObservation[];
} {
  const official = createOfficialData();
  const uploadTime = BACKUP_DAY * DAY - HOUR;
  const oldStaging: Staging = {
    generation: 'PRE-RESTORE',
    artifacts: [
      { id: 'ORIGINAL-1', kind: 'original', uploadedAt: uploadTime },
      { id: 'COPY-1', kind: 'copy', uploadedAt: uploadTime },
      { id: 'DRAFT-1', kind: 'draft', createdAt: 9 * DAY },
    ],
  };
  const backup = createBackup(official, oldStaging, fault);
  return {
    backup,
    oldStaging,
    restores: RESTORE_DAYS.map((day) => restoreBackup(backup, oldStaging, day, fault)),
  };
}

type IdentifiedRow = { id: string };
type RowCheck = { count: number; differences: number };

function checkRows(actual: IdentifiedRow[], expected: IdentifiedRow[]): RowCheck {
  const unmatched = [...actual];
  let differences = 0;
  for (const row of expected) {
    const index = unmatched.findIndex(({ id }) => id === row.id);
    if (index === -1) {
      differences++;
      continue;
    }
    const [matched] = unmatched.splice(index, 1);
    if (!isDeepStrictEqual(matched, row)) differences++;
  }
  return { count: actual.length, differences: differences + unmatched.length };
}

type RestoreCheck = {
  formal: Record<keyof OfficialData, RowCheck>;
  temporary: { ORIGINAL: number; COPY: number; DRAFT: number; OLD_PROGRESS: number };
  passed: boolean;
};

export function verifyRestore({
  official,
  staging,
  resumableOldDrafts,
}: RestoreObservation): RestoreCheck {
  const expected = expectedDay10Data();
  const formal = {
    TRANSACTION: checkRows(official.TRANSACTION, expected.TRANSACTION),
    SOURCE: checkRows(official.SOURCE, expected.SOURCE),
    CONFIRMATION: checkRows(official.CONFIRMATION, expected.CONFIRMATION),
    DEDUP: checkRows(official.DEDUP, expected.DEDUP),
    UNDO: checkRows(official.UNDO, expected.UNDO),
  };
  // 檢查還原物的實際殘留。即使服務已因到期拒讀，也算殘留。
  const temporary = {
    ORIGINAL: staging.artifacts.filter(({ kind }) => kind === 'original').length,
    COPY: staging.artifacts.filter(({ kind }) => kind === 'copy').length,
    DRAFT: staging.artifacts.filter(({ kind }) => kind === 'draft').length,
    OLD_PROGRESS: resumableOldDrafts.length,
  };
  return {
    formal,
    temporary,
    passed:
      Object.values(formal).every(({ differences }) => differences === 0) &&
      Object.values(temporary).every((count) => count === 0),
  };
}

export function runRestoreCli(args: string[]): { exitCode: number; lines: string[] } {
  const fault = FAULTS.find((name) => name === args[0]);
  if (args.length !== 0 && (args.length !== 1 || !fault)) {
    return { exitCode: 2, lines: ['T14B_INVALID_ARGUMENT'] };
  }
  const { restores } = simulateRestoreDrill(fault);
  const reports = restores.map((restore) => ({ restore, check: verifyRestore(restore) }));
  const lines = reports.map(({ restore, check }) =>
    [
      `T14B-D${restore.day}`,
      `BACKUP_DAY=${restore.backupDay}`,
      ...Object.entries(check.formal).flatMap(([code, { count, differences }]) => [
        `${code}=${count}`,
        `${code}_DIFF=${differences}`,
      ]),
      ...Object.entries(check.temporary).map(([code, count]) => `${code}=${count}`),
      `PASS=${Number(check.passed)}`,
    ].join(' '),
  );
  return { exitCode: reports.every(({ check }) => check.passed) ? 0 : 1, lines };
}

if (require.main === module) {
  try {
    const { exitCode, lines } = runRestoreCli(process.argv.slice(2));
    for (const line of lines) console.log(line);
    process.exitCode = exitCode;
  } catch {
    console.log('T14B_INTERNAL_ERROR');
    process.exitCode = 1;
  }
}
