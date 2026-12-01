const { URL, HOST, PROTOCOL } = require("./config");

// Upstream request timeout (ms); a hanging origin must not block a handler
// forever. Overridable via env for slow upstreams.
const REQUEST_TIMEOUT_MS = Number(process.env.PROXY_TIMEOUT_MS) || 30000;

// Hop-by-hop headers are connection-specific and must not be forwarded
// (RFC 7230 6.1). content-length is recomputed from the (re-encoded) body.
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-length",
]);

/**
 * Path of the target URL without a trailing slash, so that both
 * `http://host/base` and `http://host/base/` map `/a` to `/base/a`.
 * @returns {string}
 */
function basePath() {
  return URL ? URL.pathname.replace(/\/+$/, "") : "";
}

/**
 * Build the absolute upstream URL for an incoming request: the target origin,
 * the target path, then the request path and query.
 * @param {import("http").IncomingMessage} req
 * @returns {string}
 */
function upstreamUrl(req) {
  return `${PROTOCOL}://${HOST}${basePath()}${req.url}`;
}

/**
 * Map a redirect target back onto the proxy. A Location on the target origin
 * and under the target path becomes a path-absolute reference on the proxy
 * (resolved by the client against the proxy address it used); anything else
 * (another origin, or a path outside the target path) is left as it is,
 * because the proxy cannot serve it.
 * @param {string} location Location header from the upstream response
 * @param {string} requestUrl Absolute upstream URL the response came from
 * @returns {string}
 */
function rewriteLocation(location, requestUrl) {
  let resolved;
  try {
    resolved = new globalThis.URL(location, requestUrl);
  } catch {
    return location;
  }

  if (resolved.origin !== `${PROTOCOL}://${HOST}`) {
    return location;
  }

  const prefix = basePath();
  const { pathname } = resolved;
  if (prefix && pathname !== prefix && !pathname.startsWith(`${prefix}/`)) {
    return location;
  }

  const proxyPath = pathname.slice(prefix.length) || "/";
  return `${proxyPath}${resolved.search}${resolved.hash}`;
}

/**
 * Read the raw request body (for methods that carry one).
 * @param {import("http").IncomingMessage} req
 * @returns {Promise<Buffer|undefined>}
 */
function readBody(req) {
  if (req.method === "GET" || req.method === "HEAD") {
    return Promise.resolve(undefined);
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () =>
      resolve(chunks.length ? Buffer.concat(chunks) : undefined),
    );
    req.on("error", reject);
  });
}

async function proxy(req) {
  const requestHeaders = {
    ...req.headers,
    host: HOST,
    referer: URL.toString(),
    "sec-fetch-site": "same-origin",
  };
  delete requestHeaders["sec-fetch-user"];
  for (const name of HOP_BY_HOP) {
    delete requestHeaders[name];
  }

  const body = await readBody(req);

  return await fetch(upstreamUrl(req), {
    method: req.method,
    headers: requestHeaders,
    body,
    // Hand redirects to the client: following them here would serve (and
    // cache) the redirect target under the original URL.
    redirect: "manual",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
}

module.exports = {
  proxy,
  upstreamUrl,
  rewriteLocation,
  HOP_BY_HOP,
};
