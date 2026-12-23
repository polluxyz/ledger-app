/** 以獨立的 SQLite 暫存驗證草稿分頁及實際查詢次數。 */
import { initializeGenerationMarker } from './import-staging-disk';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import type { BatchScope, WorkerRequest } from './import-staging.types';

const now = Date.UTC(2026, 11, 15);
const draftCount = 1_286;
const pageSize = 100;
const scope = { ledgerId: 'ledger', uploaderId: 'uploader', batchId: 'batch' };
const otherScopes = [
  { ...scope, ledgerId: 'other-ledger' },
  { ...scope, uploaderId: 'other-uploader' },
  { ...scope, batchId: 'other-batch' },
];
const draftId = (ordinal: number): string => String(ordinal).padStart(4, '0');

function seed(root: string): void {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const db = new DatabaseSync(join(root, 'staging.sqlite'));
  try {
    const addBatch = db.prepare('INSERT INTO batches VALUES (?, ?, ?, ?, ?, 1)');
    const addDocument = db.prepare(`INSERT INTO documents
      (ledgerId, uploaderId, batchId, documentId, sourceType, uploadedAt, expiresAt, contentVersion,
      previewVersion, status, pageCount, pagesDone, progressVersion, originalPageOffset,
      contentDigest, pageDigests)
      VALUES (?, ?, ?, ?, 'CSV', ?, ?, 1, 1, 'REVIEW_READY', 1, 1, 1, 0, '', '[]')`);
    const addDraft = db.prepare(`INSERT INTO drafts
      VALUES (?, ?, ?, 'document', ?, 'group', 'READY', ?, ?, '{"values":{}}')`);
    const addSource = db.prepare(`INSERT INTO source_rows
      VALUES (?, ?, ?, ?, ?, 'keep', '{}', ?)`);
    const linkSource = db.prepare('INSERT INTO draft_sources VALUES (?, ?, ?, ?, ?, ?)');
    const deadline = now + 86_400_000;
    db.exec('BEGIN');
    for (const target of [scope, ...otherScopes]) {
      const { ledgerId, uploaderId, batchId } = target;
      const keys = [ledgerId, uploaderId, batchId];
      const count = target === scope ? draftCount : 1;
      addBatch.run(...keys, now, now);
      addDocument.run(...keys, 'document', now, deadline);
      for (let ordinal = count; ordinal >= 1; ordinal--) {
        addDraft.run(...keys, draftId(ordinal), now, deadline);
        if (ordinal === 2 || count === 1) continue;
        addSource.run(...keys, 'document', ordinal, deadline);
        linkSource.run(...keys, 'document', ordinal, draftId(ordinal));
      }
      const extraDocument = target === scope ? 'a-document' : 'document';
      if (target === scope) addDocument.run(...keys, extraDocument, now, deadline);
      const extraOrdinal = count === 1 ? 9_999 : draftCount + 1;
      addSource.run(...keys, extraDocument, extraOrdinal, deadline);
      linkSource.run(...keys, extraDocument, extraOrdinal, draftId(1));
    }
    db.exec('COMMIT');
  } finally {
    db.close();
  }
}

interface DraftList {
  total: number;
  items: { id: string; sourceOrdinals: number[] }[];
}

// 啟動正式工作執行緒，在 SQLite 執行查詢時計數。
describe('匯入草稿分頁', () => {
  it('1,286 筆草稿只分頁查 13 次來源，並維持順序及範圍', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ledger-draft-list-'));
    const counter = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    initializeGenerationMarker({ root, generation: 'test' });
    const entry = pathToFileURL(join(__dirname, 'import-staging-worker.mts')).href;
    const worker = new Worker(
      `const { parentPort, workerData } = require('node:worker_threads');
      const { StatementSync } = require('node:sqlite');
      const all = StatementSync.prototype.all;
      StatementSync.prototype.all = function (...args) {
        if (/\\bFROM draft_sources WHERE\\b/i.test(this.sourceSQL)) {
          Atomics.add(workerData.counter, 0, 1);
        }
        return all.apply(this, args);
      };
      import(workerData.entry).catch((error) => {
        parentPort.postMessage({ error: error.message });
      });`,
      { eval: true, execArgv: [], workerData: { root, generation: 'test', counter, entry } },
    );
    let id = 0;
    async function send<T>(request: WorkerRequest | null): Promise<T> {
      const response = once(worker, 'message');
      worker.postMessage({ id: ++id, request });
      const [reply] = (await response) as [{ value: T; error?: unknown }];
      expect(reply.error).toBeUndefined();
      return reply.value;
    }
    const read = (target: BatchScope, page: number) =>
      send<DraftList>({
        now,
        operation: 'collection',
        collection: 'drafts',
        scope: target,
        query: { page, limit: pageSize },
      });
    try {
      await send({ now, operation: 'initialize' });
      seed(root);
      const ordinals = Array.from({ length: draftCount }, (_, index) => index + 1);
      const counts: number[] = [];
      for (let page = 1; page <= 13; page++) {
        const before = Atomics.load(counter, 0);
        const result = await read(scope, page);
        counts.push(Atomics.load(counter, 0) - before);
        const expected = ordinals.slice((page - 1) * pageSize, page * pageSize).map((ordinal) => ({
          id: draftId(ordinal),
          sourceOrdinals: ordinal === 1 ? [1, draftCount + 1] : ordinal === 2 ? [] : [ordinal],
        }));
        expect(result.total).toBe(draftCount);
        expect(result.items.map(({ id, sourceOrdinals }) => ({ id, sourceOrdinals }))).toEqual(
          expected,
        );
      }
      const beforeEmpty = Atomics.load(counter, 0);
      expect(await read(scope, 14)).toMatchObject({ total: draftCount, items: [] });
      expect(Atomics.load(counter, 0) - beforeEmpty).toBe(0);
      for (const target of otherScopes) {
        expect(await read(target, 1)).toMatchObject({
          total: 1,
          items: [{ id: draftId(1), sourceOrdinals: [9_999] }],
        });
      }
      expect(beforeEmpty).toBe(13);
      expect(counts).toEqual(Array<number>(13).fill(1));
      await send(null);
    } finally {
      await worker.terminate();
      await rm(root, { recursive: true, force: true });
    }
  });
});
