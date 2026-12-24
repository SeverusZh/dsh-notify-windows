import { createRequire, syncBuiltinESMExports } from "node:module";
import { EventEmitter } from "node:events";

const require = createRequire(import.meta.url);
const childProcess = require("node:child_process");
const fs = require("node:fs");

export const spawnCalls = [];
export const spawnSyncCalls = [];

let installed = false;
let spawnMode = "success";
let channelAvailable = true;

export function resetSpawnDouble() {
  spawnCalls.length = 0;
  spawnSyncCalls.length = 0;
  spawnMode = "success";
  channelAvailable = true;
}

export function setSpawnMode(mode) {
  spawnMode = mode;
}

export function setChannelAvailable(value) {
  channelAvailable = value;
}

const isNotifyCall = (command, args = []) => {
  const base = String(command).split(/[\\/]/).pop().toLowerCase();
  if (base === "powershell" || base === "powershell.exe") return true;
  return Array.isArray(args) && args.some((arg) => String(arg).toLowerCase().endsWith("notify.ps1"));
};

export function toastCalls() {
  return spawnCalls.filter((call) => isNotifyCall(call.command, call.args));
}

export function installNotifyDouble() {
  if (installed) return;
  installed = true;

  childProcess.spawn = (command, args = [], options = {}) => {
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

  childProcess.spawnSync = (command, args = [], options = {}) => {
    spawnSyncCalls.push({ command, args: [...args], options });
    return { pid: 0, status: 1, signal: null, stdout: "", stderr: "", output: [], error: undefined };
  };

  const originalExistsSync = fs.existsSync;
  fs.existsSync = (target) => {
    if (!channelAvailable) {
      const value = String(target).toLowerCase();
      if (value.endsWith("notify.ps1") || value.includes("windowspowershell")) return false;
    }
    return originalExistsSync(target);
  };

  syncBuiltinESMExports();
}
