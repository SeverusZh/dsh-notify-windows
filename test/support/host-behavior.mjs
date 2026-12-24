import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";

import { resetSpawnDouble, spawnCalls, toastCalls } from "./isolate-notify.mjs";

const hostDir = process.argv[2];
const pluginLib = process.argv[3];
const workDir = process.argv[4];
const expectedPluginVersion = process.env.DSH_NOTIFY_PLUGIN_VERSION;

const hostImport = (pkg) =>
  import(pathToFileURL(path.join(hostDir, "node_modules", pkg, "lib/index.js")).href);

const logPath = path.join(os.tmpdir(), "dsh-notify", "notify.log");
fs.rmSync(path.dirname(logPath), { recursive: true, force: true });
resetSpawnDouble();

const { Context } = await hostImport("@deepseek-ai/cordis");
const { default: PersistedSessionDataService } = await hostImport("@deepseek-ai/dsh-session-data-persisted");
const { default: SessionStore } = await hostImport("@deepseek-ai/dsh-session-store");
const plugin = await import(pathToFileURL(pluginLib).href);

const ctx = new Context();
await ctx.plugin(PersistedSessionDataService);
await ctx.plugin(SessionStore);
const pluginFiber = ctx.plugin(plugin.apply, {
  log: true,
  appName: "HostCompat",
  excerpt: true,
  excerptMaxChars: 10,
  locale: "zh",
  notifyOnStart: false,
});
await pluginFiber;

const sessions = [];
async function makeSession(id, meta = {}) {
  const data = await ctx.sessionData.create(id, { cwd: "/tmp", ...meta });
  const session = ctx.sessions.prepare(data, { mode: "create" });
  await data.flush();
  const detach = ctx.sessions.enter(session);
  ctx.sessions.announce(session);
  sessions.push({ data, session, detach });
  return session;
}

function appendTurn(session, { turn = 1, source = { kind: "user" }, text = "完成测试输出内容", end = true, reason = { kind: "completed" }, goalChange } = {}) {
  session.append("turn/start", { turn });
  session.append("user/message", {
    id: `user-${turn}`,
    role: "user",
    content: [{ type: "text", text: "go" }],
    source,
  }, { surfaceOp: "append" });
  if (goalChange !== undefined) session.append("goal/change", goalChange);
  session.append("assistant/message", {
    turn,
    step: 0,
    message: {
      id: `assistant-${turn}`,
      role: "assistant",
      content: [{ type: "text", text }],
      source: { kind: "model", provider: "stub", model: "stub" },
    },
    stream: [],
  }, { surfaceOp: "append" });
  if (end) session.append("turn/end", { turn, reason });
}

function readLog() {
  return fs
    .readFileSync(logPath, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line));
}

function rowsFor(lines, event, sessionId) {
  return lines.filter((line) => line.event === event && line.sessionId === sessionId);
}

const main = await makeSession("host-main");
appendTurn(main, { turn: 1 });

const goalQuiet = await makeSession("host-goal-quiet");
appendTurn(goalQuiet, {
  turn: 1,
  source: { kind: "goal", goalId: "g1", revision: 1, round: 1 },
  goalChange: {
    kind: "goal/change",
    version: 1,
    operation: "edit",
    goal: { id: "g1", revision: 1, objective: "x", phase: "active" },
    roundsStarted: 1,
    createdAt: 1,
    updatedAt: 2,
  },
});

const goalFinal = await makeSession("host-goal-final");
appendTurn(goalFinal, {
  turn: 1,
  source: { kind: "goal", goalId: "g2", revision: 1, round: 2 },
  goalChange: {
    kind: "goal/change",
    version: 1,
    operation: "complete",
    goal: { id: "g2", revision: 1, objective: "y", phase: "complete" },
    roundsStarted: 2,
    createdAt: 1,
    updatedAt: 2,
  },
});

const approvalAsk = await makeSession("host-approval-ask");
approvalAsk.append("turn/start", { turn: 1 });
approvalAsk.append("approval/policy", { policy: "ask" });
approvalAsk.append("approval/asked", { id: "appr-ask-1", toolName: "bash", reason: "需要写权限" });
approvalAsk.append("approval/asked", { id: "appr-ask-2", toolName: "bash", callId: "call-1" });
approvalAsk.append("approval/asked", { id: "appr-ask-3" });

const approvalNever = await makeSession("host-approval-never");
approvalNever.append("turn/start", { turn: 1 });
approvalNever.append("approval/policy", { policy: "never" });
approvalNever.append("approval/asked", { id: "appr-never-1", toolName: "bash" });

const askUser = await makeSession("host-ask-user");
askUser.append("turn/start", { turn: 1 });
askUser.append("tool/call", {
  turn: 1,
  step: 0,
  callId: "call-direct",
  name: "ask_user_question",
  arguments: JSON.stringify({ questions: [{ id: "q1", question: "继续部署吗？" }] }),
});
askUser.append("tool/call", {
  turn: 1,
  step: 1,
  callId: "call-embedded",
  name: "run_code",
  arguments: JSON.stringify({
    code: 'await tools.ask_user_question({ questions: [{ id: "q2", question: "部署到生产？" }] });',
    description: "ask user",
  }),
});
askUser.append("tool/call", {
  turn: 1,
  step: 2,
  callId: "call-other",
  name: "bash",
  arguments: JSON.stringify({ command: "ls" }),
});

const subagent = await makeSession("host-subagent", { origin: "subagent", delegationDepth: 1 });
appendTurn(subagent, { turn: 1, text: "子代理会话" });

const restoredMain = await makeSession("host-restored-main", { delegationDepth: 0 });
appendTurn(restoredMain, { turn: 1, text: "重启恢复的主会话" });

const side = await makeSession("host-side", { origin: "side", delegationDepth: 0 });
appendTurn(side, { turn: 1, text: "侧边会话" });

const lines = readLog();
const start = lines.find((line) => line.event === "start");
assert.ok(start, "activation must write start row");
assert.equal(start.version, expectedPluginVersion);
assert.equal(start.enabled, true);

assert.equal(rowsFor(lines, "notify", main.id).length, 1);
const mainNotify = rowsFor(lines, "notify", main.id)[0];
assert.match(mainNotify.body, /任务已完成[\s\S]*完成测试输出内容/);

assert.equal(rowsFor(lines, "notify", goalQuiet.id).length, 0);
assert.equal(rowsFor(lines, "notify", goalFinal.id).length, 1);

const approvals = rowsFor(lines, "approval", approvalAsk.id);
assert.equal(approvals.length, 3);
assert.equal(approvals[0].body, "工具 bash：需要写权限");
assert.equal(approvals[1].body, "工具 bash");
assert.equal(approvals[2].body, "有一项操作等待你的批准");
assert.equal(rowsFor(lines, "approval", approvalNever.id).length, 0);

const asks = rowsFor(lines, "ask-user", askUser.id);
assert.equal(asks.length, 2);
assert.equal(asks[0].question, "继续部署吗？");
assert.equal(asks[1].question, "部署到生产？");

assert.equal(rowsFor(lines, "notify", subagent.id).length, 0);
assert.equal(rowsFor(lines, "notify", restoredMain.id).length, 1);
assert.equal(rowsFor(lines, "notify", side.id).length, 1);
assert.equal(rowsFor(lines, "history-unavailable").length, 0);
assert.equal(lines.filter((line) => line.event === "error").length, 0);

const expectedToasts =
  lines.filter((line) => ["notify", "approval", "ask-user"].includes(line.event)).length;
assert.equal(toastCalls().length, expectedToasts);
assert.equal(spawnCalls.length, expectedToasts);
for (const call of toastCalls()) {
  assert.ok(
    call.args.some((arg) => String(arg).toLowerCase().endsWith("notify.ps1")),
    "每通通知都必须走 notify.ps1 参数",
  );
}

await pluginFiber.dispose();
const beforeDisposeRows = readLog().length;
const beforeDisposeToasts = toastCalls().length;
appendTurn(restoredMain, { turn: 2, text: "卸载后不应通知" });
const afterDispose = readLog();
assert.equal(afterDispose.length, beforeDisposeRows);
assert.equal(toastCalls().length, beforeDisposeToasts);

for (const entry of sessions) entry.detach();

fs.writeFileSync(
  path.join(workDir, "behavior-summary.json"),
  `${JSON.stringify({
    hostVersion: JSON.parse(
      fs.readFileSync(path.join(hostDir, "node_modules/@deepseek-ai/dsh/package.json"), "utf8"),
    ).version,
    pluginVersion: start.version,
    channelOk: start.channelOk,
    notify: lines.filter((line) => line.event === "notify").length,
    approval: lines.filter((line) => line.event === "approval").length,
    askUser: lines.filter((line) => line.event === "ask-user").length,
    toastCalls: toastCalls().length,
    historyUnavailable: 0,
    errorRows: 0,
    unsubscribeVerified: true,
  }, null, 2)}\n`,
);

console.log(`HOST_BEHAVIOR_RESULT ${JSON.stringify({
  version: start.version,
  channelOk: start.channelOk,
  notify: lines.filter((line) => line.event === "notify").length,
  approval: lines.filter((line) => line.event === "approval").length,
  askUser: lines.filter((line) => line.event === "ask-user").length,
  toastCalls: toastCalls().length,
})}`);
