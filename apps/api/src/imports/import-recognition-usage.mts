/** 暫存執行緒在既有 SQLite 交易內驗證及更新辨識用量。 */
import { createRequire } from 'node:module';
import type { DatabaseSync } from 'node:sqlite';

const dayModule = import.meta.url.endsWith('.mts')
  ? './import-recognition-day.ts'
  : './import-recognition-day.js';
// 直接跑來源的測試也用 require 載入，與正式建置的 CommonJS 用法一致。
const require = createRequire(import.meta.url);
const { taiwanDay } = require(dayModule) as typeof import('./import-recognition-day.js');
const validCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

export function initializeRecognitionUsage(db: DatabaseSync, now: number): void {
  // 標明已遷移，避免遺失用量表後又被視為首次建立。
  if (db.prepare('PRAGMA user_version').get()?.user_version !== 0) return;
  db.exec(`CREATE TABLE recognition_usage (
    slot INTEGER PRIMARY KEY CHECK (slot = 1), opensOn INTEGER NOT NULL,
    lastSeen INTEGER NOT NULL, usageDay INTEGER NOT NULL, used INTEGER NOT NULL,
    perUser TEXT NOT NULL
  ) STRICT`);
  db.prepare('INSERT INTO recognition_usage VALUES (1, ?, ?, ?, 0, ?)').run(
    taiwanDay(now) + 1,
    now,
    taiwanDay(now),
    '{}',
  );
  db.exec('PRAGMA user_version = 1');
}

function readUsage(db: DatabaseSync) {
  const rows = db.prepare('SELECT * FROM recognition_usage').all();
  const row = rows[0];
  if (
    !row ||
    rows.length !== 1 ||
    row.slot !== 1 ||
    !validCount(row.opensOn) ||
    row.opensOn === 0 ||
    !validCount(row.lastSeen) ||
    !validCount(row.usageDay) ||
    row.usageDay !== taiwanDay(row.lastSeen) ||
    row.opensOn > row.usageDay + 1 ||
    !validCount(row.used) ||
    typeof row.perUser !== 'string'
  )
    throw new Error('IMPORT_STORAGE_UNAVAILABLE');
  const counts: unknown = JSON.parse(row.perUser);
  if (!counts || typeof counts !== 'object' || Array.isArray(counts))
    throw new Error('IMPORT_STORAGE_UNAVAILABLE');
  const perUser = new Map<string, number>();
  let total = 0;
  for (const [id, count] of Object.entries(counts)) {
    if (!id || !validCount(count) || !count) throw new Error('IMPORT_STORAGE_UNAVAILABLE');
    total += count;
    perUser.set(id, count);
  }
  if (total !== row.used || (row.usageDay < row.opensOn && total !== 0))
    throw new Error('IMPORT_STORAGE_UNAVAILABLE');
  return {
    opensOn: row.opensOn,
    lastSeen: row.lastSeen,
    usageDay: row.usageDay,
    used: row.used,
    perUser,
  };
}

export function usedRecognitionPages(db: DatabaseSync, now: number, uploaderId: string): number {
  const usage = readUsage(db);
  if (!validCount(now) || now < usage.lastSeen) throw new Error('IMPORT_STORAGE_UNAVAILABLE');
  return taiwanDay(now) === usage.usageDay ? (usage.perUser.get(uploaderId) ?? 0) : 0;
}

/** 同步交付前取消的扣頁才可退回。換日後舊用量已清除。 */
export function refundRecognitionUsage(
  db: DatabaseSync,
  debit: { at: number; uploaderId: string; pages: number },
): void {
  const usage = readUsage(db);
  if (usage.usageDay !== taiwanDay(debit.at)) return;
  const remaining = (usage.perUser.get(debit.uploaderId) ?? 0) - debit.pages;
  if (remaining < 0) throw new Error('IMPORT_STORAGE_UNAVAILABLE');
  if (remaining) usage.perUser.set(debit.uploaderId, remaining);
  else usage.perUser.delete(debit.uploaderId);
  db.prepare('UPDATE recognition_usage SET used = ?, perUser = ? WHERE slot = 1').run(
    usage.used - debit.pages,
    JSON.stringify(Object.fromEntries(usage.perUser)),
  );
}

export function updateRecognitionUsage(
  db: DatabaseSync,
  now: number,
  debit?: { uploaderId: string; pages: number; limit: number },
): boolean {
  const usage = readUsage(db);
  if (!validCount(now) || now < usage.lastSeen || (!debit && now === usage.lastSeen)) return false;
  const today = taiwanDay(now);
  const sameDay = today === usage.usageDay;
  const perUser = sameDay ? usage.perUser : new Map<string, number>();
  const used = sameDay ? usage.used : 0;
  const userUsed = debit ? (perUser.get(debit.uploaderId) ?? 0) : 0;
  const allowed =
    debit &&
    validCount(debit.pages) &&
    debit.pages > 0 &&
    validCount(debit.limit) &&
    debit.limit > 0 &&
    today >= usage.opensOn &&
    debit.pages <= debit.limit - used &&
    debit.pages <= debit.limit - userUsed;
  if (allowed) perUser.set(debit.uploaderId, userUsed + debit.pages);
  // 即使尚未開放或額度不足，也要記住這次看過的時間。
  const write = db
    .prepare(
      'UPDATE recognition_usage SET lastSeen = ?, usageDay = ?, used = ?, perUser = ? WHERE slot = 1',
    )
    .run(
      now,
      today,
      used + (allowed ? debit.pages : 0),
      JSON.stringify(Object.fromEntries(perUser)),
    );
  if (write.changes !== 1) throw new Error('IMPORT_STORAGE_UNAVAILABLE');
  return Boolean(allowed);
}
