import { validateEnv } from './env.validation';
import { Logger } from '@nestjs/common';
import { resolve } from 'node:path';

/**
 * 環境變數 schema 的單元測試。
 *
 * 重點全部放在 `CORS_ORIGIN`——它是一條安全邊界（決定哪些網頁可以打這個 API），
 * 而 2g 讓它從「一個字串」變成「逗號分隔的清單」。這個改動最可能出的錯是
 * **不小心放寬了比對**：把整串當成一個來源、沒有去掉空白、或空字串被當成有效來源。
 * 下面每一條都在釘那件事。
 */
describe('validateEnv', () => {
  const base = {
    DATABASE_URL: 'postgresql://user:pass@localhost:5432/db',
    JWT_SECRET: 'a'.repeat(32),
  };

  it.each([undefined, '', '   ', 'private/relative.sock', '/private\0socket'])(
    '只停用辨識，並且只為無效的連線檔記錄固定碼 (%j)',
    (socket) => {
      const warn = jest.spyOn(Logger, 'warn').mockImplementation(() => undefined);
      try {
        const env = validateEnv({
          ...base,
          IMPORT_ENABLED: 'true',
          IMPORT_STAGING_ROOT: process.cwd(),
          IMPORT_STAGING_GENERATION: 'example',
          IMPORT_RECOGNIZER_SOCKET: socket,
        });
        expect(env.importSettings).toMatchObject({ enabled: true, invalid: false });
        expect(env.importSettings.recognizerSocket).toBeUndefined();
        const calls = socket?.trim() ? [['IMPORT_RECOGNIZER_CONFIG_INVALID']] : [];
        expect(warn.mock.calls).toEqual(calls);
      } finally {
        warn.mockRestore();
      }
    },
  );

  it('保留絕對路徑供正式辨識連線使用', () => {
    const socket = resolve('recognizer.sock');
    expect(validateEnv({ ...base, IMPORT_RECOGNIZER_SOCKET: socket }).importSettings).toMatchObject(
      { recognizerSocket: socket },
    );
  });

  it.each([undefined, '', 'a', 'a'.repeat(31)])(
    'rejects a JWT secret shorter than 32 characters (%s)',
    (secret) => {
      expect(() => validateEnv({ ...base, JWT_SECRET: secret })).toThrow('JWT_SECRET');
    },
  );

  it.each([32, 64])('accepts a JWT secret of %i characters', (length) => {
    expect(validateEnv({ ...base, JWT_SECRET: 'a'.repeat(length) }).JWT_SECRET).toHaveLength(
      length,
    );
  });

  it.each([
    ['AI_PARSE_DAILY_LIMIT_PER_USER', 50, 10000, 0],
    ['AI_DAILY_LIMIT_GLOBAL', 500, 1000000, 0],
    ['AI_PARSE_MAX_OUTPUT_TOKENS', 4096, 32768, 256],
  ] as const)('SC-P23.4: validates %s boundaries and blank defaults', (key, fallback, max, min) => {
    for (const blank of [undefined, '', '  ']) {
      expect(validateEnv({ ...base, [key]: blank })[key]).toBe(fallback);
    }
    for (const value of ['-1', '1.5', 'abc', String(max + 1)]) {
      expect(() => validateEnv({ ...base, [key]: value })).toThrow(key);
    }
    expect(validateEnv({ ...base, [key]: String(min) })[key]).toBe(min);
    expect(validateEnv({ ...base, [key]: String(max) })[key]).toBe(max);
    // 下限的前一個值（輸出上限是 255）要被拒絕，下限寫錯成 1 也會變紅。
    expect(() => validateEnv({ ...base, [key]: String(min - 1) })).toThrow(key);
    if (min > 0) expect(() => validateEnv({ ...base, [key]: '0' })).toThrow(key);
  });

  // 沒設或留空都要落回只聽本機；預設值被改成空字串或 0.0.0.0，API 就會對整個區網開放。
  it('listens on this machine only unless HOST is set explicitly', () => {
    for (const blank of [undefined, '', '  ']) {
      expect(validateEnv({ ...base, HOST: blank }).HOST).toBe('localhost');
    }
    expect(validateEnv({ ...base, HOST: '0.0.0.0' }).HOST).toBe('0.0.0.0');
  });

  it('disables AI when the provider is missing or blank', () => {
    for (const LLM_PROVIDER of [undefined, '', '  ']) {
      expect(validateEnv({ ...base, LLM_PROVIDER }).LLM_PROVIDER).toBeNull();
    }
    expect(validateEnv(base).GLM_BASE_URL).toBe('https://api.z.ai/api/paas/v4');
    expect(validateEnv({ ...base, LLM_PROVIDER: 'fake' }).LLM_PROVIDER).toBe('fake');
  });

  it('allows missing or blank GLM credentials at startup', () => {
    expect(validateEnv({ ...base, LLM_PROVIDER: 'glm' }).LLM_PROVIDER).toBe('glm');
    expect(
      validateEnv({ ...base, LLM_PROVIDER: 'glm', GLM_API_KEY: '', GLM_MODEL: '' }).GLM_API_KEY,
    ).toBe('');
  });

  it('treats a missing or blank reasoning effort as unset and rejects unknown values', () => {
    expect(validateEnv(base).GLM_REASONING_EFFORT).toBeUndefined();
    expect(validateEnv({ ...base, GLM_REASONING_EFFORT: '  ' }).GLM_REASONING_EFFORT).toBe(
      undefined,
    );
    expect(validateEnv({ ...base, GLM_REASONING_EFFORT: 'low' }).GLM_REASONING_EFFORT).toBe('low');
    expect(() => validateEnv({ ...base, GLM_REASONING_EFFORT: 'minimal' })).toThrow(
      /GLM_REASONING_EFFORT/,
    );
  });

  it('rejects unknown providers instead of silently selecting fake', () => {
    expect(() => validateEnv({ ...base, LLM_PROVIDER: 'unknown' })).toThrow(/LLM_PROVIDER/);
  });

  it('SC-P41.1: accepts vertex-anthropic without requiring credentials at startup', () => {
    expect(validateEnv({ ...base, LLM_PROVIDER: 'vertex-anthropic' })).toMatchObject({
      LLM_PROVIDER: 'vertex-anthropic',
      VERTEX_LOCATION: 'global',
    });
    expect(() => validateEnv({ ...base, LLM_PROVIDER: 'anthropic' })).toThrow('LLM_PROVIDER');
    expect(validateEnv(base).LLM_PROVIDER).toBeNull();
  });

  it('SC-P33: accepts Vertex, defaults global, and retains the explicit credential path', () => {
    expect(
      validateEnv({
        ...base,
        LLM_PROVIDER: 'vertex',
        GOOGLE_APPLICATION_CREDENTIALS: '/outside/test.json',
      }),
    ).toMatchObject({
      LLM_PROVIDER: 'vertex',
      VERTEX_LOCATION: 'global',
      GOOGLE_APPLICATION_CREDENTIALS: '/outside/test.json',
    });
  });

  it.each(['/', '?', '@', '.', 'A', ' '])(
    'SC-P33: rejects unsafe project and location characters %s',
    (character) => {
      for (const key of ['VERTEX_PROJECT_ID', 'VERTEX_LOCATION']) {
        expect(() => validateEnv({ ...base, [key]: `test${character}project` })).toThrow(key);
      }
    },
  );

  it('SC-P33: validates project boundaries and treats blank Vertex values as unset', () => {
    for (const project of ['a12345', 'a' + '1'.repeat(29)]) {
      expect(validateEnv({ ...base, VERTEX_PROJECT_ID: project }).VERTEX_PROJECT_ID).toBe(project);
    }
    for (const project of ['a1234', 'a' + '1'.repeat(30), '1abcde', 'abcde-']) {
      expect(() => validateEnv({ ...base, VERTEX_PROJECT_ID: project })).toThrow(
        'VERTEX_PROJECT_ID',
      );
    }
    for (const blank of ['', '  ']) {
      const env = validateEnv({
        ...base,
        VERTEX_PROJECT_ID: blank,
        VERTEX_LOCATION: blank,
        VERTEX_MODEL: blank,
        GOOGLE_APPLICATION_CREDENTIALS: blank,
      });
      expect(env.VERTEX_LOCATION).toBe('global');
      expect(env.VERTEX_PROJECT_ID).toBeUndefined();
      expect(env.VERTEX_MODEL).toBeUndefined();
      expect(env.GOOGLE_APPLICATION_CREDENTIALS).toBeUndefined();
    }
  });

  it('keeps a single origin as a one-item list', () => {
    const env = validateEnv({ ...base, CORS_ORIGIN: 'https://app.example.com' });

    // `main.ts` 一律拿到陣列，不必在那裡再判斷一次形狀。
    expect(env.CORS_ORIGIN).toEqual(['https://app.example.com']);
  });

  it('splits a comma-separated list and trims each entry', () => {
    const env = validateEnv({
      ...base,
      CORS_ORIGIN: 'https://app.example.com, https://staging.example.com',
    });

    // 沒有 trim 的話，第二筆會帶著開頭空白，永遠比對不到——而且不會有任何錯誤訊息。
    expect(env.CORS_ORIGIN).toEqual(['https://app.example.com', 'https://staging.example.com']);
  });

  it('drops empty entries from a sloppy list', () => {
    const env = validateEnv({ ...base, CORS_ORIGIN: 'https://app.example.com,,  ,' });

    // 空字串若留下來就是一筆永遠比對不到的垃圾，但更糟的是它讓清單長度誤導人。
    expect(env.CORS_ORIGIN).toEqual(['https://app.example.com']);
  });

  it('rejects a value that contains no usable origin', () => {
    expect(() => validateEnv({ ...base, CORS_ORIGIN: ' , , ' })).toThrow(/CORS_ORIGIN/);
  });

  it('falls back to the Vite dev server when unset', () => {
    const env = validateEnv({ ...base });

    expect(env.CORS_ORIGIN).toEqual(['http://localhost:5173']);
  });

  it('匯入頁數上限預設 100 並接受正整數', () => {
    expect(validateEnv(base).importSettings.dailyPageLimit).toBe(100);
    expect(
      validateEnv({ ...base, IMPORT_DAILY_PAGE_LIMIT: '37' }).importSettings.dailyPageLimit,
    ).toBe(37);
  });

  it.each(['', '0', '-1', '1.5', '1e2', '1x', '9007199254740992'])(
    '匯入頁數上限 %j 無效時只停用匯入',
    (value) => {
      const env = validateEnv({
        ...base,
        IMPORT_ENABLED: 'true',
        IMPORT_STAGING_ROOT: process.cwd(),
        IMPORT_STAGING_GENERATION: 'example',
        IMPORT_DAILY_PAGE_LIMIT: value,
      });
      expect(env.importSettings).toMatchObject({ enabled: false, invalid: true });
      expect(env.importSettings.disk).toBeDefined();
    },
  );
});
