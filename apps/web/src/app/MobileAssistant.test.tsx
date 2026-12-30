import type { LedgerSummary } from '@ledger/shared';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../App';
import { installFakeSpeechRecognition } from '../features/ai/test-support/fake-speech-recognition';
import {
  fictionalDraft,
  fictionalLedger as ledger,
  fictionalLedgerRead,
} from '../test/mobile-assistant-fixtures';

/** 從正式應用開啟助手，所有請求由記憶體中的虛構回應接手。 */
describe('手機共用助手', () => {
  let ledgers: LedgerSummary[];
  let ask: ReturnType<typeof vi.fn<(body: unknown) => unknown>>;
  let write: ReturnType<typeof vi.fn<(body: unknown) => unknown>>;

  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('ledger.accessToken', 'fictional-token');
    document.documentElement.dataset.motion = 'off';
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(max-width: 900px)',
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    ledgers = [ledger];
    ask = vi.fn<(body: unknown) => unknown>(() => ({ kind: 'UNCLEAR' }));
    write = vi.fn<(body: unknown) => unknown>();
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      const url = new URL(input, window.location.origin);
      const path = url.pathname.replace(/^\/api/, '');
      const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      let data = fictionalLedgerRead(path);
      if (path === '/ledgers') data = ledgers;
      else if (path === '/ai/assistant-turns') data = await ask(body);
      else if (path.endsWith('/transactions') && init?.method === 'POST') data = await write(body);
      return Response.json(data);
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    delete document.documentElement.dataset.motion;
    localStorage.clear();
  });

  it.each([
    ['/', '首頁'],
    ['/transactions', '交易'],
    ['/stats', '統計'],
    ['/accounts', '帳戶'],
  ])('在 %s 共用同一個入口，收起後仍在原頁', async (path, current) => {
    const user = userEvent.setup();
    window.history.replaceState({}, '', path);
    render(<App />);

    const navigation = screen.getByRole('navigation', { name: '手機導覽' });
    expect(Array.from(navigation.children, (item) => item.textContent)).toEqual([
      '首頁',
      '交易',
      'AI 記帳',
      '統計',
      '帳戶',
    ]);
    expect(within(navigation).getByRole('link', { name: current })).toHaveAttribute(
      'aria-current',
      'page',
    );
    const button = within(navigation).getByRole('button', { name: 'AI 記帳' });
    await user.click(button);
    const dialog = screen.getByRole('dialog', { name: 'AI 記帳助手' });
    expect(await within(dialog).findByText(ledger.name)).toBeVisible();
    await user.click(within(dialog).getByRole('button', { name: '收起對話' }));

    expect(screen.queryByRole('dialog', { name: 'AI 記帳助手' })).not.toBeInTheDocument();
    expect(window.location.pathname).toBe(path);
    expect(button).toHaveFocus();
    expect(ask).toHaveBeenCalledTimes(0);
  });

  it.each(['/transactions?view=debts', '/ledgers', '/profile'])('在 %s 維持原有導覽', (url) => {
    window.history.replaceState({}, '', url);
    render(<App />);

    expect(screen.queryByRole('navigation', { name: '手機導覽' })).not.toBeInTheDocument();
  });

  it('訪客看不到手機導覽', () => {
    localStorage.clear();
    window.history.replaceState({}, '', '/');
    render(<App />);
    expect(screen.queryByRole('navigation', { name: '手機導覽' })).not.toBeInTheDocument();
  });

  it('範例只填入，中文選字與連按只送出一次', async () => {
    const user = userEvent.setup();
    window.history.replaceState({}, '', '/accounts');
    render(<App />);
    await user.click(screen.getByRole('button', { name: 'AI 記帳' }));
    const dialog = within(screen.getByRole('dialog', { name: 'AI 記帳助手' }));
    const example = await dialog.findByRole('button', { name: '這個月花了多少？' });
    await user.click(example);
    const input = dialog.getByRole('textbox', { name: '記帳或查詢' });
    expect(input).toHaveValue('這個月花了多少？');
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    expect(ask).toHaveBeenCalledTimes(0);
    expect(write).toHaveBeenCalledTimes(0);
    expect(dialog.queryByRole('button', { name: /匯入|附件|續辦/ })).not.toBeInTheDocument();

    const submit = dialog.getByRole('button', { name: '送出' });
    await user.dblClick(submit);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(0);
  });

  it('沒有帳本時不提供送出', async () => {
    ledgers = [];
    window.history.replaceState({}, '', '/accounts');
    render(<App />);
    await userEvent.click(screen.getByRole('button', { name: 'AI 記帳' }));
    const dialog = within(screen.getByRole('dialog', { name: 'AI 記帳助手' }));
    expect(await dialog.findByText('請先選擇帳本')).toBeVisible();
    expect(dialog.queryByRole('button', { name: '送出' })).not.toBeInTheDocument();
    expect(ask).toHaveBeenCalledTimes(0);
  });

  it.each([
    ['檢視者', { ...ledger, role: 'VIEWER' }],
    ['封存帳本', { ...ledger, archivedAt: '2026-12-05T00:00:00.000Z' }],
  ] satisfies [string, LedgerSummary][])(
    '%s 可送出查詢，忽略跨帳本的記帳草稿',
    async (_label, readOnly) => {
      const otherLedger = { ...ledger, id: 'second-book', name: '其他帳本' };
      ledgers = [readOnly, otherLedger];
      ask.mockReturnValue({
        kind: 'DRAFTS',
        drafts: [{ ...fictionalDraft, ledgerId: otherLedger.id }],
        hasOtherRequest: false,
        skippedReadOnlyCount: 0,
      });
      const user = userEvent.setup();
      window.history.replaceState({}, '', '/accounts');
      render(<App />);
      await user.click(screen.getByRole('button', { name: 'AI 記帳' }));
      const dialog = within(screen.getByRole('dialog', { name: 'AI 記帳助手' }));
      await dialog.findByRole('textbox', { name: '查詢帳本' });
      expect(dialog.queryByRole('button', { name: /午餐|語音記帳|附件/ })).not.toBeInTheDocument();
      await user.click(dialog.getByRole('button', { name: '這個月花了多少？' }));
      await user.click(dialog.getByRole('button', { name: '送出' }));
      await dialog.findByText(readOnly.archivedAt ? /已封存/ : /只能檢視/);
      expect(ask).toHaveBeenCalledTimes(1);
      expect(dialog.queryByRole('button', { name: /^確認入帳/ })).not.toBeInTheDocument();
      expect(write).toHaveBeenCalledTimes(0);
    },
  );

  it('語音只填入文字，取消後不採用晚到結果', async () => {
    const speech = installFakeSpeechRecognition({ global: 'SpeechRecognition' });
    const user = userEvent.setup();
    try {
      window.history.replaceState({}, '', '/accounts');
      render(<App />);
      await user.click(screen.getByRole('button', { name: 'AI 記帳' }));
      const dialog = within(screen.getByRole('dialog', { name: 'AI 記帳助手' }));
      await user.click(await dialog.findByRole('button', { name: '開始語音記帳' }));
      const canceled = speech.latest();
      await user.click(dialog.getByRole('button', { name: '取消語音' }));
      act(() => canceled.emitResult('晚到的語音', { isFinal: true }));
      expect(dialog.getByRole('textbox')).toHaveValue('');
      await user.click(dialog.getByRole('button', { name: '開始語音記帳' }));
      const current = speech.latest();
      act(() => {
        current.emitStart();
        current.emitAudioStart();
        current.emitResult('午餐 145 現金', { isFinal: true });
      });
      expect(dialog.getByRole('textbox')).toHaveValue('午餐 145 現金');
      expect(dialog.getByRole('textbox')).toHaveFocus();
      expect(ask).toHaveBeenCalledTimes(0);
      await user.click(dialog.getByRole('button', { name: '送出' }));
      expect(ask).toHaveBeenCalledTimes(1);
    } finally {
      speech.uninstall();
    }
  });

  it('取消後可手動重送，新對話先確認是否放棄草稿', async () => {
    const user = userEvent.setup();
    let finish!: (response: unknown) => void;
    const pending = new Promise((resolve) => {
      finish = resolve;
    });
    const drafts = {
      kind: 'DRAFTS',
      drafts: [fictionalDraft],
      hasOtherRequest: false,
      skippedReadOnlyCount: 0,
    };
    ask.mockReturnValueOnce(pending).mockReturnValueOnce(drafts);
    window.history.replaceState({}, '', '/accounts');
    render(<App />);
    await user.click(screen.getByRole('button', { name: 'AI 記帳' }));
    const dialog = within(screen.getByRole('dialog', { name: 'AI 記帳助手' }));
    await user.type(await dialog.findByRole('textbox'), '午餐 145{Enter}');
    await user.click(dialog.getByRole('button', { name: '取消' }));
    await act(() => {
      finish(drafts);
      return pending;
    });
    expect(ask).toHaveBeenCalledTimes(1);
    expect(dialog.queryByRole('button', { name: /^確認入帳/ })).not.toBeInTheDocument();

    await user.click(dialog.getByRole('button', { name: '送出' }));
    const confirm = await dialog.findByRole('button', { name: '確認入帳：午餐' });
    expect(confirm).toBeEnabled();
    expect(ask).toHaveBeenCalledTimes(2);
    await user.click(dialog.getByRole('button', { name: '新對話' }));
    let discard = within(screen.getByRole('dialog', { name: '放棄未完成的內容？' }));
    await user.click(discard.getByRole('button', { name: '繼續編輯' }));
    expect(confirm).toBeInTheDocument();
    await user.click(dialog.getByRole('button', { name: '新對話' }));
    discard = within(screen.getByRole('dialog', { name: '放棄未完成的內容？' }));
    await user.click(discard.getByRole('button', { name: /^放棄$/ }));
    expect(dialog.queryByRole('button', { name: '確認入帳：午餐' })).not.toBeInTheDocument();
    expect(write).toHaveBeenCalledTimes(0);
  });

  it('切換帳本會清除查詢、忽略晚到的草稿，送出改用新帳本', async () => {
    const user = userEvent.setup();
    const other = { ...ledger, id: 'second-book', name: '旅行帳本' };
    ledgers = [ledger, other];
    const query = {
      kind: 'QUERY',
      ledgerId: ledger.id,
      from: '2026-12-01',
      to: '2026-12-31',
      perspective: 'LEDGER',
      categoryIds: [],
      includeUncategorized: false,
    };
    let finish!: (response: unknown) => void;
    ask.mockReturnValueOnce(query).mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    window.history.replaceState({}, '', '/transactions');
    render(<App />);

    await user.click(screen.getByRole('button', { name: 'AI 記帳' }));
    const dialog = within(screen.getByRole('dialog', { name: 'AI 記帳助手' }));
    const input = await dialog.findByRole('textbox', { name: '記帳或查詢' });
    await user.type(input, '上本帳本的查詢{Enter}');
    await waitFor(() => expect(dialog.getByText('這段期間沒有紀錄')).toBeVisible());
    await user.type(input, '尚未完成的請求{Enter}');
    expect(ask.mock.calls[1]?.[0]).toMatchObject({ previousQuery: { ledgerId: ledger.id } });
    await user.click(dialog.getByRole('button', { name: '收起對話' }));
    const switcher = await screen.findByRole('group', { name: '作用中帳本' });
    await user.click(within(switcher).getByRole('button'));
    await user.click(within(switcher).getByRole('option', { name: /旅行帳本/ }));
    act(() =>
      finish({
        kind: 'DRAFTS',
        drafts: [fictionalDraft],
        hasOtherRequest: false,
        skippedReadOnlyCount: 0,
      }),
    );
    await user.click(screen.getByRole('button', { name: 'AI 記帳' }));
    expect(dialog.getByText(other.name)).toBeVisible();
    expect(dialog.queryByText('上本帳本的查詢')).not.toBeInTheDocument();
    expect(dialog.queryByRole('button', { name: /^確認入帳/ })).not.toBeInTheDocument();
    await user.type(dialog.getByRole('textbox'), '新帳本的查詢{Enter}');
    expect(ask.mock.calls[2]?.[0]).toMatchObject({ ledgerId: other.id });
    expect(ask.mock.calls[2]?.[0]).not.toHaveProperty('previousQuery');
    expect(write).toHaveBeenCalledTimes(0);
  });
});
