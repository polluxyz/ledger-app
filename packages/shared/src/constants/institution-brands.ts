import type { AccountType } from '../types/account';

/** 2r 機構對照表：只用於選擇 logo，不影響帳戶分組。 */
interface InstitutionBrand {
  readonly code: string;
  readonly types: readonly AccountType[];
  readonly aliases: readonly string[];
  readonly bankOnlyAliases?: readonly string[];
}

export const INSTITUTION_BRANDS = [
  {
    code: 'taishin',
    types: ['BANK', 'CREDIT_CARD'],
    aliases: ['台新', '台新銀行', '台新國際商業銀行'],
    bankOnlyAliases: ['richart'],
  },
  { code: 'cathay', types: ['BANK', 'CREDIT_CARD'], aliases: ['國泰世華', '國泰世華銀行', '國泰'] },
  {
    code: 'fubon',
    types: ['BANK', 'CREDIT_CARD'],
    aliases: ['台北富邦', '臺北富邦', '台北富邦銀行', '臺北富邦銀行', '富邦', '北富銀'],
  },
  {
    code: 'ctbc',
    types: ['BANK', 'CREDIT_CARD'],
    aliases: ['中信', '中國信託', '中國信託銀行', '中信銀行', 'ctbc'],
  },
  { code: 'esun', types: ['BANK', 'CREDIT_CARD'], aliases: ['玉山', '玉山銀行'] },
  {
    code: 'sinopac',
    types: ['BANK', 'CREDIT_CARD'],
    aliases: ['永豐', '永豐銀行'],
    bankOnlyAliases: ['大戶', 'dawho'],
  },
  { code: 'firstbank', types: ['BANK', 'CREDIT_CARD'], aliases: ['第一銀行', '一銀'] },
  { code: 'tcb', types: ['BANK', 'CREDIT_CARD'], aliases: ['合作金庫', '合庫', '合作金庫銀行'] },
  {
    code: 'megabank',
    types: ['BANK', 'CREDIT_CARD'],
    aliases: ['兆豐', '兆豐銀行', '兆豐國際商業銀行'],
  },
  { code: 'hncb', types: ['BANK', 'CREDIT_CARD'], aliases: ['華南', '華南銀行'] },
  {
    code: 'bot',
    types: ['BANK', 'CREDIT_CARD'],
    aliases: ['台灣銀行', '臺灣銀行', '台銀', '臺銀'],
  },
  {
    code: 'landbank',
    types: ['BANK', 'CREDIT_CARD'],
    aliases: ['土地銀行', '土銀', '台灣土地銀行', '臺灣土地銀行'],
  },
  { code: 'chb', types: ['BANK', 'CREDIT_CARD'], aliases: ['彰化銀行', '彰銀'] },
  {
    code: 'tbb',
    types: ['BANK', 'CREDIT_CARD'],
    aliases: ['台灣企銀', '臺灣企銀', '台企銀', '臺企銀', '台灣中小企業銀行', '臺灣中小企業銀行'],
  },
  { code: 'ubot', types: ['BANK', 'CREDIT_CARD'], aliases: ['聯邦', '聯邦銀行'] },
  { code: 'dbs', types: ['BANK', 'CREDIT_CARD'], aliases: ['星展', '星展銀行', 'dbs'] },
  { code: 'skbank', types: ['BANK', 'CREDIT_CARD'], aliases: ['新光', '新光銀行'] },
  { code: 'linebank', types: ['BANK'], aliases: ['連線銀行', 'line bank'] },
  {
    code: 'rakutenbank',
    types: ['BANK'],
    aliases: ['樂天', '樂天銀行', '樂天國際銀行', '樂天國際商業銀行'],
  },
  { code: 'nextbank', types: ['BANK'], aliases: ['將來', '將來銀行', 'next bank'] },
  { code: 'post', types: ['BANK'], aliases: ['郵局', '中華郵政'] },
  { code: 'rakutencard', types: ['CREDIT_CARD'], aliases: ['樂天', '樂天卡', '樂天信用卡'] },
  {
    code: 'amex',
    types: ['CREDIT_CARD'],
    aliases: ['美國運通', '運通', 'american express', 'amex'],
  },
  { code: 'jkopay', types: ['STORED_VALUE'], aliases: ['街口', '街口支付', 'jkopay', 'jko pay'] },
  { code: 'pxpay', types: ['STORED_VALUE'], aliases: ['全支付', 'px pay plus'] },
  { code: 'fullpay', types: ['STORED_VALUE'], aliases: ['全盈+pay', '全盈支付', '全盈'] },
  { code: 'linepaymoney', types: ['STORED_VALUE'], aliases: ['line pay money', 'line pay'] },
  { code: 'easycard', types: ['STORED_VALUE'], aliases: ['悠遊卡', 'easycard'] },
  { code: 'easywallet', types: ['STORED_VALUE'], aliases: ['悠遊付', 'easy wallet'] },
  {
    code: 'ipass',
    types: ['STORED_VALUE'],
    aliases: ['一卡通', 'ipass', '一卡通 money', 'ipass money'],
  },
  { code: 'icash', types: ['STORED_VALUE'], aliases: ['icash', 'icash pay', '愛金卡'] },
] as const satisfies readonly InstitutionBrand[];

export type InstitutionBrandCode = (typeof INSTITUTION_BRANDS)[number]['code'];

/** 對輸入轉換全形英數與空白，不改其他字元。 */
function normalizeInstitution(institution: string): string {
  return institution
    .replace(/[Ａ-Ｚａ-ｚ０-９]/g, (char) => String.fromCharCode(char.charCodeAt(0) - 0xfee0))
    .replace(/\u3000/g, ' ')
    .trim()
    .replace(/[A-Z]/g, (char) => char.toLowerCase());
}

/** 只在允許的種類內完全比對，沒有唯一代號時回傳 null。 */
export function matchInstitutionBrand(
  institution: string | null,
  type: AccountType | null,
): InstitutionBrandCode | null {
  if (institution === null || type === null || type === 'CASH') return null;
  const normalized = normalizeInstitution(institution);
  let match: InstitutionBrandCode | null = null;
  for (const entry of INSTITUTION_BRANDS) {
    const brand: InstitutionBrand = entry;
    if (!brand.types.includes(type)) continue;
    if (
      brand.aliases.includes(normalized) ||
      (type === 'BANK' && brand.bankOnlyAliases?.includes(normalized))
    ) {
      if (match !== null) return null;
      match = entry.code;
    }
  }
  return match;
}
