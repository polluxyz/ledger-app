/** 審核示範使用的虛構來源與草稿。 */
import type {
  DraftFields,
  EditableReviewType,
  ReviewAmount,
  ReviewBatch,
  ReviewDocument,
  ReviewReceipt,
} from './review-service';

export const EXAMPLE_ACCOUNT = '霧峰銀行・遠行卡';
export const EXAMPLE_CATEGORY = '旅遊花費';
export const EXAMPLE_ACCOUNTS = ['信用卡', '銀行存款', '電子票證', EXAMPLE_ACCOUNT];
export const EXAMPLE_CATEGORIES = [
  '交通',
  '餐飲',
  '日用品',
  '其他支出',
  '其他收入',
  EXAMPLE_CATEGORY,
];

export interface FixtureDocument extends ReviewDocument {
  masked: boolean[];
  checked: boolean[];
  revision: number;
  suggested: boolean;
}

export interface FixtureRow extends DraftFields {
  type?: EditableReviewType;
  transferAccountId?: string;
  pairedWith?: string;
  linkedTransferId?: string;
  receipt?: ReviewReceipt;
  id: string;
  documentId: string;
  page: number;
  positions: string[];
  money: ReviewAmount | null;
  sourceMoney: ReviewAmount | null;
  duplicateReference: string | null;
  group: string | null;
  exception: string | null;
  skipped: boolean;
  booked: boolean;
  explicitOnly: boolean;
  reviewed: boolean;
}

export interface FixtureBatch extends Omit<ReviewBatch, 'pending'> {
  revision: number;
  documents: FixtureDocument[];
  rows: FixtureRow[];
  selected: Set<string>;
}

const examples: [string, number | null, string?][] = [
  ['山丘旅店', 248000],
  ['島線車票', 64000],
  ['日光食堂', 28000],
  ['角落咖啡', 15500],
  ['南岸單車', 42000],
  ['稻田小舖', 36000],
  ['潮汐書店', 52000],
  ['港邊旅宿', 2850, 'USD'],
  ['候鳥公車', 9600],
  ['石巷餐館', 47000],
  ['北門市場', 21500],
  ['青禾民宿', 180000],
  ['晴原車站', 51000],
  ['山城茶屋', 23000],
  ['流星藝廊', 18000],
  ['海風市集', 1240, 'USD'],
  ['杉林接駁', 35000],
  ['松林甜點', 19000],
  ['微雨旅館', 226000],
  ['田中央食堂', 38500],
  ['白沙渡船', 46000],
  ['晨谷咖啡', 13000],
  ['河岸行李寄放', 15000],
  ['南風麵包', 19500],
  ['礫石公園', 12000],
  ['梧桐小館', 49000],
  ['浮光旅店', 6400, 'USD'],
  ['海岸驛站', 32000],
  ['明丘小館', 36000],
  ['遠路影展', 31500],
  ['霧峰銀行・備用卡消費', 88000],
  ['家用採買', 76000],
  ['紙舟雜貨', null],
  ['松丘咖啡', 15500],
  ['山路巴士', 45100],
  ['已取消的訂位', 60000],
];

export function money(minor: number, currency = 'TWD'): ReviewAmount {
  return { minor, currency, decimalPlaces: 2 };
}

function decimalInput(value: ReviewAmount | null): string {
  if (value === null) return '';
  const digits = String(value.minor).padStart(3, '0');
  return `${digits.slice(0, -2)}.${digits.slice(-2)}`;
}

export function fixtureDocument(
  id: string,
  name: string,
  state: ReviewDocument['state'],
  pageCount: number,
): FixtureDocument {
  return {
    id,
    name,
    state,
    pageCount,
    draftCount: 0,
    exclusion: null,
    error: state === 'failed' ? '無法讀取文件格式。' : null,
    masked: Array.from({ length: pageCount }, () => true),
    checked: Array.from({ length: pageCount }, () => false),
    revision: 1,
    suggested: false,
  };
}

function fixtureRow(
  id: string,
  documentId: string,
  title: string,
  amount: ReviewAmount | null,
): FixtureRow {
  return {
    id,
    documentId,
    title,
    amount: decimalInput(amount),
    date: '2026-11-14',
    direction: '支出',
    account: '銀行存款',
    category: '其他支出',
    keepDuplicate: false,
    page: 1,
    positions: ['第 1 頁・第 1 列'],
    money: amount,
    sourceMoney: amount,
    duplicateReference: null,
    group: null,
    exception: null,
    skipped: false,
    booked: false,
    explicitOnly: false,
    reviewed: false,
  };
}

export function exampleBatch(id: string): FixtureBatch {
  const documents = [
    fixtureDocument('card-a', '霧峰銀行・11 月上旬.pdf', 'ready', 2),
    fixtureDocument('card-b', '霧峰銀行・11 月下旬.pdf', 'ready', 2),
  ];
  for (const doc of documents) {
    doc.exclusion = { position: '第 2 頁・明細區末尾', reason: '帳單小計已排除。' };
  }
  const rows = examples.map(([title, minor, currency], index): FixtureRow => {
    const position = index % 18;
    const page = Math.floor(position / 9) + 1;
    const row = fixtureRow(
      String(index + 1),
      index < 18 ? 'card-a' : 'card-b',
      title,
      minor === null ? null : money(minor, currency),
    );
    return {
      ...row,
      page,
      date: `2026-11-${String(Math.min(30, index + 1)).padStart(2, '0')}`,
      positions: [
        `第 ${page} 頁・第 ${(position % 9) + 1} 列`,
        ...(index === 0 ? ['第 2 頁・第 1 列'] : []),
      ],
      account: index < 32 ? '' : '信用卡',
      category: index < 32 ? '' : '其他支出',
      group: index < 2 ? '拆分收據・山丘旅店' : null,
      duplicateReference: index === 33 ? '2026-11-30 · 松丘咖啡 · 支出 TWD 155' : null,
      sourceMoney: index === 34 ? money(45000) : row.money,
      skipped: index === 35,
      exception:
        index === 30
          ? '同一銀行的備用卡，來源卡別不同。'
          : index === 31
            ? '家用採買，請另外選擇分類。'
            : null,
    };
  });
  return {
    id,
    title: '11 月信用卡帳單',
    expiryNotice: '剩 3 天',
    revision: 1,
    documents,
    rows,
    selected: new Set(),
  };
}

/** 示範收據使用固定虛構金額，與上傳的圖片內容無關。 */
function exampleReceipt(documentId: string): FixtureRow {
  const id = `${documentId}-1`;
  const paid = money(50000);
  const source = fixtureRow(id, documentId, '', paid);
  return {
    ...source,
    date: '',
    receipt: {
      date: '',
      merchant: '',
      mode: null,
      paid: { id, title: '實付', positions: source.positions, money: paid },
      items: [],
      adjustments: [],
      categories: [],
      difference: null,
      plannedEntries: 0,
      canEdit: true,
      issues: [],
    },
  };
}

export function uploadedBatch(id: string, files: File[]): FixtureBatch {
  const documents = files.map(({ name }, index) => {
    const documentId = `file-${index + 1}`;
    if (name.includes('損壞') || !/\.(pdf|png|jpe?g|webp|csv|xlsx|json)$/i.test(name)) {
      return fixtureDocument(documentId, name, 'failed', 0);
    }
    if (/\.(csv|xlsx|json)$/i.test(name)) return fixtureDocument(documentId, name, 'columns', 0);
    return fixtureDocument(documentId, name, 'preview', /\.pdf$/i.test(name) ? 2 : 1);
  });
  const rows = documents.flatMap((doc) => {
    if (doc.state === 'preview') {
      if (doc.pageCount === 1 && doc.name.includes('收據')) return [exampleReceipt(doc.id)];
      return Array.from({ length: doc.pageCount }, (_, index): FixtureRow => ({
        ...fixtureRow(
          `${doc.id}-${index + 1}`,
          doc.id,
          index === 0 ? '午後商行' : '秋日書屋',
          money(71000),
        ),
        page: index + 1,
        positions: [`第 ${index + 1} 頁・第 1 列`],
        explicitOnly: doc.pageCount === 1,
      }));
    }
    if (doc.state === 'columns') {
      return [
        {
          ...fixtureRow(`${doc.id}-1`, doc.id, '午後工作坊', money(180000)),
          direction: '收入' as const,
          category: '其他收入',
          positions: ['工作表 1・第 2 列'],
        },
        {
          ...fixtureRow(`${doc.id}-2`, doc.id, '小徑花店', null),
          positions: ['工作表 1・第 3 列'],
        },
      ];
    }
    return [];
  });
  return {
    id,
    title: '混合匯入範例',
    expiryNotice: null,
    revision: 1,
    documents,
    rows,
    selected: new Set(),
  };
}
