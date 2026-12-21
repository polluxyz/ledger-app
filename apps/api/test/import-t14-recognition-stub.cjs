/** 本機子程序。以虛構原始列模擬結構化回覆，不從圖片取值。 */
const { documents } = require('../src/imports/fixtures/sources.fixture-spec.ts');

function signedMinor(text) {
  if (!text) return null;
  const [, whole, fraction = ''] = /^(-?\d+)(?:\.(\d{1,2}))?$/.exec(text.replaceAll(',', ''));
  return Number(BigInt(whole + fraction.padEnd(2, '0')));
}

function recognize(pages) {
  // 銀行原生版與掃描版共用虛構原始列。替身只根據本次頁碼選擇資料。
  const bank = pages.length === 2 && pages[0].page === 1 && pages[1].page === 2;
  const source = documents().find(
    ({ file }) => file === (bank ? 'historical-bank.pdf' : 'historical-card.pdf'),
  );
  return pages.map(({ page }) => ({
    page,
    rows: source.pages[page - 1].flatMap((cells, index) => {
      const [ref, date, , , deposit, withdrawal] = cells;
      const tail = ref === 'B06+';
      if (index === 0 || (!date && !tail)) return [];
      const amountMinor = signedMinor(bank ? (withdrawal ? `-${withdrawal}` : deposit) : cells[5]);
      const row = index + 1;
      return [
        {
          ref,
          page,
          row,
          date: date || null,
          rawDescription: cells[bank ? 2 : 3],
          currency: cells[bank ? 3 : 4],
          amountMinor,
          direction:
            amountMinor === null ? null : amountMinor < 0 ? 'OUT' : amountMinor > 0 ? 'IN' : 'ZERO',
          positions: [{ page, row }],
          continuation: ref === 'B06' ? 'HEAD' : tail ? 'TAIL' : null,
        },
      ];
    }),
  }));
}

/** 只收一行使用者訊息。每張圖必須跟在自己的原頁碼之後。 */
function readPages(input) {
  const [line, trailing, ...rest] = input.split('\n');
  if (trailing !== '' || rest.length !== 0) return;
  const { type, message } = JSON.parse(line);
  const { role, content } = message ?? {};
  if (
    type !== 'user' ||
    role !== 'user' ||
    !Array.isArray(content) ||
    content.length < 3 ||
    content.length % 2 !== 1
  )
    return;
  const prompt = content.at(-1);
  if (prompt?.type !== 'text' || typeof prompt.text !== 'string' || !prompt.text.trim()) return;

  const pages = [];
  for (let index = 0; index < content.length - 1; index += 2) {
    const label = content[index];
    const image = content[index + 1];
    const match =
      label?.type === 'text' && typeof label.text === 'string'
        ? /^原頁碼 ([1-9]\d*)$/.exec(label.text)
        : null;
    if (!match || image?.type !== 'image') return;
    const { type: encoding, media_type: mediaType, data } = image.source ?? {};
    if (
      encoding !== 'base64' ||
      mediaType !== 'image/png' ||
      typeof data !== 'string' ||
      !data.startsWith('iVBORw0KGgo')
    )
      return;
    const page = Number(match[1]);
    const previous = pages.at(-1);
    if (page > 33 || (previous && page !== previous.page + 1)) return;
    pages.push({ page });
  }
  return pages;
}

async function main() {
  const [fault, ...args] = process.argv.slice(2);
  if (fault === 'exit') return 9;
  const schema = args[args.indexOf('--json-schema') + 1];
  if (
    !JSON.parse(schema).properties.pages ||
    args[args.indexOf('--effort') + 1] !== 'medium' ||
    args[args.indexOf('--tools') + 1] !== '' ||
    !args.includes('-p') ||
    args[args.indexOf('--input-format') + 1] !== 'stream-json' ||
    process.env.CLAUDE_CODE_EFFORT_LEVEL !== 'medium' ||
    process.env.CLAUDE_CODE_MAX_RETRIES !== '0' ||
    process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC !== '1' ||
    process.env.DISABLE_AUTOUPDATER !== '1' ||
    process.env.CLAUDE_CODE_SKIP_PROMPT_HISTORY !== '1'
  )
    return 2;

  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const pages = readPages(Buffer.concat(chunks).toString('utf8'));
  if (!pages) return 2;
  if (fault === 'timeout') {
    setInterval(() => undefined, 60_000);
    return 0;
  }
  if (fault === 'malformed') {
    console.log('{');
    return 0;
  }

  const structured = { pages: recognize(pages) };
  if (fault === 'schema') structured.pages[0].rows[0].amountMinor = 'bad';
  if (fault === 'wrong-row') structured.pages[0].rows[0].row++;

  const result = { type: 'result', subtype: 'success', is_error: false };
  if (fault === 'text') result.result = JSON.stringify(structured);
  else result.structured_output = structured;
  if (fault !== 'no-telemetry') {
    result.effort = process.env.CLAUDE_CODE_EFFORT_LEVEL;
    result.memory_peak_kib = process.resourceUsage().maxRSS;
    result.usage = { input_tokens: 0, output_tokens: 0 };
  }
  console.log(JSON.stringify(result));
  return 0;
}

if (require.main === module) {
  void main().then(
    (code) => {
      process.exitCode = code;
    },
    () => {
      process.exitCode = 2;
    },
  );
}

module.exports = { recognize };
