import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";

import { realSpawn, realSpawnSync } from "./isolate-notify.mjs";

const WSL_POWERSHELL = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";

function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function findExecutable(name) {
  const entries = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  for (const entry of entries) {
    const candidate = path.join(entry, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // keep looking
    }
  }
  return undefined;
}

function createSentinelScript(target, logFile) {
  fs.writeFileSync(
    target,
    `#!/bin/sh\nprintf '%s %s\\n' "$0" "$*" >> ${shellQuote(logFile)}\nexit 1\n`,
    { mode: 0o755 },
  );
}

function createMockRoot(dir, logContent, adjacentContent, sentinelContent) {
  const notifyDir = path.join(dir, "dsh-notify");
  fs.mkdirSync(notifyDir, { recursive: true });
  const files = {
    log: path.join(notifyDir, "notify.log"),
    adjacent: path.join(notifyDir, "adjacent.log"),
    sentinel: path.join(dir, "root-sentinel.txt"),
  };
  fs.writeFileSync(files.log, logContent);
  fs.writeFileSync(files.adjacent, adjacentContent);
  fs.writeFileSync(files.sentinel, sentinelContent);
  return { dir, files, logContent, adjacentContent, sentinelContent };
}

export function createOfflineFixture(parent) {
  const fixture = {
    parent,
    shared: createMockRoot(
      parent,
      "EXISTING SHARED NOTIFY LOG\n",
      "EXISTING ADJACENT FILE\n",
      "EXISTING PARENT SENTINEL\n",
    ),
    home: {
      dir: path.join(parent, "fake-home"),
    },
    tempRoot: createMockRoot(
      path.join(parent, "fallback-temp"),
      "FALLBACK TEMP LOG\n",
      "FALLBACK TEMP ADJACENT\n",
      "FALLBACK TEMP SENTINEL\n",
    ),
    tmpRoot: createMockRoot(
      path.join(parent, "fallback-tmp"),
      "FALLBACK TMP LOG\n",
      "FALLBACK TMP ADJACENT\n",
      "FALLBACK TMP SENTINEL\n",
    ),
  };
  fs.mkdirSync(fixture.home.dir, { recursive: true });
  fixture.home.files = createMockRoot(
    fixture.home.dir,
    "HOME FALLBACK LOG\n",
    "HOME FALLBACK ADJACENT\n",
    "HOME FALLBACK SENTINEL\n",
  ).files;
  fixture.fakeBin = path.join(parent, "fake-bin");
  fs.mkdirSync(fixture.fakeBin, { recursive: true });
  fixture.invocationLog = path.join(parent, "fake-bin-invocations.log");
  fs.writeFileSync(fixture.invocationLog, "");
  for (const name of ["wslpath", "powershell.exe", "powershell"]) {
    createSentinelScript(path.join(fixture.fakeBin, name), fixture.invocationLog);
  }
  fixture.roots = [];
  for (const root of [fixture.shared, fixture.tempRoot, fixture.tmpRoot]) {
    fixture.roots.push(root);
  }
  fixture.homeRoot = {
    dir: fixture.home.dir,
    files: fixture.home.files,
    logContent: "HOME FALLBACK LOG\n",
    adjacentContent: "HOME FALLBACK ADJACENT\n",
    sentinelContent: "HOME FALLBACK SENTINEL\n",
  };
  fixture.roots.push(fixture.homeRoot);
  return fixture;
}

export function buildCleanEnv(fixture, overrides = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key === "NODE_OPTIONS" || key.startsWith("NODE_TEST_") || key.startsWith("DSH_NOTIFY_")) {
      delete env[key];
    }
  }
  env.HOME = fixture.home.dir;
  env.USERPROFILE = fixture.home.dir;
  env.XDG_CACHE_HOME = path.join(fixture.home.dir, ".cache");
  env.XDG_CONFIG_HOME = path.join(fixture.home.dir, ".config");
  env.XDG_DATA_HOME = path.join(fixture.home.dir, ".local/share");
  env.XDG_STATE_HOME = path.join(fixture.home.dir, ".local/state");
  env.TMPDIR = fixture.parent;
  env.TEMP = fixture.parent;
  env.TMP = fixture.parent;
  const basePath = process.platform === "win32" ? "" : "/usr/bin:/bin";
  env.PATH = basePath ? `${fixture.fakeBin}${path.delimiter}${basePath}` : fixture.fakeBin;
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

let unshareAvailable;

function supportsUnshare() {
  if (unshareAvailable !== undefined) return unshareAvailable;
  if (process.platform === "win32") {
    unshareAvailable = false;
    return unshareAvailable;
  }
  const unshare = findExecutable("unshare");
  if (!unshare) {
    unshareAvailable = false;
    return unshareAvailable;
  }
  const probe = realSpawnSync(unshare, ["-rm", "true"], { encoding: "utf8", timeout: 5000 });
  unshareAvailable = probe.status === 0 && !probe.error;
  return unshareAvailable;
}

export function offlineSpawn(command, args = [], {
  cwd,
  env,
  timeoutMs = 60000,
  hideTmpDir,
} = {}) {
  const needHideMntC = process.platform !== "win32" && fs.existsSync(WSL_POWERSHELL);
  let finalCommand = command;
  let finalArgs = [...args];
  if (needHideMntC || (hideTmpDir && process.platform !== "win32")) {
    if (process.platform === "win32") throw new Error("offline outer guard cannot hide /tmp on Windows");
    if (hideTmpDir && !fs.existsSync(hideTmpDir)) throw new Error(`hideTmpDir does not exist: ${hideTmpDir}`);
    if (supportsUnshare()) {
      const mountScripts = [];
      if (needHideMntC) mountScripts.push("mount -t tmpfs tmpfs /mnt/c");
      if (hideTmpDir) mountScripts.push(`mount --bind ${shellQuote(hideTmpDir)} /tmp`);
      finalArgs = ["-rm", "sh", "-c", `${mountScripts.join(" && ")} && exec "$@"`, "--", finalCommand, ...finalArgs];
      finalCommand = findExecutable("unshare");
    } else {
      const bwrap = findExecutable("bwrap");
      if (!bwrap) throw new Error("offline outer guard unavailable: neither unshare nor bwrap can hide /mnt/c or /tmp");
      const wrapArgs = ["--bind", "/", "--dev", "/dev", "--proc", "/proc"];
      if (needHideMntC) wrapArgs.push("--tmpfs", "/mnt/c");
      if (hideTmpDir) wrapArgs.push("--bind", hideTmpDir, "/tmp");
      finalArgs = [...wrapArgs, "--", finalCommand, ...finalArgs];
      finalCommand = bwrap;
    }
  }
  return new Promise((resolve) => {
    const child = realSpawn(finalCommand, finalArgs, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      if (stdout.length < 400000) stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      if (stderr.length < 400000) stderr += chunk;
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, timedOut, stdout, stderr, command: finalCommand, args: finalArgs });
    });
  });
}

export function runDirectNodeTest(file, { env, cwd, timeoutMs = 60000, hideTmpDir } = {}) {
  return offlineSpawn(
    process.execPath,
    ["--test", "--test-reporter=tap", file],
    { env, cwd, timeoutMs, hideTmpDir },
  );
}

export function parseTapSummary(stdout) {
  const extract = (label) => {
    const matches = [...stdout.matchAll(new RegExp(`^# ${label} (\\d+)\\r?$`, "gm"))];
    return matches.length > 0 ? Number(matches.at(-1)[1]) : undefined;
  };
  const tests = extract("tests");
  if (tests === undefined) return null;
  return {
    tests,
    pass: extract("pass") ?? 0,
    fail: extract("fail") ?? 0,
    cancelled: extract("cancelled") ?? 0,
    skipped: extract("skipped") ?? 0,
    todo: extract("todo") ?? 0,
  };
}

export function assertTapCompleted(result, { label, minTests, expectedNames = [] }) {
  const output = `${result.stdout}\n${result.stderr}`;
  assert.equal(result.timedOut, false, `${label}: child timed out\n${output.slice(-3000)}`);
  assert.equal(result.code, 0, `${label}: child exited with code ${result.code} signal ${result.signal}\n${output.slice(-3000)}`);
  const summary = parseTapSummary(result.stdout);
  assert.ok(summary, `${label}: missing TAP summary (recursive skip or abnormal exit)\n${output.slice(-3000)}`);
  assert.ok(summary.tests > 0, `${label}: zero tests executed\n${output.slice(-3000)}`);
  assert.ok(summary.tests >= minTests, `${label}: expected at least ${minTests} tests, got ${summary.tests}`);
  assert.equal(summary.fail, 0, `${label}: failing tests ${summary.fail}`);
  assert.equal(summary.skipped, 0, `${label}: skipped tests ${summary.skipped}`);
  assert.equal(summary.cancelled, 0, `${label}: cancelled tests ${summary.cancelled}`);
  assert.equal(summary.pass, summary.tests, `${label}: pass ${summary.pass} != tests ${summary.tests}`);
  for (const expected of expectedNames) {
    assert.ok(result.stdout.includes(expected), `${label}: expected test name missing: ${expected}`);
  }
  return summary;
}

function collectSandboxLeftovers(root) {
  const leftovers = [];
  if (!fs.existsSync(root)) return leftovers;
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const full = path.join(current, entry.name);
      if (entry.name.startsWith("dsh-notify-test-")) {
        leftovers.push(full);
        continue;
      }
      stack.push(full);
    }
  }
  return leftovers;
}

export function assertFixturePreserved(fixture) {
  for (const root of fixture.roots) {
    assert.equal(fs.readFileSync(root.files.log, "utf8"), root.logContent, `shared log changed: ${root.files.log}`);
    assert.equal(fs.readFileSync(root.files.adjacent, "utf8"), root.adjacentContent, `adjacent file changed: ${root.files.adjacent}`);
    assert.equal(fs.readFileSync(root.files.sentinel, "utf8"), root.sentinelContent, `sentinel changed: ${root.files.sentinel}`);
  }
  const invocations = fs.readFileSync(fixture.invocationLog, "utf8");
  assert.equal(invocations, "", `outer sentinel captured real notification command invocations:\n${invocations}`);
  const leftovers = collectSandboxLeftovers(fixture.parent);
  assert.deepEqual(leftovers, [], `leftover sandbox directories: ${leftovers.join(", ")}`);
}

export function makeSummaryEntry(label, result, summary, extra = {}) {
  return {
    label,
    exitCode: result.code,
    signal: result.signal,
    timedOut: result.timedOut,
    tests: summary?.tests ?? null,
    pass: summary?.pass ?? null,
    fail: summary?.fail ?? null,
    skipped: summary?.skipped ?? null,
    ...extra,
  };
}
