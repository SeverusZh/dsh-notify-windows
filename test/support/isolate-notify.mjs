import { createRequire, syncBuiltinESMExports } from "node:module";
import { EventEmitter } from "node:events";

const childProcess = createRequire(import.meta.url)("node:child_process");
const fs = createRequire(import.meta.url)("node:fs");

export const realSpawn = childProcess.spawn.bind(childProcess);
export const realSpawnSync = childProcess.spawnSync.bind(childProcess);

export const spawnCalls = [];
export const spawnSyncCalls = [];

let installed = false;
let fakeSpawnRef;
let fakeSpawnSyncRef;
let fakeExistsSyncRef;
let spawnMode = "success";
let channelAvailable = true;
let wslPowerShellMode = null;
let wslpathResult = { status: 1, stdout: "", stderr: "" };

export function resetSpawnDouble() {
  spawnCalls.length = 0;
  spawnSyncCalls.length = 0;
  spawnMode = "success";
  channelAvailable = true;
  wslPowerShellMode = null;
  wslpathResult = { status: 1, stdout: "", stderr: "" };
}

export function setSpawnMode(mode) {
  spawnMode = mode;
}

export function setChannelAvailable(value) {
  channelAvailable = Boolean(value);
}

export function setWslPowerShellAvailable(value) {
  wslPowerShellMode = value === null || value === undefined ? null : Boolean(value);
}

export function setWslpathResult(result) {
  wslpathResult = { status: 1, stdout: "", stderr: "", ...result };
}

const isNotifyCall = (command, args = []) => {
  const base = String(command).split(/[\\/]/).pop().toLowerCase();
  if (base === "powershell" || base === "powershell.exe") return true;
  return Array.isArray(args) && args.some((arg) => String(arg).toLowerCase().endsWith("notify.ps1"));
};

export function toastCalls() {
  return spawnCalls.filter((call) => isNotifyCall(call.command, call.args));
}

export function isNotifyDoubleInstalled() {
  return installed
    && childProcess.spawn === fakeSpawnRef
    && childProcess.spawnSync === fakeSpawnSyncRef
    && fs.existsSync === fakeExistsSyncRef;
}

export function installNotifyDouble() {
  if (installed) return;
  installed = true;

  fakeSpawnRef = (command, args = [], options = {}) => {
    spawnCalls.push({ command, args: [...args], options });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = null;
    child.pid = 500000 + spawnCalls.length;
    const notify = isNotifyCall(command, args);
    const mode = spawnMode;
    setImmediate(() => {
      if (!notify) {
        child.emit("exit", 1, null);
        return;
      }
      if (mode === "spawn-error") {
        child.emit("error", new Error("spawn powershell.exe ENOENT"));
        return;
      }
      if (mode === "no-marker") {
        child.stdout.emit("data", Buffer.from("script exited without marker\n"));
        child.emit("exit", 0, null);
        return;
      }
      if (mode === "exit-code") {
        child.stderr.emit("data", Buffer.from("notify failed\n"));
        child.emit("exit", 1, null);
        return;
      }
      child.stdout.emit("data", Buffer.from("toast shown\n"));
      child.emit("exit", 0, null);
    });
    return child;
  };

  fakeSpawnSyncRef = (command, args = [], options = {}) => {
    spawnSyncCalls.push({ command, args: [...args], options });
    if (command === "wslpath") {
      return {
        pid: 0,
        status: wslpathResult.status,
        signal: null,
        stdout: wslpathResult.stdout,
        stderr: wslpathResult.stderr,
        output: [],
        error: undefined,
      };
    }
    return { pid: 0, status: 1, signal: null, stdout: "", stderr: "", output: [], error: undefined };
  };

  const originalExistsSync = fs.existsSync;
  fakeExistsSyncRef = (target) => {
    const value = String(target).toLowerCase();
    if (value.includes("windowspowershell")) {
      if (!channelAvailable) return false;
      if (wslPowerShellMode !== null) return wslPowerShellMode;
      return originalExistsSync(target);
    }
    if (!channelAvailable && value.endsWith("notify.ps1")) return false;
    return originalExistsSync(target);
  };

  childProcess.spawn = fakeSpawnRef;
  childProcess.spawnSync = fakeSpawnSyncRef;
  fs.existsSync = fakeExistsSyncRef;
  syncBuiltinESMExports();
}
