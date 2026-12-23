/** 用虛構的匯入回應驗證面板的同意與請求隔離。 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { LedgerSummary } from '@ledger/shared';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComponentProps } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PageToolbarSlotProvider } from '../../app/PageToolbarSlotProvider';
import { usePageToolbarSlot } from '../../app/PageToolbarSlotContext';
import { RightPanel } from '../../app/RightPanel';
import { RightPanelProvider } from '../../app/RightPanelProvider';
import { ApiError } from '../../lib/api-client';
import { AuthContext } from '../auth/auth-context';
import { ImportReviewProvider } from '../import-review/ImportReviewProvider';
import * as production from '../import-review/production-review-service';
import {
  INITIAL_SCOPE,
  type DocumentPreview,
  type ImportReviewService,
  type ReviewView,
} from '../import-review/review-service';
import { AiAssistant } from './AiAssistant';
import { AiSessionProvider } from './ai-session';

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
  batchTotals: { sourceRows: 0, drafts: 0, booked: 0 },
  counts: { all: 0, ready: 0, missing: 0, duplicate: 0, match: 0, issue: 0, skipped: 0, booked: 0 },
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

function setup() {
  const probe = vi.spyOn(production, 'probeImport').mockResolvedValue('open');
  const service = {
    ...production.createProductionReviewService(ledger.id),
    listPage: vi.fn().mockResolvedValue({ items: [], page: 1, total: 0, limit: 20 }),
    upload: vi.fn<ImportReviewService['upload']>().mockResolvedValue(batch),
    review: vi.fn().mockResolvedValue(view),
    preview: vi.fn().mockResolvedValue(preview),
    columns: vi.fn(),
    apply: vi.fn().mockResolvedValue(view),
  };
  const queryClient = new QueryClient();
  function App({
    current = ledger,
    token = 'fictional-token',
  }: {
    current?: LedgerSummary;
    token?: string | null;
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
                    <RightPanel />
                    <AiAssistant ledger={current} activeDraftKey={null} onSelect={() => {}} />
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
    probe,
    change: (props: ComponentProps<typeof App>) => result.rerender(<App {...props} />),
  };
}

const button = (name: string) => screen.getByRole('button', { name });
const textbox = () => screen.getByRole('textbox', { name: '用一句話記帳' });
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
    expect(button('查看外傳說明')).toBeDisabled();
    expect(service.apply).toHaveBeenCalledTimes(0);
    service.preview.mockResolvedValue({ ...preview, checked: true, allChecked: true });
    await user.click(button('檢查頁面'));
    dialog = await screen.findByRole('dialog', { name: '逐頁預覽' });
    await user.click(within(dialog).getByRole('button', { name: '完成檢查' }));
    expect(button('檢查頁面')).toHaveFocus();
    expect(screen.getByText('已檢查 2／2 頁')).toBeInTheDocument();
    await user.click(button('查看外傳說明'));
    expect(screen.getByText(/這次送 2 頁，每次最多 4 頁/)).toBeInTheDocument();
    expect(service.apply).toHaveBeenCalledTimes(0);
    await user.click(button('同意外傳'));
    expect(service.apply).toHaveBeenCalledTimes(1);
    expect(service.preview).toHaveBeenCalledTimes(2);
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
    await user.click(button('查看外傳說明'));
    await user.click(button('同意外傳'));
    await waitFor(() => expect(service.review).toHaveBeenCalledTimes(2));
    expect(service.apply).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: '同意外傳' })).not.toBeInTheDocument();
    expect(button('查看外傳說明')).toBeDisabled();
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
    await user.click(button('查看外傳說明'));
    expect(button('同意外傳')).toBeInTheDocument();
    if (reason === '登出') change({ token: null });
    else if (reason === '失去權限') change({ current: { ...ledger, role: 'VIEWER' } });
    else change({ current: { ...ledger, id: 'other' } });
    if (reason === '切回') change({});
    expect(screen.queryByRole('button', { name: '同意外傳' })).not.toBeInTheDocument();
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
    expect(screen.getByRole('link', { name: '匯入紀錄' })).toBeVisible();
  });

  it('欄位檢查只讀取遮蔽樣本，同意後才要求 AI 建議', async () => {
    const { service } = setup();
    const user = await open();
    service.review.mockResolvedValue({
      ...view,
      documents: [{ ...view.documents[0], state: 'columns' }],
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
    expect(within(dialog).queryByRole('button', { name: '同意外傳並取得建議' })).toBeNull();
    await user.click(within(dialog).getByRole('button', { name: '關閉' }));
    await user.click(button('查看欄位建議外傳說明'));
    expect(service.columns).toHaveBeenCalledTimes(1);
    expect(service.columns.mock.calls[0]?.[1]).toBeUndefined();
    await user.click(button('同意外傳並取得建議'));
    expect(service.columns).toHaveBeenCalledTimes(2);
    expect(service.columns.mock.calls[1]?.[1]).toBe('table');
  });
});
