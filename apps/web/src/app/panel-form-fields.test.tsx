/** 用同一張表單驗證非同步初值、人工輸入與存檔後初值的界線。 */
import { act, renderHook } from '@testing-library/react';
import { type ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import {
  PanelFormFieldsContext,
  usePanelFormFields,
  type PanelFormRegistration,
} from './panel-form-fields';

describe('右欄欄位登記', () => {
  function mountFields() {
    const registered = new Set<PanelFormRegistration>();
    function register(form: PanelFormRegistration) {
      registered.add(form);
      return () => {
        registered.delete(form);
      };
    }
    function wrapper({ children }: { children: ReactNode }) {
      return (
        <PanelFormFieldsContext.Provider value={register}>
          {children}
        </PanelFormFieldsContext.Provider>
      );
    }
    const view = renderHook(
      (fields: { account: string; amount: string }) =>
        usePanelFormFields(fields, { trackEdits: true }),
      { wrapper, initialProps: { account: '', amount: '' } },
    );
    return { ...view, dirty: () => [...registered].some((form) => form.isDirty()) };
  }

  it('晚到的帳戶成為未編輯欄位的初值，輸入後還原就清除未存狀態', () => {
    const form = mountFields();
    form.rerender({ account: '現金', amount: '' });
    expect(form.dirty()).toBe(false);
    act(() => form.result.current.markEdited('account'));
    form.rerender({ account: '銀行', amount: '' });
    expect(form.dirty()).toBe(true);
    form.rerender({ account: '現金', amount: '' });
    expect(form.dirty()).toBe(false);
  });

  it('其他欄位晚到時保留已編輯欄位的初值', () => {
    const form = mountFields();
    act(() => form.result.current.markEdited('amount'));
    form.rerender({ account: '現金', amount: '725' });
    form.rerender({ account: '銀行', amount: '725' });
    expect(form.dirty()).toBe(true);
    form.rerender({ account: '銀行', amount: '' });
    expect(form.dirty()).toBe(false);
  });

  it('儲存後沿用的欄位成為下一筆初值，資料更新不會重新標記', () => {
    const form = mountFields();
    act(() => form.result.current.markEdited('account'));
    form.rerender({ account: '銀行', amount: '' });
    expect(form.dirty()).toBe(true);
    act(() => form.result.current.acceptSavedFields());
    expect(form.dirty()).toBe(false);
    form.rerender({ account: '銀行', amount: '' });
    expect(form.dirty()).toBe(false);
    act(() => form.result.current.markEdited('account'));
    form.rerender({ account: '現金', amount: '' });
    expect(form.dirty()).toBe(true);
  });
});
