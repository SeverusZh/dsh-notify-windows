import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

import { classifyReleaseVersion } from "../scripts/release-channel.mjs";

const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const workflowPath = fileURLToPath(new URL("../.github/workflows/release.yml", import.meta.url));
const workflow = fs.readFileSync(workflowPath, "utf8");

test("release: 当前 beta 版本分类为 npm beta 与 GitHub prerelease", () => {
  const classified = classifyReleaseVersion(pkg.version);
  assert.equal(classified.channel, "beta");
  assert.equal(classified.prerelease, true);
  assert.deepEqual(classifyReleaseVersion("0.8.4"), { channel: "latest", prerelease: false });
  assert.deepEqual(classifyReleaseVersion("1.0.0-beta.12"), { channel: "beta", prerelease: true });
});

test("release: 非预期或非法预发布版本被拒绝，不会误发稳定渠道", () => {
  for (const version of [
    "0.8.3-alpha.0",
    "0.8.3-rc.1",
    "0.8.3-beta",
    "0.8.3-beta.01",
    "v0.8.3-beta.0",
    "0.8.3+meta",
    " 0.8.3 ",
    "",
  ]) {
    assert.throws(() => classifyReleaseVersion(version), /unsupported release version|invalid release version/);
  }
});

test("release: workflow 保留 tag 校验、权限、重入与稳定语义，并显式区分 beta 通道", () => {
  assert.match(workflow, /tags: \['v\*'\]/);
  assert.match(workflow, /permissions:\n\s+contents: write/);
  assert.match(workflow, /cancel-in-progress: false/);
  assert.match(workflow, /tag '\+tag\+' does not match package version/);
  assert.match(workflow, /scripts\/release-channel\.mjs/);
  assert.match(workflow, /npm view "\$NAME@\$VERSION" version/);
  assert.match(workflow, /npm publish \.\/\*\.tgz --access public --tag beta/);
  assert.match(workflow, /npm publish \.\/\*\.tgz --access public\r?\n/);
  assert.match(workflow, /gh release create "\$GITHUB_REF_NAME" \.\/\*\.tgz --generate-notes --title "\$GITHUB_REF_NAME" --prerelease/);
  assert.match(workflow, /gh release view "\$GITHUB_REF_NAME"/);
  assert.match(workflow, /secrets\.NPM_TOKEN/);
});
