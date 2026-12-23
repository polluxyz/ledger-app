// 離線還原驗收的指令入口。結果只含固定代號、計數與摘要。
import { resolve } from 'node:path';
import { compare, manifest, scanDatabase } from './database.mjs';
import { fingerprint, Input, loadMarkers } from './markers.mjs';
import { scanPath, scanStream, unproven } from './sources.mjs';

function write(line) {
  return new Promise((accept, reject) => {
    process.stdout.write(line + '\n', (error) => (error ? reject(error) : accept()));
  });
}

async function report(code, line) {
  await write(line);
  return code;
}

async function scan(command, targets, expected) {
  const input = new Input(process.stdin);
  const markers = await loadMarkers(input);
  if (!markers) return report(3, 'INVALID_SELF_CHECK');
  const stats = { scanned: 0, matches: 0, unproven: 0, reasons: {} };
  if (command === 'scan' && targets.length === 1 && targets[0] === '-') {
    try {
      const size = await scanStream(input.rest(), markers, stats, undefined, undefined, expected);
      if (!size) unproven(stats, 'EMPTY_TARGET');
    } catch {
      unproven(stats, 'READ_FAILED');
    }
  } else {
    if (await input.bytes(1)) throw new Error();
    if (command === 'scan-db') await scanDatabase(targets[0], markers, stats);
    else for (const path of targets) await scanPath(resolve(path), markers, stats);
  }
  const code = stats.unproven ? 'UNPROVEN' : stats.matches ? 'RESIDUE' : 'PASS';
  const reasons = Object.entries(stats.reasons)
    .sort()
    .map(([reason, count]) => ` ${reason}=${count}`)
    .join('');
  return report(
    stats.unproven ? 2 : stats.matches ? 1 : 0,
    `${code} SCANNED=${stats.scanned} MATCHES=${stats.matches} UNPROVEN=${stats.unproven}${reasons}`,
  );
}

async function main([command, ...args]) {
  if (command === 'fingerprint' && args.length >= 3 && args.length % 2 === 1) {
    const [control, ...options] = args;
    const inputs = [];
    for (let index = 0; index < options.length; index += 2) {
      const [kind, path] = options.slice(index, index + 2);
      if (!['--file', '--text'].includes(kind) || !path) throw new Error();
      inputs.push([kind, path]);
    }
    return fingerprint(control, inputs, write);
  }
  if (command === 'scan' && args.length === 3 && args[0] === '-' && args[1] === '--expect-bytes') {
    const size = Number(args[2]);
    if (!/^\d+$/.test(args[2]) || !Number.isSafeInteger(size)) throw new Error();
    return scan(command, ['-'], size);
  }
  if (
    (command === 'scan' && args.length && (!args.includes('-') || args.length === 1)) ||
    (command === 'scan-db' && args.length === 1 && args[0])
  )
    return scan(command, args);
  if (command === 'manifest' && args.length === 1 && args[0]) {
    await manifest(args[0], write);
    return 0;
  }
  if (command === 'compare' && args.length === 2 && args.every(Boolean)) {
    const { missing, extra, changed, rows } = await compare(args[0], args[1]);
    const different = missing + extra + changed > 0;
    return report(
      Number(different),
      `${different ? 'DIFFERENCE' : 'PASS'} ROWS=${rows} MISSING=${missing} EXTRA=${extra} CHANGED=${changed}`,
    );
  }
  throw new Error();
}

process.stdout.on('error', () => {
  process.exitCode = 3;
});
try {
  process.exitCode = await main(process.argv.slice(2));
} catch {
  process.exitCode = 3;
  await write('TOOL_ERROR').catch(() => {});
}
