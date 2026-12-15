/** 產生有明確頁序與交叉參照表的小型 PDF。 */
export function makePdf(
  pages: readonly { box?: string; extra?: string; paint?: string }[],
  action = '',
  trailer = '',
  extraObjects: readonly string[] = [],
): Buffer {
  const objects = [
    `<< /Type /Catalog /Pages 2 0 R ${action} >>`,
    `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${3 + i * 2} 0 R`).join(' ')}] >>`,
  ];
  for (const { box = '0 0 20 20', extra = '', paint = '1 0 0 rg 0 0 10 10 re f' } of pages) {
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [${box}] /Contents ${objects.length + 2} 0 R ${extra} >>`,
      `<< /Length ${paint.length} >>\nstream\n${paint}\nendstream`,
    );
  }
  objects.push(...extraObjects);
  let pdf = '%PDF-1.7\n';
  const offsets = objects.map((object, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R ${trailer} >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf);
}
