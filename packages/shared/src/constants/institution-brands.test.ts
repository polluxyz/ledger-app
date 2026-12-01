import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { INSTITUTION_BRANDS, matchInstitutionBrand } from './institution-brands.ts';
import type { AccountType } from '../types/account';

/** 逐列驗證 spec 2r §4.2 的別名與種類，並涵蓋 SC-IL1 的邊界。 */
describe('matchInstitutionBrand（SC-IL1）', () => {
  it('taishin：所有別名與種類', () => {
    for (const alias of ['台新', '台新銀行', '台新國際商業銀行']) {
      assert.equal(matchInstitutionBrand(alias, 'BANK'), 'taishin');
      assert.equal(matchInstitutionBrand(alias, 'CREDIT_CARD'), 'taishin');
    }
    assert.equal(matchInstitutionBrand('richart', 'BANK'), 'taishin');
    assert.equal(matchInstitutionBrand('richart', 'CREDIT_CARD'), null);
  });
  it('cathay：所有別名與種類', () => {
    for (const alias of ['國泰世華', '國泰世華銀行', '國泰']) {
      assert.equal(matchInstitutionBrand(alias, 'BANK'), 'cathay');
      assert.equal(matchInstitutionBrand(alias, 'CREDIT_CARD'), 'cathay');
    }
  });
  it('fubon：所有別名與種類', () => {
    for (const alias of [
      '台北富邦',
      '臺北富邦',
      '台北富邦銀行',
      '臺北富邦銀行',
      '富邦',
      '北富銀',
    ]) {
      assert.equal(matchInstitutionBrand(alias, 'BANK'), 'fubon');
      assert.equal(matchInstitutionBrand(alias, 'CREDIT_CARD'), 'fubon');
    }
  });
  it('ctbc：所有別名與種類', () => {
    for (const alias of ['中信', '中國信託', '中國信託銀行', '中信銀行', 'ctbc']) {
      assert.equal(matchInstitutionBrand(alias, 'BANK'), 'ctbc');
      assert.equal(matchInstitutionBrand(alias, 'CREDIT_CARD'), 'ctbc');
    }
  });
  it('esun：所有別名與種類', () => {
    for (const alias of ['玉山', '玉山銀行']) {
      assert.equal(matchInstitutionBrand(alias, 'BANK'), 'esun');
      assert.equal(matchInstitutionBrand(alias, 'CREDIT_CARD'), 'esun');
    }
  });
  it('sinopac：所有別名與種類', () => {
    for (const alias of ['永豐', '永豐銀行']) {
      assert.equal(matchInstitutionBrand(alias, 'BANK'), 'sinopac');
      assert.equal(matchInstitutionBrand(alias, 'CREDIT_CARD'), 'sinopac');
    }
    assert.equal(matchInstitutionBrand('大戶', 'BANK'), 'sinopac');
    assert.equal(matchInstitutionBrand('大戶', 'CREDIT_CARD'), null);
    assert.equal(matchInstitutionBrand('dawho', 'BANK'), 'sinopac');
    assert.equal(matchInstitutionBrand('dawho', 'CREDIT_CARD'), null);
  });
  it('firstbank：所有別名與種類', () => {
    for (const alias of ['第一銀行', '一銀']) {
      assert.equal(matchInstitutionBrand(alias, 'BANK'), 'firstbank');
      assert.equal(matchInstitutionBrand(alias, 'CREDIT_CARD'), 'firstbank');
    }
  });
  it('tcb：所有別名與種類', () => {
    for (const alias of ['合作金庫', '合庫', '合作金庫銀行']) {
      assert.equal(matchInstitutionBrand(alias, 'BANK'), 'tcb');
      assert.equal(matchInstitutionBrand(alias, 'CREDIT_CARD'), 'tcb');
    }
  });
  it('megabank：所有別名與種類', () => {
    for (const alias of ['兆豐', '兆豐銀行', '兆豐國際商業銀行']) {
      assert.equal(matchInstitutionBrand(alias, 'BANK'), 'megabank');
      assert.equal(matchInstitutionBrand(alias, 'CREDIT_CARD'), 'megabank');
    }
  });
  it('hncb：所有別名與種類', () => {
    for (const alias of ['華南', '華南銀行']) {
      assert.equal(matchInstitutionBrand(alias, 'BANK'), 'hncb');
      assert.equal(matchInstitutionBrand(alias, 'CREDIT_CARD'), 'hncb');
    }
  });
  it('bot：所有別名與種類', () => {
    for (const alias of ['台灣銀行', '臺灣銀行', '台銀', '臺銀']) {
      assert.equal(matchInstitutionBrand(alias, 'BANK'), 'bot');
      assert.equal(matchInstitutionBrand(alias, 'CREDIT_CARD'), 'bot');
    }
  });
  it('landbank：所有別名與種類', () => {
    for (const alias of ['土地銀行', '土銀', '台灣土地銀行', '臺灣土地銀行']) {
      assert.equal(matchInstitutionBrand(alias, 'BANK'), 'landbank');
      assert.equal(matchInstitutionBrand(alias, 'CREDIT_CARD'), 'landbank');
    }
  });
  it('chb：所有別名與種類', () => {
    for (const alias of ['彰化銀行', '彰銀']) {
      assert.equal(matchInstitutionBrand(alias, 'BANK'), 'chb');
      assert.equal(matchInstitutionBrand(alias, 'CREDIT_CARD'), 'chb');
    }
  });
  it('tbb：所有別名與種類', () => {
    for (const alias of [
      '台灣企銀',
      '臺灣企銀',
      '台企銀',
      '臺企銀',
      '台灣中小企業銀行',
      '臺灣中小企業銀行',
    ]) {
      assert.equal(matchInstitutionBrand(alias, 'BANK'), 'tbb');
      assert.equal(matchInstitutionBrand(alias, 'CREDIT_CARD'), 'tbb');
    }
  });
  it('ubot：所有別名與種類', () => {
    for (const alias of ['聯邦', '聯邦銀行']) {
      assert.equal(matchInstitutionBrand(alias, 'BANK'), 'ubot');
      assert.equal(matchInstitutionBrand(alias, 'CREDIT_CARD'), 'ubot');
    }
  });
  it('dbs：所有別名與種類', () => {
    for (const alias of ['星展', '星展銀行', 'dbs']) {
      assert.equal(matchInstitutionBrand(alias, 'BANK'), 'dbs');
      assert.equal(matchInstitutionBrand(alias, 'CREDIT_CARD'), 'dbs');
    }
  });
  it('skbank：所有別名與種類', () => {
    for (const alias of ['新光', '新光銀行']) {
      assert.equal(matchInstitutionBrand(alias, 'BANK'), 'skbank');
      assert.equal(matchInstitutionBrand(alias, 'CREDIT_CARD'), 'skbank');
    }
  });
  it('linebank：所有別名與種類', () => {
    for (const alias of ['連線銀行', 'line bank']) {
      assert.equal(matchInstitutionBrand(alias, 'BANK'), 'linebank');
    }
  });
  it('rakutenbank：所有別名與種類', () => {
    for (const alias of ['樂天', '樂天銀行', '樂天國際銀行', '樂天國際商業銀行']) {
      assert.equal(matchInstitutionBrand(alias, 'BANK'), 'rakutenbank');
    }
  });
  it('nextbank：所有別名與種類', () => {
    for (const alias of ['將來', '將來銀行', 'next bank']) {
      assert.equal(matchInstitutionBrand(alias, 'BANK'), 'nextbank');
    }
  });
  it('post：所有別名與種類', () => {
    for (const alias of ['郵局', '中華郵政']) {
      assert.equal(matchInstitutionBrand(alias, 'BANK'), 'post');
    }
  });
  it('rakutencard：所有別名與種類', () => {
    for (const alias of ['樂天', '樂天卡', '樂天信用卡']) {
      assert.equal(matchInstitutionBrand(alias, 'CREDIT_CARD'), 'rakutencard');
    }
  });
  it('amex：所有別名與種類', () => {
    for (const alias of ['美國運通', '運通', 'american express', 'amex']) {
      assert.equal(matchInstitutionBrand(alias, 'CREDIT_CARD'), 'amex');
    }
  });
  it('jkopay：所有別名與種類', () => {
    for (const alias of ['街口', '街口支付', 'jkopay', 'jko pay']) {
      assert.equal(matchInstitutionBrand(alias, 'STORED_VALUE'), 'jkopay');
    }
  });
  it('pxpay：所有別名與種類', () => {
    for (const alias of ['全支付', 'px pay plus']) {
      assert.equal(matchInstitutionBrand(alias, 'STORED_VALUE'), 'pxpay');
    }
  });
  it('fullpay：所有別名與種類', () => {
    for (const alias of ['全盈+pay', '全盈支付', '全盈']) {
      assert.equal(matchInstitutionBrand(alias, 'STORED_VALUE'), 'fullpay');
    }
  });
  it('linepaymoney：所有別名與種類', () => {
    for (const alias of ['line pay money', 'line pay']) {
      assert.equal(matchInstitutionBrand(alias, 'STORED_VALUE'), 'linepaymoney');
    }
  });
  it('easycard：所有別名與種類', () => {
    for (const alias of ['悠遊卡', 'easycard']) {
      assert.equal(matchInstitutionBrand(alias, 'STORED_VALUE'), 'easycard');
    }
  });
  it('easywallet：所有別名與種類', () => {
    for (const alias of ['悠遊付', 'easy wallet']) {
      assert.equal(matchInstitutionBrand(alias, 'STORED_VALUE'), 'easywallet');
    }
  });
  it('ipass：所有別名與種類', () => {
    for (const alias of ['一卡通', 'ipass', '一卡通 money', 'ipass money']) {
      assert.equal(matchInstitutionBrand(alias, 'STORED_VALUE'), 'ipass');
    }
  });
  it('icash：所有別名與種類', () => {
    for (const alias of ['icash', 'icash pay', '愛金卡']) {
      assert.equal(matchInstitutionBrand(alias, 'STORED_VALUE'), 'icash');
    }
  });
  it('全形英數、空白與英文大小寫', () => {
    assert.equal(matchInstitutionBrand('　ＣＴＢＣ　', 'BANK'), 'ctbc');
    assert.equal(matchInstitutionBrand(' 台新 ', 'BANK'), 'taishin');
    assert.equal(matchInstitutionBrand('ＬＩＮＥ　ＢＡＮＫ', 'BANK'), 'linebank');
  });

  it('不做部分或模糊比對', () => {
    for (const alias of ['台新銀行信用卡', '台', '台新 銀行', '']) {
      assert.equal(matchInstitutionBrand(alias, 'BANK'), null);
    }
  });

  it('樂天依種類區分', () => {
    assert.equal(matchInstitutionBrand('樂天', 'BANK'), 'rakutenbank');
    assert.equal(matchInstitutionBrand('樂天', 'CREDIT_CARD'), 'rakutencard');
    assert.equal(matchInstitutionBrand('樂天', 'STORED_VALUE'), null);
  });

  it('空值、現金與不允許的種類', () => {
    assert.equal(matchInstitutionBrand(null, 'BANK'), null);
    assert.equal(matchInstitutionBrand('台新', null), null);
    assert.equal(matchInstitutionBrand('台新', 'CASH'), null);
    assert.equal(matchInstitutionBrand('台新', 'STORED_VALUE'), null);
    assert.equal(matchInstitutionBrand('街口', 'BANK'), null);
    assert.equal(matchInstitutionBrand('連線銀行', 'CREDIT_CARD'), null);
  });
});

/** 逐種類檢查別名唯一性，並檢查對照表已完成正規化（SC-IL2）。 */
describe('INSTITUTION_BRANDS（SC-IL2）', () => {
  it('31 個不重複的代號', () => {
    assert.equal(INSTITUTION_BRANDS.length, 31);
    assert.equal(new Set(INSTITUTION_BRANDS.map((brand) => brand.code)).size, 31);
  });

  const types: AccountType[] = ['BANK', 'CREDIT_CARD', 'STORED_VALUE', 'CASH'];
  for (const type of types) {
    it(`種類 ${type} 的別名不重複且已處理`, () => {
      const seen = new Set<string>();
      for (const brand of INSTITUTION_BRANDS) {
        const allowedTypes: readonly AccountType[] = brand.types;
        if (!allowedTypes.includes(type)) continue;
        const aliases = [
          ...brand.aliases,
          ...(type === 'BANK' && 'bankOnlyAliases' in brand ? brand.bankOnlyAliases : []),
        ];
        for (const alias of aliases) {
          assert.equal(alias, alias.trim());
          assert.doesNotMatch(alias, /[Ａ-Ｚａ-ｚ０-９\u3000A-Z]/);
          assert.ok(!seen.has(alias), `重複別名：${alias}`);
          seen.add(alias);
          assert.equal(matchInstitutionBrand(alias, type), brand.code);
        }
      }
    });
  }
});
