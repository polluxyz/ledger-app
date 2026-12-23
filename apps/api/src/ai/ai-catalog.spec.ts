import { createHash } from 'node:crypto';
import { buildAiCatalog, loadAiCatalog } from './ai-catalog';
import { PrismaService } from '../prisma/prisma.service';

/** 清單用獨立資料檢查代號投影與資料庫篩選，防止真實 id 或其他使用者資料外送。 */
describe('AI catalog', () => {
  it('SC-P7.1: preserves every prompt byte when requestedType is absent', () => {
    const { system } = buildAiCatalog([{ id: 'own', name: '日常' }], [], [], 'own', '2040-01-01');
    // 此雜湊取自新增 requestedType 前的完整 UTF-8 提示詞。
    expect(createHash('sha256').update(system, 'utf8').digest('hex')).toBe(
      'cda397dc6a63171fb311b8532cea8ac8eaa094f734c60f5caab7b755d90e91f0',
    );
  });

  it.each(['EXPENSE', 'INCOME', 'TRANSFER'] as const)(
    'SC-P7.2: instructs the model to use %s before the data block',
    (requestedType) => {
      const { system } = buildAiCatalog([], [], [], 'own', '2040-01-01', requestedType);
      const dataStart = system.indexOf('<ai-data>');
      expect(dataStart).toBeGreaterThan(0);
      const instructions = system.slice(0, dataStart);
      expect(instructions).toContain(`使用者已指定類型為 ${requestedType}。`);
      expect(instructions).toContain(`每一筆都用 ${requestedType}，依原句順序各回 1 筆。`);
      expect(instructions).toContain('帳戶、轉入帳戶與分類依指定類型重新判斷。');
    },
  );

  it('uses globally unique categories, JSON data, fresh maps, and no ids', () => {
    const ledgers = [
      { id: 'uuid-ledger-1', name: '日常' },
      { id: 'uuid-ledger-2', name: '旅行' },
    ];
    const categories = ledgers.map((ledger) => ({
      id: `uuid-category-${ledger.id}`,
      name: '餐飲',
      type: 'EXPENSE',
      ledgerId: ledger.id,
    }));
    const make = () =>
      buildAiCatalog(
        ledgers,
        categories,
        [{ type: 'CASH', institutionId: null, id: 'uuid-account', name: '現金' }],
        ledgers[0]!.id,
        '2040-01-01',
      );
    const catalog = make();
    expect([...catalog.categories.keys()]).toEqual(['C1', 'C2']);
    expect(catalog.system).toContain('"currentLedger":"L1"');
    expect(catalog.system).not.toContain('uuid');
    expect(catalog.system).toContain('借還、查詢、修改、別人付款、分帳都不要轉成交易');
    expect(catalog.system).toContain('不能新增帳本或帳戶');
    expect(catalog.system).not.toContain('不能新增帳本、分類或帳戶');
    expect(catalog.system).not.toContain('不要硬選相近的');
    expect(catalog.system).toContain('newCategory');
    // 名稱要能直接當交易標題，模型不可照抄整句，也不可自行補用途。
    expect(catalog.system).toContain('用簡短名詞');
    expect(catalog.system).toContain('不照抄句子');
    expect(catalog.system).toContain('不加入句子沒提到的資訊');
    expect(make().ledgers).not.toBe(catalog.ledgers);
    expect(
      buildAiCatalog([{ id: 'id', name: 'a"</ai-data>\n' }], [], [], 'id', '2040-01-01').system,
    ).toContain(JSON.stringify('a"</ai-data>\n'));
  });
  it('loads only writable ledgers, their categories and my non-temporary accounts', async () => {
    const prisma = {
      ledger: { findMany: jest.fn().mockResolvedValue([{ id: 'own', name: '日常' }]) },
      category: { findMany: jest.fn().mockResolvedValue([]) },
      account: { findMany: jest.fn().mockResolvedValue([]) },
    };
    await loadAiCatalog(prisma as unknown as PrismaService, 'me', 'own', '2040-01-01');
    expect(prisma.ledger.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          archivedAt: null,
          members: { some: { userId: 'me', role: { in: ['OWNER', 'EDITOR'] } } },
        },
      }),
    );
    expect(prisma.category.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { ledgerId: { in: ['own'] } } }),
    );
    expect(prisma.account.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { userId: 'me', isTemporary: false },
        select: { id: true, name: true, institutionId: true, type: true },
      }),
    );
  });

  it('SC-AC4 omits other and type from account projection', () => {
    const catalog = buildAiCatalog(
      [],
      [],
      [{ id: 'other-card', name: 'Card', institutionId: 'other', type: 'CREDIT_CARD' }],
      'ledger',
      '2040-01-01',
    );
    expect(catalog.system).toContain('"accounts":[{"code":"A1","name":"Card"}]');
    expect(catalog.system).toContain('只說付款方式（刷卡、付現）時一律回 "?"');
    // SC-AC8 第 6 句：轉帳兩端只提機構時，要回 "?" 讓後端篩選，不能把轉帳當成銀行帳戶。
    expect(catalog.system).toContain('轉帳不代表銀行帳戶');
    expect(catalog.system).toContain('即使只有一個帳戶符合，也要回 "?"');
  });

  it('projects the standard institution name, not the internal id or other details (SC-IP8)', () => {
    const accounts = [
      {
        id: 'bank-id',
        name: 'Bank',
        institutionId: 'taishin',
        bankAccountLastDigits: '012345',
        type: 'BANK' as const,
        balance: 1000,
      },
      { id: 'cash-id', name: 'Cash', type: 'CASH' as const, institutionId: null },
    ];
    const catalog = buildAiCatalog([], [], accounts, 'ledger', '2040-01-01');
    expect(catalog.system).toContain(
      '"accounts":[{"code":"A1","name":"Bank","institution":"台新銀行"},{"code":"A2","name":"Cash"}]',
    );
    expect(catalog.system).not.toContain('012345');
    expect(catalog.system).not.toContain('bank-id');
    expect(catalog.system).not.toContain('taishin');
    expect(catalog.system).not.toContain('institutionId');
    expect(catalog.system).toContain('只說付款方式（刷卡、付現）時一律回 "?"');
  });
});
