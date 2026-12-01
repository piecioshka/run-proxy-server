const { describe, it } = require("node:test");
const assert = require("node:assert");
const path = require("path");
const { spawnSync } = require("node:child_process");
const { version } = require("../package.json");

const CLI = path.join(__dirname, "..", "bin", "cli.js");

function run(...args) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: "utf-8" });
}

describe("CLI flags", () => {
  for (const flag of ["--help", "-h"]) {
    it(`${flag} prints usage and exits with 0`, () => {
      const result = run(flag);
      assert.strictEqual(result.status, 0);
      assert.match(result.stdout, /Usage: run-proxy-server URL/);
    });
  }

  for (const flag of ["--version", "-v"]) {
    it(`${flag} prints the package version and exits with 0`, () => {
      const result = run(flag);
      assert.strictEqual(result.status, 0);
      assert.strictEqual(result.stdout.trim(), version);
    });
  }

  it("still exits with 1 when the URL is missing", () => {
    const result = run();
    assert.strictEqual(result.status, 1);
    assert.match(result.stdout, /Usage: run-proxy-server URL/);
  });
});
