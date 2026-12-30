import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { findFreePort, runWebBootCheck } from "./lib/web-check.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function parseCli(argv) {
  const parsed = { hostDir: undefined, expect: undefined, tgz: undefined, artifacts: undefined, keep: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--expect") parsed.expect = argv[++index];
    else if (arg === "--tgz") parsed.tgz = argv[++index];
    else if (arg === "--artifacts") parsed.artifacts = argv[++index];
    else if (arg === "--keep-workdir") parsed.keep = true;
    else if (!arg.startsWith("--") && parsed.hostDir === undefined) parsed.hostDir = arg;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  parsed.hostDir = path.resolve(parsed.hostDir ?? process.env.DSH_HOST_DIR ?? "");
  parsed.expect = parsed.expect ?? process.env.EXPECT_DSH_VERSION;
  parsed.tgz = parsed.tgz ?? process.env.PLUGIN_TGZ;
  parsed.artifacts = parsed.artifacts ?? process.env.DSH_VERIFY_ARTIFACTS;
  return parsed;
}

function redact(text) {
  return String(text).replace(/token=[A-Za-z0-9_-]+/g, "token=REDACTED");
}

function tail(text, limit = 2500) {
  const value = redact(text).trim();
  return value.length > limit ? value.slice(-limit) : value;
}

function runCommand(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env,
    encoding: "utf8",
    timeout: options.timeout ?? 120000,
    maxBuffer: 32 * 1024 * 1024,
    shell: options.shell ?? false,
  });
  return {
    status: result.status,
    signal: result.signal,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error,
  };
}

function runNpm(args, options) {
  const npmExec = process.env.npm_execpath;
  if (npmExec && /\.[cm]?js$/.test(npmExec)) {
    return runCommand(process.execPath, [npmExec, ...args], options);
  }
  return runCommand(process.platform === "win32" ? "npm.cmd" : "npm", args, {
    ...options,
    shell: process.platform === "win32",
  });
}

function mustSucceed(result, label) {
  if (result.error || result.status !== 0) {
    throw new Error(
      `${label} failed (status=${result.status}, signal=${result.signal}): ${tail(result.stderr || result.stdout || String(result.error ?? ""))}`,
    );
  }
}

function mustContain(haystack, needle, label) {
  if (!haystack.includes(needle)) throw new Error(`${label}: expected to find ${JSON.stringify(needle)}`);
}

function assertProfileClean(profileDir, packageName, dump) {
  const manifest = JSON.parse(fs.readFileSync(path.join(profileDir, "package.json"), "utf8"));
  if (manifest.dependencies && Object.hasOwn(manifest.dependencies, packageName)) {
    throw new Error(`profile still depends on ${packageName}`);
  }
  const bundles = manifest.dsh?.profile?.bundles ?? [];
  if (bundles.includes(packageName)) throw new Error(`profile still lists bundle ${packageName}`);
  if (fs.existsSync(path.join(profileDir, "node_modules", packageName))) {
    throw new Error(`profile node_modules still contains ${packageName}`);
  }
  if (/id:\s*dsh-notify\b/.test(dump) || /name:\s*['"]?dsh-notify-windows\b/.test(dump)) {
    throw new Error("dump-config still contains the removed plugin entry");
  }
}

const args = parseCli(process.argv.slice(2));
if (!args.hostDir || !fs.existsSync(path.join(args.hostDir, "package.json"))) {
  throw new Error("Usage: node scripts/verify-host.mjs <dsh-host-dir> [--expect <version>] [--tgz <path>] [--artifacts <dir>]");
}

const hostPkg = JSON.parse(
  fs.readFileSync(path.join(args.hostDir, "node_modules/@deepseek-ai/dsh/package.json"), "utf8"),
);
const hostVersion = hostPkg.version;
if (args.expect && hostVersion !== args.expect) {
  throw new Error(`Host version ${hostVersion} does not match expected ${args.expect}`);
}

const pluginPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
const appBoot = await import(
  pathToFileURL(path.join(args.hostDir, "node_modules/@deepseek-ai/dsh-app-boot/lib/index.js")).href
);
const runtimeVersion = appBoot.getDshRuntimeVersion();
if (runtimeVersion !== hostVersion) {
  throw new Error(`app-boot runtime ${runtimeVersion} differs from dsh package ${hostVersion}`);
}
const compatibility = appBoot.evaluatePluginCompatibility(pluginPkg, {}, hostVersion);
if (compatibility !== undefined) {
  throw new Error(appBoot.pluginCompatibilityWarning(compatibility));
}

const baseTmp = path.resolve(process.env.DSH_VERIFY_TMP || os.tmpdir());
fs.mkdirSync(baseTmp, { recursive: true });
const workDir = fs.mkdtempSync(path.join(baseTmp, `dsh-notify-host-${hostVersion}-`));
const workToken = randomUUID();
fs.writeFileSync(
  path.join(workDir, ".dsh-notify-workdir.json"),
  `${JSON.stringify({ token: workToken, pid: process.pid })}\n`,
  { mode: 0o600 },
);
const homeDir = path.join(workDir, "home");
const dshHome = path.join(workDir, "dsh-home");
const tmpDir = path.join(workDir, "tmp");
const webTmpDir = path.join(workDir, "webtmp");
const behaviorTmpDir = fs.mkdtempSync(path.join(workDir, "dsh-notify-behavior-"));
const npmCache = path.join(workDir, "npm-cache");
for (const dir of [homeDir, dshHome, tmpDir, webTmpDir, npmCache]) fs.mkdirSync(dir, { recursive: true });

function cleanupWorkDir() {
  const markerPath = path.join(workDir, ".dsh-notify-workdir.json");
  if (!fs.existsSync(markerPath)) throw new Error("workdir ownership marker missing");
  const marker = JSON.parse(fs.readFileSync(markerPath, "utf8"));
  if (
    marker.token !== workToken
    || marker.pid !== process.pid
    || path.dirname(workDir) !== baseTmp
    || !path.basename(workDir).startsWith("dsh-notify-host-")
  ) {
    throw new Error("workdir ownership verification failed");
  }
  fs.rmSync(workDir, { recursive: true, force: false });
}

const childEnv = {
  ...process.env,
  HOME: homeDir,
  DSH_HOME: dshHome,
  TMPDIR: tmpDir,
  TEMP: tmpDir,
  TMP: tmpDir,
  XDG_CACHE_HOME: path.join(homeDir, ".cache"),
  XDG_CONFIG_HOME: path.join(homeDir, ".config"),
  XDG_DATA_HOME: path.join(homeDir, ".local/share"),
  XDG_STATE_HOME: path.join(homeDir, ".local/state"),
  npm_config_cache: npmCache,
  npm_config_update_notifier: "false",
  DSH_TELEMETRY_MODE: "DISABLED",
  DSH_TELEMETRY_DISABLED: "1",
};

let artifactsWritten;
let behaviorResult;
let webStart;
let webRestart;
let installedFiles;
let packPath = args.tgz ? path.resolve(args.tgz) : undefined;

try {
  if (!packPath) {
    const packDir = path.join(workDir, "pack");
    fs.mkdirSync(packDir, { recursive: true });
    const pack = runNpm(["pack", "--pack-destination", packDir], {
      cwd: repoRoot,
      env: { ...childEnv, npm_config_cache: path.join(workDir, "pack-cache") },
      timeout: 120000,
    });
    mustSucceed(pack, "npm pack");
    const tgzs = fs.readdirSync(packDir).filter((name) => name.endsWith(".tgz"));
    if (tgzs.length !== 1) throw new Error(`expected one packed tgz, found ${tgzs.length}`);
    packPath = path.join(packDir, tgzs[0]);
  }
  if (!fs.existsSync(packPath)) throw new Error(`packed tarball not found: ${packPath}`);

  const cli = path.join(args.hostDir, "node_modules/@deepseek-ai/dsh/lib/bin.js");
  const cliVersion = runCommand(process.execPath, [cli, "--version"], { cwd: workDir, env: childEnv, timeout: 30000 });
  mustSucceed(cliVersion, "dsh --version");
  mustContain(cliVersion.stdout, hostVersion, "dsh --version");

  const profileName = "hostverify";
  const add = runCommand(process.execPath, [cli, "plugin", "--profile", profileName, "add", packPath], {
    cwd: workDir,
    env: childEnv,
    timeout: 180000,
  });
  mustSucceed(add, "dsh plugin add");

  const profileDir = path.join(dshHome, "profiles", profileName);
  const profileManifest = JSON.parse(fs.readFileSync(path.join(profileDir, "package.json"), "utf8"));
  if (!profileManifest.dependencies || !Object.hasOwn(profileManifest.dependencies, pluginPkg.name)) {
    throw new Error("profile manifest missing plugin dependency after add");
  }
  if (!(profileManifest.dsh?.profile?.bundles ?? []).includes(pluginPkg.name)) {
    throw new Error("profile manifest missing plugin bundle after add");
  }

  const dump = runCommand(process.execPath, [cli, "--profile", profileName, "--dump-config"], {
    cwd: workDir,
    env: childEnv,
    timeout: 60000,
  });
  mustSucceed(dump, "dsh --dump-config");
  mustContain(dump.stdout, "id: dsh-notify", "dump-config entry id");
  mustContain(dump.stdout, "name: dsh-notify-windows", "dump-config entry name");
  if (/incompatible|skipping profile bundle/i.test(dump.stderr)) {
    throw new Error(`unexpected compatibility warning: ${tail(dump.stderr)}`);
  }

  const installedDir = path.join(profileDir, "node_modules", pluginPkg.name);
  installedFiles = fs.readdirSync(installedDir).sort();
  for (const required of ["lib", "cordis.patch.yml", "CHANGELOG.md", "package.json"]) {
    if (!installedFiles.includes(required)) throw new Error(`installed package missing ${required}`);
  }
  for (const forbidden of ["test", "scripts", "package-lock.json", "node_modules", ".git"]) {
    if (installedFiles.includes(forbidden)) throw new Error(`installed package contains forbidden ${forbidden}`);
  }
  const installedManifest = JSON.parse(fs.readFileSync(path.join(installedDir, "package.json"), "utf8"));
  if (installedManifest.version !== pluginPkg.version) {
    throw new Error(`installed version ${installedManifest.version} differs from ${pluginPkg.version}`);
  }
  const installedLib = path.join(installedDir, "lib/index.js");
  if (!fs.existsSync(installedLib)) throw new Error("installed lib/index.js missing");

  const behaviorScript = path.join(repoRoot, "test/support/host-behavior.mjs");
  const behaviorLogPath = path.join(behaviorTmpDir, "dsh-notify", "notify.log");
  const behavior = runCommand(
    process.execPath,
    [behaviorScript, args.hostDir, installedLib, workDir],
    {
      cwd: workDir,
      env: {
        ...childEnv,
        TMPDIR: behaviorTmpDir,
        TEMP: behaviorTmpDir,
        TMP: behaviorTmpDir,
        DSH_NOTIFY_EXTERNAL_SANDBOX: "1",
        DSH_NOTIFY_SANDBOX: behaviorTmpDir,
        DSH_NOTIFY_PLUGIN_VERSION: pluginPkg.version,
      },
      timeout: 120000,
    },
  );
  mustSucceed(behavior, "host behavior verification");
  const resultLine = behavior.stdout.split("\n").find((line) => line.startsWith("HOST_BEHAVIOR_RESULT "));
  if (!resultLine) throw new Error(`behavior child produced no result: ${tail(behavior.stdout + behavior.stderr)}`);
  behaviorResult = JSON.parse(resultLine.slice("HOST_BEHAVIOR_RESULT ".length));
  if (behaviorResult.version !== pluginPkg.version) {
    throw new Error(`behavior plugin version ${behaviorResult.version} differs from ${pluginPkg.version}`);
  }
  if (
    behaviorResult.realSamples?.notify !== 4
    || behaviorResult.realSamples?.approval !== 2
    || behaviorResult.realSamples?.askUser !== 2
  ) {
    throw new Error(`unexpected real sample counts: ${JSON.stringify(behaviorResult.realSamples)}`);
  }
  if (behaviorResult.abnormalSamples?.missingToolNameApproval !== 1) {
    throw new Error(`unexpected abnormal sample counts: ${JSON.stringify(behaviorResult.abnormalSamples)}`);
  }
  if (
    behaviorResult.historyUnavailable?.realSessions !== 0
    || behaviorResult.historyUnavailable?.syntheticPositive !== 1
    || behaviorResult.historyUnavailable?.total !== 1
  ) {
    throw new Error(`unexpected history-unavailable counts: ${JSON.stringify(behaviorResult.historyUnavailable)}`);
  }
  if (behaviorResult.replay?.total !== 2 || behaviorResult.replay?.idempotent !== false) {
    throw new Error(`unexpected replay verification: ${JSON.stringify(behaviorResult.replay)}`);
  }

  const webProfileName = "hostweb";
  const webInit = runCommand(
    process.execPath,
    [cli, "--profile", webProfileName, "--from-default-profile", "web", "--dump-config"],
    { cwd: workDir, env: childEnv, timeout: 60000 },
  );
  mustSucceed(webInit, "web profile init");
  const webAdd = runCommand(process.execPath, [cli, "plugin", "--profile", webProfileName, "add", packPath], {
    cwd: workDir,
    env: childEnv,
    timeout: 180000,
  });
  mustSucceed(webAdd, "web profile plugin add");

  const port = await findFreePort();
  const webLogPath = path.join(webTmpDir, "dsh-notify", "notify.log");
  const webResult = await runWebBootCheck({
    command: process.execPath,
    args: [cli, "--profile", webProfileName, "--no-open", "--port", String(port)],
    cwd: workDir,
    env: { ...childEnv, TMPDIR: webTmpDir, TEMP: webTmpDir, TMP: webTmpDir },
    port,
    logPath: webLogPath,
    expectedVersion: pluginPkg.version,
  });
  webStart = webResult.start;

  const restartPort = await findFreePort(21400, 21479, {
    preferredStart: port >= 21479 ? 21400 : port + 1,
  });
  const webRestartTmpDir = path.join(workDir, "webtmp-restart");
  fs.mkdirSync(webRestartTmpDir, { recursive: true });
  const webRestartLogPath = path.join(webRestartTmpDir, "dsh-notify", "notify.log");
  const webRestartResult = await runWebBootCheck({
    command: process.execPath,
    args: [cli, "--profile", webProfileName, "--no-open", "--port", String(restartPort)],
    cwd: workDir,
    env: { ...childEnv, TMPDIR: webRestartTmpDir, TEMP: webRestartTmpDir, TMP: webRestartTmpDir },
    port: restartPort,
    logPath: webRestartLogPath,
    expectedVersion: pluginPkg.version,
  });
  webRestart = webRestartResult.start;

  const webProfileDir = path.join(dshHome, "profiles", webProfileName);
  const webRemove = runCommand(process.execPath, [cli, "plugin", "--profile", webProfileName, "remove", pluginPkg.name], {
    cwd: workDir,
    env: childEnv,
    timeout: 60000,
  });
  mustSucceed(webRemove, "web profile plugin remove");
  const webDumpAfter = runCommand(process.execPath, [cli, "--profile", webProfileName, "--dump-config"], {
    cwd: workDir,
    env: childEnv,
    timeout: 60000,
  });
  mustSucceed(webDumpAfter, "web profile dump after remove");
  assertProfileClean(webProfileDir, pluginPkg.name, webDumpAfter.stdout);

  const remove = runCommand(process.execPath, [cli, "plugin", "--profile", profileName, "remove", pluginPkg.name], {
    cwd: workDir,
    env: childEnv,
    timeout: 60000,
  });
  mustSucceed(remove, "dsh plugin remove");
  const dumpAfter = runCommand(process.execPath, [cli, "--profile", profileName, "--dump-config"], {
    cwd: workDir,
    env: childEnv,
    timeout: 60000,
  });
  mustSucceed(dumpAfter, "dsh --dump-config after remove");
  assertProfileClean(profileDir, pluginPkg.name, dumpAfter.stdout);

  const summary = {
    hostVersion,
    pluginVersion: pluginPkg.version,
    compatibilityGate: "accepted",
    packedTarball: packPath,
    installedFiles,
    profileChecks: {
      added: true,
      dumpConfigEntry: true,
      uninstallRemovedDependencyBundleAndFiles: true,
    },
    behavior: behaviorResult,
    webBoot: {
      port,
      activated: true,
      version: webStart.version,
      processExited: true,
      portReleased: true,
      restartPort,
      restartActivated: true,
      restartVersion: webRestart.version,
      profileRemovedCleanly: true,
    },
  };

  if (args.artifacts) {
    fs.mkdirSync(args.artifacts, { recursive: true });
    const behaviorLog = behaviorLogPath;
    if (fs.existsSync(behaviorLog)) {
      fs.copyFileSync(behaviorLog, path.join(args.artifacts, `notify-behavior-${hostVersion}.log`));
    }
    const behaviorSummary = path.join(workDir, "behavior-summary.json");
    if (fs.existsSync(behaviorSummary)) {
      fs.copyFileSync(behaviorSummary, path.join(args.artifacts, `behavior-summary-${hostVersion}.json`));
    }
    if (fs.existsSync(webLogPath)) {
      fs.copyFileSync(webLogPath, path.join(args.artifacts, `notify-web-${hostVersion}.log`));
    }
    if (fs.existsSync(webRestartLogPath)) {
      fs.copyFileSync(webRestartLogPath, path.join(args.artifacts, `notify-web-restart-${hostVersion}.log`));
    }
    let artifactPackPath = packPath;
    if (packPath.startsWith(workDir)) {
      artifactPackPath = path.join(args.artifacts, path.basename(packPath));
      fs.copyFileSync(packPath, artifactPackPath);
    }
    summary.artifacts = {
      directory: path.resolve(args.artifacts),
      packedTarball: artifactPackPath,
      behaviorLog: fs.existsSync(behaviorLog) ? path.join(path.resolve(args.artifacts), `notify-behavior-${hostVersion}.log`) : null,
      behaviorSummary: fs.existsSync(behaviorSummary) ? path.join(path.resolve(args.artifacts), `behavior-summary-${hostVersion}.json`) : null,
      webLog: fs.existsSync(webLogPath) ? path.join(path.resolve(args.artifacts), `notify-web-${hostVersion}.log`) : null,
      webRestartLog: fs.existsSync(webRestartLogPath) ? path.join(path.resolve(args.artifacts), `notify-web-restart-${hostVersion}.log`) : null,
    };
    artifactsWritten = path.join(args.artifacts, `summary-${hostVersion}.json`);
    fs.writeFileSync(artifactsWritten, JSON.stringify(summary, null, 2) + "\n");
  }

  if (!args.keep && process.env.KEEP_HOST_WORKDIR !== "1") cleanupWorkDir();

  console.log(JSON.stringify(summary, null, 2));
} catch (error) {
  if (!args.keep && process.env.KEEP_HOST_WORKDIR !== "1") {
    try {
      cleanupWorkDir();
    } catch (cleanupError) {
      throw new Error(`${error.message}; workdir cleanup failed: ${cleanupError.message}`);
    }
  }
  throw error;
}
