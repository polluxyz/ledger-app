// 透過本機 psql 唯讀掃描分欄資料，並按列識別值核對正式資料摘要。
import { createReadStream } from 'node:fs';
import { Readable } from 'node:stream';
import { Input, inspectBytes } from './markers.mjs';
import { command, unproven } from './sources.mjs';

const DB_SETUP = `\\set FETCH_COUNT 32
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL search_path = pg_catalog;
SET LOCAL row_security = off;
SET LOCAL TimeZone = 'UTC';
SET LOCAL DateStyle = 'ISO, YMD';
SET LOCAL IntervalStyle = 'iso_8601';
SET LOCAL extra_float_digits = 3;
SET LOCAL bytea_output = 'hex';
SET LOCAL client_encoding = 'UTF8';
`;

function psql(database, sql, receive) {
  // -X 忽略啟動設定，-w 禁止提示密碼，-P 關閉分頁器。
  return command(
    'psql',
    ['-X', '-w', '-qAt', '-P', 'pager=off', '-v', 'ON_ERROR_STOP=1', '-d', database],
    receive,
    Readable.from([DB_SETUP, sql, '\nCOMMIT;\n']),
    { env: { ...process.env, PGCLIENTENCODING: 'UTF8' } },
  );
}

const SCAN_SQL = `
SELECT CASE relkind
  WHEN 'f' THEN 'SELECT ''U'''
  ELSE format(
    'SELECT encode(%1$s, ''hex'') FROM %2$s%3$I.%4$I AS t',
    format(read_expression,
      CASE WHEN relkind = 'S' THEN 'ROW(t.last_value, t.log_cnt, t.is_called)' ELSE 't.*' END),
    CASE WHEN relkind IN ('r', 'S') THEN 'ONLY ' ELSE '' END,
    nspname, relname)
  END
FROM pg_class JOIN pg_namespace ON pg_namespace.oid = relnamespace
CROSS JOIN (VALUES
  (1, 'record_send(%s)'),
  (2, 'convert_to(row_to_json(%s)::text, ''UTF8'')')
) AS readers(mode, read_expression)
WHERE relkind IN ('r', 'm', 'S', 'f')
  AND (relkind <> 'f' OR mode = 1)
  AND nspname NOT LIKE 'pg\\_%' AND nspname <> 'information_schema'
ORDER BY nspname, relname, mode
\\gexec
SELECT 'DONE';
`;

export async function scanDatabase(database, index, stats) {
  let done = false;
  try {
    await psql(database, SCAN_SQL, async (stream) => {
      // 每列用十六進位安全傳回。逐塊解碼，避免緩衝整張表或一個大欄位。
      let carry = '';
      let check = null;
      for await (const chunk of stream) {
        const parts = chunk.toString('latin1').replaceAll('\r', '').split('\n');
        for (let part = 0; part < parts.length; part++) {
          const end = part < parts.length - 1;
          if (!end && parts[part] === '') continue;
          let value = carry + parts[part];
          carry = '';
          if (done) throw new Error();
          if (end && !check && value === 'DONE') {
            done = true;
            continue;
          }
          if (end && !check && value === 'U') {
            unproven(stats, 'DB_UNSUPPORTED_SOURCE');
            continue;
          }
          if (!/^[0-9a-f]+$/.test(value)) {
            if (!end && /^(D|DO|DON|DONE|U)$/.test(value)) {
              carry = value;
              continue;
            }
            if (value !== '') throw new Error();
          }
          if (value.length % 2) {
            if (end) throw new Error();
            carry = value.slice(-1);
            value = value.slice(0, -1);
          }
          if (value.length) {
            check ??= inspectBytes(index, stats);
            check.push(Buffer.from(value, 'hex'));
          }
          if (end) {
            if (!check) throw new Error();
            check.finish();
            check = null;
          }
        }
      }
      if (carry || check || !done) throw new Error();
    });
  } catch {
    unproven(stats, 'DB_READ_FAILED');
  }
}

// 識別值使用各表的主鍵。連結欄位也參與整列摘要。
const TABLES = [
  ['Transaction', 'id'],
  ['ImportBatch', 'id'],
  ['ImportConfirmation', 'id'],
  ['ImportConfirmationGroup', 'id'],
  ['ImportSourceRow', 'id'],
  ['ImportSourcePosition', 'ledgerId', 'batchId', 'rowId', 'ordinal'],
  ['ImportSourceClaim', 'ledgerId', 'batchId', 'sourceUnitId'],
  ['ImportSourceTransaction', 'ledgerId', 'batchId', 'rowId', 'transactionId'],
  ['ImportGroupTransaction', 'ledgerId', 'batchId', 'groupId', 'transactionId'],
  ['ImportProposalResolution', 'ledgerId', 'batchId', 'proposalId'],
  ['ImportUndo', 'id'],
  ['IdempotencyKey', 'id'],
];

const MANIFEST_SQL = TABLES.map(([table, ...keys], index) => {
  const digest = (value) => `encode(sha256(convert_to(${value}, 'UTF8')), 'hex')`;
  const id = digest(`jsonb_build_array(${keys.map((key) => `t."${key}"`).join(', ')})::text`);
  const row = digest('row_to_json(t)::text');
  const condition =
    table === 'IdempotencyKey' ? `WHERE t.operation IN ('IMPORT_CONFIRM', 'IMPORT_UNDO')` : '';
  return `SELECT line FROM (
    SELECT '${String(index).padStart(2, '0')}' || ' ' || ${id} || ' ' || ${row} AS line
    FROM public."${table}" t ${condition}
  ) rows ORDER BY line COLLATE "C";`;
}).join('\n');

// 清單有結尾標記，避免將中斷的輸出誤當成完整的清單。
const ROW = /^(0[0-9]|1[01]) [a-f0-9]{64} [a-f0-9]{64}$/;
const MANIFEST_START = 'MANIFEST_1';
function manifestReader(stream, header) {
  const input = new Input(stream, 140);
  let previous = '';
  let count = 0;
  return async () => {
    if (header) {
      if ((await input.line()) !== MANIFEST_START) throw new Error();
      header = false;
    }
    const line = await input.line();
    if (line === `DONE ${count}`) {
      if ((await input.line()) !== null) throw new Error();
      return null;
    }
    if (line === null || !ROW.test(line) || line.slice(0, 67) <= previous) throw new Error();
    previous = line.slice(0, 67);
    count++;
    return { id: previous, line };
  };
}

export async function manifest(database, write) {
  let count = 0;
  await write(MANIFEST_START);
  await psql(database, MANIFEST_SQL, async (stream) => {
    const input = new Input(stream, 140);
    let line;
    while ((line = await input.line()) !== null) {
      if (!ROW.test(line)) throw new Error();
      await write(line);
      count++;
    }
  });
  await write(`DONE ${count}`);
}

export async function compare(database, path) {
  const source = createReadStream(path);
  // 立即掛上錯誤處理，避免資料庫啟動前的讀取錯誤外洩。
  source.on('error', () => {});
  const expected = manifestReader(source, true);
  const counts = { missing: 0, extra: 0, changed: 0, rows: 0 };
  try {
    await psql(database, MANIFEST_SQL, async (stream) => {
      const input = new Input(stream, 140);
      let reference = await expected();
      let line;
      while ((line = await input.line()) !== null) {
        if (!ROW.test(line)) throw new Error();
        const id = line.slice(0, 67);
        counts.rows++;
        while (reference && reference.id < id) {
          counts.missing++;
          reference = await expected();
        }
        if (reference?.id === id) {
          if (reference.line !== line) counts.changed++;
          reference = await expected();
        } else {
          counts.extra++;
        }
      }
      while (reference) {
        counts.missing++;
        reference = await expected();
      }
    });
    return counts;
  } finally {
    source.destroy();
  }
}
