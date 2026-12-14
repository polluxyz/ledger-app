// 用既有瀏覽器列印虛構 PDF，並生成圖片及匯出檔。
import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { documents } from './sources.fixture-spec.ts';

const output = new URL('./files/', import.meta.url);
const escape = (value) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;');

function html(document) {
  const sections = document.pages.map(
    (rows) => `<section>
      <h1>${escape(document.title)}</h1>
      <p>${escape(document.caption)}</p>
      <table>${rows
        .map((cells, index) => {
          const tag = index === 0 ? 'th' : 'td';
          return `<tr>${cells.map((cell) => `<${tag}>${escape(cell)}</${tag}>`).join('')}</tr>`;
        })
        .join('')}</table>
    </section>`,
  );
  return `<!doctype html><meta charset="utf-8"><style>
    @page { size: 840px 1152px; margin: 0 }
    * { box-sizing: border-box }
    body { margin: 0; background: #eef3f6; font: 15px Arial, sans-serif; color: #162638 }
    section { width: 840px; padding: 16px 24px 24px; background: white; break-after: page }
    section:last-child { break-after: auto }
    h1 { margin: 0; font-size: 23px; height: 38px }
    p { margin: 0; height: 42px }
    table { width: 100%; border-collapse: separate; border-spacing: 0 }
    th, td { height: 24px; padding: 0 6px; text-align: left; white-space: nowrap }
    th { background: #d9e9f3 }
    tr:nth-child(even) { background: #f2f6fa }
    body.photo { padding: 12px 0; background: #d5cfc5 }
    .photo section { transform: rotate(-1.4deg) scale(.96); filter: blur(.65px); background: #fff9e6 }
    .photo section::after { content: ''; position: absolute; inset: 0;
      background: linear-gradient(118deg, transparent 46%, #ffffffc0 54%, transparent 63%) }
    </style><body class="${document.photoEffect ? 'photo' : ''}">${sections.join('')}</body>`;
}

async function generateFixtures() {
  const requireWeb = createRequire(new URL('../../../../web/package.json', import.meta.url));
  const { chromium } = requireWeb('@playwright/test');
  const browser = await chromium.launch({
    channel: 'chrome',
    args: ['--disable-background-networking'],
  });
  try {
    await mkdir(output, { recursive: true });
    const page = await browser.newPage({ viewport: { width: 840, height: 320 } });
    await page.route('**/*', (route) => route.abort());
    for (const document of documents()) {
      const destination = new URL(document.file, output);
      const [header, ...rows] = document.pages[0];
      if (document.file.endsWith('.csv')) {
        const csv = (cell) => `"${cell.replaceAll('"', '""')}"`;
        await writeFile(
          destination,
          document.pages[0].map((row) => row.map(csv).join(',')).join('\n') + '\n',
        );
      } else if (document.file.endsWith('.json')) {
        const entries = rows.map((row) =>
          Object.fromEntries(header.map((field, index) => [field, row[index]])),
        );
        await writeFile(destination, JSON.stringify(entries, null, 2) + '\n');
      } else {
        await page.setContent(html(document));
        const path = fileURLToPath(destination);
        if (document.file.endsWith('.pdf')) {
          if (document.rasterPdf) {
            const scans = [];
            for (const section of await page.locator('section').all()) {
              const bytes = await section.screenshot({ type: 'jpeg', quality: 80 });
              scans.push(`<img src="data:image/jpeg;base64,${bytes.toString('base64')}">`);
            }
            await page.setContent(`<!doctype html><style>
            @page { size: 840px 1152px; margin: 0 }
            body { margin: 0 }
            img { display: block; break-after: page }
            img:last-child { break-after: auto }
            </style>${scans.join('')}`);
          }
          await page.pdf({ path, preferCSSPageSize: true, printBackground: true });
        } else if (document.clipLastRow) {
          const lastRow = await page.locator('tr').last().boundingBox();
          await page.screenshot({
            path,
            clip: { x: 0, y: 0, width: 840, height: lastRow.y + 12 },
          });
        } else {
          await page.screenshot({ path, fullPage: true });
        }
      }
    }
  } finally {
    await browser.close();
  }
}

if (import.meta.main) await generateFixtures();
