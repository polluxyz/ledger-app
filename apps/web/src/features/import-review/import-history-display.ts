/** 組合匯入歷史的來源位置與交易路徑。 */
import type { SourceRow } from './import-accounting';

export const sourceTypes: Readonly<Record<string, string>> = {
  PDF: 'PDF',
  IMAGE: '圖片',
  CSV: 'CSV',
  JSON: 'JSON',
  XLSX: 'Excel',
};

export function transactionUrl(ledgerId: string, transactionId: string) {
  return `/transactions/${encodeURIComponent(transactionId)}?${new URLSearchParams({ ledger: ledgerId })}`;
}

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
