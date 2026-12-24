/** 顯示匯入紀錄的文件類型與來源位置。 */
import type { SourceRow } from './import-accounting';

export const sourceTypes: Readonly<Record<string, string>> = {
  PDF: 'PDF',
  IMAGE: '圖片',
  CSV: 'CSV',
  JSON: 'JSON',
  XLSX: 'Excel',
};

export function sourceLabel(source: SourceRow) {
  const positions = source.positions.map(({ page, row, sheet, sheetOrdinal, region }) =>
    [
      sheet ?? (sheetOrdinal === undefined ? undefined : `工作表 ${sheetOrdinal}`),
      page === undefined ? undefined : `第 ${page} 頁`,
      row === undefined ? undefined : `第 ${row} 列`,
      region ? `區域（${region.x}, ${region.y}，${region.width} × ${region.height}）` : undefined,
    ]
      .filter(Boolean)
      .join(' · '),
  );
  return `${sourceTypes[source.sourceType] ?? '文件'} · ${positions.filter(Boolean).join('、') || `來源列 ${source.ordinal}`}`;
}
