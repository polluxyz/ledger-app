/** 只從服務管理程式提供的目錄讀取訂閱憑證。 */
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

export const recognizerCredentialName = 'claude-oauth-token';

export function hasRecognizerProviderOverride(env: NodeJS.ProcessEnv): boolean {
  return Object.entries(env).some(
    ([key, value]) =>
      Boolean(value) &&
      (/(?:^|_)API_KEY(?:_FD)?$/i.test(key) ||
        /^(?:ANTHROPIC_(?:AUTH_TOKEN|BASE_URL|CUSTOM_HEADERS)|CLAUDE_CODE_(?:OAUTH_TOKEN(?:_FD)?|USE_[A-Z_]+)|AWS_BEARER_TOKEN_BEDROCK|ANTHROPIC_(?:BEDROCK|VERTEX|FOUNDRY)_.+)$/i.test(
          key,
        )),
  );
}

export async function readRecognizerCredential(
  directory: string | undefined,
): Promise<string | undefined> {
  if (!directory || !isAbsolute(directory)) return undefined;
  try {
    const file = await open(
      join(directory, recognizerCredentialName),
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    try {
      const stat = await file.stat();
      if (!stat.isFile() || (process.platform !== 'win32' && (stat.mode & 0o077) !== 0))
        return undefined;
      const buffer = Buffer.alloc(4_097);
      const { bytesRead } = await file.read(buffer);
      if (bytesRead !== stat.size || bytesRead >= buffer.length) return undefined;
      const token = new TextDecoder('utf-8', { fatal: true })
        .decode(buffer.subarray(0, bytesRead))
        .trim();
      return token && !/\s|\0/.test(token) ? token : undefined;
    } finally {
      await file.close();
    }
  } catch {
    return undefined;
  }
}
