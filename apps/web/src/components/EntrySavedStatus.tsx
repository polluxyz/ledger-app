import styles from './EntrySavedStatus.module.css';

/** 手機連續記帳時，讓使用者確認上一筆已新增。 */
export function EntrySavedStatus() {
  return (
    <span role="status" className={styles.saved} data-entry-saved>
      已新增，可繼續記帳
    </span>
  );
}
