import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { createRequire, syncBuiltinESMExports } from "node:module";

const osBuiltins = createRequire(import.meta.url)("node:os");
const originalTmpdir = osBuiltins.tmpdir.bind(osBuiltins);

const SANDBOX_PREFIX = "dsh-notify-test-";
const MARKER_FILE = ".dsh-notify-sandbox.json";

let state;

function requireDirectory(target, label) {
  let stats;
  try {
    stats = fs.statSync(target);
  } catch (error) {
    throw new Error(`${label} is unavailable (${target}): ${error.message}`);
  }
  if (!stats.isDirectory()) throw new Error(`${label} is not a directory: ${target}`);
}

export function ensureSandbox() {
  if (state) return state.dir;

  const explicit = process.env.DSH_NOTIFY_EXTERNAL_SANDBOX === "1"
    ? process.env.DSH_NOTIFY_SANDBOX
    : undefined;
  let dir;
  let baseDir;
  let owned;
  let token;

  if (explicit !== undefined && explicit.trim() !== "") {
    if (!path.isAbsolute(explicit)) throw new Error("DSH_NOTIFY_SANDBOX must be an absolute path");
    dir = path.resolve(explicit);
    if (dir === path.parse(dir).root || dir === osBuiltins.homedir()) {
      throw new Error(`DSH_NOTIFY_SANDBOX is not a private directory: ${dir}`);
    }
    if (!path.basename(dir).startsWith("dsh-notify-")) {
      throw new Error(`DSH_NOTIFY_SANDBOX basename must start with dsh-notify-: ${dir}`);
    }
    requireDirectory(dir, "DSH_NOTIFY_SANDBOX");
    baseDir = path.dirname(dir);
    owned = false;
    token = null;
  } else {
    const root = process.env.DSH_NOTIFY_TEST_TMP_ROOT
      || process.env.TMPDIR
      || process.env.TEMP
      || process.env.TMP
      || originalTmpdir();
    baseDir = path.resolve(root);
    if (baseDir === osBuiltins.homedir()) {
      throw new Error(`refusing to create test sandbox inside the user home: ${baseDir}`);
    }
    requireDirectory(baseDir, "test sandbox parent");
    dir = fs.mkdtempSync(path.join(baseDir, SANDBOX_PREFIX));
    owned = true;
    token = randomUUID();
    fs.writeFileSync(
      path.join(dir, MARKER_FILE),
      `${JSON.stringify({ token, pid: process.pid, createdAt: Date.now() })}\n`,
      { mode: 0o600 },
    );
  }

  process.env.TMPDIR = dir;
  process.env.TEMP = dir;
  process.env.TMP = dir;
  osBuiltins.tmpdir = () => dir;
  syncBuiltinESMExports();

  state = { dir, baseDir, owned, token, markerPath: path.join(dir, MARKER_FILE) };
  if (owned) {
    process.on("exit", () => {
      cleanupOwnedSandbox({ silent: true });
    });
  }
  return dir;
}

export function cleanupOwnedSandbox({ silent = false } = {}) {
  if (!state || !state.owned) return false;
  try {
    if (path.dirname(state.dir) !== state.baseDir || !path.basename(state.dir).startsWith(SANDBOX_PREFIX)) {
      throw new Error("sandbox path is outside the owned base directory");
    }
    if (!fs.existsSync(state.markerPath)) throw new Error("sandbox ownership marker is missing");
    const marker = JSON.parse(fs.readFileSync(state.markerPath, "utf8"));
    if (marker.token !== state.token || marker.pid !== process.pid) {
      throw new Error("sandbox ownership marker does not match this process");
    }
    fs.rmSync(state.dir, { recursive: true, force: false });
    state = undefined;
    return true;
  } catch (error) {
    if (silent) {
      process.stderr.write(`dsh-notify test sandbox cleanup skipped: ${error.message}\n`);
      return false;
    }
    throw error;
  }
}

export function getSandboxDir() {
  return ensureSandbox();
}

export function assertSandboxReady() {
  if (!state) throw new Error("test sandbox has not been created");
  const baseName = path.basename(state.dir);
  if (!state.dir.startsWith(state.baseDir + path.sep)
    || (state.owned ? !baseName.startsWith(SANDBOX_PREFIX) : !baseName.startsWith("dsh-notify-"))) {
    throw new Error("test sandbox is outside its base directory or lacks its ownership prefix");
  }
  requireDirectory(state.dir, "test sandbox");
  if (state.owned) {
    const marker = JSON.parse(fs.readFileSync(state.markerPath, "utf8"));
    if (marker.token !== state.token || marker.pid !== process.pid) {
      throw new Error("test sandbox ownership marker mismatch");
    }
  }
  if (process.env.TMPDIR !== state.dir || process.env.TEMP !== state.dir || process.env.TMP !== state.dir) {
    throw new Error("test sandbox is not bound to TMPDIR/TEMP/TMP");
  }
  if (osBuiltins.tmpdir() !== state.dir) throw new Error("os.tmpdir is not bound to the test sandbox");
  return state.dir;
}

export function getPluginLogPath() {
  return path.join(ensureSandbox(), "dsh-notify", "notify.log");
}

export function clearPluginLog() {
  const dir = ensureSandbox();
  const logPath = getPluginLogPath();
  const relative = path.relative(dir, logPath);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error("plugin log path escaped the bound sandbox");
  }
  try {
    fs.rmSync(logPath, { force: true });
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  return logPath;
}

