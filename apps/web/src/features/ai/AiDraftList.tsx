import { Fragment, useMemo, useState, type ReactNode } from 'react';
import { useQueries } from '@tanstack/react-query';
import { type Category, type CategoryType, type TransactionDraft } from '@ledger/shared';
import { Dialog } from '../../components/Dialog';
import { Button } from '../../components/Button';
import { formatMoney, TRANSACTION_TYPE_LABELS } from '../../lib/format';
import { apiRequest } from '../../lib/api-client';
import { useAccounts } from '../accounts/use-accounts';
import { categoriesKey } from '../categories/use-categories';
import { useLedgers } from '../ledgers/use-ledgers';
import { ArrowLeftRight } from 'lucide-react';
import { Icon } from '../../components/Icon';
import { AssistantCheck } from './AssistantCheck';
import { useAssistantEntrance } from './assistant-motion';
import {
  canConfirmDraft,
  draftFromEditFields,
  isDraftRetyping,
  missingDraftFields,
  type AiDraftItem,
  type AiMessage,
} from './ai-draft-item';
import styles from './AiDraftList.module.css';
import chat from './AssistantPanel.module.css';

type AccountField = 'accountId' | 'toAccountId';

export interface AssistantExtraTurn {
  id: number;
  text: string;
  render: () => ReactNode;
}

interface AiDraftListProps {
  items: AiDraftItem[];
  currentLedgerId: string;
  busyKeys?: ReadonlySet<string>;
  blockedReasons?: ReadonlyMap<string, string>;
  editingKey?: string | null;
  isConfirmingAll?: boolean;
  onConfirm: (item: AiDraftItem) => void;
  onDiscard: (key: string) => void;
  onSelect: (item: AiDraftItem) => void;
  onConfirmAll: () => void;
  onUpdateDraftAccount: (key: string, field: AccountField, accountId: string) => void;
  conversation?: {
    messages: AiMessage[];
    pendingMessage?: AiMessage;
    extraTurns?: readonly AssistantExtraTurn[];
    messageNotices?: ReadonlyMap<number, ReactNode>;
  };
  onSwitch?: (item: AiDraftItem) => void;
  onCancelRetype?: (key: string) => void;
  onFillRetype?: (key: string) => void;
}

function MessageBubble({ message }: { message: AiMessage }) {
  const reveal = useAssistantEntrance<HTMLParagraphElement>('message', `message:${message.id}`);
  return (
    <p ref={reveal} className={chat.mine}>
      {message.text}
    </p>
  );
}

function DraftCard({ item, children }: { item: AiDraftItem; children: ReactNode }) {
  const reveal = useAssistantEntrance<HTMLDivElement>('draft', `draft:${item.key}`);
  return (
    <div ref={reveal} className={chat.assist}>
      <Icon name="assistant" className={chat.bot} size={21} />
      {children}
    </div>
  );
}

/** 顯示草稿與重新檢整後保留的表單內容。確認條件仍依草稿狀態判斷。 */
export function AiDraftList({
  items,
  currentLedgerId,
  busyKeys = new Set<string>(),
  blockedReasons = new Map<string, string>(),
  editingKey = null,
  isConfirmingAll = false,
  onConfirm,
  onDiscard,
  onSelect,
  onConfirmAll,
  onUpdateDraftAccount,
  conversation,
  onSwitch,
  onCancelRetype,
  onFillRetype,
}: AiDraftListProps) {
  const accounts = useAccounts();
  const [selection, setSelection] = useState<{ key: string; field: AccountField } | null>(null);
  const ledgers = useLedgers(true);
  const categoryLookups = useMemo(
    () =>
      Array.from(
        new Map(
          items
            .map((item) => ({ key: item.key, draft: draftCardContent(item).draft }))
            .filter(
              ({ key, draft }) =>
                !blockedReasons.has(key) && draft.type !== 'TRANSFER' && draft.categoryId !== null,
            )
            .map(({ draft }) => {
              const type: CategoryType = draft.type === 'INCOME' ? 'INCOME' : 'EXPENSE';
              return [`${draft.ledgerId}:${type}`, { ledgerId: draft.ledgerId, type }];
            }),
        ).values(),
      ),
    [blockedReasons, items],
  );
  const categoryQueries = useQueries({
    queries: categoryLookups.map(({ ledgerId, type }) => ({
      queryKey: [...categoriesKey(ledgerId), type],
      queryFn: () => apiRequest<Category[]>(`/ledgers/${ledgerId}/categories?type=${type}`),
    })),
  });
  const categoriesByLedger = new Map(
    categoryLookups.map(({ ledgerId, type }, index) => [
      `${ledgerId}:${type}`,
      categoryQueries[index]?.data ?? [],
    ]),
  );
  const completeItems = items.filter(
    (item) => canConfirmDraft(item) && item.key !== editingKey && !blockedReasons.has(item.key),
  );
  const hasUnconfirmed = items.some(({ status }) => !status);

  const selectedItem = items.find((item) => item.key === selection?.key);
  const candidateAccounts = (draft: TransactionDraft, field: AccountField) => {
    const ids = field === 'accountId' ? draft.accountCandidateIds : draft.toAccountCandidateIds;
    return (accounts.data ?? []).filter((account) => ids.includes(account.id));
  };
  const selectionDisabled = (key: string) =>
    busyKeys.size > 0 ||
    isConfirmingAll ||
    editingKey === key ||
    blockedReasons.has(key) ||
    items.some((item) => item.key === key && (item.edit || isDraftRetyping(item)));
  const selectionTitle = (draft: TransactionDraft, field: AccountField) =>
    draft.type !== 'TRANSFER' ? '選擇帳戶' : field === 'accountId' ? '轉出帳戶' : '轉入帳戶';

  function renderItem(item: AiDraftItem) {
    const { key } = item;
    const { draft, note } = draftCardContent(item);
    const complete = canConfirmDraft(item);
    const blockedReason = blockedReasons.get(key);
    const busy = busyKeys.size > 0 || isConfirmingAll;
    const retyping = isDraftRetyping(item);
    const editing = editingKey === key;
    const actionDisabled = busy || editing || retyping || blockedReason !== undefined;
    const type = draft.type === 'INCOME' ? 'INCOME' : 'EXPENSE';
    const categoryName =
      draft.categoryId === null
        ? draft.newCategoryName === null
          ? null
          : `＋${draft.newCategoryName}`
        : (categoriesByLedger
            .get(`${draft.ledgerId}:${type}`)
            ?.find((category) => category.id === draft.categoryId)?.name ?? null);
    const hasProposedCategory = draft.categoryId === null && draft.newCategoryName !== null;
    const accountName =
      draft.accountId === null
        ? null
        : (accounts.data?.find((account) => account.id === draft.accountId)?.name ?? null);
    const toAccountName =
      draft.toAccountId === null
        ? null
        : (accounts.data?.find((account) => account.id === draft.toAccountId)?.name ?? null);
    const ledgerName = ledgers.data?.find((ledger) => ledger.id === draft.ledgerId)?.name;
    const title = draft.title ?? '名稱未提供';
    const retypeStatus = item.retype && (
      <div className={styles.retypeStatus}>
        <p className={retyping ? styles.blockedReason : styles.error} role="status">
          {retyping ? '處理中…' : item.retype.error}
        </p>
        {retyping ? (
          <Button type="button" variant="secondary" onClick={() => onCancelRetype?.(key)}>
            取消
          </Button>
        ) : (
          <Button
            type="button"
            variant="secondary"
            disabled={actionDisabled}
            onClick={() => onFillRetype?.(key)}
          >
            自行補齊
          </Button>
        )}
      </div>
    );
    const candidateButtons = (['accountId', 'toAccountId'] as const)
      .filter(
        (field) =>
          (field === 'accountId' || draft.type === 'TRANSFER') &&
          candidateAccounts(draft, field).length > 0,
      )
      .map((field) => (
        <Button
          key={field}
          type="button"
          variant="secondary"
          disabled={selectionDisabled(key)}
          onClick={() => setSelection({ key, field })}
        >
          {selectionTitle(draft, field)}
        </Button>
      ));

    if (conversation) {
      const missing = missingDraftFields({ ...item, draft });
      const inactive = item.status !== undefined;
      const heading =
        item.status === 'superseded'
          ? '原草稿已取代'
          : item.status === 'confirmed'
            ? '已確認入帳'
            : item.previousKey
              ? '已重新檢整'
              : '請核對交易草稿';
      const field = (label: string, value: ReactNode) =>
        value && (
          <div>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        );
      return (
        <Fragment key={key}>
          <DraftCard item={item}>
            <section className={chat.messageBody} aria-label={heading} tabIndex={-1} id={key}>
              <div className={chat.row}>
                {item.status === 'confirmed' && (
                  <AssistantCheck id={`confirmed:${key}`} animate={hasUnconfirmed} />
                )}
                <strong>{heading}</strong>
              </div>
              <div className={chat.card} data-inactive={inactive || undefined}>
                <div className={chat.spread}>
                  <div className={chat.row}>
                    <span className={chat.tag}>{TRANSACTION_TYPE_LABELS[draft.type]}</span>
                    {!inactive && (
                      <button
                        type="button"
                        className={chat.square}
                        disabled={actionDisabled}
                        aria-label="切換類型"
                        title="切換類型"
                        onClick={() => onSwitch?.(item)}
                      >
                        <ArrowLeftRight size={20} />
                      </button>
                    )}
                  </div>
                  {draft.amount !== null && (
                    <strong className={chat.price}>{formatMoney(draft.amount)}</strong>
                  )}
                </div>
                <strong className={chat.draftName}>{title}</strong>
                {draft.ledgerId !== currentLedgerId && <small>{ledgerName ?? '其他帳本'}</small>}
                {!inactive && (
                  <>
                    <dl className={chat.fields}>
                      {field('日期', draft.date)}
                      {draft.type === 'TRANSFER' ? (
                        <>
                          {field('轉出帳戶', accountName)}
                          {field('轉入帳戶', toAccountName)}
                        </>
                      ) : (
                        <>
                          {field(
                            '分類',
                            hasProposedCategory ? (
                              <span
                                role="note"
                                aria-label={`變更分類：${draft.newCategoryName}，確認時新增`}
                              >
                                {categoryName}
                              </span>
                            ) : (
                              categoryName
                            ),
                          )}
                          {field('帳戶', accountName)}
                        </>
                      )}
                      {note && field('備註', note)}
                    </dl>
                    {missing.length > 0 ? (
                      <p className={chat.needs}>
                        <b>待補</b> {missing.join('、')}
                      </p>
                    ) : (
                      item.needsReview && <p className={chat.needs}>請核對欄位後更新草稿。</p>
                    )}
                    {candidateButtons.length > 0 && (
                      <div className={chat.row}>{candidateButtons}</div>
                    )}
                    <div className={chat.draftActions}>
                      <Button
                        type="button"
                        variant="secondary"
                        disabled={actionDisabled}
                        aria-label={`${missing.length > 0 ? '補欄位' : '修改'}草稿：${title}`}
                        onClick={() => onSelect(item)}
                      >
                        {missing.length > 0 ? '補欄位' : '修改'}
                      </Button>
                      <Button
                        type="button"
                        disabled={!complete || actionDisabled}
                        aria-label={`確認入帳：${title}`}
                        onClick={() => onConfirm(item)}
                      >
                        確認入帳
                      </Button>
                    </div>
                    <button
                      type="button"
                      className={chat.remove}
                      aria-label={`移除草稿：${title}`}
                      title="移除草稿"
                      disabled={busy}
                      onClick={() => onDiscard(key)}
                    >
                      ×
                    </button>
                    {item.error && (
                      <p className={styles.error} role="status">
                        {item.error}
                      </p>
                    )}
                    {retypeStatus}
                    {blockedReason && <p className={styles.blockedReason}>{blockedReason}</p>}
                  </>
                )}
              </div>
            </section>
          </DraftCard>
          {item.replacementType && (
            <p className={chat.mine}>改為{TRANSACTION_TYPE_LABELS[item.replacementType]}</p>
          )}
        </Fragment>
      );
    }

    return (
      <li className={styles.item} key={key}>
        <button
          className={styles.draft}
          type="button"
          disabled={actionDisabled}
          onClick={() => onSelect(item)}
          aria-label={`編輯草稿：${title}`}
        >
          <span className={styles.firstLine}>
            <span className={styles.type}>{TRANSACTION_TYPE_LABELS[draft.type]}</span>
            <strong className={styles.title}>{title}</strong>
            {draft.amount === null ? (
              <span className={styles.missing}>金額未提供</span>
            ) : (
              <span className={styles.amount}>{formatMoney(draft.amount)}</span>
            )}
          </span>
          <span className={styles.metadata}>
            {draft.date === null ? (
              <span className={styles.missing}>日期未提供</span>
            ) : (
              <span className={styles.chip}>{draft.date}</span>
            )}
            {draft.type !== 'TRANSFER' &&
              (categoryName === null ? (
                <span className={styles.missing}>分類未提供</span>
              ) : (
                <span
                  className={`${styles.chip}${hasProposedCategory ? ` ${styles.proposedCategory}` : ''}`}
                  role={hasProposedCategory ? 'note' : undefined}
                  aria-label={
                    hasProposedCategory
                      ? `變更分類：${draft.newCategoryName}，確認時新增`
                      : undefined
                  }
                >
                  {categoryName}
                </span>
              ))}
            {draft.type === 'TRANSFER' ? (
              <span
                className={
                  accountName === null || toAccountName === null ? styles.missing : styles.chip
                }
              >
                {accountName ?? '轉出帳戶未提供'} → {toAccountName ?? '轉入帳戶未提供'}
              </span>
            ) : accountName === null ? (
              <span className={styles.missing}>帳戶未提供</span>
            ) : (
              <span className={styles.chip}>{accountName}</span>
            )}
            {draft.title === null && <span className={styles.missing}>名稱未提供</span>}
            {draft.type === 'TRANSFER' &&
              draft.accountId !== null &&
              draft.accountId === draft.toAccountId && (
                <span className={styles.missing}>帳戶需不同</span>
              )}
            {draft.ledgerId !== currentLedgerId && (
              <span className={styles.ledger}>{ledgerName ?? '其他帳本'}</span>
            )}
          </span>
        </button>
        <div className={styles.actions}>
          <button
            className={styles.iconButton}
            type="button"
            aria-label={`確認草稿：${title}`}
            disabled={!complete || actionDisabled}
            onClick={() => onConfirm(item)}
          >
            ✓
          </button>
          <button
            className={styles.iconButton}
            type="button"
            aria-label={`移除草稿：${title}`}
            disabled={busy}
            onClick={() => onDiscard(key)}
          >
            ×
          </button>
        </div>
        <div className={styles.candidates}>{candidateButtons}</div>
        {retypeStatus}
        {item.error && (
          <p className={styles.error} role="alert">
            {item.error}
          </p>
        )}
        {blockedReason !== undefined && <p className={styles.blockedReason}>{blockedReason}</p>}
      </li>
    );
  }

  const confirmAll = (isConfirmingAll || completeItems.length >= (conversation ? 2 : 1)) && (
    <Button
      type="button"
      variant="secondary"
      disabled={isConfirmingAll || busyKeys.size > 0}
      onClick={onConfirmAll}
    >
      {isConfirmingAll ? '確認中…' : '全部確認'}
    </Button>
  );

  return (
    <>
      {conversation ? (
        <>
          {[
            ...conversation.messages.map((message) => ({ kind: 'draft' as const, message })),
            ...(conversation.extraTurns ?? []).map((turn) => ({ kind: 'extra' as const, turn })),
            ...(conversation.pendingMessage?.text &&
            !conversation.messages.some(({ id }) => id === conversation.pendingMessage?.id) &&
            !(conversation.extraTurns ?? []).some(
              ({ id }) => id === conversation.pendingMessage?.id,
            )
              ? [{ kind: 'draft' as const, message: conversation.pendingMessage }]
              : []),
          ]
            .sort((left, right) => {
              const leftId = left.kind === 'draft' ? left.message.id : left.turn.id;
              const rightId = right.kind === 'draft' ? right.message.id : right.turn.id;
              return leftId - rightId;
            })
            .map((entry) =>
              entry.kind === 'extra' ? (
                <div
                  className={chat.turn}
                  key={`turn-${entry.turn.id}`}
                  data-turn-id={entry.turn.id}
                >
                  <MessageBubble message={{ id: entry.turn.id, text: entry.turn.text }} />
                  {entry.turn.render()}
                </div>
              ) : (
                <div className={chat.turn} key={entry.message.id}>
                  <MessageBubble message={entry.message} />
                  {conversation.messageNotices?.get(entry.message.id)}
                  {items.filter((item) => item.messageId === entry.message.id).map(renderItem)}
                </div>
              ),
            )}
          {items.filter((item) => item.messageId === undefined).map(renderItem)}
          {confirmAll && <div className={chat.bulk}>{confirmAll}</div>}
        </>
      ) : (
        <section className={styles.section} aria-labelledby="ai-draft-list-title">
          <div className={styles.heading}>
            <h2 id="ai-draft-list-title">草稿</h2>
            {confirmAll}
          </div>
          <ul className={styles.list}>{items.map(renderItem)}</ul>
        </section>
      )}
      {selection && selectedItem && (
        <Dialog
          open
          title={selectionTitle(selectedItem.draft, selection.field)}
          onClose={() => setSelection(null)}
        >
          <div className={styles.options}>
            {candidateAccounts(selectedItem.draft, selection.field).map((account) => (
              <Button
                key={account.id}
                type="button"
                variant="secondary"
                block
                disabled={
                  selectionDisabled(selectedItem.key) ||
                  (selectedItem.draft.type === 'TRANSFER' &&
                    account.id ===
                      (selection.field === 'accountId'
                        ? selectedItem.draft.toAccountId
                        : selectedItem.draft.accountId))
                }
                onClick={() => {
                  onUpdateDraftAccount(selectedItem.key, selection.field, account.id);
                  setSelection(null);
                }}
              >
                {account.name}
              </Button>
            ))}
          </div>
        </Dialog>
      )}
    </>
  );
}

function draftCardContent(item: AiDraftItem): Pick<AiDraftItem, 'draft' | 'note'> {
  if (!item.edit) return item;
  const { amount, title, date, accountId, toAccountId, categoryId, newCategoryName } =
    draftFromEditFields(item.draft, item.edit);
  return {
    draft: {
      ...item.draft,
      ...(item.previousKey && { amount, title, date, accountId, toAccountId }),
      categoryId,
      newCategoryName,
    },
    note: item.previousKey ? item.edit.note.trim() : item.note,
  };
}
