import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";

import { setupNotifyTestEnvironment } from "./notify-test-env.mjs";
import { resetSpawnDouble, spawnCalls, toastCalls } from "./isolate-notify.mjs";

const testEnv = setupNotifyTestEnvironment();

const hostDir = process.argv[2];
const pluginLib = process.argv[3];
const workDir = process.argv[4];
const expectedPluginVersion = process.env.DSH_NOTIFY_PLUGIN_VERSION;

const hostImport = (pkg) =>
  import(pathToFileURL(path.join(hostDir, "node_modules", pkg, "lib/index.js")).href);

const logPath = testEnv.logPath;
testEnv.clearLog();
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

function appendMessage(session, turn, source, text) {
  session.append("user/message", {
    id: `user-${turn}`,
    role: "user",
    content: [{ type: "text", text: "go" }],
    source,
  }, { surfaceOp: "append" });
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
}

function appendTurn(session, {
  turn = 1,
  source = { kind: "user" },
  text = "完成测试输出内容",
  end = true,
  reason = { kind: "completed" },
  goalChange,
} = {}) {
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
  if (end) return session.append("turn/end", { turn, reason });
  return undefined;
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
    goal: { id: "g1", revision: 1, objective: "x", phase: "active", maxGoalRounds: 5 },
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
    goal: { id: "g2", revision: 1, objective: "y", phase: "complete", maxGoalRounds: 5 },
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

const realLines = readLog();
const start = realLines.find((line) => line.event === "start");
assert.ok(start, "activation must write start row");
assert.equal(start.version, expectedPluginVersion);
assert.equal(start.enabled, true);
assert.ok(String(start.notifyScript).toLowerCase().endsWith("notify.ps1"));

assert.equal(rowsFor(realLines, "notify", main.id).length, 1);
const mainNotify = rowsFor(realLines, "notify", main.id)[0];
assert.match(mainNotify.body, /任务已完成[\s\S]*完成测试输出内容/);
assert.equal(rowsFor(realLines, "notify", goalQuiet.id).length, 0);
assert.equal(rowsFor(realLines, "notify", goalFinal.id).length, 1);

const approvals = rowsFor(realLines, "approval", approvalAsk.id);
assert.equal(approvals.length, 2);
assert.equal(approvals[0].body, "工具 bash：需要写权限");
assert.equal(approvals[1].body, "工具 bash");
assert.equal(rowsFor(realLines, "approval", approvalNever.id).length, 0);

const asks = rowsFor(realLines, "ask-user", askUser.id);
assert.equal(asks.length, 2);
assert.equal(asks[0].question, "继续部署吗？");
assert.equal(asks[1].question, "部署到生产？");

assert.equal(rowsFor(realLines, "notify", subagent.id).length, 0);
assert.equal(rowsFor(realLines, "notify", restoredMain.id).length, 1);
assert.equal(rowsFor(realLines, "notify", side.id).length, 1);
const realHistoryRows = realLines.filter((line) => line.event === "history-unavailable");
assert.equal(realHistoryRows.length, 0);
assert.equal(realLines.filter((line) => line.event === "error").length, 0);

const realCounts = {
  notify: realLines.filter((line) => line.event === "notify").length,
  approval: realLines.filter((line) => line.event === "approval").length,
  askUser: realLines.filter((line) => line.event === "ask-user").length,
};
assert.deepEqual(realCounts, { notify: 4, approval: 2, askUser: 2 });
assert.equal(toastCalls().length, 8);
assert.equal(spawnCalls.length, 8);
for (const call of toastCalls()) {
  assert.ok(
    call.args.some((arg) => String(arg).toLowerCase().endsWith("notify.ps1")),
    "每通通知都必须走 notify.ps1 参数",
  );
}

const abnormalApproval = await makeSession("host-abnormal-approval");
abnormalApproval.append("turn/start", { turn: 1 });
abnormalApproval.append("approval/asked", { id: "appr-abnormal-no-tool" });
const abnormalRows = rowsFor(readLog(), "approval", abnormalApproval.id);
assert.equal(abnormalRows.length, 1);
assert.equal(abnormalRows[0].body, "有一项操作等待你的批准");

const syntheticCtx = new Context();
const syntheticFiber = syntheticCtx.plugin(plugin.apply, {
  log: true,
  appName: "HostCompatSynthetic",
  excerpt: false,
  locale: "zh",
  notifyOnStart: false,
});
await syntheticFiber;
const historySyntheticSession = {
  id: "host-history-unavailable-synthetic",
  header: { delegationDepth: 0 },
  snapshotEvents() {
    throw new Error("synthetic history read failure");
  },
};
syntheticCtx.emit(historySyntheticSession, "session/event", historySyntheticSession, {
  seq: 1,
  time: Date.now(),
  type: "turn/start",
  data: { turn: 1 },
});
syntheticCtx.emit(historySyntheticSession, "session/event", historySyntheticSession, {
  seq: 2,
  time: Date.now(),
  type: "turn/end",
  data: { turn: 1, reason: { kind: "completed" } },
});
await syntheticFiber.dispose();
const historyLines = readLog();
const syntheticHistoryRows = historyLines.filter((line) => line.event === "history-unavailable");
assert.equal(syntheticHistoryRows.length, 1);
assert.equal(syntheticHistoryRows[0].sessionId, historySyntheticSession.id);
assert.match(syntheticHistoryRows[0].reason, /synthetic history read failure/);
assert.equal(rowsFor(historyLines, "notify", historySyntheticSession.id).length, 1);

const replay = await makeSession("host-replay");
replay.append("turn/start", { turn: 1 });
appendMessage(replay, 1, { kind: "user" }, "重放样本");
const replayEnd = replay.append("turn/end", { turn: 1, reason: { kind: "completed" } });
assert.equal(rowsFor(readLog(), "notify", replay.id).length, 1);
ctx.emit(replay, "session/event", replay, replayEnd);
assert.equal(rowsFor(readLog(), "notify", replay.id).length, 2);

const linesBeforeDispose = readLog();
const toastsBeforeDispose = toastCalls().length;
assert.equal(toastsBeforeDispose, 12);
await pluginFiber.dispose();
const afterDisposeSession = await makeSession("host-after-dispose");
appendTurn(afterDisposeSession, { turn: 1, text: "卸载后不应通知" });
assert.equal(readLog().length, linesBeforeDispose.length);
assert.equal(toastCalls().length, toastsBeforeDispose);

for (const entry of sessions) entry.detach();

const finalLines = readLog();
const allHistoryRows = finalLines.filter((line) => line.event === "history-unavailable");
assert.equal(allHistoryRows.length, 1);
assert.equal(finalLines.filter((line) => line.event === "error").length, 0);

const summary = {
  hostVersion: JSON.parse(
    fs.readFileSync(path.join(hostDir, "node_modules/@deepseek-ai/dsh/package.json"), "utf8"),
  ).version,
  pluginVersion: start.version,
  channelOk: start.channelOk,
  realSamples: realCounts,
  abnormalSamples: { missingToolNameApproval: abnormalRows.length },
  historyUnavailable: {
    realSessions: realHistoryRows.length,
    syntheticPositive: syntheticHistoryRows.length,
    total: allHistoryRows.length,
  },
  replay: {
    firstDispatch: 1,
    duplicateSameEvent: 1,
    total: rowsFor(finalLines, "notify", replay.id).length,
    idempotent: false,
  },
  toastCalls: toastsBeforeDispose,
  errorRows: 0,
  unsubscribeVerified: true,
};

fs.writeFileSync(
  path.join(workDir, "behavior-summary.json"),
  `${JSON.stringify(summary, null, 2)}\n`,
);

console.log(`HOST_BEHAVIOR_RESULT ${JSON.stringify({
  version: start.version,
  channelOk: start.channelOk,
  realSamples: realCounts,
  abnormalSamples: summary.abnormalSamples,
  historyUnavailable: summary.historyUnavailable,
  replay: summary.replay,
  toastCalls: toastsBeforeDispose,
})}`);
