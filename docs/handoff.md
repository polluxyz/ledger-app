# 工作區交接

On takeover read your workspace handoff. Update it and its index row. Merge both with the final PR for that work.

| 工作區                                    | 現況與下一步                                  |
| ----------------------------------------- | --------------------------------------------- |
| [main](handoff/main.md)                   | 11-29 補查保留 6 區。下次 12-06。             |
| [ai-4a](handoff/ai-4a.md)                 | Haiku 已結案。語音待現場驗收。                |
| [匯入中心](handoff/transaction-import.md) | 12-15 T03 離線試做通過。接續 T04。            |
| [review-specs](handoff/review-specs.md)   | VB：網站可用；剩換 IP 後重連驗收。下一步 VC。 |
| [web-unslop](handoff/web-unslop.md)       | 2p 已合併（#252）。手機版面待網頁定案後大改。 |
| [account-types](handoff/account-types.md) | 2t 已合併（#263）並部署 dev。                 |

## 共用資源與操作限制

- main 分配新編號。決策 529～546 已由部署規格暫編，分配前須核對。下一個 W 號 W366。workflow-migration 用了決策 513～528 與 `SC-WF`。
- transaction-import 待 main 確認 4d、共用決策號、畫面號、驗收前綴及專屬測試庫。功能內編號不占用共用號碼。
- 2026-12-04 規則檔改名（#265）：`CLAUDE.md` → `AGENTS.md`，舊 §8～§14 變成 §9～§15。合併 `main` 後重開 session，舊引用依 [舊引用對照](README.md#舊引用對照) 換算。
- account-types 保留決策 443～462、W331～W340 與驗收前綴 `SC-AT`；2r logo 保留決策 463～472、W341～W345 與 `SC-IL`；2s 機構選單保留決策 473～492、W346～W355 與 `SC-IP`；2t AI 帳戶候選保留決策 493～512、W356～W365 與 `SC-AC`。
- web-unslop 保留決策 407～442、W307～W330。R5 保留 385～394、W300～W306 與 `SC-BK`。
- The workspace merging later resolves shared-file conflicts.
- Before inviting external testers, complete the privacy policy and AI informed consent, and confirm the use case with the model provider. See [新分類規格 §8](specs/phase-4a-ai-new-category.md)。

[首頁與統計結案](handoff/stats-2j.md) · [歷次分配與開發者偏好](https://github.com/polluxyz/ledger-app/blob/d190f4fd76c6f261e0bd84ff68d43eb46b2c4f25/docs/handoff.md)
