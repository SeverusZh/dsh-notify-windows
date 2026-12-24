import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { setupNotifyTestEnvironment } from "./support/notify-test-env.mjs";
import { getSandboxDir } from "./support/test-sandbox.mjs";
import {
  assertFixturePreserved,
  assertTapCompleted,
  buildCleanEnv,
  createOfflineFixture,
  makeSummaryEntry,
  offlineSpawn,
  parseTapSummary,
  runDirectNodeTest,
} from "./support/direct-run.mjs";

setupNotifyTestEnvironment();

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const preloadUrl = pathToFileURL(path.join(repoRoot, "test/support/preload-notify.mjs")).href;
const notifyEnvUrl = pathToFileURL(path.join(repoRoot, "test/support/notify-test-env.mjs")).href;

function freshFixture(prefix) {
  const parent = fs.mkdtempSync(path.join(getSandboxDir(), prefix));
  return { parent, fixture: createOfflineFixture(parent) };
}

test("direct: 无 --import/NODE_OPTIONS 直接执行 probe/compat/platform 均真实运行并保留外层哨兵", async () => {
  const { parent, fixture } = freshFixture("direct-parallel-");
  const env = buildCleanEnv(fixture);
  assert.equal(env.NODE_OPTIONS, undefined);
  assert.equal(env.NODE_TEST_CONTEXT, undefined);

  const runs = await Promise.all([
    runDirectNodeTest("test/probe.test.mjs", { env, cwd: repoRoot }),
    runDirectNodeTest("test/compat.test.mjs", { env, cwd: repoRoot }),
    runDirectNodeTest("test/platform-bridge.test.mjs", { env, cwd: repoRoot }),
  ]);
  const summaries = [
    assertTapCompleted(runs[0], {
      label: "direct probe",
      minTests: 20,
      expectedNames: ["probe: 插件激活写 start 行", "probe: snapshotEvents() 抛错时通知照发"],
    }),
    assertTapCompleted(runs[1], {
      label: "direct compat",
      minTests: 11,
      expectedNames: ["compat: 启动日志版本与 package.json 一致", "compat: 同一事件重复派发会再次通知"],
    }),
    assertTapCompleted(runs[2], {
      label: "direct platform",
      minTests: 2,
      expectedNames: ["platform: wslpath 成功分支", "platform: wslpath 失败分支"],
    }),
  ];
  assertFixturePreserved(fixture);
  console.log(`DIRECT_ENTRY_SUMMARY ${JSON.stringify({
    parent: path.basename(parent),
    hadNodeTestContext: Boolean(process.env.NODE_TEST_CONTEXT),
    clearedNodeTestContext: env.NODE_TEST_CONTEXT === undefined,
    clearedNodeOptions: env.NODE_OPTIONS === undefined,
    runs: [
      makeSummaryEntry("probe", runs[0], summaries[0], { mode: "no-preload" }),
      makeSummaryEntry("compat", runs[1], summaries[1], { mode: "no-preload" }),
      makeSummaryEntry("platform", runs[2], summaries[2], { mode: "no-preload" }),
    ],
    outerSentinelClean: true,
    sharedFixturePreserved: true,
    sandboxLeftovers: 0,
  })}`);
});

test("direct: 重复 preload 幂等，不重复建沙箱或触发真实通知", async () => {
  const { parent, fixture } = freshFixture("direct-duplicate-preload-");
  const env = buildCleanEnv(fixture);
  const result = await offlineSpawn(
    process.execPath,
    [
      "--import",
      preloadUrl,
      "--import",
      `${preloadUrl}?duplicate=1`,
      "--test",
      "--test-reporter=tap",
      "test/platform-bridge.test.mjs",
    ],
    { cwd: repoRoot, env, timeoutMs: 30000 },
  );
  const summary = assertTapCompleted(result, {
    label: "duplicate preload platform",
    minTests: 2,
    expectedNames: ["platform: wslpath 成功分支", "platform: wslpath 失败分支"],
  });
  assertFixturePreserved(fixture);
  console.log(`DIRECT_PRELOAD_SUMMARY ${JSON.stringify({
    parent: path.basename(parent),
    duplicatePreload: true,
    run: makeSummaryEntry("platform", result, summary, { mode: "duplicate-preload" }),
    outerSentinelClean: true,
    sharedFixturePreserved: true,
    sandboxLeftovers: 0,
  })}`);
});

test("direct: 零用例、跳过用例与异常退出均被摘要校验识别，且外层哨兵不变", async () => {
  const { parent, fixture } = freshFixture("direct-abnormal-");
  const env = buildCleanEnv(fixture);
  const zeroDir = path.join(parent, "zero-tests");
  fs.mkdirSync(zeroDir);
  // Node 22 将目录参数视为模块，Node 26 按测试目录发现；无匹配 glob 在两版都真实执行零用例。
  const zeroPattern = path.join(zeroDir, "*.test.mjs");
  const skippedFile = path.join(parent, "skipped.test.mjs");
  const abnormalFile = path.join(parent, "abnormal.test.mjs");
  const failingFile = path.join(parent, "failing.test.mjs");
  fs.writeFileSync(skippedFile, `import { test } from "node:test";
test("skipped fixture", { skip: true }, () => {});
`);
  fs.writeFileSync(abnormalFile, `import { test } from "node:test";
test("abnormal exit", () => { process.exit(7); });
`);
  fs.writeFileSync(failingFile, `import { test } from "node:test";
import assert from "node:assert/strict";
test("failing fixture", () => { assert.equal(1, 2); });
`);

  const zeroRun = await runDirectNodeTest(zeroPattern, { env, cwd: repoRoot });
  assert.equal(zeroRun.code, 0);
  assert.match(zeroRun.stdout, /^1\.\.0\r?$/m);
  assert.deepEqual(parseTapSummary(zeroRun.stdout), {
    tests: 0,
    pass: 0,
    fail: 0,
    cancelled: 0,
    skipped: 0,
    todo: 0,
  });
  assert.throws(
    () => assertTapCompleted(zeroRun, { label: "zero fixture", minTests: 1 }),
    /zero tests/,
  );

  const missingRun = await runDirectNodeTest(path.join(parent, "missing.test.mjs"), { env, cwd: repoRoot });
  assert.notEqual(missingRun.code, 0);
  assert.equal(parseTapSummary(missingRun.stdout), null);
  assert.throws(
    () => assertTapCompleted(missingRun, { label: "missing fixture", minTests: 1 }),
    /exited with code/,
  );

  const skippedRun = await runDirectNodeTest(skippedFile, { env, cwd: repoRoot });
  assert.equal(skippedRun.code, 0);
  assert.ok((parseTapSummary(skippedRun.stdout)?.skipped ?? 0) > 0);
  assert.throws(
    () => assertTapCompleted(skippedRun, { label: "skipped fixture", minTests: 1 }),
    /skipped tests/,
  );

  const abnormalRun = await runDirectNodeTest(abnormalFile, { env, cwd: repoRoot });
  assert.notEqual(abnormalRun.code, 0);
  assert.throws(
    () => assertTapCompleted(abnormalRun, { label: "abnormal fixture", minTests: 1 }),
    /exited with code|missing TAP summary/,
  );

  const failingRun = await runDirectNodeTest(failingFile, { env, cwd: repoRoot });
  assert.notEqual(failingRun.code, 0);
  assert.throws(
    () => assertTapCompleted(failingRun, { label: "failing fixture", minTests: 1 }),
    /failing tests|exited with code/,
  );

  assertFixturePreserved(fixture);
  console.log(`DIRECT_ABNORMAL_SUMMARY ${JSON.stringify({
    parent: path.basename(parent),
    zeroTestsDetected: true,
    missingPathDetected: true,
    skippedDetected: true,
    abnormalExitDetected: true,
    failingTestDetected: true,
    outerSentinelClean: true,
    sharedFixturePreserved: true,
    sandboxLeftovers: 0,
  })}`);
});

test("direct: 未初始化守卫在加载插件前安全拒绝", async () => {
  const { parent, fixture } = freshFixture("direct-missing-guard-");
  const env = buildCleanEnv(fixture);
  const guardScript = path.join(parent, "missing-guard.mjs");
  fs.writeFileSync(guardScript, `
import { assertNotifyTestEnvironment } from ${JSON.stringify(notifyEnvUrl)};
assertNotifyTestEnvironment();
console.log("GUARD_UNEXPECTEDLY_PASSED");
`);
  const result = await offlineSpawn(process.execPath, [guardScript], {
    cwd: repoRoot,
    env,
    timeoutMs: 30000,
  });
  assert.notEqual(result.code, 0);
  assert.equal(result.stdout.includes("GUARD_UNEXPECTEDLY_PASSED"), false);
  assert.match(result.stderr, /notify test environment is not initialized/);
  assertFixturePreserved(fixture);
  console.log(`DIRECT_GUARD_SUMMARY ${JSON.stringify({
    parent: path.basename(parent),
    exitCode: result.code,
    rejectedBeforePlugin: true,
    outerSentinelClean: true,
    sharedFixturePreserved: true,
  })}`);
});

test("direct: 外层离线哨兵能记录缺失内层守卫的外部进程尝试，不掩盖隔离缺失", async () => {
  const { parent, fixture } = freshFixture("direct-outer-sentinel-");
  const env = buildCleanEnv(fixture);
  const cordisUrl = pathToFileURL(path.join(repoRoot, "node_modules/@deepseek-ai/cordis/lib/index.js")).href;
  const pluginUrl = pathToFileURL(path.join(repoRoot, "lib/index.js")).href;
  const script = path.join(parent, "unguarded-child.mjs");
  fs.writeFileSync(script, `
const { Context } = await import(${JSON.stringify(cordisUrl)});
const { apply } = await import(${JSON.stringify(pluginUrl)});
const ctx = new Context();
const fiber = ctx.plugin(apply, { log: false, appName: "Unguarded", notifyOnStart: false, excerpt: false });
await fiber;
const session = { id: "unguarded-session", header: { delegationDepth: 0 }, events: [] };
const push = (seq, type, data) => {
  const event = { seq, time: Date.now(), type, data };
  session.events.push(event);
  ctx.emit(session, "session/event", session, event);
};
push(1, "turn/start", { turn: 1 });
push(2, "turn/end", { turn: 1, reason: { kind: "completed" } });
await new Promise((resolve) => setImmediate(resolve));
console.log("UNGUARDED_CHILD_END");
`);
  const result = await offlineSpawn(process.execPath, [script], {
    cwd: repoRoot,
    env,
    timeoutMs: 30000,
  });
  const invocations = fs.readFileSync(fixture.invocationLog, "utf8");
  assert.match(invocations, /wslpath/);
  assert.match(invocations, /powershell\.exe/);
  assert.ok(result.stdout.includes("UNGUARDED_CHILD_END") || result.code !== 0);
  assert.equal(fs.readFileSync(fixture.shared.files.log, "utf8"), fixture.shared.logContent);
  assert.equal(fs.readFileSync(fixture.shared.files.sentinel, "utf8"), fixture.shared.sentinelContent);
  console.log(`DIRECT_OUTER_SENTINEL_SUMMARY ${JSON.stringify({
    parent: path.basename(parent),
    unguardedChildExitCode: result.code,
    outerSentinelRecordedWslpath: true,
    outerSentinelRecordedPowerShell: true,
    realNotificationBlocked: true,
    sharedLogPreserved: true,
  })}`);
});
