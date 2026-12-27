/** 桌機完整核對頁，使用共用匯入狀態。 */
import { useLayoutEffect, useRef } from 'react';
import { ArrowLeft, BookOpen, Clock3, Paperclip } from 'lucide-react';
import { Dialog } from '../../components/Dialog';
import { createIdempotencyKey } from '../../lib/idempotency-key';
import {
  HistoryDetail,
  HistoryList,
  PostingResultDialog,
  UndoPreviewDialog,
  UndoResultDialog,
} from './AccountingViews';
import { ColumnsDialog, FilePreviewDialog, UploadDialog } from './DocumentDialogs';
import { ReceiptCorrectionDialog } from './ReceiptReview';
import { ConfirmationDialog, DraftEditDialog, MatchingDialog } from './ReviewDialogs';
import { ReviewWorkspace } from './ReviewWorkspace';
import type { CreateReviewService, ReviewAction, ReviewDocument } from './review-service';
import { ImportReviewProvider } from './ImportReviewProvider';
import { useImportReviewSession } from './import-review-context';
import styles from './ImportReview.module.css';

interface ImportReviewAppProps {
  identity: string | null;
  createService?: CreateReviewService;
}

export function ImportReviewApp({ identity, createService }: ImportReviewAppProps) {
  return (
    <div className={styles.app}>
      <p className={styles.desktopOnly}>請使用桌機開啟匯入審核。</p>
      <div className={styles.desktop}>
        {identity && createService ? (
          <ImportReviewProvider
            key={identity}
            identity={identity}
            createService={() => createService(identity)}
          >
            <ReviewSession />
          </ImportReviewProvider>
        ) : (
          <p className={styles.content}>請選擇測試身分。</p>
        )}
      </div>
    </div>
  );
}

export function ReviewSession({
  ledgerName,
  panelScreen,
  recordTarget,
  expanded,
  onRecord,
  onTransaction,
  onInspect,
  onDocument,
  onRetryRecord,
  onResumeSkipped,
}: {
  ledgerName?: string;
  panelScreen?: 'review' | 'history' | 'record';
  recordTarget?: { batchId: string; confirmationId: string };
  expanded?: boolean;
  onRecord?: (batchId: string, confirmationId: string) => void;
  onTransaction?: (id: string) => void;
  onInspect?: () => void;
  onDocument?: (doc: ReviewDocument) => void;
  onRetryRecord?: () => void;
  onResumeSkipped?: (batchId: string) => void;
}) {
  const {
    service,
    accounting,
    batches,
    view,
    history,
    historyPage,
    record,
    dialog: operationDialog,
    setDialog,
    isDialogCurrent,
    inspectedId,
    setInspectedId,
    error: reviewError,
    historyError,
    recordError,
    busy,
    accessLost,
    importClosed,
    needsRefresh,
    staleReview,
    staleRecord,
    staleHistory,
    resumeDemo,
    active,
    initializeDemo,
    run,
    runHistory,
    enter,
    openBatch,
    leave,
    loadHistory,
    openRecord,
    post,
    discardPosting,
    markUndone,
    summarize,
    openMatching,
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
    panel: sessionPanel,
  } = useImportReviewSession()!;
  const dialog = operationDialog ?? (panelScreen === 'review' ? sessionPanel.posting : null);
  const workspace = useRef<HTMLDivElement>(null);
  const inPanel = panelScreen !== undefined;
  const reviewRefresh = panelScreen === 'review' ? sessionPanel.panelRefresh : null;
  const error =
    panelScreen === 'history'
      ? historyError
      : panelScreen === 'record'
        ? recordError
        : reviewError || reviewRefresh?.error;
  const activeView = !inPanel || panelScreen === 'review' ? view : null;
  const activeRecord =
    !inPanel ||
    (record?.batchId === recordTarget?.batchId && record?.data.id === recordTarget?.confirmationId)
      ? record
      : null;
  const editing =
    dialog?.kind === 'edit'
      ? (view?.rows.find(({ id }) => id === dialog.row.id) ??
        (dialog.afterType ? dialog.row : undefined))
      : undefined;
  const scopeStale =
    (activeView && staleReview) ||
    (activeRecord && staleRecord) ||
    (panelScreen === 'history' && staleHistory);
  const canReload =
    panelScreen === 'review' ? reviewRefresh || activeView : scopeStale || (inPanel && error);
  const showRecord = onRecord ?? openRecord;
  useLayoutEffect(() => (inPanel ? undefined : initializeDemo()), [inPanel, initializeDemo]);
  useLayoutEffect(() => {
    const container = workspace.current;
    function cancel(event: Event) {
      if (active.current) event.preventDefault();
    }
    container?.addEventListener('cancel', cancel, true);
    return () => container?.removeEventListener('cancel', cancel, true);
  }, [active]);
  const errorNotice = error ? (
    <p className={styles.error} role="alert">
      {error}
    </p>
  ) : null;
  const dialogProps = { busy, error: errorNotice, onClose: () => closeDialog(inPanel) };
  function applyDialog(action: ReviewAction) {
    if (isDialogCurrent(operationDialog)) apply(action, inPanel);
  }
  const seedExample = service.seedExample?.bind(service);
  const Heading = inPanel ? 'h2' : 'h1';
  return (
    <div
      ref={workspace}
      className={inPanel ? styles.app : undefined}
      data-panel={inPanel ? '' : undefined}
      data-expanded={expanded ? '' : undefined}
    >
      {!inPanel && (
        <header className={styles.topbar}>
          <div className={styles.actions}>
            {!importClosed && (view || history || record) && (
              <button type="button" onClick={leave} disabled={busy}>
                <ArrowLeft size={16} aria-hidden="true" /> {view ? '離開審核' : '返回匯入助手'}
              </button>
            )}
            <strong>交易匯入</strong>
          </div>
          <small>桌機離線測試 · 虛構資料</small>
        </header>
      )}
      <section aria-label="匯入工作區" aria-busy={busy}>
        {importClosed && <p role="status">匯入尚未開放</p>}
        {!dialog && errorNotice}
        {accounting && !accessLost && !dialog && canReload && (
          <div className={styles.content}>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                if (reviewRefresh) sessionPanel.retryProgress();
                else if (activeRecord) showRecord(activeRecord.batchId, activeRecord.data.id);
                else if (panelScreen === 'record') onRetryRecord?.();
                else if (activeView) changeScope(activeView.scope, inPanel);
                else if (panelScreen === 'history') loadHistory(historyPage);
              }}
            >
              重新讀取進度
            </button>
          </div>
        )}
        {accessLost ? null : scopeStale ? (
          busy && <p role="status">讀取中。</p>
        ) : activeView ? (
          <ReviewWorkspace
            view={activeView}
            ledgerName={ledgerName}
            busy={inPanel ? busy || needsRefresh || reviewRefresh?.source === 'panel' : unavailable}
            inspected={activeView.rows.find((row) => row.id === inspectedId)}
            onScope={(scope) => changeScope(scope, inPanel)}
            onAction={(action) => apply(action, inPanel)}
            onInspect={(id) => {
              onInspect?.();
              setInspectedId(id);
            }}
            onDocument={(doc) => {
              if (onDocument) onDocument(doc);
              else if (doc.state === 'columns') columns(doc);
              else preview(doc, 1);
            }}
            onExclusion={(doc) => setDialog({ kind: 'exclusion', doc })}
            onRetry={
              inPanel
                ? sessionPanel.retryPanel
                : accounting
                  ? (doc) => run((signal) => accounting.retry(request(signal), doc), enter)
                  : undefined
            }
            onReplace={
              accounting
                ? (document) => setDialog({ kind: 'upload', document, panel: inPanel })
                : undefined
            }
            onMatching={() => openMatching(inPanel)}
            onEdit={(row) => setDialog({ kind: 'edit', row })}
            onCorrectReceipt={(draftId, item) =>
              setDialog({ kind: 'correctReceipt', draftId, item })
            }
            panel={inPanel}
            expanded={expanded}
            onSummary={summarize}
          />
        ) : accounting && activeRecord ? (
          <div className={styles.home}>
            <HistoryDetail
              record={activeRecord.data}

              busy={busy}
              onTransaction={onTransaction}
              onUndo={(groupIds) =>
                runHistory(
                  (signal) =>
                    accounting.undoPreview(
                      activeRecord.batchId,
                      activeRecord.data.id,
                      signal,
                      groupIds,
                    ),
                  (data) =>
                    setDialog({
                      kind: 'undo',
                      batchId: activeRecord.batchId,
                      data,
                      key: createIdempotencyKey(),
                    }),
                )
              }
              onUndoRecord={(id) =>
                runHistory(
                  (signal) => accounting.undoRecord(activeRecord.batchId, id, signal),
                  (result) => setDialog({ kind: 'undone', batchId: activeRecord.batchId, result }),
                )
              }
            />
          </div>
        ) : history && (!inPanel || panelScreen === 'history') ? (
          <div className={styles.home}>
            {onResumeSkipped && sessionPanel.skippedBatches.length > 0 && (
              <section className={styles.homeCard} aria-label="已略過批次">
                <h3>已略過批次</h3>
                {sessionPanel.skippedBatches.map((batch) => (
                  <button
                    type="button"
                    key={batch.id}
                    disabled={busy || importClosed}
                    onClick={() => onResumeSkipped(batch.id)}
                  >
                    核對已略過批次 {batch.title}
                  </button>
                ))}
              </section>
            )}
            <fieldset disabled={busy} className={styles.history}>
              <HistoryList
                data={history}
                onPage={loadHistory}
                onRecord={({ batchId, confirmationId }) => showRecord(batchId, confirmationId)}
              />
            </fieldset>
          </div>
        ) : inPanel ? (
          busy && <p role="status">讀取中。</p>
        ) : (
          <div className={styles.home}>
            <div className={styles.spread}>
              <Heading className={styles.title}>匯入助手</Heading>
              <span className={styles.ledger}>
                <BookOpen aria-hidden="true" size={17} /> {ledgerName ?? '日常帳本'}
              </span>
            </div>
            <section className={styles.homeCard} aria-label="匯入附件">
              <h2>上傳交易文件</h2>
              <p>選擇來源文件以建立匯入批次。</p>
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
              </div>
            </section>
            <section className={styles.homeCard} aria-label="續辦匯入">
              <h2>
                <Clock3 size={18} aria-hidden="true" /> 續辦匯入
              </h2>
              {batches === null && busy && !dialog && <p role="status">讀取批次中。</p>}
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
                  <button type="button" disabled={unavailable} onClick={() => resumeDemo(batch.id)}>
                    續辦 {batch.title}
                  </button>
                </div>
              ))}
            </section>
          </div>
        )}
      </section>
      {dialog?.kind === 'upload' && (
        <UploadDialog
          {...dialogProps}
          busy={busy || (!dialog.document && !canOpenUpload)}
          ledgerName={ledgerName}
          replacementName={dialog.document?.name}

          initialFiles={dialog.files}
          onSubmitFiles={(files) => {
            if (!isDialogCurrent(dialog)) return;
            const { document } = dialog;
            if (accessLost || (document ? unavailable || importClosed : !canOpenUpload)) return;
            if (document && accounting && files[0]) {
              const file = files[0];
              if (inPanel) sessionPanel.replacePanel(document, file);
              else run((signal) => accounting.replace(request(signal), document, file), enter);
            } else {
              openBatch((signal, onBatch) => service.upload(files, signal, onBatch));
            }
          }}
        />
      )}
      {dialog?.kind === 'preview' && (
        <FilePreviewDialog
          {...dialogProps}
          doc={dialog.doc}
          data={dialog.data}
          production={Boolean(accounting)}
          onPage={(page, change) => {
            if (isDialogCurrent(dialog)) preview(dialog.doc, page, change);
          }}
          onApply={applyDialog}
        />
      )}
      {dialog?.kind === 'columns' && (
        <ColumnsDialog
          key={dialog.data.revision}
          {...dialogProps}
          doc={dialog.doc}
          data={dialog.data}
          production={Boolean(accounting)}
          onSuggest={(revision) => {
            if (isDialogCurrent(dialog)) columns(dialog.doc, revision);
          }}
          onWorksheet={(worksheet) => {
            if (isDialogCurrent(dialog)) columns(dialog.doc, undefined, worksheet);
          }}
          onApply={applyDialog}
        />
      )}
      {dialog?.kind === 'matching' && view && (
        <MatchingDialog
          {...dialogProps}
          plan={dialog.data}
          accounts={view.accounts}
          categories={view.categories}
          onApply={applyDialog}
        />
      )}
      {editing && view && (
        <DraftEditDialog
          {...dialogProps}
          row={editing}
          typeVersion={dialog?.kind === 'edit' ? dialog.afterType?.version : undefined}
          typeLocked={
            dialog?.kind === 'edit' &&
            !!dialog.afterType &&
            !view.rows.some(({ id }) => id === editing.id)
          }
          accounts={view.accounts}
          categories={view.categories}
          onSave={(edit, setType) => {
            if (isDialogCurrent(operationDialog)) saveDraft(edit, setType, inPanel);
          }}
        />
      )}
      {dialog?.kind === 'correctReceipt' && view && (
        <ReceiptCorrectionDialog
          {...dialogProps}
          draftId={dialog.draftId}
          item={dialog.item}
          onApply={applyDialog}
        />
      )}
      {dialog?.kind === 'summary' && (
        <ConfirmationDialog
          {...dialogProps}
          summary={dialog.data}
          onConfirm={
            accounting && dialog.data.approval ? () => post(dialog, false, inPanel) : undefined
          }
        />
      )}
      {dialog?.kind === 'posted' && accounting && view && (
        <PostingResultDialog
          {...dialogProps}
          result={dialog.result}
          onResume={() => post(dialog, true, inPanel)}
          onRetryProgress={
            reviewRefresh
              ? sessionPanel.retryProgress
              : needsRefresh
                ? () => changeScope(view.scope, inPanel)
                : undefined
          }
          onTransaction={onTransaction}
          onRecord={() => {
            if (dialog.result.confirmationId) {
              // 查看單批紀錄後返回核對，沿用重讀流程，不遮住新的清單。
              discardPosting(view.batch.id);
              showRecord(view.batch.id, dialog.result.confirmationId);
            }
          }}
        />
      )}
      {dialog?.kind === 'undo' &&
        accounting &&
        activeRecord?.batchId === dialog.batchId &&
        activeRecord.data.id === dialog.data.approval.confirmationId && (
          <UndoPreviewDialog
            {...dialogProps}
            preview={dialog.data}
            onConfirm={() => {
              if (!isDialogCurrent(dialog)) return;
              runHistory(
                (signal) =>
                  accounting.undo(activeRecord.batchId, dialog.data.approval, dialog.key, signal),
                (result) => {
                  onMoneyWrite?.();
                  markUndone(activeRecord.batchId);
                  setDialog({ kind: 'undone', batchId: dialog.batchId, result });
                },
              );
            }}
          />
        )}
      {dialog?.kind === 'undone' && <UndoResultDialog {...dialogProps} result={dialog.result} />}
      {dialog?.kind === 'exclusion' && (
        <Dialog open title="排除原因" className={styles.dialog} onClose={dialogProps.onClose}>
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
