import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { QueryClientContext } from '@tanstack/react-query';
import {
  isDraftComplete,
  type CreateTransactionRequest,
  type ManualTransactionType,
  type TransactionDraft,
} from '@ledger/shared';
import { ErrorCode } from '@ledger/shared';
import { ApiError } from '../../lib/api-client';
import { readToken } from '../../lib/token-storage';
import { toDateInputValue } from '../../lib/format';
import { createIdempotencyKey } from '../../lib/idempotency-key';
import { toUserMessage } from '../../lib/error-messages';
import { useCurrentUser } from '../auth/use-current-user';
import { useAuth } from '../auth/use-auth';
import { ActiveLedgerContext } from '../ledgers/active-ledger-context';
import { ledgersKey, readLedgers } from '../ledgers/use-ledgers';
import { useCreateTransactionForLedger } from '../transactions/use-transactions';
import {
  canConfirmDraft,
  draftEditFields,
  draftLedgerBlockReason,
  type AiDraftItem,
  type AiMessage,
  type DraftEditFields,
} from './ai-draft-item';
import { useAiParse } from './use-ai-parse';
import { rebuildDraft } from './rebuild-draft';

interface AiSessionState {
  text: string;
  error: string | null;
  isParsing: boolean;
  drafts: AiDraftItem[];
  history: AiDraftItem[];
  messages: AiMessage[];
  writingKey: string | null;
  busyKeys: ReadonlySet<string>;
  isConfirmingAll: boolean;
}

interface SessionIdentity {
  token: string | null;
  userId: string | null;
  generation: number;
}

export type AiSessionIdentitySnapshot = Readonly<SessionIdentity>;

interface WriteLock {
  id: number;
  key: string;
  owner: 'form' | 'confirm' | 'confirmAll';
  generation: number;
}

interface ConfirmAllRun {
  id: number;
  generation: number;
  token: string | null;
  userId: string | null;
}

interface AiSessionValue extends AiSessionState {
  setText: (text: string) => void;
  clearInput: () => void;
  getTextVersion: () => number;
  getIdentitySnapshot: () => AiSessionIdentitySnapshot;
  isIdentityCurrent: (snapshot: AiSessionIdentitySnapshot) => boolean;
  parse: (text: string, ledgerId: string) => Promise<boolean>;
  confirmDraft: (key: string, editingKey?: string | null) => Promise<boolean>;
  confirmAll: (editingKey: string | null, candidateKeys: readonly string[]) => Promise<void>;
  updateDraftAccount: (key: string, field: 'accountId' | 'toAccountId', accountId: string) => void;
  discardDraft: (key: string) => boolean;
  setDraftEdit: (key: string, values: DraftEditFields) => void;
  hasPendingWrite: () => boolean;
  markDraftSaving: (key: string, saving: boolean) => boolean;
  removeSavedDraft: (key: string) => boolean;
  replaceDraftType: (key: string, type: ManualTransactionType) => string | null;
  updateReviewedDraft: (key: string, draft: TransactionDraft, note: string) => boolean;
}

const EMPTY_STATE: AiSessionState = {
  text: '',
  error: null,
  isParsing: false,
  drafts: [],
  history: [],
  messages: [],
  writingKey: null,
  busyKeys: new Set<string>(),
  isConfirmingAll: false,
};

const AiSessionContext = createContext<AiSessionValue | null>(null);

/**
 * AI 草稿與請求鎖跨路由共用，放在 AppProviders 之下、路由之外。
 * 世代與使用者 id 一起隔離非同步回應；右側欄的編輯目標仍由各頁自己持有。
 */
export function AiSessionProvider({
  children,
  activeLedgerId,
}: {
  children: ReactNode;
  activeLedgerId?: string;
}) {
  const { token } = useAuth();
  const queryClient = useContext(QueryClientContext);
  const activeLedger = useContext(ActiveLedgerContext)?.ledger;
  const ledgerId = activeLedgerId ?? activeLedger?.id ?? null;
  const ledgerAccess = activeLedger ? `${activeLedger.role}:${activeLedger.archivedAt}` : undefined;
  const currentUser = useCurrentUser();
  const { parse: requestParse } = useAiParse();
  const createTransaction = useCreateTransactionForLedger();
  const [state, setState] = useState<AiSessionState>(EMPTY_STATE);
  const stateRef = useRef(state);
  const textVersionRef = useRef(0);
  const identityRef = useRef<SessionIdentity>({
    token,
    userId: currentUser.data?.id ?? null,
    generation: 0,
  });
  const parseLockRef = useRef(false);
  const parseRequestIdRef = useRef(0);
  const parseAbortRef = useRef<AbortController | null>(null);
  const parseScopeRef = useRef({ ledgerId, ledgerAccess });
  const writeLockRef = useRef<WriteLock | null>(null);
  const nextWriteIdRef = useRef(0);
  const confirmAllRef = useRef<ConfirmAllRun | null>(null);
  const nextConfirmAllIdRef = useRef(0);
  const draftSequenceRef = useRef(0);

  const updateState = useCallback((update: (current: AiSessionState) => AiSessionState) => {
    const next = update(stateRef.current);
    stateRef.current = next;
    setState(next);
  }, []);
  const hasPendingWrite = useCallback(
    () => writeLockRef.current !== null || confirmAllRef.current !== null,
    [],
  );

  useLayoutEffect(
    () => () => {
      // 其他分頁更換登入時，AuthProvider 會重建這棵樹；作廢舊閉包內的操作。
      identityRef.current.generation += 1;
      parseAbortRef.current?.abort();
      confirmAllRef.current = null;
    },
    [],
  );

  useLayoutEffect(() => {
    const userId = currentUser.data?.id ?? null;
    const currentIdentity = identityRef.current;
    if (currentIdentity.token === token && currentIdentity.userId === userId) return;

    identityRef.current = {
      token,
      userId,
      generation: currentIdentity.generation + 1,
    };
    textVersionRef.current += 1;
    parseLockRef.current = false;
    parseRequestIdRef.current += 1;
    parseAbortRef.current?.abort();
    parseAbortRef.current = null;
    confirmAllRef.current = null;

    // 已送出的新增請求仍持有寫入鎖，直到 API 請求真正結束；其餘使用者狀態立即清空。
    const pendingWrite = writeLockRef.current;
    updateState(() => ({
      ...EMPTY_STATE,
      writingKey: pendingWrite?.key ?? null,
      busyKeys: pendingWrite ? new Set([pendingWrite.key]) : new Set<string>(),
    }));
  }, [currentUser.data?.id, token, updateState]);

  useLayoutEffect(() => {
    const previous = parseScopeRef.current;
    parseScopeRef.current = { ledgerId, ledgerAccess };
    if (previous.ledgerId === ledgerId && previous.ledgerAccess === ledgerAccess) return;
    // 用請求序號隔離「切走再切回」；舊請求即使比取消先完成也寫不回。
    parseRequestIdRef.current += 1;
    parseLockRef.current = false;
    parseAbortRef.current?.abort();
    parseAbortRef.current = null;
    textVersionRef.current += 1;
    updateState((current) => ({ ...current, text: '', error: null, isParsing: false }));
  }, [ledgerId, ledgerAccess, updateState]);

  const updateText = useCallback(
    (text: string) => {
      if (stateRef.current.text !== text) textVersionRef.current += 1;
      updateState((current) => ({ ...current, text }));
    },
    [updateState],
  );

  const setText = updateText;

  const clearInput = useCallback(() => {
    if (stateRef.current.text !== '') textVersionRef.current += 1;
    updateState((current) => ({ ...current, text: '', error: null }));
  }, [updateState]);

  const getTextVersion = useCallback(() => textVersionRef.current, []);

  const getIdentitySnapshot = useCallback(
    (): AiSessionIdentitySnapshot => ({ ...identityRef.current }),
    [],
  );

  const isCurrentSession = useCallback((snapshot: SessionIdentity) => {
    const current = identityRef.current;
    return (
      current.generation === snapshot.generation &&
      current.token === snapshot.token &&
      current.userId === snapshot.userId
    );
  }, []);

  const parse = useCallback(
    async (text: string, ledgerId: string): Promise<boolean> => {
      const sentence = text.trim();
      const identity = identityRef.current;
      if (parseLockRef.current || sentence === '' || !identity.token || !identity.userId) {
        return false;
      }

      parseLockRef.current = true;
      const requestId = ++parseRequestIdRef.current;
      const request = new AbortController();
      parseAbortRef.current = request;
      const snapshot = { ...identity };
      if (stateRef.current.text !== sentence) textVersionRef.current += 1;
      updateState((current) => ({ ...current, text: sentence, error: null, isParsing: true }));

      try {
        const response = await requestParse(
          {
            text: sentence,
            ledgerId,
            today: toDateInputValue(),
          },
          request.signal,
        );
        if (!isCurrentSession(snapshot) || parseRequestIdRef.current !== requestId) return false;
        if (response.drafts.length === 0) {
          updateState((current) => ({
            ...current,
            text: sentence,
            error: '看不懂，換個說法再試。',
          }));
          return false;
        }

        const items = response.drafts.map((draft) => {
          draftSequenceRef.current += 1;
          return {
            key: `ai-draft-${draftSequenceRef.current}`,
            idempotencyKey: createIdempotencyKey(),
            draft,
            messageId: requestId,
          };
        });
        if (stateRef.current.text !== '') textVersionRef.current += 1;
        updateState((current) => ({
          ...current,
          text: '',
          error: null,
          drafts: [...current.drafts, ...items],
          messages: [...current.messages, { id: requestId, text: sentence }],
        }));
        return true;
      } catch (error) {
        if (!isCurrentSession(snapshot) || parseRequestIdRef.current !== requestId) return false;
        if (stateRef.current.text !== sentence) textVersionRef.current += 1;
        updateState((current) => ({
          ...current,
          text: sentence,
          error: getParseErrorMessage(error),
        }));
        return false;
      } finally {
        if (parseRequestIdRef.current === requestId) {
          parseAbortRef.current = null;
          parseLockRef.current = false;
          updateState((current) => ({ ...current, isParsing: false }));
        }
      }
    },
    [isCurrentSession, requestParse, updateState],
  );

  const acquireWriteLock = useCallback(
    (key: string, owner: WriteLock['owner']): WriteLock | null => {
      if (writeLockRef.current !== null) return null;
      const lock: WriteLock = {
        id: ++nextWriteIdRef.current,
        key,
        owner,
        generation: identityRef.current.generation,
      };
      writeLockRef.current = lock;
      updateState((current) => ({
        ...current,
        writingKey: key,
        busyKeys: new Set([...current.busyKeys, key]),
      }));
      return lock;
    },
    [updateState],
  );

  const releaseWriteLock = useCallback(
    (lock: WriteLock) => {
      if (writeLockRef.current?.id !== lock.id) return;
      writeLockRef.current = null;
      updateState((current) => {
        const busyKeys = new Set(current.busyKeys);
        busyKeys.delete(lock.key);
        return { ...current, writingKey: null, busyKeys };
      });
    },
    [updateState],
  );

  const writeDraft = useCallback(
    async (
      item: AiDraftItem,
      owner: WriteLock['owner'],
      snapshot: SessionIdentity,
      confirmAllId?: number,
    ): Promise<boolean | null> => {
      if (!canConfirmDraft(item)) return false;
      if (owner === 'confirmAll' && confirmAllRef.current?.id !== confirmAllId) return false;
      const canSend = () =>
        !!snapshot.token &&
        !!snapshot.userId &&
        isCurrentSession(snapshot) &&
        readToken() === snapshot.token;
      if (!canSend()) return false;

      const lock = acquireWriteLock(item.key, owner);
      if (!lock) return false;
      try {
        const ledgers = await readLedgers(true, true);
        if (!canSend()) return false;
        queryClient?.setQueryData(ledgersKey(true), ledgers);
        if (draftLedgerBlockReason(ledgers.find((ledger) => ledger.id === item.draft.ledgerId))) {
          // 失權的草稿留在原帳本，其他草稿仍可繼續確認。
          return null;
        }
        if (!canSend()) return false;
        await createTransaction.mutateAsync({
          ledgerId: item.draft.ledgerId,
          input: draftRequest(item.draft, item.note),
          idempotencyKey: item.idempotencyKey,
          beforeSend: canSend,
        });
        if (!canSend()) return false;
        updateState((current) => ({
          ...current,
          drafts: current.drafts.filter((draftItem) => draftItem.key !== item.key),
          history: [...current.history, { ...item, status: 'confirmed' }],
        }));
        return true;
      } catch (error) {
        if (canSend()) {
          updateState((current) => ({
            ...current,
            drafts: current.drafts.map((draftItem) =>
              draftItem.key === item.key
                ? {
                    ...draftItem,
                    error:
                      !(error instanceof ApiError) ||
                      error.statusCode === 408 ||
                      error.statusCode >= 500
                        ? '尚未確認，請重試'
                        : error.errorCode === 'IDEMPOTENCY_KEY_REUSED' ||
                            error.errorCode === 'IDEMPOTENCY_RESOURCE_DELETED'
                          ? toUserMessage(error)
                          : '寫入失敗，請稍後再試。',
                  }
                : draftItem,
            ),
          }));
        }
        return false;
      } finally {
        releaseWriteLock(lock);
      }
    },
    [
      acquireWriteLock,
      createTransaction,
      isCurrentSession,
      queryClient,
      releaseWriteLock,
      updateState,
    ],
  );

  const confirmDraft = useCallback(
    async (key: string, editingKey: string | null = null): Promise<boolean> => {
      const current = stateRef.current;
      if (current.isConfirmingAll || editingKey === key || current.busyKeys.size > 0) return false;
      const item = current.drafts.find((draftItem) => draftItem.key === key);
      if (!item) return false;
      return (await writeDraft(item, 'confirm', { ...identityRef.current })) === true;
    },
    [writeDraft],
  );

  const confirmAll = useCallback(
    async (editingKey: string | null, candidateKeys: readonly string[]): Promise<void> => {
      const current = stateRef.current;
      if (current.isConfirmingAll || current.busyKeys.size > 0 || candidateKeys.length === 0)
        return;

      const eligibleKeys = new Set(candidateKeys);
      const candidates = current.drafts.filter(
        (item) => item.key !== editingKey && eligibleKeys.has(item.key) && canConfirmDraft(item),
      );
      if (candidates.length === 0) return;

      const snapshot = { ...identityRef.current };
      const run: ConfirmAllRun = {
        id: ++nextConfirmAllIdRef.current,
        generation: snapshot.generation,
        token: snapshot.token,
        userId: snapshot.userId,
      };
      confirmAllRef.current = run;
      updateState((state) => ({ ...state, isConfirmingAll: true }));

      try {
        for (const item of candidates) {
          const activeRun = confirmAllRef.current;
          if (
            activeRun?.id !== run.id ||
            activeRun.generation !== identityRef.current.generation ||
            activeRun.token !== identityRef.current.token ||
            activeRun.userId !== identityRef.current.userId ||
            readToken() !== run.token
          ) {
            break;
          }
          if ((await writeDraft(item, 'confirmAll', snapshot, run.id)) === false) break;
        }
      } finally {
        if (confirmAllRef.current?.id === run.id) {
          confirmAllRef.current = null;
          updateState((state) => ({ ...state, isConfirmingAll: false }));
        }
      }
    },
    [updateState, writeDraft],
  );

  // 候選選擇只更新草稿，保留候選清單供改選。
  const updateDraftAccount = useCallback(
    (key: string, field: 'accountId' | 'toAccountId', accountId: string) => {
      const current = stateRef.current;
      if (current.isConfirmingAll || current.busyKeys.has(key)) return;
      updateState((state) => ({
        ...state,
        drafts: state.drafts.map((item) => {
          if (item.key !== key || item.edit) return item;
          const candidates =
            field === 'accountId'
              ? item.draft.accountCandidateIds
              : item.draft.toAccountCandidateIds;
          const opposite = field === 'accountId' ? item.draft.toAccountId : item.draft.accountId;
          if (
            !candidates.includes(accountId) ||
            (item.draft.type === 'TRANSFER' && opposite === accountId)
          )
            return item;
          return { ...item, draft: { ...item.draft, [field]: accountId } };
        }),
      }));
    },
    [updateState],
  );

  const discardDraft = useCallback(
    (key: string): boolean => {
      const current = stateRef.current;
      if (current.isConfirmingAll || current.busyKeys.size > 0) return false;
      const item = current.drafts.find((entry) => entry.key === key);
      if (!item || (item.edit && !window.confirm('這筆草稿有未儲存的內容。要放棄修改嗎？')))
        return false;
      updateState((state) => ({
        ...state,
        drafts: state.drafts.filter((item) => item.key !== key),
      }));
      return true;
    },
    [updateState],
  );

  const replaceDraftType = useCallback(
    (key: string, type: ManualTransactionType): string | null => {
      const current = stateRef.current;
      if (current.isConfirmingAll || current.busyKeys.size > 0) return null;
      const item = current.drafts.find((entry) => entry.key === key);
      if (!item || item.draft.type === type) return null;
      if (item.edit && !window.confirm('這筆草稿有未儲存的內容。要放棄修改嗎？')) return null;
      const sentence =
        current.messages.find((message) => message.id === item.messageId)?.text ?? '';
      const revised = rebuildDraft(sentence, { draft: item.draft, note: item.note }, type);
      const newKey = `ai-draft-${++draftSequenceRef.current}`;
      // 若之前的確認已入帳但回應遺失，沿用原防重鍵可阻止同一筆再寫入。
      updateState((state) => ({
        ...state,
        drafts: state.drafts.map((entry) =>
          entry.key === key
            ? {
                ...item,
                ...revised,
                key: newKey,
                previousKey: item.previousKey ?? key,
                error: undefined,
                needsReview: true,
                edit: undefined,
              }
            : entry,
        ),
        history: [
          ...state.history,
          { ...item, edit: undefined, status: 'superseded', replacementType: type },
        ],
      }));
      return newKey;
    },
    [updateState],
  );

  const updateReviewedDraft = useCallback(
    (key: string, draft: TransactionDraft, note: string): boolean => {
      const current = stateRef.current;
      if (current.isConfirmingAll || current.busyKeys.size > 0 || !isDraftComplete(draft))
        return false;
      const item = current.drafts.find((entry) => entry.key === key);
      if (!item || item.draft.ledgerId !== draft.ledgerId || item.draft.type !== draft.type)
        return false;
      updateState((state) => ({
        ...state,
        drafts: state.drafts.map((entry) =>
          entry.key === key
            ? { ...entry, draft, note, needsReview: false, error: undefined, edit: undefined }
            : entry,
        ),
      }));
      return true;
    },
    [updateState],
  );

  const markDraftSaving = useCallback(
    (key: string, saving: boolean): boolean => {
      if (saving) {
        if (stateRef.current.isConfirmingAll) return false;
        return acquireWriteLock(key, 'form') !== null;
      }
      const lock = writeLockRef.current;
      if (lock?.owner === 'form' && lock.key === key) releaseWriteLock(lock);
      return true;
    },
    [acquireWriteLock, releaseWriteLock],
  );

  const setDraftEdit = useCallback(
    (key: string, values: DraftEditFields) => {
      if (hasPendingWrite()) return;
      updateState((state) => ({
        ...state,
        drafts: state.drafts.map((item) => {
          if (item.key !== key) return item;
          const existing = draftEditFields(item);
          const changed = (Object.keys(existing) as Array<keyof DraftEditFields>).some(
            (field) => existing[field] !== values[field],
          );
          return { ...item, edit: changed ? values : undefined };
        }),
      }));
    },
    [hasPendingWrite, updateState],
  );

  const removeSavedDraft = useCallback(
    (key: string): boolean => {
      const lock = writeLockRef.current;
      const identity = identityRef.current;
      // 表單可先卸載，但只有送出時的登入狀態可以結清草稿。
      if (
        lock?.owner !== 'form' ||
        lock.key !== key ||
        lock.generation !== identity.generation ||
        readToken() !== identity.token ||
        !stateRef.current.drafts.some((item) => item.key === key)
      ) {
        return false;
      }
      updateState((current) => ({
        ...current,
        drafts: current.drafts.filter((item) => item.key !== key),
      }));
      return true;
    },
    [updateState],
  );

  const value = useMemo<AiSessionValue>(
    () => ({
      ...state,
      setText,
      clearInput,
      getTextVersion,
      getIdentitySnapshot,
      isIdentityCurrent: isCurrentSession,
      parse,
      confirmDraft,
      confirmAll,
      updateDraftAccount,
      discardDraft,
      setDraftEdit,
      hasPendingWrite,
      markDraftSaving,
      removeSavedDraft,
      replaceDraftType,
      updateReviewedDraft,
    }),
    [
      state,
      setText,
      clearInput,
      getTextVersion,
      getIdentitySnapshot,
      isCurrentSession,
      parse,
      confirmDraft,
      confirmAll,
      updateDraftAccount,
      discardDraft,
      setDraftEdit,
      hasPendingWrite,
      markDraftSaving,
      removeSavedDraft,
      replaceDraftType,
      updateReviewedDraft,
    ],
  );

  return <AiSessionContext.Provider value={value}>{children}</AiSessionContext.Provider>;
}

/** 取得跨頁 AI 草稿狀態；沒有 Provider 時盡早指出掛載位置錯誤。 */
// Provider 與 hook 是同一份跨頁狀態的成對 API，保留在此模組方便依規格掛載。
// eslint-disable-next-line react-refresh/only-export-components
export function useAiSession(): AiSessionValue {
  const context = useContext(AiSessionContext);
  if (!context) throw new Error('useAiSession 必須在 <AiSessionProvider> 內使用。');
  return context;
}

/** 共用右側欄也可在沒有助手狀態的測試中使用。 */
// eslint-disable-next-line react-refresh/only-export-components
export function useOptionalAiSession(): AiSessionValue | null {
  return useContext(AiSessionContext);
}

function draftRequest(draft: TransactionDraft, note?: string): CreateTransactionRequest {
  return {
    type: draft.type,
    amount: draft.amount!,
    // 與交易表單送同一個 UTC 時刻及字串，讓未修改的草稿可以換入口重送。
    date: new Date(draft.date!).toISOString(),
    ...(draft.type === 'TRANSFER'
      ? {}
      : draft.categoryId !== null
        ? { categoryId: draft.categoryId }
        : { newCategoryName: draft.newCategoryName! }),
    accountId: draft.accountId!,
    ...(draft.type === 'TRANSFER' ? { toAccountId: draft.toAccountId! } : {}),
    ...(draft.title === null ? {} : { title: draft.title }),
    ...(note ? { note } : {}),
  };
}

function getParseErrorMessage(error: unknown): string {
  if (!(error instanceof ApiError)) return 'AI 暫時沒有回應，請稍後再試。';
  if (error.errorCode === ErrorCode.AI_DAILY_LIMIT) return '今天的 AI 次數用完了';
  if (error.statusCode === 429 || error.errorCode === ErrorCode.TOO_MANY_REQUESTS) {
    return '太頻繁了，等一分鐘再試。';
  }
  if (error.errorCode === ErrorCode.AI_NOT_CONFIGURED) return 'AI 記帳還沒啟用。';
  if (error.errorCode === ErrorCode.AI_UNAVAILABLE) return 'AI 暫時沒有回應，請稍後再試。';
  return '送出失敗，請稍後再試。';
}
