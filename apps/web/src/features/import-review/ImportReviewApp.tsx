/** 桌機完整核對頁，使用共用匯入狀態。 */
import { useLayoutEffect, useRef } from 'react';
import { ArrowLeft, BookOpen, Clock3, Paperclip } from 'lucide-react';
import { Dialog } from '../../components/Dialog';
import { Pagination } from '../../components/Pagination';
import { createIdempotencyKey } from '../../lib/idempotency-key';
import {
  HistoryDetail,
  HistoryList,
  PostingResultDialog,
  UndoPreviewDialog,
  UndoResultDialog,
} from './AccountingViews';
import { ColumnsDialog, FilePreviewDialog, UploadDialog } from './DocumentDialogs';
import { importIntakeEvents } from './import-intake';
import { ReceiptCorrectionDialog } from './ReceiptReview';
import { ConfirmationDialog, DraftEditDialog, MatchingDialog } from './ReviewDialogs';
import { ReviewWorkspace } from './ReviewWorkspace';
import type { CreateReviewService, ReviewDocument } from './review-service';
import { ImportReviewProvider } from './ImportReviewProvider';
import { useImportReviewSession } from './import-review-context';
import type { ProductionSession } from './use-import-review-session-state';
import styles from './ImportReview.module.css';

interface ImportReviewAppProps {
  identity: string | null;
  createService?: CreateReviewService;
  production?: ProductionSession;
  showHistory?: boolean;
}

export function ImportReviewApp({
  identity,
  createService,
  production,
  showHistory,
}: ImportReviewAppProps) {
  const shared = useImportReviewSession();
  return (
    <div className={styles.app}>
      <p className={styles.desktopOnly}>請使用桌機開啟匯入審核。</p>
      <div className={styles.desktop}>
        {identity && (createService || production) ? (
          shared && production ? (
            <ReviewSession production={production} showHistory={showHistory} />
          ) : (
            <ImportReviewProvider
              key={JSON.stringify([identity, production?.ledgerId])}
              identity={identity}
              createService={() => production?.service ?? createService!(identity)}
              production={Boolean(production)}
              onMoneyWrite={production?.onMoneyWrite}
            >
              <ReviewSession production={production} showHistory={showHistory} />
            </ImportReviewProvider>
          )
        ) : (
          <p className={styles.content}>請選擇測試身分。</p>
        )}
      </div>
    </div>
  );
}

export function ReviewSession({
  production,
  showHistory,
  panelScreen,
  expanded,
  onRecord,
  onTransaction,
  onInspect,
  onDocument,
  onRetryRecord,
}: {
  production?: ProductionSession;
  showHistory?: boolean;
  panelScreen?: 'review' | 'history' | 'record';
  expanded?: boolean;
  onRecord?: (batchId: string, confirmationId: string) => void;
  onTransaction?: (id: string) => void;
  onInspect?: () => void;
  onDocument?: (doc: ReviewDocument) => void;
  onRetryRecord?: () => void;
}) {
  const {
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
    pageRefresh,
    retryPageProgress,
    resumePage,
    setNeedsRefresh,
    active,
    initializePage,
    run,
    runHistory,
    enter,
    openBatch,
    leave,
    loadBatches,
    loadHistory,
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
    panel: sessionPanel,
  } = useImportReviewSession()!;
  const workspace = useRef<HTMLDivElement>(null);
  const targetBatchId = production?.historyTarget?.batchId;
  const targetConfirmationId = production?.historyTarget?.confirmationId;
  const closed = Boolean(production?.importClosed || importClosed);
  const reviewTarget = production?.reviewTarget;
  const inPanel = panelScreen !== undefined;
  const activeView = !inPanel || panelScreen === 'review' ? view : null;
  const activeRecord = !inPanel || panelScreen === 'record' ? record : null;
  const showRecord = onRecord ?? openRecord;
  useLayoutEffect(
    () =>
      inPanel
        ? undefined
        : initializePage(
            targetBatchId,
            targetConfirmationId,

            closed,
            reviewTarget,
            showHistory,
          ),
    [
      initializePage,
      targetBatchId,
      targetConfirmationId,

      closed,
      reviewTarget,
      showHistory,
      inPanel,
    ],
  );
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
  const seedExample = service.seedExample?.bind(service);
  const Heading = production ? 'h2' : 'h1';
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
          {production?.ledgerControl ?? <small>桌機離線測試 · 虛構資料</small>}
        </header>
      )}
      <section aria-label="匯入工作區" aria-busy={busy}>
        {importClosed && <p role="status">匯入尚未開放</p>}
        {!dialog && errorNotice}
        {accounting &&
          !accessLost &&
          !dialog &&
          (pageRefresh || needsRefresh || activeView || (inPanel && error)) && (
            <div className={styles.content}>
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  if (inPanel && panelScreen === 'review' && sessionPanel.panelRefresh)
                    sessionPanel.retryProgress();
                  else if (pageRefresh) retryPageProgress();
                  else if (activeRecord) showRecord(activeRecord.batchId, activeRecord.data.id);
                  else if (panelScreen === 'record') onRetryRecord?.();
                  else if (activeView) changeScope(activeView.scope);
                  else if (inPanel || history) loadHistory(history?.page ?? 1, inPanel);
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
        {accessLost ? null : activeView ? (
          <ReviewWorkspace
            view={activeView}
            ledgerName={production?.ledgerName}
            busy={unavailable}
            inspected={activeView.rows.find((row) => row.id === inspectedId)}
            onScope={changeScope}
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
            panel={inPanel}
            expanded={expanded}
            onSummary={summarize}
          />
        ) : production && accounting && activeRecord ? (
          <div className={styles.home}>
            {!inPanel && (
              <button type="button" disabled={busy} onClick={() => loadHistory(history?.page ?? 1)}>
                查看匯入歷史
              </button>
            )}
            <HistoryDetail
              record={activeRecord.data}

              busy={unavailable}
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
                  (data) => setDialog({ kind: 'undo', data, key: createIdempotencyKey() }),
                )
              }
              onUndoRecord={(id) =>
                runHistory(
                  (signal) => accounting.undoRecord(activeRecord.batchId, id, signal),
                  (result) => setDialog({ kind: 'undone', result }),
                )
              }
            />
          </div>
        ) : history && (!inPanel || panelScreen === 'history') ? (
          <div className={styles.home}>
            <fieldset disabled={unavailable} className={styles.history}>
              <HistoryList
                data={history}
                batchId={historyBatch}
                onPage={(page) => loadHistory(page, inPanel)}
                onRecord={({ batchId, confirmationId }) => showRecord(batchId, confirmationId)}
              />
            </fieldset>
          </div>
        ) : inPanel ? (
          busy && <p role="status">讀取中。</p>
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
              {batches === null && busy && !dialog && <p role="status">讀取批次中。</p>}
              {accounting && batches === null && !busy && (
                <button type="button" onClick={() => loadBatches(1)}>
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
                  <button type="button" disabled={unavailable} onClick={() => resumePage(batch.id)}>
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

          initialFiles={dialog.files}
          onSubmitFiles={(files) => {
            const { document } = dialog;
            if (accessLost || (document ? unavailable || importClosed : !canOpenUpload)) return;
            if (document && accounting && files[0]) {
              const file = files[0];
              run((signal) => accounting.replace(request(signal), document, file), enter);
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
          onApply={(action) => apply(action, inPanel)}
        />
      )}
      {dialog?.kind === 'edit' && view && (
        <DraftEditDialog
          {...dialogProps}
          row={dialog.row}
          accounts={view.accounts}
          categories={view.categories}
          onApply={(action) => apply(action, inPanel)}
        />
      )}
      {dialog?.kind === 'correctReceipt' && view && (
        <ReceiptCorrectionDialog
          {...dialogProps}
          draftId={dialog.draftId}
          item={dialog.item}
          onApply={(action) => apply(action, inPanel)}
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
      {dialog?.kind === 'posted' && production && view && (
        <PostingResultDialog
          {...dialogProps}
          result={dialog.result}

          onResume={() => post(dialog, true, inPanel)}
          onTransaction={onTransaction}
          onRecord={() => {
            if (dialog.result.confirmationId)
              showRecord(view.batch.id, dialog.result.confirmationId);
          }}
        />
      )}
      {dialog?.kind === 'undo' && accounting && record && (
        <UndoPreviewDialog
          {...dialogProps}
          preview={dialog.data}
          onConfirm={() =>
            runHistory(
              (signal) => accounting.undo(record.batchId, dialog.data.approval, dialog.key, signal),
              (result) => {
                (onMoneyWrite ?? production?.onMoneyWrite)?.();
                setNeedsRefresh(true);
                setDialog({ kind: 'undone', result });
              },
            )
          }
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
