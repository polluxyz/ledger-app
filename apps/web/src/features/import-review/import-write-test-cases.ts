/** 寫入失敗驗收的虛構回應與 HTTP 請求紀錄。 */
export const writeFailures = [
  { failure: '批次 404', status: 404, errorCode: 'NOT_FOUND' },
  { failure: '文件 404', status: 404, errorCode: 'NOT_FOUND' },
  { failure: '410', status: 410, errorCode: 'NOT_FOUND' },
  { failure: '409 快照', status: 409, errorCode: 'IMPORT_SNAPSHOT_CHANGED' },
  { failure: '409 版本', status: 409, errorCode: 'IMPORT_VERSION_CONFLICT' },
  { failure: '503', status: 503, errorCode: 'INTERNAL_ERROR' },
] as const;

export function importRequestTrace(url: string, init: RequestInit) {
  const { pathname } = new URL(url);
  const path = pathname.split('/');
  return {
    method: init.method ?? 'GET',
    path: pathname,
    batchId: path[path.indexOf('import-batches') + 1] ?? '',
    key: new Headers(init.headers).get('Idempotency-Key'),
  };
}
