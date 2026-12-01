const { describe, it, before, after, beforeEach } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const { Readable } = require("node:stream");

// End-to-end request handling against a real local origin: the target URL
// carries a base path, the origin redirects and varies its responses.
const ORIGINAL_XDG_CACHE_HOME = process.env.XDG_CACHE_HOME;
const SANDBOX = fs.mkdtempSync(
  path.join(os.tmpdir(), "run-proxy-server-upstream-"),
);
process.env.XDG_CACHE_HOME = SANDBOX;
process.on("exit", () => {
  if (ORIGINAL_XDG_CACHE_HOME === undefined) {
    delete process.env.XDG_CACHE_HOME;
  } else {
    process.env.XDG_CACHE_HOME = ORIGINAL_XDG_CACHE_HOME;
  }
  fs.rmSync(SANDBOX, { recursive: true, force: true });
});

const MODULES = [
  "../src/config.js",
  "../src/proxy.js",
  "../src/cache.js",
  "../src/main.js",
];

function loadMain(argv) {
  process.argv = ["node", "run-proxy-server", ...argv];
  for (const name of MODULES) {
    delete require.cache[require.resolve(name)];
  }
  return require("../src/main.js");
}

function makeReq({ url, headers = {} }) {
  const req = Readable.from([]);
  req.method = "GET";
  req.url = url;
  req.headers = headers;
  return req;
}

function makeRes() {
  const res = {
    headersSent: false,
    writeHead(status, headers) {
      res.headersSent = true;
      res.status = status;
      res.headers = headers;
      return res;
    },
    end(body) {
      res.body = body;
      return res;
    },
  };
  return res;
}

describe("handleRequest against a local origin", () => {
  let origin;
  let originUrl;
  let hits;
  let originalArgv;

  before(async () => {
    originalArgv = process.argv.slice();
    origin = http.createServer((req, res) => {
      hits.push(req.url);
      const { pathname } = new URL(req.url, "http://origin");
      switch (pathname) {
        case "/base/redirect-absolute":
          res.writeHead(302, { location: `${originUrl}/base/target?x=1` });
          return res.end();
        case "/base/redirect-relative":
          res.writeHead(301, { location: "target" });
          return res.end();
        case "/base/redirect-outside":
          res.writeHead(302, { location: `${originUrl}/login` });
          return res.end();
        case "/base/redirect-foreign":
          res.writeHead(302, { location: "https://elsewhere.example/x" });
          return res.end();
        case "/base/vary":
          res.writeHead(200, {
            "content-type": "text/plain",
            vary: "Accept-Language, Accept-Encoding",
          });
          return res.end(`lang=${req.headers["accept-language"]}`);
        case "/base/vary-star":
          res.writeHead(200, { "content-type": "text/plain", vary: "*" });
          return res.end("star");
        default:
          res.writeHead(200, { "content-type": "text/plain" });
          return res.end(`origin saw ${req.url}`);
      }
    });
    await new Promise((resolve) => origin.listen(0, "127.0.0.1", resolve));
    originUrl = `http://127.0.0.1:${origin.address().port}`;
  });

  after(() => {
    process.argv = originalArgv;
    for (const name of MODULES) {
      delete require.cache[require.resolve(name)];
    }
    origin.close();
  });

  beforeEach(() => {
    hits = [];
    fs.rmSync(path.join(SANDBOX, "run-proxy-server"), {
      recursive: true,
      force: true,
    });
  });

  async function get(handleRequest, url, headers) {
    const res = makeRes();
    await handleRequest(makeReq({ url, headers }), res);
    return res;
  }

  for (const target of ["/base", "/base/"]) {
    it(`keeps the target path ${target} and the request query`, async () => {
      const { handleRequest } = loadMain([`${originUrl}${target}`]);

      const res = await get(handleRequest, "/a/b?c=1&d=2");

      assert.strictEqual(res.status, 200);
      assert.deepStrictEqual(hits, ["/base/a/b?c=1&d=2"]);
      assert.strictEqual(String(res.body), "origin saw /base/a/b?c=1&d=2");
    });
  }

  it("maps the proxy root onto the target path", async () => {
    const { handleRequest } = loadMain([`${originUrl}/base`]);

    await get(handleRequest, "/");

    assert.deepStrictEqual(hits, ["/base/"]);
  });

  it("passes a redirect through and points Location at the proxy", async () => {
    const { handleRequest } = loadMain([`${originUrl}/base`]);

    const res = await get(handleRequest, "/redirect-absolute");

    assert.strictEqual(res.status, 302);
    assert.strictEqual(res.headers.location, "/target?x=1");
    assert.deepStrictEqual(hits, ["/base/redirect-absolute"]);
  });

  it("resolves a relative Location against the upstream URL", async () => {
    const { handleRequest } = loadMain([`${originUrl}/base`]);

    const res = await get(handleRequest, "/redirect-relative");

    assert.strictEqual(res.status, 301);
    assert.strictEqual(res.headers.location, "/target");
  });

  it("leaves a Location outside the target path untouched", async () => {
    const { handleRequest } = loadMain([`${originUrl}/base`]);

    const outside = await get(handleRequest, "/redirect-outside");
    const foreign = await get(handleRequest, "/redirect-foreign");

    assert.strictEqual(outside.headers.location, `${originUrl}/login`);
    assert.strictEqual(foreign.headers.location, "https://elsewhere.example/x");
  });

  it("does not cache redirects", async () => {
    const { handleRequest } = loadMain([`${originUrl}/base`]);

    await get(handleRequest, "/redirect-absolute");
    const second = await get(handleRequest, "/redirect-absolute");

    assert.strictEqual(second.status, 302);
    assert.deepStrictEqual(hits, [
      "/base/redirect-absolute",
      "/base/redirect-absolute",
    ]);
  });

  it("keys cached responses by the request headers named in Vary", async () => {
    const { handleRequest } = loadMain([`${originUrl}/base`]);
    const pl = { "accept-language": "pl" };
    const en = { "accept-language": "en" };

    const first = await get(handleRequest, "/vary", pl);
    const second = await get(handleRequest, "/vary", en);
    const third = await get(handleRequest, "/vary", pl);
    const fourth = await get(handleRequest, "/vary", en);

    assert.strictEqual(String(first.body), "lang=pl");
    assert.strictEqual(String(second.body), "lang=en");
    assert.strictEqual(String(third.body), "lang=pl");
    assert.strictEqual(String(fourth.body), "lang=en");
    assert.strictEqual(hits.length, 2, "repeated variants come from cache");
  });

  it("ignores Accept-Encoding in Vary, the cached body is decoded", async () => {
    const { handleRequest } = loadMain([`${originUrl}/base`]);

    await get(handleRequest, "/vary", {
      "accept-language": "pl",
      "accept-encoding": "gzip",
    });
    const res = await get(handleRequest, "/vary", {
      "accept-language": "pl",
      "accept-encoding": "br",
    });

    assert.strictEqual(String(res.body), "lang=pl");
    assert.strictEqual(hits.length, 1);
  });

  it("does not cache a response with Vary: *", async () => {
    const { handleRequest } = loadMain([`${originUrl}/base`]);

    await get(handleRequest, "/vary-star");
    await get(handleRequest, "/vary-star");

    assert.strictEqual(hits.length, 2);
  });
});
