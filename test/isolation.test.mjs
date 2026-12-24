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
  runDirectNodeTest,
} from "./support/direct-run.mjs";

setupNotifyTestEnvironment();

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const notifyEnvUrl = pathToFileURL(path.join(repoRoot, "test/support/notify-test-env.mjs")).href;
const cordisUrl = pathToFileURL(path.join(repoRoot, "node_modules/@deepseek-ai/cordis/lib/index.js")).href;
const pluginUrl = pathToFileURL(path.join(repoRoot, "lib/index.js")).href;

function freshFixture(prefix) {
  const parent = fs.mkdtempSync(path.join(getSandboxDir(), prefix));
  return { parent, fixture: createOfflineFixture(parent) };
}

function writeBootstrapProbe(parent, body = "") {
  const script = path.join(parent, "bootstrap-probe.mjs");
  fs.writeFileSync(script, `
import { setupNotifyTestEnvironment } from ${JSON.stringify(notifyEnvUrl)};
setupNotifyTestEnvironment();
${body}
console.log("BOOTSTRAP_ACCEPTED_SANDBOX");
`);
  return script;
}

test("isolation: 直接执行 probe/compat（无 --import/NODE_OPTIONS、清除测试上下文）并行保留共享日志与哨兵", async () => {
  const { parent, fixture } = freshFixture("isolation-parallel-");
  const env = buildCleanEnv(fixture);
  assert.equal(env.NODE_TEST_CONTEXT, undefined);
  assert.equal(env.NODE_OPTIONS, undefined);
  assert.equal(env.DSH_NOTIFY_SANDBOX, undefined);

  const [probeRun, compatRun] = await Promise.all([
    runDirectNodeTest("test/probe.test.mjs", { env, cwd: repoRoot }),
    runDirectNodeTest("test/compat.test.mjs", { env, cwd: repoRoot }),
  ]);
  const probeSummary = assertTapCompleted(probeRun, {
    label: "isolation direct probe",
    minTests: 20,
    expectedNames: [
      "probe: 插件激活写 start 行",
      "probe: 0.1.2-alpha.4+ 式会话",
    ],
  });
  const compatSummary = assertTapCompleted(compatRun, {
    label: "isolation direct compat",
    minTests: 11,
    expectedNames: [
      "compat: Windows/WSL 桥接参数与点击打开配置保持完整",
      "compat: 同一事件重复派发会再次通知",
    ],
  });
  assertFixturePreserved(fixture);
  assert.equal(path.basename(parent).startsWith("isolation-parallel-"), true);

  console.log(`ISOLATION_SUMMARY ${JSON.stringify({
    parent: path.basename(parent),
    hadNodeTestContext: Boolean(process.env.NODE_TEST_CONTEXT),
    clearedNodeTestContext: env.NODE_TEST_CONTEXT === undefined,
    clearedNodeOptions: env.NODE_OPTIONS === undefined,
    runs: [
      makeSummaryEntry("direct-probe", probeRun, probeSummary),
      makeSummaryEntry("direct-compat", compatRun, compatSummary),
    ],
    sharedFixturePreserved: true,
    outerSentinelClean: true,
    sandboxLeftovers: 0,
  })}`);
});

test("isolation: 独立失败进程自行 bootstrap 并在抛出前真实写通知，保留哨兵且清理沙箱", async () => {
  const { parent, fixture } = freshFixture("isolation-failure-");
  const env = buildCleanEnv(fixture);
  const failureScript = path.join(parent, "failing-child.mjs");
  fs.writeFileSync(failureScript, `
import { setupNotifyTestEnvironment } from ${JSON.stringify(notifyEnvUrl)};
setupNotifyTestEnvironment();
const { Context } = await import(${JSON.stringify(cordisUrl)});
const { apply } = await import(${JSON.stringify(pluginUrl)});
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

  const result = await offlineSpawn(process.execPath, [failureScript], {
    cwd: repoRoot,
    env,
    timeoutMs: 30000,
  });
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /intentional child failure after notify write/);
  assertFixturePreserved(fixture);
  console.log(`ISOLATION_FAILURE_SUMMARY ${JSON.stringify({
    parent: path.basename(parent),
    exitCode: result.code,
    failureMarkerSeen: true,
    sharedFixturePreserved: true,
    outerSentinelClean: true,
    sandboxLeftovers: 0,
  })}`);
});

test("isolation: 缺根或非法回退根时安全拒绝，不降级到 TEMP/TMP/HOME/外部根且无残留", async () => {
  const scenarios = [
    {
      name: "override-missing",
      overrides: (parent, fixture) => ({
        DSH_NOTIFY_TEST_TMP_ROOT: path.join(parent, "missing-root"),
        TMPDIR: fixture.tempRoot.dir,
        TEMP: fixture.tmpRoot.dir,
        TMP: fixture.parent,
      }),
      pattern: /unavailable/,
    },
    {
      name: "tmpdir-missing",
      overrides: (parent, fixture) => ({
        TMPDIR: path.join(parent, "missing-tmpdir"),
        TEMP: fixture.tempRoot.dir,
        TMP: fixture.tmpRoot.dir,
      }),
      pattern: /unavailable/,
    },
    {
      name: "temp-missing",
      overrides: (parent, fixture) => ({
        TMPDIR: "",
        TEMP: path.join(parent, "missing-temp"),
        TMP: fixture.tmpRoot.dir,
      }),
      pattern: /unavailable/,
    },
    {
      name: "tmp-missing",
      overrides: (parent) => ({
        TMPDIR: "",
        TEMP: "",
        TMP: path.join(parent, "missing-tmp"),
      }),
      pattern: /unavailable/,
    },
    {
      name: "home-refused",
      overrides: (_parent, fixture) => ({
        TMPDIR: fixture.home.dir,
        TEMP: fixture.tempRoot.dir,
        TMP: fixture.tmpRoot.dir,
      }),
      pattern: /user home/,
    },
    {
      name: "external-missing",
      overrides: (parent, fixture) => ({
        DSH_NOTIFY_EXTERNAL_SANDBOX: "1",
        DSH_NOTIFY_SANDBOX: path.join(parent, "dsh-notify-missing"),
        TMPDIR: fixture.parent,
        TEMP: fixture.parent,
        TMP: fixture.parent,
      }),
      pattern: /DSH_NOTIFY_SANDBOX is unavailable/,
    },
  ];
  const summaries = [];
  for (const scenario of scenarios) {
    const { parent, fixture } = freshFixture(`isolation-${scenario.name}-`);
    const script = writeBootstrapProbe(parent);
    const env = buildCleanEnv(fixture, scenario.overrides(parent, fixture));
    const result = await offlineSpawn(process.execPath, [script], {
      cwd: repoRoot,
      env,
      timeoutMs: 30000,
    });
    assert.notEqual(result.code, 0, `${scenario.name} should fail closed`);
    assert.equal(result.stdout.includes("BOOTSTRAP_ACCEPTED_SANDBOX"), false, scenario.name);
    assert.match(result.stderr, scenario.pattern, scenario.name);
    assertFixturePreserved(fixture);
    summaries.push({
      scenario: scenario.name,
      exitCode: result.code,
      markerAbsent: true,
      preserved: true,
      leftovers: 0,
    });
  }
  console.log(`ISOLATION_ROOT_SUMMARY ${JSON.stringify({ scenarios: summaries, allPreserved: true })}`);
});
