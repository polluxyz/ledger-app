/** 用虛構的匯入回應驗證面板的同意與請求隔離。 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { LedgerSummary } from '@ledger/shared';
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComponentProps } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PageToolbarSlotProvider } from '../../app/PageToolbarSlotProvider';
import { usePageToolbarSlot } from '../../app/PageToolbarSlotContext';
import { RightPanel } from '../../app/RightPanel';
import { RightPanelProvider } from '../../app/RightPanelProvider';
import { writeToken, clearToken } from '../../lib/token-storage';
import { useSessionState } from '../import-review/use-import-review-session-state';
import { ApiError } from '../../lib/api-client';
import { AuthContext } from '../auth/auth-context';
import { ImportReviewProvider } from '../import-review/ImportReviewProvider';
import { useImportReviewSession } from '../import-review/import-review-context';
import * as production from '../import-review/production-review-service';
import {
  INITIAL_SCOPE,
  type DocumentPreview,
  type ImportReviewService,
  type ReviewView,
  type ReviewDraft,
} from '../import-review/review-service';
import { importRequestTrace, writeFailures } from '../import-review/import-write-test-cases';
import { AiAssistant } from './AiAssistant';
import { AiSessionProvider } from './ai-session';
import { installFakeSpeechRecognition } from './test-support/fake-speech-recognition';

// 使用者資料與匯入無關。不替換時，失敗後的自動重試會混進請求紀錄。
vi.mock('../auth/use-current-user', () => ({
  useCurrentUser: () => ({ data: { id: 'fictional-user' } }),
}));

const ledger: LedgerSummary = {
  id: 'daily',
  name: '測試帳本',
  kind: 'PERSONAL',
  role: 'OWNER',
  currency: 'TWD',
  archivedAt: null,
  createdAt: '2026-12-23T00:00:00Z',
};
const batch = { id: 'example', title: '測試批次', pending: 0, expiryNotice: null };
const view: ReviewView = {
  batch,
  version: 'one',
  scope: INITIAL_SCOPE,
  pages: 1,
  rows: [],
  bulkCount: 0,
  canMatch: false,
  documents: [
    {
      id: 'doc',
      name: 'PDF 文件 1',
      state: 'preview',
      pageCount: 2,
      draftCount: 0,
      exclusion: null,
      error: null,
    },
  ],
  batchTotals: { sourceRows: 0, drafts: 0, booked: 0, undone: 0 },
  counts: {
    all: 0,
    ready: 0,
    missing: 0,
    duplicate: 0,
    match: 0,
    issue: 0,
    skipped: 0,
    booked: 0,
    undone: 0,
  },
  accounts: [],
  categories: [],
  selection: {
    selected: 0,
    remaining: 0,
    expected: 0,
    links: 0,
    totals: [],
    notices: [],
    canSummarize: false,
  },
};
const preview: DocumentPreview = {
  page: 1,
  pageCount: 2,
  revision: 'one',
  checked: false,
  allChecked: false,
  masked: false,
  accountText: '',
  lines: [],
  canConsent: true,
  disclosure: {
    recipient: 'Anthropic（Claude）',
    purpose: '產生草稿',
    fields: '這次送 2 頁，每次最多 4 頁',
    retention: '30 天',
  },
};

function Slot() {
  const { setElement } = usePageToolbarSlot();
  return <div ref={setElement} />;
}

function RejectImportSource() {
  const session = useImportReviewSession();
  return (
    <button type="button" onClick={() => session?.loseAccess(new ApiError(403, 'FORBIDDEN', ''))}>
      來源回覆失權
    </button>
  );
}

function setup(realUpload = false, withSourceFailure = false) {
  const probe = vi.spyOn(production, 'probeImport').mockResolvedValue('open');
  const real = production.createProductionReviewService(ledger.id);
  const review = vi.fn<ImportReviewService['review']>().mockResolvedValue(view);
  const service = {
    ...real,
    listPage: vi.fn().mockResolvedValue({ items: [], page: 1, total: 0, limit: 20 }),
    upload: vi.fn<ImportReviewService['upload']>(
      realUpload ? (...args) => real.upload(...args) : () => Promise.resolve(batch),
    ),
    review,
    resume: vi.fn((request: Parameters<ImportReviewService['review']>[0]) => review(request)),
    preview: vi.fn<ImportReviewService['preview']>().mockResolvedValue(preview),
    columns: vi.fn(),
    apply: vi.fn<ImportReviewService['apply']>().mockResolvedValue(view),
    history: vi.fn().mockResolvedValue({ items: [], page: 1, limit: 20, total: 0 }),
  };
  const queryClient = new QueryClient();
  function App({
    current = ledger,
    token = 'fictional-token',
    showAssistant = true,
  }: {
    current?: LedgerSummary;
    token?: string | null;
    showAssistant?: boolean;
  }) {
    const canImport = token && current.role !== 'VIEWER';
    return (
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <AuthContext.Provider
            value={{
              token,
              isAuthenticated: Boolean(token),
              login: vi.fn(),
              register: vi.fn(),
              logout: vi.fn(),
            }}
          >
            <AiSessionProvider>
              <ImportReviewProvider
                identity={canImport ? token : ''}
                ledgerId={current.id}
                createService={() => service}
                production
              >
                <RightPanelProvider>
                  <PageToolbarSlotProvider>
                    <Slot />
                    {withSourceFailure && <RejectImportSource />}
                    <RightPanel />
                    {showAssistant && (
                      <AiAssistant ledger={current} activeDraftKey={null} onSelect={() => {}} />
                    )}
                  </PageToolbarSlotProvider>
                </RightPanelProvider>
              </ImportReviewProvider>
            </AiSessionProvider>
          </AuthContext.Provider>
        </QueryClientProvider>
      </MemoryRouter>
    );
  }
  const result = render(<App />);
  return {
    service,
    real,
    probe,
    change: (props: ComponentProps<typeof App>) => result.rerender(<App {...props} />),
  };
}

const button = (name: string) => screen.getByRole('button', { name });
const textbox = () => screen.getByRole('textbox', { name: '記帳或查詢' });
const file = new File(['fictional'], '虛構帳單.pdf', { type: 'application/pdf' });

async function open() {
  const user = userEvent.setup();
  await user.click(button('AI 記帳'));
  await waitFor(() => expect(button('加入附件')).toBeEnabled());
  return user;
}

function attach() {
  fireEvent.drop(textbox(), { dataTransfer: { files: [file] } });
}

/** 同一面板內完成各步驟，並控制回應抵達的順序。 */
describe('助手附件', () => {
  afterEach(() => vi.restoreAllMocks());

  it('A7 超過 16 MiB 的圖片不交給讀檔或解碼', async () => {
    setup();
    const user = await open();
    const read = vi.spyOn(FileReader.prototype, 'readAsArrayBuffer');
    const readDataUrl = vi.spyOn(FileReader.prototype, 'readAsDataURL');
    const image = new File([new Uint8Array(16 * 1024 * 1024 + 1)], '過大.png');
    fireEvent.drop(textbox(), { dataTransfer: { files: [image] } });
    await user.click(button('預覽 過大.png'));
    expect(await screen.findByText('無法預覽')).toBeVisible();
    expect(read).not.toHaveBeenCalled();
    expect(readDataUrl).not.toHaveBeenCalled();
  });

  it('AP-18 開場按鈕聚焦、選檔與查紀錄，送出附件後離開開場', async () => {
    const { service, probe } = setup();
    const user = await open();
    const welcome = screen.getByRole('heading', { name: '你好，今天想記下什麼？' });
    expect(welcome).toBeVisible();
    await user.click(button('記一筆'));
    expect(textbox()).toHaveFocus();
    const picker = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    const choose = vi.spyOn(picker, 'click');
    await user.click(button('上傳收據或帳單'));
    expect(choose).toHaveBeenCalledTimes(1);
    await user.click(button('查看匯入紀錄'));
    expect(await screen.findByRole('region', { name: '匯入紀錄' })).toBeVisible();
    expect(service.history).toHaveBeenCalledTimes(1);
    await user.click(button('返回'));
    expect(button('查看匯入紀錄')).toHaveFocus();
    await user.click(button('關閉助手'));
    probe.mockResolvedValueOnce('not-open');
    await user.click(button('AI 記帳'));
    await waitFor(() => expect(button('上傳收據或帳單')).toBeDisabled());
    await user.click(button('關閉助手'));
    await user.click(button('AI 記帳'));
    await waitFor(() => expect(button('上傳收據或帳單')).toBeEnabled());
    attach();
    await user.click(button('送出'));
    await screen.findByRole('button', { name: '檢查頁面' });
    expect(screen.queryByRole('button', { name: '記一筆' })).toBeNull();
    expect(welcome).not.toBeInTheDocument();
  });

  it('AP-16 附件卡預覽圖片、PDF、CSV 和 JSON，Excel 只顯示大小', async () => {
    const { service } = setup();
    const user = await open();
    const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:fictional-preview');
    const releaseUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const script = '<script>alert(1)</script>';
    const png =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lE8AAAAASUVORK5CYII=';
    const image = new File([Uint8Array.from(atob(png), (char) => char.charCodeAt(0))], '縮圖.png', {
      type: 'image/png',
    });
    const pdf = new File(['%PDF-1.7'], '帳單.pdf', { type: 'application/pdf' });
    const csv = new File([`標題,金額\n"${script}",120\n${'繼續,10\n'.repeat(32)}`], '截段.csv');
    const json = new File([JSON.stringify({ note: script })], '資料.json');
    const excel = new File(['1234'], '說明.xlsx');
    const broken = new File(['broken'], '壞檔.pdf');
    fireEvent.drop(textbox(), { dataTransfer: { files: [image, pdf, csv, json, excel, broken] } });
    expect(screen.queryByRole('button', { name: '預覽 說明.xlsx' })).toBeNull();
    expect(screen.getByText('Excel · 4 位元組')).toBeVisible();
    await user.click(button('預覽 縮圖.png'));
    const displayedImage = await screen.findByRole('img', { name: image.name });
    expect(displayedImage.getAttribute('src')).toMatch(/^data:image\/png;base64,/);
    await user.keyboard('{Escape}');
    expect(button('預覽 縮圖.png')).toHaveFocus();
    await user.click(button('預覽 帳單.pdf'));
    const iframe = await screen.findByTitle('PDF 預覽 · 帳單.pdf');
    expect(iframe).toHaveAttribute('src', 'blob:fictional-preview');
    expect(createUrl).toHaveBeenCalledTimes(1);
    await user.click(button('關閉'));
    expect(releaseUrl).toHaveBeenCalledExactlyOnceWith('blob:fictional-preview');
    await user.click(button('預覽 截段.csv'));
    const table = await screen.findByRole('table', { name: 'CSV 預覽' });
    expect(within(table).getAllByRole('row')).toHaveLength(8);
    expect(within(table).getByText(script)).toBeVisible();
    expect(table.querySelector('script')).toBeNull();
    await user.keyboard('{Escape}');
    await user.click(button('預覽 資料.json'));
    const jsonDialog = screen.getByRole('dialog', { name: '資料.json' });
    expect(await within(jsonDialog).findByText(JSON.stringify({ note: script }))).toBeVisible();
    expect(jsonDialog.querySelector('script')).toBeNull();
    await user.keyboard('{Escape}');
    await user.click(button('預覽 壞檔.pdf'));
    expect(await screen.findByText('無法預覽')).toBeVisible();
    await user.keyboard('{Escape}');
    await user.click(button('移除 壞檔.pdf'));
    expect(screen.queryByText('壞檔.pdf')).toBeNull();
    expect(service.upload).not.toHaveBeenCalled();
    expect(service.preview).not.toHaveBeenCalled();
    expect(service.apply).not.toHaveBeenCalled();
  });

  it('A7 縮圖與原圖共用一次讀取，同一時間只解碼一張', async () => {
    setup();
    const user = await open();
    const read = vi.spyOn(FileReader.prototype, 'readAsArrayBuffer');
    const decoder = deferred<void>();
    const decode = vi.fn().mockReturnValueOnce(decoder.promise).mockResolvedValue(undefined);
    const ImageElement = window.Image;
    vi.stubGlobal('Image', function () {
      return Object.assign(new ImageElement(), { decode });
    });
    const png =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lE8AAAAASUVORK5CYII=';
    const bytes = Uint8Array.from(atob(png), (char) => char.charCodeAt(0));
    const files = ['一.png', '二.png'].map((name) => new File([bytes], name));
    try {
      fireEvent.drop(textbox(), { dataTransfer: { files } });
      await waitFor(() => expect(decode).toHaveBeenCalledTimes(1));
      expect(read).toHaveBeenCalledTimes(1);
      await user.click(button('預覽 一.png'));
      expect(read).toHaveBeenCalledTimes(1);
      await act(async () => {
        decoder.resolve(undefined);
        await decoder.promise;
      });
      expect(await screen.findByRole('img', { name: '一.png' })).toBeVisible();
      await waitFor(() => expect(decode).toHaveBeenCalledTimes(2));
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('複查 7：關閉面板會中斷解碼並保留檔案，重開後再讀', async () => {
    setup();
    const user = await open();
    const hold = deferred<void>();
    const release = vi.fn();
    const decode = vi.fn().mockReturnValueOnce(hold.promise).mockResolvedValue(undefined);
    const ImageElement = window.Image;
    vi.stubGlobal('Image', function () {
      const element = new ImageElement();
      return Object.assign(element, { decode, removeAttribute: release });
    });
    const png =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lE8AAAAASUVORK5CYII=';
    const bytes = Uint8Array.from(atob(png), (char) => char.charCodeAt(0));
    const files = ['關閉前一.png', '關閉前二.png'].map((name) => new File([bytes], name));
    try {
      fireEvent.drop(textbox(), { dataTransfer: { files } });
      await waitFor(() => expect(decode).toHaveBeenCalledTimes(1));
      await user.click(button('關閉助手'));
      expect(release).toHaveBeenCalledWith('src');
      await act(async () => {
        hold.resolve(undefined);
        await hold.promise;
      });
      expect(decode).toHaveBeenCalledTimes(1);
      expect(document.querySelector('img[src^="data:"]')).toBeNull();
      await user.click(button('AI 記帳'));
      expect(await screen.findByRole('button', { name: '預覽 關閉前二.png' })).toBeVisible();
      await waitFor(() => expect(decode).toHaveBeenCalledTimes(3));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(['換帳本', '登出'])('AP-16 %s 釋放預覽連結和附件', async (action) => {
    const { change } = setup();
    const user = await open();
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:fictional-preview');
    const releaseUrl = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const pdf = new File(['%PDF-1.7'], '帳單.pdf');
    fireEvent.drop(textbox(), { dataTransfer: { files: [pdf] } });
    await user.click(button('預覽 帳單.pdf'));
    await screen.findByTitle('PDF 預覽 · 帳單.pdf');
    change(action === '換帳本' ? { current: { ...ledger, id: 'second' } } : { token: null });
    expect(releaseUrl).toHaveBeenCalledExactlyOnceWith('blob:fictional-preview');
    expect(screen.queryByText(pdf.name)).toBeNull();
  });

  it.each([1, 2, 40])('AP-07 %i 筆在面板核對，展開沿用選取和清單', async (total) => {
    const { service } = setup();
    const rows: ReviewDraft[] = Array.from({ length: total }, (_, index) => ({
      id: String(index),
      title: `草稿 ${index + 1}`,
      date: '2026-12-23',
      documentId: 'doc',
      positions: [`第 ${index + 1} 列`],
      amount: '10',
      direction: '支出',
      account: '現金',
      category: '飲食',
      keepDuplicate: false,
      status: index < 30 ? 'ready' : 'missing',
      reasons: index < 30 ? [] : ['待補分類'],
      money: { currency: 'TWD', minor: 1000, decimalPlaces: 2 },
      sourceMoney: null,
      selection: 'bulk',
      selected: true,
      canReviewIndividually: false,
      canEdit: true,
      canSkip: true,
      duplicateReference: null,
      group: null,
    }));
    const snapshot = {
      ...view,
      rows,
      pages: Math.ceil(total / 12),
      bulkCount: Math.min(total, 30),
      documents: view.documents.map((doc) => ({
        ...doc,
        state: 'ready' as const,
        draftCount: total,
      })),
      batchTotals: { sourceRows: total, drafts: total, booked: 0, undone: 0 },
      counts: {
        ...view.counts,
        all: total,
        ready: Math.min(total, 30),
        missing: Math.max(0, total - 30),
      },
      selection: { ...view.selection, selected: total },
    };
    const selected = new Set(rows.map(({ id }) => id));
    function page(scope: ReviewView['scope']) {
      const filtered = rows.filter(
        ({ status }) => scope.filter === 'all' || scope.filter === status,
      );
      return {
        ...snapshot,
        scope,
        rows: filtered
          .slice((scope.page - 1) * 12, scope.page * 12)
          .map((row) => ({ ...row, selected: selected.has(row.id) })),
        pages: Math.max(1, Math.ceil(filtered.length / 12)),
        selection: { ...snapshot.selection, selected: selected.size },
      };
    }
    service.review.mockImplementation(({ scope }) => Promise.resolve(page(scope)));
    service.apply.mockImplementation(({ scope }, action) => {
      if (action.kind === 'select') {
        if (action.selected) selected.add(action.id);
        else selected.delete(action.id);
      }
      return Promise.resolve(page(scope));
    });
    const user = await open();
    attach();
    await user.click(button('送出'));
    const start = await screen.findByRole('button', { name: '開始核對' });
    start.focus();
    await user.keyboard('{Enter}');
    expect(
      screen.getByRole('heading', { name: total === 1 ? '單筆核對' : '核對清單' }),
    ).toHaveFocus();
    if (total === 1) {
      expect(screen.queryByRole('table', { name: '逐列草稿' })).toBeNull();
      expect(screen.getByRole('heading', { name: '草稿 1' })).toBeVisible();
      return;
    }
    const table = screen.getByRole('table', { name: '逐列草稿' });
    expect(
      within(table)
        .getAllByRole('columnheader')
        .map((header) => header.textContent),
    ).toEqual(['名稱', '日期', '金額', '狀態']);
    expect(within(table).getAllByRole('row')).toHaveLength(Math.min(rows.length, 12) + 1);
    const draft = within(table).getByRole('button', { name: '核對 草稿 1' });
    draft.focus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('heading', { name: '單筆核對' })).toHaveFocus();
    await user.click(button('返回'));
    expect(draft).toHaveFocus();
    await user.click(button('展開'));
    expect(within(table).getByRole('columnheader', { name: '帳戶與分類' })).toBeVisible();
    expect(within(table).getByRole('checkbox', { name: '選取 草稿 1' })).toBeChecked();
    await user.click(button('收合'));
    expect(within(table).queryByRole('columnheader', { name: '帳戶與分類' })).toBeNull();
    if (total !== 40) {
      expect(service.review).toHaveBeenCalledTimes(1);
      return;
    }
    for (const pageNumber of [2, 3, 4]) {
      await user.click(button('下一頁'));
      expect(await screen.findByText(`第 ${pageNumber} 頁，共 4 頁`)).toBeVisible();
    }
    const scroll = table.closest<HTMLElement>('[data-panel]')!.parentElement!;
    const rectangle = (top: number) => new DOMRect(0, top, 300, 40);
    vi.spyOn(scroll, 'getBoundingClientRect').mockReturnValue(rectangle(0));
    for (const [i, row] of Array.from(table.querySelectorAll('[data-review-row]')).entries()) {
      vi.spyOn(row, 'getBoundingClientRect').mockImplementation(() => {
        const height = table.closest('[data-expanded]') ? 64 : 40;
        return rectangle(i * height - scroll.scrollTop);
      });
    }
    scroll.scrollTop = 90;
    await user.click(button('展開'));
    expect(scroll.scrollTop).toBe(138);
    await user.click(screen.getByRole('checkbox', { name: '選取 草稿 39' }));
    expect(await screen.findByText(/已選 39 筆/)).toBeVisible();
    await user.click(button('收合'));
    expect(scroll.scrollTop).toBe(90);
    expect(within(table).getAllByRole('row')).toHaveLength(5);
    const lateRow = button('核對 草稿 39');
    await user.click(lateRow);
    await user.click(button('展開'));
    await user.click(button('返回'));
    expect(lateRow).toHaveFocus();
    expect(scroll.scrollTop).toBe(138);
    expect(screen.getByRole('checkbox', { name: '選取 草稿 39' })).not.toBeChecked();
    await user.click(button('可入帳 30'));
    expect(await screen.findByText('第 1 頁，共 3 頁')).toBeVisible();
    expect(screen.queryByRole('button', { name: '核對 草稿 39' })).toBeNull();
    expect(service.review.mock.calls.map(([{ scope }]) => [scope.filter, scope.page])).toEqual([
      ['all', 1],
      ['all', 2],
      ['all', 3],
      ['all', 4],
      ['ready', 1],
    ]);
  });

  it('送出才上傳，逐頁操作之外讀頁 0 次，另按同意才外傳', async () => {
    const { service } = setup();
    const user = await open();
    await user.type(textbox(), '午餐');
    attach();
    expect(screen.getByText(file.name)).toBeInTheDocument();
    expect(textbox()).toBeDisabled();
    expect(service.upload).toHaveBeenCalledTimes(0);
    await user.click(button('送出'));
    await screen.findByRole('button', { name: '檢查頁面' });
    expect(service.upload).toHaveBeenCalledTimes(1);
    expect(service.preview).toHaveBeenCalledTimes(0);
    await user.click(button('檢查頁面'));
    let dialog = await screen.findByRole('dialog', { name: '逐頁預覽' });
    expect(service.preview).toHaveBeenCalledTimes(1);
    await user.click(within(dialog).getByRole('button', { name: '完成檢查' }));
    expect(screen.queryByRole('button', { name: '送給 Claude 辨識' })).toBeNull();
    expect(service.apply).toHaveBeenCalledTimes(0);
    service.preview.mockResolvedValue({ ...preview, checked: true, allChecked: true });
    await user.click(button('檢查頁面'));
    dialog = await screen.findByRole('dialog', { name: '逐頁預覽' });
    await user.click(within(dialog).getByRole('button', { name: '完成檢查' }));
    expect(button('檢查頁面')).toHaveFocus();
    expect(screen.getByText('已檢查 2／2 頁')).toBeInTheDocument();
    await user.click(button('送給 Claude 辨識'));
    expect(screen.getByText(/這次送 2 頁，每次最多 4 頁/)).toBeInTheDocument();
    expect(service.apply).toHaveBeenCalledTimes(0);
    await user.click(button('同意並送出'));
    expect(service.apply).toHaveBeenCalledTimes(1);
    expect(service.preview).toHaveBeenCalledTimes(2);
  });

  it('AP-06 檢查 0、2、3 頁時才切換 3 頁 PDF 的主要按鈕', async () => {
    const { service } = setup();
    service.review.mockResolvedValue({
      ...view,
      documents: view.documents.map((doc) => ({ ...doc, pageCount: 3 })),
    });
    const user = await open();
    attach();
    await user.click(button('送出'));
    const check = await screen.findByRole('button', { name: '檢查頁面' });
    const send = () => screen.queryByRole('button', { name: '送給 Claude 辨識' });
    expect(check.closest('article')?.querySelectorAll('button')).toHaveLength(1);
    expect(send()).toBeNull();

    service.preview.mockImplementation((_request, page) =>
      Promise.resolve({
        ...preview,
        pageCount: 3,
        page,
        checked: true,
        allChecked: page === 3,
      }),
    );
    await user.click(check);
    let dialog = await screen.findByRole('dialog', { name: '逐頁預覽' });
    await user.click(within(dialog).getByRole('button', { name: '下一頁' }));
    await user.click(within(dialog).getByRole('button', { name: '完成檢查' }));
    expect(screen.getByText('已檢查 2／3 頁')).toBeVisible();
    expect(send()).toBeNull();
    await user.click(check);
    dialog = await screen.findByRole('dialog', { name: '逐頁預覽' });
    await user.click(within(dialog).getByRole('button', { name: '下一頁' }));
    await user.click(within(dialog).getByRole('button', { name: '下一頁' }));
    await user.click(within(dialog).getByRole('button', { name: '完成檢查' }));
    expect(screen.getByText('已檢查 3／3 頁')).toBeVisible();
    await user.click(button('送給 Claude 辨識'));
    expect(screen.getByText('送出前確認')).toBeVisible();
    expect(service.apply).toHaveBeenCalledTimes(0);
    await user.click(button('同意並送出'));
    expect(service.apply).toHaveBeenCalledTimes(1);
  });

  it('AP-20 新對話先詢問，繼續編輯保留附件，放棄後保留未送文字', async () => {
    setup();
    const user = await open();
    await user.type(textbox(), '尚未送出的文字');
    attach();
    const start = button('新對話');
    expect(start).toHaveAttribute('title', '新對話');
    await user.click(start);
    const confirm = screen.getByRole('dialog', { name: '放棄未完成的內容？' });
    expect(within(confirm).getAllByRole('button')).toHaveLength(2);
    await user.click(within(confirm).getByRole('button', { name: '繼續編輯' }));
    expect(screen.getByText(file.name)).toBeVisible();
    await user.click(start);
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: '放棄' }));
    expect(screen.queryByText(file.name)).toBeNull();
    expect(textbox()).toHaveValue('尚未送出的文字');
    expect(button('記一筆')).toBeVisible();
  });

  it('T17g 對話空白時停用新對話', async () => {
    setup();
    await open();
    expect(button('新對話')).toBeDisabled();
  });

  it('T17g 匯入失權後關閉放棄詢問', async () => {
    setup(false, true);
    const user = await open();
    attach();
    await user.click(button('新對話'));
    expect(screen.getByRole('dialog', { name: '放棄未完成的內容？' })).toBeVisible();
    fireEvent.click(button('來源回覆失權'));
    expect(screen.queryByRole('dialog', { name: '放棄未完成的內容？' })).toBeNull();
    expect(screen.queryByText(file.name)).toBeNull();
  });

  it('第 11 輪：續辦清單失權自動關閉詢問後，焦點回到文字框', async () => {
    const { service, probe } = setup();
    const pending = deferred<Awaited<ReturnType<typeof service.listPage>>>();
    service.listPage.mockReturnValueOnce(pending.promise);
    const user = await open();
    await waitFor(() => expect(service.listPage).toHaveBeenCalledTimes(1));
    attach();
    await user.click(button('新對話'));
    button('繼續編輯').focus();
    probe.mockResolvedValue('ledger-unavailable');
    await act(async () => {
      pending.reject(new ApiError(403, 'FORBIDDEN', ''));
      await pending.promise.catch(() => {});
    });
    expect(screen.queryByRole('dialog', { name: '放棄未完成的內容？' })).toBeNull();
    expect(textbox()).toHaveFocus();
  });

  it('AP-06 檢查完成但辨識未開放時，顯示不可送出的原因', async () => {
    const { service } = setup();
    service.preview.mockResolvedValue({
      ...preview,
      checked: true,
      allChecked: true,
      canConsent: false,
    });
    const user = await open();
    attach();
    await user.click(button('送出'));
    await user.click(await screen.findByRole('button', { name: '檢查頁面' }));
    const dialog = await screen.findByRole('dialog', { name: '逐頁預覽' });
    await user.click(within(dialog).getByRole('button', { name: '完成檢查' }));
    expect(button('送給 Claude 辨識')).toBeDisabled();
    expect(screen.getByText('目前未開放辨識')).toBeVisible();
    expect(service.apply).not.toHaveBeenCalled();
  });

  it('AP-20 作廢前一次的續辦清單回應', async () => {
    const { service } = setup();
    const late = deferred<Awaited<ReturnType<typeof service.listPage>>>();
    service.listPage.mockReturnValueOnce(late.promise);
    const user = await open();
    await waitFor(() => expect(service.listPage).toHaveBeenCalledTimes(1));
    attach();
    await user.click(button('新對話'));
    await user.click(button('放棄'));
    await waitFor(() => expect(service.listPage).toHaveBeenCalledTimes(2));
    await act(() => {
      late.resolve({ items: [batch], page: 1, limit: 20, total: 1 });
      return late.promise;
    });
    expect(service.review).toHaveBeenCalledTimes(0);
    expect(screen.queryByRole('button', { name: /續辦 \d+ 批/ })).toBeNull();
    expect(button('記一筆')).toBeVisible();
  });

  it.each([
    ['完成檢查', true],
    ['關閉', true],
    ['Esc', true],
    ['原生取消事件', true],
    ['完成檢查', false],
  ] as const)('T17 小修：儲存期間按「%s」，儲存成功為 %s', async (close, succeeds) => {
    const { service } = setup();
    const user = await open();
    attach();
    await user.click(button('送出'));
    await user.click(await screen.findByRole('button', { name: '檢查頁面' }));
    const dialog = await screen.findByRole('dialog', { name: '逐頁預覽' });
    const save = deferred<DocumentPreview>();
    service.preview.mockReturnValueOnce(save.promise);
    const check = within(dialog).getByRole('checkbox', { name: '已檢查這一頁' });
    const done = within(dialog).getByRole('button', { name: '完成檢查' });
    await user.click(check);
    if (close === 'Esc') {
      fireEvent.keyDown(check, { key: 'Escape' });
    } else if (close === '原生取消事件') {
      // 瀏覽器可能直接要求關閉原生視窗，例如當停用的核取方塊已失去焦點。
      const cancel = new Event('cancel', { cancelable: true });
      fireEvent(dialog, cancel);
      expect.soft(cancel.defaultPrevented).toBe(true);
    } else {
      await user.click(within(dialog).getByRole('button', { name: close }));
    }

    const writes = () => service.preview.mock.calls.filter(([, , change]) => change);
    expect(writes()).toHaveLength(1);
    expect(writes()[0]?.[0].signal?.aborted).toBe(false);
    expect(dialog).toBeVisible();
    expect.soft(done).toBeDisabled();
    expect.soft(done).toHaveTextContent('儲存後關閉');
    await act(async () => {
      if (succeeds) save.resolve({ ...preview, checked: true, allChecked: true });
      else save.reject(new ApiError(503, 'SAVE_FAILED', '暫時無法儲存。'));
      await save.promise.catch(() => undefined);
    });
    expect(writes()).toHaveLength(1);
    if (succeeds) {
      expect(dialog).not.toBeInTheDocument();
      expect(screen.getByText('已檢查 2／2 頁')).toBeInTheDocument();
    } else {
      expect(within(dialog).getByText('暫時無法儲存。')).toBeVisible();
      expect(check).not.toBeChecked();
      expect(done).toBeEnabled();
      expect(done).toHaveTextContent('完成檢查');
      await user.click(done);
      expect(dialog).not.toBeInTheDocument();
      expect(writes()).toHaveLength(1);
    }
  });

  it.each(['文件', '批次', '帳本', '頁面'])(
    'T17 小修：離開原%s後，忽略晚到的關閉',
    async (target) => {
      const save = deferred<DocumentPreview>();
      const readPage = vi.fn<ImportReviewService['preview']>().mockResolvedValueOnce(preview);
      readPage.mockReturnValueOnce(save.promise);
      const service = { ...production.createProductionReviewService(ledger.id), preview: readPage };
      const { result, rerender } = renderHook(
        ({ ledgerId }) =>
          useSessionState({
            identity: 'offline-test',
            ledgerId,
            createService: () => service,
            production: true,
          }),
        { initialProps: { ledgerId: ledger.id } },
      );
      const document = view.documents[0]!;
      act(() => result.current.enter(view));
      act(() => result.current.preview(document, 1, undefined, true));
      await waitFor(() => expect(result.current.dialog?.kind).toBe('preview'));
      act(() =>
        result.current.preview(document, 1, { kind: 'check', value: true, revision: 'one' }, true),
      );
      await waitFor(() => expect(readPage).toHaveBeenCalledTimes(2));
      act(() => result.current.closeDialog());
      const other = {
        kind: 'preview',
        doc: { ...document, id: 'other', name: 'PDF 文件 2' },
        data: { ...preview },
        panel: true,
      } as const;
      if (target === '帳本') rerender({ ledgerId: 'other-ledger' });
      if (target === '批次')
        act(() => result.current.enter({ ...view, batch: { ...batch, id: 'other-batch' } }));
      if (target === '頁面') act(() => result.current.leave());
      else act(() => result.current.setDialog(other));

      await act(async () => {
        save.resolve({ ...preview, checked: true });
        await save.promise;
      });
      expect(result.current.dialog).toBe(target === '頁面' ? null : other);
      expect(readPage.mock.calls.filter(([, , change]) => change)).toHaveLength(1);
    },
  );

  it('T17 小修：離開助手所在頁面後清掉等待關閉的預覽', async () => {
    const { service, change } = setup();
    const user = await open();
    attach();
    await user.click(button('送出'));
    await user.click(await screen.findByRole('button', { name: '檢查頁面' }));
    const dialog = await screen.findByRole('dialog', { name: '逐頁預覽' });
    const save = deferred<DocumentPreview>();
    service.preview.mockReturnValueOnce(save.promise);
    await user.click(within(dialog).getByRole('checkbox', { name: '已檢查這一頁' }));
    await user.click(within(dialog).getByRole('button', { name: '完成檢查' }));
    const signal = service.preview.mock.lastCall?.[0].signal;
    change({ showAssistant: false });
    change({});
    expect.soft(screen.queryByRole('dialog', { name: '逐頁預覽' })).not.toBeInTheDocument();
    expect(signal?.aborted).toBe(false);
    await act(async () => {
      save.resolve({ ...preview, checked: true, allChecked: true });
      await save.promise;
    });
    expect(screen.getByText('已檢查 2／2 頁')).toBeVisible();
    expect(service.preview.mock.calls.filter(([, , edit]) => edit)).toHaveLength(1);
  });

  it.each(['切換', '切回', '登出', '失去權限'])('%s 後丟棄延遲上傳', async (reason) => {
    const { service, change } = setup();
    const user = await open();
    let resolve!: (item: typeof batch) => void;
    service.upload.mockImplementation(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    attach();
    await user.click(button('送出'));
    expect(service.upload).toHaveBeenCalledTimes(1);
    if (reason === '登出') change({ token: null });
    else if (reason === '失去權限') change({ current: { ...ledger, role: 'VIEWER' } });
    else change({ current: { ...ledger, id: 'other' } });
    if (reason === '切回') change({});
    await act(async () => {
      resolve(batch);
      await Promise.resolve();
    });
    expect(screen.queryByText(file.name)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '檢查頁面' })).not.toBeInTheDocument();
    expect(service.review).toHaveBeenCalledTimes(0);
    expect(service.apply).toHaveBeenCalledTimes(0);
  });

  it('版本衝突只重讀一次，作廢確認且不重送', async () => {
    const { service } = setup();
    const user = await open();
    service.preview.mockResolvedValue({ ...preview, checked: true, allChecked: true });
    service.apply.mockRejectedValueOnce(new ApiError(409, 'IMPORT_VERSION_CONFLICT', 'stale'));
    attach();
    await user.click(button('送出'));
    await user.click(await screen.findByRole('button', { name: '檢查頁面' }));
    await user.click(await screen.findByRole('button', { name: '完成檢查' }));
    await user.click(button('送給 Claude 辨識'));
    await user.click(button('同意並送出'));
    await waitFor(() => expect(service.review).toHaveBeenCalledTimes(2));
    expect(service.apply).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: '同意並送出' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '送給 Claude 辨識' })).toBeNull();
  });

  it('補件衝突出現補件操作，不當成版本衝突重讀', async () => {
    const { service } = setup();
    const user = await open();
    service.preview.mockRejectedValueOnce(
      new ApiError(409, 'IMPORT_DOCUMENT_REQUIRED', 'source required'),
    );
    attach();
    await user.click(button('送出'));
    await user.click(await screen.findByRole('button', { name: '檢查頁面' }));
    expect(await screen.findByText('原檔已無法使用，請補上原始文件。')).toBeVisible();
    expect(await screen.findByRole('button', { name: '補上原始文件' })).toBeEnabled();
    expect(service.review).toHaveBeenCalledTimes(1);
    expect(service.apply).toHaveBeenCalledTimes(0);
  });

  it('上傳途中遇到版本衝突，重讀本次建立的批次', async () => {
    const { service } = setup();
    const user = await open();
    const nextBatch = { ...batch, id: 'next' };
    service.upload.mockImplementationOnce((_files, _signal, onBatch) => {
      onBatch?.(nextBatch.id);
      return Promise.reject(new ApiError(409, 'IMPORT_VERSION_CONFLICT', 'stale'));
    });
    service.review.mockResolvedValueOnce({ ...view, batch: nextBatch });
    attach();
    await user.click(button('送出'));
    await screen.findByRole('button', { name: '檢查頁面' });
    expect(service.review).toHaveBeenCalledTimes(1);
    expect(service.review).toHaveBeenCalledWith(expect.objectContaining({ batchId: nextBatch.id }));
    expect(service.upload).toHaveBeenCalledTimes(1);
  });

  it.each(['切換', '切回', '登出', '失去權限'])('%s 清除尚未使用的外傳同意', async (reason) => {
    const { service, change } = setup();
    const user = await open();
    service.preview.mockResolvedValue({ ...preview, checked: true, allChecked: true });
    attach();
    await user.click(button('送出'));
    await user.click(await screen.findByRole('button', { name: '檢查頁面' }));
    await user.click(await screen.findByRole('button', { name: '完成檢查' }));
    await user.click(button('送給 Claude 辨識'));
    expect(button('同意並送出')).toBeInTheDocument();
    if (reason === '登出') change({ token: null });
    else if (reason === '失去權限') change({ current: { ...ledger, role: 'VIEWER' } });
    else change({ current: { ...ledger, id: 'other' } });
    if (reason === '切回') change({});
    expect(screen.queryByRole('button', { name: '同意並送出' })).not.toBeInTheDocument();
    expect(screen.queryByText(file.name)).not.toBeInTheDocument();
    expect(service.apply).toHaveBeenCalledTimes(0);
  });

  it('不支援的拖入及貼上會說明原因，重開發現停用後清除待送附件', async () => {
    const { probe, service } = setup();
    const user = await open();
    const unsupported = new File(['fictional'], 'sample.txt', { type: 'text/plain' });
    fireEvent.drop(textbox(), { dataTransfer: { files: [unsupported] } });
    expect(screen.getByText(/不支援此檔案格式/)).toBeInTheDocument();
    fireEvent.paste(textbox(), { clipboardData: { files: [unsupported] } });
    expect(screen.getByText(/不支援此檔案格式/)).toBeInTheDocument();
    attach();
    await user.click(button('關閉助手'));
    probe.mockResolvedValue('not-open');
    await user.click(button('AI 記帳'));
    expect(await screen.findByText('匯入尚未開放')).toBeVisible();
    expect(button('匯入尚未開放')).toBeDisabled();
    expect(textbox()).toBeEnabled();
    expect(screen.queryByText(file.name)).not.toBeInTheDocument();
    expect(service.upload).toHaveBeenCalledTimes(0);
    expect(screen.getByRole('button', { name: '匯入紀錄' })).toBeVisible();
  });

  it('欄位檢查只讀取遮蔽樣本，同意後才要求 AI 建議', async () => {
    const { service } = setup();
    const user = await open();
    service.review.mockResolvedValue({
      ...view,
      documents: [{ ...view.documents[0]!, state: 'columns' }],
    });
    service.columns.mockResolvedValue({
      revision: 'table',
      columns: ['摘要'],
      fields: { date: '', title: '', direction: '', amount: '', currency: '', transfer: '' },
      sample: [['虛構交易']],
      suggested: false,
      canSuggest: true,
      disclosure: preview.disclosure,
    });
    const table = new File(['fictional'], 'sample.csv', { type: 'text/csv' });
    fireEvent.paste(textbox(), { clipboardData: { files: [table] } });
    await user.click(button('送出'));
    await user.click(await screen.findByRole('button', { name: '檢查欄位' }));
    const dialog = await screen.findByRole('dialog', { name: '檢查表格欄位' });
    expect(within(dialog).queryByRole('button', { name: '同意並取得建議' })).toBeNull();
    await user.click(within(dialog).getByRole('button', { name: '關閉' }));
    await user.click(button('請 Claude 建議欄位'));
    expect(service.columns).toHaveBeenCalledTimes(1);
    expect(service.columns.mock.calls[0]?.[1]).toBeUndefined();
    await user.click(button('同意並取得建議'));
    expect(service.columns).toHaveBeenCalledTimes(2);
    expect(service.columns.mock.calls[1]?.[1]).toBe('table');
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const reply = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });

/** 各案例使用虛構檔與可控制的回應順序重現審查項目。 */
describe('T17c 第一輪', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    clearToken();
  });

  it('F1 只移除已收到的檔案，剩餘檔續傳同批', async () => {
    const { service } = setup(true);
    const user = await open();
    writeToken('offline-example');
    const send = vi
      .fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(reply({ id: batch.id, version: 1 }, 201))
      .mockResolvedValueOnce(reply({ version: 2 }, 201))
      .mockResolvedValueOnce(reply({ errorCode: 'IMPORT_VERSION_CONFLICT' }, 409))
      .mockResolvedValueOnce(reply({ id: batch.id, version: 3 }))
      .mockResolvedValueOnce(reply({ version: 4 }, 201))
      .mockResolvedValueOnce(reply({ version: 5 }, 201));
    vi.stubGlobal('fetch', send);
    const pdfs = ['first.pdf', 'second.pdf', 'third.pdf'].map(
      (name) => new File(['fictional'], name),
    );
    fireEvent.drop(textbox(), { dataTransfer: { files: pdfs } });
    await user.click(button('送出'));
    await screen.findByRole('button', { name: '檢查頁面' });
    expect(screen.queryByRole('button', { name: '移除 first.pdf' })).toBeNull();
    expect(screen.getByRole('button', { name: '移除 second.pdf' })).toBeVisible();
    expect(screen.getByRole('button', { name: '移除 third.pdf' })).toBeVisible();
    expect(send).toHaveBeenCalledTimes(3);
    await user.click(button('送出'));
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: '移除 third.pdf' })).toBeNull(),
    );
    const writes = send.mock.calls.filter(([, init]) => init.body instanceof FormData);
    expect(
      writes.map(([url, init]) => [
        new URL(url).pathname.split('/').at(-2),
        ((init.body as FormData).get('file') as File).name,
      ]),
    ).toEqual([
      [batch.id, 'first.pdf'],
      [batch.id, 'second.pdf'],
      [batch.id, 'second.pdf'],
      [batch.id, 'third.pdf'],
    ]);
    const keys = writes.map(([, init]) => new Headers(init.headers).get('Idempotency-Key'));
    expect(keys).toEqual([
      expect.any(String),
      expect.any(String),
      expect.any(String),
      expect.any(String),
    ]);
    expect(keys[1]).toBe(keys[2]);
    expect(new Set(keys).size).toBe(3);
    expect(new Headers(writes[2]?.[1].headers).get('Import-Batch-Version')).toBe('3');
    expect(service.upload).toHaveBeenCalledTimes(2);
  });

  it.each([409, 429, 503])('F3 續辦清單晚到 %i 不關閉欄位視窗', async (status) => {
    const { service } = setup();
    const pending = deferred<ReviewView>();
    const tableView: ReviewView = {
      ...view,
      documents: [{ ...view.documents[0]!, state: 'columns' }],
    };
    service.listPage.mockResolvedValue({
      items: [{ ...batch, id: 'other' }],
      total: 1,
      limit: 20,
      page: 1,
    });
    service.review.mockImplementation(({ batchId }: { batchId: string }) =>
      batchId === 'other' ? pending.promise : Promise.resolve(tableView),
    );
    service.columns.mockResolvedValue({
      columns: ['測試欄'],
      fields: {},
      revision: 'columns',
      sample: [],
    });
    const user = await open();
    attach();
    await user.click(button('送出'));
    await user.click(await screen.findByRole('button', { name: '檢查欄位' }));
    const dialog = await screen.findByRole('dialog', { name: '檢查表格欄位' });
    await user.selectOptions(within(dialog).getByLabelText('日期欄'), '測試欄');
    await act(async () => {
      pending.reject(new ApiError(status, 'IMPORT_VERSION_CONFLICT', 'offline'));
      await Promise.resolve();
    });
    expect(dialog).toBeInTheDocument();
    expect(button('重試續辦清單')).toBeInTheDocument();
    expect(screen.queryByText('offline', { exact: true })).toBeNull();
    expect(within(dialog).getByLabelText('日期欄')).toHaveValue('測試欄');
  });

  it('F3 背景失權後丟棄晚到的前景預覽', async () => {
    const { service } = setup();
    const denied = deferred<ReviewView>();
    const delayed = deferred<DocumentPreview>();
    service.listPage.mockResolvedValue({
      items: [{ ...batch, id: 'other' }],
      total: 1,
      limit: 20,
      page: 1,
    });
    service.review.mockImplementation(({ batchId }: { batchId: string }) =>
      batchId === 'other' ? denied.promise : Promise.resolve(view),
    );
    service.preview.mockReturnValue(delayed.promise);
    const user = await open();
    attach();
    await user.click(button('送出'));
    await user.click(await screen.findByRole('button', { name: '檢查頁面' }));
    await act(async () => {
      denied.reject(new ApiError(403, 'FORBIDDEN', 'offline'));
      await Promise.resolve();
    });
    await act(async () => {
      delayed.resolve(preview);
      await delayed.promise;
    });
    expect(screen.queryByRole('dialog', { name: '逐頁預覽' })).toBeNull();
  });

  it('F4 重讀晚到與失敗期間鎖定，重讀成功才可重新檢查', async () => {
    const { service } = setup();
    const user = await open();
    attach();
    await user.click(button('送出'));
    service.preview.mockResolvedValueOnce({ ...preview, checked: true, allChecked: true });
    await user.click(await screen.findByRole('button', { name: '檢查頁面' }));
    await user.click(await screen.findByRole('button', { name: '完成檢查' }));
    await user.click(button('送給 Claude 辨識'));
    const delayed = deferred<ReviewView>();
    service.review.mockReturnValueOnce(delayed.promise);
    service.apply.mockRejectedValueOnce(new ApiError(409, 'IMPORT_VERSION_CONFLICT', 'offline'));
    await user.click(button('同意並送出'));
    expect(screen.queryByRole('button', { name: '同意並送出' })).toBeNull();
    await act(async () => {
      delayed.reject(new ApiError(503, 'INTERNAL_ERROR', 'offline'));
      await Promise.resolve();
    });
    expect(button('檢查頁面')).toBeDisabled();
    await user.click(button('重新讀取'));
    await waitFor(() => expect(button('檢查頁面')).toBeEnabled());
    expect(screen.queryByRole('button', { name: '送給 Claude 辨識' })).toBeNull();
  });

  it('F4 重新進同批會丟棄舊檢查，保留較新的文件版本', async () => {
    const { service } = setup();
    const altered = { ...view, documents: [{ ...view.documents[0]!, contentVersion: 2 }] };
    service.listPage.mockResolvedValue({ items: [batch], total: 1, limit: 20, page: 1 });
    const user = await open();
    attach();
    await user.click(button('送出'));
    service.preview.mockResolvedValueOnce({ ...preview, checked: true, allChecked: true });
    await user.click(await screen.findByRole('button', { name: '檢查頁面' }));
    await user.click(await screen.findByRole('button', { name: '完成檢查' }));
    await user.click(await screen.findByRole('button', { name: '續辦 1 批' }));
    const delayed = deferred<ReviewView>();
    service.review.mockReturnValueOnce(delayed.promise);
    await user.click(button('續辦 測試批次'));
    expect(screen.queryByRole('button', { name: '送給 Claude 辨識' })).toBeNull();
    await act(async () => {
      delayed.resolve(altered);
      await delayed.promise;
    });
    expect(screen.queryByRole('button', { name: '送給 Claude 辨識' })).toBeNull();
  });

  it('F5 拒收檔可獨立移除，完成的檔仍可核對', async () => {
    const { service, real } = setup(true);
    const document = view.documents[0]!;
    service.review.mockImplementation((request: Parameters<ImportReviewService['review']>[0]) =>
      real.review(request),
    );
    const user = await open();
    writeToken('offline-example');
    const send = vi
      .fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(reply({ id: batch.id, version: 1 }, 201))
      .mockResolvedValueOnce(reply({ version: 2 }, 201))
      .mockResolvedValueOnce(reply({ errorCode: 'IMPORT_FORMAT', message: '不支援' }, 415))
      .mockResolvedValueOnce(
        reply({
          ...view,
          documents: [{ ...document, state: 'ready', contentVersion: 1 }],
        }),
      );
    vi.stubGlobal('fetch', send);
    fireEvent.drop(textbox(), {
      dataTransfer: { files: [file, new File(['fictional'], '拒收檔.pdf')] },
    });
    await user.click(button('送出'));
    expect(await screen.findByRole('button', { name: '開始核對' })).toBeVisible();
    await user.click(button('移除 拒收檔.pdf'));
    expect(screen.queryByText('拒收檔.pdf')).toBeNull();
  });

  it('F7 續辦先顯示第一頁，後頁失敗可重試', async () => {
    const { service } = setup();
    const second = deferred<unknown>();
    service.listPage
      .mockResolvedValueOnce({ items: [batch], total: 2, limit: 1, page: 1 })
      .mockReturnValueOnce(second.promise);
    await open();
    expect(await screen.findByRole('button', { name: '續辦 1 批' })).toBeEnabled();
    await act(async () => {
      second.reject(new ApiError(503, 'INTERNAL_ERROR', 'offline'));
      await Promise.resolve();
    });
    expect(button('續辦 1 批')).toBeInTheDocument();
    expect(button('重試續辦清單')).toBeEnabled();
  });

  it('F7 進度連續失敗三次就停止', async () => {
    const { service } = setup();
    const user = await open();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    service.review.mockResolvedValueOnce({
      ...view,
      documents: [{ ...view.documents[0]!, state: 'reading' }],
    });
    attach();
    await user.click(button('送出'));
    await screen.findByText('辨識中 · 0／2 頁');
    service.review.mockRejectedValue(new ApiError(503, 'INTERNAL_ERROR', 'offline'));
    for (let index = 0; index < 5; index++)
      await act(async () => vi.advanceTimersByTimeAsync(2500));
    expect(service.review).toHaveBeenCalledTimes(4);
    expect(button('重新讀取')).toBeEnabled();
  });

  it('辨識中的檔案卡頭像顯示閃爍形狀，完成後消失', async () => {
    const { service } = setup();
    const user = await open();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    service.review
      .mockResolvedValueOnce({
        ...view,
        documents: [{ ...view.documents[0]!, state: 'reading' }],
      })
      .mockResolvedValueOnce({
        ...view,
        documents: [{ ...view.documents[0]!, state: 'ready', pagesDone: 2 }],
      });
    attach();
    await user.click(button('送出'));
    const status = await screen.findByText('辨識中 · 0／2 頁');
    const card = status.closest('article')!;
    const avatar = card.querySelector('svg');
    expect(avatar).toHaveAttribute('aria-hidden', 'true');
    expect(avatar?.querySelectorAll('[data-spark]')).toHaveLength(2);
    expect(avatar?.querySelectorAll('[data-twinkle]')).toHaveLength(6);

    await act(async () => vi.advanceTimersByTimeAsync(2500));
    expect(await screen.findByText('辨識完成')).toBeVisible();
    expect(card).not.toBeInTheDocument();
    expect(
      screen.getByRole('region', { name: 'AI 記帳助手' }).querySelectorAll('[data-twinkle]'),
    ).toHaveLength(0);
  });

  it('F10 Escape 先取消桌機語音並保留面板', async () => {
    const speech = installFakeSpeechRecognition({ global: 'SpeechRecognition' });
    try {
      setup();
      const user = await open();
      await user.click(button('開始語音記帳'));
      await user.keyboard('{Escape}');
      expect(speech.latest().abortCalls).toBe(1);
      expect(button('開始語音記帳')).toHaveFocus();
      expect(button('關閉助手')).toBeVisible();
    } finally {
      speech.uninstall();
    }
  });

  it('F2 上傳中禁止查紀錄，回應失敗後以原批次與防重鍵續傳', async () => {
    const delayed = deferred<Response>();
    writeToken('offline-example');
    const send = vi
      .fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(reply({ id: batch.id, version: 1 }, 201))
      .mockResolvedValueOnce(reply({ version: 2 }, 201))
      .mockReturnValueOnce(delayed.promise)
      .mockResolvedValueOnce(reply({ version: 3 }, 201));
    vi.stubGlobal('fetch', send);
    const service = {
      ...production.createProductionReviewService(ledger.id),
      review: vi.fn().mockResolvedValue(view),
      history: vi.fn().mockResolvedValue({ items: [], limit: 20, page: 1, total: 0 }),
    };
    const { result } = renderHook(() =>
      useSessionState({ identity: 'offline-test', createService: () => service, production: true }),
    );
    const files = ['first.pdf', 'second.pdf'].map((name) => new File(['fictional'], name));
    act(() => result.current.panel.setFiles(files));
    act(() => result.current.panel.submitFiles());
    await waitFor(() => expect(send).toHaveBeenCalledTimes(3));
    expect(result.current.panel.files).toEqual([files[1]]);
    act(() => result.current.loadHistory(1));
    expect(service.history).not.toHaveBeenCalled();
    expect(send.mock.calls[2]?.[1].signal?.aborted).toBe(false);
    await act(async () => {
      delayed.resolve(reply({ errorCode: 'INTERNAL_ERROR' }, 503));
      await delayed.promise;
    });
    expect(result.current.panel.files).toEqual([files[1]]);
    act(() => result.current.panel.submitFiles());
    await waitFor(() => expect(result.current.panel.view?.batch.id).toBe(batch.id));
    const writes = send.mock.calls.filter(([, init]) => init.body instanceof FormData);
    expect(
      writes.map(([url, init]) => [
        new URL(url).pathname.split('/').at(-2),
        ((init.body as FormData).get('file') as File).name,
      ]),
    ).toEqual([
      [batch.id, 'first.pdf'],
      [batch.id, 'second.pdf'],
      [batch.id, 'second.pdf'],
    ]);
    expect(new Headers(writes[2]?.[1].headers).get('Idempotency-Key')).toBe(
      new Headers(writes[1]?.[1].headers).get('Idempotency-Key'),
    );
  });

  it('F12 快照重讀耗盡後，使用者只能重讀，舊副本無法再同意', async () => {
    const { service } = setup();
    const user = await open();
    attach();
    await user.click(button('送出'));
    const checked = { ...preview, checked: true, allChecked: true };
    service.preview.mockResolvedValue(checked);
    await user.click(await screen.findByRole('button', { name: '檢查頁面' }));
    await user.click(await screen.findByRole('button', { name: '完成檢查' }));
    await user.click(button('送給 Claude 辨識'));
    writeToken('offline-example');
    const send = vi
      .fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(reply({ consent: true }))
      .mockImplementation(() =>
        Promise.resolve(reply({ errorCode: 'IMPORT_SNAPSHOT_CHANGED' }, 409)),
      );
    vi.stubGlobal('fetch', send);
    const real = production.createProductionReviewService(ledger.id);
    service.apply.mockImplementation((...args) => real.apply(...args));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await act(async () => {
      fireEvent.click(button('同意並送出'));
      await vi.advanceTimersByTimeAsync(1000);
    });
    vi.useRealTimers();
    expect(screen.getByText('已送出')).toBeVisible();
    await user.click(await screen.findByRole('button', { name: '重新讀取' }));
    await waitFor(() => expect(button('檢查頁面')).toBeEnabled());
    await user.click(button('檢查頁面'));
    await user.click(await screen.findByRole('button', { name: '完成檢查' }));
    expect(button('送給 Claude 辨識')).toBeDisabled();
    expect(send.mock.calls.map(([, init]) => init.method ?? 'GET')).toEqual([
      'POST',
      'GET',
      'GET',
      'GET',
    ]);
  });

  it('A8 帶待送附件重開，焦點移到第一個可用按鈕', async () => {
    setup();
    const user = await open();
    attach();
    await user.click(button('關閉助手'));
    await user.click(button('AI 記帳'));
    expect(button('匯入紀錄')).toHaveFocus();
  });

  it('複查 9：同帳本失權後，舊探測回覆無效，新探測成功才解除', async () => {
    const { service, probe } = setup(false, true);
    const user = await open();
    attach();
    await user.click(button('關閉助手'));
    const held = deferred<production.ImportCapability>();
    probe.mockReturnValueOnce(held.promise);
    await user.click(button('AI 記帳'));
    expect(probe).toHaveBeenCalledTimes(2);
    await user.click(button('來源回覆失權'));
    expect(screen.queryByText(file.name)).toBeNull();
    await act(async () => {
      held.resolve('open');
      await held.promise;
    });
    expect(button('匯入紀錄')).toBeDisabled();
    expect(button('加入附件')).toBeDisabled();
    await user.click(button('關閉助手'));
    await user.click(button('AI 記帳'));
    expect(probe).toHaveBeenCalledTimes(3);
    await waitFor(() => expect(button('加入附件')).toBeEnabled());
    expect(button('匯入紀錄')).toBeEnabled();
    expect(screen.queryByText(file.name)).toBeNull();
    expect(service.apply).not.toHaveBeenCalled();
  });
});

/** 多批次和同批文件的讀寫順序，以測試替身觀察實際目標與版本。 */
describe('T17c 第二輪', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    clearToken();
  });

  async function upload(user: ReturnType<typeof userEvent.setup>) {
    attach();
    await user.click(button('送出'));
  }

  async function checkPages(user: ReturnType<typeof userEvent.setup>) {
    await user.click(await screen.findByRole('button', { name: '檢查頁面' }));
    await user.click(await screen.findByRole('button', { name: '完成檢查' }));
  }

  const doc = { ...view.documents[0]!, contentVersion: 1 };
  const failed = { ...doc, id: 'second', name: '待重試文件', state: 'failed' as const };
  const checked = { ...preview, revision: 'copy-v1', checked: true, allChecked: true };
  const modern = { ...doc, contentVersion: 2 };
  const snapshot = (batchId: string) => new ApiError(409, 'IMPORT_SNAPSHOT_CHANGED', batchId);

  it.each(['retry', 'replace'] as const)('B %s 改版後只可同意 A 的新版副本', async (kind) => {
    const { service } = setup();
    const target = kind === 'replace' ? { ...failed, error: 'IMPORT_DOCUMENT_REQUIRED' } : failed;
    const current = { ...view, documents: [doc, target] };
    service.review.mockResolvedValue(current);
    service.preview.mockResolvedValue(checked);
    const user = await open();
    await upload(user);
    await checkPages(user);
    await user.click(button('送給 Claude 辨識'));
    const updated = { ...current, documents: [modern, { ...target, state: 'ready', error: null }] };
    writeToken('offline-example');
    const send = vi
      .fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(reply({ id: batch.id, version: 6 }))
      .mockResolvedValueOnce(reply({ version: 7 }, 201))
      .mockResolvedValueOnce(reply(updated));
    vi.stubGlobal('fetch', send);
    if (kind === 'replace') {
      await user.click(button('補上原始文件'));
      fireEvent.change(screen.getByLabelText('選擇附件'), {
        target: { files: [new File(['new'], 'replacement.pdf')] },
      });
      await user.click(button('補上檔案'));
    } else {
      await user.click(button('重新準備文件'));
    }
    await waitFor(() => expect(button('檢查頁面')).toBeEnabled());
    const [url, init] = send.mock.calls[1]!;
    expect(new URL(url).pathname).toContain('/' + batch.id + '/documents');
    expect(new Headers(init.headers).get('Idempotency-Key')).toEqual(expect.any(String));
    if (kind === 'replace')
      expect(((init.body as FormData).get('file') as File).name).toBe('replacement.pdf');
    expect(screen.queryByRole('button', { name: '送給 Claude 辨識' })).toBeNull();
    expect(screen.queryByRole('button', { name: '同意並送出' })).toBeNull();
    service.preview.mockResolvedValue({ ...checked, revision: 'copy-v2' });
    await checkPages(user);
    await user.click(button('送給 Claude 辨識'));
    await user.click(button('同意並送出'));
    expect(service.apply).toHaveBeenCalledTimes(1);
    expect(service.apply.mock.calls[0]?.slice(0, 2)).toEqual([
      expect.objectContaining({ batchId: batch.id }),
      expect.objectContaining({ documentId: doc.id, revision: 'copy-v2' }),
    ]);
  });

  it('C 補件寫入成功後，三次快照衝突只重讀並可回到檢查', async () => {
    const { service } = setup();
    service.review.mockResolvedValue({ ...view, documents: [doc] });
    const user = await open();
    await upload(user);
    service.preview.mockRejectedValueOnce(new ApiError(409, 'IMPORT_DOCUMENT_REQUIRED', 'offline'));
    await user.click(await screen.findByRole('button', { name: '檢查頁面' }));
    const replacement = await screen.findByRole('button', { name: '補上原始文件' });
    await waitFor(() => expect(replacement).toBeEnabled());
    await user.click(replacement);
    fireEvent.change(screen.getByLabelText('選擇附件'), {
      target: { files: [new File(['new'], 'replacement.pdf')] },
    });
    writeToken('offline-example');
    const send = vi
      .fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(reply({ id: batch.id, version: 6 }))
      .mockResolvedValueOnce(reply({ version: 7 }, 201))
      .mockImplementation(() =>
        Promise.resolve(reply({ errorCode: 'IMPORT_SNAPSHOT_CHANGED' }, 409)),
      );
    vi.stubGlobal('fetch', send);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await act(async () => {
      fireEvent.click(button('補上檔案'));
      await vi.advanceTimersByTimeAsync(1000);
    });
    vi.useRealTimers();
    service.review.mockResolvedValueOnce({ ...view, documents: [modern] });
    await user.click(await screen.findByRole('button', { name: '重新讀取' }));
    await waitFor(() => expect(button('檢查頁面')).toBeEnabled());
    expect(screen.queryByRole('button', { name: '補上原始文件' })).toBeNull();
    const writes = send.mock.calls.filter(([, init]) => init.method === 'POST');
    expect(writes).toHaveLength(1);
    expect(new URL(writes[0]![0]).pathname).toContain('/' + batch.id + '/documents');
    expect(((writes[0]![1].body as FormData).get('file') as File).name).toBe('replacement.pdf');
    expect(new Headers(writes[0]![1].headers).get('Idempotency-Key')).toEqual(expect.any(String));
    expect(
      send.mock.calls.filter(([url]) => new URL(url).pathname.endsWith('/reviews')),
    ).toHaveLength(3);
    expect(service.review.mock.lastCall?.[0]).toMatchObject({ batchId: batch.id });
    expect(service.apply).not.toHaveBeenCalled();
  });

  it('D 輪詢 503 停止後仍可套用已填的日期欄', async () => {
    const { service } = setup();
    const current: ReviewView = {
      ...view,
      documents: [
        { ...doc, state: 'reading' },
        { ...failed, state: 'columns' },
      ],
    };
    service.review.mockResolvedValue(current);
    service.columns.mockResolvedValue({
      columns: ['日期測試', '金額測試'],
      fields: {},
      revision: 'draft-columns',
      sample: [],
    });
    const user = await open();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    await upload(user);
    await user.click(await screen.findByRole('button', { name: '檢查欄位' }));
    const dialog = await screen.findByRole('dialog', { name: '檢查表格欄位' });
    await user.selectOptions(within(dialog).getByLabelText('日期欄'), '日期測試');
    await user.selectOptions(within(dialog).getByLabelText('金額欄'), '金額測試');
    service.review.mockRejectedValue(new ApiError(503, 'INTERNAL_ERROR', 'offline'));
    for (let i = 0; i < 3; i++) await act(async () => vi.advanceTimersByTimeAsync(2500));
    const submit = within(dialog).getByRole('button', { name: '套用欄位' });
    expect(submit).toBeEnabled();
    expect(within(dialog).queryByText('無法讀取最新匯入進度。')).toBeNull();
    await user.click(submit);
    expect(service.apply.mock.calls[0]?.slice(0, 2)).toEqual([
      expect.objectContaining({ batchId: batch.id }),
      expect.objectContaining({
        revision: 'draft-columns',
        fields: { date: '日期測試', amount: '金額測試' },
      }),
    ]);
  });

  it.each([true, false])('E/H 429 後續傳原批次並顯示完整已收名單，另批失效=%s', async (missing) => {
    const { service } = setup(true);
    const other = { ...batch, id: 'other', title: '另一批' };
    service.listPage.mockResolvedValue({ items: [other], total: 1, limit: 20, page: 1 });
    service.review.mockImplementation(({ batchId }: { batchId: string }) =>
      Promise.resolve(batchId === other.id ? { ...view, batch: other } : view),
    );
    const user = await open();
    await screen.findByRole('button', { name: '續辦 1 批' });
    writeToken('offline-example');
    const send = vi
      .fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(reply({ id: batch.id, version: 1 }, 201))
      .mockResolvedValueOnce(reply({ version: 2 }, 201))
      .mockResolvedValueOnce(reply({ errorCode: 'TOO_MANY_REQUESTS' }, 429))
      .mockResolvedValueOnce(reply({ version: 3 }, 201));
    vi.stubGlobal('fetch', send);
    fireEvent.drop(textbox(), {
      dataTransfer: {
        files: ['first.pdf', 'second.pdf'].map((name) => new File(['fictional'], name)),
      },
    });
    await user.click(button('送出'));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(button('送出')).toBeEnabled());
    if (missing) {
      await user.click(button('續辦 1 批'));
      service.review.mockRejectedValueOnce(new ApiError(410, 'IMPORT_BATCH_EXPIRED', 'offline'));
      await user.click(button('續辦 另一批'));
      await waitFor(() =>
        expect(service.review.mock.lastCall?.[0]).toMatchObject({ batchId: other.id }),
      );
      await screen.findByText('這筆匯入資料已到期、已清除或無法存取。');
      expect(button('移除 second.pdf')).toBeEnabled();
    }
    await user.click(button('送出'));
    await screen.findByRole('button', { name: '檢查頁面' });
    expect(screen.getByText('first.pdf、second.pdf')).toBeVisible();
    const writes = send.mock.calls.filter(([, init]) => init.body instanceof FormData);
    expect(
      writes.map(([url, init]) => [
        new URL(url).pathname.split('/').at(-2),
        ((init.body as FormData).get('file') as File).name,
      ]),
    ).toEqual([
      [batch.id, 'first.pdf'],
      [batch.id, 'second.pdf'],
      [batch.id, 'second.pdf'],
    ]);
    const initialKey = new Headers(writes[1]?.[1].headers).get('Idempotency-Key');
    expect(initialKey).toEqual(expect.any(String));
    expect(new Headers(writes[2]?.[1].headers).get('Idempotency-Key')).toBe(initialKey);
  });

  it('F 預覽有焦點時第一次 Esc 取消語音，第二次才關閉', async () => {
    const speech = installFakeSpeechRecognition({ global: 'SpeechRecognition' });
    try {
      const { service } = setup();
      const user = await open();
      await upload(user);
      const entry = await screen.findByRole('button', { name: '檢查頁面' });
      await user.click(button('開始語音記帳'));
      await user.click(entry);
      const dialog = await screen.findByRole('dialog', { name: '逐頁預覽' });
      expect(service.preview.mock.lastCall?.[0]).toMatchObject({
        batchId: batch.id,
        documentId: doc.id,
      });
      fireEvent.keyDown(within(dialog).getByRole('button', { name: '完成檢查' }), {
        key: 'Escape',
      });
      expect(speech.latest().abortCalls).toBe(1);
      expect(dialog).toBeInTheDocument();
      expect(service.apply).not.toHaveBeenCalled();
      fireEvent.keyDown(within(dialog).getByRole('button', { name: '完成檢查' }), {
        key: 'Escape',
      });
      expect(dialog).not.toBeInTheDocument();
    } finally {
      speech.uninstall();
    }
  });

  it('G 使用者續辦的批次快照三次衝突後，仍重讀同一批', async () => {
    const { service } = setup();
    const other = { ...batch, id: 'second-batch', title: '待續辦批次' };
    service.listPage.mockResolvedValue({ items: [other], total: 1, limit: 20, page: 1 });
    service.review.mockResolvedValue({ ...view, batch: other });
    const user = await open();
    await user.click(await screen.findByRole('button', { name: '續辦 1 批' }));
    writeToken('offline-example');
    const send = vi
      .fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(reply({ errorCode: snapshot(other.id).errorCode }, 409))
      .mockResolvedValueOnce(reply({ errorCode: 'IMPORT_SNAPSHOT_CHANGED' }, 409))
      .mockResolvedValueOnce(reply({ errorCode: 'IMPORT_SNAPSHOT_CHANGED' }, 409))
      .mockResolvedValueOnce(reply({ ...view, batch: other }));
    vi.stubGlobal('fetch', send);
    const real = production.createProductionReviewService(ledger.id);
    service.review.mockImplementation((request: Parameters<ImportReviewService['review']>[0]) =>
      real.review(request),
    );
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await act(async () => {
      fireEvent.click(button('續辦 待續辦批次'));
      await vi.advanceTimersByTimeAsync(1000);
    });
    vi.useRealTimers();
    expect(send).toHaveBeenCalledTimes(3);
    await user.click(await screen.findByRole('button', { name: '重新讀取' }));
    await screen.findByRole('button', { name: '檢查頁面' });
    expect(
      send.mock.calls.map(([url, init]) => [
        new URL(url).pathname.split('/').at(-2),
        init.method ?? 'GET',
      ]),
    ).toEqual(Array.from({ length: 4 }, () => [other.id, 'GET']));
  });
});

/** 驗證面板在批次失效、文件改版及輪詢恢復時仍可繼續操作。 */
describe('T17c 第三輪', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    clearToken();
  });

  const pending = new File(['fictional'], '另一份待送.pdf', { type: 'application/pdf' });
  const expired = new ApiError(410, 'IMPORT_BATCH_EXPIRED', 'offline');
  const snapshot = new ApiError(409, 'IMPORT_SNAPSHOT_CHANGED', 'offline');
  const offline = new ApiError(503, 'INTERNAL_ERROR', 'offline');
  const document = { ...view.documents[0]!, contentVersion: 1 };
  const queued = { ...document, id: 'queued', name: '排隊中 PDF', state: 'queued' as const };

  function setList(service: ReturnType<typeof setup>['service'], items: (typeof batch)[]) {
    service.listPage.mockResolvedValue({ items, page: 1, total: items.length, limit: 20 });
    service.review.mockImplementation(({ batchId }: { batchId: string }) =>
      Promise.resolve({ ...view, batch: items.find(({ id }) => id === batchId) ?? batch }),
    );
  }

  it('R3-1 重讀已到期的續辦批次會解除面板鎖定', async () => {
    const { service } = setup();
    const other = { ...batch, id: 'other', title: '另一個批次' };
    setList(service, [batch, other]);
    const user = await open();
    await user.click(await screen.findByRole('button', { name: '續辦 2 批' }));
    fireEvent.drop(textbox(), { dataTransfer: { files: [pending] } });
    const before = service.review.mock.calls.length;
    service.listPage.mockResolvedValue({ items: [other], page: 1, total: 1, limit: 20 });
    service.review.mockRejectedValueOnce(snapshot).mockRejectedValueOnce(expired);
    await user.click(button('續辦 測試批次'));
    await user.click(await screen.findByRole('button', { name: '重新讀取' }));
    await screen.findByText('這筆匯入資料已到期、已清除或無法存取。');
    expect(button('移除 另一份待送.pdf')).toBeVisible();
    expect(button('送出')).toBeEnabled();
    await user.click(button('續辦 1 批'));
    await user.click(button('續辦 另一個批次'));
    await screen.findByRole('button', { name: '檢查頁面' });
    expect(service.review).toHaveBeenNthCalledWith(
      before + 1,
      expect.objectContaining({ batchId: batch.id }),
    );
    expect(service.review).toHaveBeenNthCalledWith(
      before + 2,
      expect.objectContaining({ batchId: batch.id }),
    );
    expect(service.review).toHaveBeenNthCalledWith(
      before + 3,
      expect.objectContaining({ batchId: other.id }),
    );
  });

  it('R3-2 已完成的批次失效不刪除尚未送出的新檔', async () => {
    const { service } = setup(true);
    setList(service, [batch]);
    const user = await open();
    await screen.findByRole('button', { name: '續辦 1 批' });
    writeToken('offline-example');
    const send = vi
      .fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(reply({ id: batch.id, version: 1 }, 201))
      .mockResolvedValueOnce(reply({ version: 2 }, 201))
      .mockResolvedValueOnce(reply({ id: 'new-upload', version: 1 }, 201))
      .mockResolvedValueOnce(reply({ version: 2 }, 201));
    vi.stubGlobal('fetch', send);
    attach();
    await user.click(button('送出'));
    await screen.findByRole('button', { name: '檢查頁面' });
    fireEvent.drop(textbox(), { dataTransfer: { files: [pending] } });
    await user.click(button('續辦 1 批'));
    service.review.mockRejectedValueOnce(expired);
    await user.click(button('續辦 測試批次'));
    await screen.findByText('這筆匯入資料已到期、已清除或無法存取。');
    expect(screen.queryByText(file.name)).toBeNull();
    expect(button('移除 另一份待送.pdf')).toBeVisible();
    const next = { ...batch, id: 'new-upload' };
    service.review.mockImplementation(({ batchId }: { batchId: string }) =>
      Promise.resolve({ ...view, batch: batchId === next.id ? next : batch }),
    );
    expect(button('送出')).toBeEnabled();
    await user.click(button('送出'));
    expect(service.review).toHaveBeenCalledWith(expect.objectContaining({ batchId: next.id }));
    const uploads = send.mock.calls.filter(([, init]) => init.body instanceof FormData);
    expect(
      uploads.map(([url, init]) => [
        new URL(url).pathname.split('/').at(-2),
        ((init.body as FormData).get('file') as File).name,
      ]),
    ).toEqual([
      [batch.id, file.name],
      [next.id, pending.name],
    ]);
  });

  it('R3-3 輪詢發現改版後不能提交舊版補件', async () => {
    const { service } = setup();
    const original = { ...document, state: 'paused' as const, error: 'IMPORT_DOCUMENT_REQUIRED' };
    const current = { ...view, documents: [queued, original] };
    const changed = { ...current, documents: [queued, { ...original, contentVersion: 2 }] };
    service.review.mockResolvedValue(current);
    const user = await open();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    attach();
    await user.click(button('送出'));
    await user.click(await screen.findByRole('button', { name: '補上原始文件' }));
    fireEvent.change(screen.getByLabelText('選擇附件'), { target: { files: [pending] } });
    expect(button('補上檔案')).toBeEnabled();
    service.review.mockResolvedValueOnce(changed);
    await act(async () => vi.advanceTimersByTimeAsync(2500));
    expect(screen.queryByRole('button', { name: '補上檔案' })).toBeNull();
    await user.click(button('補上原始文件'));
    fireEvent.change(screen.getByLabelText('選擇附件'), { target: { files: [pending] } });
    writeToken('offline-example');
    const send = vi
      .fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(reply({ id: batch.id, version: 6 }))
      .mockResolvedValueOnce(reply({ version: 7 }, 201))
      .mockResolvedValueOnce(reply(changed));
    vi.stubGlobal('fetch', send);
    await user.click(button('補上檔案'));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(3));
    const [url, init] = send.mock.calls[1]!;
    expect(new URL(url).pathname).toContain('/example/documents');
    expect(new Headers(init.headers).get('Import-Document-Version')).toBe('2');
    expect(((init.body as FormData).get('file') as File).name).toBe(pending.name);
  });

  it('R3-4 同意成功取得新快照後啟動輪詢並重新計數', async () => {
    const { service, real } = setup();
    const current = { ...view, documents: [queued, document] };
    const afterConsent = { ...view, documents: [queued, { ...document, state: 'queued' }] };
    service.review.mockResolvedValue(current);
    service.preview.mockResolvedValue({ ...preview, checked: true, allChecked: true });
    const user = await open();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    attach();
    await user.click(button('送出'));
    await user.click(await screen.findByRole('button', { name: '檢查頁面' }));
    await user.click(button('完成檢查'));
    await user.click(button('送給 Claude 辨識'));
    service.review.mockRejectedValue(offline);
    for (let i = 0; i < 3; i++) await act(async () => vi.advanceTimersByTimeAsync(2500));
    expect(button('重新讀取')).toBeEnabled();
    writeToken('offline-example');
    const send = vi
      .fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(reply({ consent: true }))
      .mockResolvedValueOnce(reply(afterConsent));
    vi.stubGlobal('fetch', send);
    service.apply.mockImplementation((...args) => real.apply(...args));
    await user.click(button('同意並送出'));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('button', { name: '重新讀取' })).toBeNull();
    const count = service.review.mock.calls.length;
    for (let i = 0; i < 2; i++) await act(async () => vi.advanceTimersByTimeAsync(2500));
    expect(service.review).toHaveBeenCalledTimes(count + 2);
    expect(screen.queryByRole('button', { name: '重新讀取' })).toBeNull();
    expect(service.review.mock.lastCall?.[0]).toMatchObject({ batchId: batch.id });
    await act(async () => vi.advanceTimersByTimeAsync(2500));
    expect(button('重新讀取')).toBeEnabled();
  });

  it.each([
    ['IMPORT_SNAPSHOT_CHANGED', 409],
    ['IMPORT_VERSION_CONFLICT', 409],
  ] as const)('R3-matrix 輪詢 %s 不會丟掉另一份文件已填欄位', async (code, status) => {
    const { service } = setup();
    service.review.mockResolvedValue({
      ...view,
      documents: [queued, { ...document, state: 'columns' }],
    });
    service.columns.mockResolvedValue({
      columns: ['日期測試', '金額測試'],
      fields: {},
      revision: 'draft-columns',
      sample: [],
    });
    const user = await open();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    attach();
    await user.click(button('送出'));
    await user.click(await screen.findByRole('button', { name: '檢查欄位' }));
    const dialog = screen.getByRole('dialog', { name: '檢查表格欄位' });
    await user.selectOptions(within(dialog).getByLabelText('日期欄'), '日期測試');
    await user.selectOptions(within(dialog).getByLabelText('金額欄'), '金額測試');
    for (let round = 0; round < 3; round++)
      service.review.mockRejectedValueOnce(new ApiError(status, code, 'offline'));
    const before = service.review.mock.calls.length;
    for (const round of [1, 2]) {
      await act(async () => vi.advanceTimersByTimeAsync(2500));
      expect(service.review).toHaveBeenCalledTimes(before + round);
      expect(screen.queryByRole('button', { name: '重新讀取' })).toBeNull();
      expect(screen.queryByText('無法讀取最新匯入進度。')).toBeNull();
    }
    await act(async () => vi.advanceTimersByTimeAsync(2500));
    expect(button('重新讀取')).toBeEnabled();
    expect(screen.getByText('無法讀取最新匯入進度。')).toBeVisible();
    await act(async () => vi.advanceTimersByTimeAsync(7500));
    expect(service.review).toHaveBeenCalledTimes(before + 3);
    await user.click(button('重新讀取'));
    expect(service.review).toHaveBeenCalledTimes(before + 4);
    expect(screen.queryByRole('button', { name: '重新讀取' })).toBeNull();
    expect(screen.queryByText('無法讀取最新匯入進度。')).toBeNull();
    expect(within(dialog).getByLabelText('日期欄')).toHaveValue('日期測試');
    expect(within(dialog).getByLabelText('金額欄')).toHaveValue('金額測試');
    const submit = within(dialog).getByRole('button', { name: '套用欄位' });
    expect(submit).toBeEnabled();
    await user.click(submit);
    expect(service.apply.mock.calls[0]?.slice(0, 2)).toEqual([
      expect.objectContaining({ batchId: batch.id }),
      expect.objectContaining({
        revision: 'draft-columns',
        fields: { date: '日期測試', amount: '金額測試' },
      }),
    ]);
  });
  it('R4-2 同批續辦重試成功後舊同意作廢', async () => {
    const { service } = setup();
    setList(service, [batch]);
    service.preview.mockResolvedValue({ ...preview, allChecked: true, checked: true });
    const user = await open();
    attach();
    await user.click(button('送出'));
    await user.click(await screen.findByRole('button', { name: '檢查頁面' }));
    await user.click(button('完成檢查'));
    await user.click(button('送給 Claude 辨識'));
    await user.click(button('續辦 1 批'));
    service.review.mockRejectedValueOnce(offline);
    await user.click(button('續辦 測試批次'));
    await user.click(await screen.findByRole('button', { name: '重新讀取' }));
    await waitFor(() => expect(button('檢查頁面')).toBeEnabled());
    expect(screen.queryByRole('button', { name: '送給 Claude 辨識' })).toBeNull();
    expect(screen.queryByRole('button', { name: '同意並送出' })).toBeNull();
    expect(service.apply).not.toHaveBeenCalled();
  });

  it('R4-3 補件讀批次明細 404 後不能再送同批', async () => {
    const { service } = setup();
    service.review.mockResolvedValue({
      ...view,
      documents: [{ ...document, error: 'IMPORT_DOCUMENT_REQUIRED', state: 'paused' }],
    });
    const user = await open();
    attach();
    await user.click(button('送出'));
    await user.click(await screen.findByRole('button', { name: '補上原始文件' }));
    fireEvent.change(screen.getByLabelText('選擇附件'), { target: { files: [pending] } });
    writeToken('offline-example');
    const send = vi
      .fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(reply({ errorCode: 'NOT_FOUND' }, 404));
    vi.stubGlobal('fetch', send);
    await user.click(button('補上檔案'));
    await screen.findByText('這筆匯入資料已到期、已清除或無法存取。');
    expect(screen.queryByRole('button', { name: '補上檔案' })).toBeNull();
    expect(screen.queryByRole('button', { name: '補上原始文件' })).toBeNull();
    expect(
      send.mock.calls.map(([url, init]) => [
        new URL(url).pathname.split('/').at(-1),
        init.method ?? 'GET',
      ]),
    ).toEqual([[batch.id, 'GET']]);
  });
});

/** 透過面板的實際按鈕，記錄寫入失敗到下一步的請求順序。 */
describe('R4 寫入組合／面板', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    clearToken();
  });
  const flows = [
    {
      entry: '面板上傳',
      path: '/documents',
      buttonName: '送出',
      documentMissing: false,
      hasKey: true,
    },
    {
      entry: '檢查',
      path: '/redactions',
      buttonName: '已檢查這一頁',
      documentMissing: true,
      hasKey: false,
    },
    {
      entry: '同意',
      path: '/consents',
      buttonName: '同意並送出',
      documentMissing: true,
      hasKey: false,
    },
    {
      entry: '欄位對應',
      path: '/columns',
      buttonName: '套用欄位',
      documentMissing: true,
      hasKey: false,
    },
    {
      entry: '補件',
      path: '/documents',
      buttonName: '補上檔案',
      documentMissing: true,
      hasKey: true,
    },
    {
      entry: '文件重試',
      path: '/retries',
      buttonName: '重新準備文件',
      documentMissing: true,
      hasKey: true,
    },
  ] as const;
  const cases = flows.flatMap((flow) =>
    writeFailures
      .filter(({ failure }) => flow.documentMissing || failure !== '文件 404')
      .map((failure) => ({ ...flow, ...failure })),
  );
  it.each(cases)(
    '$entry／$failure',
    async ({ entry, path, buttonName, failure, status, errorCode, hasKey }) => {
      const { service, real } = setup(true);
      service.review.mockImplementation((request: Parameters<ImportReviewService['review']>[0]) =>
        real.review(request),
      );
      service.preview.mockImplementation((...args: Parameters<ImportReviewService['preview']>) =>
        real.preview(...args),
      );
      service.columns.mockImplementation((...args: Parameters<ImportReviewService['columns']>) =>
        real.columns(...args),
      );
      service.apply.mockImplementation((...args) => real.apply(...args));
      writeToken('offline-example');
      const upload = entry === '面板上傳';
      const terminal = (!upload && status === 410) || (upload && [404, 410].includes(status));
      const columns = {
        columns: ['日期測試', '金額測試'],
        fields: {},
        sample: [],
        revision: 'columns-v1',
      };
      const doc = {
        ...view.documents[0]!,
        state:
          entry === '欄位對應'
            ? 'columns'
            : entry === '補件'
              ? 'paused'
              : entry === '文件重試'
                ? 'failed'
                : 'preview',
        contentVersion: 1,
        error: entry === '補件' ? 'IMPORT_DOCUMENT_REQUIRED' : null,
      };
      const revised = { ...doc, state: 'ready', contentVersion: 2, error: null };
      const sent = new File(['fictional'], '新待送.pdf', { type: 'application/pdf' });
      let failing = false;
      let attempted = false;
      let created = 0;
      const trace: ReturnType<typeof importRequestTrace>[] = [];
      const send = vi.fn((url: string, init: RequestInit) => {
        const item = importRequestTrace(url, init);
        trace.push(item);
        if (item.path.endsWith('/import-batches'))
          return Promise.resolve(
            reply({ id: ++created === 1 ? batch.id : 'fresh', version: 1 }, 201),
          );
        if (item.method === 'POST' && item.path.endsWith(path) && failing && !attempted) {
          attempted = true;
          return Promise.resolve(reply({ errorCode }, status));
        }
        if (item.path.endsWith('/reviews')) {
          if (attempted && failure === '批次 404' && !upload && item.batchId === batch.id)
            return Promise.resolve(reply({ errorCode: 'NOT_FOUND' }, 404));
          return Promise.resolve(
            reply({
              ...view,
              batch: { ...batch, id: item.batchId },
              documents: attempted
                ? [{ ...revised, id: failure === '文件 404' ? 'other-doc' : doc.id }]
                : [doc],
            }),
          );
        }
        if (item.path.endsWith('/pages') || item.path.endsWith('/redactions'))
          return Promise.resolve(
            reply({ ...preview, allChecked: entry === '同意', checked: entry === '同意' }),
          );
        if (item.path.endsWith('/columns') && item.method === 'GET')
          return Promise.resolve(reply(columns));
        return Promise.resolve(reply({ id: item.batchId, version: 2 }, 201));
      });
      vi.stubGlobal('fetch', send);
      const user = await open();
      attach();
      if (!upload) {
        await user.click(button('送出'));
        await waitFor(() => expect(send).toHaveBeenCalledTimes(3));
        await waitFor(() => expect(button('加入附件')).toBeEnabled());
        fireEvent.drop(textbox(), { dataTransfer: { files: [sent] } });
        if (entry === '檢查' || entry === '同意') {
          await user.click(button('檢查頁面'));
          if (entry === '同意') {
            await user.click(button('完成檢查'));
            await user.click(button('送給 Claude 辨識'));
          }
        } else if (entry === '欄位對應') {
          await user.click(button('檢查欄位'));
          await user.selectOptions(screen.getByLabelText('日期欄'), '日期測試');
          await user.selectOptions(screen.getByLabelText('金額欄'), '金額測試');
        } else if (entry === '補件') {
          await user.click(button('補上原始文件'));
          fireEvent.change(screen.getByLabelText('選擇附件'), { target: { files: [file] } });
        }
      }
      const submit = () =>
        entry === '檢查' ? screen.getByRole('checkbox', { name: buttonName }) : button(buttonName);
      const first = trace.length;
      failing = true;
      await user.click(submit());
      const firstWrite = trace
        .slice(first)
        .find(({ method, path: requested }) => method === 'POST' && requested.endsWith(path));
      expect(firstWrite).toMatchObject({ method: 'POST', batchId: batch.id });
      expect(firstWrite?.path).toMatch(new RegExp(path + '$'));
      if (!upload) expect(button('移除 新待送.pdf')).toBeVisible();
      if (status === 503) {
        await waitFor(() => expect(submit()).toBeEnabled());
        if (entry === '欄位對應') {
          expect(screen.getByLabelText('日期欄')).toHaveValue('日期測試');
          expect(screen.getByLabelText('金額欄')).toHaveValue('金額測試');
        }
        const before = trace.length;
        await user.click(submit());
        expect(trace[before]).toEqual(firstWrite);
        if (hasKey) expect(firstWrite?.key).toEqual(expect.any(String));
        return;
      }
      const automatic = status === 409 && failure === '409 版本';
      if (!terminal && !automatic) {
        const recovery = await screen.findByRole('button', { name: '重新讀取' });
        expect(
          trace.slice(first).filter(({ method, path: p }) => method === 'POST' && p.endsWith(path)),
        ).toHaveLength(1);
        if (entry === '檢查')
          expect(screen.queryByRole('checkbox', { name: buttonName })).toBeNull();
        else if (!upload && entry !== '文件重試')
          expect(screen.queryByRole('button', { name: buttonName })).toBeNull();
        else expect(submit()).toBeDisabled();
        const before = trace.length;
        await user.click(recovery);
        expect(trace[before]).toMatchObject({
          method: 'GET',
          batchId: batch.id,
        });
        expect(trace[before]?.path).toMatch(/\/reviews$/);
      }
      if (terminal || failure === '批次 404') {
        expect(screen.queryByRole('button', { name: '重新讀取' })).toBeNull();
        if (upload) fireEvent.drop(textbox(), { dataTransfer: { files: [sent] } });
        await waitFor(() => expect(button('送出')).toBeEnabled());
        const before = trace.length;
        await user.click(button('送出'));
        expect(trace.slice(before).map(({ method, batchId }) => [method, batchId])).toEqual([
          ['POST', ''],
          ['POST', 'fresh'],
          ['GET', 'fresh'],
        ]);
      } else {
        await screen.findByRole('button', { name: '開始核對' });
        expect(trace.at(-1)).toMatchObject({
          method: 'GET',
          batchId: batch.id,
        });
        expect(trace.at(-1)?.path).toMatch(/\/reviews$/);
        if (!upload) expect(button('移除 新待送.pdf')).toBeVisible();
      }
    },
  );
});
