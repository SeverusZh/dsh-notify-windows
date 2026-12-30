import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { setupNotifyTestEnvironment } from "./support/notify-test-env.mjs";
import { getSandboxDir } from "./support/test-sandbox.mjs";
import {
  classifyReleaseVersion,
  readRuntimeVersion,
  readVersionSources,
  resolveReleaseChannel,
  validateReleaseSources,
} from "../scripts/release-channel.mjs";

setupNotifyTestEnvironment();

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workflow = fs.readFileSync(path.join(repoRoot, ".github/workflows/release.yml"), "utf8");
const releaseScript = fs.readFileSync(path.join(repoRoot, "scripts/release-channel.mjs"), "utf8");

function makeVersionFixture(version, overrides = {}) {
  const dir = fs.mkdtempSync(path.join(getSandboxDir(), "release-fixture-"));
  const manifest = overrides.manifest ?? version;
  const lock = overrides.lock ?? version;
  const lockRoot = overrides.lockRoot ?? version;
  const runtime = overrides.runtime ?? version;
  fs.mkdirSync(path.join(dir, "lib"), { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "fixture-plugin", version: manifest }, null, 2));
  fs.writeFileSync(
    path.join(dir, "package-lock.json"),
    JSON.stringify({ name: "fixture-plugin", version: lock, lockfileVersion: 3, packages: { "": { version: lockRoot } } }, null, 2),
  );
  fs.writeFileSync(path.join(dir, "lib/index.js"), `const VERSION = "${runtime}";\nexport { VERSION };\n`);
  return dir;
}

test("release: 固定样例区分稳定版与 beta.N 两类渠道", () => {
  assert.deepEqual(classifyReleaseVersion("1.2.3"), { channel: "latest", prerelease: false });
  assert.deepEqual(classifyReleaseVersion("1.2.3-beta.0"), { channel: "beta", prerelease: true });
  assert.deepEqual(classifyReleaseVersion("0.8.3-beta.1"), { channel: "beta", prerelease: true });
  assert.deepEqual(classifyReleaseVersion("0.8.4-beta.12"), { channel: "beta", prerelease: true });
  assert.deepEqual(classifyReleaseVersion("12.0.0"), { channel: "latest", prerelease: false });
});

test("release: 独立固定样例拒绝无效或不支持的预发布版本", () => {
  for (const version of [
    "1.2.3-alpha.0",
    "1.2.3-rc.1",
    "1.2.3-next.1",
    "1.2.3-beta",
    "1.2.3-beta.01",
    "1.2.3-beta-1",
    "v1.2.3-beta.0",
    "1.2.3+meta",
    "01.2.3",
    " 1.2.3 ",
    "",
    undefined,
  ]) {
    assert.throws(() => classifyReleaseVersion(version), /unsupported release version|invalid release version/);
  }
});

test("release: 清单、锁文件、运行时与标签必须一致，固定样例覆盖稳定版与 beta", () => {
  for (const [version, expected] of [
    ["1.2.3", { channel: "latest", prerelease: false }],
    ["1.2.3-beta.4", { channel: "beta", prerelease: true }],
  ]) {
    const dir = makeVersionFixture(version);
    const resolved = resolveReleaseChannel(dir, { tag: `v${version}` });
    assert.deepEqual(resolved, {
      manifest: version,
      lock: version,
      lockRoot: version,
      runtime: version,
      tag: `v${version}`,
      ...expected,
    });
    assert.deepEqual(validateReleaseSources({ ...readVersionSources(dir), tag: `v${version}` }), expected);
  }

  const base = "1.2.3";
  for (const [overrides, pattern] of [
    [{ lock: "1.2.4" }, /version source mismatch: manifest="1\.2\.3" lock="1\.2\.4"/],
    [{ lockRoot: "1.2.2" }, /version source mismatch: manifest="1\.2\.3" lockRoot="1\.2\.2"/],
    [{ runtime: "1.2.3-alpha.1" }, /version source mismatch: manifest="1\.2\.3" runtime="1\.2\.3-alpha\.1"/],
  ]) {
    const dir = makeVersionFixture(base, overrides);
    assert.throws(() => resolveReleaseChannel(dir, { tag: `v${base}` }), pattern);
  }
  const tagMismatch = makeVersionFixture(base);
  assert.throws(() => resolveReleaseChannel(tagMismatch, { tag: "v1.2.4" }), /does not match manifest version/);
  assert.throws(() => resolveReleaseChannel(tagMismatch, { tag: "" }), /release tag is required/);
  const invalid = makeVersionFixture("1.2.3-rc.1");
  assert.throws(() => resolveReleaseChannel(invalid, { tag: "v1.2.3-rc.1" }), /unsupported release version/);
  const duplicateRuntime = fs.mkdtempSync(path.join(getSandboxDir(), "release-runtime-"));
  const duplicateLib = path.join(duplicateRuntime, "index.js");
  fs.writeFileSync(duplicateLib, 'const VERSION = "1.0.0";\nconst VERSION = "1.0.0";\n');
  assert.throws(() => readRuntimeVersion(duplicateLib), /exactly one runtime VERSION/);
});

test("release: 当前包门禁允许合法稳定版或 beta.N，并校验全部版本源一致", () => {
  const sources = readVersionSources(repoRoot);
  const classification = validateReleaseSources({ ...sources, tag: `v${sources.manifest}` });
  assert.equal(sources.lock, sources.manifest);
  assert.equal(sources.lockRoot, sources.manifest);
  assert.equal(sources.runtime, sources.manifest);
  assert.deepEqual(classifyReleaseVersion(sources.manifest), classification);
  assert.match(releaseScript, /classifyReleaseVersion/);
  assert.equal(/0\.8\.3/.test(releaseScript), false, "脚本不得硬编码当前包版本");
});

test("release: workflow 校验来源一致、保留权限重入与稳定语义，并显式区分 beta 通道", () => {
  assert.match(workflow, /tags: \['v\*'\]/);
  assert.match(workflow, /permissions:\n\s+contents: write/);
  assert.match(workflow, /cancel-in-progress: false/);
  assert.match(workflow, /tag '\+tag\+' does not match package version/);
  assert.match(workflow, /node scripts\/release-channel\.mjs >> "\$GITHUB_OUTPUT"/);
  assert.match(workflow, /npm view "\$NAME@\$VERSION" version/);
  assert.match(workflow, /npm publish \.\/\*\.tgz --access public --tag beta/);
  assert.match(workflow, /npm publish \.\/\*\.tgz --access public\r?\n/);
  assert.match(workflow, /gh release create "\$GITHUB_REF_NAME" \.\/\*\.tgz --generate-notes --title "\$GITHUB_REF_NAME" --prerelease/);
  assert.match(workflow, /gh release view "\$GITHUB_REF_NAME"/);
  assert.match(workflow, /secrets\.NPM_TOKEN/);
  assert.match(workflow, /github\.token/);
  assert.deepEqual(
    [...workflow.matchAll(/secrets\.([A-Za-z0-9_]+)/g)].map((match) => match[1]),
    ["NPM_TOKEN"],
  );
  const workflowsDir = path.join(repoRoot, ".github/workflows");
  const workflowFiles = fs.readdirSync(workflowsDir);
  assert.ok(workflowFiles.includes("release.yml"));
  assert.ok(workflowFiles.includes("ci.yml"));
  assert.equal(fs.existsSync(path.join(workflowsDir, "beta-release.yml")), false);
  for (const name of workflowFiles) {
    if (name === "ci.yml" || name === "release.yml") continue;
    assert.doesNotMatch(name, /beta/i, `standalone beta workflow is not allowed: ${name}`);
  }
  const verifyIndex = workflow.indexOf("Verify tag matches package version");
  const resolveIndex = workflow.indexOf("Resolve release channel");
  const publishIndex = workflow.indexOf("Publish to npm");
  assert.ok(verifyIndex >= 0 && resolveIndex > verifyIndex && publishIndex > resolveIndex);
});
