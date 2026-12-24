/** 共享匯入狀態及請求。每次身分或帳本切換會卸載舊狀態並取消請求。 */
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { ApiError } from '../../lib/api-client';
import { createIdempotencyKey } from '../../lib/idempotency-key';
import { toUserMessage } from '../../lib/error-messages';
import { collectCheckedPage, type CheckedPages } from './checked-pages';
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
} from './review-service';

type PreviewDialog = {
  kind: 'preview';
  doc: ReviewDocument;
  data: DocumentPreview;
  panel?: boolean;
  closeAfterSave?: AbortSignal;
};

export type ReviewDialog =
  | { kind: 'upload'; document?: ReviewDocument; files?: File[]; panel?: boolean }
  | PreviewDialog
  | { kind: 'columns'; doc: ReviewDocument; data: ColumnPreview; panel?: boolean }
  | { kind: 'matching'; data: MatchingPreview }
  | { kind: 'edit'; row: ReviewDraft }
  | { kind: 'correctReceipt'; draftId: string; item: ReceiptSource }
  | { kind: 'summary'; data: ConfirmationPreview; key: string }
  | { kind: 'posted'; data: ConfirmationPreview; key: string; result: PostingResult }
  | { kind: 'undo'; data: UndoPreview; key: string }
  | { kind: 'undone'; result: UndoResult }
  | { kind: 'exclusion'; doc: ReviewDocument };

export interface ProductionSession {
  ledgerId: string;
  ledgerName: string;
  ledgerControl?: ReactNode;
  service: ProductionReviewService;
  importClosed?: boolean;
  historyTarget?: { batchId: string; confirmationId?: string };
  reviewTarget?: string;
  onMoneyWrite?: () => void;
}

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

type ProgressRefresh = ProgressTarget & { source: 'page' | 'panel' | 'poll' };

type ActiveRequest = AbortController & {
  target: () => ProgressTarget | null;
  savingPreview?: PreviewDialog;
  historyOperation: boolean;
};

const MAX_POLL_FAILURES = 3;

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
  const [batchPage, setBatchPage] = useState<Page<ReviewBatch> | null>(null);
  const [view, setView] = useState<ReviewView | null>(null);
  const currentView = useRef<ReviewView | null>(null);
  const [history, setHistory] = useState<Page<ConfirmationRecord> | null>(null);
  const [historyBatch, setHistoryBatch] = useState<string>();
  const [record, setRecord] = useState<{ batchId: string; data: ConfirmationDetail } | null>(null);
  const [dialog, setDialog] = useState<ReviewDialog | null>(null);
  const [inspectedId, setInspectedId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [accessLost, setAccessLost] = useState(false);
  const [importClosed, setImportClosed] = useState(false);
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const [refresh, setRefresh] = useState<ProgressRefresh | null>(null);
  const pageRefresh = refresh?.source === 'page' ? refresh : null;
  const panelRefresh = refresh && refresh.source !== 'page' ? refresh : null;
  const panelBlocked = refresh?.source === 'panel';
  const [files, setFiles] = useState<File[]>([]);
  const [uploadReceipt, setUploadReceipt] = useState<{ batchId: string; names: string[] } | null>(
    null,
  );
  const [panelBatch, setPanelBatch] = useState<string | null>(null);
  const [resumeFailed, setResumeFailed] = useState(false);
  const pollFailures = useRef(0);
  const [resumable, setResumable] = useState<ResumableBatch[]>([]);
  const [rejections, setRejections] = useState(0);
  const [checks, setChecks] = useState<Record<string, CheckedPages>>({});
  const [submittedCopies, setSubmittedCopies] = useState<ReadonlyMap<string, string>>(new Map());
  const [columnPreview, setColumnPreview] = useState<{
    doc: ReviewDocument;
    data: ColumnPreview;
  } | null>(null);
  const [disclosureDoc, setDisclosureDoc] = useState<string | null>(null);
  const active = useRef<ActiveRequest | null>(null);
  const pendingPosts = useRef(new Map<string, Extract<ReviewDialog, { kind: 'summary' }>>());
  const expiredBatches = useRef(new Set<string>());
  const pageLoad = useRef<AbortController | null>(null);
  const pollLoad = useRef<AbortController | null>(null);
  const resumeLoad = useRef<AbortController | null>(null);
  const mounted = useRef(false);
  if (owner.identity !== identity || owner.ledgerId !== ledgerId) {
    // 在第一次繪製新帳本前清除舊狀態。保留 Provider 下方的交易表單。
    setOwner({ identity, ledgerId, service: createService() });
    setBatches(null);
    setBatchPage(null);
    setView(null);
    setHistory(null);
    setHistoryBatch(undefined);
    setRecord(null);
    setDialog(null);
    setInspectedId(null);
    setError('');
    setBusy(false);
    setAccessLost(false);
    setImportClosed(false);
    setNeedsRefresh(false);
    setRefresh(null);
    setFiles([]);
    setUploadReceipt(null);
    setPanelBatch(null);
    setResumable([]);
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
      accounting?.clearSession();
    };
  }, [accounting, service, identity, ledgerId]);

  // 文件改版時只作廢綁定該文件的資料。
  const updateProgress = useCallback((next: ReviewView | null) => {
    const previous = currentView.current;
    currentView.current = next;
    setView(next);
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
  }, []);

  const acceptSnapshot = useCallback(
    (next: ReviewView) => {
      if (expiredBatches.current.has(next.batch.id)) return;
      pollFailures.current = 0;
      setRefresh((current) => (current?.batchId === next.batch.id ? null : current));
      updateProgress(next);
    },
    [updateProgress],
  );

  const expireBatch = useCallback(
    (batchId: string) => {
      expiredBatches.current.add(batchId);
      pendingPosts.current.delete(batchId);
      if (active.current?.target()?.batchId === batchId) {
        active.current.abort();
        active.current = null;
        setBusy(false);
      }
      setRefresh((current) => (current?.batchId === batchId ? null : current));
      setUploadReceipt((current) => (current?.batchId === batchId ? null : current));
      // 防重鍵只屬於未完成的上傳。已收名單不能拿來判斷待送檔案的批次。
      const expiredFiles = accounting?.discardPanelUpload(batchId);
      if (expiredFiles) setFiles((current) => current.filter((file) => !expiredFiles.has(file)));
      setResumable((current) => current.filter(({ id }) => id !== batchId));
      setBatches((current) => current?.filter(({ id }) => id !== batchId) ?? null);
      if (currentView.current?.batch.id !== batchId) return;
      updateProgress(null);
      pollFailures.current = 0;
      setPanelBatch(null);
      setNeedsRefresh(false);
      setChecks({});
      setColumnPreview(null);
      setDisclosureDoc(null);
      setDialog(null);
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
      accounting?.clearSession();
      pollLoad.current?.abort();
      resumeLoad.current?.abort();
      setFiles([]);
      setUploadReceipt(null);
      updateProgress(null);
      setPanelBatch(null);
      setResumable([]);
      setResumeFailed(false);
      setRefresh(null);
      setChecks({});
      setSubmittedCopies(new Map());
      setColumnPreview(null);
      setDisclosureDoc(null);
      setInspectedId(null);
      setDialog((current) =>
        keepHistory && (current?.kind === 'undo' || current?.kind === 'undone') ? current : null,
      );
    },
    [accounting, updateProgress],
  );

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
      active.current?.abort();
      active.current = null;
      pageLoad.current?.abort();
      setBusy(false);
      clearAttachments(closed);
      setNeedsRefresh(false);
      setRefresh(null);
      setImportClosed(closed);
      setAccessLost(!closed);
      if (!closed) {
        setRecord(null);
        setHistory(null);
        setBatches(null);
        setBatchPage(null);
        setError('目前無法操作這本帳本的匯入。');
      }
      return true;
    },
    [clearAttachments],
  );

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
        setError('這筆匯入資料已到期、已清除或無法存取。');
        return;
      }
      const recovery = isMissingBatch(reason)
        ? { batchId: target.batchId, scope: INITIAL_SCOPE }
        : target;
      setRefresh({ ...recovery, source });
      if (source !== 'poll') setError('無法讀取最新匯入進度。');
    },
    [expireBatch, loseAccess],
  );

  const initializePage = useCallback(
    (
      targetBatchId: string | undefined,
      targetConfirmationId: string | undefined,
      closed: boolean,
      reviewTarget?: string,
      showHistory = false,
    ) => {
      const load = new AbortController();
      pageLoad.current?.abort();
      pollLoad.current?.abort();
      resumeLoad.current?.abort();
      pageLoad.current = load;
      active.current?.abort();
      active.current = null;
      accounting?.discardUpload();
      setBusy(true);
      setImportClosed(closed);
      setBatches(null);
      setBatchPage(null);
      updateProgress(null);
      setPanelBatch(null);
      setChecks({});
      setDisclosureDoc(null);
      setColumnPreview(null);
      setRecord(null);
      setHistory(null);
      setError('');
      setInspectedId(null);
      setNeedsRefresh(false);
      setRefresh(null);
      setHistoryBatch(targetConfirmationId ? undefined : targetBatchId);
      setDialog(null);
      // 直接回查紀錄不依賴暫存，因此停用時仍可讀取。
      const initial =
        accounting && targetBatchId && targetConfirmationId
          ? accounting.record(targetBatchId, targetConfirmationId, load.signal).then((data) => {
              if (!load.signal.aborted) {
                setAccessLost(false);
                setRecord({ batchId: targetBatchId, data });
              }
            })
          : accounting && reviewTarget && !closed
            ? (service.resume ?? service.review)({
                batchId: reviewTarget,
                scope: INITIAL_SCOPE,
                signal: load.signal,
              }).then((data) => {
                if (!load.signal.aborted) {
                  // 新網址允許重查，但只在收到該批的快照後解除失效。
                  if (data.batch.id === reviewTarget) expiredBatches.current.delete(reviewTarget);
                  setAccessLost(false);
                  acceptSnapshot(data);
                }
              })
            : accounting && (targetBatchId || closed || showHistory)
              ? accounting.history(1, load.signal).then((data) => {
                  if (!load.signal.aborted) {
                    setAccessLost(false);
                    setHistory(data);
                  }
                })
              : accounting
                ? accounting.listPage(1, load.signal, batchStatus).then((data) => {
                    if (!load.signal.aborted) {
                      setAccessLost(false);
                      setBatchPage(data);
                      setBatches(data.items.filter(({ id }) => !batchStatus.isExpired(id)));
                    }
                  })
                : service.list(load.signal).then((items) => {
                    if (!load.signal.aborted) setBatches(items);
                  });
      void initial
        .catch((reason: unknown) => {
          if (!load.signal.aborted) {
            if (reviewTarget && !closed && !batchStatus.isExpired(reviewTarget))
              failProgressRead(
                reason,
                { batchId: reviewTarget, scope: INITIAL_SCOPE, resume: true },
                'page',
              );
            else if (!loseAccess(reason)) {
              const message =
                reviewTarget && isMissingBatch(reason)
                  ? new ImportBatchUnavailable(reviewTarget).message
                  : accounting
                    ? toUserMessage(reason)
                    : errorMessage(reason);
              setError(message);
            }
          }
        })
        .finally(() => {
          if (!load.signal.aborted) setBusy(false);
        });
      return () => {
        if (pageLoad.current !== load) return;
        load.abort();
        active.current?.abort();
        active.current = null;
        setBusy(false);
        setDialog(null);
      };
    },
    [
      service,
      accounting,
      loseAccess,
      updateProgress,
      acceptSnapshot,
      failProgressRead,
      batchStatus,
    ],
  );

  const applyCapability = useCallback(
    (status: ImportCapability) => {
      if (status === 'open') {
        setImportClosed(false);
        setAccessLost(false);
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
    const source = readSource ?? (panel ? 'panel' : 'page');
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
      if (!batchStatus.isExpired(reason.batchId)) setDialog(null);
      expireBatch(reason.batchId);
      setError(reason.message);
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
      setInspectedId(null);
      setDialog(null);
      setChecks({});
      setColumnPreview(null);
      setDisclosureDoc(null);
      if (dialog?.kind === 'summary' || dialog?.kind === 'posted' || dialog?.kind === 'undo')
        onMoneyWrite?.();
    }
    if (missing) {
      if (record && dialog?.kind === 'undo') {
        setNeedsRefresh(true);
      } else if (target) {
        if (statusCode === 410) expireBatch(target.batchId);
        // 文件、草稿和批次共用 NOT_FOUND。先回到不限定文件的批次範圍。
        else setRefresh({ batchId: target.batchId, scope: INITIAL_SCOPE, source });
      }
      setError('這筆匯入資料已到期、已清除或無法存取。');
    } else if (statusCode === 409) {
      const needsOriginal = errorCode === 'IMPORT_DOCUMENT_REQUIRED';
      setError(
        needsOriginal
          ? panel && doc && view
            ? ''
            : '原檔已無法使用，請補上原始文件。'
          : '匯入資料或權限已變更。請重新讀取後再確認。',
      );
      if (!panel && !target) setNeedsRefresh(true);
      if (panel && needsOriginal && doc && view) {
        updateProgress({
          ...view,
          documents: view.documents.map((item) =>
            item.id === doc.id ? { ...item, error: errorCode } : item,
          ),
        });
      }
      if (target && (!needsOriginal || !panel)) setRefresh({ ...target, source });
      if (panel && errorCode === 'IMPORT_VERSION_CONFLICT' && target) {
        // 只重新讀取目前批次。任何寫入都要等使用者再次操作。
        try {
          const next = await service.review({
            batchId: target.batchId,
            scope: target.scope,
            signal,
          });
          if (!signal.aborted && next.batch.id === target.batchId) {
            if (next.batch.id !== panelBatch) enterPanel(next);
            else acceptSnapshot(next);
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
    historyOperation = false,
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
      savingPreview,
      historyOperation,
    });
    active.current = controller;
    setBusy(true);
    setError('');
    void Promise.resolve()
      .then(() => {
        controller.signal.throwIfAborted();
        return operation(controller.signal);
      })
      .then((data) => {
        if (!controller.signal.aborted) accept(data, controller.signal);
      })
      .catch((reason: unknown) => {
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
    acceptSnapshot(next);
    setNeedsRefresh(false);
    setRefresh(null);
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

  function readPageProgress(target: ProgressTarget) {
    run(
      (signal) => {
        const { batchId, scope, resume } = target;
        const request = { batchId, scope, signal };
        return resume && service.resume ? service.resume(request) : service.review(request);
      },
      enter,
      false,
      undefined,
      () => target,
      'page',
    );
  }

  function retryPageProgress() {
    if (pageRefresh) readPageProgress(pageRefresh);
  }

  function resumePage(batchId: string) {
    readPageProgress({ batchId, scope: INITIAL_SCOPE, resume: true });
  }

  function leave() {
    updateProgress(null);
    setInspectedId(null);
    setDialog(null);
    setRecord(null);
    setHistory(null);
    setHistoryBatch(undefined);
    setNeedsRefresh(false);
    setRefresh(null);
    if (accounting) loadBatches(1);
    else run((signal) => service.list(signal), setBatches);
  }

  function loadBatches(page: number) {
    if (!accounting) return;
    run(
      (signal) => accounting.listPage(page, signal, batchStatus),
      (data) => {
        setBatchPage(data);
        setBatches(data.items.filter(({ id }) => !batchStatus.isExpired(id)));
      },
    );
  }

  function runHistory<T>(
    operation: (signal: AbortSignal) => Promise<T>,
    accept: (data: T, signal: AbortSignal) => void,
  ) {
    run(operation, accept, false, undefined, () => null, undefined, undefined, true);
  }

  function loadHistory(page: number, inPanel = false) {
    if (!accounting) return;
    runHistory(
      (signal) => accounting.history(page, signal),
      (data) => {
        setNeedsRefresh(false);
        setDialog(null);
        if (!inPanel) updateProgress(null);
        else setHistoryBatch(undefined);
        setRecord(null);
        setHistory(data);
      },
    );
  }

  function openRecord(batchId: string, confirmationId: string, inPanel = false) {
    if (!accounting || active.current || accessLost) return;
    if (inPanel && (record?.batchId !== batchId || record.data.id !== confirmationId))
      setRecord(null);
    runHistory(
      async (signal) => {
        try {
          return await accounting.record(batchId, confirmationId, signal);
        } catch (reason) {
          if (!signal.aborted && isMissingBatch(reason)) {
            setRecord(null);
            setNeedsRefresh(false);
          }
          throw reason;
        }
      },
      (data) => {
        setNeedsRefresh(false);
        setDialog(null);
        if (!inPanel) updateProgress(null);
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
    run(
      async (signal) => {
        if (inPanel && preview.kind === 'summary') pendingPosts.current.set(view.batch.id, preview);
        try {
          const result = await accounting.post(
            view.batch.id,
            approval,
            preview.key,
            resume,
            signal,
          );
          pendingPosts.current.delete(view.batch.id);
          return result;
        } catch (reason) {
          if (reason instanceof ApiError && reason.statusCode < 500)
            pendingPosts.current.delete(view.batch.id);
          throw reason;
        }
      },
      (result) => {
        onMoneyWrite?.();
        setNeedsRefresh(true);
        setDialog({ kind: 'posted', data: preview.data, key: preview.key, result });
      },
      inPanel,
    );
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
    if (dialog?.kind === 'posted' && view) changeScope(view.scope);
    if (dialog?.kind === 'undone' && record) openRecord(record.batchId, record.data.id, inPanel);
    if (dialog?.kind !== 'upload' || dialog.document || batches !== null) setError('');
    setDialog(null);
  }

  function changeScope(scope: ReviewScope) {
    if (!view) return;
    run(
      (signal) => service.review({ batchId: view.batch.id, scope, signal }),
      (next) => {
        setNeedsRefresh(false);
        setDialog(null);
        setInspectedId(null);
        acceptSnapshot(next);
      },
      false,
      undefined,
      () => ({ batchId: view.batch.id, scope }),
      'page',
    );
  }

  function request(signal: AbortSignal) {
    if (!view) throw new Error('請先選擇批次。');
    return {
      batchId: view.batch.id,
      version: view.version,
      coreVersion: view.reviewVersion,
      scope: view.scope,
      signal,
    };
  }

  function apply(action: ReviewAction, panel = false, doc?: ReviewDocument) {
    if (
      action.kind === 'consent' &&
      submittedCopies.get(checkKey(action.documentId)) === action.revision
    )
      return;
    const changesReceipt = action.kind === 'receipt' || action.kind === 'correctRow';
    function accepted() {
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
        try {
          return await service.apply(request(signal), action, accepted);
        } catch (reason) {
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
        acceptSnapshot(next);
        accepted();
      },
      panel,
      doc,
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

  function enterPanel(next: ReviewView) {
    enter(next);
    setPanelBatch(next.batch.id);
  }

  function submitFiles() {
    if (!files.length || importClosed || panelBlocked) return;
    let batchId: string | undefined;
    run(
      async (signal) => {
        const batch = await service.upload(
          files,
          signal,
          (id) => {
            if (signal.aborted) return;
            if (batchStatus.isExpired(id)) throw new ImportBatchUnavailable(id);
            batchId = id;
            setUploadReceipt((current) =>
              current?.batchId === id ? current : { batchId: id, names: [] },
            );
          },
          (file, accepted) => {
            if (signal.aborted) return;
            if (accepted && batchId) {
              const id = batchId;
              setUploadReceipt((current) => ({
                batchId: id,
                names: [...(current?.batchId === id ? current.names : []), file.name],
              }));
            }
            setFiles((current) => current.filter((item) => item !== file));
          },
        );
        batchId = batch.id;
        signal.throwIfAborted();
        setFiles((current) => current.filter((file) => !files.includes(file)));
        return readAfterWrite(service.review({ batchId: batch.id, scope: INITIAL_SCOPE, signal }));
      },
      enterPanel,
      true,
      undefined,
      () => (batchId ? { batchId, scope: INITIAL_SCOPE } : null),
    );
  }

  function resumePanel(batchId: string) {
    if (importClosed || panelBlocked || active.current) return;
    if (view?.batch.id === batchId) {
      setChecks({});
      setDisclosureDoc(null);
      setColumnPreview(null);
    }
    run(
      (signal) => service.review({ batchId, scope: INITIAL_SCOPE, signal }),
      enterPanel,
      true,
      undefined,
      () => ({ batchId, scope: INITIAL_SCOPE }),
      'panel',
    );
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
          } catch (reason) {
            if (!isMissingBatch(reason)) throw reason;
            if (!signal.aborted) expireBatch(batch.id);
          }
        }
        if (!signal.aborted) setResumable(result.filter(({ id }) => !batchStatus.isExpired(id)));
        if (page * list.limit >= list.total || !list.limit) return;
      }
    }
    void load().catch((reason: unknown) => {
      if (!signal.aborted && !loseAccess(reason)) setResumeFailed(true);
    });
  }

  function retryProgress() {
    const target = panelRefresh;
    if (!target) return;
    run(
      (signal) => service.review({ batchId: target.batchId, scope: target.scope, signal }),
      (next) => {
        if (next.batch.id !== panelBatch) enterPanel(next);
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
  const polling = panelBatch === view?.batch.id && view?.documents.some(isActiveDocument);
  useEffect(() => {
    if (!panelBatch || !polling || importClosed || accessLost || panelRefresh) return;
    const interval = setInterval(() => poll(panelBatch), 2500);
    return () => {
      clearInterval(interval);
      pollLoad.current?.abort();
      pollLoad.current = null;
    };
  }, [panelBatch, polling, importClosed, accessLost, panelRefresh, service]);

  const unavailable = busy || needsRefresh || pageRefresh !== null || panelBlocked;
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
    batchPage,
    view,
    history,
    historyBatch,
    record,
    dialog,
    setDialog,
    inspectedId,
    setInspectedId,
    error,
    busy,
    accessLost,
    loseAccess,
    importClosed,
    needsRefresh,
    pageRefresh,
    retryPageProgress,
    resumePage,
    setNeedsRefresh,
    active,
    initializePage,
    run,
    enter,
    openBatch,
    leave,
    loadBatches,
    loadHistory,
    runHistory,
    openRecord,
    post,
    summarize,
    onMoneyWrite,
    closeDialog,
    changeScope,
    request,
    apply,
    preview,
    columns,
    unavailable,
    canOpenUpload,
    openUpload,
    panel: {
      files,
      setFiles,
      sentNames:
        uploadReceipt && (!panelBatch || uploadReceipt.batchId === panelBatch)
          ? uploadReceipt.names
          : [],
      view: panelBatch === view?.batch.id ? view : null,
      checks: (docId: string) => checks[checkKey(docId)],
      submittedCopy: (docId: string) => submittedCopies.get(checkKey(docId)),
      columnPreview,
      disclosureDoc,
      setDisclosureDoc,
      resumable,
      resumeFailed,
      panelRefresh,
      panelBlocked,
      retryProgress,
      dismissRejected,
      rejections,
      applyCapability,
      loadResumable,
      submitFiles,
      resumePanel,
      retryPanel,
      replacePanel,
    },
  };
}
