import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

import { readVersionSources, resolveReleaseChannel } from "./release-channel.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BETA_SAMPLE = "0.8.4-beta.1";
const STABLE_SAMPLE = "0.8.4";
const INVALID_SAMPLES = [
  { kind: "alpha", version: "0.8.4-alpha.0" },
  { kind: "rc", version: "0.8.4-rc.1" },
];

function shellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function run(command, args, { cwd, env, timeout = 120000, shell = false } = {}) {
  const result = spawnSync(command, args, {
    cwd,
    env,
    encoding: "utf8",
    timeout,
    maxBuffer: 64 * 1024 * 1024,
    shell,
  });
  return {
    status: result.status,
    signal: result.signal,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error,
  };
}

function runNpm(args, options = {}) {
  const npmExec = process.env.npm_execpath;
  if (npmExec && /\.[cm]?js$/.test(npmExec)) {
    return run(process.execPath, [npmExec, ...args], options);
  }
  return run(process.platform === "win32" ? "npm.cmd" : "npm", args, {
    ...options,
    shell: process.platform === "win32",
  });
}

function mustSucceed(result, label) {
  if (result.error || result.status !== 0) {
    throw new Error(
      `${label} failed (status=${result.status}, signal=${result.signal}): ${(result.stderr || result.stdout || String(result.error ?? "")).slice(-3000)}`,
    );
  }
  return result;
}

function setVersionSources(copyDir, version) {
  const packageFile = path.join(copyDir, "package.json");
  const pkg = JSON.parse(fs.readFileSync(packageFile, "utf8"));
  pkg.version = version;
  fs.writeFileSync(packageFile, `${JSON.stringify(pkg, null, 2)}\n`);

  const lockFile = path.join(copyDir, "package-lock.json");
  const lock = JSON.parse(fs.readFileSync(lockFile, "utf8"));
  lock.version = version;
  if (!lock.packages || !lock.packages[""]) throw new Error("package-lock.json missing root package entry");
  lock.packages[""].version = version;
  fs.writeFileSync(lockFile, `${JSON.stringify(lock, null, 2)}\n`);

  const libFile = path.join(copyDir, "lib/index.js");
  const source = fs.readFileSync(libFile, "utf8");
  const matches = [...source.matchAll(/\bconst VERSION = "[^"]+";/g)];
  if (matches.length !== 1) throw new Error(`expected one VERSION constant in lib/index.js, found ${matches.length}`);
  fs.writeFileSync(libFile, source.replace(/\bconst VERSION = "[^"]+";/, `const VERSION = "${version}";`));

  const sources = readVersionSources(copyDir);
  if (sources.manifest !== version || sources.lock !== version || sources.lockRoot !== version || sources.runtime !== version) {
    throw new Error(`version sources not synchronized for ${version}: ${JSON.stringify(sources)}`);
  }
}

function copyRepo(dest) {
  fs.cpSync(repoRoot, dest, {
    recursive: true,
    dereference: false,
    filter(src) {
      const relative = path.relative(repoRoot, src);
      if (relative === "") return true;
      const first = relative.split(path.sep)[0];
      if (first === ".git" || first === "node_modules") return false;
      if (relative.endsWith(".tgz")) return false;
      return true;
    },
  });
}

function extractStepRun(workflowText, stepName) {
  const marker = `      - name: ${stepName}\n`;
  const start = workflowText.indexOf(marker);
  if (start < 0) throw new Error(`workflow step not found: ${stepName}`);
  const nextStep = workflowText.indexOf("\n      - name:", start + marker.length);
  const segmentEnd = nextStep >= 0 ? nextStep : workflowText.length;
  const runMarker = "        run: |\n";
  const runStart = workflowText.indexOf(runMarker, start);
  if (runStart < 0 || runStart > segmentEnd) throw new Error(`workflow step has no run block: ${stepName}`);
  const lines = [];
  let index = runStart + runMarker.length;
  while (index < segmentEnd) {
    const newline = workflowText.indexOf("\n", index);
    const end = newline >= 0 && newline < segmentEnd ? newline : segmentEnd;
    const line = workflowText.slice(index, end);
    if (line.startsWith("          ")) lines.push(line.slice(10));
    else if (line.trim() === "") lines.push("");
    else break;
    index = end + 1;
  }
  return lines.join("\n");
}

function writeFakeWorkflowTools(toolsDir, stateDir) {
  fs.mkdirSync(toolsDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  const paths = {
    npmLog: path.join(stateDir, "npm-calls.log"),
    ghLog: path.join(stateDir, "gh-calls.log"),
    published: path.join(stateDir, "published.txt"),
    released: path.join(stateDir, "released.txt"),
  };
  for (const file of Object.values(paths)) fs.writeFileSync(file, "");
  fs.writeFileSync(
    path.join(toolsDir, "npm"),
    `#!/bin/sh
printf '%s\\n' "$*" >> ${shellQuote(paths.npmLog)}
if [ "$1" = "view" ]; then
  if [ -f ${shellQuote(paths.published)} ] && grep -Fxq "$2" ${shellQuote(paths.published)}; then
    exit 0
  fi
  exit 1
fi
if [ "$1" = "publish" ]; then
  VERSION=$(node -p "require('./package.json').version")
  printf 'dsh-notify-windows@%s\\n' "$VERSION" >> ${shellQuote(paths.published)}
  exit 0
fi
exit 0
`,
    { mode: 0o755 },
  );
  fs.writeFileSync(
    path.join(toolsDir, "gh"),
    `#!/bin/sh
printf '%s\\n' "$*" >> ${shellQuote(paths.ghLog)}
if [ "$1" = "release" ] && [ "$2" = "view" ]; then
  if [ -f ${shellQuote(paths.released)} ] && grep -Fxq "$3" ${shellQuote(paths.released)}; then
    exit 0
  fi
  exit 1
fi
if [ "$1" = "release" ] && [ "$2" = "create" ]; then
  printf '%s\\n' "$3" >> ${shellQuote(paths.released)}
  exit 0
fi
exit 0
`,
    { mode: 0o755 },
  );
  return paths;
}

function linesMatching(file, pattern) {
  return fs.readFileSync(file, "utf8").split("\n").filter((line) => pattern.test(line));
}

function simulateWorkflow(copyDir, version, toolPaths, workflowText, baseEnv) {
  const step = {
    verify: extractStepRun(workflowText, "Verify tag matches package version"),
    resolve: extractStepRun(workflowText, "Resolve release channel"),
    publish: extractStepRun(workflowText, "Publish to npm"),
    release: extractStepRun(workflowText, "Create GitHub Release"),
  };
  const tag = `v${version}`;
  const toolEnv = {
    ...baseEnv,
    GITHUB_REF_NAME: tag,
    PATH: `${toolPaths.binDir}${path.delimiter}${baseEnv.PATH}`,
  };
  const execute = (script, env) => run("bash", ["-e", "-c", script], {
    cwd: copyDir,
    env,
    timeout: 60000,
  });

  mustSucceed(execute(step.verify, toolEnv), "workflow tag verification");
  const wrongTag = execute(step.verify, { ...toolEnv, GITHUB_REF_NAME: `v${version}-wrong` });
  if (wrongTag.status === 0) throw new Error("workflow tag verification accepted a mismatched tag");
  const wrongResolve = execute(step.resolve, {
    ...toolEnv,
    GITHUB_REF_NAME: `v${version}-wrong`,
    GITHUB_OUTPUT: toolPaths.wrongOutput,
  });
  if (wrongResolve.status === 0) throw new Error("release channel accepted a mismatched tag");

  const runOnce = () => {
    fs.writeFileSync(toolPaths.output, "");
    mustSucceed(execute(step.resolve, { ...toolEnv, GITHUB_OUTPUT: toolPaths.output }), "resolve release channel");
    const output = fs.readFileSync(toolPaths.output, "utf8");
    const channel = /^channel=(.*)$/m.exec(output)?.[1];
    const prerelease = /^prerelease=(.*)$/m.exec(output)?.[1];
    if (!channel || !prerelease) throw new Error(`release channel step produced invalid output: ${output}`);
    mustSucceed(
      execute(step.publish, {
        ...toolEnv,
        NODE_AUTH_TOKEN: "fake",
        RELEASE_CHANNEL: channel,
      }),
      "simulated npm publish step",
    );
    mustSucceed(
      execute(step.release, {
        ...toolEnv,
        GH_TOKEN: "fake",
        RELEASE_PRERELEASE: prerelease,
      }),
      "simulated GitHub release step",
    );
    return { channel, prerelease };
  };

  const first = runOnce();
  const expected = version.includes("-beta.") ? { channel: "beta", prerelease: "true" } : { channel: "latest", prerelease: "false" };
  if (first.channel !== expected.channel || first.prerelease !== expected.prerelease) {
    throw new Error(`unexpected release channel ${JSON.stringify(first)} for ${version}`);
  }
  const publishedAfterFirst = linesMatching(toolPaths.npmLog, /\bpublish\b/);
  const createdAfterFirst = linesMatching(toolPaths.ghLog, /\brelease create\b/);
  const publishLine = publishedAfterFirst[0] ?? "";
  const createLine = createdAfterFirst[0] ?? "";
  if (expected.channel === "beta") {
    if (!/--tag beta\b/.test(publishLine) || /--tag latest\b/.test(publishLine)) {
      throw new Error(`beta publish flags wrong: ${publishLine}`);
    }
    if (!/--prerelease\b/.test(createLine)) throw new Error(`beta GitHub release missing --prerelease: ${createLine}`);
  } else {
    if (/--tag\b/.test(publishLine)) throw new Error(`stable publish unexpectedly sets tag: ${publishLine}`);
    if (/--prerelease\b/.test(createLine)) throw new Error(`stable GitHub release unexpectedly prerelease: ${createLine}`);
  }
  if (publishedAfterFirst.length !== 1 || createdAfterFirst.length !== 1) {
    throw new Error(`first workflow run did not publish/release exactly once`);
  }
  if (fs.readFileSync(toolPaths.published, "utf8").trim() !== `dsh-notify-windows@${version}`) {
    throw new Error("fake npm state did not record published version");
  }
  if (fs.readFileSync(toolPaths.released, "utf8").trim() !== tag) {
    throw new Error("fake gh state did not record release tag");
  }

  runOnce();
  if (linesMatching(toolPaths.npmLog, /\bpublish\b/).length !== 1) throw new Error("full reentry published again");
  if (linesMatching(toolPaths.ghLog, /\brelease create\b/).length !== 1) throw new Error("full reentry recreated release");
  if (linesMatching(toolPaths.npmLog, /\bview\b/).length !== 2) throw new Error("reentry did not consult npm view exactly twice");

  fs.writeFileSync(toolPaths.released, "");
  runOnce();
  if (linesMatching(toolPaths.npmLog, /\bpublish\b/).length !== 1) throw new Error("partial reentry published again");
  if (linesMatching(toolPaths.ghLog, /\brelease create\b/).length !== 2) throw new Error("partial reentry did not recreate missing release");
  const recreatedLine = linesMatching(toolPaths.ghLog, /\brelease create\b/)[1] ?? "";
  if (expected.channel === "beta" && !/--prerelease\b/.test(recreatedLine)) {
    throw new Error(`partial beta reentry lost --prerelease: ${recreatedLine}`);
  }
  if (expected.channel === "latest" && /--prerelease\b/.test(recreatedLine)) {
    throw new Error(`partial stable reentry unexpectedly prerelease: ${recreatedLine}`);
  }
  return {
    channel: first.channel,
    prerelease: first.prerelease,
    npmPublishLine: publishLine,
    ghCreateLine: createLine,
    fullReentrySkipped: true,
    partialReentrySkippedPublish: true,
    partialReentryRecreatedRelease: true,
  };
}

function verifySampleCopy(kind, version, tempRoot, baseEnv) {
  const workDir = path.join(tempRoot, `sample-${kind}`);
  const copyDir = path.join(workDir, "repo");
  const tmpDir = path.join(workDir, "tmp");
  const packDir = path.join(workDir, "pack");
  for (const dir of [tmpDir, packDir]) fs.mkdirSync(dir, { recursive: true });
  copyRepo(copyDir);
  setVersionSources(copyDir, version);
  const resolved = resolveReleaseChannel(copyDir, { tag: `v${version}` });
  if (resolved.manifest !== version) throw new Error(`resolver manifest mismatch for ${version}`);

  const env = {
    ...baseEnv,
    TMPDIR: tmpDir,
    TEMP: tmpDir,
    TMP: tmpDir,
    npm_config_update_notifier: "false",
  };
  const offline = runNpm(["ci", "--offline", "--ignore-scripts", "--no-audit", "--no-fund"], {
    cwd: copyDir,
    env,
    timeout: 180000,
  });
  let installMode = "offline";
  if (offline.status !== 0) {
    installMode = "prefer-offline";
    process.stderr.write(`[release] ${kind} npm ci --offline failed; falling back to --prefer-offline (may access network)\n`);
    mustSucceed(
      runNpm(["ci", "--prefer-offline", "--ignore-scripts", "--no-audit", "--no-fund"], {
        cwd: copyDir,
        env,
        timeout: 240000,
      }),
      `${kind} npm ci`,
    );
  }
  const testRun = mustSucceed(runNpm(["test"], { cwd: copyDir, env, timeout: 240000 }), `${kind} npm test`);
  if (!/tests \d+/.test(`${testRun.stdout}\n${testRun.stderr}`) && !/# tests \d+/.test(`${testRun.stdout}\n${testRun.stderr}`)) {
    throw new Error(`${kind} npm test produced no test summary`);
  }

  const pack = mustSucceed(runNpm(["pack", "--pack-destination", packDir], { cwd: copyDir, env, timeout: 120000 }), `${kind} npm pack`);
  const tgzs = fs.readdirSync(packDir).filter((name) => name.endsWith(".tgz"));
  const expectedTgz = `dsh-notify-windows-${version}.tgz`;
  if (tgzs.length !== 1 || tgzs[0] !== expectedTgz) {
    throw new Error(`${kind} pack output mismatch: ${tgzs.join(", ")} (expected ${expectedTgz}); ${pack.stdout}`);
  }
  const tgzPath = path.join(packDir, tgzs[0]);
  const tarList = mustSucceed(run("tar", ["-tzf", tgzPath], { cwd: copyDir, env }), `${kind} tar list`).stdout;
  const entries = tarList.split("\n").filter(Boolean).sort();
  for (const required of ["package/package.json", "package/lib/index.js", "package/cordis.patch.yml", "package/CHANGELOG.md"]) {
    if (!entries.includes(required)) throw new Error(`${kind} tarball missing ${required}`);
  }
  for (const entry of entries) {
    if (entry.startsWith("package/test/") || entry.startsWith("package/scripts/") || entry.includes("package-lock.json")) {
      throw new Error(`${kind} tarball contains forbidden entry ${entry}`);
    }
  }
  const packedManifest = JSON.parse(
    mustSucceed(run("tar", ["-xOf", tgzPath, "package/package.json"], { cwd: copyDir, env }), `${kind} manifest`).stdout,
  );
  if (packedManifest.version !== version) throw new Error(`${kind} packed manifest version ${packedManifest.version} != ${version}`);
  fs.copyFileSync(tgzPath, path.join(copyDir, expectedTgz));

  const stateDir = path.join(workDir, "workflow-state");
  const toolsDir = path.join(workDir, "fake-tools");
  const toolPaths = writeFakeWorkflowTools(toolsDir, stateDir);
  toolPaths.binDir = toolsDir;
  toolPaths.output = path.join(stateDir, "github-output.txt");
  toolPaths.wrongOutput = path.join(stateDir, "github-output-wrong.txt");
  const workflowText = fs.readFileSync(path.join(copyDir, ".github/workflows/release.yml"), "utf8");
  const workflowResult = simulateWorkflow(copyDir, version, toolPaths, workflowText, env);

  return {
    kind,
    version,
    installMode,
    fullTestPassed: true,
    packedTarball: expectedTgz,
    tarballEntries: entries,
    versionSourcesConsistent: true,
    tagVerified: true,
    ...workflowResult,
  };
}

function verifyInvalidPrerelease(tempRoot, baseEnv, kind, version) {
  const workDir = path.join(tempRoot, `sample-invalid-${kind}`);
  const copyDir = path.join(workDir, "repo");
  fs.mkdirSync(workDir, { recursive: true });
  copyRepo(copyDir);
  setVersionSources(copyDir, version);
  const stateDir = path.join(workDir, "workflow-state");
  const toolsDir = path.join(workDir, "fake-tools");
  const toolPaths = writeFakeWorkflowTools(toolsDir, stateDir);
  toolPaths.binDir = toolsDir;
  toolPaths.output = path.join(stateDir, "github-output.txt");
  toolPaths.wrongOutput = path.join(stateDir, "github-output-wrong.txt");
  const workflowText = fs.readFileSync(path.join(copyDir, ".github/workflows/release.yml"), "utf8");
  const toolEnv = {
    ...baseEnv,
    PATH: `${toolPaths.binDir}${path.delimiter}${baseEnv.PATH}`,
  };
  mustSucceed(
    run("bash", ["-e", "-c", "npm --version >/dev/null && gh --version >/dev/null"], {
      cwd: copyDir,
      env: toolEnv,
      timeout: 60000,
    }),
    "invalid prerelease fake tool probe",
  );
  if (fs.readFileSync(toolPaths.npmLog, "utf8") === "" || fs.readFileSync(toolPaths.ghLog, "utf8") === "") {
    throw new Error("fake npm/gh are not reachable from the invalid prerelease workflow environment");
  }
  fs.writeFileSync(toolPaths.npmLog, "");
  fs.writeFileSync(toolPaths.ghLog, "");
  const tag = `v${version}`;
  const tagStep = extractStepRun(workflowText, "Verify tag matches package version");
  const resolveStep = extractStepRun(workflowText, "Resolve release channel");
  mustSucceed(run("bash", ["-e", "-c", tagStep], { cwd: copyDir, env: { ...toolEnv, GITHUB_REF_NAME: tag } }), "invalid tag check");
  const resolve = run("bash", ["-e", "-c", resolveStep], {
    cwd: copyDir,
    env: { ...toolEnv, GITHUB_REF_NAME: tag, GITHUB_OUTPUT: toolPaths.output },
  });
  if (resolve.status === 0) throw new Error("invalid prerelease passed release channel resolution");
  if (!/unsupported release version/.test(resolve.stderr)) throw new Error(`unexpected invalid version error: ${resolve.stderr}`);
  const npmCalls = fs.readFileSync(toolPaths.npmLog, "utf8");
  const ghCalls = fs.readFileSync(toolPaths.ghLog, "utf8");
  if (npmCalls !== "" || ghCalls !== "") {
    throw new Error(`invalid prerelease invoked npm or gh: npm=${JSON.stringify(npmCalls)} gh=${JSON.stringify(ghCalls)}`);
  }
  return { version, resolveRejected: true, npmPublishCalls: 0, ghReleaseCalls: 0, fakeToolsReachable: true };
}

const tempRootParent = path.resolve(process.env.DSH_RELEASE_TMP || os.tmpdir());
fs.mkdirSync(tempRootParent, { recursive: true });
const root = fs.mkdtempSync(path.join(tempRootParent, "dsh-notify-release-"));
const markerPath = path.join(root, ".dsh-notify-release-root.json");
const markerToken = randomUUID();
fs.writeFileSync(markerPath, `${JSON.stringify({ token: markerToken, pid: process.pid })}\n`, { mode: 0o600 });
const keepCopies = process.env.KEEP_RELEASE_COPIES === "1";

function cleanupRoot() {
  if (keepCopies) return;
  if (path.dirname(root) !== tempRootParent || !path.basename(root).startsWith("dsh-notify-release-")) {
    throw new Error("release verification root ownership path check failed");
  }
  const marker = JSON.parse(fs.readFileSync(markerPath, "utf8"));
  if (marker.token !== markerToken || marker.pid !== process.pid) {
    throw new Error("release verification root ownership marker mismatch");
  }
  fs.rmSync(root, { recursive: true, force: false });
}

try {
  const baseEnv = { ...process.env };
  for (const key of Object.keys(baseEnv)) {
    if (key === "NODE_OPTIONS" || key.startsWith("NODE_TEST_") || key.startsWith("DSH_NOTIFY_")) delete baseEnv[key];
  }
  const beta = verifySampleCopy("beta", BETA_SAMPLE, root, baseEnv);
  const stable = verifySampleCopy("stable", STABLE_SAMPLE, root, baseEnv);
  const invalidPrereleases = INVALID_SAMPLES.map(({ kind, version }) =>
    verifyInvalidPrerelease(root, baseEnv, kind, version));
  const summary = { samples: [beta, stable], invalidPrereleases, tempCopiesRemoved: !keepCopies, keptCopies: keepCopies ? root : null };
  cleanupRoot();
  console.log(JSON.stringify(summary, null, 2));
} catch (error) {
  try {
    cleanupRoot();
  } catch (cleanupError) {
    error.message += `; cleanup failed: ${cleanupError.message}`;
  }
  throw error;
}
