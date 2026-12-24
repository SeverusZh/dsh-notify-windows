// dsh-notify-windows — DeepSeek Harness plugin: send a Windows toast notification
// whenever the agent needs the user's attention:
//   - turn/end          — a task completed, failed, or was cut off (with an
//                         optional excerpt of the agent's final reply);
//   - approval/asked    — a permission approval is waiting (only when the
//                         session's effective approval policy is "ask");
//   - tool/call         — the agent called the ask_user_question tool (directly
//                         or inside a run_code program) and is waiting.
//
// Click-to-open: when enabled (default) and a session is available, the toast
// becomes clickable and opens the DSH web GUI (preferring an already-open
// browser/App window) deep-linked to that conversation. Disable with
// openOnClick:false or omit the session to keep the legacy non-clickable toast.
//
// Goal rounds (/goal auto-continuation) are quiet by default: only the final
// round that completes or blocks the goal produces a toast.
//
// Wording is localizable: `locale` selects a built-in message pack (MESSAGES —
// "zh" by default, "en" and "ru" also ship) and `messages` overrides individual
// strings on top of it. The default pack keeps the original text, so an install
// that sets neither key behaves exactly as before.
//
// Zero runtime dependencies: notifications go through the toast sender
// script (./notify.ps1) executed by Windows PowerShell 5.1, whose .NET
// Framework runtime supports the WinRT toast API.
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const NOTIFY_SCRIPT = fileURLToPath(new URL("./notify.ps1", import.meta.url));
const VERSION = "0.8.3-beta.0";

// Convert a script path so powershell.exe can read it.
//   - On WSL: powershell.exe is a Windows process and can't read Linux paths
//     (e.g. /home/.../notify.ps1). wslpath -w rewrites it to a UNC path
//     (\\wsl.localhost\...) that Windows can access.
//   - On native Windows: wslpath does not exist, spawnSync fails with a
//     non-zero status, and we fall back to the original path unchanged, so
//     the native-Windows behaviour is preserved exactly.
const winPath = (p) => {
  const r = spawnSync("wslpath", ["-w", p], { encoding: "utf8" });
  return r.status === 0 && r.stdout ? r.stdout.trim() : p;
};

// NOTIFY_SCRIPT never changes, so the (synchronous) wslpath conversion is
// done once and cached instead of on every toast.
const NOTIFY_SCRIPT_WIN = winPath(NOTIFY_SCRIPT);

// Resolve powershell.exe without relying on PATH alone.
//   - WSL: the standard Windows location is always readable via /mnt/c, even
//     when DSH runs under systemd/cron/ssh with a minimal PATH that lacks the
//     Windows directories (spawn("powershell.exe") would then fail with ENOENT
//     and every notification would be lost).
//   - Native Windows: /mnt/c does not exist, so we fall back to PATH lookup
//     ("powershell.exe"), which is the standard behaviour.
const WSL_POWERSHELL = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
const resolvePowerShell = () => (existsSync(WSL_POWERSHELL) ? WSL_POWERSHELL : "powershell.exe");
const POWERSHELL = resolvePowerShell();

/**
 * Built-in toast message packs.
 *
 * The keys serve two purposes at once. The turn/end reason kinds (`completed`,
 * `error`, `max-tokens`, `aborted`, `interrupted`, `blocked`) are looked up
 * directly by `reason.kind`, so every pack must carry one entry per reason;
 * the remaining keys hold the surrounding toast and log wording.
 *
 * `zh` is the original wording and stays the default, so an existing install
 * sees no change after upgrading. `en` and `ru` are complete packs. Any pack
 * can be partially overridden per install through the `messages` config.
 * `{placeholder}` tokens are substituted by `format()`.
 */
export const MESSAGES = {
  zh: {
    // turn/end reason kinds
    completed: "任务已完成",
    error: "任务出错",
    "max-tokens": "输出达到 token 上限",
    aborted: "任务已取消",
    interrupted: "任务中断",
    blocked: "任务未开始",
    // turn/end wording
    turnEnded: "任务已结束",
    turnSuffix: "（第 {turn} 轮）",
    // approval/asked wording
    approvalTitle: " · 需要审批",
    approvalToolWithReason: "工具 {tool}：{reason}",
    approvalTool: "工具 {tool}",
    approvalGeneric: "有一项操作等待你的批准",
    // ask_user_question wording
    askTitle: " · 需要回答",
    askFallback: "Agent 正在等待你的确认",
    // activation toast
    activated: "任务完成提醒已激活（v{version}）",
    // logger messages (the "dsh-notify:" tag stays untranslated, so logs
    // remain greppable across locales)
    warnSpawnFailed: "启动通知进程失败",
    warnToastFailed: "通知进程未成功显示 toast",
    warnExitCode: "（退出码 {code}）",
    warnChannelUnavailable: "通知通道不可用（powershell.exe 或 notify.ps1 缺失），桌面通知将不会发送",
  },
  en: {
    completed: "Task completed",
    error: "Task errored",
    "max-tokens": "Output reached the token cap",
    aborted: "Task cancelled",
    interrupted: "Task interrupted",
    blocked: "Task not started",
    turnEnded: "Task ended",
    turnSuffix: " (turn {turn})",
    approvalTitle: " · Needs approval",
    approvalToolWithReason: "tool {tool}: {reason}",
    approvalTool: "tool {tool}",
    approvalGeneric: "An operation is waiting for your approval",
    askTitle: " · Needs your answer",
    askFallback: "The agent is waiting for your confirmation",
    activated: "Task-completion reminders activated (v{version})",
    warnSpawnFailed: "failed to start the notification process",
    warnToastFailed: "the notification process did not show a toast",
    warnExitCode: " (exit code {code})",
    warnChannelUnavailable: "notification channel unavailable (powershell.exe or notify.ps1 missing); desktop toasts will not be sent",
  },
  ru: {
    completed: "Задача завершена",
    error: "Ошибка в задаче",
    "max-tokens": "Достигнут лимит токенов",
    aborted: "Задача отменена",
    interrupted: "Задача прервана",
    blocked: "Задача не начата",
    turnEnded: "Задача завершена",
    turnSuffix: " (раунд {turn})",
    approvalTitle: " · Требуется одобрение",
    approvalToolWithReason: "Инструмент {tool}: {reason}",
    approvalTool: "Инструмент {tool}",
    approvalGeneric: "Одна операция ожидает вашего одобрения",
    askTitle: " · Требуется ответ",
    askFallback: "Агент ждёт вашего подтверждения",
    activated: "Напоминания о задачах активированы (v{version})",
    warnSpawnFailed: "не удалось запустить процесс уведомления",
    warnToastFailed: "не удалось показать тост",
    warnExitCode: " (код выхода {code})",
    warnChannelUnavailable: "канал уведомлений недоступен (нет powershell.exe или notify.ps1); тосты отправляться не будут",
  },
};

/**
 * Substitute `{name}` tokens with `params.name`. An unknown token is left
 * verbatim rather than blanked, so a typo in an override stays visible in the
 * toast instead of silently dropping text.
 */
function format(template, params) {
  if (typeof template !== "string") return "";
  return template.replace(/\{(\w+)\}/g, (match, key) =>
    Object.prototype.hasOwnProperty.call(params, key) ? String(params[key]) : match,
  );
}

/**
 * Resolve the effective message pack: the selected locale (an unknown locale
 * falls back to the default pack rather than leaving the toast empty), then
 * the install's own `messages` overrides on top.
 *
 * A non-string override is ignored: it could only ever produce "[object
 * Object]" in a toast, and silently dropping it is better than leaking it.
 */
export function resolveMessages(config = {}) {
  // An unknown locale falls back to the default pack. `Object.hasOwn` (not a
  // bare index) is required: a locale naming an Object.prototype member
  // ("constructor", "toString", "__proto__", …) would otherwise resolve to a
  // function, spread into an empty pack, and render a literal "undefined" body.
  const base = Object.hasOwn(MESSAGES, config.locale) ? MESSAGES[config.locale] : MESSAGES.zh;
  const resolved = { ...base };
  const overrides = config.messages;
  if (overrides && typeof overrides === "object") {
    for (const [key, value] of Object.entries(overrides)) {
      if (typeof value === "string") resolved[key] = value;
    }
  }
  return resolved;
}

export const name = "dsh-notify-windows";

function truncate(text, max) {
  if (typeof text !== "string") return "";
  return text.length > max ? text.slice(0, max) + "…" : text;
}

/** First question text of an ask_user_question tool call, if parseable. */
function extractAskQuestion(argumentsJson) {
  try {
    const parsed = JSON.parse(argumentsJson);
    const first = Array.isArray(parsed?.questions) ? parsed.questions[0] : undefined;
    return typeof first?.question === "string" ? first.question : undefined;
  } catch {
    return undefined;
  }
}

/**
 * This deployment invokes every tool through run_code programs, so a real
 * question never appears as a model-level ask_user_question tool call.
 * Detect the nested call inside a run_code program's code and pull out the
 * first question text.
 */
function extractQuestionFromCode(argumentsJson) {
  try {
    const parsed = JSON.parse(argumentsJson);
    const code = typeof parsed?.code === "string" ? parsed.code : "";
    const callIndex = code.search(/tools\.ask_user_question\s*\(/);
    if (callIndex < 0) return undefined;
    const region = code.slice(callIndex, callIndex + 8000);
    const matches = [...region.matchAll(/question\s*:\s*["']([^"']{2,200})["']/g)];
    return matches.length > 0 ? matches[0][1] : undefined;
  } catch {
    return undefined;
  }
}

/** First non-empty text block of a message, trimmed. */
function textOfMessage(message) {
  const blocks = message?.content;
  if (!Array.isArray(blocks)) return undefined;
  for (const block of blocks) {
    if (block?.type === "text" && typeof block.text === "string" && block.text.trim().length > 0) return block.text.trim();
  }
  return undefined;
}

/**
 * Read a session's event log across DSH generations.
 *
 * DSH stopped exposing the public `session.events` property in 0.1.2-alpha.4
 * (0.1.2-alpha.3 and earlier still had `get events()`); from there on history
 * is read on demand through `snapshotEvents()`, which returns
 * `readonly SessionEvent[]`. Prefer the legacy property so those older DSH
 * builds stay supported, then fall back to the new accessor.
 *
 * A host-side read failure must degrade to "no history" rather than throw:
 * losing the excerpt or the goal-round check is acceptable, but breaking the
 * notification path is not. The degradation is reported through
 * `onUnavailable` so it never disappears without a trace again.
 *
 * DSH 0.1.6+ deprecation deferral: `Session.snapshotEvents()` (with `eventAt()`
 * and `ownEvents()`) is marked `@deprecated` from 0.1.6-alpha.1 and restated in
 * the 0.1.7-rc.1 release notes — "new production calls are prohibited", while
 * "existing logic may remain unmigrated for now". This reader is existing
 * logic and keeps the deprecated accessor deliberately: the notification
 * excerpt / `/goal` round check only need the current turn's tail, and DSH
 * still retains the complete event sequence in memory, so no rewrite is
 * required to keep working on 0.1.7-rc.1. Revisit only when DSH ships the
 * async paged-read replacement. See the official Agent Note
 * `.agents/notes/implemented/architecture/2026-09-09-deprecate-synchronous-session-event-reads.md`.
 */
export function sessionEvents(session, onUnavailable) {
  // Reporting must never break the notification path either: a throwing
  // `onUnavailable` would otherwise escape into the turn/end handler.
  const report = (reason) => {
    try {
      onUnavailable?.(reason, session);
    } catch {
      // diagnostics must never break the notify path
    }
  };
  const legacy = session?.events;
  if (Array.isArray(legacy)) return legacy;
  try {
    const snapshot = session?.snapshotEvents?.();
    if (Array.isArray(snapshot)) return snapshot;
  } catch (error) {
    report("snapshotEvents() threw: " + String(error?.message ?? error));
    return [];
  }
  report("session exposes neither events nor snapshotEvents()");
  return [];
}

/**
 * Scan the session log from the turn/end event back to its turn/start and
 * collect what the notification needs: the driving user message's source,
 * every goal/change operation in the window, and the last assistant reply
 * text (for the excerpt).
 */
function turnWindow(session, turnEnd, onUnavailable) {
  const events = sessionEvents(session, onUnavailable);
  const turn = turnEnd?.data?.turn;
  let endIndex = events.length - 1;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i]?.seq === turnEnd?.seq) { endIndex = i; break; }
  }
  let userSource;
  const goalOps = [];
  let lastAssistantText;
  for (let i = endIndex; i >= 0; i -= 1) {
    const event = events[i];
    if (!event) continue;
    if (event.type === "turn/start" && event.data?.turn === turn) break;
    // Every user/message in the window overwrites: walking backwards, the
    // final value is the FIRST message of the turn — the driving input.
    if (event.type === "user/message" && event.data?.source) userSource = event.data.source;
    if (event.type === "goal/change" && event.data?.operation) goalOps.push(event.data.operation);
    if (event.type === "assistant/message" && event.data?.turn === turn && lastAssistantText === undefined) {
      const text = textOfMessage(event.data.message);
      if (text) lastAssistantText = text;
    }
  }
  return { userSource, goalOps, lastAssistantText };
}

export const apply = (ctx, config = {}) => {
  const cfg = {
    enabled: true,
    reasons: ["completed", "error", "max-tokens"],
    locale: "zh", // built-in pack: "zh" (default) | "en" | "ru"
    messages: {}, // per-key overrides applied on top of the locale pack
    includeSubagents: false,
    notifyOnStart: false,
    notifyOnApproval: true,
    notifyOnAskUser: true,
    notifyOnGoalRounds: false,
    excerpt: true,
    excerptMaxChars: 80,
    appName: "DeepSeek Harness",
    aumid: "DeepSeekHarness.Notify",
    log: true,
    debug: false,
    // Click-to-open feature (v0.7.0):
    openOnClick: true, // when false: never make toasts clickable (never pass -Url)
    preferExisting: true, // true -> -LaunchProtocol 1 (launcher, prefer existing window); false -> 0 (plain open)
    webUrl: "", // manual override of the web GUI base; empty = auto-discover
    ...config,
  };
  const reasons = new Set(cfg.reasons);
  const t = resolveMessages(cfg);
  const logPath = join(tmpdir(), "dsh-notify", "notify.log");

  const log = (entry) => {
    if (!cfg.log) return;
    try {
      mkdirSync(join(tmpdir(), "dsh-notify"), { recursive: true });
      appendFileSync(logPath, JSON.stringify({ time: Date.now(), ...entry }) + "\n");
    } catch {
      // diagnostics must never break the agent loop
    }
  };

  /** Report a history-read degradation instead of silently losing the excerpt. */
  const historyUnavailable = (reason, session) =>
    log({ event: "history-unavailable", reason, sessionId: session?.id });

  // Authoritative base URL discovery (verified against rc.8).
  // Always loopback: ctx.webServer.host may be 0.0.0.0, which is not a valid
  // browser target. Use the actual bound port (correct even when config port=0).
  const webBaseUrl = () => {
    if (cfg.webUrl) return cfg.webUrl.replace(/\/+$/, "");
    try {
      const port = ctx.get?.("webServer")?.port; // actual bound port
      if (Number.isInteger(port) && port > 0) return "http://127.0.0.1:" + port;
    } catch {
      // fall through to documented default
    }
    return "http://127.0.0.1:3080"; // documented default (dsh-web-app patch.yml)
  };

  // Per-session deep link. rc.8 ignores the ?session= query but it is harmless
  // and future-proof for frontends that want to jump straight to a conversation.
  const conversationUrl = (sessionId) => {
    const base = webBaseUrl();
    if (!sessionId) return base + "/";
    return base + "/?session=" + encodeURIComponent(sessionId);
  };

  const sendToast = (title, body, opts = {}) => {
    const args = [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      NOTIFY_SCRIPT_WIN,
      "-Title",
      title,
      "-Body",
      body,
      "-Aumid",
      cfg.aumid,
      "-AppName",
      cfg.appName,
    ];
    const sessionId = opts?.sessionId;
    if (cfg.openOnClick && sessionId) {
      const url = conversationUrl(sessionId);
      args.push("-Url", url, "-LaunchProtocol", cfg.preferExisting ? 1 : 0);
    }
    // Capture output: PowerShell 5.1 exits 0 even when -File cannot load the
    // script (e.g. a Linux path that was never converted), so the exit code
    // alone cannot tell success from failure. notify.ps1 prints "toast shown"
    // only after the WinRT Show() call returns, which is our success marker.
    const child = spawn(POWERSHELL, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk) => { stdout += chunk; });
    child.stderr?.on("data", (chunk) => { stderr += chunk; });
    child.on("error", (error) => {
      log({ event: "error", message: String(error?.message ?? error) });
      ctx.logger?.warn?.("dsh-notify: " + t.warnSpawnFailed, error);
    });
    child.on("exit", (code) => {
      const shown = /toast shown/.test(stdout);
      if (code !== 0 || !shown) {
        log({
          event: "error",
          code,
          shown,
          stdout: stdout.slice(0, 500),
          stderr: stderr.slice(0, 500),
        });
        ctx.logger?.warn?.("dsh-notify: " + t.warnToastFailed + (code !== null ? format(t.warnExitCode, { code }) : ""));
      }
    });
  };

  const titleFor = (session) => {
    try {
      return ctx.sessionTitle?.get?.(session)?.title;
    } catch {
      return undefined;
    }
  };

  /**
   * True for subagent sessions when subagents are excluded.
   *
   * DSH stamps `delegationDepth` on the session header: main sessions carry 0
   * (and, after a restart, the RESTORED header always includes it because the
   * persistence layer writes `delegationDepth ?? 0`), while subagent sessions
   * carry >= 1. Testing `!== undefined` therefore misclassifies every restored
   * main session as a subagent and silently kills all notifications after a
   * dsh web restart. Only depths >= 1 are real subagents.
   */
  const isFilteredSession = (session) => {
    if (cfg.includeSubagents) return false;
    return session?.header?.origin === "subagent" || (session?.header?.delegationDepth ?? 0) > 0;
  };

  /** Last approval/policy event of the session, or undefined (defaults to ask). */
  const effectivePolicy = (session) => {
    const events = sessionEvents(session, historyUnavailable);
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index];
      if (event?.type === "approval/policy") return event.data?.policy;
    }
    return undefined;
  };

  ctx.on("session/event", (session, event) => {
    if (!cfg.enabled) return;
    if (cfg.debug) {
      log({ event: "debug", type: event.type, name: event.data?.name ?? null, sessionId: session?.id });
    }
    if (isFilteredSession(session)) return;

    if (event.type === "turn/end") {
      const reason = event.data?.reason;
      if (typeof reason?.kind !== "string" || !reasons.has(reason.kind)) return;
      const window = turnWindow(session, event, historyUnavailable);

      // /goal 自动推进回合默认静默：仅在目标完成/阻塞的最终回合提醒。
      if (!cfg.notifyOnGoalRounds) {
        const isGoalRound = window.userSource?.kind === "goal" && window.userSource.round > 0;
        const terminal = window.goalOps.some((op) => op === "complete" || op === "block");
        if (isGoalRound && !terminal) return;
      }

      const title = titleFor(session) || cfg.appName;
      let body = t[reason.kind] ?? t.turnEnded;
      if (Number.isInteger(event.data.turn)) body += format(t.turnSuffix, { turn: event.data.turn });
      if (cfg.excerpt && window.lastAssistantText) {
        body += "\n" + truncate(window.lastAssistantText, cfg.excerptMaxChars);
      }
      sendToast(title, body, { sessionId: session?.id });
      const url = cfg.openOnClick && session?.id ? conversationUrl(session?.id) : undefined;
      log({
        event: "notify",
        sessionId: session?.id,
        reason: reason.kind,
        turn: event.data?.turn,
        title,
        body,
        ...(url ? { url } : {}),
      });
      return;
    }

    if (event.type === "approval/asked" && cfg.notifyOnApproval) {
      // Never notify when the session policy auto-rejects: nothing waits for
      // the user, so a toast would be noise.
      if (effectivePolicy(session) === "never") return;
      const data = event.data ?? {};
      const body = typeof data.toolName === "string"
        ? (typeof data.reason === "string" && data.reason.length > 0
          ? format(t.approvalToolWithReason, { tool: data.toolName, reason: truncate(data.reason, 100) })
          : format(t.approvalTool, { tool: data.toolName }))
        : t.approvalGeneric;
      const title = cfg.appName + t.approvalTitle;
      sendToast(title, body, { sessionId: session?.id });
      const url = cfg.openOnClick && session?.id ? conversationUrl(session?.id) : undefined;
      log({
        event: "approval",
        sessionId: session?.id,
        id: data.id,
        toolName: data.toolName,
        reason: data.reason,
        title,
        body,
        ...(url ? { url } : {}),
      });
      return;
    }

    if (event.type === "tool/call" && cfg.notifyOnAskUser) {
      const data = event.data ?? {};
      let question;
      if (data.name === "ask_user_question") {
        question = extractAskQuestion(data.arguments);
      } else if (data.name === "run_code" && typeof data.arguments === "string" && data.arguments.includes("ask_user_question")) {
        question = extractQuestionFromCode(data.arguments);
      }
      if (question !== undefined || data.name === "ask_user_question") {
        const body = question ? truncate(question, 100) : t.askFallback;
        const title = cfg.appName + t.askTitle;
        sendToast(title, body, { sessionId: session?.id });
        const url = cfg.openOnClick && session?.id ? conversationUrl(session?.id) : undefined;
        log({
          event: "ask-user",
          sessionId: session?.id,
          question: question ?? null,
          title,
          body,
          ...(url ? { url } : {}),
        });
      }
      return;
    }
  });

  // Startup self-check: if the notification channel is broken (powershell.exe
  // unreachable or notify.ps1 missing), say so immediately instead of letting
  // every toast fail silently later.
  const channelOk = existsSync(NOTIFY_SCRIPT) && (POWERSHELL === "powershell.exe" || existsSync(POWERSHELL));
  log({
    event: "start",
    version: VERSION,
    enabled: cfg.enabled,
    reasons: [...reasons],
    powershell: POWERSHELL,
    notifyScript: NOTIFY_SCRIPT_WIN,
    channelOk,
    sessionId: null,
  });
  if (cfg.enabled && !channelOk) {
    ctx.logger?.warn?.("dsh-notify: " + t.warnChannelUnavailable);
  }
  if (cfg.enabled && cfg.notifyOnStart) {
    // Activation toast has no session: leave non-clickable (legacy behavior).
    sendToast(cfg.appName, format(t.activated, { version: VERSION }));
  }
}
