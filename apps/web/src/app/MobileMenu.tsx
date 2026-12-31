/** 手機的帳號與其他選單。原生對話框負責限制背景的觸控和焦點。 */
import {
  BookOpen,
  LayoutGrid,
  LogOut,
  Settings,
  Tags,
  UserRound,
  Users,
  Wallet,
  X,
} from 'lucide-react';
import { useCallback, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link, NavLink, useLocation } from 'react-router-dom';
import { useAuth } from '../features/auth/use-auth';
import { useCurrentUser } from '../features/auth/use-current-user';
import { SettingsDialog } from './SettingsDialog';
import { isMotionEnabled } from './use-motion';
import styles from './MobileMenu.module.css';

const tools = [
  { to: '/accounts', label: '帳戶', Icon: Wallet },
  { to: '/ledgers', label: '帳本', Icon: BookOpen },
  { to: '/categories', label: '分類', Icon: Tags },
  { to: '/counterparties', label: '對象', Icon: Users },
] as const;

interface MobileMenuProps {
  avatar?: boolean;
  blocked: boolean;
  symbol?: string;
}

export function MobileMenu({ avatar = false, blocked, symbol }: MobileMenuProps) {
  const { data: user } = useCurrentUser();
  const { logout } = useAuth();
  const { pathname } = useLocation();
  const [settings, setSettings] = useState(false);
  const [shown, setShown] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDialogElement>(null);
  const shade = useRef<HTMLDivElement>(null);
  const links = useRef<HTMLDivElement>(null);
  const closing = useRef(false);
  const running = useRef<Animation[]>([]);
  const scroll = useRef({ x: 0, y: 0 });
  const id = useId();
  const isChild = tools.some(({ to }) => pathname === to || pathname.startsWith(`${to}/`));
  const name = user?.name;
  const label = avatar ? (name ? `${name}的選單` : '帳號選單') : '其他';

  const anchor = useCallback(() => {
    const button = trigger.current;
    const dialog = popup.current;
    if (!button || !dialog) return;
    const bounds = button.getBoundingClientRect();
    if (avatar) {
      dialog.style.setProperty('--profile-top', `${bounds.bottom + 6}px`);
      return;
    }
    const navTop = button.closest('nav')?.getBoundingClientRect().top ?? bounds.top;
    const right = window.innerWidth - bounds.right;
    dialog.style.setProperty('--bar', `${window.innerHeight - navTop}px`);
    dialog.style.setProperty('--button-width', `${bounds.width}px`);
    dialog.style.setProperty('--anchor-right', `${right}px`);
    dialog.style.setProperty('--icon-center', `${right + bounds.width / 2}px`);
  }, [avatar]);

  useLayoutEffect(() => {
    const dialog = popup.current;
    return () => {
      closing.current = false;
      running.current.forEach((animation) => animation.cancel());
      if (dialog?.open) dialog.close();
    };
  }, []);

  useLayoutEffect(() => {
    if (!shown) return;
    window.addEventListener('resize', anchor);
    return () => window.removeEventListener('resize', anchor);
  }, [shown, anchor]);

  // 從靠近「其他」的選項開始展開。每個選項維持 245 毫秒，相隔 34 毫秒。
  function rise() {
    const button = trigger.current;
    const scrim = shade.current;
    if (!button || !links.current || !scrim?.animate || !isMotionEnabled()) return;
    const items = [...links.current.querySelectorAll('a')].reverse();
    const holder = button.getBoundingClientRect();
    const y = holder.top + holder.height / 2;
    const enter = items.map((node, index) => {
      const rect = node.getBoundingClientRect();
      const distance = Math.min(y - rect.bottom + rect.height / 2, window.innerHeight * 0.65);
      return node.animate(
        [
          {
            opacity: 0,
            transform: `translateY(${distance}px) scale(.58)`,
            easing: 'cubic-bezier(.18,.8,.28,1)',
          },
          {
            opacity: 1,
            transform: 'translateY(-3px) scale(1.015)',
            offset: 0.77,
            easing: 'ease-out',
          },
          { opacity: 1, transform: 'none' },
        ],
        {
          duration: 245,
          delay: index * 34,
          endDelay: (items.length - 1 - index) * 34,
          fill: 'both',
        },
      );
    });
    running.current = [
      ...enter,
      scrim.animate([{ opacity: 0 }, { opacity: 1 }], {
        duration: 210,
        endDelay: 137,
        easing: 'ease-out',
        fill: 'both',
      }),
    ];
  }

  function finish() {
    closing.current = false;
    popup.current?.close();
    running.current.forEach((animation) => animation.cancel());
    running.current = [];
    setShown(false);
    trigger.current?.focus({ preventScroll: true });
    const { x, y } = scroll.current;
    if (window.scrollX !== x || window.scrollY !== y) window.scrollTo(x, y);
  }

  function close() {
    const dialog = popup.current;
    if (!dialog?.open || closing.current) return;
    if (!running.current.length || !isMotionEnabled()) {
      finish();
      return;
    }
    // 快速關閉時，從動畫當下的位置倒放。
    closing.current = true;
    dialog.dataset.retract = '';
    const reverse = running.current.map((animation) => {
      animation.updatePlaybackRate(-1.65);
      animation.play();
      return animation.finished;
    });
    void Promise.allSettled(reverse).then(() => {
      if (closing.current) finish();
    });
  }

  function open() {
    const dialog = popup.current;
    if (!dialog || dialog.open || blocked) return;
    scroll.current = { x: window.scrollX, y: window.scrollY };
    delete dialog.dataset.retract;
    anchor();
    dialog.showModal();
    setShown(true);
    if (!avatar) rise();
  }

  return (
    <>
      <button
        ref={trigger}
        type="button"
        aria-controls={id}
        aria-haspopup="dialog"
        aria-expanded={shown}
        aria-label={label}
        className={avatar ? styles.avatar : styles.more}
        data-avatar={avatar ? '' : undefined}
        data-more-button={avatar ? undefined : ''}
        data-child={!avatar && isChild ? '' : undefined}
        onClick={open}
      >
        {avatar ? (
          <span aria-hidden="true">{name ? Array.from(name).at(-1) : <UserRound size={18} />}</span>
        ) : (
          <>
            <span className={symbol}>
              <LayoutGrid size={23} aria-hidden="true" />
              <X size={23} aria-hidden="true" />
            </span>
            其他
          </>
        )}
      </button>
      {createPortal(
        <>
          <dialog
            ref={popup}
            id={id}
            className={`${styles.popup} ${avatar ? styles.profile : styles.stack}`}
            data-mobile-popup={avatar ? 'profile' : 'more'}
            aria-label={avatar ? '帳號選單' : '其他'}
            onCancel={(event) => {
              event.preventDefault();
              close();
            }}
            onClick={(event) => {
              if (event.target === event.currentTarget) close();
            }}
          >
            {avatar ? (
              <div className={styles.personal}>
                <Link to="/profile" onClick={finish}>
                  <UserRound size={20} aria-hidden="true" />
                  個人資料
                </Link>
                <button
                  type="button"
                  aria-haspopup="dialog"
                  onClick={() => {
                    finish();
                    setSettings(true);
                  }}
                >
                  <Settings size={20} aria-hidden="true" />
                  設定
                </button>
                <button
                  type="button"
                  className={styles.signout}
                  onClick={() => {
                    finish();
                    logout();
                  }}
                >
                  <LogOut size={19} aria-hidden="true" />
                  登出
                </button>
              </div>
            ) : (
              <>
                <div ref={shade} className={styles.shade} aria-hidden="true" onClick={close} />
                <div ref={links} className={styles.tools}>
                  {tools.map(({ to, label, Icon }) => (
                    <NavLink
                      key={to}
                      to={to}
                      onClick={(event) => {
                        if (closing.current) event.preventDefault();
                        else finish();
                      }}
                    >
                      {label}
                      <span>
                        <Icon size={20} strokeWidth={1.85} aria-hidden="true" />
                      </span>
                    </NavLink>
                  ))}
                </div>
                <button
                  type="button"
                  className={styles.dismiss}
                  aria-label="關閉其他選單"
                  onClick={close}
                />
              </>
            )}
          </dialog>
          {avatar && (
            <SettingsDialog
              open={settings}
              onClose={() => {
                setSettings(false);
                trigger.current?.focus({ preventScroll: true });
              }}
            />
          )}
        </>,
        document.body,
      )}
    </>
  );
}
