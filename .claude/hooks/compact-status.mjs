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

  const current = runJson(command, "orca", ["orchestration", "run-current", "--json"]);
  const activeRun = current?.result?.run;
  if (activeRun) {
    lines.push(
      `- Orca run：${activeRun.id}「${activeRun.objective}」，coordinator ${activeRun.coordinator_handle}`,
    );
    const listing = runJson(command, "orca", ["orchestration", "worker-list", "--json"]);
    // 已結束的 dispatch 不用再盯，只列還沒收尾的。
    const settled = new Set([
      "completed",
      "failed",
      "abandoned",
      "stopped",
      "cancelled",
    ]);
    const workers = listing?.result?.workers;
    for (const worker of Array.isArray(workers) ? workers : []) {
      if (!worker || typeof worker !== "object") continue;
      if (settled.has(worker.dispatchStatus)) continue;
      lines.push(
        `- worker：dispatch ${worker.dispatchId}（${worker.workerState}／${worker.dispatchStatus}），terminal ${worker.agentTerminalHandle}`,
      );
    }
  }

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
