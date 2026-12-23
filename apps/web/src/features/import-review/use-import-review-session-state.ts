/** 共享匯入狀態及請求。每次身分或帳本切換會卸載舊狀態並取消請求。 */
import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ApiError } from '../../lib/api-client';
import { toUserMessage } from '../../lib/error-messages';
import { discardImportIntake, readImportIntake } from './import-intake';
import { isImportNotOpen } from './production-review-service';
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
  type ReviewAction,
  type ReviewBatch,
  type ReviewDocument,
  type ReviewDraft,
  type ReviewScope,
  type ReviewView,
} from './review-service';

export type ReviewDialog =
  | { kind: 'upload'; document?: ReviewDocument; files?: File[] }
  | { kind: 'preview'; doc: ReviewDocument; data: DocumentPreview }
  | { kind: 'columns'; doc: ReviewDocument; data: ColumnPreview }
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
  onMoneyWrite: () => void;
}

export interface SessionOptions {
  identity: string;
  ledgerId?: string;
  createService: () => ImportReviewService;
  production?: boolean;
  onMoneyWrite?: () => void;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === 'string' ? error : '無法完成這次操作。';
}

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
  const active = useRef<AbortController | null>(null);
  const pageLoad = useRef<AbortController | null>(null);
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
  }
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      pageLoad.current?.abort();
      active.current?.abort();
      active.current = null;
      accounting?.discardUpload();
    };
  }, [accounting, service]);

  const initializePage = useCallback(
    (
      targetBatchId: string | undefined,
      targetConfirmationId: string | undefined,
      intakeId: number | undefined,
      ledgerId: string | undefined,
      closed: boolean,
    ) => {
      const load = new AbortController();
      pageLoad.current?.abort();
      pageLoad.current = load;
      active.current?.abort();
      active.current = null;
      accounting?.discardUpload();
      setBusy(false);
      setImportClosed(closed);
      setView(null);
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
          : accounting && (targetBatchId || closed)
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
            setDialog(null);
            return;
          }
          setError(accounting ? toUserMessage(reason) : errorMessage(reason));
          if (accounting && reason instanceof ApiError && [401, 403].includes(reason.statusCode)) {
            setAccessLost(true);
            setDialog(null);
          }
        }
      });
      return () => load.abort();
    },
    [service, accounting, identity],
  );

  function run<T>(operation: (signal: AbortSignal) => Promise<T>, accept: (data: T) => void) {
    if (!mounted.current || active.current || accessLost) return;
    pageLoad.current?.abort();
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
        if (controller.signal.aborted) return;
        if (!accounting || !(reason instanceof ApiError)) {
          setError(accounting ? toUserMessage(reason) : errorMessage(reason));
          return;
        }
        const { statusCode, errorCode } = reason;
        if (errorCode === 'IMPORT_RECOGNITION_BUSY') {
          setError(toUserMessage(reason));
          return;
        }
        if (isImportNotOpen(reason)) {
          setView(null);
          setDialog(null);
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
              ? '原檔已無法使用。請重新讀取進度，再補上原始文件。'
              : '匯入資料或權限已變更。請重新讀取後再確認。',
          );
          setNeedsRefresh(true);
          if (dialog?.kind === 'summary' || dialog?.kind === 'posted' || dialog?.kind === 'undo')
            onMoneyWrite?.();
        } else {
          setError(toUserMessage(reason));
        }
        if ([401, 403, 404, 410].includes(statusCode) || errorCode === 'LEDGER_ARCHIVED') {
          accounting.discardUpload();
          setView(null);
          setRecord(null);
          setHistory(null);
          setBatches(null);
          setBatchPage(null);
          setInspectedId(null);
          setDialog(null);
        } else if (statusCode === 409) {
          setInspectedId(null);
          setDialog(null);
        }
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

  function apply(action: ReviewAction) {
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
      },
    );
  }

  function preview(
    doc: ReviewDocument,
    page: number,
    change?: Parameters<ImportReviewService['preview']>[2],
  ) {
    run(
      (signal) => service.preview({ ...request(signal), documentId: doc.id }, page, change),
      (data) => {
        const version = data.reviewVersion;
        if (version) setView((current) => current && { ...current, version });
        setDialog({ kind: 'preview', doc, data });
      },
    );
  }

  function columns(
    doc: ReviewDocument,
    suggestRevision?: string,
    worksheet?: { sheet: string; headerRow: number },
  ) {
    run(
      (signal) =>
        service.columns({ ...request(signal), documentId: doc.id }, suggestRevision, worksheet),
      (data) => {
        const version = data.reviewVersion;
        if (version) setView((current) => current && { ...current, version });
        setDialog({ kind: 'columns', doc, data });
      },
    );
  }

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
  };
}
