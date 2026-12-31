import { useFloatingList } from '../../components/use-floating-list';
import { useId, useRef, useState, type KeyboardEvent } from 'react';
import type { Category } from '@ledger/shared';
import { ChevronDown } from 'lucide-react';
import { useMobileViewport } from '../../app/use-mobile-viewport';
import { CategoryIcon } from '../../components/CategoryIcon';
import { revealListOption } from '../../components/touch-popup-position';
import fieldStyles from '../../components/TextField.module.css';
import styles from './CategoryPicker.module.css';

interface CategoryPickerProps {
  categories: Category[];
  value: string;
  onChange: (categoryId: string) => void;
  allowClear?: boolean;
}

/** 分類選單用按鈕列出圖示與名稱，讓一般交易與借還共用同一套選擇方式。 */
export function CategoryPicker({
  categories,
  value,
  onChange,
  allowClear = false,
}: CategoryPickerProps) {
  const pickerId = useId();
  const mobile = useMobileViewport();
  const [isOpen, setIsOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const selectedCategory = categories.find((category) => category.id === value);

  const menuRef = useFloatingList<HTMLDivElement>(
    isOpen,
    categories.length + Number(allowClear),
    () => setIsOpen(false),
  );

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape' && isOpen) {
      event.stopPropagation();
      event.preventDefault();
      setIsOpen(false);
      triggerRef.current?.focus({ preventScroll: true });
    } else if (mobile && isOpen && ['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      const options = [
        ...(menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="option"]') ?? []),
      ];
      if (!options.length) return;
      event.preventDefault();
      const index = options.findIndex((option) => option === document.activeElement);
      const next =
        event.key === 'Home'
          ? 0
          : event.key === 'End'
            ? options.length - 1
            : event.key === 'ArrowDown'
              ? (index + 1) % options.length
              : (index <= 0 ? options.length : index) - 1;
      const option = options[next];
      if (option && menuRef.current) {
        option.focus({ preventScroll: true });
        revealListOption(menuRef.current, option);
      }
    } else if (mobile && !isOpen && ['ArrowDown', 'ArrowUp'].includes(event.key)) {
      event.preventDefault();
      setIsOpen(true);
    }
  }

  function selectCategory(categoryId: string) {
    onChange(categoryId);
    setIsOpen(false);
    triggerRef.current?.focus({ preventScroll: true });
  }

  return (
    <div
      className={`${fieldStyles.field} ${styles.categoryField}`}
      onKeyDown={handleKeyDown}
      onBlur={(event) => {
        if (mobile && event.relatedTarget && !event.currentTarget.contains(event.relatedTarget))
          setIsOpen(false);
      }}
    >
      <span className={fieldStyles.label}>分類</span>
      <button
        ref={triggerRef}
        type="button"
        role="combobox"
        className={`${fieldStyles.input} ${styles.categoryTrigger}`}
        aria-label="分類"
        aria-haspopup="listbox"
        aria-expanded={isOpen}
        aria-controls={isOpen ? pickerId : undefined}
        aria-valuetext={selectedCategory?.name ?? '請選擇分類'}
        onClick={() => setIsOpen((current) => !current)}
      >
        <CategoryIcon icon={selectedCategory?.icon} size={16} />
        <span className={styles.categoryValue}>{selectedCategory?.name ?? '請選擇分類'}</span>
        <ChevronDown aria-hidden="true" className={styles.categoryChevron} size={16} />
      </button>
      {isOpen && (
        <div
          ref={menuRef}
          id={pickerId}
          role="listbox"
          aria-label="分類"
          className={styles.categoryOptions}
        >
          {allowClear && (
            <button
              type="button"
              role="option"
              aria-selected={value === ''}
              className={styles.categoryOption}
              onClick={() => selectCategory('')}
            >
              <span className={styles.categoryValue}>不選</span>
            </button>
          )}
          {categories.map((category) => (
            <button
              key={category.id}
              type="button"
              role="option"
              aria-selected={category.id === value}
              className={styles.categoryOption}
              onClick={() => selectCategory(category.id)}
            >
              <CategoryIcon icon={category.icon} size={16} />
              <span className={styles.categoryValue}>{category.name}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
