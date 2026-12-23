/** 用虛構明細、T05 實檔及模擬送件驗證欄位協助。 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type ImportTableAssistSelection } from './import-table-assist-copy';
import { type ImportTableAssistMapping } from './import-table-assist-mapping';
import {
  ImportTableAssist,
  type ImportTableAssistSource,
  type ImportTableAssistTransport,
} from './import-table-assist';
import { readImportTable, type ImportTable } from './import-table-reader';

const scope = { actorId: 'uploader-17', ledgerId: 'ledger-23', documentId: 'document-42' };
const header = 'Jour,Movement,Value,Currency,Account,Destination,Group,customerID,private notes';
const first = '29/02/2024,expense,"150,00",TWD,Cash,,Food,P012345678,hello@example.test';
const second = '01/03/2024,transfer,"3.000,00",TWD,Cash,Savings,,P987654321,"=RUN()"';
const third = '02/03/2024,income,"1,25",USD,Wallet,,Sales,Q123456789,Private';
const fourth = '03/03/2024,expense,"0,05",USD,Wallet,,Food,Q987654321,Other';

function csv(text: string): ImportTable {
  return readImportTable(Buffer.from(text), 'CSV');
}

const mapping: ImportTableAssistMapping = {
  dates: { column: 1, format: 'DMY' },
  amount: {
    unsigned: 3,
    type: 2,
    income: ['income'],
    expense: ['expense'],
    transfer: ['transfer'],
  },
  currency: { column: 4 },
  numberFormat: { decimal: 'COMMA', grouping: true },
  account: 5,
  transferAccount: 6,
  category: 7,
};

const selection: ImportTableAssistSelection = {
  columns: [1, 2, 3, 4, 5, 6, 7, 8, 9],
  samples: [
    {
      row: 2,
      cells: [
        { column: 1, kind: 'DATE' },
        { column: 2, kind: 'TYPE' },
        { column: 3, kind: 'NUMBER' },
        { column: 4, kind: 'CURRENCY' },
        { column: 5, kind: 'TYPE' },
        { column: 8, kind: 'NUMBER' },
        { column: 9, kind: 'TYPE' },
      ],
    },
    {
      row: 3,
      cells: [
        { column: 2, kind: 'TYPE' },
        { column: 3, kind: 'NUMBER' },
      ],
    },
    { row: 4, cells: [{ column: 2, kind: 'TYPE' }] },
  ],
};

function response(input: unknown = mapping): string {
  return JSON.stringify({ status: 'MAPPING', mapping: input });
}

function setup(
  table = csv([header, first, second, third, fourth].join('\n')),
  clock?: () => number,
) {
  const state: { source?: ImportTableAssistSource; now: number } = {
    now: 1000,
    source: {
      uploaderId: scope.actorId,
      ledgerId: scope.ledgerId,
      documentId: scope.documentId,
      expiresAt: 1_000_000,
      contentVersion: 1,
      accessVersion: 1,
      table: { ...table, sheet: 'Personal records.xlsx' },
    },
  };
  const resolve = jest.fn(() => Promise.resolve(state.source));
  const suggest = jest
    .fn<
      ReturnType<ImportTableAssistTransport['suggest']>,
      Parameters<ImportTableAssistTransport['suggest']>
    >()
    .mockResolvedValue(response());
  const assist = new ImportTableAssist({
    resolve,
    transport: { suggest },
    clock: clock ?? (() => state.now),
  });
  return { state, resolve, suggest, assist };
}

async function review(assist: ImportTableAssist, input = selection) {
  const result = await assist.prepare(scope, input);
  if (result.status !== 'REVIEW') throw new Error(`應產生遮蔽副本：${result.status}`);
  return result;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

// 比較核可文字與實際送件，並驗證來源、權限、一次性同意。
describe('欄位協助的副本與授權', () => {
  it('只交付核可的欄號和 3 筆遮蔽樣本，並固定使用 Sonnet medium', async () => {
    const { assist, suggest, resolve } = setup();
    const reviewed = await review(assist);
    expect(suggest).not.toHaveBeenCalled();
    expect(reviewed.copy).toBe(
      JSON.stringify({
        headers: [
          { column: 1, label: 'Jour' },
          { column: 2, label: 'Movement' },
          { column: 3, label: 'Value' },
          { column: 4, label: 'Currency' },
          { column: 5, label: 'Account' },
          { column: 6, label: 'Destination' },
          { column: 7, label: 'Group' },
        ],
        samples: [
          [
            { column: 1, value: '00/00/0000' },
            { column: 2, value: 'expense' },
            { column: 3, value: '000,00' },
            { column: 4, value: 'TWD' },
          ],
          [
            { column: 2, value: 'transfer' },
            { column: 3, value: '0.000,00' },
          ],
          [{ column: 2, value: 'income' }],
        ],
      }),
    );
    expect(await assist.suggest(scope, reviewed.approval)).toMatchObject({ status: 'SUGGESTED' });
    expect(suggest.mock.calls).toHaveLength(1);
    expect(suggest.mock.calls[0]?.[0]).toEqual({
      model: 'claude-sonnet-5-5',
      effort: 'medium',
      copy: reviewed.copy,
    });
    expect(resolve.mock.calls).toHaveLength(3);
    await expect(assist.suggest(scope, reviewed.approval)).resolves.toEqual({ status: 'DENIED' });
  });

  it('拒絕整表樣本、超過 3 筆、過大副本及不安全的表頭', async () => {
    const short = setup(csv([header, first, second, third].join('\n')));
    await expect(short.assist.prepare(scope, selection)).resolves.toMatchObject({
      status: 'NEEDS_MAPPING',
      reason: 'SELECTION_INVALID',
    });
    const { assist, suggest, state } = setup();
    await expect(
      assist.prepare(scope, {
        ...selection,
        samples: [...selection.samples!, { row: 5, cells: [{ column: 1, kind: 'DATE' }] }],
      }),
    ).resolves.toMatchObject({ reason: 'SELECTION_INVALID' });
    state.source!.table.headers = Array.from({ length: 32 }, () => '欄'.repeat(64));
    await expect(
      assist.prepare(scope, { columns: Array.from({ length: 32 }, (_, i) => i + 1) }),
    ).resolves.toMatchObject({ reason: 'SELECTION_INVALID' });
    state.source!.table.headers = ['=RUN()', 'person@example.test', 'AccountID', '卡號'];
    await expect(assist.prepare(scope, { columns: [1, 2, 3, 4] })).resolves.toMatchObject({
      reason: 'SELECTION_INVALID',
    });
    expect(suggest).not.toHaveBeenCalled();
    expect(short.suggest).not.toHaveBeenCalled();
  });

  it('拒絕冒用上傳者、帳本、文件或不同副本', async () => {
    const { assist, suggest } = setup();
    const { approval } = await review(assist);
    for (const wrong of [{ actorId: 'other' }, { ledgerId: 'other' }, { documentId: 'other' }]) {
      await expect(assist.prepare({ ...scope, ...wrong }, selection)).resolves.toEqual({
        status: 'DENIED',
      });
      await expect(assist.suggest({ ...scope, ...wrong }, approval)).resolves.toEqual({
        status: 'DENIED',
      });
      await expect(assist.manuallyMap({ ...scope, ...wrong }, mapping)).resolves.toEqual({
        status: 'DENIED',
      });
    }
    await expect(assist.suggest(scope, { ...approval, copyDigest: 'other' })).resolves.toEqual({
      status: 'DENIED',
    });
    await expect(assist.suggest(scope, { ...approval, reviewId: 'other' })).resolves.toEqual({
      status: 'DENIED',
    });
    expect(suggest).not.toHaveBeenCalled();
  });

  const alterations: [string, (state: ReturnType<typeof setup>['state']) => void][] = [
    [
      '換檔',
      ({ source }) => {
        source!.contentVersion++;
      },
    ],
    [
      '換工作表',
      ({ source }) => {
        source!.table.sheet = 'other';
      },
    ],
    [
      '換表頭列',
      ({ source }) => {
        source!.headerRow = 2;
      },
    ],
    [
      '換表頭內容',
      ({ source }) => {
        source!.table.headers[0] = 'other';
      },
    ],
    [
      '變更樣本以外的資料',
      ({ source }) => {
        source!.table.rows[3]!.cells[0] = 'other';
      },
    ],
    [
      '撤銷後恢復編輯權',
      ({ source }) => {
        source!.accessVersion++;
      },
    ],
    [
      '撤銷編輯權',
      (state) => {
        state.source = undefined;
      },
    ],
    [
      '確認到期',
      (state) => {
        state.now = 601_000;
      },
    ],
    [
      '原檔到期',
      (state) => {
        state.now = 1_000_000;
      },
    ],
  ];
  it.each(alterations)('%s 後拒絕舊確認', async (_name, mutate) => {
    const { assist, state, suggest } = setup();
    const { approval } = await review(assist);
    mutate(state);
    await expect(assist.suggest(scope, approval)).resolves.toEqual({ status: 'DENIED' });
    expect(suggest).not.toHaveBeenCalled();
  });

  it('改遮蔽、取消及外部取消訊號都使確認失效', async () => {
    const { assist, suggest } = setup();
    const before = await review(assist);
    const after = await review(assist, { columns: [1, 2, 3] });
    expect(after.copy).not.toBe(before.copy);
    await expect(assist.suggest(scope, before.approval)).resolves.toEqual({ status: 'DENIED' });
    assist.cancel(scope, after.approval.reviewId);
    await expect(assist.suggest(scope, after.approval)).resolves.toEqual({ status: 'DENIED' });
    const { approval } = await review(assist);
    await expect(assist.suggest(scope, approval, AbortSignal.abort())).resolves.toEqual({
      status: 'DENIED',
    });
    await expect(assist.suggest(scope, approval)).resolves.toEqual({ status: 'DENIED' });
    expect(suggest).not.toHaveBeenCalled();
  });

  it('並行重送最多送件 1 次，執行中失權時不回傳結果', async () => {
    const { assist, suggest, state } = setup();
    const started = deferred<AbortSignal>();
    const reply = deferred<string>();
    suggest.mockImplementation((_request, signal) => {
      started.resolve(signal);
      return reply.promise;
    });
    const { approval } = await review(assist);
    const firstRequest = assist.suggest(scope, approval);
    await started.promise;
    await expect(assist.suggest(scope, approval)).resolves.toEqual({ status: 'DENIED' });
    state.source = undefined;
    reply.resolve(response());
    await expect(firstRequest).resolves.toEqual({ status: 'DENIED' });
    expect(suggest.mock.calls).toHaveLength(1);
  });

  it('執行中取消會通知模擬服務，晚到的建議不回傳', async () => {
    const { assist, suggest } = setup();
    const started = deferred<AbortSignal>();
    const reply = deferred<string>();
    suggest.mockImplementation((_request, signal) => {
      started.resolve(signal);
      return reply.promise;
    });
    const { approval } = await review(assist);
    const pending = assist.suggest(scope, approval);
    const signal = await started.promise;
    assist.cancel(scope, approval.reviewId);
    expect(signal.aborted).toBe(true);
    reply.resolve(response());
    await expect(pending).resolves.toEqual({ status: 'DENIED' });
  });
});

// 用假時鐘檢查沒有後續操作時的記憶體清除，以及進行中請求的中止。
describe('欄位協助副本清理', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: 1000 });
  });
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it.each([
    ['原檔', 2500, 1500],
    ['同意', 1_000_000, 600_000],
  ] as const)('%s先到期時即使沒有操作也清除副本', async (_reason, sourceExpiry, duration) => {
    const { assist, resolve, state } = setup(undefined, Date.now);
    state.source!.expiresAt = sourceExpiry;
    await review(assist);
    jest.advanceTimersByTime(duration - 1);
    expect(assist['attempts'].size).toBe(1);
    jest.advanceTimersByTime(1);
    expect(assist['attempts'].size).toBe(0);
    expect(jest.getTimerCount()).toBe(0);
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it('送件中到期會中止請求，並拒絕採用晚到結果', async () => {
    const { assist, suggest, state } = setup(undefined, Date.now);
    state.source!.expiresAt = 2500;
    const started = deferred<AbortSignal>();
    const reply = deferred<string>();
    suggest.mockImplementation((_request, signal) => {
      started.resolve(signal);
      return reply.promise;
    });
    const { approval } = await review(assist);
    const pending = assist.suggest(scope, approval);
    const signal = await started.promise;
    const attempt = assist['attempts'].values().next().value;
    jest.advanceTimersByTime(1500);
    const abortedAtExpiry = signal.aborted;
    const retainedAtExpiry = assist['attempts'].size;
    const reviewAtExpiry = attempt?.review;
    reply.resolve(response());
    await expect(pending).resolves.toEqual({ status: 'DENIED' });
    expect(abortedAtExpiry).toBe(true);
    expect(retainedAtExpiry).toBe(0);
    expect(reviewAtExpiry).toBeUndefined();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('舊計時器的回呼晚到時保留同文件的新核可', async () => {
    const timer = jest.spyOn(globalThis, 'setTimeout');
    const { assist, state } = setup(undefined, Date.now);
    state.source!.expiresAt = 2500;
    const old = await review(assist);
    const expireOld = timer.mock.calls[0]?.[0];
    if (!expireOld) throw new Error('原核可應有到期回呼');
    state.source!.contentVersion++;
    state.source!.expiresAt = 4000;
    const latest = await review(assist, { columns: [1, 2, 3, 4, 5, 6, 7] });
    expect(jest.getTimerCount()).toBe(1);
    jest.advanceTimersByTime(1500);
    expireOld();
    expect(assist['attempts'].size).toBe(1);
    await expect(assist.suggest(scope, old.approval)).resolves.toEqual({ status: 'DENIED' });
    await expect(assist.suggest(scope, latest.approval)).resolves.toMatchObject({
      status: 'SUGGESTED',
    });
    expect(assist['attempts'].size).toBe(0);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('取消核可會立即清除副本及計時器', async () => {
    const { assist } = setup(undefined, Date.now);
    const { approval } = await review(assist);
    expect(jest.getTimerCount()).toBe(1);
    assist.cancel(scope, approval.reviewId);
    expect(assist['attempts'].size).toBe(0);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('外部取消會在模擬服務回覆前清除副本及計時器', async () => {
    const { assist, suggest } = setup(undefined, Date.now);
    const controller = new AbortController();
    const started = deferred<AbortSignal>();
    const reply = deferred<string>();
    suggest.mockImplementation((_request, signal) => {
      started.resolve(signal);
      return reply.promise;
    });
    const { approval } = await review(assist);
    const pending = assist.suggest(scope, approval, controller.signal);
    const signal = await started.promise;
    controller.abort();
    expect(signal.aborted).toBe(true);
    expect(assist['attempts'].size).toBe(0);
    expect(jest.getTimerCount()).toBe(0);
    reply.resolve(response());
    await expect(pending).resolves.toEqual({ status: 'DENIED' });
  });

  it('關閉會清除所有副本、中止請求並拒收新核可', async () => {
    const { assist, resolve, suggest, state } = setup(undefined, Date.now);
    const started = deferred<AbortSignal>();
    const reply = deferred<string>();
    suggest.mockImplementation((_request, signal) => {
      started.resolve(signal);
      return reply.promise;
    });
    const { approval } = await review(assist);
    const pending = assist.suggest(scope, approval);
    const signal = await started.promise;
    const other = { ...scope, documentId: 'another-document' };
    resolve.mockResolvedValueOnce({ ...state.source!, documentId: other.documentId });
    await expect(assist.prepare(other, selection)).resolves.toMatchObject({ status: 'REVIEW' });
    // 兩份同意各有期限，進行中的呼叫另有 60 秒時限。
    expect(jest.getTimerCount()).toBe(3);

    assist.close();
    assist.close();
    expect(signal.aborted).toBe(true);
    expect(assist['attempts'].size).toBe(0);
    expect(jest.getTimerCount()).toBe(0);
    reply.resolve(response());
    await expect(pending).resolves.toEqual({ status: 'DENIED' });
    await expect(assist.prepare(scope, selection)).resolves.toEqual({ status: 'DENIED' });
    await expect(assist.manuallyMap(scope, mapping)).resolves.toEqual({ status: 'DENIED' });
  });

  it('到期計時器不拖住程序', async () => {
    jest.useRealTimers();
    const { assist } = setup();
    try {
      await review(assist);
      expect(assist['attempts'].values().next().value?.expiryTimer?.hasRef()).toBe(false);
    } finally {
      assist.close();
    }
  });
});

// 以獨立金額和列號驗證全表，並檢查惡意建議及公式回退。
describe('欄位協助的本機轉換', () => {
  it.each([
    ['bank-export.csv', 'CSV', ['38000', '-125', '-7500']],
    ['app-export.json', 'JSON', ['-8500', '-30000', '205']],
  ] as const)('T05 的 %s 維持零送件並轉換 3 筆', async (file, format, amounts) => {
    const { assist, suggest } = setup(
      readImportTable(readFileSync(join(__dirname, 'fixtures', 'files', file)), format),
    );
    const result = await assist.prepare(scope, selection);
    if (result.status !== 'FIXED') throw new Error('應使用固定欄位');
    expect(result.preview.page.drafts?.map(({ amountMinor }) => amountMinor)).toEqual(amounts);
    expect(result.preview.rows.map(({ row }) => row)).toEqual([2, 3, 4]);
    expect(result.preview.reconciliation).toMatchObject({
      status: 'MATCHED',
      sourceRows: 3,
      draftRows: 3,
    });
    expect(suggest).not.toHaveBeenCalled();
  });

  it('轉換混合幣別長表的 1,286 筆並分開核對轉帳和支出', async () => {
    const table = csv(
      [header, first, second, third, header, ...Array<string>(1282).fill(fourth), fourth].join(
        '\n',
      ),
    );
    const { assist, suggest } = setup(table);
    const { approval } = await review(assist);
    const result = await assist.suggest(scope, approval);
    if (result.status !== 'SUGGESTED') throw new Error('應取得欄位建議預覽');
    const { rows, page, reconciliation, requiresReview } = result.preview;
    expect(requiresReview).toBe(true);
    expect(rows[0]).toMatchObject({ row: 2, kind: 'EXPENSE' });
    expect(rows[1]).toMatchObject({
      row: 3,
      kind: 'TRANSFER',
      account: 'Cash',
      transferAccount: 'Savings',
    });
    expect(rows.at(-1)).toMatchObject({ row: 1288, kind: 'EXPENSE' });
    expect(page.drafts?.[0]).toMatchObject({
      date: '2024-02-29',
      amountMinor: '-15000',
      currency: 'TWD',
    });
    expect(page.drafts?.[1]).toMatchObject({
      date: '2024-03-01',
      amountMinor: '-300000',
      currency: 'TWD',
    });
    expect(page.drafts?.at(-1)).toMatchObject({
      rowOrdinals: [1287],
      amountMinor: '-5',
      currency: 'USD',
    });
    expect(page.rows[3]?.disposition).toBe('header');
    expect(
      page.drafts?.[1]?.candidateGroups?.map(({ role, selection }) => [role, selection]),
    ).toEqual([
      ['ACCOUNT', undefined],
      ['TRANSFER_ACCOUNT', undefined],
    ]);
    const twd = { rows: 2, amountRows: 2, netMinor: '-315000' };
    const usd = { rows: 1284, amountRows: 1284, netMinor: '-6290' };
    expect(reconciliation).toEqual({
      status: 'MATCHED',
      sourceRows: 1286,
      draftRows: 1286,
      unresolvedRows: 1286,
      currencies: [
        {
          currency: 'TWD',
          source: twd,
          drafts: twd,
          incomeMinor: '0',
          expenseMinor: '15000',
          transferMinor: '300000',
        },
        {
          currency: 'USD',
          source: usd,
          drafts: usd,
          incomeMinor: '125',
          expenseMinor: '6415',
          transferMinor: '0',
        },
      ],
    });
    expect(suggest.mock.calls).toHaveLength(1);
  });

  it('JSON 的數字文字維持小數點，陌生格式可以人工轉換', async () => {
    const table = readImportTable(
      Buffer.from(
        JSON.stringify([
          {
            Jour: '02.03.2024',
            Movement: 'expense',
            Value: 150.12,
            Currency: 'USD',
            Account: 'Cash',
            Destination: '',
            Group: 'Food',
          },
          {
            Jour: '03.03.2024',
            Movement: 'other',
            Value: 30,
            Currency: 'USD',
            Account: 'Cash',
            Destination: '',
            Group: 'Food',
          },
          {
            Jour: '04.03.2024',
            Movement: 'transfer',
            Value: 3000,
            Currency: 'USD',
            Account: 'Cash',
            Destination: '',
            Group: '',
          },
          {
            Jour: '05.03.2024',
            Movement: 'expense',
            Value: -150,
            Currency: 'USD',
            Account: 'Cash',
            Destination: '',
            Group: 'Food',
          },
        ]),
      ),
      'JSON',
    );
    const { assist, suggest } = setup(table);
    await expect(assist.prepare(scope)).resolves.toMatchObject({
      status: 'NEEDS_MAPPING',
      reason: 'MANUAL_SELECTED',
    });
    const result = await assist.manuallyMap(scope, mapping);
    if (result.status !== 'MANUAL') throw new Error('應可人工指定欄位');
    const drafts = result.preview.page.drafts ?? [];
    expect(drafts[0]).toMatchObject({ date: '2024-03-02', amountMinor: '-15012' });
    expect(drafts[1]?.issueCodes).toContain('TABLE_DIRECTION_UNKNOWN');
    expect(drafts[1]?.amountMinor).toBeUndefined();
    expect(drafts[2]?.amountMinor).toBe('-300000');
    expect(drafts[2]?.issueCodes).toContain('TABLE_TRANSFER_REVIEW');
    expect(drafts[3]?.issueCodes).toContain('TABLE_AMOUNT_INVALID');
    expect(drafts[3]?.amountMinor).toBeUndefined();
    expect(result.preview.reconciliation).toMatchObject({
      status: 'INCOMPLETE',
      sourceRows: 4,
      draftRows: 4,
    });
    expect(suggest).not.toHaveBeenCalled();
  });

  it('陌生 JSON 可採用經核可的日期和數字格式建議', async () => {
    const table = readImportTable(
      Buffer.from(`[
        {"When":"12/31/2024","What":"income","HowMuch":123.45,"Unit":"USD"},
        {"When":"01/01/2025","What":"expense","HowMuch":0.01,"Unit":"USD"}
      ]`),
      'JSON',
    );
    const { assist, suggest } = setup(table);
    suggest.mockResolvedValue(
      response({
        dates: { column: 1, format: 'MDY' },
        amount: { unsigned: 3, type: 2, income: ['income'], expense: ['expense'], transfer: [] },
        currency: { column: 4 },
        numberFormat: { decimal: 'DOT', grouping: false },
      }),
    );
    const { approval } = await review(assist, {
      columns: [1, 2, 3, 4],
      samples: [
        {
          row: 2,
          cells: [
            { column: 1, kind: 'DATE' },
            { column: 2, kind: 'TYPE' },
          ],
        },
      ],
    });
    const result = await assist.suggest(scope, approval);
    if (result.status !== 'SUGGESTED') throw new Error('應採用 JSON 欄位建議');
    expect(result.preview.page.drafts).toMatchObject([
      { date: '2024-12-31', amountMinor: '12345' },
      { date: '2025-01-01', amountMinor: '-1' },
    ]);
  });

  it.each([
    ['不確定', '{"status":"UNSURE"}', 'UNSURE'],
    ['不是結構化結果', 'globalThis.evil()', 'MAPPING_INVALID'],
    ['額外程式碼', response({ ...mapping, script: 'globalThis.evil()' }), 'MAPPING_INVALID'],
    ['過長的回覆', ' '.repeat(4097), 'MAPPING_INVALID'],
    ['重複採用同一欄', response({ ...mapping, account: 3 }), 'MAPPING_INVALID'],
    ['採用未外送的欄', response({ ...mapping, reference: 8 }), 'MAPPING_INVALID'],
    ['採用不存在的欄', response({ ...mapping, category: 128 }), 'MAPPING_INVALID'],
    [
      '非法日期格式',
      response({ ...mapping, dates: { column: 1, format: 'eval' } }),
      'MAPPING_INVALID',
    ],
    ['未核可幣別', response({ ...mapping, currency: { fixed: 'ZZZ' } }), 'MAPPING_INVALID'],
    [
      '類型值互相矛盾',
      response({ ...mapping, amount: { ...mapping.amount, income: ['expense'] } }),
      'MAPPING_INVALID',
    ],
    ['指定正式帳戶', response({ ...mapping, accountId: 'ledger-23' }), 'MAPPING_INVALID'],
  ])('%s 時回退到人工欄位預覽', async (_name, reply, reason) => {
    const { assist, suggest } = setup();
    suggest.mockResolvedValue(reply);
    const { approval } = await review(assist);
    await expect(assist.suggest(scope, approval)).resolves.toMatchObject({
      status: 'NEEDS_MAPPING',
      reason,
      preview: { rowCount: 4 },
    });
    expect(suggest.mock.calls).toHaveLength(1);
  });

  it('模擬服務失敗時回退人工，同一份確認無法重送', async () => {
    const { assist, suggest } = setup();
    suggest.mockRejectedValue(new Error('synthetic provider error'));
    const { approval } = await review(assist);
    await expect(assist.suggest(scope, approval)).resolves.toMatchObject({
      reason: 'TRANSPORT_FAILED',
    });
    await expect(assist.suggest(scope, approval)).resolves.toEqual({ status: 'DENIED' });
    expect(suggest.mock.calls).toHaveLength(1);
  });

  it('XLSX 的公式欄不進副本，人工轉換只留空公式儲存格', async () => {
    const table = csv([header, first, second, third, fourth].join('\n'));
    // 本分支尚未合入 XLSX 讀取器，使用相同形狀模擬讀表結果。
    const excel = {
      ...table,
      format: 'XLSX',
      rows: table.rows.map((row) => ({ ...row, row: row.row + 4 })),
    } as unknown as ImportTable;
    const { assist, suggest, state } = setup(excel);
    await expect(assist.prepare(scope, { columns: [1] })).resolves.toEqual({ status: 'DENIED' });
    state.source!.headerRow = 5;
    state.source!.formulaCells = [{ row: 6, column: 3 }];
    const { approval, copy } = await review(assist, {
      columns: selection.columns,
      samples: [
        {
          row: 6,
          cells: [
            { column: 1, kind: 'DATE' },
            { column: 3, kind: 'NUMBER' },
          ],
        },
      ],
    });
    expect(copy).not.toContain('"column":3');
    await expect(assist.suggest(scope, approval)).resolves.toMatchObject({
      reason: 'MAPPING_INVALID',
    });
    const result = await assist.manuallyMap(scope, mapping);
    if (result.status !== 'MANUAL') throw new Error('公式列仍須人工處理');
    expect(result.preview.page.rows[0]).toMatchObject({
      positions: [{ sheet: 'Personal records.xlsx', row: 6 }],
    });
    expect(result.preview.page.drafts?.[0]?.amountMinor).toBeUndefined();
    expect(result.preview.page.drafts?.[0]?.issueCodes).toContain('TABLE_FORMULA_REVIEW');
    expect(result.preview.page.drafts?.[1]?.amountMinor).toBe('-300000');
    expect(result.preview.reconciliation).toMatchObject({
      status: 'INCOMPLETE',
      sourceRows: 4,
      draftRows: 4,
    });
    expect(suggest.mock.calls).toHaveLength(1);
  });

  it('採用 XLSX 純值欄的建議時，其他欄的公式沒有影響', async () => {
    const table = csv([header, first, second, third, fourth].join('\n'));
    const excel = { ...table, format: 'XLSX' } as unknown as ImportTable;
    const { assist, state } = setup(excel);
    state.source!.headerRow = 1;
    state.source!.formulaCells = [{ row: 5, column: 9 }];
    const { approval } = await review(assist);
    const result = await assist.suggest(scope, approval);
    if (result.status !== 'SUGGESTED') throw new Error('應採用 XLSX 純值欄的建議');
    expect(result.preview.reconciliation).toMatchObject({
      status: 'MATCHED',
      sourceRows: 4,
      draftRows: 4,
    });
  });
});
