/** 右側欄以各表單的欄位值判定未存內容。 */
import { createContext, useCallback, useContext, useLayoutEffect, useRef, useState } from 'react';

export type PanelFormScope = 'debt';

export const PanelFormFieldsContext = createContext<
  ((read: () => boolean, scope?: PanelFormScope) => () => void) | null
>(null);

export function usePanelFormFields<T extends object>(fields: T, scope?: PanelFormScope) {
  const register = useContext(PanelFormFieldsContext);
  const initial = useRef(fields);
  const dirty = useRef(false);
  const [saveCount, setSaveCount] = useState(0);
  const previousSaveCount = useRef(saveCount);

  useLayoutEffect(() => {
    if (saveCount !== previousSaveCount.current) {
      // 連續新增會沿用部分欄位。以成功後顯示的值作為下一筆的初始內容。
      previousSaveCount.current = saveCount;
      initial.current = fields;
    }
    dirty.current = JSON.stringify(fields) !== JSON.stringify(initial.current);
  });
  useLayoutEffect(() => register?.(() => dirty.current, scope), [register, scope]);

  const acceptSavedFields = useCallback(() => setSaveCount((count) => count + 1), []);
  const applyDefaults = useCallback((defaults: Partial<T>) => {
    initial.current = { ...initial.current, ...defaults };
  }, []);
  return { acceptSavedFields, applyDefaults };
}
