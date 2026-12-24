/** 暫停頁面時，讓頁面及其側欄的 modal 釋放背景與焦點。 */
import { createContext } from 'react';

export const DialogPauseContext = createContext<boolean | null>(null);
