/** 共享匯入狀態及請求。每次身分或帳本切換會卸載舊狀態並取消請求。 */
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { ApiError } from '../../lib/api-client';
import { toUserMessage } from '../../lib/error-messages';
import { discardImportIntake, readImportIntake } from './import-intake';
import { collectCheckedPage, type CheckedPages } from './checked-pages';
import { isImportNotOpen, type ImportCapability } from './production-review-service';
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

export type ReviewDialog =
  | { kind: 'upload'; document?: ReviewDocument; files?: File[]; panel?: boolean }
  | { kind: 'preview'; doc: ReviewDocument; data: DocumentPreview; panel?: boolean }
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
  ledgerControl: ReactNode;
  service: ProductionReviewService;
  intakeId?: number;
  importClosed?: boolean;
  historyTarget?: { batchId: string; confirmationId?: string };
  reviewTarget?: string;
  onMoneyWrite: () => void;
}

export interface SessionOptions {
  identity: string;
  ledgerId?: string;
  createService: () => ImportReviewService;
  production?: boolean;
  onMoneyWrite?: () => void;
}

type ProgressTarget = { batchId: string; scope: ReviewScope; uploadNames?: string[] };

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === 'string' ? error : '無法完成這次操作。';
}

function hasPendingReview(view: ReviewView) {
  return (
    view.documents.some(({ state }) => state !== 'ready') ||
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
  const [files, setFiles] = useState<File[]>([]);
  const [sentNames, setSentNames] = useState<string[]>([]);
  const [panelBatch, setPanelBatch] = useState<string | null>(null);
  const [resumable, setResumable] = useState<ResumableBatch[]>([]);
  const [rejections, setRejections] = useState(0);
  const [checks, setChecks] = useState<Record<string, CheckedPages>>({});
  const [submittedCopies, setSubmittedCopies] = useState<ReadonlySet<string>>(new Set());
  const [columnPreview, setColumnPreview] = useState<{
    doc: ReviewDocument;
    data: ColumnPreview;
  } | null>(null);
  const [disclosureDoc, setDisclosureDoc] = useState<string | null>(null);
  const [replacement, setReplacement] = useState<ReviewDocument | null>(null);
  const active = useRef<AbortController | null>(null);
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
    setFiles([]);
    setSentNames([]);
    setPanelBatch(null);
    setResumable([]);
    setRejections(0);
    setChecks({});
    setSubmittedCopies(new Set());
    setColumnPreview(null);
    setDisclosureDoc(null);
    setReplacement(null);
  }
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      pageLoad.current?.abort();
      pollLoad.current?.abort();
      resumeLoad.current?.abort();
      active.current?.abort();
      active.current = null;
      accounting?.clearSession();
    };
  }, [accounting, service, identity, ledgerId]);

  const clearAttachments = useCallback(() => {
    accounting?.clearSession();
    pollLoad.current?.abort();
    resumeLoad.current?.abort();
    setFiles([]);
    setSentNames([]);
    setView(null);
    setPanelBatch(null);
    setResumable([]);
    setChecks({});
    setSubmittedCopies(new Set());
    setColumnPreview(null);
    setDisclosureDoc(null);
    setReplacement(null);
    setDialog(null);
  }, [accounting]);

  const initializePage = useCallback(
    (
      targetBatchId: string | undefined,
      targetConfirmationId: string | undefined,
      intakeId: number | undefined,
      ledgerId: string | undefined,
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
      setBusy(false);
      setImportClosed(closed);
      setView(null);
      setPanelBatch(null);
      setSentNames([]);
      setDisclosureDoc(null);
      setColumnPreview(null);
      setReplacement(null);
      setRecord(null);
      setHistory(null);
      setError('');
      setInspectedId(null);
      setNeedsRefresh(false);
      setHistoryBatch(targetConfirmationId ? undefined : targetBatchId);
      const files = readImportIntake(intakeId, ledgerId, identity);
      discardImportIntake(intakeId);
      setDialog(files ? { kind: 'upload', files } : null);
      // 直接回查紀錄不依賴暫存，因此停用時仍可讀取。
      const initial =
        accounting && targetBatchId && targetConfirmationId
          ? accounting.record(targetBatchId, targetConfirmationId, load.signal).then((data) => {
              if (!load.signal.aborted) setRecord({ batchId: targetBatchId, data });
            })
          : accounting && reviewTarget && !closed
            ? (service.resume ?? service.review)({
                batchId: reviewTarget,
                scope: INITIAL_SCOPE,
                signal: load.signal,
              }).then((data) => {
                if (!load.signal.aborted) setView(data);
              })
            : accounting && (targetBatchId || closed || showHistory)
              ? accounting.history(1, load.signal).then((data) => {
                  if (!load.signal.aborted) setHistory(data);
                })
              : accounting
                ? accounting.listPage(1, load.signal).then((data) => {
                    if (!load.signal.aborted) {
                      setBatchPage(data);
                      setBatches(data.items);
                    }
                  })
                : service.list(load.signal).then((items) => {
                    if (!load.signal.aborted) setBatches(items);
                  });
      void initial.catch((reason: unknown) => {
        if (!load.signal.aborted) {
          if (isImportNotOpen(reason)) {
            setImportClosed(true);
            clearAttachments();
            return;
          }
          setError(accounting ? toUserMessage(reason) : errorMessage(reason));
          if (accounting && reason instanceof ApiError && [401, 403].includes(reason.statusCode)) {
            setAccessLost(true);
            clearAttachments();
          }
        }
      });
      return () => load.abort();
    },
    [service, accounting, identity, clearAttachments],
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
        active.current?.abort();
        active.current = null;
        pageLoad.current?.abort();
        setBusy(false);
        clearAttachments();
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
    doc?: ReviewDocument,
    refreshVersion = true,
    target: ProgressTarget | undefined = view
      ? { batchId: view.batch.id, scope: view.scope }
      : undefined,
  ) {
    if (signal.aborted) return;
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
    if (isImportNotOpen(reason)) {
      clearAttachments();
      setNeedsRefresh(false);
      setImportClosed(true);
    } else if ([401, 403].includes(statusCode) || errorCode === 'LEDGER_ARCHIVED') {
      setAccessLost(true);
      setError('目前無法操作這本帳本的匯入。');
    } else if (statusCode === 404 || statusCode === 410) {
      setError('這筆匯入資料已到期、已清除或無法存取。');
    } else if (statusCode === 409) {
      setError(
        errorCode === 'IMPORT_DOCUMENT_REQUIRED'
          ? '原檔已無法使用，請補上原始文件。'
          : '匯入資料或權限已變更。請重新讀取後再確認。',
      );
      setNeedsRefresh(!panel);
      setInspectedId(null);
      setDialog(null);
      setChecks({});
      setColumnPreview(null);
      setDisclosureDoc(null);
      if (panel && errorCode === 'IMPORT_DOCUMENT_REQUIRED' && doc) setReplacement(doc);
      if (dialog?.kind === 'summary' || dialog?.kind === 'posted' || dialog?.kind === 'undo')
        onMoneyWrite?.();
      if (panel && refreshVersion && errorCode === 'IMPORT_VERSION_CONFLICT' && target) {
        // 只重新讀取目前批次。任何寫入都要等使用者再次操作。
        try {
          const next = await service.review({
            batchId: target.batchId,
            scope: target.scope,
            signal,
          });
          if (!signal.aborted && next.batch.id === target.batchId) {
            if (target.uploadNames) setFiles([]);
            if (next.batch.id !== panelBatch) enterPanel(next, target.uploadNames ?? []);
            else setView(next);
            setError('匯入進度已更新，請重新檢查。');
          }
        } catch (refreshError) {
          if (signal.aborted) return;
          if (refreshError instanceof ApiError && refreshError.statusCode !== 409)
            await reject(refreshError, signal, panel);
          else setError('無法重新讀取進度，請重試。');
        }
      }
    } else {
      setError(toUserMessage(reason));
    }
    if ([401, 403, 404, 410].includes(statusCode) || errorCode === 'LEDGER_ARCHIVED') {
      clearAttachments();
      setRecord(null);
      setHistory(null);
      setBatches(null);
      setBatchPage(null);
      setInspectedId(null);
    }
  }

  function run<T>(
    operation: (signal: AbortSignal) => Promise<T>,
    accept: (data: T) => void,
    panel = false,
    doc?: ReviewDocument,
    recovery?: () => ProgressTarget | null,
  ) {
    if (!mounted.current || active.current || accessLost) return;
    pageLoad.current?.abort();
    pollLoad.current?.abort();
    pollLoad.current = null;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    setError('');
    void Promise.resolve()
      .then(() => {
        controller.signal.throwIfAborted();
        return operation(controller.signal);
      })
      .then((data) => {
        if (!controller.signal.aborted) accept(data);
      })
      .catch((reason: unknown) => {
        const target = recovery?.();
        return reject(reason, controller.signal, panel, doc, target !== null, target ?? undefined);
      })
      .finally(() => {
        if (active.current !== controller) return;
        active.current = null;
        if (!controller.signal.aborted) setBusy(false);
      });
  }

  function enter(next: ReviewView) {
    accounting?.discardUpload();
    setView(next);
    setNeedsRefresh(false);
    setDialog(null);
    setInspectedId(null);
  }

  function openBatch(getBatch: (signal: AbortSignal) => Promise<ReviewBatch>) {
    run(async (signal) => {
      const batch = await getBatch(signal);
      signal.throwIfAborted();
      return service.review({ batchId: batch.id, scope: INITIAL_SCOPE, signal });
    }, enter);
  }

  function leave() {
    setView(null);
    setInspectedId(null);
    setDialog(null);
    setRecord(null);
    setHistory(null);
    setHistoryBatch(undefined);
    setNeedsRefresh(false);
    if (accounting) loadBatches(1);
    else run((signal) => service.list(signal), setBatches);
  }

  function loadBatches(page: number) {
    if (!accounting) return;
    run(
      (signal) => accounting.listPage(page, signal),
      (data) => {
        setBatchPage(data);
        setBatches(data.items);
      },
    );
  }

  function loadHistory(page: number) {
    if (!accounting) return;
    run(
      (signal) => accounting.history(page, signal),
      (data) => {
        setNeedsRefresh(false);
        setDialog(null);
        setView(null);
        setRecord(null);
        setHistory(data);
      },
    );
  }

  function openRecord(batchId: string, confirmationId: string) {
    if (!accounting) return;
    run(
      (signal) => accounting.record(batchId, confirmationId, signal),
      (data) => {
        setNeedsRefresh(false);
        setDialog(null);
        setView(null);
        setRecord({ batchId, data });
      },
    );
  }

  function post(preview: Extract<ReviewDialog, { kind: 'summary' | 'posted' }>, resume: boolean) {
    const approval = preview.data.approval;
    if (!accounting || !approval || !view) return;
    run(
      (signal) => accounting.post(view.batch.id, approval, preview.key, resume, signal),
      (result) => {
        onMoneyWrite?.();
        setNeedsRefresh(true);
        setDialog({ kind: 'posted', data: preview.data, key: preview.key, result });
      },
    );
  }

  function closeDialog() {
    if (active.current) return;
    if (dialog?.kind === 'upload') accounting?.discardUpload();
    if (dialog?.kind === 'posted' && view) changeScope(view.scope);
    if (dialog?.kind === 'undone' && record) openRecord(record.batchId, record.data.id);
    setError('');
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
        setView(next);
      },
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
    const changesReceipt = action.kind === 'receipt' || action.kind === 'correctRow';
    run(
      async (signal) => {
        try {
          return await service.apply(request(signal), action);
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
        setView(next);
        setDialog(null);
        if (action.kind === 'consent' || action.kind === 'decline') {
          forgetDocument(action.documentId);
          if (panel && action.kind === 'consent') {
            const key = checkKey(action.documentId);
            setSubmittedCopies((current) => new Set(current).add(key));
          }
        }
        if (action.kind === 'applyColumns') {
          setColumnPreview(null);
          setDisclosureDoc(null);
        }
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
    run(
      (signal) => service.preview({ ...request(signal), documentId: doc.id }, page, change),
      (data) => {
        const version = data.reviewVersion;
        if (version) setView((current) => current && { ...current, version });
        const key = checkKey(doc.id);
        setChecks((current) => ({
          ...current,
          [key]: collectCheckedPage(current[key], data, Boolean(change)),
        }));
        setDisclosureDoc(null);
        setDialog({ kind: 'preview', doc, data, panel });
      },
      panel,
      doc,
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
        if (version) setView((current) => current && { ...current, version });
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

  function forgetDocument(docId: string) {
    const key = checkKey(docId);
    setChecks((current) => {
      const next = { ...current };
      delete next[key];
      return next;
    });
    setSubmittedCopies((current) => {
      const next = new Set(current);
      next.delete(key);
      return next;
    });
    setDisclosureDoc(null);
  }

  function enterPanel(next: ReviewView, names: string[]) {
    enter(next);
    setPanelBatch(next.batch.id);
    setSentNames(names);
    setReplacement(null);
    setColumnPreview(null);
    setDisclosureDoc(null);
  }

  function submitFiles() {
    if (!files.length || importClosed) return;
    const names = files.map(({ name }) => name);
    let batchId: string | undefined;
    run(
      async (signal) => {
        const batch = await service.upload(files, signal, (id) => {
          batchId = id;
        });
        batchId = batch.id;
        signal.throwIfAborted();
        return service.review({ batchId: batch.id, scope: INITIAL_SCOPE, signal });
      },
      (next) => {
        setFiles([]);
        enterPanel(next, names);
      },
      true,
      undefined,
      () => (batchId ? { batchId, scope: INITIAL_SCOPE, uploadNames: names } : null),
    );
  }

  function resumePanel(batchId: string) {
    if (importClosed) return;
    run(
      (signal) => service.review({ batchId, scope: INITIAL_SCOPE, signal }),
      (next) => enterPanel(next, next.batch.id === panelBatch ? sentNames : []),
      true,
      undefined,
      () => ({ batchId, scope: INITIAL_SCOPE }),
    );
  }

  function retryPanel(doc: ReviewDocument) {
    if (!accounting || importClosed) return;
    run(
      (signal) => accounting.retry(request(signal), doc),
      (next) => {
        forgetDocument(doc.id);
        setView(next);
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
        setView(next);
        setReplacement(null);
        setDialog(null);
      },
      true,
      doc,
    );
  }

  function loadResumable() {
    if (!accounting) return;
    resumeLoad.current?.abort();
    const controller = new AbortController();
    resumeLoad.current = controller;
    const { signal } = controller;
    async function load() {
      const result: ResumableBatch[] = [];
      for (let page = 1; ; page++) {
        signal.throwIfAborted();
        const list = await accounting!.listPage(page, signal);
        const batchViews = await Promise.all(
          list.items.map(async (batch) => {
            signal.throwIfAborted();
            try {
              const current =
                view?.batch.id === batch.id && view.scope.documentId === ''
                  ? view
                  : await service.review({
                      batchId: batch.id,
                      scope: INITIAL_SCOPE,
                      signal,
                    });
              return hasPendingReview(current)
                ? { ...batch, title: current.batch.title, matches: current.counts.match }
                : null;
            } catch (reason) {
              if (reason instanceof ApiError && [404, 410].includes(reason.statusCode)) return null;
              throw reason;
            }
          }),
        );
        result.push(...batchViews.filter((batch) => batch !== null));
        if (page * list.limit >= list.total || !list.items.length) return result;
      }
    }
    void load()
      .then((result) => {
        if (!signal.aborted) setResumable(result);
      })
      .catch((reason: unknown) => {
        void reject(reason, signal, true, undefined, false);
      });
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
        setView((current) => (current?.batch.id === batchId ? next : current));
      })
      .catch((reason: unknown) => reject(reason, signal, true))
      .finally(() => {
        if (pollLoad.current === controller) pollLoad.current = null;
      });
  });
  const polling = panelBatch === view?.batch.id && view?.documents.some(isActiveDocument);
  useEffect(() => {
    if (!panelBatch || !polling || importClosed || accessLost) return;
    const interval = setInterval(() => poll(panelBatch), 2500);
    return () => {
      clearInterval(interval);
      pollLoad.current?.abort();
      pollLoad.current = null;
    };
  }, [panelBatch, polling, importClosed, accessLost, service]);

  const unavailable = busy || needsRefresh;
  const canOpenUpload =
    !importClosed && !unavailable && !(accounting && batches === null && !error);
  function openUpload(files?: File[]) {
    if (!canOpenUpload || active.current) return;
    setError('');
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
    importClosed,
    needsRefresh,
    setNeedsRefresh,
    active,
    initializePage,
    run,
    enter,
    openBatch,
    leave,
    loadBatches,
    loadHistory,
    openRecord,
    post,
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
      sentNames,
      view: panelBatch === view?.batch.id ? view : null,
      checks: (docId: string) => checks[checkKey(docId)],
      submittedCopy: (docId: string) => submittedCopies.has(checkKey(docId)),
      columnPreview,
      disclosureDoc,
      setDisclosureDoc,
      replacement,
      resumable,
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
