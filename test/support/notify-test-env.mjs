import { assertSandboxReady, clearPluginLog, ensureSandbox, getPluginLogPath } from "./test-sandbox.mjs";
import { installNotifyDouble, isNotifyDoubleInstalled } from "./isolate-notify.mjs";

const GUARD = Symbol.for("dsh-notify.test.environment");

export function setupNotifyTestEnvironment() {
  const sandboxDir = ensureSandbox();
  installNotifyDouble();
  assertSandboxReady();
  if (!isNotifyDoubleInstalled()) throw new Error("notify test double is not active");
  const logPath = getPluginLogPath();
  const existing = globalThis[GUARD];
  if (existing !== undefined) {
    if (
      typeof existing !== "object"
      || existing === null
      || existing.pid !== process.pid
      || existing.sandboxDir !== sandboxDir
      || existing.logPath !== logPath
    ) {
      throw new Error("notify test environment guard conflict");
    }
    return existing;
  }
  const state = {
    pid: process.pid,
    sandboxDir,
    logPath,
    clearLog() {
      return clearPluginLog();
    },
    assertActive() {
      return assertNotifyTestEnvironment();
    },
  };
  globalThis[GUARD] = state;
  return state;
}

export function assertNotifyTestEnvironment() {
  const state = globalThis[GUARD];
  if (typeof state !== "object" || state === null) {
    throw new Error("notify test environment is not initialized; call setupNotifyTestEnvironment() before loading the plugin");
  }
  if (state.pid !== process.pid) throw new Error("notify test environment belongs to another process");
  const sandboxDir = assertSandboxReady();
  if (sandboxDir !== state.sandboxDir || getPluginLogPath() !== state.logPath) {
    throw new Error("notify test environment guard mismatch");
  }
  if (!isNotifyDoubleInstalled()) throw new Error("notify test double is not active");
  return state;
}
