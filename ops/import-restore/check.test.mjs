// 離線驗證指令行為。資料庫案例只在指定的拋棄式叢集執行。
import assert from 'node:assert/strict';
import childProcess, { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, gzipSync, zstdCompressSync } from 'node:zlib';
import { Input, loadMarkers } from './markers.mjs';
import { scanStream } from './sources.mjs';

const tool = fileURLToPath(new URL('./check.mjs', import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), 't16a-check-'));
const control = join(scratch, 'private-control');
const original = join(scratch, 'private-original');
const textFile = join(scratch, 'private-text');
const textMarker = 'T16a-fictional-"\n\\-測試-ζ-1587259';
const bytes = Buffer.alloc(8192, 'A');
bytes.write('First-sector-fixture-5c605cb829a343cd-night-fog', 500);
bytes.write('z9Y4P7s1Q6r0U2t8X3p5K-second-sector-696083636a5482bf', 4096);
const database = 'ledger_import_restore_test';
const dbEnv = {
  ...process.env,
  PGHOSTADDR: '127.0.0.1',
  PGHOST: '127.0.0.1',
  PGPORT: '55433',
  PGUSER: 'ledger',
  PGPASSWORD: 'ledger',
  PGDATABASE: database,
};
delete dbEnv.PGSERVICE;
const enableDb = process.env.T16A_TEST_DATABASE === '1';
const outputs = [];
let bundle;

function run(args, input, env = process.env) {
  const result = spawnSync(process.execPath, [tool, ...args], { input, env });
  assert.ifError(result.error);
  outputs.push(result.stdout.toString(), result.stderr.toString());
  assert.equal(result.stderr.length, 0);
  return { code: result.status, output: result.stdout.toString() };
}

function scan(payload, markers = bundle, options = []) {
  return run(['scan', '-', ...options], Buffer.concat([markers, Buffer.from(payload)]));
}

function makeBundle(label, flag, sample) {
  const path = join(scratch, label);
  const controls = path + '.control';
  writeFileSync(path, sample);
  const result = run(['fingerprint', controls, flag, path]);
  assert.equal(result.code, 0);
  return Buffer.concat([Buffer.from(result.output), readFileSync(controls)]);
}

function pg(sql) {
  const result = spawnSync('psql', ['-XqwAt', '-v', 'ON_ERROR_STOP=1', '-d', database], {
    env: dbEnv,
    input: sql,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, 'PSQL_FIXTURE_FAILED');
  return result.stdout.trim();
}

before(() => {
  writeFileSync(original, bytes);
  writeFileSync(textFile, textMarker);
  const { code, output } = run(['fingerprint', control, '--file', original, '--text', textFile]);
  assert.equal(code, 0);
  assert.match(
    output,
    /^MARKERS_1\n(?:[RBCHJ] [0-9a-f]{8} [0-9a-f]{64}\n|F \d+ [0-9a-f]{64}\n)+CONTROL\n$/,
  );
  bundle = Buffer.concat([Buffer.from(output), readFileSync(control)]);
});

after(() => {
  rmSync(scratch, { recursive: true });
  // 所有呼叫都走同一檢查，含錯誤、摘要清單及拒絕掃描的輸出。
  for (const output of outputs) {
    for (const forbidden of [
      scratch,
      control,
      original,
      textFile,
      tool,
      textMarker,
      JSON.stringify(textMarker).slice(1, -1),
      'fictional-original',
      database,
      '127.0.0.1',
      ':55433',
      'private schema',
      'private column',
      'secret-transaction-id',
      'private\npath',
      'SECURITY DEFINER',
    ])
      assert.equal(output.includes(forbidden), false, 'OUTPUT_DISCLOSED_INPUT');
  }
});

test('跨過 64 KiB 檔案讀取邊界，也能找到標記', () => {
  const target = join(scratch, 'private-boundary.img');
  const backing = Buffer.alloc(128 * 1024);
  Buffer.from(textMarker).copy(backing, 65536 - 6);
  writeFileSync(target, backing);
  assert.equal(run(['scan', target], bundle).code, 1);
});

test('變更檔頭後仍可找到原檔區塊片段', () => {
  const changed = Buffer.from(bytes);
  changed.fill(0, 0, 4096);
  assert.match(scan(changed).output, /^RESIDUE /);
});

test('變化不足的區塊明列計數，禁止使用不完整的標記清單', () => {
  const path = join(scratch, 'private-low-variation');
  const fixture = Buffer.from(bytes);
  fixture.fill(65, 0, 4096);
  writeFileSync(path, fixture);
  const result = run(['fingerprint', path + '.control', '--file', path]);
  assert.equal(result.code, 2);
  assert.match(result.output, /UNPROVEN LOW_VARIATION=1\n$/);
  assert.doesNotMatch(result.output, /\nCONTROL\n/);
});

test('只有整檔摘要時，完整檔命中且異動檔通過', () => {
  const digest = createHash('sha256').update(bytes).digest('hex');
  const whole = Buffer.concat([
    Buffer.from(`MARKERS_1\nF ${bytes.length} ${digest}\nCONTROL\n`),
    bytes,
  ]);
  assert.match(scan(bytes, whole).output, /^RESIDUE /);
  assert.match(scan(Buffer.concat([bytes, Buffer.from('changed')]), whole).output, /^PASS /);
});

test('網址用 base64 的標記同時含有連字號與底線', () => {
  const sample = Buffer.from('a-_9Zp0Xq-L_NORkE-_Mv89WZ-_k3akVh-7_sZloy_Z-uzyG', 'base64url');
  const markers = makeBundle('private-url-sample', '--file', sample);
  const encoded = sample.toString('base64url');
  assert.match(encoded.slice(0, 24), /-/);
  assert.match(encoded.slice(0, 24), /_/);
  assert.equal(scan(encoded, markers).code, 1);
});

const zeroPrefixSample = Buffer.concat([
  Buffer.alloc(12),
  Buffer.from('abcdef1234567890efcdab98', 'hex'),
]);

test('原片段的開頭是零，純零文字也不會命中', () => {
  const markers = makeBundle('private-zero-prefix', '--file', zeroPrefixSample);
  assert.equal(scan('0'.repeat(24), markers).code, 0);
});

test('十六進位用有辨識度的視窗，修改原本的前綴後仍命中', () => {
  const markers = makeBundle('private-hex-suffix', '--file', zeroPrefixSample);
  const hex = zeroPrefixSample.toString('hex');
  assert.equal(scan(hex, markers).code, 1);
  assert.equal(scan('ffff' + hex.slice(4), markers).code, 1);
});

test('原始片段夠獨特但編碼文字的變化不足時回報 LOW_VARIATION', () => {
  const path = join(scratch, 'private-low-encoded');
  writeFileSync(path, Buffer.from('1112131421222324'.repeat(6), 'hex'));
  const result = run(['fingerprint', path + '.control', '--file', path]);
  assert.equal(result.code, 2);
  assert.match(result.output, /UNPROVEN LOW_VARIATION=[1-9]\d*\n$/);
});

for (const [name, transform] of [
  ['原位元組', (value) => value],
  ['base64 對齊 0', (value) => value.toString('base64')],
  ['base64 對齊 1', (value) => Buffer.concat([Buffer.alloc(1), value]).toString('base64')],
  ['base64 對齊 2', (value) => Buffer.concat([Buffer.alloc(2), value]).toString('base64')],
  ['小寫十六進位', (value) => value.toString('hex')],
  ['大寫十六進位', (value) => value.toString('hex').toUpperCase()],
  ['JSON 跳脫', (value) => JSON.stringify(value.toString())],
  [
    'JSON 的 Unicode 跳脫',
    (value) =>
      JSON.stringify(value.toString()).replace(
        /[^\x00-\x7f]/g,
        (char) => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'),
      ),
  ],
]) {
  test(`找到${name}`, () => assert.equal(scan(transform(Buffer.from(textMarker))).code, 1));
}

test('JSON 的大寫及混合大小寫 Unicode 跳脫都命中', () => {
  const sample = '\uabcd\ubbcd\ucdef\ud7ad\ueafa\ufbae\uaced\ubdae\uefca\ufabe';
  const markers = makeBundle('private-escape-sample', '--text', sample);
  const codes = [...sample].map((character) => character.codePointAt(0).toString(16));
  assert.equal(scan(codes.map((code) => '\\u' + code.toUpperCase()).join(''), markers).code, 1);
  const mixed = codes.map((code) => '\\u' + code[0].toUpperCase() + code.slice(1)).join('');
  const boundary = join(scratch, 'private-escape-boundary');
  writeFileSync(boundary, Buffer.concat([Buffer.alloc(65533), Buffer.from(mixed)]));
  assert.equal(run(['scan', boundary], markers).code, 1);
});

test('輪替日誌遞迴展開 gzip 及 zstd，乾淨日誌可通過', () => {
  const logs = join(scratch, 'private-logs');
  // 用獨立的資料夾掃描，避免把用來校驗的輸入讀進去。
  const nested = mkdtempSync(logs);
  const gz = join(nested, 'private.log.1.gz');
  const zst = join(nested, 'private.log.2.zst');
  writeFileSync(gz, gzipSync(textMarker));
  writeFileSync(zst, zstdCompressSync(textMarker));
  assert.equal(run(['scan', nested], bundle).code, 1);
  assert.equal(run(['scan', gz], bundle).code, 1);
  assert.equal(run(['scan', zst], bundle).code, 1);
  writeFileSync(gz, gzipSync('clean'));
  writeFileSync(zst, zstdCompressSync('clean'));
  assert.match(run(['scan', nested], bundle).output, /^PASS /);
});

test('空目錄、空串流與長度不符都不得通過', () => {
  const empty = mkdtempSync(join(scratch, 'private-empty-'));
  assert.match(run(['scan', empty], bundle).output, /^UNPROVEN .* EMPTY_TARGET=1/);
  mkdirSync(join(empty, 'private-child'));
  assert.match(run(['scan', empty], bundle).output, /^UNPROVEN .* EMPTY_TARGET=1/);
  assert.match(scan('').output, /^UNPROVEN .* EMPTY_TARGET=1/);
  assert.match(
    scan('abc', bundle, ['--expect-bytes', '4']).output,
    /^UNPROVEN .* LENGTH_MISMATCH=1/,
  );
  assert.match(scan('abc', bundle, ['--expect-bytes', '3']).output, /^PASS /);
});

test('目錄內的空檔可略過，直接指定的空檔仍回報 EMPTY_TARGET', () => {
  const directory = mkdtempSync(join(scratch, 'private-mixed-'));
  const empty = join(directory, 'private-empty.gz');
  const plain = join(directory, 'private-text');
  writeFileSync(empty, '');
  writeFileSync(plain, 'clean');
  assert.match(run(['scan', directory], bundle).output, /^PASS /);
  assert.match(run(['scan', directory, empty], bundle).output, /^UNPROVEN .* EMPTY_TARGET=1/);
});

test('最上層目標的名稱也要掃描', () => {
  const name = bytes.subarray(4096, 4134).toString();
  const target = join(scratch, name);
  writeFileSync(target, 'clean');
  assert.match(run(['scan', target], bundle).output, /^RESIDUE /);
});

test('gzip 必須解完所有輸入，零填充與損毀尾端不可通過', () => {
  const clean = gzipSync('clean service event '.repeat(500));
  const tainted = gzipSync(`fictional service event ${textMarker}\n`.repeat(700));
  assert.equal(tainted.includes(Buffer.from(textMarker)), false);
  const raw = Buffer.concat([Buffer.from('raw:'), tainted]);
  assert.match(scan(raw).output, /^PASS /);
  assert.match(scan(tainted).output, /^RESIDUE /);
  assert.match(
    scan(Buffer.concat([clean, Buffer.alloc(8), tainted])).output,
    /^UNPROVEN .* UNCONSUMED_BYTES=1/,
  );
  assert.match(
    scan(tainted.subarray(0, tainted.length - 5)).output,
    /^UNPROVEN .* DECODE_FAILED=1/,
  );
  assert.match(
    scan(Buffer.concat([clean, Buffer.from('broken tail')])).output,
    /^UNPROVEN .* UNCONSUMED_BYTES=1/,
  );
});

test('Brotli 輪替日誌展開後能找到標記', () => {
  const path = join(scratch, 'private.log.1.br');
  const compressed = brotliCompressSync(`fictional service event ${textMarker}\n`.repeat(300));
  assert.match(scan(Buffer.concat([Buffer.from('raw:'), compressed])).output, /^PASS /);
  writeFileSync(path, compressed);
  assert.match(run(['scan', path], bundle).output, /^RESIDUE /);
});

function oneMemberTar(content, { magic = 'ustar\x0000', type = '0', signed = false } = {}) {
  const tar = Buffer.alloc(2048);
  tar.write('private-member', 0);
  if (!magic) tar[0] = 0xe9;
  tar.write('0000644\0', 100);
  tar.write('0000000\0', 108);
  tar.write('0000000\0', 116);
  tar.write(content.length.toString(8).padStart(11, '0') + '\0', 124);
  tar.write('00000000000\0', 136);
  tar.fill(32, 148, 156);
  tar.write(type, 156);
  tar.write(magic, 257);
  const sum = tar
    .subarray(0, 512)
    .reduce((total, byte) => total + (signed && byte > 127 ? byte - 256 : byte), 0);
  tar.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
  content.copy(tar, 512);
  return tar;
}

const plainMember = Buffer.from('clean');
const v7Tar = oneMemberTar(plainMember, { magic: '' });

function extendedTar(content, options) {
  const header = oneMemberTar(content, options);
  return Buffer.concat([
    header.subarray(0, 1024),
    oneMemberTar(plainMember, { magic: options.magic }),
  ]);
}

for (const [name, tar] of [
  ['ustar', oneMemberTar(plainMember)],
  ['V7 無號校驗和', v7Tar],
  ['V7 有號校驗和', oneMemberTar(plainMember, { magic: '', signed: true })],
  ['GNU 長檔名', extendedTar(Buffer.from('a'.repeat(120) + '\0'), { magic: 'ustar  ', type: 'L' })],
  ['PAX', extendedTar(Buffer.from('18 path=clean.txt\n'), { type: 'x' })],
  ['截斷的 tar', oneMemberTar(plainMember).subarray(0, 262)],
]) {
  test(`封存拒絕：${name} 不靠副檔名也能辨識`, () => {
    const path = join(scratch, 'private-archive');
    writeFileSync(path, tar);
    assert.match(run(['scan', path], bundle).output, /^UNPROVEN .* UNSUPPORTED_FORMAT=1/);
  });
}

test('封存拒絕：標準輸入的 V7 tar 可辨識', () => {
  assert.match(scan(v7Tar).output, /^UNPROVEN .* UNSUPPORTED_FORMAT=1/);
});

test('封存拒絕：輪替 .tgz 的解壓結果是 V7 tar', () => {
  const path = join(scratch, 'private-archive.tgz.2');
  writeFileSync(path, gzipSync(v7Tar));
  assert.match(
    run(['scan', path], bundle).output,
    /^UNPROVEN .* NESTED_FORMAT=1 UNSUPPORTED_FORMAT=1/,
  );
});

test('封存拒絕：封存副檔名能辨識短檔', () => {
  for (const suffix of [
    'tar',
    'tar.gz.1',
    'tar.zstd',
    'tar.br',
    'tgz.4',
    'tbz2',
    'txz',
    'tzst.2',
  ]) {
    const path = join(scratch, `private-archive.${suffix}`);
    writeFileSync(path, 'cut');
    assert.match(run(['scan', path], bundle).output, /^UNPROVEN .* UNSUPPORTED_FORMAT=1/);
  }
});

// fixture.txt 放入 textMarker 與換行。用 bsdtar --format ustar --lzip -cf fixture.tar.lz fixture.txt
// 及 tar --format=ustar --mtime=@0 -cf - fixture.txt | lzop -c > fixture.tar.lzo 產生樣本。
const lzipTar = Buffer.from(
  'TFpJUAEXADMaS3gT6rUXEp6F6tJgPFwhfYtieOQkftsmdnnRGMWYM0Ds+fpbelZK3EGChIawIkdzoGwd3KEV/ZJXUFX1k7HSPkct13Wj8fENJya7r2fkhg4lSiKHAPDLGs6gXkw00YMvcsHrntU+Z2k1kgkq2BUsD07HH/7YWUBT68DzAAgAAAAAAACUAAAAAAAAAA==',
  'base64',
);
const lzopTar = Buffer.from(
  'iUxaTwANChoKEEAgoAlAAQUDAAANAAAAAGsrqKoAAAAAAC0LA1gAACgAAAAAyE5LI9gJZml4dHVyZS50eHQAIDcAAAwwMDAwNjQ0ADAwMDE3NTAqHABoAwEwMDQ1bAKsAQkwMAAwMTI3MTEAIDAgN0ACKlwBC3VzdGFyADAwcnVubmVyKmQALCwAPnwALLQAIIg0AAAUVDE2YS1maWN0aW9uYWwtIgpcLea4rOippi3Oti0xNTg3MjU5CgAgiDgDIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAooAIKAAAAAAAAAAAAAAAAABEAAAAAAAA=',
  'base64',
);

for (const [name, sample, suffixes] of [
  ['LZIP', lzipTar, ['tar.lz', 'tar.lz.2', 'tar.lzip.14']],
  ['lzop', lzopTar, ['tar.lzo.14']],
]) {
  test(`壓縮封存拒絕：${name} 檔名`, () => {
    for (const suffix of suffixes) {
      const path = join(scratch, `private-archive.${suffix}`);
      writeFileSync(path, sample);
      assert.match(run(['scan', path], bundle).output, /^UNPROVEN .* UNSUPPORTED_FORMAT=1/);
    }
  });

  test(`壓縮封存拒絕：${name} 標準輸入`, () => {
    assert.match(scan(sample).output, /^UNPROVEN .* UNSUPPORTED_FORMAT=1/);
  });

  test(`壓縮封存拒絕：解壓後的 ${name}`, () => {
    assert.match(scan(gzipSync(sample)).output, /^UNPROVEN .* NESTED_FORMAT=1/);
  });
}

test('壓縮封存拒絕：未知 tar 尾碼、縮寫及單檔壓縮尾碼', () => {
  for (const suffix of ['tar.example.14', 'tlz', 'taz.2', 'tbz', 'lz', 'lzip.2', 'lzo.14']) {
    const path = join(scratch, `private-short.${suffix}`);
    writeFileSync(path, 'cut');
    assert.match(run(['scan', path], bundle).output, /^UNPROVEN .* UNSUPPORTED_FORMAT=1/);
  }
});

test('壓縮封存拒絕：目錄名稱中的 tar 尾碼不影響一般檔案', () => {
  const directory = join(scratch, 'private.tar.contents');
  mkdirSync(directory);
  writeFileSync(join(directory, 'clean.txt'), 'clean');
  assert.match(run(['scan', directory], bundle).output, /^PASS /);
});

test('封存拒絕：多成員 gzip 不會通過', () => {
  for (const first of ['', 'clean service event']) {
    const payload = Buffer.concat([gzipSync(first), gzipSync(gzipSync('nested'))]);
    assert.match(scan(payload).output, /^UNPROVEN .* UNCONSUMED_BYTES=1/);
  }
});

test('封存拒絕：仍回報 tar 原始資料中的殘留', () => {
  assert.match(
    scan(oneMemberTar(Buffer.from(textMarker))).output,
    /^UNPROVEN .* MATCHES=[1-9]\d* .* UNSUPPORTED_FORMAT=1/,
  );
});

test('封存拒絕：解壓失敗後仍掃出 .tgz 原始尾端的殘留', () => {
  const path = join(scratch, 'private-broken.tgz');
  const broken = Buffer.alloc(1024 * 1024);
  broken.set([0x1f, 0x8b, 0xff]);
  broken.write(textMarker, broken.length - 128);
  writeFileSync(path, broken);
  assert.match(
    run(['scan', path], bundle).output,
    /^UNPROVEN .* MATCHES=[1-9]\d* .* DECODE_FAILED=1 UNSUPPORTED_FORMAT=1/,
  );
});

test('封存拒絕：映像內部的 tar 與全零檔頭不影響原始掃描', () => {
  const image = join(scratch, 'private-image.img');
  writeFileSync(image, Buffer.concat([Buffer.alloc(4096), v7Tar]));
  assert.match(run(['scan', image], bundle).output, /^PASS /);
});

for (const [name, stdout, stderr, expected] of [
  ['驗證時的診斷訊息', 'clean', '', {}],
  ['匯出時的警告', 'clean', 'synthetic warning', { JOURNAL_FAILED: 1 }],
  ['匯出為空', '', '', { JOURNAL_FAILED: 1 }],
]) {
  test(`日誌檢查處理${name}`, async (context) => {
    const stub = context.mock.method(childProcess, 'spawn', (program, args, options) => {
      assert.equal(program, 'journalctl');
      assert.equal(args.includes('--quiet'), false);
      const verify = args.includes('--verify');
      const script =
        `process.stdout.write(${JSON.stringify(verify ? '' : stdout)});` +
        `process.stderr.write(${JSON.stringify(verify ? 'synthetic status' : stderr)});`;
      return spawnOriginal(process.execPath, ['-e', script], options);
    });
    const spawnOriginal = spawn;
    syncBuiltinESMExports();
    try {
      const markers = await loadMarkers(new Input(Readable.from([bundle])));
      const stats = { scanned: 0, matches: 0, unproven: 0, reasons: {} };
      await scanStream(Readable.from([Buffer.from('LPKSHHRH')]), markers, stats, undefined, 1);
      assert.equal(stub.mock.callCount(), 2);
      assert.deepEqual(stats.reasons, expected);
    } finally {
      stub.mock.restore();
      syncBuiltinESMExports();
    }
  });
}

test('不存在的目標、損毀或不支援的日誌回報 UNPROVEN', () => {
  const invalid = join(scratch, 'private.log.gz');
  writeFileSync(invalid, Buffer.from('1f8b0200', 'hex'));
  for (const target of [join(scratch, 'private-missing'), invalid]) {
    const { code, output } = run(['scan', target], bundle);
    assert.equal(code, 2);
    assert.match(
      output,
      /^UNPROVEN SCANNED=\d+ MATCHES=0 UNPROVEN=\d+ (READ_FAILED|DECODE_FAILED)=1/,
    );
  }
  assert.match(scan(Buffer.from('504b0304', 'hex')).output, /^UNPROVEN /);
});

test('把一般檔當成父目錄時，讀取失敗且與帳號權限無關', () => {
  const result = run(['scan', join(original, 'private-unreadable')], bundle);
  assert.equal(result.code, 2);
  assert.match(result.output, /^UNPROVEN .* READ_FAILED=1/);
});

test('校驗漏掉標記會失敗；不合法的輸入也只印固定代號', () => {
  const broken = Buffer.from(bundle);
  const headerLength = broken.indexOf(Buffer.from('\nCONTROL\n')) + 9;
  broken[headerLength] ^= 0xff;
  assert.deepEqual(run(['scan', '-'], broken), { code: 3, output: 'INVALID_SELF_CHECK\n' });
  assert.deepEqual(run(['scan', '-'], broken.subarray(0, headerLength)), {
    code: 3,
    output: 'INVALID_SELF_CHECK\n',
  });
  assert.deepEqual(run(['scan', '-'], Buffer.from(textMarker)), {
    code: 3,
    output: 'TOOL_ERROR\n',
  });
  assert.deepEqual(run(['private\npath', scratch]), { code: 3, output: 'TOOL_ERROR\n' });
});

test(
  '比較 256 MiB 與 2 GiB 映像的時間及峰值記憶體',
  { skip: process.env.T16A_MEASURE !== '1' },
  (context) => {
    const path = join(scratch, 'private-2gib.img');
    writeFileSync(path, '');
    try {
      const wrapper = `
      import { pathToFileURL } from 'node:url';
      const [tool, target] = process.argv.slice(1);
      process.argv = [process.execPath, tool, 'scan', target];
      process.on('exit', () => console.error(process.resourceUsage().maxRSS));
      await import(pathToFileURL(tool));
    `;
      const peaks = [];
      for (const size of [256 * 1024 ** 2, 2 * 1024 ** 3]) {
        truncateSync(path, size);
        const start = performance.now();
        const result = spawnSync(
          process.execPath,
          ['--input-type=module', '-e', wrapper, tool, path],
          {
            input: bundle,
            encoding: 'utf8',
          },
        );
        const elapsed = Math.round(performance.now() - start);
        assert.ifError(result.error);
        assert.equal(result.status, 0);
        assert.match(result.stdout, /^PASS SCANNED=2 MATCHES=0 UNPROVEN=0\r?\n$/);
        assert.match(result.stderr.trim(), /^[1-9][0-9]*$/);
        const peakKiB = Number(result.stderr.trim());
        context.diagnostic(`IMAGE_BYTES=${size} ELAPSED_MS=${elapsed} PEAK_RSS_KIB=${peakKiB}`);
        peaks.push(peakKiB);
      }
      assert.ok(Math.max(...peaks) < 256 * 1024);
      assert.ok(peaks[1] - peaks[0] < 64 * 1024);
    } finally {
      rmSync(path);
    }
  },
);

test('資料庫跨結構掃描一般文字、JSON、二進位陣列及分割表', { skip: !enableDb }, () => {
  assert.equal(pg("SELECT inet_server_port() || '/' || current_database();"), `55433/${database}`);
  pg(`
    CREATE SCHEMA IF NOT EXISTS "private schema";
    CREATE TABLE IF NOT EXISTS "private schema"."private table" (id int, "private column" bytea[], item jsonb)
      PARTITION BY RANGE (id);
    CREATE TABLE IF NOT EXISTS "private schema"."private partition"
      PARTITION OF "private schema"."private table" FOR VALUES FROM (0) TO (10);
    CREATE MATERIALIZED VIEW IF NOT EXISTS "private schema"."private view" AS SELECT 'clean' AS item;
    CREATE SEQUENCE IF NOT EXISTS "private schema"."private sequence";
    CREATE TABLE IF NOT EXISTS "private schema"."private alias" (t text, other bytea);
    DELETE FROM "private schema"."private alias";
    INSERT INTO "private schema"."private alias" VALUES ('clean', NULL);
    DELETE FROM "private schema"."private table" WHERE id = 1;
  `);
  const scanDb = () => run(['scan-db', database], bundle, dbEnv);
  assert.match(scanDb().output, /^PASS /);
  const pretty = Buffer.from(textMarker).toString('hex');
  // 二進位值存的是 base64，轉成資料庫的十六進位文字後不會命中原本的標記。
  const binary = Buffer.from(Buffer.from(textMarker).toString('base64')).toString('hex');
  pg(`UPDATE "private schema"."private alias" SET other=decode('${binary}', 'hex');`);
  assert.match(scanDb().output, /^RESIDUE /);
  pg('UPDATE "private schema"."private alias" SET other=NULL;');
  pg(
    `INSERT INTO "private schema"."private table" VALUES (1, ARRAY[decode('${binary}','hex')], NULL);`,
  );
  assert.match(scanDb().output, /^RESIDUE /);
  pg(`UPDATE "private schema"."private table" SET "private column"=NULL,
     item=jsonb_build_object('text', convert_from(decode('${pretty}','hex'),'UTF8'));`);
  assert.match(scanDb().output, /^RESIDUE /);
  pg('DELETE FROM "private schema"."private table" WHERE id = 1;');
  assert.match(scanDb().output, /^PASS /);
  assert.match(run(['scan-db', 'private database'], bundle, dbEnv).output, /^UNPROVEN /);
});

test('逐列清單分辨缺列、多列、修改交易及修改撤銷連結', { skip: !enableDb }, () => {
  assert.equal(pg("SELECT inet_server_port() || '/' || current_database();"), `55433/${database}`);
  // 只在拋棄式叢集插入精簡資料，正式表的主鍵及欄位仍由既有遷移建立。
  pg(`SET session_replication_role = replica;
    DELETE FROM "Transaction" WHERE id IN ('secret-transaction-id', 'extra');
    DELETE FROM "ImportUndo" WHERE id='undo';
    INSERT INTO "Transaction" (id, "ledgerId", "creatorId", type, amount, date, "updatedAt")
      VALUES ('secret-transaction-id', 'l', 'u', 'EXPENSE', 2, now(), now());
    INSERT INTO "ImportUndo" (id, "ledgerId", "batchId", "groupId", "requestId", "actorId", "transactionIds")
      VALUES ('undo', 'l', 'b', 'g', 'r', 'u', ARRAY['secret-transaction-id']);`);
  const baseline = run(['manifest', database], undefined, dbEnv);
  assert.equal(baseline.code, 0);
  const path = join(scratch, 'private-manifest');
  writeFileSync(path, baseline.output);
  const check = (code, deltas) => {
    const result = run(['compare', database, path], undefined, dbEnv);
    assert.equal(result.code, code);
    assert.ok(result.output.endsWith(deltas + '\n'));
  };
  check(0, 'MISSING=0 EXTRA=0 CHANGED=0');
  pg(`DELETE FROM "ImportUndo" WHERE id='undo';`);
  check(1, 'MISSING=1 EXTRA=0 CHANGED=0');
  pg(`SET session_replication_role = replica;
    INSERT INTO "ImportUndo" (id, "ledgerId", "batchId", "groupId", "requestId", "actorId", "transactionIds")
      VALUES ('undo', 'l', 'b', 'g', 'r', 'u', ARRAY['secret-transaction-id']);`);
  // 還原穩定的備份原列，再分別植入各種修改。
  writeFileSync(path, run(['manifest', database], undefined, dbEnv).output);
  pg(`SET session_replication_role = replica;
    INSERT INTO "Transaction" (id, "ledgerId", "creatorId", type, amount, date, "updatedAt")
      VALUES ('extra', 'l', 'u', 'EXPENSE', 3, now(), now());`);
  check(1, 'MISSING=0 EXTRA=1 CHANGED=0');
  pg(`DELETE FROM "Transaction" WHERE id='extra';
    UPDATE "Transaction" SET amount=7 WHERE id='secret-transaction-id';`);
  check(1, 'MISSING=0 EXTRA=0 CHANGED=1');
  pg(`UPDATE "Transaction" SET amount=2 WHERE id='secret-transaction-id';
     UPDATE "ImportUndo" SET "transactionIds"=ARRAY['different'] WHERE id='undo';`);
  check(1, 'MISSING=0 EXTRA=0 CHANGED=1');
  writeFileSync(path, 'MANIFEST_1\n');
  assert.deepEqual(run(['compare', database, path], undefined, dbEnv), {
    code: 3,
    output: 'TOOL_ERROR\n',
  });
});
