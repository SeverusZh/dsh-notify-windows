import fs from "node:fs";
import net from "node:net";
import { spawn } from "node:child_process";

export function canListen(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once("error", () => resolve(false));
    server.listen({ host: "127.0.0.1", port, exclusive: true }, () => {
      server.close(() => resolve(true));
    });
  });
}

export async function findFreePort(start = 21400, end = 21479, { preferredStart } = {}) {
  const min = Math.min(start, end);
  const max = Math.max(start, end);
  const count = max - min + 1;
  const preferred = Number.isInteger(preferredStart) && preferredStart >= min && preferredStart <= max
    ? preferredStart
    : min;
  for (let offset = 0; offset < count; offset += 1) {
    const port = min + ((preferred - min + offset) % count);
    if (await canListen(port)) return port;
  }
  throw new Error(`No free port in ${min}-${max}`);
}

export function parseNotifyLog(file) {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line));
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function redact(text) {
  return String(text).replace(/token=[A-Za-z0-9_-]+/g, "token=REDACTED");
}

function tail(text, limit = 2500) {
  const value = redact(text).trim();
  return value.length > limit ? value.slice(-limit) : value;
}

function waitForExit(child, timeoutMs) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off("exit", onExit);
      resolve({ code: code ?? child.exitCode, signal: signal ?? child.signalCode });
    };
    const onExit = (code, signal) => finish(code, signal);
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.off("exit", onExit);
      resolve(null);
    }, timeoutMs);
    child.once("exit", onExit);
  });
}

export async function terminateChild(child, { graceMs = 5000, forceMs = 2000 } = {}) {
  if (!child) return { code: null, signal: null, alreadyExited: true };
  if (child.exitCode !== null || child.signalCode !== null) {
    return { code: child.exitCode, signal: child.signalCode, alreadyExited: true };
  }
  if (child.pid === undefined) return { code: null, signal: null, alreadyExited: true, spawnFailed: true };
  try {
    child.kill("SIGTERM");
  } catch {
    // process may already be gone
  }
  let result = await waitForExit(child, graceMs);
  if (result) return result;
  try {
    child.kill("SIGKILL");
  } catch {
    // process may already be gone
  }
  result = await waitForExit(child, forceMs);
  if (!result) throw new Error(`web child process ${child.pid} did not exit after SIGKILL`);
  return result;
}

export async function waitPortReleased(port, { timeoutMs = 3000, pollMs = 100 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    if (await canListen(port)) return true;
    if (Date.now() >= deadline) return false;
    await delay(pollMs);
  }
}

export async function runWebBootCheck({
  command,
  args = [],
  env,
  cwd,
  port,
  logPath,
  expectedVersion,
  startTimeoutMs = 30000,
  pollMs = 250,
  graceMs = 5000,
  forceMs = 2000,
  portReleaseMs = 3000,
  spawnImpl = spawn,
} = {}) {
  if (!Number.isInteger(port) || port <= 0) throw new Error(`invalid web check port: ${port}`);
  const child = spawnImpl(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  const capture = (chunk) => {
    if (output.length < 200000) output += chunk;
  };
  child.stdout?.on("data", capture);
  child.stderr?.on("data", capture);
  let spawnError;
  child.once("error", (error) => {
    spawnError = error;
  });

  let start;
  let primaryError;
  let cleanupError;
  try {
    const deadline = Date.now() + startTimeoutMs;
    while (true) {
      if (spawnError) throw new Error(`web profile spawn failed: ${spawnError.message}`);
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`web profile exited early (code=${child.exitCode}, signal=${child.signalCode}): ${tail(output)}`);
      }
      try {
        const found = parseNotifyLog(logPath).find((line) => line.event === "start");
        if (found) {
          start = found;
          break;
        }
      } catch {
        // log file may be partially written between polls
      }
      if (Date.now() >= deadline) {
        throw new Error(`web profile did not activate plugin within ${startTimeoutMs}ms: ${tail(output)}`);
      }
      await delay(pollMs);
    }
    if (expectedVersion !== undefined && start.version !== expectedVersion) {
      throw new Error(`web activation version ${start.version} differs from expected ${expectedVersion}`);
    }
  } catch (error) {
    primaryError = error;
  } finally {
    try {
      if (!(spawnError && child.pid === undefined)) {
        await terminateChild(child, { graceMs, forceMs });
      }
    } catch (error) {
      cleanupError = error;
    }
    if (!(await waitPortReleased(port, { timeoutMs: portReleaseMs }))) {
      const portError = new Error(`port ${port} was not released after terminating web profile`);
      cleanupError = cleanupError
        ? new Error(`${cleanupError.message}; ${portError.message}`)
        : portError;
    }
  }

  if (primaryError) {
    if (cleanupError) throw new Error(`${primaryError.message}; cleanup failed: ${cleanupError.message}`);
    throw primaryError;
  }
  if (cleanupError) throw cleanupError;
  return { start, port };
}
