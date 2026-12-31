import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import {
  formatInstitutionLabel,
  getInstitution,
  isInstitutionRequired,
  INSTITUTION_IDS,
  searchInstitutions,
  type AccountType,
  type Institution,
  type InstitutionId,
} from '@ledger/shared';
import { useMobileViewport } from '../../app/use-mobile-viewport';
import { useFloatingList } from '../../components/use-floating-list';
import { revealListOption } from '../../components/touch-popup-position';
import { Icon } from '../../components/Icon';
import fieldStyles from '../../components/TextField.module.css';
import styles from './InstitutionCombobox.module.css';

interface InstitutionComboboxProps {
  type: AccountType;
  value: InstitutionId | null;
  onChange: (value: InstitutionId | null) => void;
}

/** 機構只能選取目錄的代號；搜尋文字是暫時的，不會寫入帳戶（2s W346～W350）。 */
export function InstitutionCombobox({ type, value, onChange }: InstitutionComboboxProps) {
  const mobile = useMobileViewport();
  const inputId = useId();
  const listId = `${inputId}-list`;
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const selected = value === null ? null : getInstitution(value);
  const label = selected ? formatInstitutionLabel(selected) : '';
  const text = open ? (query ?? label) : label;
  const options = searchInstitutions(query ?? '', type);
  const active = open ? options[activeIndex] : undefined;
  const optionId = (id: string) => `${listId}-${id}`;
  const supportsPopover = !mobile && typeof HTMLElement.prototype.showPopover === 'function';

  const mobileListRef = useFloatingList<HTMLDivElement>(
    open,
    Math.max(1, options.length),
    closeList,
  );
  const visibleListRef = mobile ? mobileListRef : listRef;

  function closeList() {
    setOpen(false);
    setQuery(null);
    setActiveIndex(0);
  }

  function openList() {
    setOpen(true);
    setQuery(null);
    setActiveIndex(
      Math.max(
        0,
        options.findIndex((institution) => institution.id === value),
      ),
    );
  }

  function choose(institution: Institution) {
    // 只送出目錄中存在的代號，不將搜尋文字當成代號。
    const id = INSTITUTION_IDS.find((id) => id === institution.id);
    if (id) onChange(id);
    closeList();
  }

  // Popover（瀏覽器最上層的浮動框）不受原生 dialog 或右側欄的 overflow 裁切。
  // 用輸入框的位置與視窗剩餘高度限制清單，開啟時不改表單高度或捲動頁面。
  useLayoutEffect(() => {
    if (mobile || !open || !inputRef.current || !listRef.current) return;
    const input = inputRef.current;
    const list = listRef.current;
    const dialog = input.closest('dialog');
    function handleCancel(event: Event) {
      event.preventDefault();
      closeList();
    }
    dialog?.addEventListener('cancel', handleCancel);

    function position() {
      if (!supportsPopover) return;
      const rect = input.getBoundingClientRect();
      const gap = 4;
      const margin = 8;
      const below = window.innerHeight - rect.bottom - gap - margin;
      const above = rect.top - gap - margin;
      const showBelow = below >= 220 || below >= above;
      list.style.left = `${rect.left}px`;
      list.style.width = `${rect.width}px`;
      list.style.top = showBelow ? `${rect.bottom + gap}px` : 'auto';
      list.style.bottom = showBelow ? 'auto' : `${window.innerHeight - rect.top + gap}px`;
      list.style.setProperty('--available-height', `${Math.max(0, showBelow ? below : above)}px`);
    }

    if (supportsPopover) {
      position();
      list.showPopover();
    }
    window.addEventListener('resize', position);
    window.addEventListener('scroll', position, true);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(position);
    observer?.observe(input);
    return () => {
      dialog?.removeEventListener('cancel', handleCancel);
      window.removeEventListener('resize', position);
      window.removeEventListener('scroll', position, true);
      observer?.disconnect();
      if (supportsPopover && list.matches(':popover-open')) list.hidePopover();
    };
  }, [mobile, open, supportsPopover]);

  // 只捲動清單本身，不使用可能捲動外層表單或頁面的 scrollIntoView。
  useLayoutEffect(() => {
    if (!active || !visibleListRef.current) return;
    const list = visibleListRef.current;
    const row = document.getElementById(`${listId}-${active.id}`);
    if (!row) return;
    if (mobile) {
      revealListOption(list, row);
      return;
    }
    if (row.offsetTop < list.scrollTop) list.scrollTop = row.offsetTop;
    else if (row.offsetTop + row.offsetHeight > list.scrollTop + list.clientHeight)
      list.scrollTop = row.offsetTop + row.offsetHeight - list.clientHeight;
  }, [active, listId, mobile, visibleListRef]);

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape' && open) {
      // 同時阻止面板的 Esc 監聽和 modal 的原生 cancel；再按一次才關閉表單。
      event.preventDefault();
      event.stopPropagation();
      closeList();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!open) {
        openList();
        if (event.key === 'ArrowUp') setActiveIndex(Math.max(0, options.length - 1));
      } else if (options.length > 0) {
        const step = event.key === 'ArrowDown' ? 1 : -1;
        setActiveIndex((index) => (index + step + options.length) % options.length);
      }
    } else if (event.key === 'Enter' && open) {
      event.preventDefault();
      if (active) choose(active);
    }
  }

  return (
    <div className={fieldStyles.field}>
      <label className={fieldStyles.label} htmlFor={inputId}>
        機構
      </label>
      <div className={styles.control}>
        <input
          ref={inputRef}
          id={inputId}
          className={`${fieldStyles.input} ${styles.input}`}
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={open}
          aria-controls={open ? listId : undefined}
          aria-activedescendant={active ? optionId(active.id) : undefined}
          required={isInstitutionRequired(type)}
          aria-required={isInstitutionRequired(type) ? true : undefined}
          placeholder={isInstitutionRequired(type) ? '請選擇' : undefined}
          autoComplete="off"
          value={text}
          onFocus={(event) => {
            openList();
            event.currentTarget.select();
          }}
          onClick={(event) => {
            if (!open) {
              openList();
              event.currentTarget.select();
            }
          }}
          onChange={(event) => {
            setOpen(true);
            setQuery(event.target.value);
            setActiveIndex(0);
          }}
          onBlur={closeList}
          onKeyDown={handleKeyDown}
        />
        <button
          type="button"
          className={styles.clear}
          aria-label="清除機構"
          disabled={value === null && text === ''}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            onChange(null);
            closeList();
          }}
        >
          <Icon name="close" size={16} />
        </button>
        {open && (
          <div
            ref={visibleListRef}
            id={listId}
            className={styles.list}
            role="listbox"
            aria-label="機構選項"
            popover={supportsPopover ? 'manual' : undefined}
          >
            {options.length === 0 ? (
              <div className={styles.empty} role="status">
                沒有符合的機構
              </div>
            ) : (
              options.map((institution, index) => (
                <div
                  key={institution.id}
                  id={optionId(institution.id)}
                  role="option"
                  data-committed={institution.id === value}
                  data-active={activeIndex === index}
                  aria-selected={mobile ? institution.id === value : activeIndex === index}
                  className={styles.option}
                  onMouseDown={(event) => event.preventDefault()}
                  onMouseMove={() => setActiveIndex(index)}
                  onClick={() => choose(institution)}
                >
                  {formatInstitutionLabel(institution)}
                </div>
              ))
            )}
          </div>
        )}
      </div>
    </div>
  );
}
