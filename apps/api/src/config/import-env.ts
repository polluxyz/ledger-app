/** 驗證匯入設定，設定錯誤時保留可供到期清理的磁碟設定。 */
import { isAbsolute, resolve } from 'node:path';
import { z } from 'zod';

const rootSchema = z
  .string()
  .refine((root) => isAbsolute(root) && !root.includes('\0'))
  .transform((root) => resolve(root));
const generationSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const enabledSchema = z.enum(['true', 'false']).default('false');
const dailyPageLimitSchema = z
  .string()
  .default('100')
  .pipe(
    z
      .string()
      .regex(/^[0-9]+$/)
      .transform(Number)
      .pipe(z.int().positive()),
  );
export const allowedUserIdsSchema = z
  .string()
  .default('')
  .transform((value) => (value.trim() ? value.split(',').map((id) => id.trim()) : []))
  .pipe(z.array(z.uuid()));

export interface ImportDiskSettings {
  root: string;
  generation: string;
}

export interface ImportSettings {
  disk?: ImportDiskSettings;
  invalid: boolean;
  enabled: boolean;
  allowedUserIds: string[];
  dailyPageLimit?: number;
  recognizerSocket?: string;
  recognizerSocketInvalid?: boolean;
}

export function readImportSettings(config: Record<string, unknown>): ImportSettings {
  const root = rootSchema.safeParse(config.IMPORT_STAGING_ROOT);
  const generation = generationSchema.safeParse(config.IMPORT_STAGING_GENERATION);
  const enabled = enabledSchema.safeParse(config.IMPORT_ENABLED);
  const allowed = allowedUserIdsSchema.safeParse(config.IMPORT_ALLOWED_USER_IDS);
  const dailyPageLimit = dailyPageLimitSchema.safeParse(config.IMPORT_DAILY_PAGE_LIMIT);
  const socket = config.IMPORT_RECOGNIZER_SOCKET;
  const socketConfigured = socket !== undefined && !(typeof socket === 'string' && !socket.trim());
  const recognizerSocket =
    typeof socket === 'string' &&
    isAbsolute(socket) &&
    !socket.includes('\0') &&
    !socket.includes('\n') &&
    !socket.includes('\r') &&
    Buffer.byteLength(socket) <= 107
      ? socket
      : undefined;
  const disk =
    root.success && generation.success
      ? { root: root.data, generation: generation.data }
      : undefined;
  const expectsDisk =
    enabled.data === 'true' ||
    [config.IMPORT_STAGING_ROOT, config.IMPORT_STAGING_GENERATION].some(
      (value) => value !== undefined && value !== '',
    );
  const invalid =
    !enabled.success || !allowed.success || !dailyPageLimit.success || (expectsDisk && !disk);
  return {
    disk,
    invalid,
    enabled: !invalid && enabled.data === 'true',
    allowedUserIds: allowed.data?.map((id) => id.toLowerCase()) ?? [],
    dailyPageLimit: dailyPageLimit.data,
    recognizerSocket,
    recognizerSocketInvalid: socketConfigured && !recognizerSocket,
  };
}
