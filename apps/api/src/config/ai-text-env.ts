/** 文字解析的設定錯誤只停用此功能。 */
import { isAbsolute } from 'node:path';
import { allowedUserIdsSchema } from './import-env';

export interface AiTextSettings {
  connection: { socket: string } | { executable: string };
  allowedUserIds: string[];
}

export function readAiTextSettings(config: Record<string, unknown>): AiTextSettings | null {
  const socket = readPath(config.AI_TEXT_SOCKET);
  const executable = readPath(config.AI_TEXT_DEV_CLI);
  const allowed = allowedUserIdsSchema.safeParse(config.AI_TEXT_ALLOWED_USER_IDS);
  if (socket === null || executable === null || Boolean(socket) === Boolean(executable))
    return null;
  if (!allowed.success || allowed.data.length === 0) return null;
  const allowedUserIds = allowed.data.map((id) => id.toLowerCase());
  if (socket && validSocket(socket)) return { connection: { socket }, allowedUserIds };
  if (executable && config.NODE_ENV !== 'production') {
    return { connection: { executable }, allowedUserIds };
  }
  return null;
}

function validSocket(path: string): boolean {
  if (process.platform === 'win32')
    return /^\\\\\.\\pipe\\[^\\/]+$/i.test(path) && path.length <= 256;
  // 不讓 libuv 截短連線檔路徑。Linux 的 sockaddr_un 留 107 位元組給路徑。
  return Buffer.byteLength(path) <= (process.platform === 'linux' ? 107 : 103);
}

/** undefined 表示空白，null 表示有值但不能用。 */
function readPath(value: unknown): string | null | undefined {
  if (value === undefined || (typeof value === 'string' && value.trim() === '')) return undefined;
  if (
    typeof value !== 'string' ||
    value.trim() !== value ||
    [...value].some((character) => character.charCodeAt(0) < 32)
  )
    return null;
  if (process.platform === 'win32') {
    // Windows 的單個開頭斜線依賴目前磁碟機，不能當成完整路徑。
    return /^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/.test(value) ? value : null;
  }
  return isAbsolute(value) ? value : null;
}
