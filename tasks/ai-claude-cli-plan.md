# 實作計畫：文字記帳改走 Claude 訂閱

> 狀態：**2026-12-24 開發者核可，含 C0、C3、C4 共 44 次真實呼叫**。規格：[`phase-4a-ai-claude-cli.md`](../docs/specs/phase-4a-ai-claude-cli.md)。任務：[`ai-claude-cli-todo.md`](ai-claude-cli-todo.md)。

## 元件

- **監督核心**：啟動 CLI、計時、核對登入方式與實際模型、結束整組程序。T15c 原本就要做，這裡先完成共用部分。
- **文字請求格式**：API 與 VM 服務之間的固定格式。與文件辨識的格式分開檢查。
- **`claude-cli` provider**：實作現有的 `LLMProvider`。VM 走連線檔，開發機走薄轉接層。兩者使用同一個監督核心。
- **名額與允許名單**：放在 `AiService`。
- **服務設定範本**：1 組 systemd 服務與連線檔、1 個上傳限制程式，加上該帳號的防火牆規則。

## 會改的主要檔案

- `apps/api/src/ai/ai.service.ts`：名單、名額、中斷處理。現在會把所有 provider 錯誤都轉成 `AI_UNAVAILABLE`，需分出額度用完。
- `apps/api/src/ai/llm-provider.ts`：`LlmProviderError` 新增「額度用完」與「忙碌」。
- `apps/api/src/ai/llm-provider.factory.ts`、`apps/api/src/config/env.validation.ts`：新 provider 與 3 個變數。名單的解析方式照 `import-env.ts`。
- `packages/shared/src/constants/error-codes.ts` 與網頁的錯誤訊息。
- `.env.example`、`ops/deploy/ledger-api.env.example`。

## 順序與相依

1. **C0 先確認 CLI 可行**（1 次真實呼叫，在開發機）。先用本機假伺服器確認參數與請求數，再送 1 句虛構句子。確認 `--safe-mode`、`--system-prompt`、JSON 格式、`--max-turns 1`、實際模型與花費時間。不通過就停下回報，不寫後續程式。
2. **C1 監督核心與文字請求**（離線）。相依 C0。T15c 之後沿用，不另寫一套。
3. **C2 provider、名單、名額、錯誤碼、網頁訊息**（離線）。相依 C1。「指定類型」先合併。
4. **C3 正確率測試**（42 次真實呼叫，在開發機）。
5. **C4 開發機切換**。改 `apps/api/.env`，由 main 工作區重新啟動。以虛構句子送 1 次。
6. **C5 VM 服務範本**（離線）。安裝與驗收併入 T15e。主機操作與 21 次真實呼叫另審。
7. **C6 移除 Vertex 與 GLM**。相依 C4、C5 都通過。

C4 完成後，開發機就不再使用 Vertex。

**真實呼叫**：C0、C3、C4 合計 44 次。腳本累計次數，重新啟動不歸零，到 44 次就停。失敗不自動補跑。

### C6 移除清單

- `apps/api/src/ai/` 的 `glm`、`vertex`、`vertex-anthropic`、OpenAI 相容 provider、Google token 來源與測試。
- `ai-vertex-isolation.e2e-spec.ts`、`ai-haiku-isolation.e2e-spec.ts`。其中的隔離與不外洩條件，先移到新 provider 的測試。
- `apps/api/package.json` 的 `google-auth-library`。
- `.env.example`、`ops/deploy/ledger-api.env.example`、`docs/specs/r5-vm-deploy.md` 決策 536 的舊設定。

## 風險與處理

| 風險                                  | 處理                                                                      |
| ------------------------------------- | ------------------------------------------------------------------------- |
| CLI 的參數組合不能用，或速度太慢      | C0 先用 1 次呼叫確認，再寫程式                                            |
| Haiku 經 CLI 的正確率下降             | C3 未達門檻就停，不進 C4。列出錯誤，由開發者決定模型                      |
| `--safe-mode` 與 1 年期憑證不相容     | 只影響 VM。開發機沿用現有登入，不受阻擋。T15c 的短句呼叫會確認            |
| 監督核心同時服務 2 條線，改動互相影響 | 請求格式分開。每次修改都跑 2 邊的替身測試                                 |
| Windows 與 Linux 結束程序的方式不同   | 2 個平台各跑一次殘留程序測試。CI 只涵蓋 Linux，Windows 由協調者執行並記錄 |
| 4 GB 記憶體不足                       | SC-P62 量測峰值與交換用量。未通過就不啟用 VM 的文字服務                   |

## 回復

- C4 之後：改回 `LLM_PROVIDER=vertex-anthropic` 並重新啟動。
- C6 之後：清空 `LLM_PROVIDER`，只剩手動記帳。要恢復 Vertex 須回復該 PR 並重設 Google 設定。
- 資料庫沒有變更，不需還原資料。

## 影響其他工作線

- main：分配編號，並安排開發機切換。
- 文字 AI 工作線（ai-4a）：`apps/api/src/ai/**` 會修改。
- 文件匯入：T15c 改為沿用 C1 的監督核心。

## 驗證點

- C1、C2 各自通過完整本機檢查與 CI，並由獨立審查者檢查計費、隔離與程序結束。
- C0、C3 的實際次數、時間與錯誤記在本計畫。

## 執行紀錄

### C0（2026-12-24，通過，真實呼叫累計 1／44）

環境：Windows 開發機，CLI 2.1.356，沿用已登入的訂閱帳號。句子為虛構內容。

| 項目       | 結果                                                                |
| ---------- | ------------------------------------------------------------------- |
| 模型       | 啟動與回覆都是 `claude-haiku-5-5`，沒有換模型                       |
| 草稿       | 1 筆，格式正確。型別、金額、日期、帳本、分類、帳戶都正確            |
| 時間       | 全程 1.8 秒，其中 API 1.5 秒                                        |
| 記憶體峰值 | 主程序 156 MiB（未計子程序）                                        |
| token      | 輸入 390、寫入快取 2,349、輸出 253                                  |
| 登入方式   | 沒有使用 API 金鑰，未動用額外用量。每週額度狀態為 `allowed_warning` |
| 對外請求   | 只有 1 則回覆。真實請求數無法直接計算，由假伺服器的結果推定為 1 次  |

假伺服器（隔離的設定目錄與假金鑰）收到的請求數：

| 情況                                                          | 請求數 | 草稿 |
| ------------------------------------------------------------- | ------ | ---- |
| 成功                                                          | 1      | 1    |
| 格式錯誤、401、429、500、529、連線中斷、不回應（25 秒後結束） | 各 1   | 0    |
| 400（一般）                                                   | 3      | 0    |
| 截斷的文字、拒答（不處理時）                                  | 4、2   | 0    |
| 截斷的文字、拒答（監督程式立即結束，每種測 24 次）            | 各 1   | 0    |
| 400（餘額不足）                                               | 1      | 0    |

只測 1 句，不代表正確率或一般速度。這 2 項由 C3 測量。假伺服器使用 API 金鑰登入，與訂閱登入的重送行為可能不同。

### C1（2026-12-24，離線）

- 把登入核對、串流解析、程序終止與清理放進共用核心。文字服務另有第 1 版固定格式。
- Windows 使用 Job Object 追蹤整棵程序樹。實測確認 Windows 執行檔啟動需要 `SYSTEMROOT`，已列入允許清單。
- `pnpm lint`、`pnpm typecheck`、`pnpm test` 與 `pnpm format:check` 通過。測試共通過 3,809 項，既有 15 項略過。C1 的 55 項全部通過。
- Windows 中斷重複測試 20 次，殘留 0。7 項變異檢查都觸發預期失敗，已還原。本機紀錄 `docs/artifacts/ai-cli/c1-report.md` 包含完整指令與 TC 對照。
- 本機 Debian 沒有 Linux 版 Node 與 pnpm。Linux 替身測試待驗。真實 CLI 呼叫數為 0，登入欄位與假伺服器計數待協調者驗證。
