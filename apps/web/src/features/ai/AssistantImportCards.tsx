/** 匯入卡與同意留在對話。逐頁遮蔽與欄位對應沿用完整視窗。 */
import { useLayoutEffect, useRef, type MouseEvent } from 'react';
import { FileText, Sparkles } from 'lucide-react';
import { Button } from '../../components/Button';
import { ColumnsDialog, FilePreviewDialog, UploadDialog } from '../import-review/DocumentDialogs';
import { checkedPagesLabel } from '../import-review/checked-pages';
import type { useImportReviewSession } from '../import-review/import-review-context';
import type { DocumentPreview, ReviewDocument } from '../import-review/review-service';
import styles from './AssistantPanel.module.css';

type Session = NonNullable<ReturnType<typeof useImportReviewSession>>;
type OpenDialog = (event: MouseEvent<HTMLButtonElement>, operation: () => void) => void;
const expiryDate = new Intl.DateTimeFormat('zh-TW', { dateStyle: 'medium' });
const attachmentStatus = {
  preview: '待檢查頁面',
  declined: '已取消外傳',
  columns: '待檢查欄位',
  queued: '排隊中',
  reading: '辨識中',
  paused: '已暫停',
  failed: '處理失敗',
  ready: '已完成',
} satisfies Record<ReviewDocument['state'], string>;

function failureMessage(document: ReviewDocument) {
  if (document.error === 'IMPORT_DOCUMENT_REQUIRED') return '原檔已無法使用，請補上原始文件。';
  if (document.error === 'IMPORT_DECODE_FAILED') return '無法讀取原始文件。';
  if (document.error === 'IMPORT_PROCESSING_FAILED') return '處理中斷。已完成的進度仍保留。';
  if (!document.error) return '';
  return document.contentVersion === undefined ? document.error : '處理中斷，請再試一次。';
}

export function AssistantImportCards({
  session,
  ledgerName,
  enabled,
  showResume,
  onResume,
  onReview,
}: {
  session: Session;
  ledgerName: string;
  enabled: boolean;
  showResume: boolean;
  onResume: () => void;
  onReview: (batchId: string) => void;
}) {
  const { busy, panel, dialog } = session;
  const { view, sentNames, resumable } = panel;
  const attachedDialog = dialog && 'panel' in dialog && dialog.panel ? dialog : null;
  const trigger = useRef<{ button: HTMLElement; card: HTMLElement | null } | null>(null);
  const summary = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (busy || attachedDialog || !trigger.current) return;
    const { button, card } = trigger.current;
    trigger.current = null;
    if (button.isConnected && !button.matches(':disabled')) button.focus();
    else if (card?.isConnected) card.focus();
    else summary.current?.focus();
  }, [busy, attachedDialog]);

  function open(event: MouseEvent<HTMLButtonElement>, operation: () => void) {
    const button = event.currentTarget;
    trigger.current = { button, card: button.closest('article') };
    operation();
  }

  function actOnDialog(operation: () => void) {
    if (session.isDialogCurrent(attachedDialog)) operation();
  }

  const disabled = !enabled || busy || panel.panelBlocked;
  const dialogError = session.error && (
    <p className={styles.notice} role="status">
      {session.error}
    </p>
  );
  const documents = view?.documents.filter(({ uploadRejected }) => !uploadRejected) ?? [];
  const rejected = view?.documents.filter(({ uploadRejected }) => uploadRejected) ?? [];
  const complete = documents.length > 0 && documents.every(({ state }) => state === 'ready');
  const canReview = view && (complete || view.batchTotals.drafts > 0);
  return (
    <>
      {showResume && (
        <section className={styles.card} aria-label="續辦匯入">
          {resumable.map((batch) => (
            <div className={styles.importResume} key={batch.id}>
              <div className={styles.spread}>
                <strong>{batch.title}</strong>
                {batch.expiryNotice && <span className={styles.tag}>{batch.expiryNotice}</span>}
              </div>
              {batch.nextDraftExpiryAt != null && (
                <small>最近到期 {expiryDate.format(batch.nextDraftExpiryAt)}</small>
              )}
              <p>
                {batch.pending} 筆草稿，{batch.matches} 筆待配對。
              </p>
              <Button
                type="button"
                variant="secondary"
                disabled={!enabled || busy}
                onClick={() => {
                  panel.resumePanel(batch.id);
                  onResume();
                }}
              >
                續辦 {batch.title}
              </Button>
            </div>
          ))}
        </section>
      )}
      {panel.resumeFailed && (
        <Button type="button" variant="secondary" onClick={() => panel.loadResumable(true)}>
          重試續辦清單
        </Button>
      )}
      {panel.panelRefresh && (
        <div>
          {panel.panelRefresh.source === 'poll' && (
            <p className={styles.notice} role="status">
              {panel.panelRefresh.error}
            </p>
          )}
          <Button
            type="button"
            variant="secondary"
            disabled={!enabled || busy}
            onClick={panel.retryProgress}
          >
            重新讀取
          </Button>
        </div>
      )}
      {sentNames.length > 0 && <p className={styles.mine}>{sentNames.join('、')}</p>}
      {view && (
        <div className={styles.assist}>
          <Sparkles size={20} className={styles.bot} aria-hidden="true" />
          <div className={styles.messageBody}>
            {canReview && (
              <article ref={summary} className={styles.card} tabIndex={-1}>
                <strong>{complete ? '辨識完成' : '待核對'}</strong>
                <p role="status">
                  {view.batchTotals.drafts} 筆草稿，{view.counts.match} 筆待配對。
                </p>
                <Button
                  type="button"
                  disabled={!enabled || busy}
                  onClick={() => onReview(view.batch.id)}
                >
                  開始核對
                </Button>
              </article>
            )}
            {!complete &&
              documents.map((doc) => (
                <AttachmentCard
                  key={doc.id}
                  doc={doc}
                  session={session}
                  disabled={disabled}
                  open={open}
                />
              ))}
            {rejected.map((doc) => (
              <article className={styles.card} key={doc.id}>
                <strong>{doc.name}</strong>
                <p role="status">{failureMessage(doc)}</p>
                <Button
                  type="button"
                  variant="secondary"
                  disabled={disabled}
                  onClick={() => panel.dismissRejected(doc.id)}
                >
                  移除 {doc.name}
                </Button>
              </article>
            ))}
          </div>
        </div>
      )}
      {attachedDialog && (
        <div
          onKeyDown={(event) => {
            if (event.key !== 'Escape' || event.defaultPrevented) return;
            // 避免原生 Esc 在寫入期間先關閉視窗。閒置時只關閉這層。
            event.preventDefault();
            event.stopPropagation();
            session.closeDialog();
          }}
        >
          {attachedDialog.kind === 'preview' && (
            <FilePreviewDialog
              production
              panel
              busy={disabled}
              error={dialogError}
              onClose={session.closeDialog}
              doc={attachedDialog.doc}
              data={attachedDialog.data}
              onPage={(page, change) =>
                actOnDialog(() => session.preview(attachedDialog.doc, page, change, true))
              }
              onApply={(action) =>
                actOnDialog(() => session.apply(action, true, attachedDialog.doc))
              }
            />
          )}
          {attachedDialog.kind === 'columns' && (
            <ColumnsDialog
              key={attachedDialog.data.revision}
              production
              panel
              busy={disabled}
              error={dialogError}
              onClose={session.closeDialog}
              doc={attachedDialog.doc}
              data={attachedDialog.data}
              onSuggest={(revision) =>
                actOnDialog(() => session.columns(attachedDialog.doc, revision, undefined, true))
              }
              onWorksheet={(sheet) =>
                actOnDialog(() => session.columns(attachedDialog.doc, undefined, sheet, true))
              }
              onApply={(action) =>
                actOnDialog(() => session.apply(action, true, attachedDialog.doc))
              }
            />
          )}
          {attachedDialog.kind === 'upload' && attachedDialog.document && (
            <UploadDialog
              busy={disabled}
              error={dialogError}
              onClose={session.closeDialog}
              ledgerName={ledgerName}
              replacementName={attachedDialog.document.name}
              onSubmitFiles={([file]) => {
                const { document } = attachedDialog;
                if (file && document) actOnDialog(() => panel.replacePanel(document, file));
              }}
            />
          )}
        </div>
      )}
    </>
  );
}

function AttachmentCard({
  doc,
  session,
  disabled,
  open,
}: {
  doc: ReviewDocument;
  session: Session;
  disabled: boolean;
  open: OpenDialog;
}) {
  const { panel } = session;
  const progress = panel.checks(doc.id);
  const latest = progress?.latest;
  const table = doc.state === 'columns';
  const preview = doc.state === 'preview' || doc.state === 'declined';
  const suggestion = panel.columnPreview?.doc.id === doc.id ? panel.columnPreview.data : null;
  const fileRequired = doc.error === 'IMPORT_DOCUMENT_REQUIRED';
  const submitted = panel.submittedCopy(doc.id);
  const awaitingProgress =
    doc.state === 'preview' && submitted && (session.busy || panel.panelRefresh);
  const paused =
    fileRequired ||
    (doc.state === 'preview' && !awaitingProgress && Boolean(doc.pagesDone || submitted));
  const reason =
    failureMessage(doc) || (paused && !fileRequired ? '請重新檢查剩餘頁，再同意外傳。' : '');
  const disclosure = table ? suggestion?.disclosure : latest?.disclosure;
  const canDisclose = Boolean(
    disclosure &&
    (table
      ? suggestion?.canSuggest && suggestion.columns.length
      : latest?.allChecked && latest.canConsent && submitted !== latest.revision),
  );
  const dialogOpen = session.dialog !== null;
  const revealing = panel.disclosureDoc === doc.id && canDisclose && !dialogOpen;
  const status = awaitingProgress
    ? '已送出'
    : paused
      ? '已暫停'
      : preview && latest?.allChecked && doc.state !== 'declined'
        ? latest.canConsent
          ? '待確認外傳'
          : '目前未開放外傳辨識'
        : attachmentStatus[doc.state];
  return (
    <article className={styles.card} tabIndex={-1}>
      <div className={styles.row}>
        <FileText size={18} aria-hidden="true" />
        <strong>{doc.name}</strong>
      </div>
      <p role="status">
        {status}
        {doc.pageCount > 0 &&
          (doc.state === 'queued' || doc.state === 'reading' || paused) &&
          ' · ' + (doc.pagesDone ?? 0) + '／' + doc.pageCount + ' 頁'}
      </p>
      {reason && <p className={styles.notice}>{reason}</p>}
      {!fileRequired && preview && <small>{checkedPagesLabel(progress)}</small>}
      <div className={styles.importActions}>
        {fileRequired ? (
          <Button
            type="button"
            variant="secondary"
            disabled={disabled}
            onClick={(event) =>
              open(event, () => session.setDialog({ kind: 'upload', document: doc, panel: true }))
            }
          >
            補上原始文件
          </Button>
        ) : table || preview ? (
          <>
            <Button
              type="button"
              variant="secondary"
              disabled={disabled}
              onClick={(event) =>
                open(event, () =>
                  table
                    ? session.columns(doc, undefined, undefined, true)
                    : session.preview(doc, 1, undefined, true),
                )
              }
            >
              {table ? '檢查欄位' : '檢查頁面'}
            </Button>
            {(!table || suggestion?.canSuggest) && (
              <Button
                type="button"
                variant={table || canDisclose ? 'secondary' : 'primary'}
                block={!table && !canDisclose}
                disabled={disabled || dialogOpen || !canDisclose}
                aria-expanded={revealing}
                onClick={() => panel.setDisclosureDoc(revealing ? null : doc.id)}
              >
                {table ? '查看欄位建議外傳說明' : '查看外傳說明'}
              </Button>
            )}
          </>
        ) : doc.state === 'failed' && doc.contentVersion !== undefined ? (
          <Button
            type="button"
            variant="secondary"
            disabled={disabled}
            onClick={() => panel.retryPanel(doc)}
          >
            重新準備文件
          </Button>
        ) : null}
      </div>
      {revealing && disclosure && (
        <Disclosure
          data={disclosure}
          table={table}
          disabled={disabled}
          onCancel={() => panel.setDisclosureDoc(null)}
          onConfirm={(event) => {
            if (table && suggestion)
              open(event, () => session.columns(doc, suggestion.revision, undefined, true));
            else if (latest)
              session.apply(
                {
                  kind: 'consent',
                  documentId: doc.id,
                  revision: latest.revision,
                  reviewedPages: Array.from({ length: latest.pageCount }, (_, page) => page + 1),
                },
                true,
                doc,
              );
          }}
          onDecline={
            preview && latest
              ? () =>
                  session.apply(
                    { kind: 'decline', documentId: doc.id, revision: latest.revision },
                    true,
                    doc,
                  )
              : undefined
          }
        />
      )}
    </article>
  );
}

function Disclosure({
  data,
  table,
  disabled,
  onConfirm,
  onCancel,
  onDecline,
}: {
  data: NonNullable<DocumentPreview['disclosure']>;
  table: boolean;
  disabled: boolean;
  onConfirm: (event: MouseEvent<HTMLButtonElement>) => void;
  onCancel: () => void;
  onDecline?: () => void;
}) {
  return (
    <section
      className={styles.importDisclosure}
      aria-label={table ? '欄位建議外傳說明' : '外傳說明'}
    >
      <dl>
        <dt>接收方</dt>
        <dd>{data.recipient}</dd>
        <dt>用途</dt>
        <dd>{data.purpose}</dd>
        <dt>送出內容</dt>
        <dd>{data.fields}</dd>
        <dt>保留期限</dt>
        <dd>{data.retention}</dd>
      </dl>
      {!table && <p>請檢查交易備註、頁首、頁尾、完整卡號、銀行帳號與非必要個資。</p>}
      <p>人工檢查可能漏看個資。這份同意只適用於本次副本與送出計畫。確認外傳後仍須另行確認入帳。</p>
      <div className={styles.importActions}>
        <Button type="button" variant="secondary" disabled={disabled} onClick={onCancel}>
          返回
        </Button>
        {onDecline && (
          <Button type="button" variant="secondary" disabled={disabled} onClick={onDecline}>
            暫不外傳
          </Button>
        )}
        <Button type="button" disabled={disabled} onClick={onConfirm}>
          {table ? '同意外傳並取得建議' : '同意外傳'}
        </Button>
      </div>
    </section>
  );
}
