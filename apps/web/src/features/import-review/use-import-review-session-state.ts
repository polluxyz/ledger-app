/** 共享匯入狀態及請求。每次身分或帳本切換會卸載舊狀態並取消請求。 */
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type SetStateAction,
} from 'react';
import { ApiError } from '../../lib/api-client';
import { createIdempotencyKey } from '../../lib/idempotency-key';
import { toUserMessage } from '../../lib/error-messages';
import { collectCheckedPage, type CheckedPages } from './checked-pages';
import {
  assignmentDefaults,
  receiptDetailsDefaults,
  columnFormId,
  draftDefaults,
  draftTypeDefaults,
  pruneFields,
  reconcileSavedFields,
  REVIEW_CATEGORY_TYPES,
  worksheetDefaults,
} from './review-form-fields';
import {
  ImportBatchUnavailable,
  ImportProgressError,
  readAfterWrite,
  isImportNotOpen,
  isReviewReadConflict,
  type ImportCapability,
} from './production-review-service';
import type {
  ConfirmationDetail,
  ConfirmationRecord,
  Page,
  PostingResult,
  UndoPreview,
  UndoResult,
} from './import-accounting';
import {
  INITIAL_SCOPE,
  type ColumnPreview,
  type ConfirmationPreview,
  type DocumentPreview,
  type EditDraft,
  type ImportReviewService,
  type MatchingPreview,
  type ProductionReviewService,
  type ReceiptSource,
  type ResumableBatch,
  type ReviewAction,
  type ReviewBatch,
  type ReviewDocument,
  type ReviewDraft,
  type ReviewScope,
  type ReviewView,
  type SetDraftType,
} from './review-service';

type PreviewDialog = {
  kind: 'preview';
  doc: ReviewDocument;
  data: DocumentPreview;
  panel?: boolean;
  closeAfterSave?: AbortSignal;
};

type DraftEditSnapshot = Pick<ReviewView, 'batch' | 'scope' | 'version' | 'reviewVersion'>;

export type ReviewDialog =
  | { kind: 'upload'; document?: ReviewDocument; files?: File[]; panel?: boolean }
  | PreviewDialog
  | { kind: 'columns'; doc: ReviewDocument; data: ColumnPreview; panel?: boolean }
  | { kind: 'matching'; data: MatchingPreview }
  | { kind: 'edit'; row: ReviewDraft; afterType?: DraftEditSnapshot }
  | { kind: 'correctReceipt'; draftId: string; item: ReceiptSource }
  | { kind: 'summary'; data: ConfirmationPreview; key: string }
  | { kind: 'posted'; data: ConfirmationPreview; key: string; result: PostingResult }
  | { kind: 'undo'; batchId: string; data: UndoPreview; key: string }
  | { kind: 'undone'; batchId: string; result: UndoResult }
  | { kind: 'exclusion'; doc: ReviewDocument };

export interface SessionOptions {
  identity: string;
  ledgerId?: string;
  createService: () => ImportReviewService;
  production?: boolean;
  onMoneyWrite?: () => void;
}

type ProgressTarget = {
  batchId: string;
  scope: ReviewScope;
  resume?: boolean;
};

type ProgressRefresh = ProgressTarget & { source: 'panel' | 'poll' };
type PostedDialog = Extract<ReviewDialog, { kind: 'posted' }>;
type ConversationBatch = {
  settled: boolean;
  uncertain: boolean;
  posting?: { confirmationId?: string; version?: string };
};
const UNRESOLVED_BATCH: ConversationBatch = {
  settled: false,
  uncertain: false,
};
type SelectedBatch = {
  id: string;
  status: 'opening' | 'ready' | 'stale' | 'expired';
  retry?: Omit<ProgressRefresh, 'batchId'> & { error: string };
  posting?: PostedDialog;
};
type HistoryScope = 'history' | 'record';
type DialogScreen = {
  kind: 'local' | 'hidden' | 'conversation' | 'history' | 'record' | 'review' | 'transaction';
  batchId?: string;
  itemId?: string;
};

type ActiveRequest = AbortController & {
  target: () => ProgressTarget | null;
  dialogScreen: DialogScreen;
  savingPreview?: PreviewDialog;
  historyOperation?: HistoryScope;
};

const MAX_POLL_FAILURES = 3;
const BATCH_EXPIRED = '這筆匯入資料已到期、已清除或無法存取。';

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === 'string' ? error : '無法完成這次操作。';
}

function hasPendingReview(view: ReviewView) {
  return (
    view.documents.some(({ state, uploadRejected }) => !uploadRejected && state !== 'ready') ||
    [
      view.counts.ready,
      view.counts.missing,
      view.counts.duplicate,
      view.counts.match,
      view.counts.issue,
    ].some(Boolean)
  );
}

function coversBatch(view: ReviewView) {
  if (!view.scope.documentId) return true;
  const documents = view.documents.filter(({ uploadRejected }) => !uploadRejected);
  return documents.length === 1 && documents[0]?.id === view.scope.documentId;
}

/** 優先使用不受篩選影響的整批狀態計數；缺少時才退回文件範圍計數。 */
function settledCounts(view: ReviewView) {
  if (view.statusCounts) {
    return {
      total: view.batchTotals.sourceRows,
      booked: view.statusCounts.POSTED,
      skipped: view.statusCounts.SKIPPED,
      undone: view.statusCounts.UNDONE,
    };
  }
  if (!coversBatch(view)) return null;
  const { all, booked, skipped, undone } = view.counts;
  return { total: all, booked, skipped, undone };
}

function checkConversationBatch(batch: ConversationBatch, view: ReviewView): ConversationBatch {
  const counts = settledCounts(view);
  const hasUndone =
    view.batchTotals.undone > 0 || (counts ? counts.undone > 0 : view.counts.undone > 0);
  // 入帳證據僅適用於原核對版本。版本改變或已有撤銷列時，改用新快照的來源列狀態。
  const posting =
    hasUndone || (batch.posting?.version && batch.posting.version !== view.version)
      ? batch.posting && { confirmationId: batch.posting.confirmationId }
      : batch.posting;
  const covered =
    !hasUndone &&
    (Boolean(posting?.version && posting.version === view.version) ||
      Boolean(counts && counts.total > 0 && counts.total === counts.booked + counts.skipped));
  return {
    ...batch,
    posting,
    settled:
      covered &&
      view.documents.length > 0 &&
      view.documents.every(({ state, uploadRejected }) => state === 'ready' && !uploadRejected),
  };
}

const isActiveDocument = ({ state }: ReviewDocument) => state === 'queued' || state === 'reading';
const isMissingBatch = (reason: unknown) =>
  reason instanceof ApiError && [404, 410].includes(reason.statusCode);

export function useSessionState({
  identity,
  ledgerId,
  createService,
  production,
  onMoneyWrite,
}: SessionOptions) {
  const [owner, setOwner] = useState(() => ({ identity, ledgerId, service: createService() }));
  const { service } = owner;
  const accounting = production ? (service as ProductionReviewService) : undefined;
  const [batches, setBatches] = useState<ReviewBatch[] | null>(null);
  const [snapshot, setView] = useState<ReviewView | null>(null);
  const [selected, setSelected] = useState<SelectedBatch | null>(null);
  const [conversationBatches, setConversationBatches] = useState(
    new Map<string, ConversationBatch>(),
  );
  const [inventoryRevision, setInventoryRevision] = useState(0);
  const view =
    !accounting ||
    (snapshot?.batch.id === selected?.id &&
      (selected?.status === 'ready' || selected?.status === 'stale'))
      ? snapshot
      : null;
  const currentView = useRef<ReviewView | null>(null);
  const [history, setHistory] = useState<Page<ConfirmationRecord> | null>(null);
  const [historyPage, setHistoryPage] = useState(1);
  const [record, setRecord] = useState<{ batchId: string; data: ConfirmationDetail } | null>(null);
  const [openDialogState, setOpenDialogState] = useState<{
    screen: DialogScreen;
    content: ReviewDialog;
  } | null>(null);
  const dialog = openDialogState?.content ?? null;
  const [inspectedId, setInspectedId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [historyError, setHistoryError] = useState('');
  const [recordError, setRecordError] = useState('');
  const [busy, setBusy] = useState(false);
  const [accessLost, setAccessLost] = useState(false);
  const accessGeneration = useRef(0);
  const getAccessGeneration = useCallback(() => accessGeneration.current, []);
  const [importClosed, setImportClosed] = useState(false);
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const [staleHistory, setStaleHistory] = useState(false);
  const [staleRecord, setStaleRecord] = useState(false);
  const refresh = selected?.retry ?? null;
  const panelBlocked = refresh?.source === 'panel';
  const batchError = selected?.status === 'expired' ? BATCH_EXPIRED : refresh?.error;
  const [files, setFiles] = useState<File[]>([]);
  const [uploadReceipt, setUploadReceipt] = useState<{
    batchId: string;
    names: string[];
    partialCount?: number;
  } | null>(null);
  const [resumeFailed, setResumeFailed] = useState(false);
  const pollFailures = useRef(0);
  const [resumable, setResumable] = useState<ResumableBatch[]>([]);
  const [skippedBatches, setSkippedBatches] = useState<ReviewBatch[]>([]);
  const [rejections, setRejections] = useState(0);
  const [checks, setChecks] = useState<Record<string, CheckedPages>>({});
  const [submittedCopies, setSubmittedCopies] = useState<ReadonlyMap<string, string>>(new Map());
  const [columnPreview, setColumnPreview] = useState<{
    doc: ReviewDocument;
    data: ColumnPreview;
  } | null>(null);
  const [disclosureDoc, setDisclosureDoc] = useState<string | null>(null);
  const active = useRef<ActiveRequest | null>(null);
  const dialogScreen = useRef<DialogScreen>({ kind: 'local' });
  const pendingPosts = useRef(new Map<string, Extract<ReviewDialog, { kind: 'summary' }>>());
  const pendingFields = useRef(new Map<string, { value: object }>());
  const expiredBatches = useRef(new Set<string>());
  const pageLoad = useRef<AbortController | null>(null);
  const pollLoad = useRef<AbortController | null>(null);
  const resumeLoad = useRef<AbortController | null>(null);
  const mounted = useRef(false);
  const setDialog = useCallback((update: SetStateAction<ReviewDialog | null>) => {
    const current = dialogScreen.current;
    const screen = active.current?.dialogScreen ?? current;
    if (update !== null && (screen !== current || screen.kind === 'hidden')) return;
    setOpenDialogState((previous) => {
      const contents = previous?.screen === screen ? previous.content : null;
      const next = typeof update === 'function' ? update(contents) : update;
      return next === contents ? previous : next && { screen, content: next };
    });
  }, []);
  const setDialogScreen = useCallback(
    (kind: DialogScreen['kind'], batchId?: string, itemId?: string) => {
      const current = dialogScreen.current;
      if (current.kind === kind && current.batchId === batchId && current.itemId === itemId) return;
      dialogScreen.current = { kind, batchId, itemId };
      setOpenDialogState(null);
    },
    [],
  );
  function isDialogCurrent(content: ReviewDialog | null) {
    return Boolean(
      content &&
      openDialogState?.content === content &&
      openDialogState.screen === dialogScreen.current,
    );
  }
  if (owner.identity !== identity || owner.ledgerId !== ledgerId) {
    // 在第一次繪製新帳本前清除舊狀態。保留 Provider 下方的交易表單。
    setOwner({ identity, ledgerId, service: createService() });
    setBatches(null);

    setView(null);
    setSelected(null);
    setConversationBatches(new Map());
    setHistory(null);
    setHistoryPage(1);

    setRecord(null);
    setOpenDialogState(null);
    setInspectedId(null);
    setError('');
    setHistoryError('');
    setRecordError('');
    setBusy(false);
    setAccessLost(false);
    setImportClosed(false);
    setNeedsRefresh(false);
    setStaleHistory(false);
    setStaleRecord(false);
    setFiles([]);
    setUploadReceipt(null);
    setResumable([]);
    setSkippedBatches([]);
    setResumeFailed(false);
    setRejections(0);
    setChecks({});
    setSubmittedCopies(new Map());
    setColumnPreview(null);
    setDisclosureDoc(null);
  }
  useLayoutEffect(() => {
    mounted.current = true;
    const expired = expiredBatches.current;
    const posts = pendingPosts.current;
    const fields = pendingFields.current;
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (!fields.size) return;
      event.preventDefault();
      event.returnValue = true;
    };
    if (accounting) window.addEventListener('beforeunload', beforeUnload);
    return () => {
      mounted.current = false;
      currentView.current = null;
      pageLoad.current?.abort();
      pollLoad.current?.abort();
      resumeLoad.current?.abort();
      active.current?.abort();
      active.current = null;
      expired.clear();
      posts.clear();
      fields.clear();
      window.removeEventListener('beforeunload', beforeUnload);
      accounting?.clearSession();
    };
  }, [accounting, service, identity, ledgerId]);

  // 文件改版時只作廢綁定該文件的資料。
  const updateProgress = useCallback(
    (next: ReviewView | null) => {
      const previous = currentView.current;
      currentView.current = next;
      setView(next);
      if (next) {
        setConversationBatches((current) => {
          const batch = current.get(next.batch.id);
          return batch
            ? new Map(current).set(next.batch.id, checkConversationBatch(batch, next))
            : current;
        });
        const versions = new Map(
          next.documents.map(({ id, contentVersion }) => [id, contentVersion]),
        );
        const rows = new Map(next.rows.map((row) => [row.id, row]));
        const receipts = new Map(next.rows.map((row) => [row.draftId ?? row.id, row.receipt]));
        for (const key of pendingFields.current.keys()) {
          const [batchId, documentId, version, form, id] = JSON.parse(key) as [
            string,
            string | null,
            number | null,
            string,
            string,
          ];
          if (batchId !== next.batch.id) continue;
          if (
            documentId &&
            (!versions.has(documentId) || (versions.get(documentId) ?? null) !== version)
          ) {
            pendingFields.current.delete(key);
            continue;
          }
          const row = rows.get(id);
          const receipt = receipts.get(id);
          if (form === 'draft' && row)
            reconcileSavedFields(pendingFields.current, key, draftDefaults(row));
          if (form === 'draft-type' && row)
            reconcileSavedFields(
              pendingFields.current,
              key,
              draftTypeDefaults(row, next.categoryOptions),
            );
          if (form === 'receipt-details' && receipt)
            reconcileSavedFields(pendingFields.current, key, receiptDetailsDefaults(receipt));
          if (form === 'assignments' && receipt)
            reconcileSavedFields(
              pendingFields.current,
              key,
              assignmentDefaults(receipt.adjustments),
            );
        }
      }
      if (!previous || !next || previous.batch.id !== next.batch.id) return;
      const changed = new Set(
        previous.documents
          .filter((doc) => {
            const latest = next.documents.find(({ id }) => id === doc.id);
            return (
              !latest ||
              latest.contentVersion !== doc.contentVersion ||
              latest.pageCount !== doc.pageCount
            );
          })
          .map(({ id }) => id),
      );
      if (!changed.size) return;
      const keys = [...changed].map((id) => JSON.stringify([next.batch.id, id]));
      setChecks((current) => {
        const remaining = { ...current };
        for (const key of keys) delete remaining[key];
        return remaining;
      });
      setSubmittedCopies((current) => {
        const remaining = new Map(current);
        for (const key of keys) remaining.delete(key);
        return remaining;
      });
      setColumnPreview((current) => (current && changed.has(current.doc.id) ? null : current));
      setDisclosureDoc((current) => (current && changed.has(current) ? null : current));
      setDialog((current) => {
        if (!current) return current;
        const documentId =
          'doc' in current
            ? current.doc.id
            : current.kind === 'upload'
              ? current.document?.id
              : current.kind === 'edit'
                ? current.row.documentId
                : current.kind === 'correctReceipt'
                  ? previous.rows.find(({ draftId, id }) => (draftId ?? id) === current.draftId)
                      ?.documentId
                  : undefined;
        return documentId && changed.has(documentId) ? null : current;
      });
    },
    [setDialog],
  );

  const acceptSnapshot = useCallback(
    (next: ReviewView, opening = false) => {
      if (expiredBatches.current.has(next.batch.id)) return;
      pollFailures.current = 0;
      setSelected((current) =>
        opening || current?.id === next.batch.id
          ? {
              id: next.batch.id,
              status: 'ready',
              posting: current?.id === next.batch.id ? current.posting : undefined,
            }
          : current,
      );
      setNeedsRefresh(false);
      setInspectedId((current) => (next.rows.some(({ id }) => id === current) ? current : null));
      setDialog((current) =>
        current?.kind === 'edit' &&
        !current.afterType &&
        !next.rows.some(({ id }) => id === current.row.id)
          ? null
          : current,
      );
      updateProgress(next);
    },
    [setDialog, updateProgress],
  );

  const expireBatch = useCallback(
    (batchId: string) => {
      expiredBatches.current.add(batchId);
      pendingPosts.current.delete(batchId);
      for (const key of pendingFields.current.keys()) {
        if ((JSON.parse(key) as [string])[0] === batchId) pendingFields.current.delete(key);
      }
      if (active.current?.target()?.batchId === batchId) {
        active.current.abort();
        active.current = null;
        setBusy(false);
      }
      setSelected((current) =>
        current?.id === batchId ? { id: batchId, status: 'expired' } : current,
      );
      setConversationBatches((current) => {
        const batch = current.get(batchId);
        return batch
          ? new Map(current).set(batchId, { ...batch, settled: false, posting: undefined })
          : current;
      });
      setUploadReceipt((current) => (current?.batchId === batchId ? null : current));
      // 防重鍵只屬於未完成的上傳。已收名單不能拿來判斷待送檔案的批次。
      const expiredFiles = accounting?.discardPanelUpload(batchId);
      if (expiredFiles) setFiles((current) => current.filter((file) => !expiredFiles.has(file)));
      setResumable((current) => current.filter(({ id }) => id !== batchId));
      setSkippedBatches((current) => current.filter(({ id }) => id !== batchId));
      setBatches((current) => current?.filter(({ id }) => id !== batchId) ?? null);
      const reviewing = currentView.current?.batch.id === batchId;
      setOpenDialogState((current) =>
        current?.screen.batchId === batchId || (reviewing && current?.screen.kind === 'local')
          ? null
          : current,
      );
      if (!reviewing) return;
      updateProgress(null);
      pollFailures.current = 0;
      setNeedsRefresh(false);
      setChecks({});
      setColumnPreview(null);
      setDisclosureDoc(null);
      setInspectedId(null);
    },
    [accounting, updateProgress],
  );

  const batchStatus = useMemo(
    () => ({ isExpired: (id: string) => expiredBatches.current.has(id), expire: expireBatch }),
    [expireBatch],
  );

  const clearAttachments = useCallback(
    (keepHistory = false) => {
      pendingPosts.current.clear();
      pendingFields.current.clear();
      accounting?.clearSession();
      pollLoad.current?.abort();
      resumeLoad.current?.abort();
      setFiles([]);
      setUploadReceipt(null);
      updateProgress(null);
      setSelected(null);
      setConversationBatches(new Map());
      setResumable([]);
      setSkippedBatches([]);
      setResumeFailed(false);
      setChecks({});
      setSubmittedCopies(new Map());
      setColumnPreview(null);
      setDisclosureDoc(null);
      setInspectedId(null);
      setOpenDialogState((current) =>
        keepHistory && current?.screen.kind === 'record' ? current : null,
      );
    },
    [accounting, updateProgress],
  );

  function resetConversation() {
    active.current?.abort();
    active.current = null;
    pageLoad.current?.abort();
    clearAttachments();
    setHistory(null);
    setRecord(null);
    setError('');
    setNeedsRefresh(false);
    setBusy(false);
    setInventoryRevision((revision) => revision + 1);
  }

  const loseAccess = useCallback(
    (reason: unknown) => {
      if (!(reason instanceof ApiError)) return false;
      const closed = isImportNotOpen(reason);
      if (
        !closed &&
        ![401, 403].includes(reason.statusCode) &&
        reason.errorCode !== 'LEDGER_ARCHIVED'
      )
        return false;
      accessGeneration.current++;
      active.current?.abort();
      active.current = null;
      pageLoad.current?.abort();
      setBusy(false);
      clearAttachments(closed);
      setNeedsRefresh(false);
      setImportClosed(closed);
      setAccessLost(!closed);
      if (!closed) {
        setRecord(null);
        setHistory(null);
        setBatches(null);
        setHistoryError('');
        setRecordError('');

        setError('目前無法操作這本帳本的匯入。');
      }
      return true;
    },
    [clearAttachments],
  );

  const requireRead = useCallback(({ batchId, ...target }: ProgressRefresh, error: string) => {
    setSelected((current) =>
      current?.id === batchId && current.status !== 'expired'
        ? { ...current, retry: { ...target, error } }
        : current,
    );
  }, []);

  const failProgressRead = useCallback(
    (reason: unknown, target: ProgressTarget, source: ProgressRefresh['source']) => {
      if (expiredBatches.current.has(target.batchId)) return;
      if (loseAccess(reason)) return;
      if (source === 'panel' && reason instanceof ApiError && !isReviewReadConflict(reason))
        setRejections((count) => count + 1);
      if (
        reason instanceof ImportBatchUnavailable ||
        (isMissingBatch(reason) && !target.scope.documentId)
      ) {
        expireBatch(target.batchId);
        return;
      }
      const recovery = isMissingBatch(reason) ? { ...target, scope: INITIAL_SCOPE } : target;
      requireRead({ ...recovery, source }, '無法讀取最新匯入進度。');
    },
    [expireBatch, loseAccess, requireRead],
  );

  const initializeDemo = useCallback(() => {
    const load = new AbortController();
    pageLoad.current = load;
    setBusy(true);
    void service
      .list(load.signal)
      .then((items) => {
        if (!load.signal.aborted) setBatches(items);
      })
      .catch((reason: unknown) => {
        if (!load.signal.aborted) setError(errorMessage(reason));
      })
      .finally(() => {
        if (!load.signal.aborted && pageLoad.current === load) {
          pageLoad.current = null;
          setBusy(false);
        }
      });
    return () => load.abort();
  }, [service]);

  const applyCapability = useCallback(
    (status: ImportCapability, generation: number) => {
      if (generation !== accessGeneration.current) return;
      if (status === 'open') {
        setImportClosed(false);
        setAccessLost(false);
        setError((current) => (current === '目前無法操作這本帳本的匯入。' ? '' : current));
      } else if (
        status === 'not-open' ||
        status === 'login-required' ||
        status === 'ledger-unavailable'
      ) {
        const keepHistory = status === 'not-open';
        if (!keepHistory || !active.current?.historyOperation) {
          active.current?.abort();
          active.current = null;
          setBusy(false);
        }
        pageLoad.current?.abort();
        clearAttachments(keepHistory);
        if (!keepHistory) {
          setRecord(null);
          setHistory(null);
        }
        setImportClosed(status === 'not-open');
        setAccessLost(status !== 'not-open');
      }
    },
    [clearAttachments],
  );

  async function reject(
    reason: unknown,
    signal: AbortSignal,
    panel: boolean,
    doc: ReviewDocument | undefined,
    readSource: ProgressRefresh['source'] | undefined,
    target: ProgressTarget | null = view ? { batchId: view.batch.id, scope: view.scope } : null,
  ) {
    if (signal.aborted) return;
    const source = readSource ?? 'panel';
    if (reason instanceof ImportProgressError) {
      setDialog(null);
      if (doc) forgetDocument(doc.id, true);
      if (target) failProgressRead(reason.reason, target, source);
      else setError(reason.message);
      return;
    }
    if (target && readSource) {
      failProgressRead(reason, target, source);
      return;
    }
    if (loseAccess(reason)) return;
    if (reason instanceof ImportBatchUnavailable) {
      expireBatch(reason.batchId);
      return;
    }
    if (!accounting || !(reason instanceof ApiError)) {
      setError(accounting ? toUserMessage(reason) : errorMessage(reason));
      return;
    }
    const { statusCode, errorCode } = reason;
    if (panel) setRejections((count) => count + 1);
    if (errorCode === 'IMPORT_RECOGNITION_BUSY') {
      setError(toUserMessage(reason));
      return;
    }
    const missing = isMissingBatch(reason);
    if (missing || statusCode === 409) {
      setSelected((current) =>
        current?.id === target?.batchId && current?.posting
          ? { ...current, posting: undefined }
          : current,
      );
      setInspectedId(null);
      setDialog(null);
      setChecks({});
      setColumnPreview(null);
      setDisclosureDoc(null);
      if (dialog?.kind === 'summary' || dialog?.kind === 'posted') onMoneyWrite?.();
    }
    if (missing) {
      if (target) {
        if (statusCode === 410) expireBatch(target.batchId);
        // 文件、草稿和批次共用 NOT_FOUND。先回到不限定文件的批次範圍。
        else requireRead({ batchId: target.batchId, scope: INITIAL_SCOPE, source }, BATCH_EXPIRED);
      } else setError(BATCH_EXPIRED);
    } else if (statusCode === 409) {
      const needsOriginal = errorCode === 'IMPORT_DOCUMENT_REQUIRED';
      const message = needsOriginal
        ? panel && doc && view
          ? ''
          : '原檔已無法使用，請補上原始文件。'
        : '匯入資料或權限已變更。請重新讀取後再確認。';
      if (target && (!needsOriginal || !panel)) requireRead({ ...target, source }, message);
      else setError(message);
      if (panel && needsOriginal && doc && view) {
        updateProgress({
          ...view,
          documents: view.documents.map((item) =>
            item.id === doc.id ? { ...item, error: errorCode } : item,
          ),
        });
      }
      if (panel && errorCode === 'IMPORT_VERSION_CONFLICT' && target) {
        // 只重新讀取目前批次。任何寫入都要等使用者再次操作。
        try {
          const next = await service.review({
            batchId: target.batchId,
            scope: target.scope,
            signal,
          });
          if (!signal.aborted && next.batch.id === target.batchId) {
            acceptSnapshot(next);
            setError('匯入進度已更新，請重新檢查。');
          }
        } catch (refreshError) {
          if (signal.aborted) return;
          failProgressRead(refreshError, target, 'panel');
        }
      }
    } else {
      setError(toUserMessage(reason));
    }
  }

  function run<T>(
    operation: (signal: AbortSignal) => Promise<T>,
    accept: (data: T, signal: AbortSignal) => void,
    panel = false,
    doc?: ReviewDocument,
    recovery?: () => ProgressTarget | null,
    readSource?: ProgressRefresh['source'],
    savingPreview?: PreviewDialog,
    historyOperation?: HistoryScope,
  ) {
    const target =
      recovery ?? (() => (view ? { batchId: view.batch.id, scope: view.scope } : null));
    const batchId = target()?.batchId;
    if (
      !mounted.current ||
      active.current ||
      accessLost ||
      (batchId && expiredBatches.current.has(batchId))
    )
      return;
    pageLoad.current?.abort();
    pollLoad.current?.abort();
    pollLoad.current = null;
    const controller = Object.assign(new AbortController(), {
      target,
      dialogScreen: dialogScreen.current,
      savingPreview,
      historyOperation,
    });
    active.current = controller;
    setBusy(true);
    const reportError =
      historyOperation === 'history'
        ? setHistoryError
        : historyOperation === 'record'
          ? setRecordError
          : setError;
    reportError('');
    void Promise.resolve()
      .then(() => {
        controller.signal.throwIfAborted();
        return operation(controller.signal);
      })
      .then((data) => {
        if (!controller.signal.aborted) accept(data, controller.signal);
      })
      .catch((reason: unknown) => {
        if (historyOperation) {
          if (controller.signal.aborted || loseAccess(reason)) return;
          const missing = isMissingBatch(reason);
          const conflict = reason instanceof ApiError && reason.statusCode === 409;
          if (historyOperation === 'history') setStaleHistory(true);
          if (dialog?.kind === 'undo' && (missing || conflict)) {
            setDialog(null);
            setStaleRecord(true);
            onMoneyWrite?.();
          }
          reportError(
            missing
              ? '這筆匯入資料已到期、已清除或無法存取。'
              : conflict
                ? '匯入資料或權限已變更。請重新讀取後再確認。'
                : toUserMessage(reason),
          );
          return;
        }
        return reject(reason, controller.signal, panel, doc, readSource, recovery?.());
      })
      .finally(() => {
        if (active.current !== controller) return;
        active.current = null;
        if (!controller.signal.aborted) setBusy(false);
        if (savingPreview) {
          setDialog((current) =>
            current?.kind === 'preview' && current.closeAfterSave === controller.signal
              ? savingPreview
              : current,
          );
        }
      });
  }

  function enter(next: ReviewView) {
    accounting?.discardUpload();
    acceptSnapshot(next, Boolean(accounting));
    setNeedsRefresh(false);
    setDialog(null);
    setInspectedId(null);
    setChecks({});
    setColumnPreview(null);
    setDisclosureDoc(null);
  }

  function openBatch(
    getBatch: (signal: AbortSignal, onBatch: (id: string) => void) => Promise<ReviewBatch>,
  ) {
    let target: ProgressTarget | null = null;
    run(
      async (signal) => {
        const batch = await getBatch(signal, (batchId) => {
          if (batchStatus.isExpired(batchId)) throw new ImportBatchUnavailable(batchId);
          target = { batchId, scope: INITIAL_SCOPE };
        });
        signal.throwIfAborted();
        target = { batchId: batch.id, scope: INITIAL_SCOPE };
        const reading = service.review({ ...target, signal });
        return accounting ? readAfterWrite(reading) : reading;
      },
      enter,
      false,
      undefined,
      () => target,
    );
  }

  function readProgress({ batchId, scope, resume }: ProgressTarget, signal: AbortSignal) {
    const request = { batchId, scope, signal };
    return resume && service.resume ? service.resume(request) : service.review(request);
  }

  function resumeDemo(batchId: string) {
    run((signal) => readProgress({ batchId, scope: INITIAL_SCOPE, resume: true }, signal), enter);
  }

  function leave() {
    updateProgress(null);
    setInspectedId(null);
    setDialog(null);
    setRecord(null);
    setHistory(null);

    setNeedsRefresh(false);
    setSelected(null);
    run((signal) => service.list(signal), setBatches);
  }

  function runHistory<T>(
    operation: (signal: AbortSignal) => Promise<T>,
    accept: (data: T, signal: AbortSignal) => void,
    scope: HistoryScope = 'record',
  ) {
    run(operation, accept, false, undefined, () => null, undefined, undefined, scope);
  }

  function loadHistory(page: number) {
    if (!accounting || active.current || accessLost) return;
    setHistoryPage(page);
    runHistory(
      (signal) => accounting.history(page, signal),
      (data) => {
        setStaleHistory(false);
        setDialog(null);
        setRecord(null);
        setHistory(data);
      },
      'history',
    );
  }

  function openRecord(batchId: string, confirmationId: string) {
    if (!accounting || active.current || accessLost) return;
    setStaleRecord(true);
    if (record?.batchId !== batchId || record.data.id !== confirmationId) setRecord(null);
    runHistory(
      async (signal) => {
        try {
          return await accounting.record(batchId, confirmationId, signal);
        } catch (reason) {
          if (!signal.aborted && isMissingBatch(reason)) {
            setRecord(null);
          }
          throw reason;
        }
      },
      (data) => {
        setStaleRecord(false);
        setDialog(null);
        setRecord({ batchId, data });
      },
    );
  }

  function summarize() {
    const saved = view && pendingPosts.current.get(view.batch.id);
    const approval = saved?.data.approval;
    const current = view?.reviewVersion;
    if (
      saved &&
      approval &&
      current &&
      current.version === approval.review.version &&
      current.filter === approval.review.filter &&
      current.documentId === approval.review.documentId
    ) {
      setDialog(saved);
      return;
    }
    run(
      (signal) => service.confirmation(request(signal)),
      (data) => setDialog({ kind: 'summary', data, key: createIdempotencyKey() }),
    );
  }

  function post(
    preview: Extract<ReviewDialog, { kind: 'summary' | 'posted' }>,
    resume: boolean,
    inPanel = false,
  ) {
    const approval = preview.data.approval;
    if (!accounting || !approval || !view) return;
    if (preview.kind === 'posted' && (refresh || needsRefresh)) return;
    if (inPanel && preview.kind === 'posted') {
      if (currentPosting() !== preview) return;
    } else if (!isDialogCurrent(preview)) return;
    run(
      async (signal) => {
        if (inPanel) {
          if (preview.kind === 'summary') pendingPosts.current.set(view.batch.id, preview);
          setConversationBatches((current) => {
            const batch = current.get(view.batch.id) ?? UNRESOLVED_BATCH;
            return new Map(current).set(view.batch.id, { ...batch, uncertain: true });
          });
        }
        try {
          const result = await accounting.post(
            view.batch.id,
            approval,
            preview.key,
            resume,
            signal,
          );
          signal.throwIfAborted();
          pendingPosts.current.delete(view.batch.id);
          return result;
        } catch (reason) {
          if (!signal.aborted && reason instanceof ApiError && reason.statusCode < 500)
            pendingPosts.current.delete(view.batch.id);
          throw reason;
        }
      },
      (result) => {
        onMoneyWrite?.();
        setStaleHistory(true);
        setStaleRecord(true);
        const posted: PostedDialog = {
          kind: 'posted',
          data: preview.data,
          key: preview.key,
          result,
        };
        if (inPanel) {
          setConversationBatches((current) => {
            const batch = current.get(view.batch.id) ?? UNRESOLVED_BATCH;
            const postedAll =
              result.progressSynced === true &&
              approval.groupIds.length > 0 &&
              approval.groupIds.every((id) =>
                result.groups.some(({ groupId, status }) => groupId === id && status === 'POSTED'),
              ) &&
              result.groups.every(({ status }) => status === 'POSTED');
            const summary = preview.data.posting?.counts;
            const counts = settledCounts(view);
            // 沒有草稿的來源列也須處理，故以全批來源列核對涵蓋範圍。
            const covered =
              summary &&
              counts &&
              counts.undone === 0 &&
              view.batchTotals.undone === 0 &&
              summary.sourceRows > 0 &&
              summary.sourceRows + counts.booked + counts.skipped === counts.total;
            return new Map(current).set(
              view.batch.id,
              checkConversationBatch(
                {
                  ...batch,
                  uncertain: !postedAll,
                  posting: postedAll
                    ? {
                        confirmationId: result.confirmationId,
                        version: covered ? view.version : undefined,
                      }
                    : undefined,
                },
                view,
              ),
            );
          });
          setSelected((current) =>
            current?.id === view.batch.id
              ? { ...current, status: 'stale', posting: posted }
              : current,
          );
          setDialog(null);
        } else {
          markReviewStale(view.batch.id);
          setDialog(posted);
        }
      },
      inPanel,
    );
  }

  function markReviewStale(batchId: string) {
    setSelected((current) =>
      current?.id === batchId && current.status === 'ready'
        ? { ...current, status: 'stale' }
        : current,
    );
  }

  function markUndone(batchId: string) {
    setStaleHistory(true);
    setStaleRecord(true);
    markReviewStale(batchId);
    discardPosting(batchId);
    setConversationBatches((current) =>
      current.has(batchId)
        ? new Map(current).set(batchId, { ...UNRESOLVED_BATCH, uncertain: true })
        : current,
    );
  }

  function discardPosting(batchId: string) {
    setSelected((current) =>
      current?.id === batchId && current.posting ? { ...current, posting: undefined } : current,
    );
  }

  function currentPosting() {
    const screen = dialogScreen.current;
    return screen.kind === 'review' && screen.batchId === selected?.id
      ? selected?.posting
      : undefined;
  }

  function closeDialog(inPanel = false) {
    const pending = active.current;
    if (pending) {
      if (pending.savingPreview) {
        // 只在原本的預覽登記關閉，並交給這次儲存的結果處理。
        setDialog((current) =>
          current === pending.savingPreview
            ? { ...current, closeAfterSave: pending.signal }
            : current,
        );
      }
      return;
    }
    if (dialog?.kind === 'upload') accounting?.discardUpload();
    if (inPanel && view && currentPosting()) {
      discardPosting(view.batch.id);
      changeScope(view.scope, true);
    }
    if (dialog?.kind === 'posted' && view) changeScope(view.scope, inPanel);
    if (dialog?.kind === 'undone' && record) openRecord(record.batchId, record.data.id);
    if (dialog?.kind !== 'upload' || dialog.document || batches !== null) setError('');
    setDialog(null);
  }

  function changeScope(scope: ReviewScope, inPanel = false) {
    if (!view) return;
    run(
      (signal) => service.review({ batchId: view.batch.id, scope, signal }),
      (next) => {
        setNeedsRefresh(false);
        setDialog(null);
        setInspectedId(null);
        acceptSnapshot(next);
      },
      inPanel,
      undefined,
      () => ({ batchId: view.batch.id, scope }),
      inPanel ? 'panel' : undefined,
    );
  }

  function request(signal: AbortSignal, snapshot: DraftEditSnapshot | null = view) {
    if (!snapshot) throw new Error('請先選擇批次。');
    return {
      batchId: snapshot.batch.id,
      version: snapshot.version,
      coreVersion: snapshot.reviewVersion,
      scope: snapshot.scope,
      signal,
    };
  }

  async function finishDraftEditFailure(
    reason: unknown,
    signal: AbortSignal,
    saved: DraftEditSnapshot,
    id: string,
  ) {
    if (signal.aborted || loseAccess(reason)) return;
    if (reason instanceof ApiError && reason.statusCode === 409) {
      try {
        const latest = await service.review(request(signal, saved));
        if (signal.aborted) return;
        acceptSnapshot(latest);
        const row = latest.rows.find((item) => item.id === id);
        if (row) {
          // 重試使用重讀版本。表單會把未儲存欄位疊在這次讀到的草稿上。
          setDialog((current) =>
            current?.kind === 'edit' && current.row.id === id
              ? { ...current, row, afterType: latest }
              : current,
          );
          const message = accounting ? toUserMessage(reason) : errorMessage(reason);
          setError(`種類與分類已儲存。${message}`);
          return;
        }
      } catch (readError) {
        if (signal.aborted || loseAccess(readError)) return;
      }
      setDialog(null);
      setError('種類與分類已儲存，其他修改未儲存。');
      return;
    }
    const message = accounting ? toUserMessage(reason) : errorMessage(reason);
    setError(`種類與分類已儲存。${message}`);
  }

  function apply(
    action: ReviewAction,
    panel = false,
    doc?: ReviewDocument,
    beforeEdit?: SetDraftType,
  ) {
    if (
      action.kind === 'consent' &&
      submittedCopies.get(checkKey(action.documentId)) === action.revision
    )
      return;
    const changesReceipt =
      action.kind === 'receipt' || action.kind === 'correctRow' || action.kind === 'receiptDetails';
    function clearAppliedFields(applied: ReviewAction) {
      for (const key of pendingFields.current.keys()) {
        const [batchId, docId, , form, id] = JSON.parse(key) as string[];
        if (batchId !== view?.batch.id) continue;
        if (
          ((applied.kind === 'edit' || applied.kind === 'setType') &&
            (form === 'draft-type' || (applied.kind === 'edit' && form === 'draft')) &&
            id === applied.id) ||
          (applied.kind === 'match' && (form === 'matching' || form === 'matching-selection')) ||
          (applied.kind === 'correctRow' &&
            form === 'correction' &&
            id === JSON.stringify([applied.id, applied.itemId])) ||
          (applied.kind === 'receipt' && form === 'assignments' && id === applied.id) ||
          (applied.kind === 'receiptDetails' && form === 'receipt-details' && id === applied.id) ||
          (applied.kind === 'applyColumns' &&
            docId === applied.documentId &&
            (form === 'columns' || form === 'worksheet'))
        )
          pendingFields.current.delete(key);
      }
    }
    function accepted() {
      clearAppliedFields(action);
      if (action.kind === 'consent' || action.kind === 'decline') {
        forgetDocument(action.documentId);
        if (action.kind === 'consent') {
          const key = checkKey(action.documentId);
          setSubmittedCopies((current) => new Map(current).set(key, action.revision));
        }
      }
      if (action.kind === 'applyColumns') {
        setColumnPreview(null);
        setDisclosureDoc(null);
      }
      setDialog(null);
    }
    run(
      async (signal) => {
        if (beforeEdit && action.kind === 'edit' && view) {
          const original =
            view.rows.find(({ id }) => id === action.id) ??
            (dialog?.kind === 'edit' && dialog.row.id === action.id ? dialog.row : undefined);
          if (!original) throw new Error('找不到可處理的草稿。');
          const changes = pruneFields(action.fields, draftDefaults(original));
          const typed = await service.apply(request(signal), beforeEdit);
          signal.throwIfAborted();
          clearAppliedFields(beforeEdit);
          const sameCategoryType =
            original.type && original.type !== 'TRANSFER'
              ? REVIEW_CATEGORY_TYPES[original.type] === REVIEW_CATEGORY_TYPES[beforeEdit.type]
              : original.flow === beforeEdit.flow;
          const row =
            typed.rows.find(({ id }) => id === action.id) ??
            ({
              ...original,
              type: beforeEdit.type,
              flow: beforeEdit.flow,
              direction:
                beforeEdit.type === 'TRANSFER'
                  ? '轉帳'
                  : beforeEdit.flow === 'IN'
                    ? '收入'
                    : '支出',
              transferAccountId: beforeEdit.transferAccountId,
              category:
                beforeEdit.type === 'TRANSFER'
                  ? ''
                  : beforeEdit.categoryId
                    ? ((typed.categoryOptions ?? view.categoryOptions)?.find(
                        ({ id }) => id === beforeEdit.categoryId,
                      )?.name ?? '')
                    : sameCategoryType
                      ? original.category
                      : '',
              typeConfirmationRequired: false,
              duplicateReference: null,
              keepDuplicate: false,
            } satisfies ReviewDraft);
          setDialog((current) =>
            current?.kind === 'edit' && current.row.id === action.id
              ? { ...current, row, afterType: typed }
              : current,
          );
          acceptSnapshot(typed);
          try {
            if (row.type !== beforeEdit.type || row.flow !== beforeEdit.flow || !row.canEdit)
              throw new Error('草稿已變更，請重新核對。');
            return await service.apply(request(signal, typed), {
              ...action,
              fields: { ...draftDefaults(row), ...changes },
            });
          } catch (reason) {
            await finishDraftEditFailure(reason, signal, typed, action.id);
            return null;
          }
        }
        const afterType =
          action.kind === 'edit' && dialog?.kind === 'edit' && dialog.row.id === action.id
            ? dialog.afterType
            : undefined;
        try {
          return await service.apply(request(signal, afterType ?? view), action, accepted);
        } catch (reason) {
          if (afterType && action.kind === 'edit') {
            await finishDraftEditFailure(reason, signal, afterType, action.id);
            return null;
          }
          // 寫入或重讀失敗時，舊版本可能已失效。欄位錯誤可留在表單修正。
          const invalidInput = reason instanceof ApiError && [400, 422].includes(reason.statusCode);
          if (changesReceipt && !signal.aborted && !invalidInput) {
            setNeedsRefresh(true);
            setDialog(null);
          }
          throw reason;
        }
      },
      (next) => {
        if (!next) return;
        acceptSnapshot(next);
        accepted();
      },
      panel,
      doc,
    );
  }

  function saveDraft(
    edit: EditDraft | undefined,
    setType: SetDraftType | undefined,
    panel: boolean,
  ) {
    if (edit) apply(edit, panel, undefined, setType);
    else if (setType) apply(setType, panel);
  }

  function openMatching(inPanel: boolean) {
    run(
      (signal) => service.matching(request(signal)),
      (data) => {
        for (const key of pendingFields.current.keys()) {
          const [batchId, , , form, revision] = JSON.parse(key) as string[];
          if (
            batchId === view?.batch.id &&
            (form === 'matching' || form === 'matching-selection') &&
            revision !== data.revision
          )
            pendingFields.current.delete(key);
        }
        setDialog({ kind: 'matching', data });
      },
      inPanel,
    );
  }

  function preview(
    doc: ReviewDocument,
    page: number,
    change?: Parameters<ImportReviewService['preview']>[2],
    panel = false,
  ) {
    const savingPreview =
      panel && change && dialog?.kind === 'preview' && dialog.panel && dialog.doc.id === doc.id
        ? dialog
        : undefined;
    run(
      (signal) => service.preview({ ...request(signal), documentId: doc.id }, page, change),
      (data, signal) => {
        const latest = savingPreview ? currentView.current : view;
        if (savingPreview && latest?.batch.id !== view?.batch.id) return;
        const version = data.reviewVersion;
        if (version && latest) updateProgress({ ...latest, version });
        const key = checkKey(doc.id);
        setChecks((current) => ({
          ...current,
          [key]: collectCheckedPage(current[key], data, Boolean(change)),
        }));
        setDisclosureDoc((current) => (savingPreview && current !== doc.id ? current : null));
        const next: PreviewDialog = {
          kind: 'preview',
          doc,
          panel,
          data: submittedCopies.get(key) === data.revision ? { ...data, canConsent: false } : data,
        };
        setDialog((current) => {
          if (current?.kind === 'preview' && current.closeAfterSave === signal) return null;
          return savingPreview && current !== savingPreview ? current : next;
        });
      },
      panel,
      doc,
      undefined,
      undefined,
      savingPreview,
    );
  }

  function columns(
    doc: ReviewDocument,
    suggestRevision?: string,
    worksheet?: { sheet: string; headerRow: number },
    panel = false,
  ) {
    run(
      (signal) =>
        service.columns({ ...request(signal), documentId: doc.id }, suggestRevision, worksheet),
      (data) => {
        const version = data.reviewVersion;
        if (version && view) updateProgress({ ...view, version });
        const prefix = [view?.batch.id, doc.id, doc.contentVersion];
        reconcileSavedFields(
          pendingFields.current,
          JSON.stringify([...prefix, 'columns', columnFormId(data)]),
          data.fields,
        );
        reconcileSavedFields(
          pendingFields.current,
          JSON.stringify([...prefix, 'worksheet', '']),
          worksheetDefaults(data),
        );
        if (panel) {
          setColumnPreview({ doc, data });
          setDisclosureDoc(null);
        }
        setDialog({ kind: 'columns', doc, data, panel });
      },
      panel,
      doc,
    );
  }

  function checkKey(docId: string) {
    return JSON.stringify([view?.batch.id, docId]);
  }

  function forgetDocument(docId: string, keepSubmitted = false) {
    const key = checkKey(docId);
    setChecks((current) => {
      const next = { ...current };
      delete next[key];
      return next;
    });
    if (!keepSubmitted) {
      setSubmittedCopies((current) => {
        const next = new Map(current);
        next.delete(key);
        return next;
      });
    }
    setDisclosureDoc(null);
  }

  function selectBatch(id: string) {
    const status = expiredBatches.current.has(id) ? 'expired' : 'opening';
    setSelected((current) => ({
      id,
      status,
      posting: status === 'opening' && current?.id === id ? current.posting : undefined,
    }));
    setConversationBatches((current) =>
      current.has(id) ? current : new Map(current).set(id, UNRESOLVED_BATCH),
    );
    setNeedsRefresh(false);
    setError('');
    setDialog(null);
    setInspectedId(null);
    setChecks({});
    setColumnPreview(null);
    setDisclosureDoc(null);
    pollFailures.current = 0;
    return status === 'opening';
  }

  function submitFiles() {
    if (!files.length || importClosed || panelBlocked || active.current) return;
    // 新的建立請求還沒有批次識別碼，先清掉上一批的到期提示。
    if (selected?.status === 'expired') setSelected(null);
    let batchId: string | undefined;
    run(
      async (signal) => {
        const batch = await service
          .upload(
            files,
            signal,
            (id) => {
              if (signal.aborted) return;
              if (!selectBatch(id)) throw new ImportBatchUnavailable(id);
              batchId = id;
              setUploadReceipt((current) =>
                current?.batchId === id ? current : { batchId: id, names: [] },
              );
            },
            (file, accepted) => {
              if (signal.aborted) return;
              if (accepted && batchId) {
                const id = batchId;
                setUploadReceipt((current) =>
                  current?.batchId === id
                    ? { ...current, names: [...current.names, file.name] }
                    : { batchId: id, names: [file.name] },
                );
              }
              setFiles((current) => current.filter((item) => item !== file));
            },
          )
          .catch((reason: unknown) => {
            const failedBatchId = batchId;
            if (!signal.aborted && failedBatchId)
              setUploadReceipt((current) =>
                current?.batchId === failedBatchId && current.names.length
                  ? { ...current, partialCount: current.names.length }
                  : current,
              );
            throw reason;
          });
        if (batchId !== batch.id && !selectBatch(batch.id))
          throw new ImportBatchUnavailable(batch.id);
        batchId = batch.id;
        signal.throwIfAborted();
        setFiles((current) => current.filter((file) => !files.includes(file)));
        return readAfterWrite(service.review({ batchId: batch.id, scope: INITIAL_SCOPE, signal }));
      },
      enter,
      true,
      undefined,
      () => (batchId ? { batchId, scope: INITIAL_SCOPE } : null),
    );
  }

  function resumePanel(batchId: string, showSkipped = false) {
    if (importClosed || accessLost || active.current) return false;
    if (!selectBatch(batchId)) return true;
    if (showSkipped) discardPosting(batchId);
    const target: ProgressTarget = showSkipped
      ? { batchId, scope: { ...INITIAL_SCOPE, filter: 'skipped' } }
      : { batchId, scope: INITIAL_SCOPE, resume: true };
    run(
      (signal) => readProgress(target, signal),
      enter,
      true,
      undefined,
      () => target,
      'panel',
    );
    return true;
  }

  function prepareReview(batchId: string) {
    if (importClosed || accessLost || active.current) return false;
    if (selected?.id !== batchId) return resumePanel(batchId);
    if (selected.retry) retryProgress();
    else if (view && (selected.status === 'stale' || needsRefresh)) changeScope(view.scope, true);
    return true;
  }

  function retryPanel(doc: ReviewDocument) {
    if (!accounting || importClosed) return;
    run(
      (signal) => accounting.retry(request(signal), doc),
      (next) => {
        forgetDocument(doc.id);
        acceptSnapshot(next);
      },
      true,
      doc,
    );
  }

  function replacePanel(doc: ReviewDocument, file: File) {
    if (!accounting || importClosed) return;
    run(
      (signal) => accounting.replace(request(signal), doc, file),
      (next) => {
        forgetDocument(doc.id);
        acceptSnapshot(next);
        setDialog(null);
      },
      true,
      doc,
    );
  }

  function loadResumable(retry = false) {
    if (!accounting || accessLost || (resumeFailed && !retry)) return;
    const importer = accounting;
    resumeLoad.current?.abort();
    const controller = new AbortController();
    resumeLoad.current = controller;
    const { signal } = controller;
    setResumeFailed(false);
    async function load() {
      const result: ResumableBatch[] = [];
      const skipped: ReviewBatch[] = [];
      for (let page = 1; ; page++) {
        signal.throwIfAborted();
        const list = await importer.listPage(page, signal, batchStatus);
        for (const batch of list.items) {
          signal.throwIfAborted();
          if (batchStatus.isExpired(batch.id)) continue;
          try {
            const current =
              view?.batch.id === batch.id && view.scope.documentId === ''
                ? view
                : await service.review({ batchId: batch.id, scope: INITIAL_SCOPE, signal });
            if (hasPendingReview(current))
              result.push({ ...batch, title: current.batch.title, matches: current.counts.match });
            else if (current.counts.skipped) skipped.push({ ...batch, title: current.batch.title });
          } catch (reason) {
            if (!isMissingBatch(reason)) throw reason;
            if (!signal.aborted) expireBatch(batch.id);
          }
        }
        if (!signal.aborted) {
          setResumable(result.filter(({ id }) => !batchStatus.isExpired(id)));
          setSkippedBatches(skipped.filter(({ id }) => !batchStatus.isExpired(id)));
        }
        if (page * list.limit >= list.total || !list.limit) return;
      }
    }
    void load().catch((reason: unknown) => {
      if (!signal.aborted && !loseAccess(reason)) setResumeFailed(true);
    });
  }

  function retryProgress() {
    if (!selected?.retry) return;
    const target = { ...selected.retry, batchId: selected.id };
    run(
      (signal) => readProgress(target, signal),
      (next) => {
        if (selected.status === 'opening') enter(next);
        else acceptSnapshot(next);
      },
      true,
      undefined,
      () => target,
      target.source,
    );
  }

  function dismissRejected(documentId: string) {
    if (!view || !accounting) return;
    accounting.dismissRejected(view.batch.id, documentId);
    updateProgress({ ...view, documents: view.documents.filter(({ id }) => id !== documentId) });
  }

  const poll = useEffectEvent((batchId: string) => {
    if (!view || view.batch.id !== batchId || active.current || pollLoad.current) return;
    const controller = new AbortController();
    pollLoad.current = controller;
    const { signal } = controller;
    void service
      .review({ batchId, scope: view.scope, signal })
      .then((next) => {
        if (signal.aborted || next.batch.id !== batchId) return;
        acceptSnapshot(next);
      })
      .catch((reason: unknown) => {
        if (signal.aborted || loseAccess(reason)) return;
        pollFailures.current++;
        // 這一輪的重讀已用完，讓下一輪再讀取辨識進度。
        if (pollFailures.current >= MAX_POLL_FAILURES || isMissingBatch(reason)) {
          failProgressRead(reason, { batchId, scope: view.scope }, 'poll');
        }
      })
      .finally(() => {
        if (pollLoad.current === controller) pollLoad.current = null;
      });
  });
  const batchId = selected?.id;
  const polling = view?.documents.some(isActiveDocument);
  useEffect(() => {
    if (!batchId || !polling || importClosed || accessLost || refresh) return;
    const interval = setInterval(() => poll(batchId), 2500);
    return () => {
      clearInterval(interval);
      pollLoad.current?.abort();
      pollLoad.current = null;
    };
  }, [batchId, polling, importClosed, accessLost, refresh, service]);

  const unavailable = busy || needsRefresh || panelBlocked;
  const canOpenUpload = !importClosed && !unavailable;
  function openUpload(files?: File[]) {
    if (!canOpenUpload || active.current) return;
    if (batches !== null) setError('');
    setDialog({ kind: 'upload', files });
  }
  return {
    service,
    accounting,
    batches,
    view,
    history,
    historyPage,
    record,
    dialog,
    pendingFields: pendingFields.current,
    setDialog,
    setDialogScreen,
    isDialogCurrent,
    inspectedId,
    setInspectedId,
    error: (refresh?.source !== 'poll' && batchError) || error,
    historyError,
    recordError,
    busy,
    accessLost,
    loseAccess,
    importClosed,
    needsRefresh,
    staleReview: selected?.status === 'stale',
    staleHistory,
    staleRecord,
    resumeDemo,
    setNeedsRefresh,
    active,
    initializeDemo,
    run,
    enter,
    openBatch,
    leave,
    loadHistory,
    runHistory,
    openRecord,
    post,
    discardPosting,
    openMatching,
    markUndone,
    summarize,
    onMoneyWrite,
    closeDialog,
    changeScope,
    request,
    apply,
    saveDraft,
    preview,
    columns,
    unavailable,
    canOpenUpload,
    openUpload,
    panel: {
      files,
      setFiles,
      sentNames:
        uploadReceipt?.batchId === selected?.id && uploadReceipt ? uploadReceipt.names : [],
      view,
      batchId,
      posting: selected?.posting,
      conversationBatches,
      resetConversation,
      // 開啟另一批時畫面可暫時沒有內容，背景清單等新快照抵達後才更新。
      inventoryKey: JSON.stringify([
        inventoryRevision,
        snapshot?.batch.id,
        snapshot?.batchTotals.drafts,
        snapshot?.counts.skipped,
        snapshot?.counts.booked,
        snapshot?.counts.undone,
        snapshot?.batchTotals.undone,
        snapshot?.counts.match,
        snapshot?.documents.every(({ state }) => state === 'ready'),
        uploadReceipt?.partialCount ? [uploadReceipt.batchId, uploadReceipt.partialCount] : null,
      ]),
      checks: (docId: string) => checks[checkKey(docId)],
      submittedCopy: (docId: string) => submittedCopies.get(checkKey(docId)),
      columnPreview,
      disclosureDoc,
      setDisclosureDoc,
      resumable,
      skippedBatches,
      resumeFailed,
      panelRefresh: selected && refresh ? { ...refresh, batchId: selected.id } : null,
      panelBlocked,
      retryProgress,
      dismissRejected,
      rejections,
      applyCapability,
      getAccessGeneration,
      loadResumable,
      submitFiles,
      resumePanel,
      prepareReview,
      retryPanel,
      replacePanel,
    },
  };
}
