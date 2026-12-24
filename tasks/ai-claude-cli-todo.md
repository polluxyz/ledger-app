# 任務：文字記帳改走 Claude 訂閱

> 狀態：**2026-12-24 開發者核可，含 C0、C3、C4 共 44 次真實呼叫**。計畫：[`ai-claude-cli-plan.md`](ai-claude-cli-plan.md)。

- [x] **C0 確認 CLI 可行**（1 次真實呼叫）
  - 驗收：實際模型是 `claude-haiku-5-5`，JSON 格式正確，對外請求為 1 次。記下時間、記憶體與 token。
  - 驗證：先連本機假伺服器，再送 1 句虛構句子。
- [ ] **C1 監督核心與文字請求**
  - 驗收：TC-B 的強制結束、TC-C、TC-D、TC-F。
  - 驗證：替身程式測試，Linux 與 Windows 各 1 次。
  - 進度：監督核心及文字格式已實作。Windows 中斷重複測試 20 次，殘留 0。Linux 待驗。
  - 本機紀錄：`docs/artifacts/ai-cli/c1-report.md`。
- [ ] **C2 provider、名單與名額**
  - 驗收：TC-A、TC-B、TC-E、TC-F、TC-G。
  - 驗證：API 單元、API e2e、網頁單元。
- [ ] **C3 正確率測試**（42 次真實呼叫）
  - 驗收：TC-H、TC-I。
- [ ] **C4 開發機切換**（1 次真實呼叫）
  - 驗收：送 1 句虛構句子，畫面出現草稿。停用後，手動記帳照常。
- [ ] **C5 VM 服務**（主機操作與真實呼叫另審）
  - 驗收：TC-J。
- [ ] **C6 移除 Vertex 與 GLM**
  - 驗收：移除清單逐項完成。完整檢查通過。
