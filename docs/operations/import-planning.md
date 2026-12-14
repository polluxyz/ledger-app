# 匯入規劃

2026-12-14 開發者核可[交易資料匯入中心規格](../specs/phase-4d-transaction-import.md)。後續由 [transaction-import 工作區](../handoff/transaction-import.md)負責。語音驗收仍由 ai-4a 負責。

- 先驗證銀行與信用卡 PDF、網銀截圖，同步支援本機讀表。外傳前由上傳者逐頁預覽並按需遮蔽。只送確認過的副本。辨識與入帳分開確認。
- 採備份 A。原檔、工作副本及未確認內容不得進入備份。清除及隔離還原依規格 §5.2。
- Use synthetic data in development and review. During cleanup report only categories for real financial records, imports and credentials. Omit filenames and contents. See [清理規則](../multi-agent-local.md#cleanup).
