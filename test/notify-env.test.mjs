import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  assertNotifyTestEnvironment,
  setupNotifyTestEnvironment,
} from "./support/notify-test-env.mjs";
import { isNotifyDoubleInstalled } from "./support/isolate-notify.mjs";

const initial = setupNotifyTestEnvironment();

test("notify env: 独立入口自查沙箱与替身已绑定，重复 setup 保持幂等", () => {
  const first = setupNotifyTestEnvironment();
  assert.equal(initial, first);
  const second = setupNotifyTestEnvironment();
  assert.equal(first.pid, process.pid);
  assert.equal(first.sandboxDir, second.sandboxDir);
  assert.equal(first.logPath, second.logPath);
  assert.equal(path.basename(first.sandboxDir).startsWith("dsh-notify-test-"), true);
  assert.equal(process.env.TMPDIR, first.sandboxDir);
  assert.equal(process.env.TEMP, first.sandboxDir);
  assert.equal(process.env.TMP, first.sandboxDir);
  assert.equal(fs.existsSync(path.join(first.sandboxDir, ".dsh-notify-sandbox.json")), true);
  assert.equal(first.logPath.startsWith(first.sandboxDir + path.sep), true);
  assert.equal(isNotifyDoubleInstalled(), true);
  assert.equal(assertNotifyTestEnvironment(), first);
});
