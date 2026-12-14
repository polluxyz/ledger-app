// 讀取 3 份固定樣本的欄位，確認輸入具備後續預覽測試所需的內容。
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { crc32, inflateSync } from 'node:zlib';
import { previewAnswers } from './preview-answers.fixture-spec';

function file(name: string): Buffer {
  return readFileSync(join(__dirname, 'preview-files', name));
}

// 各案例只查已知欄位與未繪製的內容。實際預覽輸出另由解碼流程驗證。
describe('人工預覽虛構樣本', () => {
  it('PDF 的頁面含可見金額、藍色方塊及不繪製的文字', () => {
    const answer = previewAnswers.pdf;
    const pdf = file(answer.file).toString('latin1');
    expect(pdf).toMatch(/^%PDF-1\.4\n/);
    expect(pdf).toContain(`/Count ${answer.pages} >>`);
    expect(pdf).toContain(`/MediaBox [0 0 ${answer.size.join(' ')}]`);
    expect(pdf).toContain('/Contents 5 0 R');
    const stream = pdf.match(
      /5 0 obj\n<< \/Length (\d+) \/Filter \/FlateDecode >>\nstream\n([\s\S]+?)\nendstream/,
    );
    expect(stream?.[2]).toHaveLength(Number(stream?.[1]));
    const operators = inflateSync(Buffer.from(stream?.[2] ?? '', 'latin1')).toString('ascii');
    expect(operators).toContain('0 0 1 rg 8 36 16 16 re f');
    expect(operators).toContain(`0 Tr 1 0 0 1 32 40 Tm (${answer.visibleText}) Tj`);
    expect(operators).toContain(`3 Tr 1 0 0 1 8 12 Tm (${answer.hiddenText}) Tj`);
    const xref = /xref\n0 6\n0000000000 65535 f \n((?:\d{10} 00000 n \n){5})/.exec(pdf);
    expect(xref?.index).toBe(Number(/startxref\n(\d+)/.exec(pdf)?.[1]));
    const entries = xref?.[1]?.trimEnd().split('\n') ?? [];
    expect(entries).toHaveLength(5);
    entries.forEach((entry, index) => {
      expect(pdf.slice(Number(entry.slice(0, 10)))).toMatch(new RegExp(`^${index + 1} 0 obj\n`));
    });
  });

  it('PNG 含文字區塊、完全透明的洋紅色與半透明的紅色', () => {
    const answer = previewAnswers.png;
    const png = file(answer.file);
    expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
    let offset = 8;
    const chunks = new Map<string, Buffer>();
    for (const type of ['IHDR', 'tEXt', 'IDAT', 'IEND']) {
      const end = offset + 8 + png.readUInt32BE(offset);
      expect(png.toString('ascii', offset + 4, offset + 8)).toBe(type);
      expect(png.readUInt32BE(end)).toBe(crc32(png.subarray(offset + 4, end)));
      chunks.set(type, png.subarray(offset + 8, end));
      offset = end + 4;
    }
    expect(offset).toBe(png.length);
    const [width, height] = answer.size;
    const header = chunks.get('IHDR')!;
    expect([header.readUInt32BE(0), header.readUInt32BE(4)]).toEqual(answer.size);
    expect([...header.subarray(8)]).toEqual([8, 6, 0, 0, 0]);
    expect(chunks.get('tEXt')?.toString('ascii')).toBe(`Comment\0${answer.hiddenText}`);
    expect(chunks.get('IEND')).toHaveLength(0);

    const pixels = inflateSync(chunks.get('IDAT')!);
    const stride = 1 + width * 4;
    expect(pixels).toHaveLength(height * stride);
    const { x, y, width: hiddenWidth, height: hiddenHeight, rgba } = answer.hiddenPixels;
    expect(y).toBe(0);
    expect(hiddenHeight).toBe(height);
    for (let row = 0; row < height; row++) {
      const start = row * stride;
      // 驗證每列都未套用像素預測，可直接讀取原始色值。
      expect(pixels[start]).toBe(0);
      const colors = Array.from({ length: width }, (_, column) => {
        const position = start + 1 + column * 4;
        return [...pixels.subarray(position, position + 4)];
      });
      expect(colors.slice(0, x)).toEqual(Array(x).fill([0, 0, 255, 255]));
      expect(colors.slice(x, x + hiddenWidth)).toEqual(Array(hiddenWidth).fill(rgba));
      expect(colors.slice(x + hiddenWidth)).toEqual(Array(2).fill([255, 0, 0, 128]));
    }
  });

  it('JPEG 含方向 6、註解及轉正前的寬高', () => {
    const answer = previewAnswers.jpeg;
    const jpeg = file(answer.file);
    expect(jpeg.readUInt16BE(0)).toBe(0xffd8);
    expect(jpeg.readUInt16BE(jpeg.length - 2)).toBe(0xffd9);
    let offset = 2;
    const segments = new Map<number, Buffer>();
    // 只讀影像掃描前的標頭，略過壓縮像素。
    while (offset < jpeg.length && jpeg.readUInt16BE(offset) !== 0xffda) {
      expect(jpeg[offset]).toBe(0xff);
      const length = jpeg.readUInt16BE(offset + 2);
      expect(length).toBeGreaterThanOrEqual(2);
      const end = offset + 2 + length;
      segments.set(jpeg.readUInt8(offset + 1), jpeg.subarray(offset + 4, end));
      offset = end;
    }
    expect(jpeg.readUInt16BE(offset)).toBe(0xffda);
    const exif = segments.get(0xe1)!;
    expect(exif.subarray(0, 6).toString('ascii')).toBe('Exif\0\0');
    expect(exif.subarray(6, 14).toString('hex')).toBe('4d4d002a00000008');
    expect(exif.readUInt16BE(14)).toBe(1);
    expect(exif.readUInt16BE(16)).toBe(0x0112);
    expect(exif.readUInt16BE(18)).toBe(3);
    expect(exif.readUInt32BE(20)).toBe(1);
    expect(exif.readUInt16BE(24)).toBe(answer.orientation);
    expect(segments.get(0xfe)?.toString('ascii')).toBe(answer.hiddenText);
    const frame = segments.get(0xc0)!;
    expect([frame.readUInt16BE(3), frame.readUInt16BE(1)]).toEqual(answer.encodedSize);
    expect([frame.readUInt16BE(1), frame.readUInt16BE(3)]).toEqual(answer.size);
  });

  it('匯入預覽產生器時不重建檔案', () => {
    const generator = pathToFileURL(join(__dirname, 'generate-preview.mjs')).href;
    const output = execFileSync(process.execPath, [
      '--permission',
      '--allow-fs-read=*',
      '--input-type=module',
      '-e',
      `await import(${JSON.stringify(generator)}); console.log('載入完成');`,
    ]);
    expect(output.toString().trim()).toBe('載入完成');
  });
});
