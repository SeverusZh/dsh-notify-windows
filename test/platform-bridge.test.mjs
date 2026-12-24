import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { Context } from "@deepseek-ai/cordis";

import { setupNotifyTestEnvironment } from "./support/notify-test-env.mjs";
import {
  resetSpawnDouble,
  spawnSyncCalls,
  setWslpathResult,
  setWslPowerShellAvailable,
  toastCalls,
} from "./support/isolate-notify.mjs";

const testEnv = setupNotifyTestEnvironment();
const NOTIFY_SCRIPT = fileURLToPath(new URL("../lib/notify.ps1", import.meta.url));
let loadCounter = 0;

function readLog() {
  return fs
    .readFileSync(testEnv.logPath, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line));
}

async function loadPlugin(tag) {
  loadCounter += 1;
  return import(new URL(`../lib/index.js?platform=${tag}-${loadCounter}`, import.meta.url).href);
}

async function boot(plugin) {
  const ctx = new Context();
  const fiber = ctx.plugin(plugin.apply, {
    log: true,
    appName: "PlatformBridge",
    excerpt: false,
    notifyOnStart: false,
    webUrl: "http://127.0.0.1:21456",
  });
  await fiber;
  return { ctx, fiber };
}

function emitCompleted(ctx, id) {
  const session = { id, header: { delegationDepth: 0 }, events: [] };
  const push = (type, data) => {
    const event = { seq: session.events.length + 1, time: Date.now(), type, data };
    session.events.push(event);
    ctx.emit(session, "session/event", session, event);
  };
  push("turn/start", { turn: 1 });
  push("user/message", {
    id: "u-" + id,
    role: "user",
    content: [{ type: "text", text: "go" }],
    source: { kind: "user" },
  });
  push("assistant/message", {
    turn: 1,
    step: 0,
    message: {
      id: "a-" + id,
      role: "assistant",
      content: [{ type: "text", text: "完成。" }],
      source: { kind: "model", provider: "stub", model: "stub" },
    },
    stream: [],
  });
  push("turn/end", { turn: 1, reason: { kind: "completed" } });
}

test("platform: wslpath 成功分支转换完整脚本路径，PowerShell 使用 WSL 完整路径", async () => {
  testEnv.clearLog();
  resetSpawnDouble();
  const converted = "\\\\wsl.localhost\\Ubuntu\\home\\test\\notify.ps1";
  setWslpathResult({ status: 0, stdout: `${converted}\n` });
  setWslPowerShellAvailable(true);

  const plugin = await loadPlugin("wsl-success");
  assert.equal(spawnSyncCalls.length, 1);
  assert.equal(spawnSyncCalls[0].command, "wslpath");
  assert.deepEqual(spawnSyncCalls[0].args, ["-w", NOTIFY_SCRIPT]);

  const { ctx, fiber } = await boot(plugin);
  try {
    emitCompleted(ctx, "wsl-success-session");
    const rows = readLog();
    assert.ok(rows.some((line) => line.event === "start" && line.sessionId === null));
    assert.equal(rows.filter((line) => line.event === "notify" && line.sessionId === "wsl-success-session").length, 1);
    const call = toastCalls()[0];
    assert.ok(call);
    assert.equal(call.command, "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe");
    assert.equal(call.args[4], "-File");
    assert.equal(call.args[5], converted);
    assert.equal(call.args[call.args.indexOf("-Title") + 1], "PlatformBridge");
    assert.equal(call.args[call.args.indexOf("-Aumid") + 1], "DeepSeekHarness.Notify");
    assert.equal(call.args[call.args.indexOf("-AppName") + 1], "PlatformBridge");
    assert.ok(call.args.includes("任务已完成（第 1 轮）"));
  } finally {
    await fiber.dispose();
  }
});

test("platform: wslpath 失败分支保留原始绝对路径，PowerShell 回退 PATH 命令名", async () => {
  testEnv.clearLog();
  resetSpawnDouble();
  setWslpathResult({ status: 127, stdout: "", stderr: "wslpath: command not found" });
  setWslPowerShellAvailable(false);

  const plugin = await loadPlugin("wsl-failure");
  assert.equal(spawnSyncCalls.length, 1);
  assert.equal(spawnSyncCalls[0].command, "wslpath");
  assert.deepEqual(spawnSyncCalls[0].args, ["-w", NOTIFY_SCRIPT]);

  const { ctx, fiber } = await boot(plugin);
  try {
    emitCompleted(ctx, "wsl-failure-session");
    const rows = readLog();
    assert.ok(rows.some((line) => line.event === "start" && line.sessionId === null));
    assert.equal(rows.filter((line) => line.event === "notify" && line.sessionId === "wsl-failure-session").length, 1);
    const call = toastCalls()[0];
    assert.ok(call);
    assert.equal(call.command, "powershell.exe");
    assert.equal(call.args[4], "-File");
    assert.equal(call.args[5], NOTIFY_SCRIPT);
    assert.equal(call.args[call.args.indexOf("-AppName") + 1], "PlatformBridge");
    assert.equal(call.args[call.args.indexOf("-Url") + 1], "http://127.0.0.1:21456/?session=wsl-failure-session");
  } finally {
    await fiber.dispose();
  }
});
