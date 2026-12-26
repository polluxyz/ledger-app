# 工作區交接

On takeover read your workspace handoff. Update it and its index row. Merge both with the final PR for that work.

| 工作區                                                            | 現況與下一步                                                                             |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| [main](handoff/main.md)                                           | 12-20 補查收起 1 區。12-26 核對含 main 共 11 區，其中 2 區是匯入線臨時子區。下次 12-27。 |
| [ai-4a](handoff/ai-4a.md)                                         | Haiku 已結案。語音待現場驗收。                                                           |
| [匯入中心](handoff/transaction-import.md)                         | T15a、T15b 已合併（#316、#318）。T15c 實作中，匯入維持停用。分期草稿、實機與還原待續。   |
| [網頁 AI 助手](handoff/transaction-import.md#2026-12-20-每週補查) | 助手面板與對話已合併（#334、#339～#342）。原區仍有未提交交接及示範稿。                   |
| [review-specs](handoff/review-specs.md)                           | R5 已結案（#277）。部署 B 階段進行中。VB：網站可用；剩換 IP 後重連驗收。下一步 VC。      |
| [web-unslop](handoff/web-unslop.md)                               | 2p 已合併（#252）。手機版面待網頁定案後大改。                                            |
| [account-types](handoff/account-types.md)                         | 2t 已合併（#263）並部署 dev。                                                            |

## 共用資源與操作限制

- main 分配新編號。決策 529～546 由部署規格使用。547～556 與 `SC-P53`～`SC-P62` 給文字記帳改走 Claude CLI（依序對應 TC1～TC10、TC-A～TC-J）。557～574 與 `SC-P63`～`SC-P80` 給 4e 助手對話（依序對應 CD1～CD18、AT-01～AT-18）。下一個決策號 575，下一個 `SC-P81`。下一個 W 號 W366。workflow-migration 用了決策 513～528 與 `SC-WF`。
- transaction-import 待 main 確認 4d、共用決策號、畫面號、驗收前綴及專屬測試庫。功能內編號不占用共用號碼。
- 2026-12-04 規則檔改名（#265）：`CLAUDE.md` → `AGENTS.md`，舊 §8～§14 變成 §9～§15。合併 `main` 後重開 session，舊引用依 [舊引用對照](README.md#舊引用對照) 換算。
- account-types 保留決策 443～462、W331～W340 與驗收前綴 `SC-AT`；2r logo 保留決策 463～472、W341～W345 與 `SC-IL`；2s 機構選單保留決策 473～492、W346～W355 與 `SC-IP`；2t AI 帳戶候選保留決策 493～512、W356～W365 與 `SC-AC`。
- web-unslop 保留決策 407～442、W307～W330。R5 保留 385～394、W300～W306 與 `SC-BK`。
- The workspace merging later resolves shared-file conflicts.
- Before inviting external testers, complete the privacy policy and AI informed consent, and confirm the use case with the model provider. See [新分類規格 §8](specs/phase-4a-ai-new-category.md)。

[首頁與統計結案](handoff/stats-2j.md) · [歷次分配與開發者偏好](https://github.com/polluxyz/ledger-app/blob/d190f4fd76c6f261e0bd84ff68d43eb46b2c4f25/docs/handoff.md)
