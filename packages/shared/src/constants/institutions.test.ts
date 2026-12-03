import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  INSTITUTIONS,
  INSTITUTION_IDS,
  formatInstitutionLabel,
  getInstitution,
  isInstitutionAllowed,
  searchInstitutions,
  matchesInstitutionText,
  isInstitutionRequired,
} from './institutions.ts';
import type { Institution, InstitutionId } from './institutions.ts';
import type { AccountType } from '../types/account';

const catalog: readonly Institution[] = INSTITUTIONS;
const types: readonly AccountType[] = ['BANK', 'CREDIT_CARD', 'STORED_VALUE', 'CASH'];

/** 測試用查詢：只取代號，讓斷言也能檢查順序。 */
function searchIds(query: string, type: AccountType, entries = catalog): string[] {
  return searchInstitutions(query, type, entries).map(({ id }) => id);
}

/** 檢查目錄結構、種類與 migration 完全比對時的唯一性。 */
describe('INSTITUTIONS（SC-IP2）', () => {
  it('代號格式正確且不重複，INSTITUTION_IDS 與目錄一致', () => {
    assert.deepEqual(
      INSTITUTION_IDS,
      catalog.map(({ id }) => id),
    );
    assert.equal(new Set(INSTITUTION_IDS).size, catalog.length);
    for (const { id } of catalog) assert.match(id, /^[a-z0-9]{2,30}$/);
  });

  it('代碼為 3 碼且不重複，專營信用卡與票證沒有代碼', () => {
    const noCode = ['amex', 'rakutencard', 'easycard', 'ipass', 'icash', 'other'];
    assert.deepEqual(
      catalog.filter(({ code }) => code === null).map(({ id }) => id),
      noCode,
    );
    const seen = new Set<string>();
    for (const { id, code, types } of catalog) {
      if (code === null) continue;
      assert.ok(types.includes('BANK') || types.includes('STORED_VALUE'), id);
      assert.match(code, /^[0-9]{3}$/);
      assert.ok(!seen.has(code), `重複代碼：${code}`);
      seen.add(code);
    }
  });

  it('每筆至少允許 1 種種類且不含 CASH', () => {
    for (const entry of catalog) {
      assert.ok(entry.types.length >= 1, entry.id);
      assert.ok(!entry.types.includes('CASH'), entry.id);
    }
  });

  it('中華郵政、輸出入銀行與 3 家純網銀不允許信用卡', () => {
    for (const id of ['post', 'eximbank', 'nextbank', 'linebank', 'rakutenbank']) {
      assert.equal(isInstitutionAllowed(id, 'BANK'), true, id);
      assert.equal(isInstitutionAllowed(id, 'CREDIT_CARD'), false, id);
    }
  });

  it('第一版沒有停用項目', () => {
    assert.ok(catalog.every((entry) => !entry.retired));
  });

  it('官方發卡名單含高雄、華泰、三信銀行，共 32 個發卡機構及其他', () => {
    for (const id of ['bok', 'hwatai', 'cotabank']) {
      assert.equal(isInstitutionAllowed(id, 'CREDIT_CARD'), true, id);
    }
    assert.equal(searchIds('', 'CREDIT_CARD').length, 33);
  });

  it('票證與錢包共用的公司全名不作為任何機構的別名', () => {
    for (const entry of catalog) {
      for (const name of ['悠遊卡股份有限公司', '一卡通票證股份有限公司', '愛金卡股份有限公司']) {
        assert.ok(!entry.aliases.includes(name), entry.id);
        assert.ok(!entry.bankOnlyAliases?.includes(name), entry.id);
      }
    }
  });

  for (const type of types) {
    it(`種類 ${type} 的名稱與別名沒有歧義，且別名已處理`, () => {
      const owners = new Map<string, string>();
      for (const entry of catalog) {
        if (!entry.types.includes(type)) continue;
        const aliases = [
          ...entry.aliases,
          ...(type === 'BANK' ? (entry.bankOnlyAliases ?? []) : []),
        ];
        assert.equal(new Set(aliases).size, aliases.length, entry.id);
        for (const alias of aliases) {
          assert.equal(alias, alias.trim());
          assert.doesNotMatch(alias, /[Ａ-Ｚａ-ｚ０-９\u3000A-Z]/);
          assert.ok(alias.length > 0, entry.id);
        }
        // 同一代號的名稱也可能是它的別名；只有跨代號重複才會使轉換有歧義。
        for (const label of [entry.name.trim().toLowerCase(), ...aliases]) {
          const owner = owners.get(label);
          assert.ok(
            owner === undefined || owner === entry.id,
            `重複名稱或別名：${label}（${owner}、${entry.id}）`,
          );
          owners.set(label, entry.id);
          assert.ok(searchIds(label, type).includes(entry.id), `${entry.id}：${label}`);
        }
      }
    });
  }
});

/** 保留 2r 全部 31 個代號與別名；錢包別名改歸各自的電子支付機構。 */
describe('2r 既有代號與別名', () => {
  const bankAndCard = ['BANK', 'CREDIT_CARD'] as const;
  const bank = ['BANK'] as const;
  const card = ['CREDIT_CARD'] as const;
  const storedValue = ['STORED_VALUE'] as const;
  const legacy: readonly [InstitutionId, readonly AccountType[], readonly string[]][] = [
    ['taishin', bankAndCard, ['台新', '台新銀行', '台新國際商業銀行']],
    ['cathay', bankAndCard, ['國泰世華', '國泰世華銀行', '國泰']],
    [
      'fubon',
      bankAndCard,
      ['台北富邦', '臺北富邦', '台北富邦銀行', '臺北富邦銀行', '富邦', '北富銀'],
    ],
    ['ctbc', bankAndCard, ['中信', '中國信託', '中國信託銀行', '中信銀行', 'ctbc']],
    ['esun', bankAndCard, ['玉山', '玉山銀行']],
    ['sinopac', bankAndCard, ['永豐', '永豐銀行']],
    ['firstbank', bankAndCard, ['第一銀行', '一銀']],
    ['tcb', bankAndCard, ['合作金庫', '合庫', '合作金庫銀行']],
    ['megabank', bankAndCard, ['兆豐', '兆豐銀行', '兆豐國際商業銀行']],
    ['hncb', bankAndCard, ['華南', '華南銀行']],
    ['bot', bankAndCard, ['台灣銀行', '臺灣銀行', '台銀', '臺銀']],
    ['landbank', bankAndCard, ['土地銀行', '土銀', '台灣土地銀行', '臺灣土地銀行']],
    ['chb', bankAndCard, ['彰化銀行', '彰銀']],
    [
      'tbb',
      bankAndCard,
      ['台灣企銀', '臺灣企銀', '台企銀', '臺企銀', '台灣中小企業銀行', '臺灣中小企業銀行'],
    ],
    ['ubot', bankAndCard, ['聯邦', '聯邦銀行']],
    ['dbs', bankAndCard, ['星展', '星展銀行', 'dbs']],
    ['skbank', bankAndCard, ['新光', '新光銀行']],
    ['linebank', bank, ['連線銀行', 'line bank']],
    ['rakutenbank', bank, ['樂天', '樂天銀行', '樂天國際銀行', '樂天國際商業銀行']],
    ['nextbank', bank, ['將來', '將來銀行', 'next bank']],
    ['post', bank, ['郵局', '中華郵政']],
    ['rakutencard', card, ['樂天', '樂天卡', '樂天信用卡']],
    ['amex', card, ['美國運通', '運通', 'american express', 'amex']],
    ['jkopay', storedValue, ['街口', '街口支付', 'jkopay', 'jko pay']],
    ['pxpay', storedValue, ['全支付', 'px pay plus']],
    ['fullpay', storedValue, ['全盈+pay', '全盈支付', '全盈']],
    ['linepaymoney', storedValue, ['line pay money', 'line pay']],
    ['easycard', storedValue, ['悠遊卡', 'easycard']],
    ['easywallet', storedValue, ['悠遊付', 'easy wallet']],
    ['ipass', storedValue, ['一卡通', 'ipass']],
    ['icash', storedValue, ['icash', '愛金卡']],
  ];

  for (const [id, allowedTypes, aliases] of legacy) {
    it(`${id}：保留原代號、別名與允許的種類`, () => {
      const entry = getInstitution(id);
      assert.ok(entry);
      for (const alias of aliases) {
        assert.ok(entry.aliases.includes(alias), `${id}：${alias}`);
        for (const type of allowedTypes) assert.ok(searchIds(alias, type).includes(id));
      }
    });
  }

  it('錢包別名移至對應的電子支付機構，不再出現在票證的別名', () => {
    for (const [alias, id, ticket] of [
      ['一卡通 money', 'ipassmoney', 'ipass'],
      ['ipass money', 'ipassmoney', 'ipass'],
      ['icash pay', 'icashpay', 'icash'],
    ] as const) {
      assert.ok(getInstitution(id)?.aliases.includes(alias));
      assert.ok(!getInstitution(ticket)?.aliases.includes(alias));
      assert.deepEqual(searchIds(alias, 'STORED_VALUE'), [id]);
    }
  });

  it('Richart、大戶、dawho 只限銀行種類', () => {
    for (const [alias, id] of [
      ['richart', 'taishin'],
      ['大戶', 'sinopac'],
      ['dawho', 'sinopac'],
    ] as const) {
      assert.ok(getInstitution(id)?.bankOnlyAliases?.includes(alias));
      assert.deepEqual(searchIds(alias, 'BANK'), [id]);
      assert.deepEqual(searchIds(alias, 'CREDIT_CARD'), []);
    }
  });
});

/** 驗證查詢與種類判斷不受停用影響，選單才排除停用項目。 */
describe('getInstitution 與 isInstitutionAllowed（決策 479）', () => {
  it('查詢依內部代號完全比對，找不到回 null', () => {
    assert.equal(getInstitution('taishin')?.name, '台新銀行');
    assert.equal(getInstitution('TAISHIN'), null);
    assert.equal(getInstitution('812'), null);
    assert.equal(getInstitution('不明機構'), null);
  });

  it('只有目錄存在且相容的代號才允許', () => {
    assert.equal(isInstitutionAllowed('taishin', 'BANK'), true);
    assert.equal(isInstitutionAllowed('taishin', 'CREDIT_CARD'), true);
    assert.equal(isInstitutionAllowed('taishin', 'STORED_VALUE'), false);
    assert.equal(isInstitutionAllowed('taishin', 'CASH'), false);
    assert.equal(isInstitutionAllowed('taishin', null), false);
    assert.equal(isInstitutionAllowed('missing', 'BANK'), false);
  });

  it('停用仍能查詢與判斷相容性，但不出現在選單', () => {
    const retired: Institution = {
      id: 'retiredbank',
      code: '111',
      name: '停用銀行',
      types: ['BANK'],
      aliases: [],
      retired: true,
    };
    const active: Institution = {
      id: 'activebank',
      code: '112',
      name: '有效銀行',
      types: ['BANK'],
      aliases: [],
    };
    const entries = [retired, active];
    assert.equal(getInstitution(retired.id, entries), retired);
    assert.equal(isInstitutionAllowed(retired.id, 'BANK', entries), true);
    assert.equal(isInstitutionAllowed(retired.id, 'CREDIT_CARD', entries), false);
    assert.deepEqual(searchIds('', 'BANK', entries), [active.id]);
    assert.deepEqual(searchIds('111', 'BANK', entries), []);
    assert.deepEqual(searchIds('停用銀行', 'BANK', entries), []);
  });
});

/** 驗證選單搜尋的正規化、排序、過濾和空查詢。 */
describe('searchInstitutions（SC-IP3）', () => {
  for (const query of ['812', '８１２', '台新', 'Richart']) {
    it(`銀行搜尋 ${query} 第一筆是 taishin`, () => {
      assert.equal(searchIds(query, 'BANK')[0], 'taishin');
    });
  }

  it('代碼開頭為 81 的銀行依代碼排列，不比對代碼中間', () => {
    assert.deepEqual(searchIds('81', 'BANK'), ['dbs', 'taishin', 'entie']);
  });

  it('樂天依種類區分，專營信用卡的監理代號不提供搜尋', () => {
    assert.deepEqual(searchIds('樂天', 'CREDIT_CARD'), ['rakutencard']);
    assert.deepEqual(searchIds('樂天', 'BANK'), ['rakutenbank']);
    assert.deepEqual(searchIds('樂天', 'STORED_VALUE'), []);
    assert.deepEqual(searchIds('960', 'CREDIT_CARD'), []);
    assert.deepEqual(searchIds('975', 'CREDIT_CARD'), []);
  });

  it('全形字、大小寫與前後空白依 2r 決策 466 處理', () => {
    assert.deepEqual(searchIds('　ＣＴＢＣ　', 'BANK'), ['ctbc']);
    assert.equal(searchIds(' 台新 ', 'BANK')[0], 'taishin');
    assert.deepEqual(searchIds('ＬＩＮＥ　ＢＡＮＫ', 'BANK'), ['linebank']);
    assert.deepEqual(searchIds('　ＬＩＮＥ　ＰＡＹ　ＭＯＮＥＹ　', 'STORED_VALUE'), [
      'linepaymoney',
    ]);
  });

  it('名稱和別名支援部分比對，不任意刪字或空白', () => {
    assert.ok(searchIds('台', 'BANK').includes('taishin'));
    assert.ok(searchIds('新銀行', 'BANK').includes('taishin'));
    assert.deepEqual(searchIds('台新銀行信用卡', 'BANK'), []);
    assert.deepEqual(searchIds('台新 銀行', 'BANK'), []);
  });

  it('不回傳種類不相容的項目', () => {
    assert.deepEqual(searchIds('台新', 'CASH'), []);
    assert.deepEqual(searchIds('台新', 'STORED_VALUE'), []);
    assert.deepEqual(searchIds('街口', 'BANK'), []);
    assert.deepEqual(searchIds('連線銀行', 'CREDIT_CARD'), []);
  });

  for (const type of types) {
    it(`${type} 空查詢回所有可選項目，維持目錄順序`, () => {
      const expected = catalog
        .filter((entry) => entry.types.includes(type) && !entry.retired)
        .map(({ id }) => id);
      assert.deepEqual(searchIds('', type), expected);
      assert.deepEqual(searchIds('　 ', type), expected);
    });
  }

  it('符合多級時取最高優先級，同級依目錄順序而非代碼或名稱排序', () => {
    const entries: Institution[] = [
      {
        id: 'aliasContains',
        code: '101',
        name: '其他銀行',
        aliases: ['舊81銀行'],
        types: ['BANK'],
      },
      { id: 'nameContains', code: '102', name: '中81銀行', aliases: [], types: ['BANK'] },
      { id: 'aliasPrefix', code: '103', name: '地區81銀行', aliases: ['81商銀'], types: ['BANK'] },
      { id: 'namePrefixB', code: '104', name: '81乙銀行', aliases: ['81乙'], types: ['BANK'] },
      { id: 'codePrefixB', code: '819', name: '81星銀行', aliases: [], types: ['BANK'] },
      { id: 'namePrefixA', code: '105', name: '81甲銀行', aliases: [], types: ['BANK'] },
      { id: 'codePrefixA', code: '810', name: '星銀行', aliases: [], types: ['BANK'] },
      { id: 'codeContains', code: '181', name: '無關銀行', aliases: [], types: ['BANK'] },
    ];
    assert.deepEqual(searchIds('81', 'BANK', entries), [
      'codePrefixB',
      'codePrefixA',
      'namePrefixB',
      'namePrefixA',
      'aliasPrefix',
      'nameContains',
      'aliasContains',
    ]);
  });
});

/** 驗證選單的顯示格式，不把監理代號或內部代號當成代碼。 */
describe('formatInstitutionLabel（SC-IP3）', () => {
  it('有代碼顯示代碼與名稱；沒有代碼只顯示名稱', () => {
    for (const [id, label] of [
      ['taishin', '812 台新銀行'],
      ['amex', '美國運通'],
      ['jkopay', '396 街口支付'],
      ['easycard', '悠遊卡'],
    ] as const) {
      const entry = getInstitution(id);
      assert.ok(entry);
      assert.equal(formatInstitutionLabel(entry), label);
    }
  });
});

/** SC-AC1：機構完全比對與必填規則。 */
describe('SC-AC1', () => {
  it('完全比對標準名稱與別名，含停用機構', () => {
    for (const text of ['國泰', '國泰世華', ' 國泰世華銀行 '])
      assert.equal(matchesInstitutionText('cathay', text, 'BANK'), true);
    for (const text of ['國泰人壽', '國'])
      assert.equal(matchesInstitutionText('cathay', text, 'BANK'), false);
    assert.equal(matchesInstitutionText('taishin', 'richart', 'BANK'), true);
    assert.equal(matchesInstitutionText('taishin', 'richart', 'CREDIT_CARD'), false);
    assert.equal(matchesInstitutionText('rakutenbank', '樂天', 'BANK'), true);
    assert.equal(matchesInstitutionText('rakutencard', '樂天', 'CREDIT_CARD'), true);
    assert.equal(matchesInstitutionText('other', '其他', 'BANK'), false);
    const retired = catalog.map((entry) => ({ ...entry, retired: true as const }));
    assert.equal(matchesInstitutionText('cathay', '國泰', 'BANK', retired), true);
  });
  it('其他排最後，僅銀行與信用卡必填', () => {
    for (const type of ['BANK', 'CREDIT_CARD'] as const) {
      assert.equal(searchIds('', type).at(-1), 'other');
      assert.equal(
        searchIds('其', type, [
          { id: 'other', code: null, name: '其他', types: [type], aliases: [] },
          { id: 'bank', code: null, name: '某其他銀行', types: [type], aliases: [] },
        ]).at(-1),
        'other',
      );
      assert.equal(isInstitutionRequired(type), true);
    }
    assert.ok(!searchIds('', 'STORED_VALUE').includes('other'));
    assert.equal(isInstitutionRequired('STORED_VALUE'), false);
    assert.equal(isInstitutionRequired('CASH'), false);
    assert.equal(isInstitutionRequired(null), false);
  });
});
