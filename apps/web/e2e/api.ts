import type { APIRequestContext, APIResponse } from '@playwright/test';
import { parseHomeLayoutV1 } from '@ledger/shared';
import type {
  Account,
  AddMemberRequest,
  AuthTokenResponse,
  AuthUser,
  Category,
  Counterparty,
  CreateAccountRequest,
  CreateCategoryRequest,
  CreateDebtEntryRequest,
  CreateDebtEntryResponse,
  CreateLedgerRequest,
  CreateSplitRequest,
  CreateTransactionRequest,
  FriendRequest,
  ForgiveCounterpartyRequest,
  HomeLayoutResponse,
  LedgerMemberInfo,
  LedgerPerson,
  LedgerRemovalPreview,
  LinkAccepted,
  LedgerRole,
  LedgerSummary,
  Paginated,
  PutHomeLayoutRequest,
  RecordDefaults,
  Split,
  Transaction,
  UpdateCounterpartyRequest,
  UpdateUserRequest,
} from '@ledger/shared';
import { API_BASE_URL } from './env';

/**
 * 打真實 API 的輔助函式。
 *
 * 測試資料一律從這裡建立，不直接寫資料庫（D3）。直接塞資料庫會繞過驗證與業務
 * 規則，做出來的狀態可能是產品根本走不到的；而且那種 seed 程式碼會跟著 schema
 * 一起腐爛。
 *
 * 用 Playwright 內建的 `request`，不另外裝 HTTP 套件。
 *
 * 什麼時候該用這裡的函式、什麼時候該用畫面操作：**被測的那件事走畫面，前置條件
 * 走 API**。例如「刪除帳本會被 409 擋下」這條，前置的「別人記過一筆交易」用 API
 * 建立就好——那段流程在別條測試已經驗過了。
 */

/** 測試帳號一律用這個密碼。真實密碼絕不寫進測試（spec §9 Never）。 */
export const TEST_PASSWORD = 'sup3rsecret';

/** 一個已註冊並登入的測試帳號。 */
export interface TestUser {
  id: string;
  email: string;
  name: string;
  /** JWT；要嘛放進 `Authorization` 標頭，要嘛塞進瀏覽器的 localStorage。 */
  token: string;
}

function authHeaders(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

/**
 * 檢查回應是否成功，失敗時把後端說的話一起丟出來。
 *
 * 少了這一層，測試失敗只會看到「undefined 沒有 id 屬性」這種二手症狀，
 * 得再花時間才找得到真正的原因（400 說欄位錯了、403 說沒權限）。
 */
async function readJson<T>(response: APIResponse, what: string): Promise<T> {
  if (!response.ok()) {
    throw new Error(`${what} 失敗：${response.status()} ${await response.text()}`);
  }
  return (await response.json()) as T;
}

/** 註冊一個新帳號並登入，回傳可直接使用的 token。 */
export async function registerUser(
  request: APIRequestContext,
  email: string,
  name: string,
): Promise<TestUser> {
  const registered = await readJson<AuthUser>(
    await request.post(`${API_BASE_URL}/auth/register`, {
      data: { email, password: TEST_PASSWORD, name },
    }),
    `註冊 ${email}`,
  );

  const loggedIn = await readJson<AuthTokenResponse>(
    await request.post(`${API_BASE_URL}/auth/login`, {
      data: { email, password: TEST_PASSWORD },
    }),
    `登入 ${email}`,
  );

  return { id: registered.id, email, name, token: loggedIn.accessToken };
}

/** 改測試帳號名稱，供需要驗證成員長名稱的版面測試使用。 */
export async function updateUserName(
  request: APIRequestContext,
  token: string,
  name: string,
): Promise<AuthUser> {
  const response = await request.patch(`${API_BASE_URL}/users/me`, {
    headers: authHeaders(token),
    data: { name } satisfies UpdateUserRequest,
  });
  return readJson<AuthUser>(response, `更新使用者名稱為「${name}」`);
}

/** 列出使用者有權存取的帳本。註冊時會自動建立一本個人帳本，所以永遠至少有一本。 */
export async function listLedgers(
  request: APIRequestContext,
  token: string,
  options: { includeArchived?: boolean } = {},
): Promise<LedgerSummary[]> {
  const response = await request.get(`${API_BASE_URL}/ledgers`, {
    headers: authHeaders(token),
    params: options.includeArchived ? { includeArchived: 'true' } : {},
  });
  return readJson<LedgerSummary[]>(response, '列出帳本');
}

/** 取得註冊時自動建立的那本個人帳本。 */
export async function personalLedger(
  request: APIRequestContext,
  token: string,
): Promise<LedgerSummary> {
  const ledgers = await listLedgers(request, token);
  const personal = ledgers.find((ledger) => ledger.kind === 'PERSONAL');
  if (!personal) {
    throw new Error('找不到個人帳本——註冊時本應自動建立一本。');
  }
  return personal;
}

/** 建立帳本。`kind` 省略時是 PERSONAL；所有帳本都計入帳戶餘額（3h）。 */
export async function createLedger(
  request: APIRequestContext,
  token: string,
  body: CreateLedgerRequest,
): Promise<LedgerSummary> {
  const response = await request.post(`${API_BASE_URL}/ledgers`, {
    headers: authHeaders(token),
    data: body,
  });
  return readJson<LedgerSummary>(response, `建立帳本「${body.name}」`);
}

/**
 * 以 email 把一位**已註冊**的使用者加為成員。
 *
 * 只有共享帳本可以加成員；對個人帳本呼叫會得到 409
 * （`PERSONAL_LEDGER_CANNOT_SHARE`）。
 */
export async function addMember(
  request: APIRequestContext,
  token: string,
  ledgerId: string,
  body: AddMemberRequest,
): Promise<LedgerMemberInfo> {
  const response = await request.post(`${API_BASE_URL}/ledgers/${ledgerId}/members`, {
    headers: authHeaders(token),
    data: body,
  });
  const who = 'email' in body ? body.email : `對象 ${body.counterpartyId}`;
  return readJson<LedgerMemberInfo>(response, `把 ${who} 加入帳本`);
}

/** 變更成員角色。 */
export async function updateMemberRole(
  request: APIRequestContext,
  token: string,
  ledgerId: string,
  userId: string,
  role: LedgerRole,
): Promise<LedgerMemberInfo> {
  const response = await request.patch(`${API_BASE_URL}/ledgers/${ledgerId}/members/${userId}`, {
    headers: authHeaders(token),
    data: { role },
  });
  return readJson<LedgerMemberInfo>(response, '變更成員角色');
}

/** 列出帳本的分類。建立帳本時後端會自動放進一組預設分類。 */
export async function listCategories(
  request: APIRequestContext,
  token: string,
  ledgerId: string,
): Promise<Category[]> {
  const response = await request.get(`${API_BASE_URL}/ledgers/${ledgerId}/categories`, {
    headers: authHeaders(token),
  });
  return readJson<Category[]>(response, '列出分類');
}

/** 建立分類，供 e2e 以真實 API 準備測試資料。 */
export async function createCategory(
  request: APIRequestContext,
  token: string,
  ledgerId: string,
  body: CreateCategoryRequest,
): Promise<Category> {
  const response = await request.post(`${API_BASE_URL}/ledgers/${ledgerId}/categories`, {
    headers: authHeaders(token),
    data: body,
  });
  return readJson<Category>(response, `建立分類「${body.name}」`);
}

/** 刪除分類，供 e2e 準備缺少特定分類的帳本情境。 */
export async function deleteCategory(
  request: APIRequestContext,
  token: string,
  ledgerId: string,
  categoryId: string,
): Promise<void> {
  const response = await request.delete(
    `${API_BASE_URL}/ledgers/${ledgerId}/categories/${categoryId}`,
    { headers: authHeaders(token) },
  );
  if (!response.ok()) {
    throw new Error(`刪除分類失敗：${response.status()} ${await response.text()}`);
  }
}

/** 列出使用者的帳戶。註冊時會自動建立一個「現金」帳戶。 */
export async function listAccounts(request: APIRequestContext, token: string): Promise<Account[]> {
  const response = await request.get(`${API_BASE_URL}/accounts`, {
    headers: authHeaders(token),
  });
  return readJson<Account[]>(response, '列出帳戶');
}

/** 讀取刪除帳本前由後端計算的餘額預覽。 */
export async function getLedgerRemovalPreview(
  request: APIRequestContext,
  token: string,
  ledgerId: string,
): Promise<LedgerRemovalPreview> {
  const response = await request.get(`${API_BASE_URL}/ledgers/${ledgerId}/removal-preview`, {
    headers: authHeaders(token),
  });
  return readJson<LedgerRemovalPreview>(response, '讀取刪除帳本預覽');
}

/** 讀取單一往來對象，供 e2e 核對刪除帳本後的實際餘額。 */
export async function getCounterparty(
  request: APIRequestContext,
  token: string,
  counterpartyId: string,
): Promise<Counterparty> {
  const response = await request.get(`${API_BASE_URL}/counterparties/${counterpartyId}`, {
    headers: authHeaders(token),
  });
  return readJson<Counterparty>(response, '讀取往來對象');
}

/** 記一筆交易。欄位的條件必填規則見 `CreateTransactionRequest` 的說明。 */
export async function createTransaction(
  request: APIRequestContext,
  token: string,
  ledgerId: string,
  body: CreateTransactionRequest,
): Promise<Transaction> {
  const response = await request.post(`${API_BASE_URL}/ledgers/${ledgerId}/transactions`, {
    headers: { ...authHeaders(token), 'Idempotency-Key': crypto.randomUUID() },
    data: body,
  });
  return readJson<Transaction>(response, '記一筆交易');
}

/** 標註交易，供首頁標註分頁的版面測試準備資料。 */
export async function markTransaction(
  request: APIRequestContext,
  token: string,
  ledgerId: string,
  transactionId: string,
): Promise<void> {
  const response = await request.put(
    `${API_BASE_URL}/ledgers/${ledgerId}/transactions/${transactionId}/mark`,
    { headers: authHeaders(token) },
  );
  if (!response.ok()) {
    throw new Error(`標註交易失敗：${response.status()} ${await response.text()}`);
  }
}

/** 讀取單本帳本的第一頁交易，供 e2e 核對建立、搬移與複製後的資料。 */
export async function listLedgerTransactions(
  request: APIRequestContext,
  token: string,
  ledgerId: string,
): Promise<Paginated<Transaction>> {
  const response = await request.get(`${API_BASE_URL}/ledgers/${ledgerId}/transactions`, {
    headers: authHeaders(token),
    params: { page: '1', limit: '100' },
  });
  return readJson<Paginated<Transaction>>(response, '列出帳本交易');
}

/** 建立一筆分帳供版面測試當前置資料；被測操作仍透過畫面完成。 */
export async function createSplit(
  request: APIRequestContext,
  token: string,
  body: CreateSplitRequest,
): Promise<Split> {
  const response = await request.post(`${API_BASE_URL}/splits`, {
    headers: { ...authHeaders(token), 'Idempotency-Key': crypto.randomUUID() },
    data: body,
  });
  return readJson<Split>(response, '建立分帳');
}

/** 新增指定種類的帳戶。`initialBalance` 省略時是 0，可為負數（信用卡既有欠款）。 */
export async function createAccount(
  request: APIRequestContext,
  token: string,
  body: CreateAccountRequest,
): Promise<Account> {
  const response = await request.post(`${API_BASE_URL}/accounts`, {
    headers: authHeaders(token),
    data: body,
  });
  return readJson<Account>(response, `建立帳戶「${body.name}」`);
}

// ---------------------------------------------------------------------------
// 3b-2 連動：前置條件用（被測的流程走畫面）
// ---------------------------------------------------------------------------

/** 先新增對象，再於需要時記往來紀錄。 */
export async function createCounterparty(
  request: APIRequestContext,
  token: string,
  name: string,
): Promise<Counterparty> {
  const response = await request.post(`${API_BASE_URL}/counterparties`, {
    headers: authHeaders(token),
    data: { name },
  });
  return readJson<Counterparty>(response, `新增對象「${name}」`);
}

/**
 * API 前置資料也必須符合 3h 的綁帳戶規則。省略 `record` 時先讀產品預設；新帳號還沒有
 * 最近交易時，測試前置資料明確使用個人帳本與第一個真正帳戶。
 */
export async function createDebtEntry(
  request: APIRequestContext,
  token: string,
  body: Omit<CreateDebtEntryRequest, 'record'> & { record?: CreateDebtEntryRequest['record'] },
): Promise<CreateDebtEntryResponse> {
  let record = body.record;
  if (!record) {
    const defaults = await readJson<RecordDefaults>(
      await request.get(`${API_BASE_URL}/users/me/record-defaults`, {
        headers: authHeaders(token),
      }),
      '讀取記帳預設',
    );
    const fallbackLedger = defaults.ledgerId ? null : await personalLedger(request, token);
    const fallbackAccount = defaults.accountId
      ? null
      : (await listAccounts(request, token)).find((account) => !account.isTemporary);
    const ledgerId = defaults.ledgerId ?? fallbackLedger?.id;
    const accountId = defaults.accountId ?? fallbackAccount?.id;
    if (!ledgerId || !accountId) {
      throw new Error('建立往來前置資料時找不到可寫入的帳本或真正帳戶。');
    }
    record = { ledgerId, accountId };
  }
  const response = await request.post(`${API_BASE_URL}/debt-entries`, {
    headers: { ...authHeaders(token), 'Idempotency-Key': crypto.randomUUID() },
    data: { ...body, record } satisfies CreateDebtEntryRequest,
  });
  return readJson<CreateDebtEntryResponse>(response, '記一筆往來');
}

/** 免除往來餘額，透過正式 API 建立統計用的呆帳資料。 */
export async function forgiveCounterparty(
  request: APIRequestContext,
  token: string,
  counterpartyId: string,
  body: ForgiveCounterpartyRequest,
): Promise<CreateDebtEntryResponse> {
  const response = await request.post(`${API_BASE_URL}/counterparties/${counterpartyId}/forgive`, {
    headers: { ...authHeaders(token), 'Idempotency-Key': crypto.randomUUID() },
    data: body,
  });
  return readJson<CreateDebtEntryResponse>(response, '免除往來餘額');
}

/** 改對象的名字（暱稱）。 */
export async function renameCounterparty(
  request: APIRequestContext,
  token: string,
  counterpartyId: string,
  name: string,
): Promise<Counterparty> {
  const response = await request.patch(`${API_BASE_URL}/counterparties/${counterpartyId}`, {
    headers: authHeaders(token),
    data: { name } satisfies UpdateCounterpartyRequest,
  });
  return readJson<Counterparty>(response, `把對象改名為「${name}」`);
}

/** 列出共享帳本裡的人（成員與虛擬成員）。要用某個人記交易或結清前，先從這裡拿 id。 */
export async function listLedgerPeople(
  request: APIRequestContext,
  token: string,
  ledgerId: string,
): Promise<LedgerPerson[]> {
  const response = await request.get(`${API_BASE_URL}/ledgers/${ledgerId}/people`, {
    headers: authHeaders(token),
  });
  return readJson<LedgerPerson[]>(response, '列出帳本裡的人');
}

/**
 * 讓 inviter 與 invitee 連動（3b-2 修訂 1 的流程）：用 email 邀請，對方接受（不帶 body）。
 * 回傳雙方新建的已連動對象 id。之後要不要合併，由呼叫端決定。
 */
export async function linkByEmail(
  request: APIRequestContext,
  inviter: TestUser,
  invitee: TestUser,
): Promise<{ inviterSideId: string; inviteeSideId: string }> {
  await readJson<FriendRequest>(
    await request.post(`${API_BASE_URL}/friend-requests`, {
      headers: authHeaders(inviter.token),
      data: { email: invitee.email },
    }),
    '送出連動邀請',
  );
  const incoming = await readJson<Paginated<FriendRequest>>(
    await request.get(`${API_BASE_URL}/friend-requests?direction=incoming&status=PENDING`, {
      headers: authHeaders(invitee.token),
    }),
    '列出收到的邀請',
  );
  const accepted = await readJson<LinkAccepted>(
    await request.post(`${API_BASE_URL}/friend-requests/${incoming.items[0]!.id}/accept`, {
      headers: authHeaders(invitee.token),
    }),
    '接受連動邀請',
  );
  const inviterList = await readJson<Paginated<Counterparty>>(
    await request.get(`${API_BASE_URL}/counterparties?limit=100`, {
      headers: authHeaders(inviter.token),
    }),
    '找邀請者這邊的對象',
  );
  const inviterSide = inviterList.items.find((item) => item.link?.userId === invitee.id)!;
  return { inviterSideId: inviterSide.id, inviteeSideId: accepted.counterpartyId };
}

/** 把未連動的 `sourceId` 併進已連動的 `targetId`（決策 76）。 */
export async function mergeCounterparties(
  request: APIRequestContext,
  token: string,
  targetId: string,
  sourceId: string,
): Promise<Counterparty> {
  const response = await request.post(`${API_BASE_URL}/counterparties/${targetId}/merge`, {
    headers: authHeaders(token),
    data: { sourceId },
  });
  return readJson<Counterparty>(response, '合併對象');
}

/** 讀取使用者的首頁版面，供 e2e 準備跨頁與舊版面情境。 */
export async function getHomeLayout(
  request: APIRequestContext,
  token: string,
): Promise<HomeLayoutResponse> {
  const response = await request.get(`${API_BASE_URL}/users/me/home-layout/web`, {
    headers: authHeaders(token),
  });
  return readJson<HomeLayoutResponse>(response, '讀取首頁版面');
}

/** 以正式 API 預置版面；呼叫端仍須用瀏覽器驗證被測的編輯操作。 */
export async function putHomeLayout(
  request: APIRequestContext,
  token: string,
  body: PutHomeLayoutRequest,
): Promise<HomeLayoutResponse> {
  if (body.layout !== null && !parseHomeLayoutV1(body.layout).ok) {
    throw new Error('測試前置的首頁版面未通過 parseHomeLayoutV1。');
  }
  const response = await request.put(`${API_BASE_URL}/users/me/home-layout/web`, {
    headers: authHeaders(token),
    data: body,
  });
  return readJson<HomeLayoutResponse>(response, '儲存首頁版面');
}
