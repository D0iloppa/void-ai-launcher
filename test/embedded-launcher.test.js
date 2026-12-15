"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const test = require("node:test");

test("embedded launcher handles a direct command without creating the automatic daemon", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "void-embedded-"));
  try {
    const result = spawnSync(process.execPath, [path.join(__dirname, "..", "launcher.js"), "--embedded", "--help"], { env: { ...process.env, XDG_CONFIG_HOME: root }, encoding: "utf8", timeout: 10_000 });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.equal(fs.existsSync(path.join(root, "void-launcher", "voidemon.pid")), false, "embedded help must not create a daemon pid");
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
