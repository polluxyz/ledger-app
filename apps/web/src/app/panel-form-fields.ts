/** 登記右欄表單的未存欄位與儲存鎖。 */
import { createContext, useCallback, useContext, useLayoutEffect, useRef, useState } from 'react';

export type PanelFormScope = 'debt';

export interface PanelFormRegistration {
  isDirty: () => boolean;
  isSaving: () => boolean;
  saving: boolean;
  scope?: PanelFormScope;
}

export const PanelFormFieldsContext = createContext<
  ((form: PanelFormRegistration) => () => void) | null
>(null);

export function usePanelFormFields<T extends object>(
  fields: T,
  {
    scope,
    trackEdits = false,
  }: {
    scope?: PanelFormScope;
    trackEdits?: boolean;
  } = {},
) {
  const register = useContext(PanelFormFieldsContext);
  const initial = useRef({ ...fields });
  const [edited, setEdited] = useState<ReadonlySet<keyof T>>(() => new Set());
  const dirty = useRef(false);
  const [saveCount, setSaveCount] = useState(0);
  const previousSaveCount = useRef(saveCount);
  const savingRef = useRef(false);
  const [saving, setSaving] = useState(false);
  const isDirty = useCallback(() => dirty.current, []);
  const isSaving = useCallback(() => savingRef.current, []);
  const runSaving = useCallback(async (write: () => Promise<unknown>) => {
    // 事件可能在同一輪連續送達，先上鎖，再讓畫面反映狀態。
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    try {
      await write();
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }, []);

  useLayoutEffect(() => {
    if (saveCount !== previousSaveCount.current) {
      // 連續新增會沿用部分欄位。以成功後顯示的值作為下一筆的初始內容。
      previousSaveCount.current = saveCount;
      initial.current = { ...fields };
    }
    if (trackEdits) {
      // 資料晚到時只更新未曾編輯的初值。已編輯欄位保留輸入前的初值供還原比較。
      for (const field of Object.keys(fields) as (keyof T)[]) {
        if (!edited.has(field)) initial.current[field] = fields[field];
      }
    }
    dirty.current = JSON.stringify(fields) !== JSON.stringify(initial.current);
  });
  useLayoutEffect(
    () => register?.({ isDirty, isSaving, saving, scope }),
    [register, isDirty, isSaving, saving, scope],
  );

  const acceptSavedFields = useCallback(() => {
    setEdited(new Set());
    setSaveCount((count) => count + 1);
  }, []);
  const hasEditedField = (field: keyof T) => edited.has(field);
  const markEdited = useCallback((...fields: (keyof T)[]) => {
    setEdited((current) =>
      fields.every((field) => current.has(field)) ? current : new Set([...current, ...fields]),
    );
  }, []);
  return { acceptSavedFields, hasEditedField, isDirty, isSaving, markEdited, runSaving, saving };
}
