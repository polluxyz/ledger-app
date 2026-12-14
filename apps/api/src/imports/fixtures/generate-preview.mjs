// 生成 3 份獨立的虛構預覽樣本。直接執行才會寫檔。
import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { crc32, deflateSync } from 'node:zlib';

const output = new URL('./preview-files/', import.meta.url);

function hiddenTextPdf() {
  // 文字繪製模式 3 保留文字指令，但不填色或描邊。
  const stream =
    '0 0 1 rg 8 36 16 16 re f\n' +
    '0 g BT /F1 12 Tf 0 Tr 1 0 0 1 32 40 Tm (TOTAL 125.00) Tj ET\n' +
    'BT /F1 12 Tf 3 Tr 1 0 0 1 8 12 Tm (DEMO-PDF-HIDDEN) Tj ET\n';
  // 保留二進位資料流，讓 Git 不會轉換固定長度索引所用的換行。
  const compressed = deflateSync(Buffer.from(stream, 'ascii'), { level: 0 }).toString('latin1');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 144 64] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${compressed.length} /Filter /FlateDecode >>\nstream\n${compressed}\nendstream`,
  ];
  let pdf = '%PDF-1.4\n%\xe2\xe3\xcf\xd3\n';
  const offsets = objects.map((body, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
    return offset;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${offsets.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

function pngChunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const length = Buffer.alloc(4);
  const checksum = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  checksum.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, checksum]);
}

function transparentPng() {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(8, 0);
  header.writeUInt32BE(4, 4);
  header[8] = 8;
  header[9] = 6; // 每個像素包含紅、綠、藍及透明度。
  const opaqueBlue = [0, 0, 255, 255];
  const transparentMagenta = [255, 0, 255, 0];
  const halfRed = [255, 0, 0, 128];
  const row = [
    0,
    ...opaqueBlue,
    ...opaqueBlue,
    ...opaqueBlue,
    ...transparentMagenta,
    ...transparentMagenta,
    ...transparentMagenta,
    ...halfRed,
    ...halfRed,
  ];
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    pngChunk('IHDR', header),
    pngChunk('tEXt', Buffer.from('Comment\0DEMO-PNG-HIDDEN', 'ascii')),
    pngChunk('IDAT', deflateSync(Buffer.from([...row, ...row, ...row, ...row]))),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function jpegSegment(marker, data) {
  const header = Buffer.from([0xff, marker, 0, 0]);
  header.writeUInt16BE(data.length + 2, 2);
  return Buffer.concat([header, data]);
}

async function orientedJpeg() {
  const requireWeb = createRequire(new URL('../../../../web/package.json', import.meta.url));
  const { chromium } = requireWeb('@playwright/test');
  const browser = await chromium.launch({
    channel: 'chrome',
    args: ['--disable-background-networking'],
  });
  try {
    const page = await browser.newPage({ offline: true, viewport: { width: 64, height: 32 } });
    await page.route('**/*', (route) => route.abort());
    await page.setContent(`<!doctype html><style>body { margin: 0 }</style>
      <svg width="64" height="32">
        <rect width="32" height="16" fill="#ff0000"/>
        <rect x="32" width="32" height="16" fill="#00ff00"/>
        <rect y="16" width="32" height="16" fill="#0000ff"/>
        <rect x="32" y="16" width="32" height="16" fill="#ffff00"/>
      </svg>`);
    const jpeg = await page.screenshot({ type: 'jpeg', quality: 100 });
    // 大端序的 EXIF 資料表。唯一欄位為 Orientation = 6，表示順時針轉 90 度。
    const exif = Buffer.from(
      '4578696600004d4d002a00000008000101120003000000010006000000000000',
      'hex',
    );
    return Buffer.concat([
      jpeg.subarray(0, 2),
      jpegSegment(0xe1, exif),
      jpegSegment(0xfe, Buffer.from('DEMO-JPEG-HIDDEN', 'ascii')),
      jpeg.subarray(2),
    ]);
  } finally {
    await browser.close();
  }
}

async function generatePreviewFixtures() {
  const jpeg = await orientedJpeg();
  await mkdir(output, { recursive: true });
  await Promise.all([
    writeFile(new URL('hidden-text.pdf', output), hiddenTextPdf()),
    writeFile(new URL('transparent.png', output), transparentPng()),
    writeFile(new URL('orientation-6.jpg', output), jpeg),
  ]);
}

if (import.meta.main) await generatePreviewFixtures();
