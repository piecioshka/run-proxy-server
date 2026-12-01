const debug = require("debug");
const {
  APP_HOST,
  APP_PORT,
  PROTOCOL,
  LOCAL_PROTOCOL,
  IS_HTTPS,
  IS_SETUP_HTTPS,
  IS_CACHE_ENABLED,
  IS_CLEAR_CACHE,
  isUrlDenylisted,
} = require("./config");
const {
  createServer,
  getMissingHttpsFiles,
  CERTS_DIR,
} = require("./createServer");
const { proxy, upstreamUrl, rewriteLocation, HOP_BY_HOP } = require("./proxy");
const { getCached, saveToCache, clearCache } = require("./cache");
const { setupHttps } = require("./setupHttps");

// Let an explicit DEBUG selection win; otherwise show the proxy's own logs.
if (!process.env.DEBUG) {
  debug.enable("proxy:*");
}

const console = {
  log: debug("proxy:log"),
  debug: debug("proxy:debug"),
  error: debug("proxy:error"),
};

// A response is treated as binary (kept as a Buffer, not re-encoded as text)
// unless its type is a known textual one. Guards against corrupting PDFs,
// fonts, octet-streams and images that lack a matching content-type.
function isTextualType(type) {
  const value = (type ?? "").toLowerCase();
  return (
    value.startsWith("text/") ||
    value.includes("json") ||
    value.includes("xml") ||
    value.includes("javascript") ||
    value.includes("+text")
  );
}

/**
 * @param {Response} response
 * @param {Record<string, string>} headers
 * @returns {Promise<string | Buffer>}
 */
async function getResponseBody(response, headers) {
  if (isTextualType(headers["content-type"])) {
    return await response.text();
  }
  return Buffer.from(await (await response.blob()).arrayBuffer());
}

/**
 * The cache is keyed by URL alone, so only GET responses may enter it: a HEAD
 * (empty body) or a POST (body depends on the payload) stored under the same
 * key would be replayed to every later GET.
 * @param {import("http").IncomingMessage} req
 * @param {string} url
 * @returns {boolean}
 */
function isRequestCacheable(req, url) {
  return (
    IS_CACHE_ENABLED &&
    req.method === "GET" &&
    !req.headers.authorization &&
    !isUrlDenylisted(url)
  );
}

/**
 * Whether an upstream response may be stored and replayed to other clients.
 * Responses that set cookies or declare themselves private/no-store belong to
 * a single user; server errors are transient.
 * @param {Response} response
 * @param {Record<string, string>} headers
 * @returns {boolean}
 */
function isResponseCacheable(response, headers) {
  // Server errors are transient; redirects are handed to the client as they
  // are and must not be replayed from cache once the origin moves on.
  if (
    response.status >= 500 ||
    (response.status >= 300 && response.status < 400)
  ) {
    return false;
  }
  if (varyNames(headers) === null) {
    return false;
  }
  if (headers["set-cookie"] !== undefined) {
    return false;
  }
  const cacheControl = (headers["cache-control"] ?? "").toLowerCase();
  return !/\b(no-store|private)\b/.test(cacheControl);
}

// The proxy always hands out a decoded body (fetch decompresses it and
// content-encoding is stripped), so variants that differ only in
// Accept-Encoding are byte-identical and share one cache entry.
const VARY_IGNORED = new Set(["accept-encoding"]);

/**
 * Request header names a response varies on, lowercased and sorted, or null
 * for `Vary: *` (the response cannot be matched to any later request).
 * @param {Record<string, string>} headers response headers
 * @returns {string[] | null}
 */
function varyNames(headers) {
  const names = (headers.vary ?? "")
    .split(",")
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean);

  if (names.includes("*")) {
    return null;
  }

  return [...new Set(names)].filter((name) => !VARY_IGNORED.has(name)).sort();
}

/**
 * Cache key of one variant of a URL: the URL plus the values of the request
 * headers the response varies on. Without Vary it is the URL itself.
 * @param {string} url
 * @param {string[]} names
 * @param {import("http").IncomingHttpHeaders} requestHeaders
 * @returns {string}
 */
function variantKey(url, names, requestHeaders) {
  if (names.length === 0) {
    return url;
  }
  const values = names.map((name) => {
    const value = requestHeaders[name];
    return `${name}=${Array.isArray(value) ? value.join(", ") : (value ?? "")}`;
  });
  return `${url}\nvary:${values.join("\n")}`;
}

/**
 * Look up a cached response for a request. The entry stored under the plain
 * URL tells whether the URL varies; if it does, the matching variant is
 * looked up under its own key.
 * @param {string} url
 * @param {import("http").IncomingMessage} req
 */
function lookupCache(url, req) {
  const cached = getCached(url);
  if (!cached) {
    return null;
  }
  const names = varyNames(cached.headers ?? {});
  if (names === null) {
    return null;
  }
  return names.length === 0
    ? cached
    : getCached(variantKey(url, names, req.headers));
}

/**
 * Store a response. A varying response goes under its variant key and also
 * under the plain URL, which keeps the Vary header for later lookups.
 * @param {string} url
 * @param {import("http").IncomingMessage} req
 * @param {string | Buffer} body
 * @param {Record<string, string>} headers
 * @param {number} status
 */
function storeInCache(url, req, body, headers, status) {
  const names = varyNames(headers) ?? [];
  saveToCache(url, body, headers, status);
  if (names.length > 0) {
    saveToCache(variantKey(url, names, req.headers), body, headers, status);
  }
}

async function handleRequest(req, res) {
  const url = upstreamUrl(req);
  try {
    const cacheable = isRequestCacheable(req, url);

    if (cacheable) {
      const cached = lookupCache(url, req);
      if (cached) {
        console.debug(url, "- CACHED");
        res.writeHead(cached.status, cached.headers).end(cached.body);
        return;
      }
    }

    // Not cached, make the request
    const response = await proxy(req);
    const responseHeaders = Object.fromEntries(new Map(response.headers));
    const body = await getResponseBody(response, responseHeaders);
    const size = Buffer.byteLength(body);
    const type = responseHeaders["content-type"];
    console.debug(response.url, "-", size, "-", type);

    // Strip content-encoding (body is already decoded) and every hop-by-hop
    // header (including transfer-encoding, which would conflict with a full
    // body), then set an accurate content-length.
    const newHeaders = { ...responseHeaders };
    delete newHeaders["content-encoding"];
    for (const name of HOP_BY_HOP) {
      delete newHeaders[name];
    }
    newHeaders["content-length"] = String(size);
    if (newHeaders.location) {
      newHeaders.location = rewriteLocation(newHeaders.location, url);
    }

    if (cacheable && isResponseCacheable(response, newHeaders)) {
      storeInCache(url, req, body, newHeaders, response.status);
    }

    res.writeHead(response.status, newHeaders).end(body);
  } catch (err) {
    console.error(err);
    if (!res.headersSent) {
      const status = err && err.name === "TimeoutError" ? 504 : 502;
      res.writeHead(status, { "content-type": "text/plain" });
      res.end(
        `Proxy error: ${err && err.message ? err.message : "upstream request failed"}\n`,
      );
    } else {
      res.end();
    }
  }
}

function main() {
  if (IS_CLEAR_CACHE) {
    const removed = clearCache();
    if (removed) {
      process.stdout.write("Cache cleared.\n");
    } else {
      process.stdout.write("Cache is already empty.\n");
    }
    return;
  }

  if (IS_SETUP_HTTPS) {
    setupHttps();
    return;
  }

  try {
    const server = createServer(LOCAL_PROTOCOL)(handleRequest);
    server.on("error", (error) => {
      process.stderr.write(
        `run-proxy-server: cannot listen on ${APP_HOST}:${APP_PORT}: ${error.message}\n`,
      );
      process.exit(1);
    });
    server.listen(APP_PORT, APP_HOST, () => {
      console.log(
        `Server was started at ${LOCAL_PROTOCOL}://${APP_HOST}:${APP_PORT}`,
      );
      // Up to 1.x an https:// target switched the listener to HTTPS. Point
      // users who set up certificates for that at the explicit flag.
      if (
        PROTOCOL === "https" &&
        !IS_HTTPS &&
        getMissingHttpsFiles().length === 0
      ) {
        console.log(
          `Serving plain HTTP. Pass --https to use the certificates in ${CERTS_DIR}.`,
        );
      }
    });
  } catch (error) {
    if (error && error.code === "HTTPS_CERTS_MISSING") {
      process.stderr.write(`${error.message}\n`);
      process.exit(1);
    }

    throw error;
  }
}

module.exports = {
  main,
  handleRequest,
};
