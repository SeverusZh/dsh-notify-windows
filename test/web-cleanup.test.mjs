import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { setupNotifyTestEnvironment } from "./support/notify-test-env.mjs";
import { getSandboxDir } from "./support/test-sandbox.mjs";
import { realSpawn } from "./support/isolate-notify.mjs";
import { canListen, findFreePort, runWebBootCheck } from "../scripts/lib/web-check.mjs";

setupNotifyTestEnvironment();
const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const fixtureDir = fs.mkdtempSync(path.join(getSandboxDir(), "web-fixture-"));
const webScript = path.join(fixtureDir, "fake-web.mjs");
fs.writeFileSync(webScript, `
import fs from "node:fs";
import path from "node:path";
import http from "node:http";

const [mode, portArg, logFile, version] = process.argv.slice(2);
const port = Number(portArg);
if (mode === "exit") process.exit(1);
if (mode === "hang") process.on("SIGTERM", () => {});
const server = http.createServer((request, response) => response.end("ok"));
if (mode === "normal" || mode === "version-mismatch") {
  process.on("SIGTERM", () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 500).unref();
  });
}
server.listen(port, "127.0.0.1", () => {
  if (mode === "normal" || mode === "version-mismatch") {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.writeFileSync(logFile, JSON.stringify({ event: "start", version }) + "\\n");
  }
});
setInterval(() => {}, 1000);
`);
function trackedSpawn(box) {
  return (command, args, options) => {
    const child = realSpawn(command, args, options);
    box.pid = child.pid;
    return child;
  };
}

function isAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("web cleanup: 正常激活后在 finally 终止子进程、await 退出并释放端口", async () => {
  const port = await findFreePort();
  const logPath = path.join(fixtureDir, "normal", "dsh-notify", "notify.log");
  const box = {};
  const result = await runWebBootCheck({
    command: process.execPath,
    args: [webScript, "normal", String(port), logPath, pkg.version],
    cwd: fixtureDir,
    env: process.env,
    port,
    logPath,
    expectedVersion: pkg.version,
    startTimeoutMs: 3000,
    pollMs: 50,
    graceMs: 1000,
    forceMs: 1000,
    portReleaseMs: 2000,
    spawnImpl: trackedSpawn(box),
  });
  assert.equal(result.start.version, pkg.version);
  assert.equal(result.port, port);
  assert.equal(isAlive(box.pid), false);
  assert.equal(await canListen(port), true);
});

test("web cleanup: 启动超时且子进程忽略 SIGTERM 时 SIGKILL 并等待退出、释放端口", async () => {
  const port = await findFreePort();
  const logPath = path.join(fixtureDir, "timeout", "dsh-notify", "notify.log");
  const box = {};
  await assert.rejects(
    runWebBootCheck({
      command: process.execPath,
      args: [webScript, "hang", String(port), logPath, pkg.version],
      cwd: fixtureDir,
      env: process.env,
      port,
      logPath,
      expectedVersion: pkg.version,
      startTimeoutMs: 250,
      pollMs: 50,
      graceMs: 250,
      forceMs: 1500,
      portReleaseMs: 2000,
      spawnImpl: trackedSpawn(box),
    }),
    /did not activate plugin/,
  );
  assert.equal(isAlive(box.pid), false);
  assert.equal(await canListen(port), true);
});

test("web cleanup: 激活版本不符时终止子进程、等待退出并释放端口", async () => {
  const port = await findFreePort();
  const logPath = path.join(fixtureDir, "version-mismatch", "dsh-notify", "notify.log");
  const box = {};
  await assert.rejects(
    runWebBootCheck({
      command: process.execPath,
      args: [webScript, "version-mismatch", String(port), logPath, "9.9.9"],
      cwd: fixtureDir,
      env: process.env,
      port,
      logPath,
      expectedVersion: pkg.version,
      startTimeoutMs: 3000,
      pollMs: 50,
      graceMs: 1000,
      forceMs: 1000,
      portReleaseMs: 2000,
      spawnImpl: trackedSpawn(box),
    }),
    /web activation version 9\.9\.9 differs from expected/,
  );
  assert.equal(isAlive(box.pid), false);
  assert.equal(await canListen(port), true);
});

test("web cleanup: 子进程提前退出时完成 finally 清理并保持端口空闲", async () => {
  const port = await findFreePort();
  const logPath = path.join(fixtureDir, "early-exit", "dsh-notify", "notify.log");
  const box = {};
  await assert.rejects(
    runWebBootCheck({
      command: process.execPath,
      args: [webScript, "exit", String(port), logPath, pkg.version],
      cwd: fixtureDir,
      env: process.env,
      port,
      logPath,
      expectedVersion: pkg.version,
      startTimeoutMs: 2000,
      pollMs: 50,
      graceMs: 1000,
      forceMs: 1000,
      portReleaseMs: 2000,
      spawnImpl: trackedSpawn(box),
    }),
    /exited early/,
  );
  assert.equal(await canListen(port), true);
});
