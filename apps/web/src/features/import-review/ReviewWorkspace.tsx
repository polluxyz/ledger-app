/** 桌機審核清單、來源文件及逐列核對。 */
import { useEffect, useRef, useState } from 'react';
import { FileText, ScanLine, Tags } from 'lucide-react';
import { Dialog } from '../../components/Dialog';
import { ReceiptReview } from './ReceiptReview';
import { showAmount } from './review-amount';
import { draftDefaults } from './review-form-fields';
import {
  REVIEW_FILTERS,
  REVIEW_TYPE_LABELS,
  type ReceiptSource,
  type ReviewAction,
  type ReviewDocument,
  type ReviewDraft,
  type ReviewFilter,
  type ReviewScope,
  type ReviewTransferCandidate,
  type ReviewView,
} from './review-service';
import styles from './ImportReview.module.css';

const FILTERS = Object.keys(REVIEW_FILTERS) as ReviewFilter[];
const DOCUMENT_LABELS: Record<ReviewDocument['state'], string> = {
  preview: '待逐頁預覽',
  declined: '未同意送出',
  columns: '待檢查欄位',
  ready: '待核對',
  failed: '讀取失敗',
  paused: '已暫停',
  queued: '排隊中',
  reading: '辨識中',
};

interface WorkspaceProps {
  view: ReviewView;
  panel?: boolean;
  expanded?: boolean;
  ledgerName?: string;
  busy: boolean;
  inspected: ReviewDraft | undefined;
  onScope: (scope: ReviewScope) => void;
  onAction: (action: ReviewAction) => void;
  onInspect: (id: string | null) => void;
  onDocument: (doc: ReviewDocument) => void;
  onExclusion: (doc: ReviewDocument) => void;
  onRetry?: (doc: ReviewDocument) => void;
  onReplace?: (doc: ReviewDocument) => void;
  onMatching: () => void;
  onEdit: (row: ReviewDraft) => void;
  onCorrectReceipt: (draftId: string, item: ReceiptSource) => void;
  onSummary: () => void;
}

export function ReviewWorkspace(props: WorkspaceProps) {
  const { view, busy, inspected, onInspect, onMatching, onSummary } = props;
  const { batch, batchTotals, selection } = view;
  const onlyDraft =
    props.panel && batchTotals.drafts === 1
      ? (view.rows.find(({ draftId }) => draftId) ??
        (view.rows.length === 1 ? view.rows[0] : undefined))
      : undefined;
  const row = inspected ?? onlyDraft;
  const heading = useRef<HTMLHeadingElement>(null);
  const Heading = props.ledgerName ? 'h2' : 'h1';
  useEffect(() => {
    if (!props.panel) heading.current?.focus();
  }, [batch.id, props.panel]);
  return (
    <>
      <div className={styles.content}>
        <div className={styles.spread}>
          <div>
            <Heading className={styles.title} tabIndex={-1} ref={heading}>
              {batch.title}
            </Heading>
            <p className={styles.muted}>
              {props.ledgerName ?? '日常帳本'} · {view.documents.length} 份來源文件
              {batch.expiryNotice && ` · ${batch.expiryNotice}`}
            </p>
          </div>
          <button type="button" onClick={onMatching} disabled={busy || !view.canMatch}>
            <Tags aria-hidden="true" size={16} /> 集中配對
          </button>
        </div>
        <dl className={styles.stats} aria-label="全批摘要">
          <div>
            <dt>來源列</dt>
            <dd>{batchTotals.sourceRows} 筆</dd>
          </div>
          <div>
            <dt>交易草稿</dt>
            <dd>{batchTotals.drafts} 筆</dd>
          </div>
          <div>
            <dt>已入帳</dt>
            <dd>{batchTotals.booked} 筆</dd>
          </div>
        </dl>
        <div className={styles.workspace}>
          {(!onlyDraft || props.expanded) && (
            <div hidden={Boolean(props.panel && inspected)}>
              <DraftList {...props} />
            </div>
          )}
          {row && (
            <DraftInspection
              key={row.id}
              row={row}
              panel={props.panel}
              version={view.version}
              document={view.documents.find((doc) => doc.id === row.documentId)}
              busy={busy}
              onClose={props.panel ? undefined : () => onInspect(null)}
              onEdit={props.onEdit}
              onCorrectReceipt={props.onCorrectReceipt}
              onAction={props.onAction}
              onAllDocuments={
                view.scope.documentId
                  ? () => props.onScope({ filter: 'all', documentId: '', page: 1 })
                  : undefined
              }
              documents={view.documents}
            />
          )}
          {(!row || onlyDraft) && <SourceDocuments {...props} />}
        </div>
      </div>
      <section className={styles.footer} aria-label="本次選取">
        <div className={styles.footerInner}>
          <div className={styles.selection} aria-live="polite">
            <strong>
              已選 {selection.selected} 筆 · 留待續辦 {selection.remaining} 筆
            </strong>
            <span>預計入帳 {selection.expected} 筆</span>
            <span>僅連結 {selection.links} 筆</span>
            {selection.notices.map((notice, index) => (
              <p className={styles.warning} key={index}>
                {notice}
              </p>
            ))}
            {selection.totals.map(({ currency, income, expense, transfer }) => (
              <span className={styles.currencyLine} key={currency}>
                {currency} ·{' '}
                {(
                  [
                    ['收入', income],
                    ['支出', expense],
                    ['轉帳', transfer],
                  ] as const
                )
                  .filter(([, amount]) => String(amount.minor) !== '0')
                  .map(([name, amount]) => `${name} ${showAmount(amount)}`)
                  .join(' · ')}
              </span>
            ))}
          </div>
          <button
            type="button"
            className={styles.primary}
            disabled={busy || !selection.canSummarize}
            onClick={onSummary}
          >
            查看確認前摘要
          </button>
        </div>
      </section>
    </>
  );
}

function DraftList({
  view,
  busy,
  inspected,
  onScope,
  onAction,
  onInspect,
  panel,
  expanded,
}: WorkspaceProps) {
  const { scope, counts, documents } = view;
  const bulkRows = view.rows.filter((row) => row.selection === 'bulk');
  const visibleIds = new Set(view.rows.map(({ id }) => id));
  const checked = bulkRows.length > 0 && bulkRows.every((row) => row.selected);
  const compact = Boolean(panel && !expanded);
  return (
    <section className={styles.card} aria-label="交易草稿">
      <div className={styles.cardHeader}>
        <div className={styles.spread}>
          <h2>交易草稿</h2>
          <small>目前篩選 {counts[scope.filter]} 筆</small>
        </div>
        <div className={styles.filters} role="group" aria-label="依狀態篩選">
          {FILTERS.map((filter) => (
            <button
              type="button"
              key={filter}
              aria-pressed={scope.filter === filter}
              disabled={busy}
              onClick={() => onScope({ ...scope, filter, page: 1 })}
            >
              {REVIEW_FILTERS[filter]} <span className={styles.count}>{counts[filter]}</span>
            </button>
          ))}
        </div>
        <div className={styles.scope}>
          <label>
            來源
            <select
              aria-label="來源文件篩選"
              disabled={busy}
              value={scope.documentId}
              onChange={(event) => onScope({ ...scope, documentId: event.target.value, page: 1 })}
            >
              <option value="">全部文件</option>
              {documents
                .filter((doc) => doc.state === 'ready')
                .map((doc) => (
                  <option value={doc.id} key={doc.id}>
                    {doc.name}
                  </option>
                ))}
            </select>
          </label>
          <div className={styles.actions}>
            <button
              type="button"
              disabled={busy || view.bulkCount === 0}
              onClick={() => onAction({ kind: 'selectScope' })}
            >
              選取目前篩選的 {view.bulkCount} 筆可入帳草稿
            </button>
            {view.selection.selected > 0 && (
              <button
                type="button"
                disabled={busy}
                onClick={() => onAction({ kind: 'clearScope' })}
              >
                清除本次選取
              </button>
            )}
          </div>
        </div>
      </div>
      <table className={styles.table} data-compact={compact ? '' : undefined} aria-label="逐列草稿">
        <thead>
          <tr>
            <th scope="col" hidden={compact}>
              <input
                type="checkbox"
                aria-label="選取本頁可批次選取的草稿"
                checked={checked}
                ref={(node) => {
                  if (node) node.indeterminate = !checked && bulkRows.some((row) => row.selected);
                }}
                disabled={busy || bulkRows.length === 0}
                onChange={(event) =>
                  onAction({ kind: 'selectPage', selected: event.target.checked })
                }
              />
            </th>
            <th scope="col">{compact ? '名稱' : '摘要與來源'}</th>
            {compact && <th scope="col">日期</th>}
            <th scope="col">金額</th>
            <th scope="col" hidden={compact}>
              帳戶與分類
            </th>
            <th scope="col">狀態</th>
          </tr>
        </thead>
        <tbody>
          {view.rows.map((row) => (
            <tr
              key={row.id}
              data-review-row={row.id}
              data-inspected={inspected?.id === row.id}
              data-selected={row.selected ? '' : undefined}
            >
              <td hidden={compact}>
                {!(row.receipt && row.status === 'duplicate') &&
                  (row.transfer?.otherDraftId || !(row.transfer && row.groupMembers?.length)) && (
                    <input
                      type="checkbox"
                      aria-label={`選取 ${row.title || row.positions[0]}${row.canSelectGroup || row.transfer?.otherDraftId ? ' 所屬整組' : ''}`}
                      checked={row.selected}
                      disabled={
                        busy ||
                        row.selection === 'none' ||
                        (!!row.transfer?.otherDraftId &&
                          (!row.canSelectGroup ||
                            !row.groupMembers?.every(({ id }) => visibleIds.has(id))))
                      }
                      onChange={(event) =>
                        onAction({
                          kind: row.canSelectGroup ? 'selectGroup' : 'select',
                          id: row.id,
                          selected: event.target.checked,
                        })
                      }
                    />
                  )}
              </td>
              <td>
                <button
                  type="button"
                  className={styles.rowTitle}
                  aria-label={`核對 ${row.title || row.positions[0]}`}
                  aria-pressed={inspected?.id === row.id}
                  disabled={busy}
                  onClick={() => onInspect(row.id)}
                >
                  {row.title || <span className={styles.muted}>{row.positions[0]}</span>}
                </button>
                {!compact && (
                  <small>
                    {row.date || '日期待補'} ·{' '}
                    {documents.find((doc) => doc.id === row.documentId)?.name}
                  </small>
                )}
                {!compact && (row.title || row.positions.length > 1) && (
                  <small>{row.positions.slice(row.title ? 0 : 1).join('、')}</small>
                )}
              </td>
              {compact && <td>{row.date || '待補'}</td>}
              <td className={styles.number} data-direction={row.direction}>
                {showAmount(row.money)}
                {(row.type || !compact) && (
                  <small>{row.type ? REVIEW_TYPE_LABELS[row.type] : row.direction}</small>
                )}
              </td>
              <td hidden={compact}>
                {row.account || '帳戶待配對'}
                {row.type !== 'TRANSFER' && !row.transfer && (
                  <small>{row.category || '分類待配對'}</small>
                )}
              </td>
              <td>
                <span className={styles.status} data-status={row.status}>
                  {compact && row.status === 'missing'
                    ? (row.reasons[0] ?? REVIEW_FILTERS[row.status])
                    : REVIEW_FILTERS[row.status]}
                </span>
                {!compact && row.reasons.length > 0 && (
                  <small>{row.reasons.length} 項核對事項</small>
                )}
                {!compact && row.transfer?.otherDraftId && <small>整組一起入帳</small>}
                {!compact && !row.transfer?.otherDraftId && row.selection === 'explicit' && (
                  <small>只可逐筆選取</small>
                )}
              </td>
            </tr>
          ))}
          {view.rows.length === 0 && (
            <tr>
              <td colSpan={compact ? 4 : 5} className={styles.empty}>
                {view.batchTotals.drafts
                  ? '這個篩選目前沒有草稿。'
                  : '處理來源文件後，草稿會出現在這裡。'}
              </td>
            </tr>
          )}
        </tbody>
      </table>
      <div className={styles.pager}>
        <button
          type="button"
          disabled={busy || scope.page <= 1}
          onClick={() => onScope({ ...scope, page: scope.page - 1 })}
        >
          上一頁
        </button>
        <small>
          第 {scope.page} 頁，共 {view.pages} 頁
        </small>
        <button
          type="button"
          disabled={busy || scope.page >= view.pages}
          onClick={() => onScope({ ...scope, page: scope.page + 1 })}
        >
          下一頁
        </button>
      </div>
    </section>
  );
}

function SourceDocuments({
  panel,
  view,
  busy,
  onDocument,
  onExclusion,
  onScope,
  onRetry,
  onReplace,
}: WorkspaceProps) {
  return (
    <section className={styles.card} aria-label="來源文件">
      <div className={styles.cardHeader}>
        <h2>來源文件</h2>
        {!panel && <small>各份文件可分開處理。</small>}
      </div>
      <ul className={styles.documents}>
        {view.documents.map((doc) => (
          <li key={doc.id}>
            <FileText size={19} aria-hidden="true" className={styles.fileIcon} />
            <div>
              <strong>{doc.name}</strong>
              <small>{DOCUMENT_LABELS[doc.state]}</small>
              {doc.pageCount > 0 && (
                <small>
                  {doc.pagesDone === undefined ? '' : `已處理 ${doc.pagesDone} / `}
                  {doc.pageCount} 頁
                </small>
              )}
              {doc.error && (
                <p className={styles.warning}>
                  {doc.error === 'IMPORT_DOCUMENT_REQUIRED' ? '請補上原始文件。' : doc.error}
                </p>
              )}
              {doc.state === 'ready' && <small>{doc.draftCount} 筆草稿</small>}
              <div className={styles.actions}>
                {onReplace &&
                  doc.contentVersion !== undefined &&
                  doc.error === 'IMPORT_DOCUMENT_REQUIRED' && (
                    <button type="button" disabled={busy} onClick={() => onReplace(doc)}>
                      補上 {doc.name}
                    </button>
                  )}
                {onRetry &&
                  doc.contentVersion !== undefined &&
                  (doc.state === 'paused' || doc.state === 'failed') &&
                  doc.error !== 'IMPORT_DOCUMENT_REQUIRED' && (
                    <button type="button" disabled={busy} onClick={() => onRetry(doc)}>
                      重試 {doc.name}
                    </button>
                  )}
                {(['preview', 'declined', 'columns'] as ReviewDocument['state'][]).includes(
                  doc.state,
                ) && (
                  <button type="button" disabled={busy} onClick={() => onDocument(doc)}>
                    {doc.state === 'columns' ? '檢查欄位' : '預覽'} {doc.name}
                  </button>
                )}
                {doc.state === 'ready' && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => onScope({ ...view.scope, documentId: doc.id, page: 1 })}
                  >
                    查看來源草稿
                  </button>
                )}
                {doc.exclusion && (
                  <button type="button" disabled={busy} onClick={() => onExclusion(doc)}>
                    排除原因
                  </button>
                )}
              </div>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

function DraftInspection({
  row,
  panel,
  version,
  document,
  busy,
  onClose,
  onEdit,
  onCorrectReceipt,
  onAction,
  onAllDocuments,
  documents,
}: {
  row: ReviewDraft;
  panel?: boolean;
  version: string;
  document: ReviewDocument | undefined;
  busy: boolean;
  onClose?: () => void;
  onEdit: (row: ReviewDraft) => void;
  onCorrectReceipt: WorkspaceProps['onCorrectReceipt'];
  onAction: (action: ReviewAction) => void;
  onAllDocuments?: () => void;
  documents: ReviewDocument[];
}) {
  const duplicateReceipt = panel && row.receipt && row.status === 'duplicate';
  const [link, setLink] = useState<ReviewTransferCandidate | null>(null);
  const linkTrigger = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const focusedVersion = useRef<string>(undefined);
  useEffect(() => {
    if (focusedVersion.current && focusedVersion.current !== version) {
      focusedVersion.current = undefined;
      heading.current?.focus();
    }
  }, [version]);
  useEffect(() => {
    if (link || !linkTrigger.current) return;
    linkTrigger.current.focus();
    linkTrigger.current = null;
  }, [link]);
  const changeTransfer = (action: ReviewAction) => {
    focusedVersion.current = version;
    onAction(action);
  };
  const mutable = row.canEdit && row.status !== 'skipped';
  const candidates = row.transferCandidates ?? [];
  const canSkipInCandidates = mutable && candidates.some(({ kind }) => kind !== 'PAIR');
  const crossDocument = [...(row.groupMembers ?? []), ...candidates].some(
    ({ documentId }) => documentId && documentId !== row.documentId,
  );
  return (
    <section className={styles.card} aria-label="逐列核對">
      <div className={styles.cardHeader}>
        <div className={styles.spread}>
          <h2 tabIndex={-1} ref={heading}>
            <ScanLine size={17} aria-hidden="true" /> 逐列核對
          </h2>
          {onClose && (
            <button type="button" onClick={onClose}>
              返回來源文件
            </button>
          )}
        </div>
      </div>
      <div className={styles.inspection}>
        <span className={styles.status} data-status={row.status}>
          {REVIEW_FILTERS[row.status]}
        </span>
        <h3>{row.title || <span className={styles.muted}>{row.positions[0]}</span>}</h3>
        <dl className={styles.details}>
          {panel && (
            <>
              <dt>日期</dt>
              <dd>{row.date || '待補'}</dd>
            </>
          )}
          <dt>來源位置</dt>
          <dd>
            {row.positions.map((position) => (
              <div key={position}>{position}</div>
            ))}
          </dd>
          <dt>來源金額</dt>
          <dd>{showAmount(row.sourceMoney)}</dd>
          <dt>草稿金額</dt>
          <dd>{showAmount(row.money)}</dd>
          <dt>種類</dt>
          <dd>{row.type ? REVIEW_TYPE_LABELS[row.type] : row.direction}</dd>
          {row.type === 'REFUND' && !!row.refundReferences?.length && (
            <>
              <dt>原消費參考</dt>
              <dd>
                {row.refundReferences.map(({ id, extent, reference }) => (
                  <div key={id}>
                    {extent === 'FULL' ? '全額' : '部分'}
                    {reference ? ` · ${reference}` : ''}
                  </div>
                ))}
              </dd>
            </>
          )}
          <dt>帳戶</dt>
          <dd>{row.account || '待配對'}</dd>
          {row.type !== 'TRANSFER' && !row.transfer && (
            <>
              <dt>分類</dt>
              <dd>{row.category || '待配對'}</dd>
            </>
          )}
          {row.group && (
            <>
              <dt>組別</dt>
              <dd>{row.group}</dd>
            </>
          )}
          {row.duplicateReference && !candidates.length && (
            <>
              <dt>比對對象</dt>
              <dd>{row.duplicateReference}</dd>
            </>
          )}
        </dl>
        {row.transfer && (
          <section className={styles.callout} aria-label="已核對的轉帳">
            <strong>
              {row.transfer.kind === 'LINK'
                ? '已連結'
                : row.transfer.kind === 'PAIR'
                  ? '已配對'
                  : '已選另一個帳戶'}
            </strong>
            <div>
              {row.transfer.from || '待核對'} → {row.transfer.to || '待核對'}
            </div>
            {mutable && (
              <button
                type="button"
                disabled={busy}
                onClick={() => changeTransfer({ kind: 'unlinkTransfer', id: row.id })}
              >
                解除
              </button>
            )}
          </section>
        )}
        {!!row.groupMembers?.length && (
          <ul aria-label="整組成員" className={styles.transferList}>
            {row.groupMembers.map((member) => (
              <li key={member.id}>
                {member.title}
                {crossDocument &&
                  ` · ${documents.find(({ id }) => id === member.documentId)?.name ?? ''}`}
              </li>
            ))}
          </ul>
        )}
        {!!candidates.length && (
          <section className={styles.callout} aria-label="轉帳候選">
            <h4>轉帳候選</h4>
            <ul className={styles.transferList}>
              {candidates.map((candidate) => (
                <li key={candidate.id}>
                  <div>
                    {[
                      candidate.date.slice(0, 10),
                      candidate.title,
                      candidate.account,
                      showAmount(candidate.money),
                      candidate.dayGap !== null && `相差 ${candidate.dayGap} 天`,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </div>
                  {mutable && (
                    <div className={styles.actions}>
                      {candidate.kind === 'PAIR' && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            changeTransfer({
                              kind: 'pairTransfer',
                              id: row.id,
                              otherDraftId: candidate.id,
                            })
                          }
                        >
                          配對
                        </button>
                      )}
                      {candidate.canLink && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={(event) => {
                            linkTrigger.current = event.currentTarget;
                            setLink(candidate);
                          }}
                        >
                          連結
                        </button>
                      )}
                      {candidate.kind !== 'PAIR' && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            changeTransfer({
                              kind: 'skip',
                              id: row.id,
                              skipped: true,
                              ...(candidate.canSkipDuplicate && { existingId: candidate.id }),
                            })
                          }
                        >
                          略過
                        </button>
                      )}
                    </div>
                  )}
                </li>
              ))}
            </ul>
            {mutable && (
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  changeTransfer({
                    kind: 'edit',
                    id: row.id,
                    fields: { ...draftDefaults(row), keepDuplicate: true },
                  })
                }
              >
                不同筆
              </button>
            )}
          </section>
        )}
        {crossDocument && onAllDocuments && (
          <button type="button" disabled={busy} onClick={onAllDocuments}>
            顯示全部文件
          </button>
        )}
        {link && (
          <Dialog open title="確認連結" className={styles.dialog} onClose={() => setLink(null)}>
            <div className={styles.dialogBody}>
              <p>連結後，原批次無法撤銷這筆。</p>
              <div className={styles.dialogActions}>
                <button type="button" onClick={() => setLink(null)}>
                  取消
                </button>
                <button
                  type="button"
                  className={styles.primary}
                  onClick={() => {
                    const otherDraftId = row.transfer?.otherDraftId;
                    setLink(null);
                    changeTransfer(
                      otherDraftId
                        ? { kind: 'pairTransfer', id: row.id, otherDraftId, existingId: link.id }
                        : { kind: 'linkTransfer', id: row.id, existingId: link.id },
                    );
                  }}
                >
                  確認連結
                </button>
              </div>
            </div>
          </Dialog>
        )}
        {row.receipt && (
          <ReceiptReview
            receipt={row.receipt}
            version={version}
            draftId={row.draftId}
            document={document}
            documentName={document?.name}
            locked={row.status === 'booked' || row.status === 'undone' || row.status === 'skipped'}
            busy={busy}
            skipOnly={Boolean(duplicateReceipt)}
            onAction={onAction}
            onCorrect={onCorrectReceipt}
          />
        )}
        {row.reasons.length > 0 && (
          <ul className={styles.reasons}>
            {row.reasons.map((reason) => (
              <li key={reason}>{reason}</li>
            ))}
          </ul>
        )}
        <div className={styles.actions}>
          {panel && !duplicateReceipt && row.selection !== 'none' && !row.canSelectGroup && (
            <label>
              <input
                type="checkbox"
                aria-label={`選取 ${row.title || row.positions[0]}`}
                checked={row.selected}
                disabled={busy}
                onChange={(event) =>
                  onAction({ kind: 'select', id: row.id, selected: event.target.checked })
                }
              />
              選取這筆
            </label>
          )}
          {!duplicateReceipt && row.canSelectGroup && (
            <button
              type="button"
              disabled={busy}
              onClick={() => onAction({ kind: 'selectGroup', id: row.id, selected: !row.selected })}
            >
              {row.selected ? '取消整組選取' : row.transfer ? '選取整組一起入帳' : '明選可見整組'}
            </button>
          )}
          {row.canEdit && !row.receipt && (
            <button type="button" disabled={busy} onClick={() => onEdit(row)}>
              修正草稿
            </button>
          )}
          {!duplicateReceipt && row.canReviewIndividually && (
            <button
              type="button"
              disabled={busy}
              onClick={() => onAction({ kind: 'reviewIndividually', id: row.id })}
            >
              逐筆複核
            </button>
          )}
          {row.canSkip && !canSkipInCandidates && (
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                onAction({ kind: 'skip', id: row.id, skipped: row.status !== 'skipped' })
              }
            >
              {row.status === 'skipped' ? '復原略過' : '略過這筆'}
            </button>
          )}
        </div>
      </div>
    </section>
  );
}
