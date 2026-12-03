import type { AccountType } from '../types/account';

/** 2s 機構目錄：API 驗證、選單、帳戶分組與 logo 共用。 */
export interface Institution {
  /** 內部代號，存進資料庫；永不重複使用（決策 479）。 */
  readonly id: string;
  /** 3 碼代碼；只有銀行、中華郵政、電子支付有值，其餘 null（決策 480）。 */
  readonly code: string | null;
  /** 標準名稱，API 回應與 AI 用這個（決策 476、486）。 */
  readonly name: string;
  readonly types: readonly AccountType[];
  /** 已處理過的別名（2r 決策 466），用於搜尋與 migration 轉換。 */
  readonly aliases: readonly string[];
  /** 只在銀行種類有效的別名，例如 richart、大戶。 */
  readonly bankOnlyAliases?: readonly string[];
  readonly retired?: true;
}

// 順序依 2s spec §4.2；信用卡種類依金管會發卡機構名單（2026-12-02 核對）。
export const INSTITUTIONS = [
  // 銀行與中華郵政
  {
    id: 'bot',
    code: '004',
    name: '臺灣銀行',
    types: ['BANK', 'CREDIT_CARD'],
    aliases: [
      '台灣銀行',
      '臺灣銀行',
      '台銀',
      '臺銀',
      '台灣銀行股份有限公司',
      '臺灣銀行股份有限公司',
    ],
  },
  {
    id: 'landbank',
    code: '005',
    name: '土地銀行',
    types: ['BANK', 'CREDIT_CARD'],
    aliases: [
      '土地銀行',
      '土銀',
      '台灣土地銀行',
      '臺灣土地銀行',
      '台灣土地銀行股份有限公司',
      '臺灣土地銀行股份有限公司',
    ],
  },
  {
    id: 'tcb',
    code: '006',
    name: '合作金庫',
    types: ['BANK', 'CREDIT_CARD'],
    aliases: [
      '合作金庫',
      '合庫',
      '合作金庫銀行',
      '合作金庫商業銀行',
      '合作金庫商業銀行股份有限公司',
    ],
  },
  {
    id: 'firstbank',
    code: '007',
    name: '第一銀行',
    types: ['BANK', 'CREDIT_CARD'],
    aliases: ['第一銀行', '一銀', '第一商業銀行', '第一商業銀行股份有限公司'],
  },
  {
    id: 'hncb',
    code: '008',
    name: '華南銀行',
    types: ['BANK', 'CREDIT_CARD'],
    aliases: ['華南', '華南銀行', '華南商業銀行', '華南商業銀行股份有限公司'],
  },
  {
    id: 'chb',
    code: '009',
    name: '彰化銀行',
    types: ['BANK', 'CREDIT_CARD'],
    aliases: ['彰化銀行', '彰銀', '彰化商業銀行', '彰化商業銀行股份有限公司'],
  },
  {
    id: 'scsb',
    code: '011',
    name: '上海商銀',
    types: ['BANK', 'CREDIT_CARD'],
    aliases: ['上海商業儲蓄銀行', '上海銀行', '上海商業儲蓄銀行股份有限公司'],
  },
  {
    id: 'fubon',
    code: '012',
    name: '台北富邦',
    types: ['BANK', 'CREDIT_CARD'],
    aliases: [
      '台北富邦',
      '臺北富邦',
      '台北富邦銀行',
      '臺北富邦銀行',
      '富邦',
      '北富銀',
      '台北富邦商業銀行',
      '臺北富邦商業銀行',
      '台北富邦商業銀行股份有限公司',
      '臺北富邦商業銀行股份有限公司',
    ],
  },
  {
    id: 'cathay',
    code: '013',
    name: '國泰世華',
    types: ['BANK', 'CREDIT_CARD'],
    aliases: [
      '國泰世華',
      '國泰世華銀行',
      '國泰',
      '國泰世華商業銀行',
      '國泰世華商業銀行股份有限公司',
    ],
  },
  {
    id: 'eximbank',
    code: '015',
    name: '輸出入銀行',
    types: ['BANK'],
    aliases: ['中國輸出入銀行'],
  },
  {
    id: 'bok',
    code: '016',
    name: '高雄銀行',
    types: ['BANK', 'CREDIT_CARD'],
    aliases: ['高雄銀', '高雄銀行股份有限公司'],
  },
  {
    id: 'megabank',
    code: '017',
    name: '兆豐銀行',
    types: ['BANK', 'CREDIT_CARD'],
    aliases: ['兆豐', '兆豐銀行', '兆豐國際商業銀行', '兆豐國際商業銀行股份有限公司'],
  },
  {
    id: 'agribank',
    code: '018',
    name: '農業金庫',
    types: ['BANK'],
    aliases: ['全國農業金庫', '全國農業金庫股份有限公司'],
  },
  {
    id: 'citibank',
    code: '021',
    name: '花旗銀行',
    types: ['BANK', 'CREDIT_CARD'],
    aliases: [
      '花旗',
      '花旗（台灣）銀行',
      '花旗（臺灣）銀行',
      '花旗(台灣)銀行',
      '花旗(臺灣)銀行',
      '花旗（台灣）商業銀行',
      '花旗（臺灣）商業銀行',
      '花旗(台灣)商業銀行',
      '花旗(臺灣)商業銀行',
      '花旗（台灣）商業銀行股份有限公司',
      '花旗（臺灣）商業銀行股份有限公司',
      '花旗(台灣)商業銀行股份有限公司',
      '花旗(臺灣)商業銀行股份有限公司',
    ],
  },
  {
    id: 'obank',
    code: '048',
    name: '王道銀行',
    types: ['BANK'],
    aliases: ['王道', 'o-bank', '王道商業銀行', '王道商業銀行股份有限公司'],
  },
  {
    id: 'tbb',
    code: '050',
    name: '臺灣企銀',
    types: ['BANK', 'CREDIT_CARD'],
    aliases: [
      '台灣企銀',
      '臺灣企銀',
      '台企銀',
      '臺企銀',
      '台灣中小企業銀行',
      '臺灣中小企業銀行',
      '台灣中小企業銀行股份有限公司',
      '臺灣中小企業銀行股份有限公司',
    ],
  },
  {
    id: 'standardchartered',
    code: '052',
    name: '渣打銀行',
    types: ['BANK', 'CREDIT_CARD'],
    aliases: ['渣打', '渣打國際商業銀行', '渣打國際商業銀行股份有限公司'],
  },
  {
    id: 'taichungbank',
    code: '053',
    name: '台中銀行',
    types: ['BANK', 'CREDIT_CARD'],
    aliases: [
      '台中銀',
      '臺中銀',
      '臺中銀行',
      '台中商業銀行',
      '臺中商業銀行',
      '台中商業銀行股份有限公司',
      '臺中商業銀行股份有限公司',
    ],
  },
  {
    id: 'kingstown',
    code: '054',
    name: '京城銀行',
    types: ['BANK'],
    aliases: ['京城', '京城商業銀行', '京城商業銀行股份有限公司'],
  },
  {
    id: 'hsbc',
    code: '081',
    name: '滙豐銀行',
    types: ['BANK', 'CREDIT_CARD'],
    aliases: [
      '匯豐',
      '滙豐',
      '匯豐銀行',
      '滙豐（台灣）',
      '滙豐（臺灣）',
      '匯豐（台灣）',
      '匯豐（臺灣）',
      '滙豐(台灣)',
      '滙豐(臺灣)',
      '匯豐(台灣)',
      '匯豐(臺灣)',
      '滙豐（台灣）商業銀行',
      '滙豐（臺灣）商業銀行',
      '匯豐（台灣）商業銀行',
      '匯豐（臺灣）商業銀行',
      '滙豐(台灣)商業銀行',
      '滙豐(臺灣)商業銀行',
      '匯豐(台灣)商業銀行',
      '匯豐(臺灣)商業銀行',
      '滙豐（台灣）商業銀行股份有限公司',
      '滙豐（臺灣）商業銀行股份有限公司',
      '匯豐（台灣）商業銀行股份有限公司',
      '匯豐（臺灣）商業銀行股份有限公司',
      '滙豐(台灣)商業銀行股份有限公司',
      '滙豐(臺灣)商業銀行股份有限公司',
      '匯豐(台灣)商業銀行股份有限公司',
      '匯豐(臺灣)商業銀行股份有限公司',
    ],
  },
  {
    id: 'taipeistar',
    code: '101',
    name: '瑞興銀行',
    types: ['BANK'],
    aliases: ['瑞興', '瑞興商業銀行', '瑞興商業銀行股份有限公司'],
  },
  {
    id: 'hwatai',
    code: '102',
    name: '華泰銀行',
    types: ['BANK', 'CREDIT_CARD'],
    aliases: ['華泰', '華泰商業銀行', '華泰商業銀行股份有限公司'],
  },
  {
    id: 'skbank',
    code: '103',
    name: '新光銀行',
    types: ['BANK', 'CREDIT_CARD'],
    aliases: [
      '新光',
      '新光銀行',
      '台灣新光商業銀行',
      '臺灣新光商業銀行',
      '台灣新光商業銀行股份有限公司',
      '臺灣新光商業銀行股份有限公司',
    ],
  },
  {
    id: 'sunnybank',
    code: '108',
    name: '陽信銀行',
    types: ['BANK', 'CREDIT_CARD'],
    aliases: ['陽信', '陽信商業銀行', '陽信商業銀行股份有限公司'],
  },
  {
    id: 'bop',
    code: '118',
    name: '板信銀行',
    types: ['BANK'],
    aliases: ['板信', '板信商業銀行', '板信商業銀行股份有限公司'],
  },
  {
    id: 'cotabank',
    code: '147',
    name: '三信銀行',
    types: ['BANK', 'CREDIT_CARD'],
    aliases: ['三信', '三信商業銀行', '三信商業銀行股份有限公司'],
  },
  {
    id: 'post',
    code: '700',
    name: '中華郵政',
    types: ['BANK'],
    aliases: ['郵局', '中華郵政', '中華郵政股份有限公司'],
  },
  {
    id: 'ubot',
    code: '803',
    name: '聯邦銀行',
    types: ['BANK', 'CREDIT_CARD'],
    aliases: ['聯邦', '聯邦銀行', '聯邦商業銀行', '聯邦商業銀行股份有限公司'],
  },
  {
    id: 'feib',
    code: '805',
    name: '遠東銀行',
    types: ['BANK', 'CREDIT_CARD'],
    aliases: ['遠東商銀', '遠東國際商業銀行', '遠東國際商業銀行股份有限公司'],
  },
  {
    id: 'yuanta',
    code: '806',
    name: '元大銀行',
    types: ['BANK', 'CREDIT_CARD'],
    aliases: ['元大', '元大商業銀行', '元大商業銀行股份有限公司'],
  },
  {
    id: 'sinopac',
    code: '807',
    name: '永豐銀行',
    types: ['BANK', 'CREDIT_CARD'],
    aliases: ['永豐', '永豐銀行', '永豐商業銀行', '永豐商業銀行股份有限公司'],
    bankOnlyAliases: ['大戶', 'dawho'],
  },
  {
    id: 'esun',
    code: '808',
    name: '玉山銀行',
    types: ['BANK', 'CREDIT_CARD'],
    aliases: ['玉山', '玉山銀行', '玉山商業銀行', '玉山商業銀行股份有限公司'],
  },
  {
    id: 'kgi',
    code: '809',
    name: '凱基銀行',
    types: ['BANK', 'CREDIT_CARD'],
    aliases: ['凱基', '凱基商業銀行', '凱基商業銀行股份有限公司'],
  },
  {
    id: 'dbs',
    code: '810',
    name: '星展銀行',
    types: ['BANK', 'CREDIT_CARD'],
    aliases: [
      '星展',
      '星展銀行',
      'dbs',
      '星展（台灣）商業銀行',
      '星展（臺灣）商業銀行',
      '星展(台灣)商業銀行',
      '星展(臺灣)商業銀行',
      '星展（台灣）商業銀行股份有限公司',
      '星展（臺灣）商業銀行股份有限公司',
      '星展(台灣)商業銀行股份有限公司',
      '星展(臺灣)商業銀行股份有限公司',
    ],
  },
  {
    id: 'taishin',
    code: '812',
    name: '台新銀行',
    types: ['BANK', 'CREDIT_CARD'],
    aliases: [
      '台新',
      '台新銀行',
      '台新國際商業銀行',
      '臺新',
      '臺新銀行',
      '臺新國際商業銀行',
      '台新國際商業銀行股份有限公司',
      '臺新國際商業銀行股份有限公司',
    ],
    bankOnlyAliases: ['richart'],
  },
  {
    id: 'entie',
    code: '816',
    name: '安泰銀行',
    types: ['BANK', 'CREDIT_CARD'],
    aliases: ['安泰', '安泰商業銀行', '安泰商業銀行股份有限公司'],
  },
  {
    id: 'ctbc',
    code: '822',
    name: '中國信託',
    types: ['BANK', 'CREDIT_CARD'],
    aliases: [
      '中信',
      '中國信託',
      '中國信託銀行',
      '中信銀行',
      'ctbc',
      '中國信託商業銀行',
      '中國信託商業銀行股份有限公司',
    ],
  },
  {
    id: 'nextbank',
    code: '823',
    name: '將來銀行',
    types: ['BANK'],
    aliases: ['將來', '將來銀行', 'next bank', '將來商業銀行', '將來商業銀行股份有限公司'],
  },
  {
    id: 'linebank',
    code: '824',
    name: '連線銀行',
    types: ['BANK'],
    aliases: ['連線銀行', 'line bank', '連線商業銀行', '連線商業銀行股份有限公司'],
  },
  {
    id: 'rakutenbank',
    code: '826',
    name: '樂天銀行',
    types: ['BANK'],
    aliases: [
      '樂天',
      '樂天銀行',
      '樂天國際銀行',
      '樂天國際商業銀行',
      '樂天國際商業銀行股份有限公司',
    ],
  },
  // 專營信用卡
  {
    id: 'amex',
    code: null,
    name: '美國運通',
    types: ['CREDIT_CARD'],
    aliases: [
      '美國運通',
      '運通',
      'american express',
      'amex',
      '台灣美國運通國際股份有限公司',
      '臺灣美國運通國際股份有限公司',
    ],
  },
  {
    id: 'rakutencard',
    code: null,
    name: '樂天信用卡',
    types: ['CREDIT_CARD'],
    aliases: [
      '樂天',
      '樂天卡',
      '樂天信用卡',
      '台灣樂天信用卡',
      '臺灣樂天信用卡',
      '台灣樂天信用卡股份有限公司',
      '臺灣樂天信用卡股份有限公司',
    ],
  },
  // 電子支付機構
  {
    id: 'linepaymoney',
    code: '387',
    name: 'LINE Pay Money',
    types: ['STORED_VALUE'],
    aliases: ['line pay money', 'line pay', '連加電子支付', '連加電子支付股份有限公司'],
  },
  {
    id: 'fullpay',
    code: '388',
    name: '全盈+PAY',
    types: ['STORED_VALUE'],
    aliases: ['全盈+pay', '全盈支付', '全盈', '全盈支付金融科技股份有限公司'],
  },
  {
    id: 'pxpay',
    code: '389',
    name: '全支付',
    types: ['STORED_VALUE'],
    aliases: ['全支付', 'px pay plus', '全支付電子支付', '全支付電子支付股份有限公司'],
  },
  {
    id: 'easywallet',
    code: '390',
    name: '悠遊付',
    types: ['STORED_VALUE'],
    aliases: ['悠遊付', 'easy wallet'],
  },
  {
    id: 'ipassmoney',
    code: '391',
    name: 'iPASS MONEY',
    types: ['STORED_VALUE'],
    aliases: ['一卡通 money', 'ipass money'],
  },
  {
    id: 'icashpay',
    code: '392',
    name: 'icash Pay',
    types: ['STORED_VALUE'],
    aliases: ['icash pay'],
  },
  {
    id: 'gamapay',
    code: '395',
    name: '橘子支付',
    types: ['STORED_VALUE'],
    aliases: ['gama pay', '橘子支行動支付', '橘子支行動支付股份有限公司'],
  },
  {
    id: 'jkopay',
    code: '396',
    name: '街口支付',
    types: ['STORED_VALUE'],
    aliases: ['街口', '街口支付', 'jkopay', 'jko pay', '街口電子支付', '街口電子支付股份有限公司'],
  },
  {
    id: 'opay',
    code: '397',
    name: '歐付寶',
    types: ['STORED_VALUE'],
    aliases: ["o'pay", '歐付寶電子支付', '歐付寶電子支付股份有限公司'],
  },
  {
    id: 'ezpay',
    code: '398',
    name: '簡單付',
    types: ['STORED_VALUE'],
    aliases: ['ezpay', '簡單行動支付', '簡單行動支付股份有限公司'],
  },
  // 電子票證（和電子支付分開）
  {
    id: 'easycard',
    code: null,
    name: '悠遊卡',
    types: ['STORED_VALUE'],
    aliases: ['悠遊卡', 'easycard'],
  },
  {
    id: 'ipass',
    code: null,
    name: '一卡通',
    types: ['STORED_VALUE'],
    aliases: ['一卡通', 'ipass'],
  },
  {
    id: 'icash',
    code: null,
    name: 'icash',
    types: ['STORED_VALUE'],
    aliases: ['icash', '愛金卡'],
  },
  { id: 'other', code: null, name: '其他', types: ['BANK', 'CREDIT_CARD'], aliases: [] },
] as const satisfies readonly Institution[];

export const OTHER_INSTITUTION_ID = 'other';
export const INSTITUTION_REQUIRED_TYPES: readonly AccountType[] = ['BANK', 'CREDIT_CARD'];

/** 銀行與信用卡機構必填（決策 503）。 */
export function isInstitutionRequired(type: AccountType | null): boolean {
  return type !== null && INSTITUTION_REQUIRED_TYPES.includes(type);
}

/** 依標準名稱與別名完全比對，停用機構仍可比對（決策 495）。 */
export function matchesInstitutionText(
  institutionId: string | null,
  text: string,
  accountType: AccountType | null,
  catalog: readonly Institution[] = INSTITUTIONS,
): boolean {
  if (institutionId === null || institutionId === OTHER_INSTITUTION_ID) return false;
  const institution = getInstitution(institutionId, catalog);
  if (!institution) return false;
  const normalized = normalizeInstitution(text);
  return [
    institution.name,
    ...institution.aliases,
    ...(accountType === 'BANK' ? (institution.bankOnlyAliases ?? []) : []),
  ].some((label) => normalizeInstitution(label) === normalized);
}

export type InstitutionId = (typeof INSTITUTIONS)[number]['id'];
export const INSTITUTION_IDS: readonly InstitutionId[] = INSTITUTIONS.map(({ id }) => id);

/** 對輸入轉換全形英數與空白，不改其他字元（2r 決策 466）。 */
function normalizeInstitution(institution: string): string {
  return institution
    .replace(/[Ａ-Ｚａ-ｚ０-９]/g, (char) => String.fromCharCode(char.charCodeAt(0) - 0xfee0))
    .replace(/\u3000/g, ' ')
    .trim()
    .replace(/[A-Z]/g, (char) => char.toLowerCase());
}

/** 依代號查詢機構；停用時仍回傳資料，供既有帳戶顯示。 */
export function getInstitution(
  id: string,
  catalog: readonly Institution[] = INSTITUTIONS,
): Institution | null {
  return catalog.find((institution) => institution.id === id) ?? null;
}

/** 種類允許該機構才回 true；不看是否停用。 */
export function isInstitutionAllowed(
  id: string,
  type: AccountType | null,
  catalog: readonly Institution[] = INSTITUTIONS,
): boolean {
  return type !== null && (getInstitution(id, catalog)?.types.includes(type) ?? false);
}

/** 「812 台新銀行」或「美國運通」。 */
export function formatInstitutionLabel(institution: Institution): string {
  return institution.code === null ? institution.name : `${institution.code} ${institution.name}`;
}

/** 依決策 480 計算符合的最高優先級；不符合時回 null。 */
function matchRank(institution: Institution, query: string, type: AccountType): number | null {
  const name = normalizeInstitution(institution.name);
  const aliases = [
    ...institution.aliases,
    ...(type === 'BANK' ? (institution.bankOnlyAliases ?? []) : []),
  ];
  if (institution.code?.startsWith(query)) return 0;
  if (name.startsWith(query)) return 1;
  if (aliases.some((alias) => alias.startsWith(query))) return 2;
  if (name.includes(query)) return 3;
  if (aliases.some((alias) => alias.includes(query))) return 4;
  return null;
}

/** 選單只回該種類允許、未停用的項目；同一優先級維持目錄順序。 */
export function searchInstitutions(
  query: string,
  type: AccountType,
  catalog: readonly Institution[] = INSTITUTIONS,
): Institution[] {
  const available = catalog.filter(
    (institution) => institution.types.includes(type) && !institution.retired,
  );
  const normalized = normalizeInstitution(query);
  if (normalized === '')
    return available.sort(
      (a, b) => Number(a.id === OTHER_INSTITUTION_ID) - Number(b.id === OTHER_INSTITUTION_ID),
    );

  const ranked: { institution: Institution; rank: number }[] = [];
  for (const institution of available) {
    const rank = matchRank(institution, normalized, type);
    if (rank !== null)
      ranked.push({ institution, rank: institution.id === OTHER_INSTITUTION_ID ? Infinity : rank });
  }
  return ranked.sort((a, b) => a.rank - b.rank).map(({ institution }) => institution);
}
