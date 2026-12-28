import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../lib/api-client';
import { ImportReviewApp } from './ImportReviewApp';
import * as fixtureData from './fixture-review-data';
import { createFixtureReviewService } from './fixture-review-service';
import type { ColumnPreview, ImportReviewService } from './review-service';

const user = userEvent.setup();

function openApp() {
  const props = { identity: '虛構使用者甲', createService: createFixtureReviewService };
  return { ...render(<ImportReviewApp {...props} />), props };
}

async function openExample() {
  await user.click(screen.getByRole('button', { name: '開啟 36 筆示範' }));
  return screen.findByRole('heading', { name: '11 月信用卡帳單' });
}

function uploadFiles(...names: string[]) {
  fireEvent.change(screen.getByLabelText('選擇附件'), {
    target: { files: names.map((name) => new File(['fictional'], name)) },
  });
}

/** 用固定回應核對桌機互動及每次確認的範圍。 */
describe('隔離匯入審核', () => {
  it.each([
    ['REFUND', 'IN', 'IN'],
    ['FEE', 'OUT', 'OUT'],
  ] as const)('直接確認預填的種類 %s', async (type, flow, expectedFlow) => {
    const service = createFixtureReviewService('虛構使用者甲');
    const read = service.review.bind(service);
    vi.spyOn(service, 'review').mockImplementation(async (request) => {
      const snapshot = await read(request);
      return {
        ...snapshot,
        categoryOptions: [],
        rows: snapshot.rows.map((row) =>
          row.title === '山丘旅店'
            ? { ...row, type, flow, category: '原有分類', typeConfirmationRequired: true }
            : row,
        ),
      };
    });
    const apply = vi.spyOn(service, 'apply');
    render(<ImportReviewApp identity="虛構使用者甲" createService={() => service} />);
    await openExample();
    const row = await screen.findByRole('button', { name: '核對 山丘旅店' });
    const id = row.closest('tr')?.getAttribute('data-review-row');
    await user.click(row);
    await user.click(screen.getByRole('button', { name: '修正草稿' }));
    const form = within(screen.getByRole('dialog', { name: '修正草稿' }));
    expect(form.getByRole<HTMLOptionElement>('option', { name: '原有分類' }).selected).toBe(true);
    expect(form.getByRole('option', { name: '沒有適用分類' })).toBeDisabled();
    if (type === 'FEE') expect(form.getByText('方向改為流出')).toBeInTheDocument();
    const save = form.getByRole('button', { name: '儲存修正' });
    expect(save).toBeEnabled();
    await user.click(save);
    expect(apply.mock.calls.map(([, action]) => action)).toEqual([
      { kind: 'setType', id, type, flow: expectedFlow },
    ]);
  });

  it.each(['成功', '失敗', '409 看得到', '409 看不到', '403', '409 後 401'] as const)(
    '種類儲存後列離開篩選，第二段%s',
    async (outcome) => {
      const service = createFixtureReviewService('虛構使用者甲');
      const save = service.apply.bind(service);
      const read = service.review.bind(service);
      const review = vi.spyOn(service, 'review');
      let typedVersion: string | undefined;
      let edits = 0;
      const apply = vi.spyOn(service, 'apply').mockImplementation(async (request, action) => {
        if (action.kind === 'setType') {
          const snapshot = await save(request, action);
          typedVersion = snapshot.version;
          return { ...snapshot, rows: snapshot.rows.filter(({ id }) => id !== action.id) };
        }
        if (action.kind === 'edit') {
          edits++;
          if (edits === 1 && outcome.startsWith('409')) {
            // 模擬另一頁先存了日期與摘要，再重讀原本的篩選。
            const fromOtherTab = await save(request, {
              ...action,
              fields: {
                ...action.fields,
                amount: '2480.00',
                date: '2026-11-09',
                title: '另一頁摘要',
              },
            });
            if (outcome === '409 看得到') {
              await save(
                { ...request, version: fromOtherTab.version },
                {
                  kind: 'setType',
                  id: action.id,
                  type: 'INCOME',
                  flow: 'IN',
                },
              );
            }
            if (outcome === '409 後 401')
              review.mockRejectedValueOnce(new ApiError(401, 'UNAUTHORIZED', '登入失效'));
            if (outcome === '409 看不到')
              review.mockImplementationOnce(async (latestRequest) => {
                const latest = await read(latestRequest);
                return { ...latest, rows: latest.rows.filter(({ id }) => id !== action.id) };
              });
            throw new ApiError(409, 'IMPORT_VERSION_CONFLICT', '版本已變更');
          }
          if (outcome === '403') throw new ApiError(403, 'FORBIDDEN', '無法存取');
          if (outcome === '失敗' && edits === 1) throw new Error('金額暫時無法儲存');
          const snapshot = await save(request, action);
          return { ...snapshot, rows: snapshot.rows.filter(({ id }) => id !== action.id) };
        }
        return save(request, action);
      });
      render(<ImportReviewApp identity="虛構使用者甲" createService={() => service} />);
      await openExample();
      await user.click(screen.getByRole('button', { name: /^待配對 / }));
      await user.click(await screen.findByRole('button', { name: '核對 山丘旅店' }));
      await user.click(screen.getByRole('button', { name: '修正草稿' }));
      const form = within(screen.getByRole('dialog', { name: '修正草稿' }));
      await user.selectOptions(form.getByLabelText('種類'), 'REFUND');
      const amount = form.getByLabelText('金額 TWD');
      await user.clear(amount);
      await user.type(amount, '300');
      const readsAtSubmit = review.mock.calls.length;
      await user.click(form.getByRole('button', { name: '儲存修正' }));
      await waitFor(() =>
        expect(apply.mock.calls.map(([, action]) => action.kind)).toEqual(['setType', 'edit']),
      );
      const [first, second] = apply.mock.calls;
      expect(second?.[0].scope).toMatchObject({ filter: 'match' });
      expect(second?.[0].version).not.toBe(first?.[0].version);
      expect(second?.[0].version).toBe(typedVersion);
      expect(second?.[1]).toMatchObject({ fields: { amount: '300', direction: '收入' } });
      if (outcome === '成功') {
        await waitFor(() => expect(screen.queryByRole('dialog', { name: '修正草稿' })).toBeNull());
        expect(screen.getByRole('button', { name: /^待配對 / })).toHaveAttribute(
          'aria-pressed',
          'true',
        );
        const next = await read({
          ...second![0],
          scope: { filter: 'all', documentId: '', page: 1 },
        });
        expect(next.rows.find(({ title }) => title === '山丘旅店')?.money?.minor).toBe(30000);
        expect(review.mock.calls).toHaveLength(readsAtSubmit);
      } else if (outcome === '失敗' || outcome === '409 看得到') {
        expect(await form.findByRole('alert')).toHaveTextContent('種類與分類已儲存');
        expect(form.getByLabelText('種類')).toHaveValue(outcome === '失敗' ? 'REFUND' : 'INCOME');
        expect(amount).toHaveValue('300');
        expect(review.mock.calls).toHaveLength(readsAtSubmit + (outcome === '409 看得到' ? 1 : 0));
        if (outcome === '失敗') {
          expect(form.getByLabelText('種類')).toBeDisabled();
          expect(form.getByLabelText('分類')).toBeDisabled();
        } else {
          expect(form.getByLabelText('摘要')).toHaveValue('另一頁摘要');
          expect(form.getByLabelText('日期')).toHaveValue('2026-11-09');
        }
        await user.click(form.getByRole('button', { name: '儲存修正' }));
        await waitFor(() => expect(screen.queryByRole('dialog', { name: '修正草稿' })).toBeNull());
        expect(apply.mock.calls.map(([, action]) => action.kind)).toEqual([
          'setType',
          'edit',
          'edit',
        ]);
        const retry = apply.mock.calls[2]!;
        expect(retry[1]).toMatchObject({
          fields: {
            amount: '300',
            ...(outcome === '409 看得到' ? { date: '2026-11-09', title: '另一頁摘要' } : {}),
          },
        });
        if (outcome === '失敗') expect(retry[0].version).toBe(typedVersion);
        else expect(retry[0].version).not.toBe(typedVersion);
      } else if (outcome === '409 看不到') {
        expect(await screen.findByRole('alert')).toHaveTextContent(
          '種類與分類已儲存，其他修改未儲存。',
        );
        expect(screen.queryByRole('dialog', { name: '修正草稿' })).toBeNull();
        const retry = screen.queryByRole('button', { name: '儲存修正' });
        if (retry) await user.click(retry);
        expect(apply.mock.calls).toHaveLength(2);
      } else {
        expect(await screen.findByText('目前無法操作這本帳本的匯入。')).toBeInTheDocument();
        expect(screen.queryByRole('dialog', { name: '修正草稿' })).toBeNull();
      }
    },
  );

  it('示範的可確認支出只換分類，草稿額與來源額仍同方向', async () => {
    const service = createFixtureReviewService('虛構使用者甲');
    const signal = new AbortController().signal;
    const example = fixtureData.exampleBatch('1');
    const stored = example.rows[0]!;
    stored.account = '銀行存款';
    stored.category = '其他支出';
    stored.settlement = '25.00';
    vi.spyOn(fixtureData, 'exampleBatch').mockReturnValueOnce(example);
    const batch = await service.seedExample!(signal);
    const scope = { filter: 'ready', documentId: '', page: 1 } as const;
    const request = { batchId: batch.id, scope, signal };
    const initial = await service.review(request);
    const original = initial.rows[0]!;
    expect(original.id).toBe(stored.id);
    const next = await service.apply(
      { ...request, version: initial.version },
      {
        kind: 'setType',
        id: original.id,
        type: 'EXPENSE',
        flow: 'OUT',
        categoryId: 'demo-category-1',
      },
    );
    expect(next.rows.find(({ id }) => id === original.id)).toMatchObject({
      category: '交通',
      status: 'ready',
      money: { minor: -Number(original.money?.minor) },
      sourceMoney: { minor: -Number(original.sourceMoney?.minor) },
    });
    expect(stored.settlement).toBe('-25.00');
  });

  it('示範沿用正式入口的 edit 限制，且兩個配對端都能連結既有轉帳', async () => {
    const service = createFixtureReviewService('虛構使用者甲');
    const signal = new AbortController().signal;
    const example = fixtureData.exampleBatch('1');
    const debit = example.rows[0]!;
    const credit = example.rows[1]!;
    Object.assign(debit, {
      account: '銀行存款',
      amount: '155.00',
      money: fixtureData.money(-15500),
      sourceMoney: fixtureData.money(-15500),
      duplicateReference: '虛構既有轉帳',
    });
    Object.assign(credit, {
      account: '信用卡',
      date: debit.date,
      amount: '155.00',
      money: fixtureData.money(15500),
      sourceMoney: fixtureData.money(15500),
      direction: '收入',
    });
    vi.spyOn(fixtureData, 'exampleBatch').mockReturnValueOnce(example);
    const batch = await service.seedExample!(signal);
    const scope = { filter: 'all', documentId: '', page: 1 } as const;
    const request = { batchId: batch.id, scope, signal };
    const initial = await service.review(request);
    for (const direction of ['轉帳', '收入'] as const) {
      await expect(
        service.apply(
          { ...request, version: initial.version },
          { kind: 'edit', id: debit.id, fields: { ...debit, direction } },
        ),
      ).rejects.toThrow();
    }
    const typed = await service.apply(
      { ...request, version: initial.version },
      { kind: 'setType', id: debit.id, type: 'TRANSFER', flow: 'OUT' },
    );
    const paired = await service.apply(
      { ...request, version: typed.version },
      { kind: 'pairTransfer', id: debit.id, otherDraftId: credit.id },
    );
    const existing = paired.rows
      .find(({ id }) => id === credit.id)
      ?.transferCandidates?.find(({ canLink }) => canLink);
    expect(existing?.id).toBe('demo-existing-transfer');
    const linked = await service.apply(
      { ...request, version: paired.version },
      { kind: 'pairTransfer', id: credit.id, otherDraftId: debit.id, existingId: existing!.id },
    );
    expect(linked.rows.slice(0, 2).map(({ transfer }) => transfer)).toMatchObject([
      { kind: 'LINK', from: '銀行存款', to: '信用卡', otherDraftId: credit.id },
      { kind: 'LINK', from: '銀行存款', to: '信用卡', otherDraftId: debit.id },
    ]);
    const selected = await service.apply(
      { ...request, version: linked.version },
      { kind: 'selectGroup', id: credit.id, selected: true },
    );
    expect(selected.selection).toMatchObject({ selected: 2, expected: 0, links: 1 });
  });

  it('改種類時提示流向，分類只列同方向且送出識別碼', async () => {
    const service = createFixtureReviewService('虛構使用者甲');
    const apply = vi.spyOn(service, 'apply');
    render(<ImportReviewApp identity="虛構使用者甲" createService={() => service} />);
    await openExample();
    const row = await screen.findByRole('button', { name: '核對 山丘旅店' });
    const rowId = row.closest('tr')?.getAttribute('data-review-row');
    await user.click(row);
    await user.click(screen.getByRole('button', { name: '修正草稿' }));
    const dialog = screen.getByRole('dialog', { name: '修正草稿' });
    const form = within(dialog);
    expect(form.queryByLabelText('方向')).toBeNull();
    await user.selectOptions(form.getByLabelText('種類'), 'REFUND');
    expect(form.getByText('方向改為流入')).toBeInTheDocument();
    const category = within(form.getByLabelText('分類'));
    expect(category.queryByRole('option', { name: '其他支出' })).toBeNull();
    const income = category.getByRole<HTMLOptionElement>('option', { name: '其他收入' });
    expect(income.value).not.toBe(income.textContent);
    await user.selectOptions(form.getByLabelText('分類'), income.value);
    await user.click(form.getByRole('button', { name: '儲存修正' }));
    expect(
      await within(screen.getByRole('region', { name: '逐列核對' })).findByText('退款'),
    ).toBeInTheDocument();
    expect(apply.mock.calls.map(([, action]) => action)).toEqual([
      {
        kind: 'setType',
        id: rowId,
        type: 'REFUND',
        flow: 'IN',
        categoryId: income.value,
      },
    ]);
  });

  it.each([false, true])('示範可以儲存待配對轉帳（本列已有帳戶 %s）', async (matched) => {
    const service = createFixtureReviewService('虛構使用者甲');
    const apply = vi.spyOn(service, 'apply');
    const example = fixtureData.exampleBatch('1');
    const debit = example.rows[0]!;
    if (matched) {
      Object.assign(debit, {
        account: '銀行存款',
        type: 'TRANSFER',
        direction: '轉帳',
        transferAccountId: 'demo-account-1',
        money: fixtureData.money(-248000),
        sourceMoney: fixtureData.money(-248000),
      });
    }
    vi.spyOn(fixtureData, 'exampleBatch').mockReturnValueOnce(example);
    render(<ImportReviewApp identity="虛構使用者甲" createService={() => service} />);
    await openExample();
    await user.click(await screen.findByRole('button', { name: '核對 山丘旅店' }));
    await user.click(screen.getByRole('button', { name: '修正草稿' }));
    const form = within(screen.getByRole('dialog', { name: '修正草稿' }));
    if (!matched) await user.selectOptions(form.getByLabelText('種類'), 'TRANSFER');
    const opposite = form.getByLabelText('另一個帳戶');
    if (matched) await user.selectOptions(opposite, '');
    else expect(opposite).toBeDisabled();
    expect(opposite).toHaveDisplayValue('待配對');
    const save = form.getByRole('button', { name: '儲存修正' });
    expect(save).toBeEnabled();
    await user.click(save);
    expect(apply.mock.calls.map(([, action]) => action)).toEqual([
      { kind: 'setType', id: debit.id, type: 'TRANSFER', flow: 'OUT' },
    ]);
    expect(debit.transferAccountId).toBeUndefined();
  });

  it.each(['OUT', 'IN'] as const)('畫面會先儲存金額，才可將草稿改成轉帳 %s', async (flow) => {
    const service = createFixtureReviewService('虛構使用者甲');
    const apply = vi.spyOn(service, 'apply');
    const example = fixtureData.exampleBatch('1');
    const debit = example.rows[0]!;
    Object.assign(debit, {
      account: '銀行存款',
      type: 'EXPENSE',
      amount: '',
      money: null,
      sourceMoney: null,
    });
    vi.spyOn(fixtureData, 'exampleBatch').mockReturnValueOnce(example);
    render(<ImportReviewApp identity="虛構使用者甲" createService={() => service} />);
    await openExample();
    const openEdit = async (title: string) => {
      await user.click(await screen.findByRole('button', { name: `核對 ${title}` }));
      await user.click(screen.getByRole('button', { name: '修正草稿' }));
      return within(screen.getByRole('dialog', { name: '修正草稿' }));
    };
    let form = await openEdit('山丘旅店');
    const kind = form.getByLabelText('種類');
    await user.selectOptions(kind, 'TRANSFER');
    const save = form.getByRole('button', { name: '儲存修正' });
    const amount = form.getByLabelText(/^金額/);
    expect(save).toBeDisabled();
    expect(form.getByText('請先儲存金額，再改成轉帳')).toBeVisible();
    await user.type(amount, '1.00');
    expect(save).toBeDisabled();
    expect(apply).not.toHaveBeenCalled();
    await user.selectOptions(kind, 'EXPENSE');
    await user.click(save);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '修正草稿' })).toBeNull());
    expect(debit.money?.minor).toBe(-100);

    form = await openEdit('山丘旅店');
    await user.selectOptions(form.getByLabelText('種類'), 'TRANSFER');
    await user.selectOptions(form.getByLabelText('流向'), flow);
    await user.selectOptions(form.getByLabelText('另一個帳戶'), 'demo-account-1');
    await user.click(form.getByRole('button', { name: '儲存修正' }));
    const ends = flow === 'OUT' ? '銀行存款 → 信用卡' : '信用卡 → 銀行存款';
    expect(await screen.findByText(ends)).toBeVisible();
    expect(debit.money?.minor).toBe(flow === 'OUT' ? -100 : 100);

    form = await openEdit('山丘旅店');
    await user.clear(form.getByLabelText(/^金額/));
    await user.type(form.getByLabelText(/^金額/), '2.00');
    await user.clear(form.getByLabelText('摘要'));
    await user.type(form.getByLabelText('摘要'), '人工轉帳摘要');
    await user.click(form.getByRole('button', { name: '儲存修正' }));
    await waitFor(() => expect(debit.title).toBe('人工轉帳摘要'));
    expect(debit.money?.minor).toBe(flow === 'OUT' ? -200 : 200);
    expect(debit.transferAccountId).toBe('demo-account-1');
  });

  it('示範服務拒絕空白金額的轉帳請求，並保留原版本', async () => {
    const service = createFixtureReviewService('虛構使用者甲');
    const signal = new AbortController().signal;
    const batch = await service.seedExample!(signal);
    const scope = { filter: 'missing', documentId: '', page: 1 } as const;
    const request = { batchId: batch.id, scope, signal };
    const before = await service.review(request);
    const draft = before.rows.find(({ title }) => title === '紙舟雜貨')!;
    expect(draft.amount).toBe('');
    await expect(
      service.apply(
        { ...request, version: before.version },
        { kind: 'setType', id: draft.id, type: 'TRANSFER', flow: 'OUT' },
      ),
    ).rejects.toThrow();
    expect(await service.review(request)).toEqual(before);
  });

  it('示範零元轉帳保留配對帳戶，須先改成支出才能存金額', async () => {
    const service = createFixtureReviewService('虛構使用者甲');
    const example = fixtureData.exampleBatch('1');
    const draft = example.rows[0]!;
    Object.assign(draft, {
      account: '銀行存款',
      type: 'TRANSFER',
      direction: '轉帳',
      amount: '0.00',
      money: fixtureData.money(0),
      transferAccountId: 'demo-account-1',
    });
    vi.spyOn(fixtureData, 'exampleBatch').mockReturnValueOnce(example);
    render(<ImportReviewApp identity="虛構使用者甲" createService={() => service} />);
    await openExample();
    const request = {
      batchId: example.id,
      scope: { filter: 'all', documentId: '', page: 1 } as const,
      signal: new AbortController().signal,
    };
    const before = await service.review(request);
    await expect(
      service.apply(
        { ...request, version: before.version },
        {
          kind: 'edit',
          id: draft.id,
          fields: { ...draft, amount: '1.00' },
        },
      ),
    ).rejects.toThrow();
    expect(await service.review(request)).toEqual(before);
    expect(before.rows[0]).toMatchObject({
      flow: null,
      transferAccountId: 'demo-account-1',
      transfer: { from: '', to: '' },
    });
    await user.click(screen.getByRole('button', { name: '核對 山丘旅店' }));
    await user.click(screen.getByRole('button', { name: '修正草稿' }));
    const form = within(screen.getByRole('dialog', { name: '修正草稿' }));
    const amount = form.getByLabelText(/^金額/);
    await user.clear(amount);
    await user.type(amount, '1.00');
    expect(form.getByText('請先儲存金額，再改成轉帳')).toBeVisible();
    const save = form.getByRole('button', { name: '儲存修正' });
    expect(save).toBeDisabled();
    await user.selectOptions(form.getByLabelText('種類'), 'EXPENSE');
    await user.click(save);
    await waitFor(() => expect(draft.money?.minor).toBe(-100));
  });

  it.each([false, true])('既有轉帳可單獨更正摘要與日期（零元 %s）', async (zero) => {
    const service = createFixtureReviewService('虛構使用者甲');
    const example = fixtureData.exampleBatch('1');
    const draft = example.rows[0]!;
    const { title: originalTitle, date: originalDate } = draft;
    const amount = zero ? '0.00' : '';
    Object.assign(draft, {
      account: '銀行存款',
      type: 'TRANSFER',
      direction: '轉帳',
      amount,
      money: zero ? fixtureData.money(0) : null,
      settlement: '-3.00',
      transferAccountId: 'demo-account-1',
    });
    const apply = vi.spyOn(service, 'apply');
    vi.spyOn(fixtureData, 'exampleBatch').mockReturnValueOnce(example);
    render(<ImportReviewApp identity="虛構使用者甲" createService={() => service} />);
    await openExample();
    await user.click(screen.getByRole('button', { name: '核對 山丘旅店' }));
    await user.click(screen.getByRole('button', { name: '修正草稿' }));
    const form = within(screen.getByRole('dialog', { name: '修正草稿' }));
    const save = form.getByRole('button', { name: '儲存修正' });
    const prompt = '請先儲存金額，再改成轉帳';
    if (zero) fireEvent.change(form.getByLabelText('日期'), { target: { value: '2026-11-19' } });
    else {
      await user.clear(form.getByLabelText('摘要'));
      await user.type(form.getByLabelText('摘要'), '已更正摘要');
    }
    expect(save).toBeEnabled();
    expect(form.queryByText(prompt)).toBeNull();

    const flow = form.getByLabelText('流向');
    expect(flow).toHaveDisplayValue('請選擇');
    await user.selectOptions(flow, 'OUT');
    expect(save).toBeDisabled();
    expect(form.getByText(prompt)).toBeVisible();
    await user.selectOptions(flow, '');
    expect(save).toBeEnabled();

    const account = form.getByLabelText('另一個帳戶');
    await user.selectOptions(account, 'demo-account-3');
    expect(save).toBeDisabled();
    expect(form.getByText(prompt)).toBeVisible();
    await user.selectOptions(account, 'demo-account-1');
    expect(save).toBeEnabled();

    const amountInput = form.getByLabelText(/^金額/);
    fireEvent.change(amountInput, { target: { value: '0.01' } });
    expect(save).toBeDisabled();
    expect(form.getByText(prompt)).toBeVisible();
    fireEvent.change(amountInput, { target: { value: '' } });
    expect(save).toBeEnabled();
    await user.click(save);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '修正草稿' })).toBeNull());
    expect(apply.mock.calls.map(([, action]) => action.kind)).toEqual(['edit']);
    expect(draft).toMatchObject({
      title: zero ? originalTitle : '已更正摘要',
      date: zero ? '2026-11-19' : originalDate,
      amount,
      money: zero ? fixtureData.money(0) : null,
      settlement: '-3.00',
      transferAccountId: 'demo-account-1',
    });
  });

  it.each([false, true])('沒有流向的轉帳只可保留原非零結算（已有結算 %s）', async (saved) => {
    const service = createFixtureReviewService('虛構使用者甲');
    const example = fixtureData.exampleBatch('1');
    const draft = example.rows[0]!;
    const settlement = saved ? '-3.00' : '';
    Object.assign(draft, {
      account: '銀行存款',
      type: 'TRANSFER',
      direction: '轉帳',
      amount: saved ? '0.00' : '',
      money: saved ? fixtureData.money(0) : null,
      settlementCurrency: 'TWD',
      settlement,
    });
    const apply = vi.spyOn(service, 'apply');
    vi.spyOn(fixtureData, 'exampleBatch').mockReturnValueOnce(example);
    render(<ImportReviewApp identity="虛構使用者甲" createService={() => service} />);
    await openExample();
    await user.click(screen.getByRole('button', { name: '核對 山丘旅店' }));
    await user.click(screen.getByRole('button', { name: '修正草稿' }));
    const form = within(screen.getByRole('dialog', { name: '修正草稿' }));
    fireEvent.change(form.getByLabelText('摘要'), { target: { value: '只更正摘要' } });
    const field = form.getByLabelText('結算額 TWD');
    const save = form.getByRole('button', { name: '儲存修正' });
    const prompt = '請先儲存金額，再改成轉帳';
    fireEvent.change(field, { target: { value: '4.00' } });
    expect(save).toBeDisabled();
    expect(form.getByText(prompt)).toBeVisible();
    expect(apply).not.toHaveBeenCalled();
    fireEvent.change(field, { target: { value: saved ? '3' : '' } });
    expect(save).toBeEnabled();
    expect(form.queryByText(prompt)).toBeNull();
    await user.click(save);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '修正草稿' })).toBeNull());
    expect(apply.mock.calls.map(([, action]) => action)).toMatchObject([
      { kind: 'edit', fields: { settlement: '' } },
    ]);
    expect(draft).toMatchObject({ settlement, title: '只更正摘要' });
  });

  it('示範服務保留同值結算的負號並拒絕不同的非零結算', async () => {
    const service = createFixtureReviewService('虛構使用者甲');
    const example = fixtureData.exampleBatch('1');
    const draft = example.rows[0]!;
    Object.assign(draft, {
      type: 'TRANSFER',
      direction: '轉帳',
      amount: '',
      money: null,
      settlement: '-3.00',
    });
    vi.spyOn(fixtureData, 'exampleBatch').mockReturnValueOnce(example);
    const signal = new AbortController().signal;
    const batch = await service.seedExample!(signal);
    const request = {
      batchId: batch.id,
      scope: { filter: 'all', documentId: '', page: 1 } as const,
      signal,
    };
    const before = await service.review(request);
    const edit = (settlement: string) =>
      ({
        kind: 'edit',
        id: draft.id,
        fields: { ...draft, settlement, title: '新摘要' },
      }) as const;
    await expect(
      service.apply({ ...request, version: before.version }, edit('4.00')),
    ).rejects.toThrow('請先改成支出或收入，再儲存金額。');
    expect(await service.review(request)).toEqual(before);
    await service.apply({ ...request, version: before.version }, edit('3'));
    expect(draft).toMatchObject({ title: '新摘要', settlement: '-3.00' });
  });

  it('第二個請求失敗後保留金額，重試只送未儲存的修正', async () => {
    const service = createFixtureReviewService('虛構使用者甲');
    const save = service.apply.bind(service);
    const apply = vi.spyOn(service, 'apply').mockImplementation((request, action) => {
      if (action.kind === 'edit' && apply.mock.calls.length === 2)
        return Promise.reject(new Error('金額暫時無法儲存'));
      return save(request, action);
    });
    render(<ImportReviewApp identity="虛構使用者甲" createService={() => service} />);
    await openExample();
    await user.click(await screen.findByRole('button', { name: '核對 山丘旅店' }));
    await user.click(screen.getByRole('button', { name: '修正草稿' }));
    const dialog = screen.getByRole('dialog', { name: '修正草稿' });
    const form = within(dialog);
    await user.selectOptions(form.getByLabelText('種類'), 'REFUND');
    const amount = form.getByLabelText('金額 TWD');
    await user.clear(amount);
    await user.type(amount, '300');
    await user.click(form.getByRole('button', { name: '儲存修正' }));
    expect(await form.findByRole('alert')).toHaveTextContent('種類與分類已儲存。金額暫時無法儲存');
    expect(form.getByLabelText('種類')).toHaveValue('REFUND');
    expect(form.queryByText('方向改為流入')).toBeNull();
    expect(amount).toHaveValue('300');
    expect(apply.mock.calls[0]?.[0].version).not.toBe(apply.mock.calls[1]?.[0].version);
    await user.click(form.getByRole('button', { name: '儲存修正' }));
    expect(apply.mock.calls.map(([, action]) => action.kind)).toEqual(['setType', 'edit', 'edit']);
    expect(apply.mock.calls[2]?.[0].version).toBe(apply.mock.calls[1]?.[0].version);
  });

  it('退款參考顯示範圍與可用的參考文字，鎖定的轉帳不開放編輯種類', async () => {
    const service = createFixtureReviewService('虛構使用者甲');
    const read = service.review.bind(service);
    vi.spyOn(service, 'review').mockImplementation(async (request) => {
      const view = await read(request);
      return {
        ...view,
        rows: view.rows.map((row) => {
          if (row.title === '島線車票')
            return {
              ...row,
              type: 'TRANSFER',
              direction: '轉帳',
              canSetType: false,
            };
          if (row.title !== '山丘旅店') return row;
          return {
            ...row,
            type: 'REFUND',
            flow: 'IN',
            direction: '收入',
            refundReferences: [
              { id: 'refund-internal-1', extent: 'FULL' },
              {
                id: 'refund-internal-2',
                extent: 'PARTIAL',
                reference: '2026-11-01 山丘旅店 2,480',
              },
            ],
          };
        }),
      };
    });
    render(<ImportReviewApp identity="虛構使用者甲" createService={() => service} />);
    await openExample();
    await user.click(await screen.findByRole('button', { name: '核對 山丘旅店' }));
    const details = within(screen.getByRole('region', { name: '逐列核對' }));
    expect(details.getByText('退款')).toBeInTheDocument();
    expect(details.getByText('全額')).toBeInTheDocument();
    expect(details.getByText('部分 · 2026-11-01 山丘旅店 2,480')).toBeInTheDocument();
    expect(details.queryByText(/refund-internal/)).toBeNull();
    await user.click(screen.getByRole('button', { name: '核對 島線車票' }));
    await user.click(screen.getByRole('button', { name: '修正草稿' }));
    const dialog = within(screen.getByRole('dialog', { name: '修正草稿' }));
    expect(dialog.queryByLabelText('種類')).toBeNull();
    expect(dialog.queryByLabelText('分類')).toBeNull();
    expect(dialog.queryByRole('combobox')).toBeNull();
  });

  it('共用附件入口，逐頁確認與遮蔽後才允許模擬外傳', async () => {
    openApp();
    await user.click(screen.getByRole('button', { name: '上傳附件' }));
    expect(screen.getByText(/磁碟損壞可能使未確認進度遺失/)).toBeInTheDocument();
    uploadFiles('虛構帳單.pdf', '虛構截圖.png', '虛構匯出.csv', '損壞範例.pdf');
    await user.click(screen.getByRole('button', { name: '建立匯入批次' }));

    const sources = await screen.findByRole('region', { name: '來源文件' });
    expect(within(sources).getByText('虛構截圖.png')).toBeInTheDocument();
    expect(within(sources).getByText('虛構匯出.csv')).toBeInTheDocument();
    expect(within(sources).getByText('損壞範例.pdf')).toBeInTheDocument();
    expect(within(sources).getByText('無法讀取文件格式。')).toBeInTheDocument();
    await user.click(within(sources).getByRole('button', { name: '預覽 虛構帳單.pdf' }));
    const dialog = await screen.findByRole('dialog', { name: '逐頁預覽' });
    expect(within(dialog).getByText('第 1 頁，共 2 頁')).toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: '送給 Claude 辨識' })).toBeNull();

    await user.click(within(dialog).getByRole('checkbox', { name: '已檢查這一頁' }));
    await user.click(within(dialog).getByRole('button', { name: '復原遮蔽' }));
    expect(await within(dialog).findByText('虛構帳號 0000-1234')).toBeInTheDocument();
    expect(within(dialog).getByRole('checkbox', { name: '已檢查這一頁' })).not.toBeChecked();
    await user.click(within(dialog).getByRole('button', { name: '遮蔽帳號' }));
    expect(await within(dialog).findByText('帳號已遮蔽')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('checkbox', { name: '已檢查這一頁' }));
    await user.click(within(dialog).getByRole('button', { name: '下一頁' }));
    expect(await within(dialog).findByText('第 2 頁，共 2 頁')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('checkbox', { name: '已檢查這一頁' }));
    await user.click(within(dialog).getByRole('button', { name: '送給 Claude 辨識' }));

    const consent = screen.getByRole('dialog', { name: '送出前確認' });
    expect(within(consent).getByRole('button', { name: '同意並送出' })).toBeDisabled();
    await user.click(within(consent).getByRole('button', { name: '先不要' }));
    expect(within(sources).getByText('未同意送出')).toBeInTheDocument();
    await user.click(within(sources).getByRole('button', { name: '預覽 虛構帳單.pdf' }));
    await user.click(await screen.findByRole('button', { name: '送給 Claude 辨識' }));
    await user.click(screen.getByRole('checkbox', { name: '同意送出這份遮蔽副本' }));
    await user.click(screen.getByRole('button', { name: '同意並送出' }));
    expect(await within(sources).findByText('待核對')).toBeInTheDocument();
  });

  it('獨立核可表格樣本，並將修正後的欄位交給服務套用', async () => {
    openApp();
    await user.click(screen.getByRole('button', { name: '上傳附件' }));
    uploadFiles('虛構匯出.xlsx');
    await user.click(screen.getByRole('button', { name: '建立匯入批次' }));
    await user.click(await screen.findByRole('button', { name: '檢查欄位 虛構匯出.xlsx' }));
    expect(screen.getByText('遮蔽樣本')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '請 Claude 建議欄位' }));
    expect(screen.getByRole('button', { name: '同意並取得建議' })).toBeDisabled();
    await user.click(screen.getByRole('checkbox', { name: '同意送出表頭與遮蔽樣本' }));
    await user.click(screen.getByRole('button', { name: '同意並取得建議' }));
    expect(await screen.findByText('已取得欄位建議')).toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText('摘要欄'), '交易說明');
    await user.click(screen.getByRole('button', { name: '套用欄位' }));
    expect(await screen.findByRole('button', { name: '核對 服務收入' })).toBeInTheDocument();
  });

  it('核對 7 種篩選，跨 3 頁選 30 留 6，並顯示服務提供的分幣摘要', async () => {
    openApp();
    await openExample();
    const selection = screen.getByRole('region', { name: '本次選取' });
    expect(within(selection).getByText('預計入帳 0 筆')).toBeInTheDocument();
    expect(within(screen.getByLabelText('全批摘要')).getByText('36 筆')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '集中配對' }));
    expect(await screen.findByText('保留 2 筆例外')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '套用至 30 筆' }));
    const filters = screen.getByRole('group', { name: '依狀態篩選' });
    for (const name of [
      '可入帳 30',
      '待補資料 1',
      '疑似重複 1',
      '待配對 2',
      '核對異常 1',
      '已略過 1',
      '已入帳 0',
    ]) {
      await user.click(within(filters).getByRole('button', { name }));
      expect(within(filters).getByRole('button', { name })).toHaveAttribute('aria-pressed', 'true');
    }
    await user.click(within(filters).getByRole('button', { name: '可入帳 30' }));
    await user.click(screen.getByRole('button', { name: '選取目前篩選的 30 筆可入帳草稿' }));
    expect(await within(selection).findByText('已選 30 筆 · 留待續辦 6 筆')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '下一頁' }));
    await user.click(screen.getByRole('button', { name: '下一頁' }));
    expect(screen.getByText('第 3 頁，共 3 頁')).toBeInTheDocument();
    expect(screen.getAllByRole('checkbox', { name: /^選取 /, checked: true })).toHaveLength(6);
    await user.click(screen.getByRole('button', { name: '查看確認前摘要' }));
    const summary = await screen.findByRole('dialog', { name: '確認前摘要' });
    expect(within(summary).getByText('可入帳 · 全部文件')).toBeInTheDocument();
    expect(within(summary).getByRole('row', { name: /TWD/ })).toHaveTextContent('14,081');
    expect(within(summary).getByRole('row', { name: /USD/ })).toHaveTextContent('104.90');
    expect(within(summary).queryByRole('button', { name: /確認入帳/ })).toBeNull();
    await user.click(within(summary).getByRole('button', { name: '關閉' }));

    await user.selectOptions(screen.getByLabelText('來源文件篩選'), 'card-b');
    expect(await within(selection).findByText('已選 12 筆 · 留待續辦 24 筆')).toBeInTheDocument();
    await user.click(within(filters).getByRole('button', { name: '待配對 2' }));
    expect(await within(selection).findByText('已選 0 筆 · 留待續辦 36 筆')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '查看確認前摘要' })).toBeDisabled();
    expect(screen.getAllByRole('checkbox', { name: /^選取 /, checked: false })).toHaveLength(2);
  });

  it('整組提示不自動勾選另一筆，並顯示跨頁來源位置', async () => {
    openApp();
    await openExample();
    await user.click(screen.getByRole('button', { name: '集中配對' }));
    await user.click(await screen.findByRole('button', { name: '套用至 30 筆' }));
    await user.click(await screen.findByRole('checkbox', { name: '選取 山丘旅店' }));
    expect(await screen.findByText('請整組核對，仍有 1 筆未選。')).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: '選取 島線車票' })).not.toBeChecked();
    expect(screen.getByRole('button', { name: '查看確認前摘要' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: '核對 山丘旅店' }));
    const inspection = screen.getByRole('region', { name: '逐列核對' });
    expect(within(inspection).getByText('第 2 頁・第 1 列')).toBeInTheDocument();
    await user.click(screen.getByRole('checkbox', { name: '選取 島線車票' }));
    expect(await screen.findByRole('button', { name: '查看確認前摘要' })).toBeEnabled();
  });

  it('離頁續辦保留配對與修正，切換身分及登出清空', async () => {
    const { props, rerender } = openApp();
    await openExample();
    await user.click(screen.getByRole('button', { name: '集中配對' }));
    await user.click(await screen.findByRole('button', { name: '套用至 30 筆' }));
    await user.click(screen.getByRole('button', { name: '核對 山丘旅店' }));
    await user.click(screen.getByRole('button', { name: '修正草稿' }));
    await user.clear(screen.getByLabelText('摘要'));
    await user.type(screen.getByLabelText('摘要'), '改名後旅店');
    await user.click(screen.getByRole('button', { name: '儲存修正' }));
    expect(await screen.findByRole('button', { name: '核對 改名後旅店' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '略過這筆' }));
    expect(await screen.findByRole('button', { name: '復原略過' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '復原略過' }));
    await user.click(await screen.findByRole('button', { name: '選取目前篩選的 30 筆可入帳草稿' }));
    await user.click(screen.getByRole('button', { name: '離開審核' }));
    await user.click(await screen.findByRole('button', { name: '續辦 11 月信用卡帳單' }));
    expect(await screen.findByRole('button', { name: '核對 改名後旅店' })).toBeInTheDocument();
    expect(screen.getByText('已選 30 筆 · 留待續辦 6 筆')).toBeInTheDocument();
    expect(screen.getAllByText('霧峰銀行・遠行卡').length).toBeGreaterThan(0);

    rerender(<ImportReviewApp {...props} identity="虛構使用者乙" />);
    expect(await screen.findByText('目前沒有可續辦的批次。')).toBeInTheDocument();
    expect(screen.queryByText('改名後旅店')).toBeNull();
    rerender(<ImportReviewApp {...props} identity={null} />);
    expect(screen.getByText('請選擇測試身分。')).toBeInTheDocument();
    rerender(<ImportReviewApp {...props} />);
    expect(await screen.findByText('目前沒有可續辦的批次。')).toBeInTheDocument();
    expect(localStorage).toHaveLength(0);
    expect(sessionStorage).toHaveLength(0);
  });

  it('空白摘要用來源位置定位，編輯欄保持空白', async () => {
    const createService = (identity: string): ImportReviewService => {
      const service = createFixtureReviewService(identity);
      return {
        ...service,
        review: async (request) => {
          const view = await service.review(request);
          return {
            ...view,
            rows: view.rows.map((row) =>
              row.title === '山丘旅店'
                ? { ...row, title: '', positions: ['第 2 頁・第 1 列'] }
                : row,
            ),
          };
        },
      };
    };
    render(<ImportReviewApp identity="虛構使用者甲" createService={createService} />);
    await openExample();
    await user.click(await screen.findByRole('button', { name: '核對 第 2 頁・第 1 列' }));
    await user.click(screen.getByRole('button', { name: '修正草稿' }));
    expect(screen.getByLabelText('摘要')).toHaveValue('');
  });

  it('來源無總額時，須逐筆複核後再明選', async () => {
    openApp();
    await user.click(screen.getByRole('button', { name: '上傳附件' }));
    uploadFiles('虛構截圖.png');
    await user.click(screen.getByRole('button', { name: '建立匯入批次' }));
    await user.click(await screen.findByRole('button', { name: '預覽 虛構截圖.png' }));
    await user.click(screen.getByRole('checkbox', { name: '已檢查這一頁' }));
    await user.click(screen.getByRole('button', { name: '送給 Claude 辨識' }));
    await user.click(screen.getByRole('checkbox', { name: '同意送出這份遮蔽副本' }));
    await user.click(screen.getByRole('button', { name: '同意並送出' }));

    const bulk = await screen.findByRole('button', { name: '選取目前篩選的 0 筆可入帳草稿' });
    expect(bulk).toBeDisabled();
    const row = screen.getByRole('checkbox', { name: '選取 午後商行' });
    expect(row).toBeDisabled();
    expect(screen.getByText('預計入帳 0 筆')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '核對 午後商行' }));
    await user.click(screen.getByRole('button', { name: '逐筆複核' }));
    expect(row).toBeEnabled();
    expect(row).not.toBeChecked();
    expect(bulk).toBeDisabled();
    await user.click(row);
    expect(await screen.findByText('預計入帳 1 筆')).toBeInTheDocument();
  });

  it('保留供應商錯誤原文，換身分時中止舊請求', async () => {
    const identity = '甲';
    const service = createFixtureReviewService(identity);
    const vendorError = 'Provider temporarily unavailable (code V42).';
    const suggest = vi.fn<ImportReviewService['columns']>((request, revision) =>
      revision ? Promise.reject(new Error(vendorError)) : service.columns(request),
    );
    const createService = (nextIdentity: string): ImportReviewService =>
      nextIdentity === identity
        ? { ...service, columns: suggest }
        : createFixtureReviewService(nextIdentity);
    const { rerender } = render(
      <ImportReviewApp identity={identity} createService={createService} />,
    );
    await user.click(screen.getByRole('button', { name: '上傳附件' }));
    uploadFiles('虛構匯出.json');
    await user.click(screen.getByRole('button', { name: '建立匯入批次' }));
    await user.click(await screen.findByRole('button', { name: '檢查欄位 虛構匯出.json' }));
    await user.click(screen.getByRole('button', { name: '請 Claude 建議欄位' }));
    await user.click(screen.getByRole('checkbox', { name: '同意送出表頭與遮蔽樣本' }));
    await user.click(screen.getByRole('button', { name: '同意並取得建議' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(vendorError);
    expect(suggest.mock.calls.filter(([, revision]) => revision !== undefined)).toHaveLength(1);

    await user.click(screen.getByRole('button', { name: '關閉' }));
    let pendingSignal: AbortSignal | undefined;
    let finishRequest: (() => Promise<void>) | undefined;
    suggest.mockImplementationOnce((request) => {
      pendingSignal = request.signal;
      return new Promise<ColumnPreview>((resolve, reject) => {
        finishRequest = () =>
          service
            .columns({ ...request, signal: new AbortController().signal })
            .then(resolve, reject);
      });
    });
    await user.click(screen.getByRole('button', { name: '檢查欄位 虛構匯出.json' }));
    expect(pendingSignal?.aborted).toBe(false);
    rerender(<ImportReviewApp identity="乙" createService={createService} />);
    expect(pendingSignal?.aborted).toBe(true);
    await act(() => finishRequest?.() ?? Promise.resolve());
    expect(await screen.findByText('目前沒有可續辦的批次。')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByText(vendorError)).toBeNull();
  });
});
