import { INestApplication } from '@nestjs/common';
import { Account, AccountType, CreateAccountRequest, isInstitutionAllowed } from '@ledger/shared';
import request from 'supertest';
import { PrismaService } from '../src/prisma/prisma.service';
import { holdLock, waitForBlockedQueries } from './concurrency-utils';
import { createE2EApp, httpServer, listAccounts, registerAndLogin, resetDb } from './e2e-utils';

/**
 * 帳戶種類、銀行末碼與信用卡日期（2q SC-AT1～AT7、AT17）；機構目錄（2s SC-IP4、IP5）的 e2e。
 *
 * 策略：
 * - 每條 API 規則都透過真正的 HTTP 請求驗證，失敗的請求一律再讀回資料，證明「整筆不寫入」。
 * - 8 個 CHECK 約束用 `$executeRaw` 繞過 API 直接寫資料庫，斷言錯誤訊息含約束名稱：
 *   這樣失敗時能分辨「約束不存在」與「測試寫錯」。
 * - 末碼屬於敏感的部分帳號，400 回應一律檢查不含送出的值（決策 461）。
 * - 跨使用者：對他人帳戶 PATCH 回 404，對方資料不變（隔離）。
 */
describe('Account types (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;

  beforeAll(async () => {
    ({ app, prisma } = await createE2EApp());
  });
  beforeEach(() => resetDb(prisma));
  afterAll(() => app.close());

  const server = () => httpServer(app);
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const errorCode = (body: unknown) => (body as { errorCode: string }).errorCode;

  /** 以 API 建立帳戶，要求 201 並回傳帳戶。 */
  async function createAccount(token: string, body: CreateAccountRequest): Promise<Account> {
    const res = await request(server()).post('/api/accounts').set(auth(token)).send(body);
    expect(res.status).toBe(201);
    return res.body as Account;
  }

  /** 透過帳戶清單讀回單一帳戶，確認失敗的請求沒有寫入任何東西。 */
  async function readAccount(token: string, accountId: string): Promise<Account> {
    const account = (await listAccounts(app, token)).find((item) => item.id === accountId);
    expect(account).toBeDefined();
    return account!;
  }

  const patch = (token: string, accountId: string, body: Record<string, unknown>) =>
    request(server()).patch(`/api/accounts/${accountId}`).set(auth(token)).send(body);

  const post = (token: string, body: Record<string, unknown>) =>
    request(server()).post('/api/accounts').set(auth(token)).send(body);

  const countAccounts = (userId: string) => prisma.account.count({ where: { userId } });

  /** 帳戶的種類、機構、末碼、信用卡日期，用來比對「沒有改變」。 */
  const typeFields = (account: Account) => ({
    name: account.name,
    type: account.type,
    institutionId: account.institutionId,
    institutionName: account.institutionName,
    bankAccountLastDigits: account.bankAccountLastDigits,
    creditCard: account.creditCard,
  });

  /** 斷言直接寫資料庫被指定的 CHECK 約束擋下。 */
  async function expectCheckViolation(write: Promise<unknown>, constraint: string): Promise<void> {
    await expect(write).rejects.toThrow(new RegExp(constraint));
  }

  /**
   * SC-AT1、AT3、AT4、AT17、SC-IP4：種類必填、信用卡日期只給信用卡、
   * 機構代號必須存在且與種類相容、末碼只給銀行，失敗時資料庫沒有新帳戶。
   */
  describe('POST /accounts', () => {
    it.each([
      ['missing type', { name: '某帳戶' }],
      ['null type', { name: '某帳戶', type: null }],
      ['unknown type', { name: '某帳戶', type: 'OTHER' }],
    ])('rejects %s with 400 and creates nothing (SC-AT1)', async (_label, body) => {
      const alice = await registerAndLogin(app, 'alice@example.com', 'Alice');

      const res = await post(alice.token, body);

      expect(res.status).toBe(400);
      expect(errorCode(res.body)).toBe('VALIDATION_FAILED');
      expect(await countAccounts(alice.userId)).toBe(2);
    });

    it.each<AccountType>(['CASH', 'BANK', 'CREDIT_CARD', 'STORED_VALUE'])(
      'creates a %s account and echoes its type (SC-AT1)',
      async (type) => {
        const alice = await registerAndLogin(app, 'alice@example.com', 'Alice');

        const account = await createAccount(alice.token, {
          name: `帳戶 ${type}`,
          type,
          ...(['BANK', 'CREDIT_CARD'].includes(type) ? { institutionId: 'other' } : {}),
        });

        expect(account.type).toBe(type);
        expect(account.institutionId).toBe(['BANK', 'CREDIT_CARD'].includes(type) ? 'other' : null);
        expect(account.institutionName).toBe(
          ['BANK', 'CREDIT_CARD'].includes(type) ? '其他' : null,
        );
        expect(account.bankAccountLastDigits).toBeNull();
        // 不帶 creditCard 的信用卡回兩個 null 的物件；其他種類回 null（SC-AT3、AT4）。
        expect(account.creditCard).toEqual(
          type === 'CREDIT_CARD' ? { statementDay: null, paymentDueDay: null } : null,
        );
        expect((await readAccount(alice.token, account.id)).type).toBe(type);
      },
    );

    it('stores credit card days 31 and 15 (SC-AT3)', async () => {
      const alice = await registerAndLogin(app, 'alice@example.com', 'Alice');

      const account = await createAccount(alice.token, {
        name: '台新卡',
        type: 'CREDIT_CARD',
        institutionId: 'other',
        creditCard: { statementDay: 31, paymentDueDay: 15 },
      });

      expect(account.creditCard).toEqual({ statementDay: 31, paymentDueDay: 15 });
      expect((await readAccount(alice.token, account.id)).creditCard).toEqual({
        statementDay: 31,
        paymentDueDay: 15,
      });
    });

    it('stores explicit null credit card days and fills omitted ones with null (SC-AT3)', async () => {
      const alice = await registerAndLogin(app, 'alice@example.com', 'Alice');

      const account = await createAccount(alice.token, {
        name: '台新卡',
        type: 'CREDIT_CARD',
        institutionId: 'other',
        creditCard: { statementDay: null },
      });

      expect(account.creditCard).toEqual({ statementDay: null, paymentDueDay: null });
    });

    it.each([
      ['statementDay 0', { statementDay: 0 }],
      ['statementDay 32', { statementDay: 32 }],
      ['paymentDueDay 0', { paymentDueDay: 0 }],
      ['paymentDueDay 32', { paymentDueDay: 32 }],
      ['a fractional day', { statementDay: 1.5 }],
      ['a string day', { paymentDueDay: '15' }],
      ['an extra sub-field', { statementDay: 5, cardNumber: '1234' }],
    ])('rejects a credit card with %s (SC-AT3)', async (_label, creditCard) => {
      const alice = await registerAndLogin(app, 'alice@example.com', 'Alice');

      const res = await post(alice.token, { name: '台新卡', type: 'CREDIT_CARD', creditCard });

      expect(res.status).toBe(400);
      expect(errorCode(res.body)).toBe('VALIDATION_FAILED');
      expect(await countAccounts(alice.userId)).toBe(2);
    });

    it.each([
      ['CASH', { statementDay: 5 }],
      ['BANK', {}],
      ['STORED_VALUE', { paymentDueDay: null }],
    ])('rejects credit card details on a %s account (SC-AT4)', async (type, creditCard) => {
      const alice = await registerAndLogin(app, 'alice@example.com', 'Alice');

      const res = await post(alice.token, { name: '某帳戶', type, creditCard });

      expect(res.status).toBe(400);
      expect(errorCode(res.body)).toBe('CREDIT_CARD_DETAILS_NOT_ALLOWED');
      expect(await countAccounts(alice.userId)).toBe(2);
    });

    it('SC-AC6 accepts other for bank and rejects it for wallet', async () => {
      const alice = await registerAndLogin(app, 'alice@example.com', 'Alice');
      const bank = await createAccount(alice.token, {
        name: '其他銀行',
        type: 'BANK',
        institutionId: 'other',
      });
      expect(bank.institutionName).toBe('其他');
      const invalid = await post(alice.token, {
        name: '其他錢包',
        type: 'STORED_VALUE',
        institutionId: 'other',
      });
      expect(invalid.status).toBe(400);
      expect(errorCode(invalid.body)).toBe('INSTITUTION_NOT_ALLOWED');
      const wallet = await createAccount(alice.token, { name: '無機構錢包', type: 'STORED_VALUE' });
      const rejected = await patch(alice.token, wallet.id, { type: 'BANK' });
      expect(rejected.status).toBe(400);
      expect(errorCode(rejected.body)).toBe('INSTITUTION_REQUIRED');
      expect(typeFields(await readAccount(alice.token, wallet.id))).toEqual(typeFields(wallet));
      expect(
        (await patch(alice.token, wallet.id, { type: 'BANK', institutionId: 'taishin' })).status,
      ).toBe(200);
      const clear = await patch(alice.token, bank.id, { institutionId: null });
      expect(clear.status).toBe(400);
      expect(errorCode(clear.body)).toBe('INSTITUTION_REQUIRED');
      expect(typeFields(await readAccount(alice.token, bank.id))).toEqual(typeFields(bank));
    });

    it('accepts taishin and returns its standard name (SC-IP4)', async () => {
      const alice = await registerAndLogin(app, 'alice@example.com', 'Alice');
      const account = await createAccount(alice.token, {
        name: '台新 Richart',
        type: 'BANK',
        institutionId: 'taishin',
      });
      expect(account).toMatchObject({ institutionId: 'taishin', institutionName: '台新銀行' });
      expect(account).not.toHaveProperty('institution');
      expect(await readAccount(alice.token, account.id)).toMatchObject({
        institutionId: 'taishin',
        institutionName: '台新銀行',
      });
    });

    it.each([
      ['BANK', 'cathay', '國泰世華'],
      ['CREDIT_CARD', 'amex', '美國運通'],
      ['STORED_VALUE', 'easycard', '悠遊卡'],
    ] as const)(
      'accepts %s institution and null (SC-IP4)',
      async (type, institutionId, institutionName) => {
        const alice = await registerAndLogin(app, 'alice@example.com', 'Alice');
        const withInstitution = await createAccount(alice.token, {
          name: `有機構 ${type}`,
          type,
          institutionId,
        });
        expect(withInstitution).toMatchObject({ institutionId, institutionName });
        if (type === 'STORED_VALUE') {
          const withNull = await createAccount(alice.token, {
            name: 'null 機構',
            type,
            institutionId: null,
          });
          expect(withNull).toMatchObject({ institutionId: null, institutionName: null });
        } else {
          for (const institution of [{}, { institutionId: null }]) {
            const res = await post(alice.token, { name: '缺機構', type, ...institution });
            expect(res.status).toBe(400);
            expect(errorCode(res.body)).toBe('INSTITUTION_REQUIRED');
          }
          expect(await countAccounts(alice.userId)).toBe(3);
        }
      },
    );

    it.each([
      ['unknown id', 'missing'],
      ['empty string', ''],
      ['surrounding spaces', ' taishin '],
      ['51 characters', '台'.repeat(51)],
      ['number', 812],
    ])('rejects an institution id that is %s (SC-IP4)', async (_label, institutionId) => {
      const alice = await registerAndLogin(app, 'alice@example.com', 'Alice');
      const res = await post(alice.token, { name: '某銀行', type: 'BANK', institutionId });
      expect(res.status).toBe(400);
      expect(errorCode(res.body)).toBe('VALIDATION_FAILED');
      expect(await countAccounts(alice.userId)).toBe(2);
    });

    it.each([
      ['CASH', 'taishin'],
      ['STORED_VALUE', 'taishin'],
      ['CREDIT_CARD', 'post'],
    ])('rejects incompatible %s + %s (SC-IP4)', async (type, institutionId) => {
      const alice = await registerAndLogin(app, 'alice@example.com', 'Alice');
      const res = await post(alice.token, { name: '某帳戶', type, institutionId });
      expect(res.status).toBe(400);
      expect(errorCode(res.body)).toBe('INSTITUTION_NOT_ALLOWED');
      expect(await countAccounts(alice.userId)).toBe(2);
    });

    it('rejects the old institution field (SC-IP4)', async () => {
      const alice = await registerAndLogin(app, 'alice@example.com', 'Alice');
      const res = await post(alice.token, { name: '舊版銀行', type: 'BANK', institution: '台新' });
      expect(res.status).toBe(400);
      expect(errorCode(res.body)).toBe('VALIDATION_FAILED');
      expect(await countAccounts(alice.userId)).toBe(2);
    });

    it.each([
      ['six digits with a leading zero', '012345', '012345'],
      ['five digits', '12345', '12345'],
      ['six digits wrapped in spaces', ' 012345 ', '012345'],
    ])('stores bank account last digits given as %s (SC-AT17)', async (_label, input, stored) => {
      const alice = await registerAndLogin(app, 'alice@example.com', 'Alice');

      const account = await createAccount(alice.token, {
        name: '台新 Richart',
        type: 'BANK',
        institutionId: 'other',
        bankAccountLastDigits: input,
      });

      expect(account.bankAccountLastDigits).toBe(stored);
      expect((await readAccount(alice.token, account.id)).bankAccountLastDigits).toBe(stored);
    });

    it('stores null bank account last digits (SC-AT17)', async () => {
      const alice = await registerAndLogin(app, 'alice@example.com', 'Alice');

      const account = await createAccount(alice.token, {
        name: '台新 Richart',
        type: 'BANK',
        institutionId: 'other',
        bankAccountLastDigits: null,
      });

      expect(account.bankAccountLastDigits).toBeNull();
    });

    it.each([
      ['an empty string', '', null],
      ['only spaces', '   ', null],
      ['four digits', '1234', '1234'],
      ['seven digits', '1234567', '1234567'],
      ['a letter', '12a45', '12a45'],
      ['full-width digits', '０１２３４５', '０１２３４５'],
      ['a JSON number', 12345, '12345'],
    ])(
      'rejects bank account last digits that are %s without echoing them (SC-AT17)',
      async (_label, bankAccountLastDigits, echo) => {
        const alice = await registerAndLogin(app, 'alice@example.com', 'Alice');

        const res = await post(alice.token, {
          name: '台新 Richart',
          type: 'BANK',
          bankAccountLastDigits,
        });

        expect(res.status).toBe(400);
        expect(errorCode(res.body)).toBe('VALIDATION_FAILED');
        if (echo !== null) {
          expect(JSON.stringify(res.body)).not.toContain(echo);
        }
        expect(await countAccounts(alice.userId)).toBe(2);
      },
    );

    it.each<AccountType>(['CASH', 'CREDIT_CARD', 'STORED_VALUE'])(
      'rejects bank account last digits on a %s account (SC-AT17)',
      async (type) => {
        const alice = await registerAndLogin(app, 'alice@example.com', 'Alice');

        const res = await post(alice.token, {
          name: '某帳戶',
          type,
          bankAccountLastDigits: '012345',
        });

        expect(res.status).toBe(400);
        expect(errorCode(res.body)).toBe('BANK_ACCOUNT_LAST_DIGITS_NOT_ALLOWED');
        expect(JSON.stringify(res.body)).not.toContain('012345');
        expect(await countAccounts(alice.userId)).toBe(2);
      },
    );
  });

  /**
   * SC-AT5、AT14、AT17 的 PATCH 規則：§4.3 PATCH 表每一列一個測試。
   * 跨欄位規則依「更新後的種類」判斷；違規時整筆不寫入，所以失敗的請求都順帶改名，
   * 讀回時名稱也必須沒變。
   */
  describe('PATCH /accounts/:id', () => {
    it('rejects type null (SC-AT5)', async () => {
      const alice = await registerAndLogin(app, 'alice@example.com', 'Alice');
      const bank = await createAccount(alice.token, {
        name: '台新',
        type: 'BANK',
        institutionId: 'other',
      });

      const res = await patch(alice.token, bank.id, { name: '改名', type: null });

      expect(res.status).toBe(400);
      expect(errorCode(res.body)).toBe('VALIDATION_FAILED');
      expect(typeFields(await readAccount(alice.token, bank.id))).toEqual(typeFields(bank));
    });

    it('keeps credit card days when creditCard is omitted and the type stays (SC-AT5)', async () => {
      const alice = await registerAndLogin(app, 'alice@example.com', 'Alice');
      const card = await createAccount(alice.token, {
        name: '台新卡',
        type: 'CREDIT_CARD',
        institutionId: 'other',
        creditCard: { statementDay: 5, paymentDueDay: 20 },
      });

      const res = await patch(alice.token, card.id, { name: '台新玫瑰卡' });

      expect(res.status).toBe(200);
      expect((res.body as Account).creditCard).toEqual({ statementDay: 5, paymentDueDay: 20 });
    });

    it('clears credit card days when a credit card becomes a bank account (SC-AT5)', async () => {
      const alice = await registerAndLogin(app, 'alice@example.com', 'Alice');
      const card = await createAccount(alice.token, {
        name: '台新卡',
        type: 'CREDIT_CARD',
        institutionId: 'other',
        creditCard: { statementDay: 5, paymentDueDay: 20 },
      });

      const res = await patch(alice.token, card.id, { type: 'BANK' });

      expect(res.status).toBe(200);
      const readBack = await readAccount(alice.token, card.id);
      expect(readBack.type).toBe('BANK');
      expect(readBack.creditCard).toBeNull();
      const row = await prisma.account.findUniqueOrThrow({ where: { id: card.id } });
      expect(row).toMatchObject({ statementDay: null, paymentDueDay: null });
    });

    it('writes only the credit card sub-fields that are sent (SC-AT5)', async () => {
      const alice = await registerAndLogin(app, 'alice@example.com', 'Alice');
      const card = await createAccount(alice.token, {
        name: '台新卡',
        type: 'CREDIT_CARD',
        institutionId: 'other',
        creditCard: { statementDay: 5, paymentDueDay: 20 },
      });

      const changed = await patch(alice.token, card.id, { creditCard: { paymentDueDay: 25 } });
      expect(changed.status).toBe(200);
      expect((changed.body as Account).creditCard).toEqual({ statementDay: 5, paymentDueDay: 25 });

      const cleared = await patch(alice.token, card.id, { creditCard: { statementDay: null } });
      expect(cleared.status).toBe(200);
      expect((await readAccount(alice.token, card.id)).creditCard).toEqual({
        statementDay: null,
        paymentDueDay: 25,
      });
    });

    it('clears both days with creditCard null and keeps the type (SC-AT5)', async () => {
      const alice = await registerAndLogin(app, 'alice@example.com', 'Alice');
      const card = await createAccount(alice.token, {
        name: '台新卡',
        type: 'CREDIT_CARD',
        institutionId: 'other',
        creditCard: { statementDay: 5, paymentDueDay: 20 },
      });

      const res = await patch(alice.token, card.id, { creditCard: null });

      expect(res.status).toBe(200);
      const readBack = await readAccount(alice.token, card.id);
      expect(readBack.type).toBe('CREDIT_CARD');
      expect(readBack.creditCard).toEqual({ statementDay: null, paymentDueDay: null });
    });

    it('rejects a creditCard object on an account that is not a credit card (SC-AT5)', async () => {
      const alice = await registerAndLogin(app, 'alice@example.com', 'Alice');
      const bank = await createAccount(alice.token, {
        name: '台新',
        type: 'BANK',
        institutionId: 'other',
      });

      const res = await patch(alice.token, bank.id, { name: '改名', creditCard: {} });

      expect(res.status).toBe(400);
      expect(errorCode(res.body)).toBe('CREDIT_CARD_DETAILS_NOT_ALLOWED');
      expect(typeFields(await readAccount(alice.token, bank.id))).toEqual(typeFields(bank));
    });

    it('rejects a type change plus a creditCard object and writes nothing (SC-AT5)', async () => {
      const alice = await registerAndLogin(app, 'alice@example.com', 'Alice');
      const card = await createAccount(alice.token, {
        name: '台新卡',
        type: 'CREDIT_CARD',
        institutionId: 'other',
        creditCard: { statementDay: 5, paymentDueDay: 20 },
      });

      const res = await patch(alice.token, card.id, {
        name: '改名',
        type: 'BANK',
        creditCard: { statementDay: 3 },
      });

      expect(res.status).toBe(400);
      expect(errorCode(res.body)).toBe('CREDIT_CARD_DETAILS_NOT_ALLOWED');
      expect(typeFields(await readAccount(alice.token, card.id))).toEqual(typeFields(card));
    });

    it('accepts creditCard null on an account that is not a credit card (SC-AT5)', async () => {
      const alice = await registerAndLogin(app, 'alice@example.com', 'Alice');
      const bank = await createAccount(alice.token, {
        name: '台新',
        type: 'BANK',
        institutionId: 'other',
      });

      const res = await patch(alice.token, bank.id, { creditCard: null });

      expect(res.status).toBe(200);
      expect((res.body as Account).creditCard).toBeNull();
    });

    it('turns an account into a credit card with empty days (SC-AT5)', async () => {
      const alice = await registerAndLogin(app, 'alice@example.com', 'Alice');
      const bank = await createAccount(alice.token, {
        name: '台新',
        type: 'BANK',
        institutionId: 'other',
      });

      const res = await patch(alice.token, bank.id, { type: 'CREDIT_CARD' });

      expect(res.status).toBe(200);
      const readBack = await readAccount(alice.token, bank.id);
      expect(readBack.type).toBe('CREDIT_CARD');
      expect(readBack.creditCard).toEqual({ statementDay: null, paymentDueDay: null });
    });

    it('keeps the institution when it is omitted and the type stays (SC-IP5)', async () => {
      const alice = await registerAndLogin(app, 'alice@example.com', 'Alice');
      const bank = await createAccount(alice.token, {
        name: '台新 Richart',
        type: 'BANK',
        institutionId: 'taishin',
      });

      const res = await patch(alice.token, bank.id, { name: '台新 Richart 主帳戶' });

      expect(res.status).toBe(200);
      expect((await readAccount(alice.token, bank.id)).institutionId).toBe('taishin');
    });

    it('clears the institution when a bank account becomes cash (SC-IP5)', async () => {
      const alice = await registerAndLogin(app, 'alice@example.com', 'Alice');
      const bank = await createAccount(alice.token, {
        name: '台新 Richart',
        type: 'BANK',
        institutionId: 'taishin',
      });

      const res = await patch(alice.token, bank.id, { type: 'CASH' });

      expect(res.status).toBe(200);
      const readBack = await readAccount(alice.token, bank.id);
      expect(readBack.type).toBe('CASH');
      expect(readBack.institutionId).toBeNull();
      expect(readBack.institutionName).toBeNull();
    });

    it('keeps the institution when a bank account becomes a credit card (SC-IP5)', async () => {
      const alice = await registerAndLogin(app, 'alice@example.com', 'Alice');
      const bank = await createAccount(alice.token, {
        name: '台新 Richart',
        type: 'BANK',
        institutionId: 'taishin',
      });

      const res = await patch(alice.token, bank.id, { type: 'CREDIT_CARD' });

      expect(res.status).toBe(200);
      const readBack = await readAccount(alice.token, bank.id);
      expect(readBack.type).toBe('CREDIT_CARD');
      expect(readBack.institutionId).toBe('taishin');
      expect(readBack.institutionName).toBe('台新銀行');
    });

    it('clears the institution with null (SC-IP5)', async () => {
      const alice = await registerAndLogin(app, 'alice@example.com', 'Alice');
      const wallet = await createAccount(alice.token, {
        name: '悠遊卡',
        type: 'STORED_VALUE',
        institutionId: 'easycard',
      });

      const res = await patch(alice.token, wallet.id, { institutionId: null });

      expect(res.status).toBe(200);
      expect((await readAccount(alice.token, wallet.id)).institutionId).toBeNull();
    });

    it('stores a selected institution on an account that is not cash (SC-IP5)', async () => {
      const alice = await registerAndLogin(app, 'alice@example.com', 'Alice');
      const card = await createAccount(alice.token, {
        name: '國泰卡',
        type: 'CREDIT_CARD',
        institutionId: 'other',
      });

      const res = await patch(alice.token, card.id, { institutionId: 'cathay' });

      expect(res.status).toBe(200);
      expect((await readAccount(alice.token, card.id)).institutionId).toBe('cathay');
    });

    it('rejects an institution on a cash account and writes nothing (SC-IP5)', async () => {
      const alice = await registerAndLogin(app, 'alice@example.com', 'Alice');
      const cash = await createAccount(alice.token, { name: '錢包', type: 'CASH' });

      const res = await patch(alice.token, cash.id, { name: '改名', institutionId: 'taishin' });

      expect(res.status).toBe(400);
      expect(errorCode(res.body)).toBe('INSTITUTION_NOT_ALLOWED');
      expect(typeFields(await readAccount(alice.token, cash.id))).toEqual(typeFields(cash));
    });

    it('rejects a change to cash plus an institution and writes nothing (SC-IP5)', async () => {
      const alice = await registerAndLogin(app, 'alice@example.com', 'Alice');
      const bank = await createAccount(alice.token, {
        name: '台新 Richart',
        type: 'BANK',
        institutionId: 'taishin',
      });

      const res = await patch(alice.token, bank.id, {
        name: '改名',
        type: 'CASH',
        institutionId: 'cathay',
      });

      expect(res.status).toBe(400);
      expect(errorCode(res.body)).toBe('INSTITUTION_NOT_ALLOWED');
      expect(typeFields(await readAccount(alice.token, bank.id))).toEqual(typeFields(bank));
    });

    it.each([
      ['an empty string', ''],
      ['only spaces', '   '],
      ['unknown id', 'missing'],
      ['number', 812],
    ])('rejects an institution that is %s and writes nothing (SC-IP5)', async (_label, value) => {
      const alice = await registerAndLogin(app, 'alice@example.com', 'Alice');
      const bank = await createAccount(alice.token, {
        name: '台新 Richart',
        type: 'BANK',
        institutionId: 'taishin',
      });

      const res = await patch(alice.token, bank.id, { name: '改名', institutionId: value });

      expect(res.status).toBe(400);
      expect(errorCode(res.body)).toBe('VALIDATION_FAILED');
      expect(typeFields(await readAccount(alice.token, bank.id))).toEqual(typeFields(bank));
    });

    it.each([
      ['post', 'CREDIT_CARD'],
      ['linebank', 'STORED_VALUE'],
    ] as const)(
      'clears incompatible %s when switching to %s (SC-IP5)',
      async (institutionId, type) => {
        const alice = await registerAndLogin(app, 'alice@example.com', 'Alice');
        const bank = await createAccount(alice.token, {
          name: '銀行',
          type: 'BANK',
          institutionId,
        });
        const res = await patch(alice.token, bank.id, { type });
        if (type === 'CREDIT_CARD') {
          expect(res.status).toBe(400);
          expect(errorCode(res.body)).toBe('INSTITUTION_REQUIRED');
          expect(typeFields(await readAccount(alice.token, bank.id))).toEqual(typeFields(bank));
          return;
        }
        expect(res.status).toBe(200);
        expect(await readAccount(alice.token, bank.id)).toMatchObject({
          type,
          institutionId: null,
          institutionName: null,
        });
      },
    );

    it('rejects switching to credit card with post and writes nothing (SC-IP5)', async () => {
      const alice = await registerAndLogin(app, 'alice@example.com', 'Alice');
      const bank = await createAccount(alice.token, {
        name: '銀行',
        type: 'BANK',
        institutionId: 'taishin',
      });
      const res = await patch(alice.token, bank.id, { type: 'CREDIT_CARD', institutionId: 'post' });
      expect(res.status).toBe(400);
      expect(errorCode(res.body)).toBe('INSTITUTION_NOT_ALLOWED');
      expect(typeFields(await readAccount(alice.token, bank.id))).toEqual(typeFields(bank));
    });

    it('rejects the old institution field in PATCH (SC-IP5)', async () => {
      const alice = await registerAndLogin(app, 'alice@example.com', 'Alice');
      const bank = await createAccount(alice.token, {
        name: '銀行',
        type: 'BANK',
        institutionId: 'other',
      });
      const res = await patch(alice.token, bank.id, { institution: '台新' });
      expect(res.status).toBe(400);
      expect(errorCode(res.body)).toBe('VALIDATION_FAILED');
      expect(typeFields(await readAccount(alice.token, bank.id))).toEqual(typeFields(bank));
    });

    it('concurrent type and institution PATCH remain compatible for 20 rounds (SC-IP5)', async () => {
      const alice = await registerAndLogin(app, 'alice@example.com', 'Alice');
      const bank = await createAccount(alice.token, {
        name: '銀行',
        type: 'BANK',
        institutionId: 'taishin',
      });
      for (let round = 0; round < 20; round++) {
        expect(
          (await patch(alice.token, bank.id, { type: 'BANK', institutionId: 'taishin' })).status,
        ).toBe(200);
        const lock = await holdLock(
          prisma,
          (tx) => tx.$queryRaw`
          SELECT id FROM "Account" WHERE id = ${bank.id} FOR UPDATE
        `,
        );
        const responses = Promise.all([
          patch(alice.token, bank.id, { type: 'CREDIT_CARD' }).then(),
          patch(alice.token, bank.id, { institutionId: 'post' }).then(),
        ]);
        try {
          await waitForBlockedQueries(prisma, 2);
        } finally {
          await lock.release();
        }
        const [typeResult, institutionResult] = await responses;
        expect([typeResult.status, institutionResult.status].sort()).toEqual([200, 400]);
        if (institutionResult.status === 400)
          expect(errorCode(institutionResult.body)).toBe('INSTITUTION_NOT_ALLOWED');
        else expect(errorCode(typeResult.body)).toBe('INSTITUTION_REQUIRED');
        const result = await readAccount(alice.token, bank.id);
        expect(result.type).toBe(typeResult.status === 200 ? 'CREDIT_CARD' : 'BANK');
        expect(result.institutionId).not.toBeNull();
        expect(isInstitutionAllowed(result.institutionId!, result.type)).toBe(true);
        expect(result.institutionId).toBe(institutionResult.status === 200 ? 'post' : 'taishin');
      }
    }, 90000);

    it('keeps the last digits when they are omitted and the type stays (SC-AT17)', async () => {
      const alice = await registerAndLogin(app, 'alice@example.com', 'Alice');
      const bank = await createAccount(alice.token, {
        name: '台新 Richart',
        type: 'BANK',
        institutionId: 'other',
        bankAccountLastDigits: '012345',
      });

      const res = await patch(alice.token, bank.id, { name: '台新 Richart 主帳戶' });

      expect(res.status).toBe(200);
      expect((await readAccount(alice.token, bank.id)).bankAccountLastDigits).toBe('012345');
    });

    it('clears the last digits when a bank account becomes a credit card (SC-AT17)', async () => {
      const alice = await registerAndLogin(app, 'alice@example.com', 'Alice');
      const bank = await createAccount(alice.token, {
        name: '台新 Richart',
        type: 'BANK',
        institutionId: 'other',
        bankAccountLastDigits: '012345',
      });

      const res = await patch(alice.token, bank.id, { type: 'CREDIT_CARD' });

      expect(res.status).toBe(200);
      const readBack = await readAccount(alice.token, bank.id);
      expect(readBack.type).toBe('CREDIT_CARD');
      expect(readBack.bankAccountLastDigits).toBeNull();
    });

    it('clears the last digits with null (SC-AT17)', async () => {
      const alice = await registerAndLogin(app, 'alice@example.com', 'Alice');
      const bank = await createAccount(alice.token, {
        name: '台新 Richart',
        type: 'BANK',
        institutionId: 'other',
        bankAccountLastDigits: '012345',
      });

      const res = await patch(alice.token, bank.id, { bankAccountLastDigits: null });

      expect(res.status).toBe(200);
      expect((await readAccount(alice.token, bank.id)).bankAccountLastDigits).toBeNull();
    });

    it('stores trimmed last digits on a bank account (SC-AT17)', async () => {
      const alice = await registerAndLogin(app, 'alice@example.com', 'Alice');
      const bank = await createAccount(alice.token, {
        name: '台新 Richart',
        type: 'BANK',
        institutionId: 'other',
      });

      const res = await patch(alice.token, bank.id, { bankAccountLastDigits: ' 54321 ' });

      expect(res.status).toBe(200);
      expect((await readAccount(alice.token, bank.id)).bankAccountLastDigits).toBe('54321');
    });

    it('rejects last digits on an account that is not a bank and writes nothing (SC-AT17)', async () => {
      const alice = await registerAndLogin(app, 'alice@example.com', 'Alice');
      const wallet = await createAccount(alice.token, { name: '悠遊卡', type: 'STORED_VALUE' });

      const res = await patch(alice.token, wallet.id, {
        name: '改名',
        bankAccountLastDigits: '012345',
      });

      expect(res.status).toBe(400);
      expect(errorCode(res.body)).toBe('BANK_ACCOUNT_LAST_DIGITS_NOT_ALLOWED');
      expect(JSON.stringify(res.body)).not.toContain('012345');
      expect(typeFields(await readAccount(alice.token, wallet.id))).toEqual(typeFields(wallet));
    });

    it('rejects a change to cash plus last digits and writes nothing (SC-AT17)', async () => {
      const alice = await registerAndLogin(app, 'alice@example.com', 'Alice');
      const bank = await createAccount(alice.token, {
        name: '台新 Richart',
        type: 'BANK',
        institutionId: 'other',
        bankAccountLastDigits: '012345',
      });

      const res = await patch(alice.token, bank.id, {
        name: '改名',
        type: 'CASH',
        bankAccountLastDigits: '654321',
      });

      expect(res.status).toBe(400);
      expect(errorCode(res.body)).toBe('BANK_ACCOUNT_LAST_DIGITS_NOT_ALLOWED');
      expect(JSON.stringify(res.body)).not.toContain('654321');
      expect(typeFields(await readAccount(alice.token, bank.id))).toEqual(typeFields(bank));
    });

    it.each([
      ['an empty string', '', null],
      ['four digits', '1234', '1234'],
      ['a letter', '12a45', '12a45'],
      ['a JSON number', 12345, '12345'],
    ])(
      'rejects last digits that are %s, writes nothing and does not echo them (SC-AT17)',
      async (_label, value, echo) => {
        const alice = await registerAndLogin(app, 'alice@example.com', 'Alice');
        const bank = await createAccount(alice.token, {
          name: '台新 Richart',
          type: 'BANK',
          institutionId: 'other',
          bankAccountLastDigits: '012345',
        });

        const res = await patch(alice.token, bank.id, {
          name: '改名',
          bankAccountLastDigits: value,
        });

        expect(res.status).toBe(400);
        expect(errorCode(res.body)).toBe('VALIDATION_FAILED');
        if (echo !== null) {
          expect(JSON.stringify(res.body)).not.toContain(echo);
        }
        expect(typeFields(await readAccount(alice.token, bank.id))).toEqual(typeFields(bank));
      },
    );
  });

  /**
   * SC-AT6、AT17：臨時帳戶照舊鎖住（409），種類、機構、末碼都維持 null；
   * 他人帳戶一律當作不存在（404），對方資料不變。這是授權與隔離的保證。
   */
  describe('locked and foreign accounts', () => {
    it.each([
      ['type', { type: 'CASH' }],
      ['institutionId', { institutionId: 'taishin' }],
      ['creditCard', { creditCard: { statementDay: 5 } }],
      ['bankAccountLastDigits', { bankAccountLastDigits: '012345' }],
    ])('refuses to patch %s on the temporary account (SC-AT6)', async (_label, body) => {
      const alice = await registerAndLogin(app, 'alice@example.com', 'Alice');
      const temporary = (await listAccounts(app, alice.token)).find((item) => item.isTemporary)!;

      const res = await patch(alice.token, temporary.id, body);

      expect(res.status).toBe(409);
      expect(errorCode(res.body)).toBe('TEMPORARY_ACCOUNT_LOCKED');
      const readBack = await readAccount(alice.token, temporary.id);
      expect(readBack).toMatchObject({
        type: null,
        institutionId: null,
        institutionName: null,
        bankAccountLastDigits: null,
        creditCard: null,
      });
    });

    it("returns 404 for another user's account and leaves it unchanged (SC-AT6)", async () => {
      const alice = await registerAndLogin(app, 'alice@example.com', 'Alice');
      const bob = await registerAndLogin(app, 'bob@example.com', 'Bob');
      const bobCard = await createAccount(bob.token, {
        name: 'Bob 的卡',
        type: 'CREDIT_CARD',
        institutionId: 'taishin',
        creditCard: { statementDay: 5, paymentDueDay: 20 },
      });
      const bobBank = await createAccount(bob.token, {
        name: 'Bob 的銀行',
        type: 'BANK',
        institutionId: 'other',
        bankAccountLastDigits: '012345',
      });

      const cardRes = await patch(alice.token, bobCard.id, {
        type: 'BANK',
        institutionId: null,
        creditCard: null,
      });
      const bankRes = await patch(alice.token, bobBank.id, { bankAccountLastDigits: null });

      expect(cardRes.status).toBe(404);
      expect(bankRes.status).toBe(404);
      expect(typeFields(await readAccount(bob.token, bobCard.id))).toEqual(typeFields(bobCard));
      expect(typeFields(await readAccount(bob.token, bobBank.id))).toEqual(typeFields(bobBank));
    });
  });

  /** SC-AT7：註冊種子仍只有「現金」與臨時帳戶，現金帶種類 CASH。 */
  describe('registration seed', () => {
    it('gives a new user cash (CASH) and the temporary account (null) (SC-AT7)', async () => {
      const alice = await registerAndLogin(app, 'alice@example.com', 'Alice');

      const accounts = await listAccounts(app, alice.token);

      expect(accounts).toHaveLength(2);
      expect(accounts[0]).toMatchObject({
        name: '現金',
        isTemporary: false,
        type: 'CASH',
        institutionId: null,
        institutionName: null,
        bankAccountLastDigits: null,
        creditCard: null,
      });
      expect(accounts[1]).toMatchObject({
        isTemporary: true,
        type: null,
        institutionId: null,
        institutionName: null,
        bankAccountLastDigits: null,
        creditCard: null,
      });
    });
  });

  /**
   * SC-AT2、AT4、AT17、SC-IP4：8 個 CHECK 約束是最後防線，API 之外的寫入也擋得住。
   * 種類值寫成 SQL 字面值（讓 PostgreSQL 轉成 enum），只有 id 與文字欄位用參數。
   */
  describe('database CHECK constraints', () => {
    /** 建立 Alice，並回傳她的現金、臨時帳戶，以及指定種類的新帳戶。 */
    async function setup(type?: AccountType) {
      const alice = await registerAndLogin(app, 'alice@example.com', 'Alice');
      const accounts = await listAccounts(app, alice.token);
      const cash = accounts.find((item) => !item.isTemporary)!;
      const temporary = accounts.find((item) => item.isTemporary)!;
      const created = type
        ? await createAccount(alice.token, {
            name: '新帳戶',
            type,
            ...(['BANK', 'CREDIT_CARD'].includes(type) ? { institutionId: 'other' } : {}),
          })
        : null;
      return { cash, temporary, created };
    }

    it('rejects a non-temporary account without a type (SC-AT2)', async () => {
      const { cash } = await setup();
      await expectCheckViolation(
        prisma.$executeRaw`UPDATE "Account" SET "type" = NULL WHERE "id" = ${cash.id}`,
        'Account_type_matches_temporary',
      );
    });

    it('rejects a temporary account with a type (SC-AT2)', async () => {
      const { temporary } = await setup();
      await expectCheckViolation(
        prisma.$executeRaw`UPDATE "Account" SET "type" = 'CASH' WHERE "id" = ${temporary.id}`,
        'Account_type_matches_temporary',
      );
    });

    it('rejects credit card days on a bank account (SC-AT4)', async () => {
      const { created } = await setup('BANK');
      await expectCheckViolation(
        prisma.$executeRaw`UPDATE "Account" SET "statementDay" = 5 WHERE "id" = ${created!.id}`,
        'Account_card_days_only_for_card',
      );
    });

    it('rejects credit card days on the temporary account (SC-AT4)', async () => {
      const { temporary } = await setup();
      await expectCheckViolation(
        prisma.$executeRaw`UPDATE "Account" SET "paymentDueDay" = 5 WHERE "id" = ${temporary.id}`,
        'Account_card_days_only_for_card',
      );
    });

    it('rejects a statement day outside 1 to 31 (SC-AT4)', async () => {
      const { created } = await setup('CREDIT_CARD');
      await expectCheckViolation(
        prisma.$executeRaw`UPDATE "Account" SET "statementDay" = 0 WHERE "id" = ${created!.id}`,
        'Account_statement_day_range',
      );
    });

    it('rejects a payment due day outside 1 to 31 (SC-AT4)', async () => {
      const { created } = await setup('CREDIT_CARD');
      await expectCheckViolation(
        prisma.$executeRaw`UPDATE "Account" SET "paymentDueDay" = 32 WHERE "id" = ${created!.id}`,
        'Account_payment_due_day_range',
      );
    });

    it('rejects an institution on a cash account (SC-IP4)', async () => {
      const { cash } = await setup();
      await expectCheckViolation(
        prisma.$executeRaw`UPDATE "Account" SET "institutionId" = ${'taishin'} WHERE "id" = ${cash.id}`,
        'Account_institution_id_allowed_type',
      );
    });

    it('rejects an institution on the temporary account (SC-IP4)', async () => {
      const { temporary } = await setup();
      await expectCheckViolation(
        prisma.$executeRaw`UPDATE "Account" SET "institutionId" = ${'taishin'} WHERE "id" = ${temporary.id}`,
        'Account_institution_id_allowed_type',
      );
    });

    it.each([
      ['surrounding spaces', ' taishin '],
      ['uppercase', 'TAISHIN'],
      ['embedded space', 'tai shin'],
      ['an empty string', ''],
    ])('rejects an institution with %s (SC-IP4)', async (_label, value) => {
      const { created } = await setup('BANK');
      await expectCheckViolation(
        prisma.$executeRaw`UPDATE "Account" SET "institutionId" = ${value} WHERE "id" = ${created!.id}`,
        'Account_institution_id_format',
      );
    });

    it('rejects last digits on an account that is not a bank (SC-AT17)', async () => {
      const { cash } = await setup();
      await expectCheckViolation(
        prisma.$executeRaw`UPDATE "Account" SET "bankAccountLastDigits" = ${'012345'} WHERE "id" = ${cash.id}`,
        'Account_bank_digits_only_for_bank',
      );
    });

    it('rejects last digits on the temporary account (SC-AT17)', async () => {
      const { temporary } = await setup();
      await expectCheckViolation(
        prisma.$executeRaw`UPDATE "Account" SET "bankAccountLastDigits" = ${'012345'} WHERE "id" = ${temporary.id}`,
        'Account_bank_digits_only_for_bank',
      );
    });

    it.each([
      ['four digits', '1234'],
      ['a space', '12 45'],
      ['a letter', '12a45'],
    ])('rejects last digits with %s (SC-AT17)', async (_label, value) => {
      const { created } = await setup('BANK');
      await expectCheckViolation(
        prisma.$executeRaw`UPDATE "Account" SET "bankAccountLastDigits" = ${value} WHERE "id" = ${created!.id}`,
        'Account_bank_digits_format',
      );
    });
  });
});
