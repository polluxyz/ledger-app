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
  type AssistantQuery,
  type AssistantTurnResponse,
  type CreateTransactionRequest,
  type LedgerSummary,
  type ManualTransactionType,
  type TransactionDraft,
} from '@ledger/shared';
import { ErrorCode } from '@ledger/shared';
import { useMobileViewport } from '../../app/use-mobile-viewport';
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
  applyDraftFieldEdit,
  canConfirmDraft,
  draftFromEditFields,
  draftLedgerBlockReason,
  isDraftRetyping,
  type AiDraftItem,
  type AiMessage,
  type DraftEditFields,
} from './ai-draft-item';
import { useAiParse } from './use-ai-parse';
import { useAssistantTurn } from './use-assistant-turn';
import { rebuildDraft } from './rebuild-draft';
import { createAssistantMotionHistory } from './assistant-motion';

interface ParsedMessage extends AiMessage {
  ledgerId: string;
  today: string;
  originalAmounts: TransactionDraft['amount'][];
  hasOtherRequest?: boolean;
  skippedReadOnlyCount?: number;
}

export interface AssistantTurnRecord extends AiMessage {
  ledgerId: string;
  today: string;
  response: AssistantTurnResponse;
}

interface AiSessionState {
  text: string;
  error: string | null;
  isParsing: boolean;
  pendingMessageId: number | null;
  conversationNumber: number;
  drafts: AiDraftItem[];
  history: AiDraftItem[];
  messages: ParsedMessage[];
  turns: AssistantTurnRecord[];
  lastQuery: AssistantQuery | null;
  lastQueryTurnId: number | null;
  lastQueryScopeLedgerId: string | null;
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
  assistantMotionHistory: ReturnType<typeof createAssistantMotionHistory>;
  setText: (text: string) => void;
  clearInput: () => void;
  resetConversation: () => void;
  getTextVersion: () => number;
  getIdentitySnapshot: () => AiSessionIdentitySnapshot;
  isIdentityCurrent: (snapshot: AiSessionIdentitySnapshot) => boolean;
  parse: (text: string, ledgerId: string) => Promise<boolean>;
  sendTurn: (
    text: string,
    ledgerId: string,
    options?: TurnOptions,
  ) => Promise<AssistantTurnResponse | null>;
  cancelTurn: () => void;
  updateTurnQuery: (turnId: number, query: AssistantQuery) => void;
  confirmDraft: (key: string, editingKey?: string | null) => Promise<boolean>;
  confirmAll: (editingKey: string | null, candidateKeys: readonly string[]) => Promise<void>;
  updateDraftAccount: (key: string, field: 'accountId' | 'toAccountId', accountId: string) => void;
  discardDraft: (key: string) => boolean;
  setDraftEdit: (key: string, field: keyof DraftEditFields, value: string) => void;
  hasPendingWrite: () => boolean;
  markDraftSaving: (key: string, saving: boolean) => boolean;
  removeSavedDraft: (key: string) => boolean;
  retypeDraft: (key: string, type: ManualTransactionType) => Promise<string | null>;
  cancelRetype: (key: string) => void;
  fillRetypedDraft: (key: string) => string | null;
  updateReviewedDraft: (key: string, draft: TransactionDraft, note: string) => boolean;
}

interface TurnOptions {
  canStartNewConversation?: boolean;
  queryOnlyLedger?: LedgerSummary;
}

const EMPTY_STATE: AiSessionState = {
  text: '',
  error: null,
  isParsing: false,
  pendingMessageId: null,
  conversationNumber: 0,
  drafts: [],
  history: [],
  messages: [],
  turns: [],
  lastQuery: null,
  lastQueryTurnId: null,
  lastQueryScopeLedgerId: null,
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
  const mobile = useMobileViewport();
  const queryClient = useContext(QueryClientContext);
  const activeLedger = useContext(ActiveLedgerContext)?.ledger;
  const ledgerId = activeLedgerId ?? activeLedger?.id ?? null;
  const ledgerAccess = activeLedger ? `${activeLedger.role}:${activeLedger.archivedAt}` : undefined;
  const currentUser = useCurrentUser();
  const { parse: requestParse } = useAiParse();
  const { submit: requestAssistantTurn } = useAssistantTurn();
  const createTransaction = useCreateTransactionForLedger();
  const [state, setState] = useState<AiSessionState>(EMPTY_STATE);
  const [assistantMotionHistory] = useState(createAssistantMotionHistory);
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
  const pendingRetypes = useRef(new Map<string, AbortController>()).current;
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

  const resetConversation = useCallback(
    (preserveText = true) => {
      identityRef.current.generation += 1;
      textVersionRef.current += 1;
      parseLockRef.current = false;
      parseRequestIdRef.current += 1;
      parseAbortRef.current?.abort();
      parseAbortRef.current = null;
      for (const request of pendingRetypes.values()) request.abort();
      pendingRetypes.clear();
      confirmAllRef.current = null;
      assistantMotionHistory.seen.clear();
      assistantMotionHistory.seenFiles = new WeakSet();

      // 已送出的寫入仍持有鎖，直到請求結束。
      const pendingWrite = writeLockRef.current;
      updateState((current) => ({
        ...EMPTY_STATE,
        conversationNumber: current.conversationNumber + 1,
        text: preserveText ? current.text : '',
        writingKey: pendingWrite?.key ?? null,
        busyKeys: pendingWrite ? new Set([pendingWrite.key]) : new Set<string>(),
      }));
    },
    [assistantMotionHistory, pendingRetypes, updateState],
  );

  useLayoutEffect(
    () => () => {
      // 其他分頁更換登入時，AuthProvider 會重建這棵樹；作廢舊閉包內的操作。
      identityRef.current.generation += 1;
      parseAbortRef.current?.abort();
      for (const request of pendingRetypes.values()) request.abort();
      pendingRetypes.clear();
      confirmAllRef.current = null;
    },
    [pendingRetypes],
  );

  useLayoutEffect(() => {
    const userId = currentUser.data?.id ?? null;
    const currentIdentity = identityRef.current;
    if (currentIdentity.token === token && currentIdentity.userId === userId) return;

    identityRef.current = {
      token,
      userId,
      generation: currentIdentity.generation,
    };
    resetConversation(false);
  }, [currentUser.data?.id, resetConversation, token]);

  useLayoutEffect(() => {
    const previous = parseScopeRef.current;
    parseScopeRef.current = { ledgerId, ledgerAccess };
    if (previous.ledgerId === ledgerId && previous.ledgerAccess === ledgerAccess) return;
    // 用請求序號隔離「切走再切回」；舊請求即使比取消先完成也寫不回。
    // 換帳本後不沿用上一個查詢條件（決策 566）。
    parseRequestIdRef.current += 1;
    parseLockRef.current = false;
    parseAbortRef.current?.abort();
    parseAbortRef.current = null;
    textVersionRef.current += 1;
    updateState((current) => ({
      ...current,
      text: '',
      error: null,
      isParsing: false,
      pendingMessageId: null,
      turns: mobile
        ? current.turns.filter(({ response }) => response.kind !== 'QUERY')
        : current.turns,
      lastQuery: null,
      lastQueryTurnId: null,
      lastQueryScopeLedgerId: null,
    }));
  }, [ledgerId, ledgerAccess, mobile, updateState]);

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
      const source = { text: sentence, ledgerId, today: toDateInputValue() };
      if (stateRef.current.text !== sentence) textVersionRef.current += 1;
      updateState((current) => ({
        ...current,
        text: sentence,
        error: null,
        isParsing: true,
        pendingMessageId: requestId,
      }));

      try {
        const response = await requestParse(source, request.signal);
        if (!isCurrentSession(snapshot) || parseRequestIdRef.current !== requestId) return false;
        if (response.drafts.length === 0) {
          updateState((current) => ({
            ...current,
            text: sentence,
            error: '看不懂，換個說法再試。',
          }));
          return false;
        }

        const items = response.drafts.map((draft, messagePosition) => {
          draftSequenceRef.current += 1;
          return {
            key: `ai-draft-${draftSequenceRef.current}`,
            idempotencyKey: createIdempotencyKey(),
            draft,
            messageId: requestId,
            messagePosition,
          };
        });
        if (stateRef.current.text !== '') textVersionRef.current += 1;
        updateState((current) => ({
          ...current,
          text: '',
          error: null,
          drafts: [...current.drafts, ...items],
          messages: [
            ...current.messages,
            {
              id: requestId,
              ...source,
              originalAmounts: response.drafts.map(({ amount }) => amount),
            },
          ],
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
          updateState((current) => ({ ...current, isParsing: false, pendingMessageId: null }));
        }
      }
    },
    [isCurrentSession, requestParse, updateState],
  );

  const cancelTurn = useCallback(() => {
    if (!parseAbortRef.current && !parseLockRef.current) return;
    parseRequestIdRef.current += 1;
    parseLockRef.current = false;
    parseAbortRef.current?.abort();
    parseAbortRef.current = null;
    updateState((current) => ({
      ...current,
      isParsing: false,
      pendingMessageId: null,
    }));
  }, [updateState]);

  const updateTurnQuery = useCallback(
    (turnId: number, query: AssistantQuery) => {
      const normalized: AssistantQuery = {
        ledgerId: query.ledgerId,
        from: query.from,
        to: query.to,
        perspective: query.perspective,
        ...(query.direction !== undefined ? { direction: query.direction } : {}),
        categoryIds: [...query.categoryIds],
        includeUncategorized: query.includeUncategorized,
      };
      updateState((current) => ({
        ...current,
        turns: current.turns.map((turn) =>
          turn.id === turnId && turn.response.kind === 'QUERY'
            ? { ...turn, response: { kind: 'QUERY', ...normalized } }
            : turn,
        ),
        lastQuery: current.lastQueryTurnId === turnId ? normalized : current.lastQuery,
      }));
    },
    [updateState],
  );

  const sendTurn = useCallback(
    async (
      text: string,
      targetLedgerId: string,
      options: TurnOptions = {},
    ): Promise<AssistantTurnResponse | null> => {
      const sentence = text.trim();
      const identity = identityRef.current;
      if (parseLockRef.current || sentence === '' || !identity.token || !identity.userId) {
        return null;
      }

      parseLockRef.current = true;
      const requestId = ++parseRequestIdRef.current;
      const request = new AbortController();
      parseAbortRef.current = request;
      const snapshot = { ...identity };
      const currentSnapshot = stateRef.current;
      const previousQuery =
        currentSnapshot.lastQuery && currentSnapshot.lastQueryScopeLedgerId === targetLedgerId
          ? currentSnapshot.lastQuery
          : undefined;
      const source = {
        text: sentence,
        ledgerId: targetLedgerId,
        today: toDateInputValue(),
        ...(previousQuery ? { previousQuery } : {}),
      };
      if (stateRef.current.text !== sentence) textVersionRef.current += 1;
      updateState((current) => ({
        ...current,
        text: sentence,
        error: null,
        isParsing: true,
        pendingMessageId: requestId,
      }));

      try {
        const result = await requestAssistantTurn(source, request.signal);
        if (!isCurrentSession(snapshot) || parseRequestIdRef.current !== requestId) return null;
        if (stateRef.current.text !== '') textVersionRef.current += 1;

        // 手機以檢視者或封存帳本查詢時，即使句子提到可寫帳本，也不建立草稿。
        const readOnly = options.queryOnlyLedger;
        const response: AssistantTurnResponse =
          readOnly && result.kind === 'DRAFTS' && result.drafts.length
            ? {
                kind: 'REJECTED',
                reason: readOnly.archivedAt ? 'LEDGER_ARCHIVED' : 'LEDGER_READ_ONLY',
                ledgerName: readOnly.name,
              }
            : result;

        if (response.kind === 'DRAFTS' && response.drafts.length > 0) {
          const items = response.drafts.map((draft, messagePosition) => {
            draftSequenceRef.current += 1;
            return {
              key: `ai-draft-${draftSequenceRef.current}`,
              idempotencyKey: createIdempotencyKey(),
              draft,
              messageId: requestId,
              messagePosition,
            };
          });
          updateState((current) => {
            const shouldReset =
              options.canStartNewConversation !== false &&
              current.drafts.length === 0 &&
              current.history.length === 0 &&
              current.turns.length > 0;
            const baseTurns = shouldReset ? [] : current.turns;
            const baseMessages = shouldReset ? [] : current.messages;
            const conversationNumber = shouldReset
              ? current.conversationNumber + 1
              : current.conversationNumber;
            if (shouldReset) {
              assistantMotionHistory.seen.clear();
              assistantMotionHistory.seenFiles = new WeakSet();
            }
            return {
              ...current,
              conversationNumber,
              text: '',
              error: null,
              drafts: [...current.drafts, ...items],
              turns: baseTurns,
              messages: [
                ...baseMessages,
                {
                  id: requestId,
                  text: sentence,
                  ledgerId: targetLedgerId,
                  today: source.today,
                  originalAmounts: response.drafts.map(({ amount }) => amount),
                  hasOtherRequest: response.hasOtherRequest,
                  skippedReadOnlyCount: response.skippedReadOnlyCount,
                },
              ],
              lastQuery: shouldReset ? null : current.lastQuery,
              lastQueryTurnId: shouldReset ? null : current.lastQueryTurnId,
              lastQueryScopeLedgerId: shouldReset ? null : current.lastQueryScopeLedgerId,
            };
          });
          return response;
        }

        const nextQuery: AssistantQuery | null =
          response.kind === 'QUERY'
            ? {
                ledgerId: response.ledgerId,
                from: response.from,
                to: response.to,
                perspective: response.perspective,
                ...(response.direction !== undefined ? { direction: response.direction } : {}),
                categoryIds: [...response.categoryIds],
                includeUncategorized: response.includeUncategorized,
              }
            : null;
        updateState((current) => ({
          ...current,
          text: '',
          error: null,
          turns: [
            ...current.turns,
            {
              id: requestId,
              text: sentence,
              ledgerId: targetLedgerId,
              today: source.today,
              response,
            },
          ],
          ...(nextQuery
            ? {
                lastQuery: nextQuery,
                lastQueryTurnId: requestId,
                lastQueryScopeLedgerId: targetLedgerId,
              }
            : {}),
        }));
        return response;
      } catch (error) {
        if (!isCurrentSession(snapshot) || parseRequestIdRef.current !== requestId) return null;
        if (stateRef.current.text !== sentence) textVersionRef.current += 1;
        updateState((current) => ({
          ...current,
          text: sentence,
          error: getParseErrorMessage(error),
        }));
        return null;
      } finally {
        if (parseRequestIdRef.current === requestId) {
          parseAbortRef.current = null;
          parseLockRef.current = false;
          updateState((current) => ({ ...current, isParsing: false, pendingMessageId: null }));
        }
      }
    },
    [assistantMotionHistory, isCurrentSession, requestAssistantTurn, updateState],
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
          if (item.key !== key || item.edit || isDraftRetyping(item)) return item;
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
          return applyDraftFieldEdit(
            { ...item, draft: { ...item.draft, [field]: accountId } },
            field === 'accountId' ? 'account' : 'toAccount',
            accountId,
          );
        }),
      }));
    },
    [updateState],
  );

  const cancelRetype = useCallback(
    (key: string) => {
      const request = pendingRetypes.get(key);
      if (!request) return;
      pendingRetypes.delete(key);
      request.abort();
      updateState((state) => ({
        ...state,
        drafts: state.drafts.map((item) =>
          item.key === key ? { ...item, retype: undefined } : item,
        ),
      }));
    },
    [pendingRetypes, updateState],
  );

  const discardDraft = useCallback(
    (key: string): boolean => {
      const current = stateRef.current;
      if (current.isConfirmingAll || current.busyKeys.size > 0) return false;
      const item = current.drafts.find((entry) => entry.key === key);
      if (!item || (item.edit && !window.confirm('這筆草稿有未儲存的內容。要放棄修改嗎？')))
        return false;
      cancelRetype(key);
      updateState((state) => ({
        ...state,
        drafts: state.drafts.filter((item) => item.key !== key),
      }));
      return true;
    },
    [cancelRetype, updateState],
  );

  const replaceDraftType = useCallback(
    (item: AiDraftItem, type: ManualTransactionType, parsed?: TransactionDraft): string => {
      const { key } = item;
      const original = { ...item, retype: undefined };
      const revised = rebuildDraft(original, type, parsed);
      const amount = item.edit
        ? draftFromEditFields(item.draft, item.edit).amount
        : item.draft.amount;
      const newKey = `ai-draft-${++draftSequenceRef.current}`;
      // 若之前的確認已入帳但回應遺失，沿用原防重鍵可阻止同一筆再寫入。
      updateState((state) => ({
        ...state,
        drafts: state.drafts.map((entry) =>
          entry.key === key
            ? {
                ...original,
                ...revised,
                key: newKey,
                previousKey: item.previousKey ?? key,
                error: undefined,
                needsReview: true,
              }
            : entry,
        ),
        history: [
          ...state.history,
          {
            ...original,
            draft: { ...original.draft, amount },
            edit: undefined,
            status: 'superseded',
            replacementType: type,
          },
        ],
      }));
      return newKey;
    },
    [updateState],
  );

  const retypeDraft = useCallback(
    async (key: string, type: ManualTransactionType): Promise<string | null> => {
      const current = stateRef.current;
      const snapshot = { ...identityRef.current };
      if (
        current.isConfirmingAll ||
        current.busyKeys.size > 0 ||
        pendingRetypes.has(key) ||
        !snapshot.userId ||
        !snapshot.token ||
        readToken() !== snapshot.token
      )
        return null;
      const item = current.drafts.find((entry) => entry.key === key);
      if (!item || item.draft.type === type) return null;
      const message = current.messages.find(({ id }) => id === item.messageId);
      if (!message || item.messagePosition === undefined) return replaceDraftType(item, type);

      const { text, ledgerId, today, originalAmounts } = message;
      const position = item.messagePosition;
      const request = new AbortController();
      pendingRetypes.set(key, request);
      updateState((state) => ({
        ...state,
        drafts: state.drafts.map((entry) =>
          entry.key === key ? { ...entry, retype: { type } } : entry,
        ),
      }));
      // 同一筆可取消再送，只有仍在等的請求能更新目前登入的草稿。
      const currentItem = () => {
        if (
          pendingRetypes.get(key) !== request ||
          !isCurrentSession(snapshot) ||
          readToken() !== snapshot.token
        )
          return undefined;
        return stateRef.current.drafts.find((entry) => entry.key === key);
      };
      try {
        const { drafts } = await requestParse(
          { text, ledgerId, today, requestedType: type },
          request.signal,
        );
        const latest = currentItem();
        if (!latest) return null;
        const candidate = drafts[position];
        const matched =
          drafts.length === originalAmounts.length &&
          candidate?.type === type &&
          candidate.ledgerId === latest.draft.ledgerId &&
          (drafts.length === 1 ||
            candidate.amount === null ||
            candidate.amount === originalAmounts[position]);
        return replaceDraftType(latest, type, matched ? candidate : undefined);
      } catch (error) {
        if (currentItem()) {
          const message = getParseErrorMessage(error);
          updateState((state) => ({
            ...state,
            drafts: state.drafts.map((entry) =>
              entry.key === key ? { ...entry, retype: { type, error: message } } : entry,
            ),
          }));
        }
        return null;
      } finally {
        if (pendingRetypes.get(key) === request) pendingRetypes.delete(key);
      }
    },
    [isCurrentSession, pendingRetypes, replaceDraftType, requestParse, updateState],
  );

  const fillRetypedDraft = useCallback(
    (key: string): string | null => {
      const current = stateRef.current;
      if (current.isConfirmingAll || current.busyKeys.size > 0) return null;
      const item = current.drafts.find((entry) => entry.key === key);
      return item?.retype?.error ? replaceDraftType(item, item.retype.type) : null;
    },
    [replaceDraftType],
  );

  const updateReviewedDraft = useCallback(
    (key: string, draft: TransactionDraft, note: string): boolean => {
      const current = stateRef.current;
      if (current.isConfirmingAll || current.busyKeys.size > 0 || !isDraftComplete(draft))
        return false;
      const item = current.drafts.find((entry) => entry.key === key);
      if (
        !item ||
        isDraftRetyping(item) ||
        item.draft.ledgerId !== draft.ledgerId ||
        item.draft.type !== draft.type
      )
        return false;
      updateState((state) => ({
        ...state,
        drafts: state.drafts.map((entry) =>
          entry.key === key
            ? {
                ...entry,
                draft,
                note,
                needsReview: false,
                error: undefined,
                edit: undefined,
              }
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
        const current = stateRef.current;
        if (
          current.isConfirmingAll ||
          pendingRetypes.has(key) ||
          !current.drafts.some((item) => item.key === key)
        )
          return false;
        return acquireWriteLock(key, 'form') !== null;
      }
      const lock = writeLockRef.current;
      if (lock?.owner === 'form' && lock.key === key) releaseWriteLock(lock);
      return true;
    },
    [acquireWriteLock, pendingRetypes, releaseWriteLock],
  );

  const setDraftEdit = useCallback(
    (key: string, field: keyof DraftEditFields, value: string) => {
      if (hasPendingWrite() || pendingRetypes.has(key)) return;
      updateState((state) => ({
        ...state,
        drafts: state.drafts.map((item) =>
          item.key === key ? applyDraftFieldEdit(item, field, value) : item,
        ),
      }));
    },
    [hasPendingWrite, pendingRetypes, updateState],
  );

  const removeSavedDraft = useCallback(
    (key: string): boolean => {
      const lock = writeLockRef.current;
      const identity = identityRef.current;
      const item = stateRef.current.drafts.find((draft) => draft.key === key);
      // 表單可先卸載，但只有送出時的登入狀態可以結清草稿。
      if (
        lock?.owner !== 'form' ||
        lock.key !== key ||
        lock.generation !== identity.generation ||
        readToken() !== identity.token ||
        !item
      ) {
        return false;
      }
      updateState((current) => ({
        ...current,
        drafts: current.drafts.filter((item) => item.key !== key),
        history: [...current.history, { ...item, status: 'confirmed' }],
      }));
      return true;
    },
    [updateState],
  );

  const value = useMemo<AiSessionValue>(
    () => ({
      ...state,
      assistantMotionHistory,
      setText,
      clearInput,
      resetConversation,
      getTextVersion,
      getIdentitySnapshot,
      isIdentityCurrent: isCurrentSession,
      parse,
      sendTurn,
      cancelTurn,
      updateTurnQuery,
      confirmDraft,
      confirmAll,
      updateDraftAccount,
      discardDraft,
      setDraftEdit,
      hasPendingWrite,
      markDraftSaving,
      removeSavedDraft,
      retypeDraft,
      cancelRetype,
      fillRetypedDraft,
      updateReviewedDraft,
    }),
    [
      state,
      assistantMotionHistory,
      setText,
      clearInput,
      resetConversation,
      getTextVersion,
      getIdentitySnapshot,
      isCurrentSession,
      parse,
      sendTurn,
      cancelTurn,
      updateTurnQuery,
      confirmDraft,
      confirmAll,
      updateDraftAccount,
      discardDraft,
      setDraftEdit,
      hasPendingWrite,
      markDraftSaving,
      removeSavedDraft,
      retypeDraft,
      cancelRetype,
      fillRetypedDraft,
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
  if (error.errorCode === ErrorCode.AI_SUBSCRIPTION_LIMIT) return 'Claude 額度用完了，請先手動記帳';
  return '送出失敗，請稍後再試。';
}
