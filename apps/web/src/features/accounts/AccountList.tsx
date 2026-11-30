import { ACCOUNT_TYPES, type Account } from '@ledger/shared';
import { FormError } from '../../components/FormError';
import { Icon } from '../../components/Icon';
import { formatMoney } from '../../lib/format';
import { LineArt } from '../../components/LineArt';
import { accountTypeLabels, formatCardDay } from './account-type-labels';
import styles from './AccountList.module.css';

interface AccountListProps {
  accounts: Account[];
  isLoading: boolean;
  error: unknown;
  onEdit: (account: Account) => void;
  onRemove: (account: Account) => void;
}

interface AccountGroup {
  institution: string | null;
  accounts: Account[];
}

/** 依建立時間放入各組；未填機構的帳戶各自保持原順序。 */
function groupAccounts(accounts: Account[]): AccountGroup[] {
  const groups: AccountGroup[] = [];
  const byInstitution = new Map<string, AccountGroup>();
  for (const account of [...accounts].sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
    const institution = account.institution;
    const existing = institution === null ? undefined : byInstitution.get(institution);
    if (existing) {
      existing.accounts.push(account);
    } else {
      const group = { institution, accounts: [account] };
      groups.push(group);
      if (institution !== null) byInstitution.set(institution, group);
    }
  }
  return groups;
}

/** 帳戶頁分組呈現後端提供的資料，不計算小計。 */
export function AccountList({ accounts, isLoading, error, onEdit, onRemove }: AccountListProps) {
  if (isLoading) return <p className={styles.status}>載入中…</p>;
  if (error) return <FormError error={error} />;
  const visibleAccounts = accounts.filter(
    (account) => !account.isTemporary || account.hasTransactions,
  );

  if (visibleAccounts.length === 0) {
    return (
      <p className={styles.empty}>
        <LineArt subject="wallet" placement="empty" />
        還沒有任何帳戶。
        <strong className={styles.emptyHint}>至少保留一個帳戶才能記帳。</strong>
      </p>
    );
  }

  const temporary = visibleAccounts.filter((account) => account.isTemporary);
  const renderAccount = (account: Account) => (
    <AccountRow key={account.id} account={account} onEdit={onEdit} onRemove={onRemove} />
  );

  return (
    <div className={styles.cards}>
      {ACCOUNT_TYPES.map((type) => {
        const groups = groupAccounts(visibleAccounts.filter((account) => account.type === type));
        if (!groups.length) return null;
        const { label, icon } = accountTypeLabels[type];
        return (
          <section key={type} className={styles.section} aria-label={label}>
            <h3 className={styles.heading}>
              <Icon name={icon} size={20} />
              {label}
            </h3>
            <div className={`${styles.card} ${styles.groups}`}>
              {groups.map((group) => (
                <div
                  key={group.accounts[0]!.id}
                  className={group.institution !== null ? styles.institution : undefined}
                >
                  {group.institution !== null && (
                    <h4 className={styles.institutionHeading}>{group.institution}</h4>
                  )}
                  <ul className={styles.list}>{group.accounts.map(renderAccount)}</ul>
                </div>
              ))}
            </div>
          </section>
        );
      })}
      {temporary.length > 0 && (
        <ul className={styles.temporaryList}>{temporary.map(renderAccount)}</ul>
      )}
    </div>
  );
}

/** 單列只顯示目前餘額與適用於該種類的額外資料。 */
function AccountRow({
  account,
  onEdit,
  onRemove,
}: Pick<AccountListProps, 'onEdit' | 'onRemove'> & { account: Account }) {
  const name = account.isTemporary ? '臨時帳戶' : account.name;
  const dates = [
    account.creditCard?.statementDay != null
      ? `結帳日 ${formatCardDay(account.creditCard.statementDay)}`
      : null,
    account.creditCard?.paymentDueDay != null
      ? `繳款日 ${formatCardDay(account.creditCard.paymentDueDay)}`
      : null,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <li className={`${styles.item} ${account.isTemporary ? styles.temporaryItem : ''}`}>
      <div className={styles.details}>
        <span className={styles.name}>{name}</span>
        {account.type === 'BANK' && account.bankAccountLastDigits && (
          <span className={styles.meta}>末碼 {account.bankAccountLastDigits}</span>
        )}
        {account.type === 'CREDIT_CARD' && dates && <span className={styles.meta}>{dates}</span>}
      </div>
      <span
        className={`${styles.balance} ${account.balance < 0 ? styles.negative : ''}`}
        aria-label={`${name}餘額`}
      >
        {formatMoney(account.balance)}
      </span>
      {!account.isTemporary && (
        <div className={styles.actions}>
          <button
            type="button"
            className={styles.action}
            onClick={() => onEdit(account)}
            aria-label={`編輯${account.name}`}
            title={`編輯${account.name}`}
          >
            <Icon name="edit" />
          </button>
          <button
            type="button"
            className={`${styles.action} ${styles.remove}`}
            onClick={() => onRemove(account)}
            aria-label={`刪除${account.name}`}
            title={`刪除${account.name}`}
          >
            <Icon name="trash" />
          </button>
        </div>
      )}
    </li>
  );
}
