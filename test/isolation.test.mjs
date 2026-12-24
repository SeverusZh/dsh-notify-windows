import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { getSandboxDir } from "./support/test-sandbox.mjs";
import { realSpawn } from "./support/isolate-notify.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const preloadPath = path.join(repoRoot, "test/support/preload-notify.mjs");

function runChild(args, env, { timeoutMs = 60000 } = {}) {
  return new Promise((resolve) => {
    const child = realSpawn(process.execPath, args, {
      cwd: repoRoot,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      if (stdout.length < 200000) stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      if (stderr.length < 200000) stderr += chunk;
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, timedOut, stdout, stderr });
    });
  });
}

function sandboxEnv(parent) {
  const env = {
    ...process.env,
    TMPDIR: parent,
    TEMP: parent,
    TMP: parent,
  };
  delete env.DSH_NOTIFY_EXTERNAL_SANDBOX;
  delete env.DSH_NOTIFY_SANDBOX;
  delete env.DSH_NOTIFY_TEST_TMP_ROOT;
  return env;
}

function tail(result) {
  return `${result.stdout}\n${result.stderr}`.trim().slice(-2000);
}

test("isolation: 并行与失败子进程保护共享 notify.log 与哨兵，不删除共享父目录", async () => {
  const parent = fs.mkdtempSync(path.join(getSandboxDir(), "isolation-parent-"));
  const sharedDir = path.join(parent, "dsh-notify");
  fs.mkdirSync(sharedDir);
  const sharedLog = path.join(sharedDir, "notify.log");
  const sharedOther = path.join(sharedDir, "other-shared-file.log");
  const sentinel = path.join(parent, "unrelated-sentinel.txt");
  const sharedLogContent = "EXISTING SHARED LOG CONTENT\n";
  const sharedOtherContent = "EXISTING OTHER CONTENT\n";
  const sentinelContent = "UNRELATED SENTINEL CONTENT\n";
  fs.writeFileSync(sharedLog, sharedLogContent);
  fs.writeFileSync(sharedOther, sharedOtherContent);
  fs.writeFileSync(sentinel, sentinelContent);

  const env = sandboxEnv(parent);
  const [probeRun, compatRun] = await Promise.all([
    runChild(["--import", preloadPath, "--test", "test/probe.test.mjs"], env),
    runChild(["--import", preloadPath, "--test", "test/compat.test.mjs"], env),
  ]);
  assert.equal(probeRun.code, 0, `parallel probe failed: ${tail(probeRun)}`);
  assert.equal(compatRun.code, 0, `parallel compat failed: ${tail(compatRun)}`);
  assert.equal(fs.readFileSync(sharedLog, "utf8"), sharedLogContent);
  assert.equal(fs.readFileSync(sharedOther, "utf8"), sharedOtherContent);
  assert.equal(fs.readFileSync(sentinel, "utf8"), sentinelContent);
  assert.deepEqual(
    fs.readdirSync(parent).filter((name) => name.startsWith("dsh-notify-test-")),
    [],
    "每个子进程私有沙箱都应在退出时清理",
  );

  const failureScript = path.join(parent, "failing-child.mjs");
  const cordisUrl = pathToFileURL(path.join(repoRoot, "node_modules/@deepseek-ai/cordis/lib/index.js")).href;
  const pluginUrl = pathToFileURL(path.join(repoRoot, "lib/index.js")).href;
  fs.writeFileSync(failureScript, `
import { Context } from ${JSON.stringify(cordisUrl)};
import { apply } from ${JSON.stringify(pluginUrl)};
const ctx = new Context();
const fiber = ctx.plugin(apply, { log: true, appName: "FailureCase", excerpt: false, notifyOnStart: false });
await fiber;
const session = { id: "failure-session", header: { delegationDepth: 0 }, events: [] };
const push = (seq, type, data) => {
  const event = { seq, time: Date.now(), type, data };
  session.events.push(event);
  ctx.emit(session, "session/event", session, event);
};
push(1, "turn/start", { turn: 1 });
push(2, "turn/end", { turn: 1, reason: { kind: "completed" } });
throw new Error("intentional child failure after notify write");
`);

  const failedRun = await runChild(["--import", preloadPath, failureScript], env);
  assert.notEqual(failedRun.code, 0);
  assert.match(failedRun.stderr, /intentional child failure after notify write/);
  assert.equal(fs.readFileSync(sharedLog, "utf8"), sharedLogContent);
  assert.equal(fs.readFileSync(sharedOther, "utf8"), sharedOtherContent);
  assert.equal(fs.readFileSync(sentinel, "utf8"), sentinelContent);
  assert.deepEqual(
    fs.readdirSync(parent).filter((name) => name.startsWith("dsh-notify-test-")),
    [],
    "失败进程的私有沙箱也必须清理且不得删除共享父目录",
  );
  assert.ok(fs.existsSync(sharedDir));
});

test("isolation: 沙箱父目录不可用时失败退出，不降级到用户或共享目录", async () => {
  const parent = fs.mkdtempSync(path.join(getSandboxDir(), "isolation-missing-parent-"));
  const missing = path.join(parent, "missing-dir");
  const env = {
    ...sandboxEnv(parent),
    TMPDIR: missing,
    TEMP: missing,
    TMP: missing,
  };
  const result = await runChild(
    ["--import", preloadPath, "--input-type=module", "--eval", 'console.log("MUST_NOT_RUN")'],
    env,
  );
  assert.notEqual(result.code, 0);
  assert.equal(result.stdout.includes("MUST_NOT_RUN"), false);
  assert.match(result.stderr, /test sandbox parent is unavailable/);
  assert.equal(fs.existsSync(path.join(missing, "dsh-notify-test-")), false);
  assert.deepEqual(
    fs.readdirSync(parent).filter((name) => name.startsWith("dsh-notify-test-")),
    [],
  );
});
