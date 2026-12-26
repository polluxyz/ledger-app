# ai-4a 交接

## 2026-12-20 每週補查

AI 線協調者保留本區與語音子區。`ai-4a` 的 2 個獨有提交均在已合併的 #244。本區有 1 個聊天。`voice-acceptance` 有 1 份未提交的驗收表。派工 `ctx_6c473e9890b7` 已退出，缺少 `worker_done`。使用者指定保留該聊天。語音負責人約到桌機現場驗收時重查，並向 AI 線協調者回報。

## 現況與下一步

1. Haiku 的格式修正已合併。SC-P51、SC-P52 共 74/74 筆通過。[格式修正 PR #244](https://github.com/polluxyz/ledger-app/pull/244) · [實測紀錄](../../tasks/archive/ai-haiku-plan.md#7-實作紀錄)
2. 主工作區已切換 Haiku。第 81 次在 3200 暫時服務驗證通過，累計 81/100 次。計畫與任務清單已封存。[任務清單](../../tasks/archive/ai-haiku-todo.md)
3. 語音第 1～4 版已部署。`voice-acceptance` 已掛在本線，保有待填驗收表。沿用 `ctx_6c473e9890b7` 回報通道，主區接回本次結果，ai-4a 負責本線後續驗收。約到現場時重查。與開發者約桌機 Chrome 現場驗收，記錄 T3 後完成 T4。手機虛擬鍵盤與 AI 欄位的位置另待實機確認。[語音任務](../../tasks/ai-voice-todo.md)
4. [匯入規劃](../operations/import-planning.md)已交由 transaction-import 負責。語音現場驗收仍由本線處理。

## 2026-11-22 每週補查

AI 線協調者保留 `ai-4a` 及直屬的 `voice-acceptance`。本線的 2 個獨有提交均列於已合併的 [#244](https://github.com/polluxyz/ledger-app/pull/244)。語音區有 1 個未提交的驗收表。派工 `ctx_6c473e9890b7` 尚無完成回報，對話由使用者指定保留。語音負責人約到桌機現場驗收時重查。

## 操作限制

- De-identify cloud resources, requests, logs and reports. Explain to the developer before creating resources or increasing permissions.
- 11-28 後若新模型不可用，依[規格決策 405](../specs/phase-4a-ai-haiku.md)關閉 AI 解析。
- Reassess tail latency and privacy before opening to external users. 舊模型的驗收數字、已知問題與本機工具位置見[歷史交接](https://github.com/polluxyz/ledger-app/blob/d190f4fd76c6f261e0bd84ff68d43eb46b2c4f25/docs/handoff/ai-4a.md)。

## 2026-11-29 每週補查

AI 線協調者保留本區與直屬的 `voice-acceptance`。本區有進行中的聊天與 1 個連線終端。2 個獨有提交 `6a926c5`、`c3f3356` 均列於已合併的 [#244](https://github.com/polluxyz/ledger-app/pull/244)。

語音區有 1 份未提交的驗收表、1 個聊天及 1 個連線終端。派工 `ctx_6c473e9890b7` 沒有完成回報，Orca 記錄使用者要求保留對話。語音負責人完成桌機現場驗收並回報時重查。

## 2026-12-06 每週補查

AI 線協調者保留本區與語音子區。本區的 2 個獨有提交都列於已合併的 [#244](https://github.com/polluxyz/ledger-app/pull/244)。3 項檢查通過。語音負責人保留 1 份未提交的驗收表。派工 `ctx_6c473e9890b7` 尚無完成回報。Orca 仍保留指定的語音對話。桌機現場驗收並回報時，一併重查 2 區。

## 2026-12-13 每週補查

AI 線協調者保留本區及直屬語音子區。本區的 2 個獨有提交均列於已合併的 #244，3 項檢查通過。語音區有 1 份未提交的驗收表。派工 `ctx_6c473e9890b7` 已退出，但沒有 `worker_done`（派工完成回報）。Orca 記錄使用者指定保留對話。語音負責人於桌機現場驗收並回報後，與 AI 線協調者重查兩區。
