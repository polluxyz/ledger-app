/** 走實際合送服務，以本機替身驗證停送、計分與清理。 */
import { Socket } from 'node:net';
import {
  createStandInTransport,
  printRecognitionTrial,
  RecognitionCallLimit,
  recognitionArguments,
  runRecognitionCli,
  runRecognitionTrial,
  type RecognitionLaunch,
  type RecognitionTransport,
  type TrialReport,
} from './import-t14-recognition';

jest.setTimeout(90_000);

const minute = 60_000;
const clock = () => Date.UTC(2026, 11, 21);
const pageGroups = [[1, 2], [1, 2], [1], [2, 3], [4, 5, 6, 7]];
const sampleOrder = ['BANK_PDF', 'BANK_SCAN_PDF', 'CARD_PDF', 'CARD_PDF', 'CARD_PDF'];
const standIn = createStandInTransport();

function assertClean(report: TrialReport): void {
  expect(report.residue).toEqual({ approvals: 0, previews: 0, outgoing: 0, transfers: 0 });
}

function format(report: TrialReport): string {
  const lines: string[] = [];
  printRecognitionTrial(report, (line) => lines.push(line));
  return lines.join('\n');
}

/** 測試在本機替身啟動時暫停第一輪，讓第二輪檢查鎖。 */
function pausePoint(): { promise: Promise<void>; release: () => void } {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

// 確認每次都走同一個有頁數限制的服務，且回覆不會回填下一次請求。
describe('T14i 離線試跑', () => {
  it('依序合送 5 次，且只交付本次核可的圖片與固定提示', async () => {
    const network = jest.spyOn(Socket.prototype, 'connect').mockImplementation(() => {
      throw new Error('UNEXPECTED_NETWORK');
    });
    const fetch = jest
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('UNEXPECTED_NETWORK'));
    const launches: RecognitionLaunch[] = [];
    const credentialExpiry = jest.fn(() => clock() + 30 * minute);
    const transport: RecognitionTransport = async (launch) => {
      launches.push(launch);
      return (launches.length === 1 ? createStandInTransport({ fault: 'no-telemetry' }) : standIn)(
        launch,
      );
    };
    let report: TrialReport;
    try {
      report = await runRecognitionTrial({ transport, clock, credentialExpiry });
      expect(network).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      network.mockRestore();
      fetch.mockRestore();
    }

    expect(report.status).toBe('OK');
    expect(report.reviewed).toEqual({ BANK_PDF: 2, BANK_SCAN_PDF: 2, CARD_PDF: 33 });
    expect(launches).toHaveLength(5);
    expect(credentialExpiry).toHaveBeenCalledTimes(5);
    expect(report.calls.map(({ pages }) => pages)).toEqual(pageGroups);
    expect(report.calls.map(({ sample }) => sample)).toEqual(sampleOrder);
    expect(report.calls.map(({ score }) => score?.fields.merchant.correct)).toEqual([
      11, 11, 40, 120, 280,
    ]);
    expect(report.calls[4]!.score?.cardBoundaries.correct).toBe(6);
    expect(report.calls[0]).toMatchObject({ effort: null, peakKiB: null, usage: null });
    expect(report.calls[1]).toMatchObject({
      effort: 'medium',
      usage: { input_tokens: 0, output_tokens: 0 },
    });
    expect(report.calls[1]!.peakKiB).toBeGreaterThan(0);

    for (const [index, launch] of launches.entries()) {
      const argv = launch.args;
      expect(argv).toEqual(recognitionArguments());
      expect(argv[argv.indexOf('--effort') + 1]).toBe('medium');
      expect(argv[argv.indexOf('--model') + 1]).toBe('sonnet');
      const schema: unknown = JSON.parse(argv[argv.indexOf('--json-schema') + 1]!);
      expect(schema).toMatchObject({ type: 'object', additionalProperties: false });
      expect(argv).toEqual(
        expect.arrayContaining([
          '--safe-mode',
          '--no-session-persistence',
          '--max-turns',
          '1',
          '--output-format',
          'stream-json',
          '--verbose',
        ]),
      );
      expect(argv[argv.indexOf('--tools') + 1]).toBe('');
      expect(launch.env).toEqual({
        CLAUDE_CODE_EFFORT_LEVEL: 'medium',
        CLAUDE_CODE_MAX_RETRIES: '0',
      });
      expect(launch.limits).toEqual({ timeoutMs: 300_000, memoryKiB: 1_048_576, swap: false });
      expect(Object.keys(launch.request).sort()).toEqual(['pages', 'prompt']);
      expect(launch.request.prompt).toBe(launches[0]!.request.prompt);
      expect(launch.request.pages.map(({ page }) => page)).toEqual(pageGroups[index]);
      for (const image of launch.request.pages) {
        expect(Object.keys(image).sort()).toEqual(['page', 'pngBase64']);
        expect(image.pngBase64.startsWith('iVBORw0KGgo')).toBe(true);
        const png = Buffer.from(image.pngBase64, 'base64');
        expect(png.subarray(-12).toString('hex')).toBe('0000000049454e44ae426082');
      }
      expect(launch.request.prompt).not.toMatch(/structured_output|Salary|B06\+|250000|2020-03-01/);
    }

    const lines = format(report);
    expect(lines).toContain('指定 `medium`，實際未確認');
    expect(lines).toContain('PEAK_KIB 未知 TOKENS_IN_OUT 未知');
    expect(lines).toContain('T14I SCORE CARD_PDF MERCHANT 280/280');
    expect(lines).not.toMatch(
      /Salary|Bookshop|250000|2020-03-01|historical-bank\.pdf|ledger-t14i-/,
    );
    assertClean(report);
  });

  it('沒有明確選用替身時拒絕。第 6 次要求也在啟動前拒絕', async () => {
    const write = jest.fn<void, [string]>();
    expect(await runRecognitionCli([], write)).toBe(2);
    expect(write.mock.calls).toEqual([['T14I STAND_IN_REQUIRED']]);
    const limit = new RecognitionCallLimit();
    const start = jest.fn(() => Promise.resolve(0));
    for (let launch = 0; launch < 5; launch++) await limit.launch(start);
    const sixth = jest.fn(() => Promise.resolve(0));
    expect(() => limit.launch(sixth)).toThrow('CALL_LIMIT');
    expect(start).toHaveBeenCalledTimes(5);
    expect(sixth).not.toHaveBeenCalled();
  });

  it('第 2 輪與第 1 輪重疊時，被本機獨佔鎖拒絕', async () => {
    const entered = pausePoint();
    const resume = pausePoint();
    const first = runRecognitionTrial({
      credentialExpiry: () => clock() + 15 * minute,
      clock,
      transport: async (launch) => {
        entered.release();
        await resume.promise;
        return standIn(launch);
      },
    });
    try {
      await Promise.race([
        entered.promise,
        first.then(() => {
          throw new Error('ROUND_DID_NOT_LAUNCH');
        }),
      ]);
      const transport = jest.fn(standIn);
      const second = await runRecognitionTrial({
        transport,
        clock,
        credentialExpiry: () => clock() + 30 * minute,
      });
      expect(second.status).toBe('BUSY');
      expect(transport).not.toHaveBeenCalled();
      assertClean(second);
    } finally {
      resume.release();
      const report = await first;
      expect(report.status).toBe('OK');
      assertClean(report);
    }
  });
});

// 各次故障只啟動一次。以真實的子程序結束狀態與輸出測試停送。
describe('T14i 回覆或程序失敗', () => {
  const faults = [
    ['exit', 2, 'PROCESS_FAILED'],
    ['timeout', 3, 'TIMEOUT'],
    ['malformed', 1, 'INVALID_OUTPUT'],
    ['schema', 4, 'SCHEMA_INVALID'],
    ['text', 2, 'NO_STRUCTURED_OUTPUT'],
    ['wrong-row', 5, 'SCORE_FAILED'],
  ] as const;

  it.each(faults)('%s 發生在呼叫 %i 時停止後續呼叫', async (fault, failAt, status) => {
    const failed = createStandInTransport({
      fault,
      timeoutMs: fault === 'timeout' ? 1000 : undefined,
    });
    let launches = 0;
    const transport: RecognitionTransport = (launch) =>
      (++launches === failAt ? failed : standIn)(launch);
    const report = await runRecognitionTrial({
      transport,
      clock,
      credentialExpiry: () => clock() + 30 * minute,
    });
    expect(report.status).toBe(status);
    expect(launches).toBe(failAt);
    expect(report.calls.map(({ status: callStatus }) => callStatus)).toEqual([
      ...Array.from({ length: failAt - 1 }, () => 'OK'),
      status,
    ]);
    expect(report.calls.map(({ pages }) => pages)).toEqual(pageGroups.slice(0, failAt));
    if (fault === 'schema' || fault === 'text')
      expect(report.calls.at(-1)?.peakKiB).toBeGreaterThan(0);
    if (fault === 'wrong-row')
      expect(report.calls.at(-1)?.score?.fields.position.incorrect).toBe(1);
    assertClean(report);
  });

  it('傳輸例外在統計中只留下固定錯誤代號', async () => {
    const transport = jest
      .fn<Promise<string>, [RecognitionLaunch]>()
      .mockRejectedValue(new Error('PRIVATE_TOKEN db-password C:/private/account.file'));
    const report = await runRecognitionTrial({
      transport,
      clock,
      credentialExpiry: () => clock() + 30 * minute,
    });
    expect(transport).toHaveBeenCalledTimes(1);
    expect(report.status).toBe('PROCESS_FAILED');
    expect(format(report)).not.toMatch(/PRIVATE_TOKEN|db-password|C:\/private/);
    assertClean(report);
  });

  it.each([
    [/"memory_peak_kib":\d+/, '"memory_peak_kib":1048577', 'MEMORY_LIMIT', { peakKiB: 1_048_577 }],
    [/"effort":"medium"/, '"effort":"high"', 'EFFORT_MISMATCH', { effort: 'high' }],
  ] as const)('違反回報限制 %s 時停止', async (pattern, replacement, status, telemetry) => {
    const transport = jest.fn(async (launch: RecognitionLaunch) =>
      (await standIn(launch)).replace(pattern, replacement),
    );
    const report = await runRecognitionTrial({
      transport,
      clock,
      credentialExpiry: () => clock() + 30 * minute,
    });
    expect(report.calls[0]).toMatchObject(telemetry);
    expect(report.status).toBe(status);
    expect(transport).toHaveBeenCalledTimes(1);
    assertClean(report);
  });
});

// 憑證到期與登入短句都先影響本輪可送頁數，不交給替身處理。
describe('T14i 憑證與登入短句', () => {
  it.each([
    [[15 * minute - 1], 'CREDENTIAL_WINDOW', 0],
    [[15 * minute, 5 * minute], 'CREDENTIAL_WINDOW', 1],
    [[15 * minute, 6 * minute, undefined], 'CREDENTIAL_UNKNOWN', 2],
  ] as const)('每次啟動前重查憑證期限 %j', async (windows, status, launched) => {
    const transport = jest.fn(standIn);
    let checks = 0;
    const credentialExpiry = () => {
      const remaining = windows[checks++];
      return remaining === undefined ? undefined : clock() + remaining;
    };
    const report = await runRecognitionTrial({ transport, credentialExpiry, clock });
    expect(report.status).toBe(status);
    expect(transport).toHaveBeenCalledTimes(launched);
    expect(checks).toBe(launched + 1);
    assertClean(report);
  });

  it('已使用登入短句時，只啟動剩餘 4 次並跳過卡單第 4～7 頁', async () => {
    const transport = jest.fn(standIn);
    const report = await runRecognitionTrial({
      transport,
      loginPhraseUsed: true,
      clock,
      credentialExpiry: () => clock() + 30 * minute,
    });
    expect(report.status).toBe('LOGIN_PHRASE_LIMIT');
    expect(report.loginPhrases).toBe(1);
    expect(transport).toHaveBeenCalledTimes(4);
    expect(report.calls.map(({ pages }) => pages)).toEqual(pageGroups.slice(0, 4));
    expect(report.calls.at(-1)?.score?.fields.merchant.correct).toBe(120);
    assertClean(report);
  });
});
