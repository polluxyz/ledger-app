/** 頂列顯示站名。手機登入後也在同一列提供作用中帳本與帳號選單。 */
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { ThemeToggle } from '../components/ThemeToggle';
import { useAuth } from '../features/auth/use-auth';
import { LedgerSwitcher } from '../features/ledgers/LedgerSwitcher';
import { useRightPanel } from './right-panel-context';
import { MobileMenu } from './MobileMenu';
import styles from './AppTopBar.module.css';

export function AppTopBar({ mobile, blocked }: { mobile: boolean; blocked: boolean }) {
  const { isAuthenticated } = useAuth();
  const { canReplaceForm } = useRightPanel();
  const location = useLocation();
  const navigate = useNavigate();

  // 有指定帳本的網址須同步更新，保留本頁的期間和篩選條件。
  function updateRouteLedger(id: string) {
    if (location.pathname !== '/stats' && location.pathname !== '/transactions') return;
    const search = new URLSearchParams(location.search);
    if (!search.has('ledger')) return;
    search.set('ledger', id);
    void navigate(
      { pathname: location.pathname, search: search.toString(), hash: location.hash },
      { replace: location.pathname === '/transactions' },
    );
  }

  if (isAuthenticated) {
    if (!mobile) return null;
    return (
      <header
        data-chrome=""
        data-touch-topbar=""
        className={`${styles.topbar} ${styles.signedIn}`}
        inert={blocked}
      >
        <h1 className={`${styles.title} ${styles.brandMark}`}>
          <BrandLogo />
          <span>記帳系統</span>
        </h1>
        <LedgerSwitcher
          placement="topbar"
          beforeChange={() => !blocked && canReplaceForm()}
          onChange={updateRouteLedger}
        />
        <MobileMenu key={location.pathname} avatar blocked={blocked} />
      </header>
    );
  }

  return (
    <header data-chrome="" className={`${styles.topbar} ${styles.guest}`}>
      <h1 className={styles.title}>
        <Link className={styles.brandMark} to="/">
          <BrandLogo />
          <span>記帳系統</span>
        </Link>
      </h1>
      <ThemeToggle />
    </header>
  );
}

/** 帳字方塊是站名旁的裝飾。 */
function BrandLogo() {
  return (
    <span className={styles.logo} aria-hidden="true">
      帳
    </span>
  );
}
