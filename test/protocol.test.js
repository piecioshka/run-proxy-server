const { describe, it, before, after } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const http = require("http");
const https = require("https");
const net = require("net");
const os = require("os");
const path = require("path");
const { spawn, execFileSync } = require("node:child_process");

// The local listener protocol must not follow the target protocol: an
// https:// target is served on plain HTTP unless --https is passed.
const CLI = path.join(__dirname, "..", "bin", "cli.js");
const SANDBOX = fs.mkdtempSync(
  path.join(os.tmpdir(), "run-proxy-server-protocol-"),
);
const CERTS = path.join(SANDBOX, "origin-certs");
const ORIGIN_KEY = path.join(CERTS, "key.pem");
const ORIGIN_CERT = path.join(CERTS, "cert.pem");

process.on("exit", () => {
  fs.rmSync(SANDBOX, { recursive: true, force: true });
});

/** Self-signed certificate valid for 127.0.0.1 only. */
function generateCert(keyPath, certPath) {
  fs.mkdirSync(path.dirname(keyPath), { recursive: true });
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "1",
      "-nodes",
      "-subj",
      "/CN=127.0.0.1",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
    ],
    { stdio: "ignore" },
  );
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

/**
 * Start the CLI and wait until it reports the listening address, or exits.
 * @returns {Promise<{ child: import("child_process").ChildProcess, started: boolean, stderr: string, code: number | null }>}
 */
function startCli(args, env = {}) {
  const child = spawn(process.execPath, [CLI, ...args], {
    env: {
      ...process.env,
      DEBUG: "",
      XDG_CACHE_HOME: path.join(SANDBOX, "cache"),
      XDG_CONFIG_HOME: path.join(SANDBOX, "config-empty"),
      ...env,
    },
  });
  let stderr = "";
  return new Promise((resolve) => {
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      if (/Server was started at/.test(stderr)) {
        resolve({ child, started: true, stderr, code: null });
      }
    });
    child.on("exit", (code) => {
      resolve({ child, started: false, stderr, code });
    });
  });
}

function get(client, url, options = {}) {
  return new Promise((resolve, reject) => {
    client
      .get(url, options, (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode,
            body: Buffer.concat(chunks).toString(),
          }),
        );
      })
      .on("error", reject);
  });
}

describe("local protocol is independent of the target protocol", () => {
  let origin;
  let originUrl;
  let hits;

  before(async () => {
    generateCert(ORIGIN_KEY, ORIGIN_CERT);
    hits = [];
    origin = https.createServer(
      {
        key: fs.readFileSync(ORIGIN_KEY),
        cert: fs.readFileSync(ORIGIN_CERT),
      },
      (req, res) => {
        hits.push(req.url);
        res.writeHead(200, { "content-type": "text/plain" });
        res.end(`origin saw ${req.url}`);
      },
    );
    await new Promise((resolve) => origin.listen(0, "127.0.0.1", resolve));
    originUrl = `https://127.0.0.1:${origin.address().port}`;
  });

  after(() => {
    origin.close();
  });

  it("serves an https:// target on plain HTTP by default", async () => {
    const port = await freePort();
    const run = await startCli([`${originUrl}/base`, "--port", String(port)], {
      NODE_EXTRA_CA_CERTS: ORIGIN_CERT,
    });
    try {
      assert.ok(run.started, `proxy did not start: ${run.stderr}`);
      assert.match(run.stderr, new RegExp(`http://127.0.0.1:${port}`));

      const first = await get(http, `http://127.0.0.1:${port}/a?x=1`);
      const second = await get(http, `http://127.0.0.1:${port}/a?x=1`);

      assert.strictEqual(first.status, 200);
      assert.strictEqual(first.body, "origin saw /base/a?x=1");
      assert.strictEqual(second.body, "origin saw /base/a?x=1");
      assert.deepStrictEqual(hits, ["/base/a?x=1"]);
    } finally {
      run.child.kill();
    }
  });

  it("serves HTTPS when --https is passed and certificates exist", async () => {
    const configHome = path.join(SANDBOX, "config-with-certs");
    const certsDir = path.join(configHome, "run-proxy-server", "certs");
    generateCert(
      path.join(certsDir, "key.pem"),
      path.join(certsDir, "cert.pem"),
    );

    const port = await freePort();
    const run = await startCli(
      [originUrl, "--port", String(port), "--https", "--no-cache"],
      { NODE_EXTRA_CA_CERTS: ORIGIN_CERT, XDG_CONFIG_HOME: configHome },
    );
    try {
      assert.ok(run.started, `proxy did not start: ${run.stderr}`);
      assert.match(run.stderr, new RegExp(`https://127.0.0.1:${port}`));

      const res = await get(https, `https://127.0.0.1:${port}/secure`, {
        ca: fs.readFileSync(path.join(certsDir, "cert.pem")),
      });
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body, "origin saw /secure");
    } finally {
      run.child.kill();
    }
  });

  it("serves an http:// target on HTTPS with --https", async () => {
    const configHome = path.join(SANDBOX, "config-with-certs");
    const certsDir = path.join(configHome, "run-proxy-server", "certs");
    const plain = http.createServer((req, res) => res.end("plain origin"));
    await new Promise((resolve) => plain.listen(0, "127.0.0.1", resolve));

    const port = await freePort();
    const run = await startCli(
      [
        `http://127.0.0.1:${plain.address().port}`,
        "--port",
        String(port),
        "--https",
        "--no-cache",
      ],
      { XDG_CONFIG_HOME: configHome },
    );
    try {
      assert.ok(run.started, `proxy did not start: ${run.stderr}`);
      const res = await get(https, `https://127.0.0.1:${port}/`, {
        ca: fs.readFileSync(path.join(certsDir, "cert.pem")),
      });
      assert.strictEqual(res.body, "plain origin");
    } finally {
      run.child.kill();
      plain.close();
    }
  });

  it("exits with 1 and a hint when --https is passed without certificates", async () => {
    const port = await freePort();
    const run = await startCli([originUrl, "--port", String(port), "--https"]);
    run.child.kill();

    assert.strictEqual(run.started, false);
    assert.strictEqual(run.code, 1);
    assert.match(run.stderr, /HTTPS certificates are missing/);
    assert.match(run.stderr, /--setup-https/);
  });
});
