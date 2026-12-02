import { useState } from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getInstitution,
  searchInstitutions,
  type Institution,
  type InstitutionId,
} from '@ledger/shared';
import { Dialog } from '../../components/Dialog';
import { InstitutionCombobox } from './InstitutionCombobox';

vi.mock('@ledger/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@ledger/shared')>();
  return {
    ...actual,
    getInstitution: vi.fn(actual.getInstitution),
    searchInstitutions: vi.fn(actual.searchInstitutions),
  };
});

/** 模擬表單持有已選代號；查詢文字仍由選單管理。 */
function Field({ initial = null }: { initial?: InstitutionId | null }) {
  const [value, setValue] = useState<InstitutionId | null>(initial);
  return <InstitutionCombobox type="BANK" value={value} onChange={setValue} />;
}

/** SC-IP9：只測選單的鍵盤、無障礙狀態、模態彈窗 cancel 與停用項目。 */
describe('InstitutionCombobox', () => {
  afterEach(() => {
    vi.mocked(getInstitution).mockReset();
    vi.mocked(searchInstitutions).mockReset();
  });

  it('SC-IP9 moves active options with arrows and selects them with Enter', async () => {
    const user = userEvent.setup();
    render(<Field />);
    const input = screen.getByRole('combobox', { name: '機構' });
    expect(input).toHaveAttribute('aria-expanded', 'false');
    await user.type(input, '81');
    const list = screen.getByRole('listbox');
    const options = within(list).getAllByRole('option');
    expect(options.map((option) => option.textContent)).toEqual([
      '810 星展銀行',
      '812 台新銀行',
      '816 安泰銀行',
    ]);
    expect(input).toHaveAttribute('aria-expanded', 'true');
    expect(input).toHaveAttribute('aria-controls', list.id);
    expect(input).toHaveAttribute('aria-activedescendant', options[0]!.id);
    await user.keyboard('{ArrowDown}{ArrowDown}{ArrowUp}');
    expect(input).toHaveAttribute('aria-activedescendant', options[1]!.id);
    expect(options[1]).toHaveAttribute('aria-selected', 'true');
    await user.keyboard('{Enter}');
    expect(input).toHaveValue('812 台新銀行');
    expect(input).toHaveAttribute('aria-expanded', 'false');
    expect(input).toHaveFocus();
  });

  it.each(['台新', 'Richart', '８１２'])(
    'SC-IP9 searches by %s and accepts only listed options',
    async (query) => {
      const user = userEvent.setup();
      render(<Field />);
      const input = screen.getByRole('combobox', { name: '機構' });
      await user.type(input, query);
      await user.click(screen.getByRole('option', { name: '812 台新銀行' }));
      expect(input).toHaveValue('812 台新銀行');
    },
  );

  it('SC-IP9 keeps the existing selection active when opening the list', async () => {
    const user = userEvent.setup();
    render(<Field initial="taishin" />);
    const input = screen.getByRole('combobox', { name: '機構' });
    await user.click(input);
    expect(screen.getByRole('option', { name: '812 台新銀行' })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await user.keyboard('{Enter}');
    expect(input).toHaveValue('812 台新銀行');
  });

  it('SC-IP9 prevents form submission when no option matches Enter', async () => {
    const user = userEvent.setup();
    const submit = vi.fn((event: React.FormEvent) => event.preventDefault());
    render(
      <form onSubmit={submit}>
        <Field />
        <button type="submit">儲存</button>
      </form>,
    );
    const input = screen.getByRole('combobox', { name: '機構' });
    await user.type(input, '未知機構');
    await user.keyboard('{Enter}');
    expect(submit).not.toHaveBeenCalled();
    expect(screen.getByText('沒有符合的機構')).toBeInTheDocument();
    expect(input).not.toHaveAttribute('aria-activedescendant');
    await user.tab();
    expect(input).toHaveValue('');
  });

  it('SC-IP9 stops the native modal cancel only while the list is open', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(
      <Dialog open title="編輯" onClose={onClose}>
        <Field />
      </Dialog>,
    );
    const input = screen.getByRole('combobox', { name: '機構' });
    await user.click(input);
    const dialog = screen.getByRole('dialog');
    expect(fireEvent(dialog, new Event('cancel', { cancelable: true }))).toBe(false);
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(fireEvent(dialog, new Event('cancel', { cancelable: true }))).toBe(true);
  });

  it('SC-IP9 displays the existing retired institution but excludes it from options', async () => {
    const actual = await vi.importActual<typeof import('@ledger/shared')>('@ledger/shared');
    const catalog: readonly Institution[] = actual.INSTITUTIONS.map((entry) =>
      entry.id === 'skbank' ? { ...entry, retired: true } : entry,
    );
    vi.mocked(getInstitution).mockImplementation((id) => actual.getInstitution(id, catalog));
    vi.mocked(searchInstitutions).mockImplementation((query, type) =>
      actual.searchInstitutions(query, type, catalog),
    );
    const user = userEvent.setup();
    render(<Field initial="skbank" />);
    const input = screen.getByRole('combobox', { name: '機構' });
    expect(input).toHaveValue('103 新光銀行');
    await user.click(input);
    expect(screen.queryByRole('option', { name: '103 新光銀行' })).not.toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(input).toHaveValue('103 新光銀行');
  });
});
