const { describe, it } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("node:child_process");
const { version } = require("../package.json");

const CLI = path.join(__dirname, "..", "bin", "cli.js");

function run(...args) {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf-8",
    timeout: 5000,
  });
}

function runIn(cwd, ...args) {
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: "utf-8",
    timeout: 5000,
  });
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

describe("CLI argument validation", () => {
  const TARGET = "http://127.0.0.1:9";

  function assertUsageError(result, pattern) {
    assert.strictEqual(result.status, 1, result.stderr);
    assert.match(result.stderr, pattern);
    assert.doesNotMatch(result.stderr, /\n\s+at /, "no stack trace");
    assert.strictEqual(result.stderr.trim().split("\n").length, 1);
    assert.strictEqual(result.stdout, "");
  }

  for (const port of ["abc", "70000", "0", "-1", "80.5", "8000abc", ""]) {
    it(`rejects --port ${JSON.stringify(port)} without starting`, () => {
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "run-proxy-server-"));
      try {
        const result = runIn(cwd, TARGET, "--port", port);
        assertUsageError(result, /Invalid --port/);
        assert.deepStrictEqual(fs.readdirSync(cwd), []);
      } finally {
        fs.rmSync(cwd, { recursive: true, force: true });
      }
    });
  }

  it("rejects --port without a value", () => {
    assertUsageError(run(TARGET, "--port"), /Invalid --port/);
  });

  for (const target of ["notaurl", "example.com", "ftp://example.com"]) {
    it(`rejects the target URL ${JSON.stringify(target)}`, () => {
      assertUsageError(run(target), /Invalid target URL/);
    });
  }

  it("rejects --host without a value", () => {
    assertUsageError(run(TARGET, "--host"), /Invalid --host/);
  });
});
