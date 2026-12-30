import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { Context } from "@deepseek-ai/cordis";
import semver from "semver";

import { setupNotifyTestEnvironment } from "./support/notify-test-env.mjs";
import { resetSpawnDouble, setChannelAvailable, setSpawnMode, toastCalls } from "./support/isolate-notify.mjs";
import {
  classifyReleaseVersion,
  readVersionSources,
  validateReleaseSources,
} from "../scripts/release-channel.mjs";

const testEnv = setupNotifyTestEnvironment();
const { apply, MESSAGES, resolveMessages } = await import("../lib/index.js");
const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const patchFile = fs.readFileSync(new URL("../cordis.patch.yml", import.meta.url), "utf8");
const LOG_PATH = testEnv.logPath;

function clearLog() {
  testEnv.clearLog();
}

function readLog() {
  try {
    return fs
      .readFileSync(LOG_PATH, "utf8")
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

function linesWith(lines, event, sessionId) {
  return lines.filter(
    (line) => line.event === event && (sessionId === undefined || line.sessionId === sessionId),
  );
}

let sessionCounter = 0;
let seqCounter = 1;

function ev(type, data, extra = {}) {
  return { seq: seqCounter++, time: Date.now(), type, data, ...extra };
}

function makeSession(header = {}) {
  return { id: "compat-sess-" + (++sessionCounter), header: { delegationDepth: 0, ...header }, events: [] };
}

function emit(ctx, session, event) {
  session.events.push(event);
  ctx.emit(session, "session/event", session, event);
}

function completedTurn(ctx, session, { turn = 1, source = { kind: "user" }, text = "完成。" } = {}) {
  emit(ctx, session, ev("turn/start", { turn }));
  emit(ctx, session, ev("user/message", {
    id: "u" + turn,
    role: "user",
    content: [{ type: "text", text: "go" }],
    source,
  }));
  emit(ctx, session, ev("assistant/message", {
    turn,
    step: 0,
    message: {
      id: "a" + turn,
      role: "assistant",
      content: [{ type: "text", text }],
      source: { kind: "model", provider: "stub", model: "stub" },
    },
    stream: [],
  }));
  emit(ctx, session, ev("turn/end", { turn, reason: { kind: "completed" } }));
}

async function boot(cfg = {}) {
  const ctx = new Context();
  const fiber = ctx.plugin(apply, { log: true, appName: "CompatNotify", excerpt: false, ...cfg });
  await fiber;
  return { ctx, fiber };
}

test("compat: 清单允许任一合法稳定版或 beta.N，且清单/锁/运行时版本一致", () => {
  assert.equal(pkg.name, "dsh-notify-windows");
  const classification = classifyReleaseVersion(pkg.version);
  assert.ok(classification.channel === "latest" || classification.channel === "beta");
  const sources = readVersionSources(fileURLToPath(new URL("..", import.meta.url)));
  assert.deepEqual(sources, {
    manifest: pkg.version,
    lock: pkg.version,
    lockRoot: pkg.version,
    runtime: pkg.version,
  });
  assert.deepEqual(validateReleaseSources({ ...sources, tag: `v${pkg.version}` }), classification);
  assert.equal(pkg.engines.node, ">=20");
  assert.equal(pkg.engines.dsh, ">=0.1.5-rc.1");
  assert.equal(semver.satisfies("0.4.0-rc.2", pkg.engines.dsh, { includePrerelease: true }), true);
  assert.equal(semver.satisfies("0.4.0-rc.2", pkg.engines.dsh), false);
  assert.equal(semver.satisfies("0.1.5-rc.1", pkg.engines.dsh, { includePrerelease: true }), true);
  assert.match(pkg.peerDependencies["@deepseek-ai/cordis"], /4\.0\.2/);
  assert.match(pkg.peerDependencies["@deepseek-ai/cordis"], /4\.2\.2-alpha\.3/);
  assert.equal(pkg.dsh.compatibility.dshReleases["0.1.5-rc.1"], "compatible");
  assert.equal(pkg.dsh.compatibility.dshReleases["0.3.0-rc.4"], "compatible");
  assert.equal(pkg.dsh.compatibility.dshReleases["0.4.0-alpha.1"], "compatible");
  assert.equal(pkg.dsh.compatibility.dshReleases["0.4.0-rc.2"], "compatible");
  assert.equal(pkg.dsh.compatibility.dshReleases["0.2.3-alpha.3"], "compatible");
  assert.deepEqual(pkg.files, ["lib", "cordis.patch.yml", "CHANGELOG.md"]);
  assert.equal(pkg.dsh.bundle.patch, "./cordis.patch.yml");
  assert.match(patchFile, /id:\s*dsh-notify\b/);
  assert.match(patchFile, /name:\s*dsh-notify-windows\b/);
});

test("compat: 启动日志版本与 package.json 一致，且激活时不触发真实通知进程", async () => {
  clearLog();
  resetSpawnDouble();
  const { fiber } = await boot();
  try {
    const starts = linesWith(readLog(), "start");
    assert.equal(starts.length, 1);
    assert.equal(starts[0].version, pkg.version);
    assert.equal(starts[0].enabled, true);
    assert.equal(toastCalls().length, 0);
  } finally {
    await fiber?.dispose?.();
  }
});

test("compat: turn/end 原因形状（0.3.0-rc.4 已有 forked；含嵌套 aborted/error）都能定位文案", async () => {
  clearLog();
  resetSpawnDouble();
  const reasons = ["completed", "error", "max-tokens", "aborted", "interrupted", "blocked", "forked"];
  const { ctx, fiber } = await boot({ reasons });
  try {
    const shapes = {
      completed: { kind: "completed" },
      error: { kind: "error", error: { message: "boom", code: "UNKNOWN" } },
      "max-tokens": { kind: "max-tokens" },
      aborted: { kind: "aborted", reason: { kind: "user" } },
      interrupted: { kind: "interrupted" },
      blocked: { kind: "blocked" },
      forked: { kind: "forked" },
    };
    for (const kind of reasons) {
      const session = makeSession();
      emit(ctx, session, ev("turn/start", { turn: 1 }));
      emit(ctx, session, ev("turn/end", { turn: 1, reason: shapes[kind] }));
      const rows = linesWith(readLog(), "notify", session.id);
      assert.equal(rows.length, 1, `${kind} 应通知`);
      const expected = MESSAGES.zh[kind] ?? MESSAGES.zh.turnEnded;
      assert.ok(rows[0].body.startsWith(expected), `${kind} 正文应以 ${expected} 开头`);
    }
  } finally {
    await fiber?.dispose?.();
  }
});

test("compat: 0.4.0-alpha.1 审批/提问/会话分类形状与抑制分支", async () => {
  clearLog();
  resetSpawnDouble();
  const { ctx, fiber } = await boot();
  try {
    const ask = makeSession({ origin: undefined, delegationDepth: 0 });
    emit(ctx, ask, ev("approval/policy", { policy: "ask" }));
    emit(ctx, ask, ev("approval/asked", { id: "appr-040-1", toolName: "bash", callId: "call-9" }));
    emit(ctx, ask, ev("approval/asked", { id: "appr-040-2", toolName: "bash", reason: "需要写权限" }));
    emit(ctx, ask, ev("tool/call", {
      turn: 1,
      step: 0,
      callId: "call-10",
      name: "run_code",
      arguments: JSON.stringify({
        code: 'const a = await tools.ask_user_question({ questions: [{ id: "q1", question: "部署到生产？" }] });',
        description: "ask user",
      }),
    }));
    emit(ctx, ask, ev("tool/call", {
      turn: 1,
      step: 1,
      callId: "call-11",
      name: "bash",
      arguments: JSON.stringify({ command: "ls" }),
    }));

    const never = makeSession();
    emit(ctx, never, ev("approval/policy", { policy: "never" }));
    emit(ctx, never, ev("approval/asked", { id: "appr-040-never", toolName: "bash" }));

    const side = makeSession({ origin: "side", delegationDepth: 0 });
    completedTurn(ctx, side, { text: "side 会话" });

    const rewind = makeSession({ origin: "rewind", delegationDepth: 0 });
    completedTurn(ctx, rewind, { text: "rewind 会话" });

    const subagent = makeSession({ origin: "subagent", delegationDepth: 2 });
    completedTurn(ctx, subagent, { text: "子代理" });

    const lines = readLog();
    const approvals = linesWith(lines, "approval", ask.id);
    assert.equal(approvals.length, 2);
    assert.equal(approvals[0].id, "appr-040-1");
    assert.equal(approvals[0].body, "工具 bash");
    assert.equal(approvals[1].body, "工具 bash：需要写权限");
    assert.equal(linesWith(lines, "approval", never.id).length, 0);
    assert.equal(linesWith(lines, "ask-user", ask.id).length, 1);
    assert.equal(linesWith(lines, "ask-user", ask.id)[0].question, "部署到生产？");
    assert.equal(linesWith(lines, "notify", side.id).length, 1);
    assert.equal(linesWith(lines, "notify", rewind.id).length, 1);
    assert.equal(linesWith(lines, "notify", subagent.id).length, 0);
    assert.equal(toastCalls().length, approvals.length + 1 + 2);
  } finally {
    await fiber?.dispose?.();
  }
});

test("compat: DSH 0.4.0-rc.2 事件负载形状契约（审批/目标/工具/回合终态）", async () => {
  clearLog();
  resetSpawnDouble();
  const { ctx, fiber } = await boot({ reasons: ["completed", "forked"], excerpt: true, excerptMaxChars: 20 });
  try {
    const session = makeSession({ origin: undefined, delegationDepth: 0 });
    emit(ctx, session, ev("approval/policy", { policy: "ask", source: "delegation" }));
    emit(ctx, session, ev("approval/asked", {
      id: "rc2-appr-1",
      toolName: "bash",
      callId: "rc2-call-1",
      reason: "需要写入工作区",
    }));

    emit(ctx, session, ev("turn/start", { turn: 2 }));
    emit(ctx, session, ev("user/message", {
      id: "rc2-u-2",
      role: "user",
      content: [{ type: "text", text: "继续推进" }],
      source: { kind: "goal", goalId: "rc2-goal", revision: 1, round: 1 },
    }));
    emit(ctx, session, ev("goal/change", {
      kind: "goal/change",
      version: 1,
      operation: "complete",
      goal: { id: "rc2-goal", revision: 1, objective: "完成验证", phase: "complete", maxGoalRounds: 3 },
      roundsStarted: 1,
      createdAt: 1,
      updatedAt: 2,
    }));
    emit(ctx, session, ev("assistant/message", {
      turn: 2,
      step: 0,
      message: {
        id: "rc2-a-2",
        role: "assistant",
        content: [{ type: "text", text: "rc.2 目标回合已完成。" }],
        source: { kind: "model", provider: "stub", model: "stub" },
      },
      stream: [],
    }));
    emit(ctx, session, ev("turn/end", { turn: 2, reason: { kind: "completed" } }));
    emit(ctx, session, ev("turn/start", { turn: 3 }));
    emit(ctx, session, ev("turn/end", { turn: 3, reason: { kind: "forked" } }));
    emit(ctx, session, ev("tool/call", {
      turn: 3,
      step: 0,
      callId: "rc2-call-2",
      name: "ask_user_question",
      arguments: JSON.stringify({ questions: [{ id: "q1", question: "rc.2 还需确认？" }] }),
    }));

    const lines = readLog();
    const approvals = linesWith(lines, "approval", session.id);
    assert.equal(approvals.length, 1);
    assert.equal(approvals[0].id, "rc2-appr-1");
    assert.equal(approvals[0].body, "工具 bash：需要写入工作区");
    assert.equal(linesWith(lines, "notify", session.id).length, 2);
    assert.match(linesWith(lines, "notify", session.id)[0].body, /任务已完成（第 2 轮）[\s\S]*rc\.2 目标回合已完成/);
    assert.match(linesWith(lines, "notify", session.id)[1].body, /任务已结束（第 3 轮）/);
    const asks = linesWith(lines, "ask-user", session.id);
    assert.equal(asks.length, 1);
    assert.equal(asks[0].question, "rc.2 还需确认？");
    assert.equal(toastCalls().length, 4);
  } finally {
    await fiber?.dispose?.();
  }
});

test("compat: 异常样本 — 缺少 toolName 的 approval/asked 走泛化文案", async () => {
  clearLog();
  resetSpawnDouble();
  const { ctx, fiber } = await boot();
  try {
    const malformed = makeSession();
    emit(ctx, malformed, ev("approval/asked", { id: "appr-abnormal-no-tool" }));
    const rows = linesWith(readLog(), "approval", malformed.id);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].body, "有一项操作等待你的批准");
  } finally {
    await fiber?.dispose?.();
  }
});

test("compat: 单次监听一次派发只通知一次，卸载后注销不再通知", async () => {
  clearLog();
  resetSpawnDouble();
  const { ctx, fiber } = await boot();
  try {
    const first = makeSession();
    completedTurn(ctx, first);
    assert.equal(linesWith(readLog(), "notify", first.id).length, 1);
    assert.equal(toastCalls().length, 1);

    await fiber.dispose();

    const afterDispose = makeSession();
    completedTurn(ctx, afterDispose);
    assert.equal(linesWith(readLog(), "notify", afterDispose.id).length, 0);
    assert.equal(toastCalls().length, 1);
  } finally {
    await fiber?.dispose?.();
  }
});

test("compat: 同一事件重复派发会再次通知，插件不做幂等去重", async () => {
  clearLog();
  resetSpawnDouble();
  const { ctx, fiber } = await boot();
  try {
    const session = makeSession();
    emit(ctx, session, ev("turn/start", { turn: 1 }));
    emit(ctx, session, ev("user/message", {
      id: "u-replay",
      role: "user",
      content: [{ type: "text", text: "go" }],
      source: { kind: "user" },
    }));
    emit(ctx, session, ev("assistant/message", {
      turn: 1,
      step: 0,
      message: {
        id: "a-replay",
        role: "assistant",
        content: [{ type: "text", text: "完成。" }],
        source: { kind: "model", provider: "stub", model: "stub" },
      },
      stream: [],
    }));
    const turnEnd = ev("turn/end", { turn: 1, reason: { kind: "completed" } });
    emit(ctx, session, turnEnd);
    assert.equal(linesWith(readLog(), "notify", session.id).length, 1);
    emit(ctx, session, turnEnd);
    assert.equal(linesWith(readLog(), "notify", session.id).length, 2);
    assert.equal(toastCalls().length, 2);
  } finally {
    await fiber?.dispose?.();
  }
});

test("compat: 通知进程错误分支（spawn 错误 / 无成功标记）写 error 行且不影响后续事件", async () => {
  clearLog();
  resetSpawnDouble();
  const { ctx, fiber } = await boot();
  try {
    setSpawnMode("no-marker");
    const noMarker = makeSession();
    completedTurn(ctx, noMarker);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    const noMarkerErrors = linesWith(readLog(), "error");
    assert.equal(noMarkerErrors.length, 1);
    assert.equal(noMarkerErrors[0].code, 0);
    assert.equal(noMarkerErrors[0].shown, false);

    setSpawnMode("spawn-error");
    const spawnError = makeSession();
    completedTurn(ctx, spawnError);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    const spawnErrors = linesWith(readLog(), "error");
    assert.equal(spawnErrors.length, 2);
    assert.match(spawnErrors[1].message, /ENOENT|spawn/i);

    setSpawnMode("success");
    const ok = makeSession();
    completedTurn(ctx, ok);
    assert.equal(linesWith(readLog(), "notify", ok.id).length, 1);
  } finally {
    resetSpawnDouble();
    await fiber?.dispose?.();
  }
});

test("compat: enabled=false 时完全静默，仅保留启动记录", async () => {
  clearLog();
  resetSpawnDouble();
  const { ctx, fiber } = await boot({ enabled: false });
  try {
    const session = makeSession();
    completedTurn(ctx, session);
    const lines = readLog();
    assert.equal(linesWith(lines, "start")[0].enabled, false);
    assert.equal(linesWith(lines, "notify", session.id).length, 0);
    assert.equal(toastCalls().length, 0);
    assert.deepEqual(resolveMessages({ locale: "en" }), MESSAGES.en);
  } finally {
    await fiber?.dispose?.();
  }
});

test("compat: Windows/WSL 桥接参数与点击打开配置保持完整", async () => {
  clearLog();
  resetSpawnDouble();
  const { ctx, fiber } = await boot({
    appName: "BridgeTitle",
    webUrl: "http://127.0.0.1:21456/",
    preferExisting: false,
  });
  try {
    const session = makeSession();
    completedTurn(ctx, session);
    const call = toastCalls()[0];
    assert.ok(call, "应发起通知进程调用");
    const args = call.args;
    assert.equal(args[0], "-NoProfile");
    assert.equal(args[1], "-NonInteractive");
    assert.equal(args[2], "-ExecutionPolicy");
    assert.equal(args[3], "Bypass");
    assert.equal(args[4], "-File");
    assert.equal(args[5], fileURLToPath(new URL("../lib/notify.ps1", import.meta.url)));
    assert.match(call.command, /powershell(\.exe)?$/i);
    assert.equal(args[args.indexOf("-Aumid") + 1], "DeepSeekHarness.Notify");
    assert.equal(args[args.indexOf("-AppName") + 1], "BridgeTitle");
    assert.equal(args[args.indexOf("-Url") + 1], `http://127.0.0.1:21456/?session=${session.id}`);
    assert.equal(String(args[args.indexOf("-LaunchProtocol") + 1]), "0");

    resetSpawnDouble();
    const noClick = await boot({ appName: "BridgeTitle", openOnClick: false });
    try {
      const plain = makeSession();
      completedTurn(noClick.ctx, plain);
      const plainCall = toastCalls()[0];
      assert.ok(plainCall);
      assert.equal(plainCall.args.includes("-Url"), false);
      assert.equal(plainCall.args.includes("-LaunchProtocol"), false);
    } finally {
      await noClick.fiber?.dispose?.();
    }
  } finally {
    await fiber?.dispose?.();
  }
});

test("compat: 通知通道缺失时启动自检降级为告警，通知路径仍不崩溃", async () => {
  clearLog();
  resetSpawnDouble();
  setChannelAvailable(false);
  const { ctx, fiber } = await boot();
  try {
    const start = linesWith(readLog(), "start")[0];
    assert.equal(start.channelOk, false);
    const session = makeSession();
    completedTurn(ctx, session);
    assert.equal(linesWith(readLog(), "notify", session.id).length, 1);
  } finally {
    setChannelAvailable(true);
    resetSpawnDouble();
    await fiber?.dispose?.();
  }
});
