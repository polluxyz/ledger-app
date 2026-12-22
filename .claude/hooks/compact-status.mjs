// 對話壓縮後補回現況（SessionStart hook，matcher 為 compact）。
//
// 壓縮只留摘要，run id、終端機 handle、PR 編號這類精確值可能失真；曾有寫錯 PR 編號
// 而誤合併別人 PR 的事故。這裡直接向 git、gh、orca 查，輸出會加進壓縮後的 context，
// 讓 agent 以系統狀態為準，而不是靠摘要記憶。
//
// 任何一項查不到（不在 Orca 終端機、沒網路、沒有 run）就略過那一項，不讓 hook 失敗。

import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

function run(command, args) {
  try {
    return execFileSync(command, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 15000,
      maxBuffer: 16 * 1024 * 1024,
    }).trim();
  } catch {
    return null;
  }
}

function runJson(runner, command, args) {
  try {
    return JSON.parse(runner(command, args));
  } catch {
    return null;
  }
}

const CHILD_LIMIT = 10;
const COMMENT_LIMIT = 120;

// 只有這些狀態算結束；沒看過的狀態或缺欄位都當成進行中，避免把執行中的工作誤報成已收尾。
const SETTLED = new Set(["completed", "failed", "abandoned", "stopped", "cancelled"]);

function isSettled(worker) {
  return SETTLED.has(worker?.dispatchStatus);
}

// 精簡輸出沒有 run 物件與 dispatchStatus，所以 orchestration 查詢都用 --full。
function orchestration(command, ...args) {
  return runJson(command, "orca", ["orchestration", ...args, "--full", "--json"])?.result;
}

function oneLine(text) {
  return text.replace(/\s+/g, " ").trim();
}

// worker 收尾後工作區常留在原地，壓縮後的 agent 不會主動想到要清。這裡只列出，不移除。
// 任何查詢失敗或欄位不符就回傳空陣列：無法確定 dispatch 狀態時，不能說它已經結束。
function leftoverChildren(command) {
  const here = runJson(command, "orca", ["worktree", "current", "--json"])?.result?.worktree?.id;
  if (typeof here !== "string" || !here) return [];
  const listing = runJson(command, "orca", ["worktree", "ps", "--json"])?.result;
  if (!Array.isArray(listing?.worktrees)) return [];
  const children = listing.worktrees.filter(item =>
    item?.parentWorktreeId === here
    && [item.worktreeId, item.displayName, item.workspaceStatus, item.comment]
      .every(value => typeof value === "string"));
  if (!children.length) return [];

  // 預設只回最新 100 筆 dispatch，另查 active 才不會漏掉較早派出、仍在執行的 worker。
  const busy = new Set();
  for (const filter of [[], ["--terminal-state", "active"]]) {
    const workers = orchestration(command, "worker-list", ...filter)?.workers;
    if (!Array.isArray(workers)) return [];
    for (const worker of workers) {
      if (isSettled(worker)) continue;
      const workspace = worker?.projection?.workspace?.id ?? worker?.resource?.worktreeId;
      if (typeof workspace !== "string") return [];
      busy.add(workspace);
    }
  }

  const leftovers = children.filter(item =>
    !busy.has(item.worktreeId)
    && Array.isArray(item.agents)
    && item.agents.every(agent => agent?.state === "done"));
  if (!leftovers.length) return [];

  const lines = [`- 直屬子工作區有 ${leftovers.length} 個查不到進行中的 dispatch：`];
  for (const item of leftovers.slice(0, CHILD_LIMIT)) {
    const comment = [...oneLine(item.comment)];
    const text = comment.length > COMMENT_LIMIT
      ? `${comment.slice(0, COMMENT_LIMIT).join("")}…`
      : comment.join("");
    lines.push(`  - ${oneLine(item.displayName)}（${item.workspaceStatus}）：${text || "沒有寫保留原因"}`);
  }
  if (leftovers.length > CHILD_LIMIT)
    lines.push(`  - 還有 ${leftovers.length - CHILD_LIMIT} 個未列出`);
  if (listing.truncated === true)
    lines.push("  - Orca 只回傳部分工作區，清單可能不完整");
  lines.push("  處理方式：依 docs/multi-agent.md §1 確認後移除，或在 comment 寫明保留原因與再檢查時機。");
  return lines;
}

export function statusLines(runner = run) {
  const lines = ["壓縮後的現況（hook 從 git、gh、orca 查得，精確值以此為準）："];

  function command(name, args) {
    try {
      return runner(name, args);
    } catch {
      return null;
    }
  }

  const branch = command("git", ["branch", "--show-current"]);
  const head = command("git", ["rev-parse", "--short", "HEAD"]);
  if (branch || head)
    lines.push(`- 分支：${branch || "(detached)"} @ ${head || "?"}`);

  if (branch) {
    const onMain = branch === "main";
    const args = onMain
      ? ["pr", "list", "--state", "open", "--limit", "30", "--json", "number,headRefName,title"]
      : ["pr", "list", "--head", branch, "--state", "all", "--json", "number,state,title"];
    const pulls = runJson(command, "gh", args);
    if (Array.isArray(pulls)) {
      for (const pull of pulls) {
        if (!pull || typeof pull !== "object" || pull.number == null) continue;
        lines.push(onMain
          ? `- 開啟中的 PR #${pull.number}（${pull.headRefName}）${pull.title}`
          : `- PR #${pull.number}（${pull.state}）${pull.title}`);
      }
      if (onMain && pulls.length === 30)
        lines.push("- 開啟中的 PR 清單可能不完整（最多列出 30 筆）。");
    }
  }

  const activeRun = orchestration(command, "run-current")?.run;
  if (activeRun) {
    const coordinator = activeRun.coordinator_handle;
    lines.push(
      `- Orca run：${activeRun.id}「${activeRun.objective}」${coordinator ? `，coordinator ${coordinator}` : ""}`,
    );
    const workers = orchestration(command, "worker-list")?.workers;
    for (const worker of Array.isArray(workers) ? workers : []) {
      if (!worker || typeof worker !== "object") continue;
      // 已結束的 dispatch 不用再盯，只列還沒收尾的。
      if (isSettled(worker)) continue;
      const terminal = worker.agentTerminalHandle;
      lines.push(
        `- worker：dispatch ${worker.dispatchId}（${worker.workerState}／${worker.dispatchStatus}）${terminal ? `，terminal ${terminal}` : ""}`,
      );
    }
  }

  // 放在 run 區塊外：沒有綁定 run 的 session 也要看到留下的工作區。
  lines.push(...leftoverChildren(command));

  return lines;
}

// Node 載入進入點時會解開連結，argv[1] 卻保留原樣；兩邊都轉成實際路徑再比，
// 專案放在 junction 或 symlink 底下時 hook 才不會什麼都不印。
function directRun() {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (directRun()) {
  try {
    console.log(statusLines().join("\n"));
  } catch {
    // 查到的資料形狀不對時寧可不印，也不讓 hook 失敗。
  }
}
