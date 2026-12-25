/** 混合附件、逐頁遮蔽及表格欄位的桌機操作。 */
import { useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import { FileUp } from 'lucide-react';
import { Dialog } from '../../components/Dialog';
import { importIntakeEvents } from './import-intake';
import { useImportReviewSession } from './import-review-context';
import { showAmount } from './review-amount';
import { columnFormId, worksheetDefaults } from './review-form-fields';
import { useReviewFormFields } from './use-review-form-fields';
import {
  COLUMN_LABELS,
  type ColumnFields,
  type ColumnPreview,
  type DocumentPreview,
  type ImportReviewService,
  type ReviewAction,
  type ReviewDocument,
} from './review-service';
import styles from './ImportReview.module.css';

interface DialogProps {
  busy: boolean;
  error: ReactNode;
  onClose: () => void;
}

export function UploadDialog({
  busy,
  error,
  ledgerName,
  replacementName,
  initialFiles,
  onClose,
  onSubmitFiles,
}: DialogProps & {
  ledgerName?: string;
  replacementName?: string;
  initialFiles?: File[];
  onSubmitFiles: (files: File[]) => void;
}) {
  const [files, setFiles] = useState<File[]>(initialFiles ?? []);
  function addFiles(added: File[]) {
    if (busy || !added.length) return;
    setFiles((previous) =>
      replacementName ? added.slice(0, 1) : [...new Set([...previous, ...added])],
    );
  }
  return (
    <div {...importIntakeEvents(addFiles)}>
      <Dialog
        open
        title={replacementName ? '補上原始文件' : '上傳交易附件'}
        className={styles.dialog}
        onClose={onClose}
      >
        <form
          className={styles.dialogBody}
          onSubmit={(event) => {
            event.preventDefault();
            if (!busy && files.length) onSubmitFiles(files);
          }}
        >
          <p className={styles.callout}>磁碟損壞可能使未確認進度遺失。請保留原始文件。</p>
          {replacementName && <p>請選擇 {replacementName} 的原始檔。</p>}
          {!ledgerName && <p>請使用虛構測試檔。</p>}
          <p>{ledgerName ? `目標帳本 · ${ledgerName}` : '測試帳本 · 日常帳本'}</p>
          <label className={styles.dropzone}>
            <FileUp size={25} aria-hidden="true" />
            <strong>選擇附件</strong>
            <small>可拖入 PDF、圖片、Excel、CSV、JSON，或貼上圖片。</small>
            <input
              type="file"
              multiple={!replacementName}
              disabled={busy}
              accept=".pdf,.png,.jpg,.jpeg,.webp,.csv,.xlsx,.json"
              aria-label="選擇附件"
              onChange={(event) => {
                addFiles(Array.from(event.currentTarget.files ?? []));
                event.currentTarget.value = '';
              }}
            />
          </label>
          {files.length > 0 && (
            <ul className={styles.attachments}>
              {files.map((file, index) => (
                <li key={index}>
                  <span>{file.name}</span>
                  <button
                    type="button"
                    disabled={busy}
                    aria-label={`移除 ${file.name}`}
                    onClick={() => setFiles(files.filter((_, position) => position !== index))}
                  >
                    移除
                  </button>
                </li>
              ))}
            </ul>
          )}
          {error}
          <div className={styles.dialogActions}>
            <button type="button" onClick={onClose}>
              取消
            </button>
            <button type="submit" className={styles.primary} disabled={busy || files.length === 0}>
              {replacementName ? '補上檔案' : '建立匯入批次'}
            </button>
          </div>
        </form>
      </Dialog>
    </div>
  );
}

type PreviewChange = Parameters<ImportReviewService['preview']>[2];

export function FilePreviewDialog({
  busy,
  error,
  onClose,
  doc,
  data,
  production = false,
  panel = false,
  onPage,
  onApply,
}: DialogProps & {
  production?: boolean;
  panel?: boolean;
  doc: ReviewDocument;
  data: DocumentPreview;
  onPage: (page: number, change?: PreviewChange) => void;
  onApply: (action: ReviewAction) => void;
}) {
  const session = useImportReviewSession();
  const dialog = session?.dialog;
  const setDialog = session?.setDialog;
  const closing =
    panel && dialog?.kind === 'preview' && dialog.data === data && Boolean(dialog.closeAfterSave);
  useLayoutEffect(() => {
    if (!panel || !setDialog) return;
    return () => {
      // 助手可能先於帳本的匯入狀態卸載。只清掉這份預覽的關閉要求。
      setDialog((current) =>
        current?.kind === 'preview' && current.doc === doc && current.closeAfterSave
          ? null
          : current,
      );
    };
  }, [doc, panel, setDialog]);
  const [consent, setConsent] = useState(false);
  const [accepted, setAccepted] = useState(false);
  const start = useRef<{ x: number; y: number } | null>(null);
  const ready = doc.state === 'ready';
  const disclosure = data.disclosure;
  const canConsent =
    data.allChecked && Boolean(disclosure) && (!production || data.canConsent === true);
  function point(event: PointerEvent<HTMLImageElement>) {
    const image = event.currentTarget;
    const rect = image.getBoundingClientRect();
    return {
      x: Math.max(
        0,
        Math.min(
          image.naturalWidth,
          Math.floor(((event.clientX - rect.left) * image.naturalWidth) / rect.width),
        ),
      ),
      y: Math.max(
        0,
        Math.min(
          image.naturalHeight,
          Math.floor(((event.clientY - rect.top) * image.naturalHeight) / rect.height),
        ),
      ),
    };
  }
  const preview = (
    <Dialog
      open
      title={consent ? '送出前確認' : '逐頁預覽'}
      className={styles.dialog}
      onClose={onClose}
    >
      <div className={styles.dialogBody}>
        {consent && disclosure ? (
          <>
            <p>
              <strong>{doc.name}</strong> · 已檢查 {data.pageCount} 頁
            </p>
            <dl className={styles.details}>
              <dt>接收方</dt>
              <dd>{disclosure.recipient}</dd>
              <dt>用途</dt>
              <dd>{disclosure.purpose}</dd>
              <dt>送出內容</dt>
              <dd>{disclosure.fields}</dd>
              <dt>保留期限</dt>
              <dd>{disclosure.retention}</dd>
            </dl>
            <p className={styles.callout}>
              人工檢查可能漏看個資。這份同意只適用於本次副本與送出計畫。送出後仍須另行確認入帳。
            </p>
            <label className={styles.checkLine}>
              <input
                type="checkbox"
                checked={accepted}
                disabled={busy}
                onChange={(event) => setAccepted(event.target.checked)}
              />
              同意送出這份遮蔽副本
            </label>
            {error}
            <div className={styles.dialogActions}>
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  onApply({
                    kind: 'decline',
                    documentId: doc.id,
                    revision: data.revision,
                  })
                }
              >
                先不要
              </button>
              <button
                type="button"
                className={styles.primary}
                disabled={busy || !accepted || !canConsent}
                onClick={() =>
                  onApply({
                    kind: 'consent',
                    documentId: doc.id,
                    revision: data.revision,
                    ...(production
                      ? {
                          reviewedPages: Array.from(
                            { length: data.pageCount },
                            (_, index) => index + 1,
                          ),
                        }
                      : {}),
                  })
                }
              >
                同意並送出
              </button>
            </div>
          </>
        ) : (
          <>
            <div className={styles.spread}>
              <button
                type="button"
                disabled={busy || data.page === 1}
                onClick={() => onPage(data.page - 1)}
              >
                上一頁
              </button>
              <strong>
                第 {data.sourcePage ?? data.page} 頁
                {data.sourcePage && data.sourcePage !== data.page
                  ? `（剩餘 ${data.page}／${data.pageCount} 頁）`
                  : `，共 ${data.pageCount} 頁`}
              </strong>
              <button
                type="button"
                disabled={busy || data.page === data.pageCount}
                onClick={() => onPage(data.page + 1)}
              >
                下一頁
              </button>
            </div>
            <div className={styles.paper}>
              <div className={styles.spread}>
                <strong>{doc.name}</strong>
                <small>預覽副本</small>
              </div>
              {data.image && (
                <img
                  className={styles.pageImage}
                  src={`data:image/png;base64,${data.image.pngBase64}`}
                  alt={data.image.alt}
                  draggable={false}
                  onPointerDown={(event) => {
                    if (busy || ready) return;
                    start.current = point(event);
                    event.currentTarget.setPointerCapture(event.pointerId);
                  }}
                  onPointerCancel={() => {
                    start.current = null;
                  }}
                  onPointerUp={(event) => {
                    const first = start.current;
                    start.current = null;
                    if (!first || busy || ready) return;
                    const last = point(event);
                    const left = Math.min(first.x, last.x);
                    const right = Math.max(first.x, last.x);
                    const top = Math.min(first.y, last.y);
                    const bottom = Math.max(first.y, last.y);
                    if (left < right && top < bottom)
                      onPage(data.page, {
                        kind: 'mask',
                        value: true,
                        revision: data.revision,
                        rectangle: { left, top, right, bottom },
                      });
                  }}
                />
              )}
              <p>
                <span className={styles.mask} data-masked={data.masked}>
                  {data.accountText}
                </span>
              </p>
              {data.lines.length > 0 && (
                <table className={styles.summaryTable} aria-label="目前頁面副本">
                  <thead>
                    <tr>
                      <th scope="col">日期</th>
                      <th scope="col">交易摘要</th>
                      <th scope="col">金額</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.lines.map((line, index) => (
                      <tr key={index}>
                        <td>{line.date}</td>
                        <td>{line.title}</td>
                        <td>{showAmount(line.amount)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
            {error}
            {!ready && (
              <>
                {data.image && <p>在圖片上拖曳，框選要遮蔽的位置。</p>}
                <div className={styles.spread}>
                  <label className={styles.checkLine}>
                    <input
                      type="checkbox"
                      checked={data.checked}
                      disabled={busy || (!production && !data.masked)}
                      onChange={(event) =>
                        onPage(data.page, {
                          kind: 'check',
                          value: event.target.checked,
                          revision: data.revision,
                        })
                      }
                    />
                    已檢查這一頁
                  </label>
                  {(!production || data.masked) && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        onPage(data.page, {
                          kind: 'mask',
                          value: !data.masked,
                          revision: data.revision,
                        })
                      }
                    >
                      {data.masked ? '復原遮蔽' : '遮蔽帳號'}
                    </button>
                  )}
                </div>
                <div className={styles.dialogActions}>
                  <button type="button" disabled={closing} onClick={onClose}>
                    {closing ? '儲存後關閉' : panel ? '完成檢查' : '稍後處理'}
                  </button>
                  {!panel && canConsent && (
                    <button
                      type="button"
                      className={styles.primary}
                      disabled={busy}
                      onClick={() => setConsent(true)}
                    >
                      送給 Claude 辨識
                    </button>
                  )}
                </div>
                {!panel && production && (!data.canConsent || !disclosure) && (
                  <p>目前未開放辨識。</p>
                )}
              </>
            )}
          </>
        )}
      </div>
    </Dialog>
  );
  if (!panel) return preview;
  return (
    <div
      ref={(frame) => {
        if (!frame) return;
        function cancel(event: Event) {
          // 原生 Esc 也要等儲存結果，避免瀏覽器先關閉視窗。
          event.preventDefault();
          onClose();
        }
        frame.addEventListener('cancel', cancel, true);
        return () => frame.removeEventListener('cancel', cancel, true);
      }}
    >
      {preview}
    </div>
  );
}

const COLUMN_NAMES = { ...COLUMN_LABELS, account: '帳戶欄', category: '分類欄' };
const COLUMN_KEYS = Object.keys(COLUMN_LABELS) as (keyof typeof COLUMN_LABELS)[];

export function ColumnsDialog({
  data,
  doc,
  production = false,
  panel = false,
  busy,
  error,
  onClose,
  onSuggest,
  onWorksheet,
  onApply,
}: DialogProps & {
  production?: boolean;
  panel?: boolean;
  data: ColumnPreview;
  doc: ReviewDocument;
  onSuggest: (revision: string) => void;
  onWorksheet: (worksheet: { sheet: string; headerRow: number }) => void;
  onApply: (action: ReviewAction) => void;
}) {
  const [fields, setFields] = useReviewFormFields<ColumnFields>(
    'columns',
    columnFormId(data),
    doc,
    () => data.fields,
  );
  const [accepted, setAccepted] = useState(false);
  const [showConsent, setShowConsent] = useState(false);
  const [{ sheet, headerRow }, setWorksheet] = useReviewFormFields('worksheet', '', doc, () =>
    worksheetDefaults(data),
  );
  const disclosure = data.disclosure;
  const canSuggest = production
    ? data.canSuggest === true && Boolean(disclosure)
    : data.canSuggest !== false;
  // 固定的借貸分欄沒有單一金額欄。沿用建議時由後端使用完整對應。
  const keepFixedMapping =
    data.suggested &&
    data.canSuggest === false &&
    (Object.keys(fields) as (keyof ColumnFields)[]).every(
      (key) => fields[key] === data.fields[key],
    );
  const keys: (keyof ColumnFields)[] = data.sampleHeaders
    ? [...COLUMN_KEYS, 'account', 'category']
    : COLUMN_KEYS;
  return (
    <Dialog open title="檢查表格欄位" className={styles.dialog} onClose={onClose}>
      <div className={styles.dialogBody}>
        <p>
          <strong>{doc.name}</strong>
        </p>
        <p>
          {panel
            ? '核對表頭與遮蔽樣本後，可直接指定欄位。'
            : production
              ? '可直接指定欄位。若需建議，請先核對表頭與遮蔽樣本。'
              : '可直接指定欄位，或讓離線替身依表頭與遮蔽樣本提供建議。'}
        </p>
        {data.sheets && (
          <div className={styles.formGrid}>
            <label>
              工作表
              <select
                value={sheet}
                disabled={busy}
                onChange={(event) => setWorksheet({ sheet: event.target.value })}
              >
                <option value="">請選擇</option>
                {data.sheets.map((name) => (
                  <option key={name}>{name}</option>
                ))}
              </select>
            </label>
            <label>
              表頭列
              <input
                type="number"
                min={1}
                max={2000}
                value={Number.isNaN(headerRow) ? '' : headerRow}
                disabled={busy}
                onChange={(event) => setWorksheet({ headerRow: event.target.valueAsNumber })}
              />
            </label>
            <button
              type="button"
              disabled={busy || !sheet || !headerRow}
              onClick={() => onWorksheet({ sheet, headerRow })}
            >
              讀取工作表
            </button>
          </div>
        )}
        <div className={styles.paper}>
          <h3>遮蔽樣本</h3>
          <table className={styles.summaryTable} aria-label="表頭與遮蔽樣本">
            <thead>
              <tr>
                {(data.sampleHeaders ?? data.columns).map((column) => (
                  <th scope="col" key={column}>
                    {column}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {data.sample.map((row, index) => (
                <tr key={index}>
                  {row.map((value, col) => (
                    <td key={col}>{value}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {data.suggested ? (
          <p role="status">已取得欄位建議</p>
        ) : panel ? null : !canSuggest || !data.columns.length ? (
          <p>目前可手動指定欄位。</p>
        ) : showConsent ? (
          <>
            <h3>送出前確認</h3>
            {production && disclosure && (
              <dl className={styles.details}>
                <dt>接收方</dt>
                <dd>{disclosure.recipient}</dd>
                <dt>用途</dt>
                <dd>{disclosure.purpose}</dd>
                <dt>送出內容</dt>
                <dd>{disclosure.fields}</dd>
                <dt>副本保留</dt>
                <dd>{disclosure.retention}</dd>
              </dl>
            )}
            <p className={styles.callout}>
              人工檢查可能漏看個資。這份同意只適用於本次副本與送出計畫。送出後仍須另行確認入帳。
            </p>
            <div className={styles.spread}>
              <label className={styles.checkLine}>
                <input
                  type="checkbox"
                  checked={accepted}
                  disabled={busy}
                  onChange={(event) => setAccepted(event.target.checked)}
                />
                同意送出表頭與遮蔽樣本
              </label>
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setAccepted(false);
                  setShowConsent(false);
                }}
              >
                先不要
              </button>
              <button
                type="button"
                disabled={busy || !accepted || !canSuggest || data.columns.length === 0}
                onClick={() => onSuggest(data.revision)}
              >
                同意並取得建議
              </button>
            </div>
          </>
        ) : (
          <button type="button" disabled={busy} onClick={() => setShowConsent(true)}>
            請 Claude 建議欄位
          </button>
        )}
        <div className={styles.formGrid}>
          {keys.map((key) => (
            <label key={key}>
              {COLUMN_NAMES[key]}
              <select
                value={fields[key] ?? ''}
                disabled={busy}
                onChange={(event) =>
                  setFields({
                    [key]: event.target.value || (data.fields[key] === undefined ? undefined : ''),
                  })
                }
              >
                <option value="">未指定</option>
                {data.columns.map((column) => (
                  <option key={column}>{column}</option>
                ))}
              </select>
            </label>
          ))}
        </div>
        {error}
        <div className={styles.dialogActions}>
          <button type="button" onClick={onClose}>
            稍後處理
          </button>
          <button
            type="button"
            className={styles.primary}
            disabled={busy || (!keepFixedMapping && (!fields.date || !fields.amount))}
            onClick={() =>
              onApply({ kind: 'applyColumns', documentId: doc.id, revision: data.revision, fields })
            }
          >
            套用欄位
          </button>
        </div>
      </div>
    </Dialog>
  );
}
