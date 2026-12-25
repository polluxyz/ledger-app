import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ParseTransactionRequest, ParseTransactionResponse } from '@ledger/shared';
import { ApiError } from '../../lib/api-client';
import { clearToken, writeToken } from '../../lib/token-storage';
import { AiSessionProvider, useAiSession } from './ai-session';

const mocks = vi.hoisted(() => ({
  token: 'token-a',
  userId: 'user-a',
  authenticated: true,
  parse:
    vi.fn<
      (request: ParseTransactionRequest, signal?: AbortSignal) => Promise<ParseTransactionResponse>
    >(),
  mutateAsync: vi.fn<(input: { idempotencyKey?: string }) => Promise<unknown>>(),
}));

vi.mock('../auth/use-auth', () => ({
  useAuth: () => ({
    token: mocks.authenticated ? mocks.token : null,
    isAuthenticated: mocks.authenticated,
  }),
}));
vi.mock('../auth/use-current-user', () => ({
  useCurrentUser: () => ({
    data: mocks.authenticated ? { id: mocks.userId } : undefined,
  }),
}));
vi.mock('../transactions/use-transactions', () => ({
  useCreateTransactionForLedger: () => ({ mutateAsync: mocks.mutateAsync }),
}));
vi.mock('./use-ai-parse', () => ({ useAiParse: () => ({ parse: mocks.parse }) }));
vi.mock('../ledgers/use-ledgers', () => ({
  ledgersKey: () => ['ledgers', true],
  readLedgers: () =>
    Promise.resolve([
      { id: 'ledger-a', role: 'OWNER', archivedAt: null },
      { id: 'ledger-b', role: 'EDITOR', archivedAt: null },
    ]),
}));

const firstDraft = {
  ledgerId: 'ledger-a',
  type: 'EXPENSE',
  amount: 6000,
  date: '2026-10-23',
  title: '早餐',
  categoryId: 'category-a',
  newCategoryName: null,
  accountId: 'account-a',
  toAccountId: null,
  accountCandidateIds: [] as string[],
  toAccountCandidateIds: [] as string[],
} as const;
const secondDraft = { ...firstDraft, title: '午餐' } as const;
const lateDraft = { ...firstDraft, ledgerId: 'ledger-b', title: '機票' } as const;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function snapshot() {
  const state = screen.getByTestId('ai-session-state').textContent;
  return JSON.parse(state ?? '{}') as {
    text: string;
    error: string | null;
    isParsing: boolean;
    drafts: string[];
    idempotencyKeys: string[];
    draftErrors: (string | null)[];
    writingKey: string | null;
    busyKeys: string[];
    isConfirmingAll: boolean;
  };
}

function SessionControls({ formKey = 'ai-draft-1' }: { formKey?: string } = {}) {
  const session = useAiSession();
  return (
    <>
      <button type="button" onClick={() => void session.parse('早餐 60 現金', 'ledger-a')}>
        解析
      </button>
      <button type="button" onClick={() => void session.parse('新句子 100 現金', 'ledger-a')}>
        再解析
      </button>
      <button type="button" onClick={() => session.resetConversation()}>
        清除對話
      </button>
      <button type="button" onClick={() => void session.confirmDraft('ai-draft-1')}>
        確認第一筆
      </button>
      <button type="button" onClick={() => void session.retypeDraft('ai-draft-1', 'TRANSFER')}>
        改成轉帳
      </button>
      <button type="button" onClick={() => void session.confirmDraft('ai-draft-1', 'ai-draft-1')}>
        編輯中確認第一筆
      </button>
      <button
        type="button"
        onClick={() => void session.confirmAll(null, ['ai-draft-1', 'ai-draft-2'])}
      >
        全部確認
      </button>
      <button type="button" onClick={() => session.discardDraft('ai-draft-1')}>
        移除第一筆
      </button>
      <button type="button" onClick={() => session.discardDraft('ai-draft-2')}>
        移除第二筆
      </button>
      <button type="button" onClick={() => session.removeSavedDraft('ai-draft-1')}>
        儲存第一筆
      </button>
      <button type="button" onClick={() => session.markDraftSaving(formKey, true)}>
        表單開始送出
      </button>
      <button type="button" onClick={() => session.markDraftSaving(formKey, false)}>
        表單送出結束
      </button>
      <output data-testid="ai-session-state">
        {JSON.stringify({
          text: session.text,
          error: session.error,
          isParsing: session.isParsing,
          drafts: session.drafts.map(({ key }) => key),
          idempotencyKeys: session.drafts.map(({ idempotencyKey }) => idempotencyKey),
          draftErrors: session.drafts.map(({ error }) => error ?? null),
          writingKey: session.writingKey,
          busyKeys: [...session.busyKeys],
          isConfirmingAll: session.isConfirmingAll,
        })}
      </output>
    </>
  );
}

function Harness({ children, ledgerId }: { children: ReactNode; ledgerId?: string }) {
  return <AiSessionProvider activeLedgerId={ledgerId}>{children}</AiSessionProvider>;
}

function renderControls() {
  return render(
    <Harness>
      <SessionControls />
    </Harness>,
  );
}

function setParseDrafts(...drafts: ParseTransactionResponse['drafts']) {
  mocks.parse.mockResolvedValueOnce({ drafts } satisfies ParseTransactionResponse);
}

/** 驗證草稿各自的防重鍵與錯誤訊息；以模擬解析及寫入回應檢查重試和重新解析。 */
describe('SC-IK13 草稿防重鍵', () => {
  beforeEach(() => {
    writeToken(mocks.token);
    mocks.parse.mockReset();
    mocks.mutateAsync.mockReset().mockResolvedValue(undefined);
  });

  it.each([
    [new ApiError(408, 'TIMEOUT', 'timeout'), '尚未確認，請重試'],
    [new ApiError(503, 'INTERNAL_ERROR', 'unavailable'), '尚未確認，請重試'],
    [new ApiError(409, 'IDEMPOTENCY_KEY_REUSED', 'reused'), '已記錄過'],
    [new ApiError(409, 'IDEMPOTENCY_RESOURCE_DELETED', 'deleted'), '這筆已刪除'],
    [new ApiError(400, 'VALIDATION_FAILED', 'invalid'), '寫入失敗，請稍後再試。'],
  ])('草稿寫入失敗後保留草稿並顯示錯誤', async (error, message) => {
    const user = userEvent.setup();
    setParseDrafts(firstDraft);
    mocks.mutateAsync.mockRejectedValueOnce(error);
    renderControls();
    await user.click(screen.getByRole('button', { name: '解析' }));
    await waitFor(() => expect(snapshot().drafts).toHaveLength(1));
    const key = snapshot().idempotencyKeys[0];
    await user.click(screen.getByRole('button', { name: '確認第一筆' }));
    await waitFor(() => expect(snapshot().draftErrors[0]).toBe(message));
    expect(snapshot().idempotencyKeys).toEqual([key]);
  });
  it('每筆草稿使用不同鍵，失敗重試與全部確認保留鍵，重新解析換鍵', async () => {
    const user = userEvent.setup();
    setParseDrafts(firstDraft, secondDraft);
    mocks.mutateAsync.mockRejectedValueOnce(new TypeError('network'));
    renderControls();
    await user.click(screen.getByRole('button', { name: '解析' }));
    await waitFor(() => expect(snapshot().drafts).toHaveLength(2));
    const keys = snapshot().idempotencyKeys;
    expect(keys[0]).not.toBe(keys[1]);
    await user.click(screen.getByRole('button', { name: '確認第一筆' }));
    await waitFor(() => expect(snapshot().draftErrors[0]).toBe('尚未確認，請重試'));
    expect(mocks.mutateAsync.mock.calls.at(-1)?.[0].idempotencyKey).toBe(keys[0]);
    await user.click(screen.getByRole('button', { name: '全部確認' }));
    await waitFor(() => expect(snapshot().drafts).toHaveLength(0));
    expect(mocks.mutateAsync.mock.calls.slice(-2).map(([input]) => input.idempotencyKey)).toEqual(
      keys,
    );
    setParseDrafts(firstDraft);
    await user.click(screen.getByRole('button', { name: '再解析' }));
    await waitFor(() => expect(snapshot().drafts).toHaveLength(1));
    expect(keys).not.toContain(snapshot().idempotencyKeys[0]);
  });
});

/**
 * 驗證 AI session 的路由外狀態生命週期、使用者世代隔離，以及解析和交易寫入的同步鎖。
 * 以可控 Promise 模擬換頁、登出與延遲 API 回應，避免測試只依賴按鈕的 disabled 狀態。
 */
describe('AI session', () => {
  beforeEach(() => {
    mocks.token = 'token-a';
    writeToken(mocks.token);
    mocks.userId = 'user-a';
    mocks.authenticated = true;
    mocks.parse.mockReset();
    mocks.mutateAsync.mockReset().mockResolvedValue(undefined);
  });

  it('AP-21 新對話釋放前一輪的進場紀錄', () => {
    const { result } = renderHook(useAiSession, { wrapper: Harness });
    const file = new File([''], 'old.pdf');
    const history = result.current.assistantMotionHistory;
    history.seen.add('draft:old');
    history.seenFiles.add(file);
    act(() => result.current.resetConversation());
    expect(history.seen.size).toBe(0);
    expect(history.seenFiles.has(file)).toBe(false);
  });

  it('AP-20 清除對話後，晚到的文字整理不會產生草稿', async () => {
    const late = deferred<ParseTransactionResponse>();
    mocks.parse.mockReturnValueOnce(late.promise);
    const user = userEvent.setup();
    renderControls();
    await user.click(screen.getByRole('button', { name: '解析' }));
    expect(snapshot().isParsing).toBe(true);
    await user.click(screen.getByRole('button', { name: '清除對話' }));
    await act(() => {
      late.resolve({ drafts: [firstDraft] });
      return late.promise;
    });
    expect(snapshot()).toMatchObject({ drafts: [], error: null, isParsing: false });
    expect(mocks.parse.mock.calls[0]?.[1]?.aborted).toBe(true);
  });

  it('W250 clears a draft after ×, after a successful confirm, on logout or user change, and on a fresh page lifetime', async () => {
    const user = userEvent.setup();
    const view = renderControls();
    setParseDrafts(firstDraft, secondDraft);
    await user.click(screen.getByRole('button', { name: '解析' }));
    await waitFor(() => expect(snapshot().drafts).toEqual(['ai-draft-1', 'ai-draft-2']));

    await user.click(screen.getByRole('button', { name: '確認第一筆' }));
    await waitFor(() => expect(snapshot().drafts).toEqual(['ai-draft-2']));
    await user.click(screen.getByRole('button', { name: '移除第二筆' }));
    expect(snapshot().drafts).toEqual([]);

    // 使用者 id 改變時整份共用草稿清空。
    setParseDrafts(firstDraft, secondDraft);
    await user.click(screen.getByRole('button', { name: '再解析' }));
    await waitFor(() => expect(snapshot().drafts).toEqual(['ai-draft-3', 'ai-draft-4']));
    mocks.token = 'token-b';
    mocks.userId = 'user-b';
    mocks.authenticated = true;
    view.rerender(
      <Harness>
        <SessionControls />
      </Harness>,
    );
    await waitFor(() => expect(snapshot().drafts).toEqual([]));

    setParseDrafts(firstDraft);
    await user.click(screen.getByRole('button', { name: '解析' }));
    await waitFor(() => expect(snapshot().drafts).toEqual(['ai-draft-5']));
    view.unmount();
    renderControls();
    expect(snapshot().drafts).toEqual([]);
  });

  it('drops parse responses from an old user generation', async () => {
    const user = userEvent.setup();
    const request = deferred<ParseTransactionResponse>();
    mocks.parse.mockReturnValueOnce(request.promise);
    const view = renderControls();

    await user.click(screen.getByRole('button', { name: '解析' }));
    expect(snapshot().isParsing).toBe(true);
    mocks.token = 'token-b';
    mocks.userId = 'user-b';
    mocks.authenticated = true;
    view.rerender(
      <Harness>
        <SessionControls />
      </Harness>,
    );
    await waitFor(() => expect(snapshot().isParsing).toBe(false));
    await act(async () => {
      request.resolve({ drafts: [firstDraft] });
      await request.promise;
    });
    expect(snapshot().drafts).toEqual([]);
    expect(snapshot().error).toBeNull();
  });

  it('AP-09 drops a delayed response even after switching back to the original ledger', async () => {
    const user = userEvent.setup();
    const request = deferred<ParseTransactionResponse>();
    setParseDrafts(firstDraft);
    mocks.parse.mockReturnValueOnce(request.promise);
    const view = render(
      <Harness ledgerId="ledger-a">
        <SessionControls />
      </Harness>,
    );
    await user.click(screen.getByRole('button', { name: '解析' }));
    await waitFor(() => expect(snapshot().drafts).toEqual(['ai-draft-1']));
    await user.click(screen.getByRole('button', { name: '再解析' }));
    expect(snapshot().isParsing).toBe(true);
    view.rerender(
      <Harness ledgerId="ledger-b">
        <SessionControls />
      </Harness>,
    );
    view.rerender(
      <Harness ledgerId="ledger-a">
        <SessionControls />
      </Harness>,
    );
    await act(async () => {
      request.resolve({ drafts: [lateDraft] });
      await request.promise;
    });
    expect(snapshot().drafts).toEqual(['ai-draft-1']);
    expect(snapshot().text).toBe('');
    expect(snapshot().isParsing).toBe(false);
  });

  it('AP-04 blocks pending, obsolete and unreviewed drafts from confirmation', async () => {
    const user = userEvent.setup();
    setParseDrafts(firstDraft);
    const pending = deferred<ParseTransactionResponse>();
    mocks.parse.mockReturnValueOnce(pending.promise);
    renderControls();
    await user.click(screen.getByRole('button', { name: '解析' }));
    await waitFor(() => expect(snapshot().drafts).toEqual(['ai-draft-1']));
    await user.click(screen.getByRole('button', { name: '改成轉帳' }));
    await user.click(screen.getByRole('button', { name: '確認第一筆' }));
    await user.click(screen.getByRole('button', { name: '全部確認' }));
    expect(mocks.mutateAsync).not.toHaveBeenCalled();

    await act(async () => {
      pending.resolve({
        drafts: [{ ...firstDraft, type: 'TRANSFER', categoryId: null, toAccountId: 'account-b' }],
      });
      await pending.promise;
    });
    expect(snapshot().drafts).toEqual(['ai-draft-2']);
    await user.click(screen.getByRole('button', { name: '確認第一筆' }));
    await user.click(screen.getByRole('button', { name: '全部確認' }));
    expect(mocks.parse).toHaveBeenCalledTimes(2);
    expect(mocks.mutateAsync).not.toHaveBeenCalled();
  });

  it('shares the write lock with draft form saves and excludes the draft currently open for editing', async () => {
    const user = userEvent.setup();
    renderControls();
    setParseDrafts(firstDraft);
    await user.click(screen.getByRole('button', { name: '解析' }));
    await waitFor(() => expect(snapshot().drafts).toEqual(['ai-draft-1']));

    await user.click(screen.getByRole('button', { name: '表單開始送出' }));
    expect(snapshot().writingKey).toBe('ai-draft-1');
    await user.click(screen.getByRole('button', { name: '確認第一筆' }));
    expect(mocks.mutateAsync).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: '表單送出結束' }));
    await user.click(screen.getByRole('button', { name: '編輯中確認第一筆' }));
    expect(mocks.mutateAsync).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: '確認第一筆' }));
    await waitFor(() => expect(mocks.mutateAsync).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(snapshot().drafts).toEqual([]));
  });

  it('T17g 草稿清除後，舊表單無法取得送出鎖', async () => {
    const user = userEvent.setup();
    renderControls();
    setParseDrafts(firstDraft);
    await user.click(screen.getByRole('button', { name: '解析' }));
    await waitFor(() => expect(snapshot().drafts).toEqual(['ai-draft-1']));
    await user.click(screen.getByRole('button', { name: '清除對話' }));
    await user.click(screen.getByRole('button', { name: '表單開始送出' }));
    expect(snapshot().writingKey).toBeNull();
  });

  it.each([
    { action: '登出', nextToken: null },
    { action: '換帳號', nextToken: 'token-b' },
  ])('修正 7｜其他分頁$action後，事件抵達前也不採用舊的表單成功回應', async ({ nextToken }) => {
    const user = userEvent.setup();
    setParseDrafts(firstDraft);
    render(
      <Harness>
        <SessionControls formKey="ai-draft-1" />
      </Harness>,
    );
    await user.click(screen.getByRole('button', { name: '解析' }));
    await waitFor(() => expect(snapshot().drafts).toEqual(['ai-draft-1']));
    await user.click(screen.getByRole('button', { name: '表單開始送出' }));
    expect(snapshot().writingKey).toBe('ai-draft-1');

    if (nextToken === null) clearToken();
    else writeToken(nextToken);
    await user.click(screen.getByRole('button', { name: '儲存第一筆' }));
    expect(snapshot().drafts).toEqual(['ai-draft-1']);
    await user.click(screen.getByRole('button', { name: '表單送出結束' }));
    expect(snapshot().writingKey).toBeNull();
  });

  it('keeps the write lock after its page unmounts until the request ends', async () => {
    const user = userEvent.setup();
    const request = deferred<void>();
    mocks.mutateAsync.mockReturnValueOnce(request.promise);
    setParseDrafts(firstDraft);

    function SwitchablePage() {
      const [page, setPage] = useState('home');
      return (
        <>
          <button type="button" onClick={() => setPage('transactions')}>
            換頁
          </button>
          <div key={page}>
            <SessionControls />
          </div>
        </>
      );
    }

    render(
      <Harness>
        <SwitchablePage />
      </Harness>,
    );
    await user.click(screen.getByRole('button', { name: '解析' }));
    await waitFor(() => expect(snapshot().drafts).toEqual(['ai-draft-1']));
    await user.click(screen.getByRole('button', { name: '確認第一筆' }));
    await waitFor(() => expect(mocks.mutateAsync).toHaveBeenCalledTimes(1));
    await user.click(screen.getByRole('button', { name: '換頁' }));
    await user.click(screen.getByRole('button', { name: '確認第一筆' }));
    expect(mocks.mutateAsync).toHaveBeenCalledTimes(1);
    expect(snapshot().writingKey).toBe('ai-draft-1');

    request.resolve(undefined);
    await waitFor(() => expect(snapshot().writingKey).toBeNull());
  });

  it('fixes the confirm-all candidate list before later parses add drafts', async () => {
    const user = userEvent.setup();
    const firstWrite = deferred<void>();
    const secondWrite = deferred<void>();
    mocks.mutateAsync
      .mockReturnValueOnce(firstWrite.promise)
      .mockReturnValueOnce(secondWrite.promise);
    mocks.parse
      .mockResolvedValueOnce({ drafts: [firstDraft, secondDraft] })
      .mockResolvedValueOnce({ drafts: [lateDraft] });
    renderControls();

    await user.click(screen.getByRole('button', { name: '解析' }));
    await waitFor(() => expect(snapshot().drafts).toEqual(['ai-draft-1', 'ai-draft-2']));
    await user.click(screen.getByRole('button', { name: '全部確認' }));
    await waitFor(() => expect(mocks.mutateAsync).toHaveBeenCalledTimes(1));
    expect(snapshot().isConfirmingAll).toBe(true);

    await user.click(screen.getByRole('button', { name: '再解析' }));
    await waitFor(() =>
      expect(snapshot().drafts).toEqual(['ai-draft-1', 'ai-draft-2', 'ai-draft-3']),
    );
    firstWrite.resolve(undefined);
    await waitFor(() => expect(mocks.mutateAsync).toHaveBeenCalledTimes(2));
    secondWrite.resolve(undefined);
    await waitFor(() => expect(snapshot().isConfirmingAll).toBe(false));
    expect(snapshot().drafts).toEqual(['ai-draft-3']);
    expect(mocks.mutateAsync).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ ledgerId: 'ledger-a' }),
    );
    expect(mocks.mutateAsync).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ ledgerId: 'ledger-a' }),
    );
  });

  it('stops confirm-all after logout before sending the next draft', async () => {
    const user = userEvent.setup();
    const firstWrite = deferred<void>();
    mocks.mutateAsync.mockReturnValueOnce(firstWrite.promise);
    setParseDrafts(firstDraft, secondDraft);
    const view = renderControls();

    await user.click(screen.getByRole('button', { name: '解析' }));
    await waitFor(() => expect(snapshot().drafts).toEqual(['ai-draft-1', 'ai-draft-2']));
    await user.click(screen.getByRole('button', { name: '全部確認' }));
    await waitFor(() => expect(mocks.mutateAsync).toHaveBeenCalledTimes(1));

    mocks.authenticated = false;
    view.rerender(
      <Harness>
        <SessionControls />
      </Harness>,
    );
    await waitFor(() => expect(snapshot().drafts).toEqual([]));
    firstWrite.resolve(undefined);
    await waitFor(() => expect(snapshot().writingKey).toBeNull());
    expect(mocks.mutateAsync).toHaveBeenCalledTimes(1);
    expect(snapshot().isConfirmingAll).toBe(false);
  });
});
