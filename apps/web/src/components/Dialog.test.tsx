import { StrictMode, useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { CategoryPicker } from '../features/transactions/CategoryPicker';
import { Dialog } from './Dialog';
import { DialogPauseContext } from './dialog-pause-context';
import { ConfirmDialog } from './ConfirmDialog';

/**
 * 共用彈窗外殼的測試。三件事是它存在的理由，因此各有獨立案例：
 * 掛載後真的呼叫 showModal()（否則沒有焦點鎖定與遮罩，只是一塊浮在頁面上的方框）、
 * Esc 與關閉鈕都會通知父層、以及**關閉時整個卸載**而不只是隱藏。
 */
describe('Dialog', () => {
  it('renders the title and children once open', () => {
    render(
      <Dialog open title="新增帳戶" onClose={vi.fn()}>
        <p>表單內容</p>
      </Dialog>,
    );

    expect(screen.getByRole('dialog', { name: '新增帳戶' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: '新增帳戶' })).toBeInTheDocument();
    expect(screen.getByText('表單內容')).toBeInTheDocument();
  });

  it('calls showModal so the browser provides focus trapping and the backdrop', () => {
    // jsdom 的 showModal / close 替身由 `src/test/setup.ts` 統一安裝；這裡再包一層
    // spy 只為了數呼叫次數，不改變行為。
    const showModal = vi.spyOn(HTMLDialogElement.prototype, 'showModal');

    render(
      <Dialog open title="新增帳戶" onClose={vi.fn()}>
        <p>表單內容</p>
      </Dialog>,
    );

    // 只加 open 屬性不會有遮罩與焦點鎖定，必須真的呼叫 showModal()。
    expect(showModal).toHaveBeenCalled();
  });

  it('notifies the parent when the close button is pressed', async () => {
    const onClose = vi.fn();
    const user = userEvent.setup();
    render(
      <Dialog open title="新增帳戶" onClose={onClose}>
        <p>表單內容</p>
      </Dialog>,
    );

    await user.click(screen.getByRole('button', { name: '關閉' }));

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('notifies the parent when the dialog closes on its own (Esc)', () => {
    const onClose = vi.fn();
    render(
      <Dialog open title="新增帳戶" onClose={onClose}>
        <p>表單內容</p>
      </Dialog>,
    );

    // jsdom 不會把 Esc 轉成 dialog 的關閉行為，因此直接送出 close 事件——
    // 驗的是「onClose 有接到 <dialog> 上」，那正是 Esc 最終會觸發的東西。
    const dialog = screen.getByRole<HTMLDialogElement>('dialog');
    dialog.close();
    fireEvent(dialog, new Event('close'));

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('renders nothing at all when closed', () => {
    render(
      <Dialog open={false} title="新增帳戶" onClose={vi.fn()}>
        <p>表單內容</p>
      </Dialog>,
    );

    // 「不在 DOM 裡」而不是「在 DOM 裡但隱藏」：下次開啟時內容必定是乾淨的。
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByText('表單內容')).not.toBeInTheDocument();
  });

  it('starts from a clean slate when reopened', async () => {
    const user = userEvent.setup();

    function Harness() {
      const [open, setOpen] = useState(true);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            開啟
          </button>
          <Dialog open={open} title="新增帳戶" onClose={() => setOpen(false)}>
            <input aria-label="名稱" />
          </Dialog>
        </>
      );
    }

    render(<Harness />);

    await user.type(screen.getByLabelText('名稱'), '打到一半');
    await user.click(screen.getByRole('button', { name: '關閉' }));
    await user.click(screen.getByRole('button', { name: '開啟' }));

    expect(screen.getByLabelText('名稱')).toHaveValue('');
  });

  it('暫停中掛載的 modal 不開啟，恢復後保留內容並開啟', () => {
    const onClose = vi.fn();
    const showModal = vi.spyOn(HTMLDialogElement.prototype, 'showModal');
    const frame = (paused: boolean) => (
      <StrictMode>
        <DialogPauseContext.Provider value={paused}>
          <Dialog open title="確認" onClose={onClose}>
            <button type="button">送出</button>
          </Dialog>
        </DialogPauseContext.Provider>
      </StrictMode>
    );
    const { rerender } = render(frame(true));
    expect(showModal).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    rerender(frame(false));
    expect(screen.getByRole('button', { name: '送出' })).toBeEnabled();
    expect(showModal).toHaveBeenCalledTimes(1);
  });

  it('已重開的視窗忽略上一個原生 close 事件', () => {
    const onClose = vi.fn();
    render(
      <Dialog open title="確認" onClose={onClose}>
        內容
      </Dialog>,
    );
    const dialog = screen.getByRole<HTMLDialogElement>('dialog');
    dialog.close();
    dialog.showModal();
    fireEvent(dialog, new Event('close'));
    expect(onClose).not.toHaveBeenCalled();
  });

  it('同時恢復時先開父視窗，再開子視窗', () => {
    const frame = (paused: boolean) => (
      <DialogPauseContext.Provider value={paused}>
        <Dialog open title="父層" onClose={vi.fn()}>
          <Dialog open title="子層" onClose={vi.fn()}>
            內容
          </Dialog>
        </Dialog>
      </DialogPauseContext.Provider>
    );
    const show = vi.spyOn(HTMLDialogElement.prototype, 'showModal');
    const { rerender } = render(frame(false));
    rerender(frame(true));
    show.mockClear();
    rerender(frame(false));
    expect(
      show.mock.contexts.map((dialog) => (dialog as HTMLElement).getAttribute('aria-label')),
    ).toEqual(['父層', '子層']);
  });

  it('巢狀視窗按 Esc 只通知關閉子層一次', () => {
    const parent = vi.fn();
    const child = vi.fn();
    render(
      <Dialog open title="父層" onClose={parent}>
        <Dialog open title="子層" onClose={child}>
          內容
        </Dialog>
      </Dialog>,
    );
    const dialog = screen.getByRole<HTMLDialogElement>('dialog', { name: '子層' });
    dialog.close();
    fireEvent(dialog, new Event('close'));
    expect(child).toHaveBeenCalledTimes(1);
    expect(parent).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: '父層' })).toHaveAttribute('open');
  });

  it('確認視窗的取消只通知一次，不送出確認', async () => {
    const onCancel = vi.fn();
    const onConfirm = vi.fn();
    render(
      <ConfirmDialog
        open
        title="確認"
        message="繼續？"
        onCancel={onCancel}
        onConfirm={onConfirm}
      />,
    );
    await userEvent.setup().click(screen.getByRole('button', { name: '取消' }));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
  });
});

/**
 * 非 modal 的面板變體（phase-2h D8）。
 *
 * 它不經過 showModal()，所以原生 dialog 替 modal 做的事——Esc 關閉、焦點管理——
 * 要由元件自己做。這裡逐項釘住，並確認角色與名稱跟 modal 一樣（e2e 靠它定位）。
 */
describe('Dialog panel variant', () => {
  it('opens without showModal so the page behind stays usable', () => {
    const showModal = vi.spyOn(HTMLDialogElement.prototype, 'showModal');
    const show = vi.spyOn(HTMLDialogElement.prototype, 'show');

    render(
      <Dialog open variant="panel" title="編輯交易" onClose={vi.fn()}>
        <input aria-label="金額" />
      </Dialog>,
    );

    expect(show).toHaveBeenCalled();
    expect(showModal).not.toHaveBeenCalled();
  });

  it('keeps the dialog role and name so existing selectors still match', () => {
    render(
      <Dialog open variant="panel" title="編輯交易" onClose={vi.fn()}>
        <input aria-label="金額" />
      </Dialog>,
    );

    expect(screen.getByRole('dialog', { name: '編輯交易' })).toBeInTheDocument();
  });

  it('closes on Escape', async () => {
    const onClose = vi.fn();
    const user = userEvent.setup();
    render(
      <Dialog open variant="panel" title="編輯交易" onClose={onClose}>
        <input aria-label="金額" />
      </Dialog>,
    );

    await user.keyboard('{Escape}');

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it.each(['trigger', 'option'])(
    'closes only the category picker from its %s on the first Escape',
    async (target) => {
      const onClose = vi.fn();
      const user = userEvent.setup();
      render(
        <Dialog open variant="panel" title="編輯交易" onClose={onClose}>
          <CategoryPicker categories={[]} value="" onChange={vi.fn()} allowClear />
        </Dialog>,
      );
      const trigger = screen.getByRole('combobox', { name: '分類' });
      await user.click(trigger);
      if (target === 'option') screen.getByRole('option', { name: '不選' }).focus();

      await user.keyboard('{Escape}');
      expect(onClose).not.toHaveBeenCalled();
      expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
      expect(trigger).toHaveFocus();
      await user.keyboard('{Escape}');
      expect(onClose).toHaveBeenCalledTimes(1);
    },
  );

  it('moves focus to the first field and returns it to the trigger on close', async () => {
    const user = userEvent.setup();

    function Harness() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            建立帳本
          </button>
          <Dialog open={open} variant="panel" title="建立帳本" onClose={() => setOpen(false)}>
            <input aria-label="名稱" />
          </Dialog>
        </>
      );
    }

    render(<Harness />);
    const trigger = screen.getByRole('button', { name: '建立帳本' });

    await user.click(trigger);
    expect(screen.getByLabelText('名稱')).toHaveFocus();

    await user.keyboard('{Escape}');
    expect(trigger).toHaveFocus();
  });
});
