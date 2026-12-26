/** 避免 Node 的除錯輸出記下匯入內容。 */
import { debuglog } from 'node:util';

export function hasUnsafeRecognizerDebug(): boolean {
  return ['stream', 'net', 'child_process'].some((category) => debuglog(category).enabled);
}
