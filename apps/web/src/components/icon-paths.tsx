import type { ReactNode } from 'react';

/**
 * 圖示的筆畫資料，給  用（phase-2h D6b）。
 *
 * 與元件分開放，是因為 React 的 fast refresh 要求「匯出元件的檔案只匯出元件」；
 * 名稱清單（給測試逐一檢查）與型別放這裡。
 *
 * 規格：24×24 的格子、1.8 的線寬、圓角端點、只描邊不填色。新增圖示時照這個畫，
 * 整組看起來才一致。
 */
export const ICON_PATHS = {
  home: (
    <>
      <path d="M3 11l9-8 9 8" />
      <path d="M5 10v10h14V10" />
    </>
  ),
  book: (
    <>
      <path d="M4 4h12a3 3 0 0 1 3 3v13H7a3 3 0 0 1-3-3z" />
      <path d="M4 17h15" />
    </>
  ),
  wallet: (
    <>
      <rect x="3" y="6" width="18" height="13" rx="2" />
      <path d="M3 9h18" />
      <path d="M16 12.5h2" />
    </>
  ),
  cash: (
    <>
      <rect x="3" y="6" width="18" height="12" rx="2" />
      <circle cx="12" cy="12" r="3" />
      <path d="M6 12h1M17 12h1" />
    </>
  ),
  bank: <path d="M3 9l9-5 9 5H3zM5 11v7M10 11v7M14 11v7M19 11v7M3 20h18" />,
  creditCard: (
    <>
      <rect x="3" y="5" width="18" height="14" rx="2" />
      <path d="M3 10h18M6 15h4" />
    </>
  ),
  tag: (
    <>
      <path d="M3 3h8l10 10-8 8L3 11z" />
      <circle cx="7.5" cy="7.5" r="1.3" />
    </>
  ),
  user: (
    <>
      <circle cx="12" cy="8" r="3.5" />
      <path d="M5 20c0-3.5 3.1-5.5 7-5.5s7 2 7 5.5" />
    </>
  ),
  edit: (
    <>
      <path d="M4 20h4L19 9l-4-4L4 16z" />
      <path d="M13.5 6.5l4 4" />
    </>
  ),
  trash: (
    <>
      <path d="M4 7h16" />
      <path d="M9 7V4h6v3" />
      <path d="M6 7l1 13h10l1-13" />
    </>
  ),
  transfer: (
    <>
      <path d="M4 8h14l-3-3" />
      <path d="M20 16H6l3 3" />
    </>
  ),
  /* 收據。2i 的側欄「交易」分頁用它。 */
  receipt: (
    <>
      <path d="M6 3h12v18l-3-1.8-3 1.8-3-1.8-3 1.8z" />
      <path d="M9 8h6M9 12h6" />
    </>
  ),
  /* 長條統計圖。側欄收合時能與交易收據清楚區分。 */
  chart: <path d="M4 20h16M6 17v-4h3v4M11 17V8h3v9M16 17V4h3v13" />,
  /* 齒輪。2i 的使用者選單「設定」用它。 */
  gear: (
    <>
      <circle cx="12" cy="12" r="3" />
      <path d="M10.6 3h2.8l.4 2.2 1.9.8 1.8-1.3 2 2-1.3 1.8.8 1.9 2.2.4v2.8l-2.2.4-.8 1.9 1.3 1.8-2 2-1.8-1.3-1.9.8-.4 2.2h-2.8l-.4-2.2-1.9-.8-1.8 1.3-2-2 1.3-1.8-.8-1.9L3 13.4v-2.8l2.2-.4.8-1.9L4.7 6.5l2-2 1.8 1.3 1.9-.8z" />
    </>
  ),
  plus: <path d="M12 5v14M5 12h14" />,
  /* 首頁收支摘要以金流方向區別支出與收入；結餘使用等號。 */
  arrowUpRight: <path d="M7 17 17 7M7 7h10v10" />,
  arrowDownLeft: <path d="M17 7 7 17M7 7v10h10" />,
  equal: <path d="M5 8h14M5 16h14" />,
  /* 助手。大四角星加右上十字與左下小圓，沿用面板最初的 Lucide Sparkles 圖形（ISC 授權）。
   * `data-spark` 讓助手按鈕分別播放三個部分的動畫。 */
  assistant: (
    <>
      <path
        data-spark="star"
        d="M11.017 2.814a1 1 0 0 1 1.966 0l1.051 5.558a2 2 0 0 0 1.594 1.594l5.558 1.051a1 1 0 0 1 0 1.966l-5.558 1.051a2 2 0 0 0-1.594 1.594l-1.051 5.558a1 1 0 0 1-1.966 0l-1.051-5.558a2 2 0 0 0-1.594-1.594l-5.558-1.051a1 1 0 0 1 0-1.966l5.558-1.051a2 2 0 0 0 1.594-1.594z"
      />
      <path data-spark="cross" d="M20 2v4M22 4h-4" />
      <circle data-spark="ring" cx="4" cy="20" r="2" />
    </>
  ),
  menu: <path d="M4 7h16M4 12h16M4 17h16" />,
  calendar: (
    <>
      <rect x="4" y="5" width="16" height="15" rx="2" />
      <path d="M4 10h16M9 3v4M15 3v4" />
    </>
  ),
  chevronLeft: <path d="M15 6l-6 6 6 6" />,
  chevronRight: <path d="M9 6l6 6-6 6" />,
  chevronDown: <path d="M7 10l5 5 5-5" />,
  close: <path d="M6 6l12 12M18 6L6 18" />,
  logout: (
    <>
      <path d="M10 4H5v16h5" />
      <path d="M14 8l4 4-4 4" />
      <path d="M18 12H9" />
    </>
  ),
  sun: (
    <>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
    </>
  ),
  moon: <path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z" />,
  monitor: (
    <>
      <rect x="3" y="4" width="18" height="12" rx="2" />
      <path d="M8 20h8M12 16v4" />
    </>
  ),
} satisfies Record<string, ReactNode>;

export type IconName = keyof typeof ICON_PATHS;

/** 所有圖示的名稱，給測試逐一檢查用。 */
export const ICON_NAMES = Object.keys(ICON_PATHS) as IconName[];
