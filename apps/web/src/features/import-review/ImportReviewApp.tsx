/** 共用桌機審核頁。登入身分或帳本改變時卸載工作區並中止舊請求。 */
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowLeft, BookOpen, Clock3, Paperclip } from 'lucide-react';
import { Dialog } from '../../components/Dialog';
import { Pagination } from '../../components/Pagination';
import { ApiError } from '../../lib/api-client';
import { isImportNotOpen } from './production-review-service';
import { toUserMessage } from '../../lib/error-messages';
import { createIdempotencyKey } from '../../lib/idempotency-key';
import {
  HistoryDetail,
  HistoryList,
  PostingResultDialog,
  UndoPreviewDialog,
  UndoResultDialog,
} from './AccountingViews';
import { ColumnsDialog, FilePreviewDialog, UploadDialog } from './DocumentDialogs';
import { discardImportIntake, importIntakeEvents, readImportIntake } from './import-intake';
import { ReceiptCorrectionDialog } from './ReceiptReview';
import { ConfirmationDialog, DraftEditDialog, MatchingDialog } from './ReviewDialogs';
import { ReviewWorkspace } from './ReviewWorkspace';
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
  type CreateReviewService,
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
import styles from './ImportReview.module.css';

type ReviewDialog =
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

interface ProductionSession {
  ledgerId: string;
  ledgerName: string;
  ledgerControl: ReactNode;
  service: ProductionReviewService;
  intakeId?: number;
  importClosed?: boolean;
  historyTarget?: { batchId: string; confirmationId?: string };
  onMoneyWrite: () => void;
}

interface ImportReviewAppProps {
  identity: string | null;
  createService?: CreateReviewService;
  production?: ProductionSession;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === 'string' ? error : '無法完成這次操作。';
}

export function ImportReviewApp({ identity, createService, production }: ImportReviewAppProps) {
  return (
    <div className={styles.app}>
      <p className={styles.desktopOnly}>請使用桌機開啟匯入審核。</p>
      <div className={styles.desktop}>
        {identity && (createService || production) ? (
          <ReviewSession
            key={JSON.stringify([
              identity,
              production?.ledgerId,
              production?.historyTarget,
              production?.intakeId,
              production?.importClosed,
            ])}
            identity={identity}
            createService={() => production?.service ?? createService!(identity)}
            production={production}
          />
        ) : (
          <p className={styles.content}>請選擇測試身分。</p>
        )}
      </div>
    </div>
  );
}

function ReviewSession({
  identity,
  createService,
  production,
}: {
  identity: string;
  createService: () => ImportReviewService;
  production?: ProductionSession;
}) {
  const [service] = useState(createService);
  const accounting = production?.service;
  const [batches, setBatches] = useState<ReviewBatch[] | null>(null);
  const [batchPage, setBatchPage] = useState<Page<ReviewBatch> | null>(null);
  const [view, setView] = useState<ReviewView | null>(null);
  const [history, setHistory] = useState<Page<ConfirmationRecord> | null>(null);
  const [historyBatch, setHistoryBatch] = useState(() =>
    production?.historyTarget?.confirmationId ? undefined : production?.historyTarget?.batchId,
  );
  const [record, setRecord] = useState<{ batchId: string; data: ConfirmationDetail } | null>(null);
  const [dialog, setDialog] = useState<ReviewDialog | null>(() => {
    const files = readImportIntake(production?.intakeId, production?.ledgerId, identity);
    return files ? { kind: 'upload', files } : null;
  });
  const [inspectedId, setInspectedId] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [accessLost, setAccessLost] = useState(false);
  const [importClosed, setImportClosed] = useState(production?.importClosed ?? false);
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const active = useRef<AbortController | null>(null);
  const workspace = useRef<HTMLDivElement>(null);

  const targetBatchId = production?.historyTarget?.batchId;
  const targetConfirmationId = production?.historyTarget?.confirmationId;
  const intakeId = production?.intakeId;
  useLayoutEffect(() => discardImportIntake(intakeId), [intakeId]);
  useLayoutEffect(() => {
    const container = workspace.current;
    function cancel(event: Event) {
      if (active.current) event.preventDefault();
    }
    container?.addEventListener('cancel', cancel, true);
    const load = new AbortController();
    // 直接回查紀錄不依賴暫存。列表和審核都留在目前登入工作區。
    const initial =
      accounting && targetBatchId && targetConfirmationId
        ? accounting.record(targetBatchId, targetConfirmationId, load.signal).then((data) => {
            if (!load.signal.aborted) setRecord({ batchId: targetBatchId, data });
          })
        : accounting && (targetBatchId || importClosed)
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
    return () => {
      container?.removeEventListener('cancel', cancel, true);
      load.abort();
      active.current?.abort();
      accounting?.discardUpload();
    };
  }, [service, accounting, targetBatchId, targetConfirmationId, importClosed]);

  function run<T>(operation: (signal: AbortSignal) => Promise<T>, accept: (data: T) => void) {
    if (active.current || accessLost) return;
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
            production?.onMoneyWrite();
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
        production?.onMoneyWrite();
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

  const errorNotice = error ? (
    <p className={styles.error} role="alert">
      {error}
    </p>
  ) : null;
  const dialogProps = { busy, error: errorNotice, onClose: closeDialog };
  const seedExample = service.seedExample?.bind(service);
  const unavailable = busy || needsRefresh;
  const canOpenUpload =
    !importClosed && !unavailable && !(accounting && batches === null && !error);
  function openUpload(files?: File[]) {
    if (!canOpenUpload || active.current) return;
    setError('');
    setDialog({ kind: 'upload', files });
  }
  const Heading = production ? 'h2' : 'h1';
  return (
    <div ref={workspace}>
      <header className={styles.topbar}>
        <div className={styles.actions}>
          {!importClosed && (view || history || record) && (
            <button type="button" onClick={leave} disabled={busy}>
              <ArrowLeft size={16} aria-hidden="true" /> {view ? '離開審核' : '返回匯入助手'}
            </button>
          )}
          <strong>交易匯入</strong>
        </div>
        {production?.ledgerControl ?? <small>桌機離線測試 · 虛構資料</small>}
      </header>
      <section aria-label="匯入工作區" aria-busy={busy}>
        {importClosed && <p role="status">匯入尚未開放</p>}
        {!dialog && errorNotice}
        {accounting && !accessLost && !dialog && (needsRefresh || view) && (
          <div className={styles.content}>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                if (record) openRecord(record.batchId, record.data.id);
                else if (view) changeScope(view.scope);
                else if (history) loadHistory(history.page);
                else {
                  setNeedsRefresh(false);
                  loadBatches(1);
                }
              }}
            >
              重新讀取進度
            </button>
          </div>
        )}
        {accessLost ? null : view ? (
          <ReviewWorkspace
            view={view}
            ledgerName={production?.ledgerName}
            busy={unavailable}
            inspected={view.rows.find((row) => row.id === inspectedId)}
            onScope={changeScope}
            onAction={apply}
            onInspect={setInspectedId}
            onDocument={(doc) => {
              if (doc.state === 'columns') columns(doc);
              else preview(doc, 1);
            }}
            onExclusion={(doc) => setDialog({ kind: 'exclusion', doc })}
            onRetry={
              accounting
                ? (doc) => run((signal) => accounting.retry(request(signal), doc), enter)
                : undefined
            }
            onReplace={
              accounting ? (document) => setDialog({ kind: 'upload', document }) : undefined
            }
            onMatching={() =>
              run(
                (signal) => service.matching(request(signal)),
                (data) => setDialog({ kind: 'matching', data }),
              )
            }
            onEdit={(row) => setDialog({ kind: 'edit', row })}
            onCorrectReceipt={(draftId, item) =>
              setDialog({ kind: 'correctReceipt', draftId, item })
            }
            onSummary={() =>
              run(
                (signal) => service.confirmation(request(signal)),
                (data) => setDialog({ kind: 'summary', data, key: createIdempotencyKey() }),
              )
            }
          />
        ) : production && accounting && record ? (
          <div className={styles.home}>
            <button type="button" disabled={busy} onClick={() => loadHistory(history?.page ?? 1)}>
              查看匯入歷史
            </button>
            <HistoryDetail
              record={record.data}
              ledgerId={production.ledgerId}
              busy={unavailable}
              onUndo={(groupIds) =>
                run(
                  (signal) =>
                    accounting.undoPreview(record.batchId, record.data.id, signal, groupIds),
                  (data) => setDialog({ kind: 'undo', data, key: createIdempotencyKey() }),
                )
              }
              onUndoRecord={(id) =>
                run(
                  (signal) => accounting.undoRecord(record.batchId, id, signal),
                  (result) => setDialog({ kind: 'undone', result }),
                )
              }
            />
          </div>
        ) : history ? (
          <div className={styles.home}>
            <fieldset disabled={unavailable} className={styles.history}>
              <HistoryList
                data={history}
                batchId={historyBatch}
                onPage={loadHistory}
                onRecord={({ batchId, confirmationId }) => openRecord(batchId, confirmationId)}
              />
            </fieldset>
          </div>
        ) : importClosed ? (
          accounting &&
          error && (
            <div className={styles.home}>
              <button type="button" disabled={busy} onClick={() => loadHistory(1)}>
                查看匯入歷史
              </button>
            </div>
          )
        ) : (
          <div className={styles.home}>
            <div className={styles.spread}>
              <Heading className={styles.title}>匯入助手</Heading>
              <span className={styles.ledger}>
                <BookOpen aria-hidden="true" size={17} /> {production?.ledgerName ?? '日常帳本'}
              </span>
            </div>
            <section
              className={styles.homeCard}
              aria-label="匯入附件"
              {...importIntakeEvents(
                accounting && canOpenUpload && !dialog ? openUpload : undefined,
              )}
            >
              <h2>上傳交易文件</h2>
              <p>
                {accounting
                  ? '可拖入文件，或在此貼上圖片。'
                  : '同一批可加入帳單、圖片和記帳匯出檔。'}
              </p>
              <div className={styles.actions}>
                <button
                  type="button"
                  className={styles.primary}
                  disabled={!canOpenUpload}
                  onClick={() => openUpload()}
                >
                  <Paperclip size={16} aria-hidden="true" /> 上傳附件
                </button>
                {seedExample && (
                  <button type="button" disabled={busy} onClick={() => openBatch(seedExample)}>
                    開啟 36 筆示範
                  </button>
                )}
                {accounting && (
                  <button type="button" disabled={unavailable} onClick={() => loadHistory(1)}>
                    查看匯入歷史
                  </button>
                )}
              </div>
            </section>
            <section className={styles.homeCard} aria-label="續辦匯入">
              <h2>
                <Clock3 size={18} aria-hidden="true" /> 續辦匯入
              </h2>
              {batches === null && !error && <p role="status">讀取批次中。</p>}
              {accounting && batches === null && error && (
                <button type="button" disabled={busy} onClick={() => loadBatches(1)}>
                  重讀批次
                </button>
              )}
              {batches?.length === 0 && <p>目前沒有可續辦的批次。</p>}
              {batches?.map((batch) => (
                <div className={styles.resume} key={batch.id}>
                  <div>
                    <strong>{batch.title}</strong>
                    <small>
                      {batch.pending} 筆草稿
                      {batch.expiryNotice && ` · ${batch.expiryNotice}`}
                    </small>
                  </div>
                  <button
                    type="button"
                    disabled={unavailable}
                    onClick={() =>
                      run((signal) => {
                        const request = { batchId: batch.id, scope: INITIAL_SCOPE, signal };
                        return service.resume ? service.resume(request) : service.review(request);
                      }, enter)
                    }
                  >
                    續辦 {batch.title}
                  </button>
                </div>
              ))}
              {batchPage && (
                <fieldset className={styles.history} disabled={unavailable}>
                  <Pagination
                    page={batchPage.page}
                    limit={batchPage.limit}
                    total={batchPage.total}
                    onChange={loadBatches}
                  />
                </fieldset>
              )}
            </section>
          </div>
        )}
      </section>
      {dialog?.kind === 'upload' && (
        <UploadDialog
          {...dialogProps}
          busy={busy || (!dialog.document && !canOpenUpload)}
          ledgerName={production?.ledgerName}
          replacementName={dialog.document?.name}
          canPhotograph={Boolean(accounting)}
          initialFiles={dialog.files}
          onSubmitFiles={(files) => {
            if (accessLost || !canOpenUpload) return;
            const { document } = dialog;
            if (document && accounting && files[0]) {
              const file = files[0];
              run((signal) => accounting.replace(request(signal), document, file), enter);
            } else {
              openBatch((signal) => service.upload(files, signal));
            }
          }}
        />
      )}
      {dialog?.kind === 'preview' && (
        <FilePreviewDialog
          {...dialogProps}
          doc={dialog.doc}
          data={dialog.data}
          production={Boolean(production)}
          onPage={(page, change) => preview(dialog.doc, page, change)}
          onApply={apply}
        />
      )}
      {dialog?.kind === 'columns' && (
        <ColumnsDialog
          key={dialog.data.revision}
          {...dialogProps}
          doc={dialog.doc}
          data={dialog.data}
          production={Boolean(production)}
          onSuggest={(revision) => columns(dialog.doc, revision)}
          onWorksheet={(worksheet) => columns(dialog.doc, undefined, worksheet)}
          onApply={apply}
        />
      )}
      {dialog?.kind === 'matching' && view && (
        <MatchingDialog
          {...dialogProps}
          plan={dialog.data}
          accounts={view.accounts}
          categories={view.categories}
          onApply={apply}
        />
      )}
      {dialog?.kind === 'edit' && view && (
        <DraftEditDialog
          {...dialogProps}
          row={dialog.row}
          accounts={view.accounts}
          categories={view.categories}
          onApply={apply}
        />
      )}
      {dialog?.kind === 'correctReceipt' && view && (
        <ReceiptCorrectionDialog
          {...dialogProps}
          draftId={dialog.draftId}
          item={dialog.item}
          onApply={apply}
        />
      )}
      {dialog?.kind === 'summary' && (
        <ConfirmationDialog
          {...dialogProps}
          summary={dialog.data}
          onConfirm={accounting && dialog.data.approval ? () => post(dialog, false) : undefined}
        />
      )}
      {dialog?.kind === 'posted' && production && view && (
        <PostingResultDialog
          {...dialogProps}
          result={dialog.result}
          ledgerId={production.ledgerId}
          onResume={() => post(dialog, true)}
          onRecord={() => {
            if (dialog.result.confirmationId)
              openRecord(view.batch.id, dialog.result.confirmationId);
          }}
        />
      )}
      {dialog?.kind === 'undo' && accounting && record && (
        <UndoPreviewDialog
          {...dialogProps}
          preview={dialog.data}
          onConfirm={() =>
            run(
              (signal) => accounting.undo(record.batchId, dialog.data.approval, dialog.key, signal),
              (result) => {
                production?.onMoneyWrite();
                setNeedsRefresh(true);
                setDialog({ kind: 'undone', result });
              },
            )
          }
        />
      )}
      {dialog?.kind === 'undone' && <UndoResultDialog {...dialogProps} result={dialog.result} />}
      {dialog?.kind === 'exclusion' && (
        <Dialog open title="排除原因" className={styles.dialog} onClose={closeDialog}>
          <div className={styles.dialogBody}>
            <strong>{dialog.doc.name}</strong>
            <p>{dialog.doc.exclusion?.position}</p>
            <p>{dialog.doc.exclusion?.reason}</p>
          </div>
        </Dialog>
      )}
    </div>
  );
}
