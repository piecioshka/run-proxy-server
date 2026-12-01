const process = require("node:process");
const parseArgs = require("minimist");
const argv = parseArgs(process.argv.slice(2), {
  boolean: ["help", "version", "https"],
  string: ["port", "host"],
  alias: { h: "help", v: "version" },
});

const DEFAULT_PORT = 8000;
// Bind to loopback only: a caching proxy replays whatever it fetched to any
// client, so it must not be reachable from the network by default.
const DEFAULT_HOST = "127.0.0.1";
const IS_SETUP_HTTPS = Boolean(argv["setup-https"]);
const IS_CLEAR_CACHE = Boolean(argv["clear-cache"]);
const IS_CACHE_ENABLED = argv.cache !== false && !argv["no-cache"];
// The local listener speaks HTTP unless HTTPS is requested explicitly; the
// target protocol only decides how the proxy talks to the upstream.
const IS_HTTPS = Boolean(argv.https);
const urlArg = argv._[0] ?? argv.url;

function printUsage() {
  console.log(
    [
      "run-proxy-server",
      "",
      `Usage: run-proxy-server URL [--host ${DEFAULT_HOST}] [--port ${DEFAULT_PORT}] [--https] [--denylist PATTERNS] [--no-cache]`,
      "       run-proxy-server --clear-cache | --setup-https",
      "       run-proxy-server --help | --version",
      "",
      "Arguments:",
      "  URL                     Target URL to proxy (for example https://example.com or http://host/base)",
      "",
      "Options:",
      `  --host NAME             Interface to listen on (default: ${DEFAULT_HOST})`,
      `  --port NUMBER           Local proxy port, 1-65535 (default: ${DEFAULT_PORT})`,
      "  --https                 Serve the proxy over HTTPS (needs --setup-https once); default is HTTP",
      "  --denylist PATTERNS     Comma-separated URL patterns excluded from cache",
      "  --no-cache              Disable cache reads and writes during this run",
      "  --clear-cache           Remove all cached responses, then exit",
      "  --setup-https           Generate key.pem and cert.pem in $XDG_CONFIG_HOME/run-proxy-server/certs, then exit",
      "  -h, --help              Show this help, then exit",
      "  -v, --version           Show the version, then exit",
      "",
      "Environment:",
      "  XDG_CACHE_HOME           Base directory for cache files (default: ~/.cache)",
      "  XDG_CONFIG_HOME          Base directory for HTTPS certs (default: ~/.config)",
      "  PROXY_TIMEOUT_MS         Upstream request timeout in milliseconds (default: 30000)",
      "  CACHE_TTL_HOURS          How long a cached response stays valid (default: 8760, 0 = forever)",
      "  (cache key)              sha256(url) first 32 hex chars + .json in $XDG_CACHE_HOME/run-proxy-server",
      "",
      "Examples:",
      "  run-proxy-server https://example.com --port 8000",
      "  run-proxy-server https://example.com --host 0.0.0.0 --port 8000",
      "  run-proxy-server https://api.github.com --port 8443 --https",
      '  run-proxy-server https://example.com --denylist "*/api/*,*.json"',
      "  run-proxy-server https://example.com --no-cache",
      "  run-proxy-server --clear-cache",
      "  run-proxy-server --setup-https",
    ].join("\n"),
  );
}

if (argv.help) {
  printUsage();
  process.exit(0);
}

if (argv.version) {
  console.log(require("../package.json").version);
  process.exit(0);
}

if (!IS_SETUP_HTTPS && !IS_CLEAR_CACHE && !urlArg) {
  printUsage();
  process.exit(1);
}

/**
 * Report a usage error on one line and exit, without a stack trace.
 * @param {string} message
 */
function fail(message) {
  process.stderr.write(
    `run-proxy-server: ${message}. Run "run-proxy-server --help" for usage.\n`,
  );
  process.exit(1);
}

/** The last value of an option given more than once. */
function lastValue(value) {
  return Array.isArray(value) ? value[value.length - 1] : value;
}

/**
 * @param {unknown} value raw --port value
 * @returns {number}
 */
function parsePort(value) {
  if (value === undefined) {
    return DEFAULT_PORT;
  }
  const text = String(lastValue(value)).trim();
  const port = Number(text);
  if (!/^\d+$/.test(text) || port < 1 || port > 65535) {
    fail(`Invalid --port "${text}": expected an integer from 1 to 65535`);
  }
  return port;
}

/**
 * @param {unknown} value raw --host value
 * @returns {string}
 */
function parseHost(value) {
  if (value === undefined) {
    return DEFAULT_HOST;
  }
  const host = String(lastValue(value)).trim();
  if (host === "") {
    fail("Invalid --host: expected an interface name or address");
  }
  return host;
}

/**
 * @param {unknown} value raw target URL
 * @returns {URL | null}
 */
function parseTargetUrl(value) {
  if (!value) {
    return null;
  }
  let parsed;
  try {
    parsed = new URL(String(value));
  } catch {
    fail(
      `Invalid target URL "${value}": expected an absolute http:// or https:// URL`,
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    fail(
      `Invalid target URL "${value}": only http:// and https:// targets are supported`,
    );
  }
  return parsed;
}

const url = parseTargetUrl(urlArg);
const appPort = parsePort(argv.port);
const appHost = parseHost(argv.host);

// Cache parsed denylist patterns to avoid re-parsing on every access
let cachedDenylist = null;

/**
 * Parse denylist patterns from command line argument
 * @returns {string[]} Array of URL patterns to deny from caching
 */
function parseDenylist() {
  if (cachedDenylist !== null) {
    return cachedDenylist;
  }

  if (!argv.denylist) {
    cachedDenylist = [];
    return cachedDenylist;
  }

  cachedDenylist = argv.denylist
    .split(",")
    .map((pattern) => pattern.trim())
    .filter(Boolean);
  return cachedDenylist;
}

// Cache compiled regex patterns for performance
const regexCache = new Map();

/**
 * Convert a wildcard pattern to a compiled regex
 * @param {string} pattern - Pattern with wildcards
 * @returns {RegExp} Compiled regular expression
 */
function patternToRegex(pattern) {
  if (regexCache.has(pattern)) {
    return regexCache.get(pattern);
  }

  // Convert wildcard pattern to regex
  // Escape special regex characters except *
  const regexPattern = pattern
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*");
  const regex = new RegExp(`^${regexPattern}$`);

  regexCache.set(pattern, regex);
  return regex;
}

/**
 * Check if a URL matches any pattern in the denylist
 * Supports wildcards: * matches any characters
 * @param {string} urlToCheck - The URL to check
 * @param {string[]} patterns - Array of patterns to match against (optional, uses parsed denylist by default)
 * @returns {boolean} True if URL matches any denylist pattern
 */
function isUrlDenylisted(urlToCheck, patterns) {
  const patternsToCheck = patterns !== undefined ? patterns : parseDenylist();

  if (patternsToCheck.length === 0) {
    return false;
  }

  return patternsToCheck.some((pattern) => {
    const regex = patternToRegex(pattern);
    return regex.test(urlToCheck);
  });
}

module.exports = {
  get APP_HOST() {
    return appHost;
  },
  get APP_PORT() {
    return appPort;
  },
  get LOCAL_PROTOCOL() {
    return IS_HTTPS ? "https" : "http";
  },
  get IS_HTTPS() {
    return IS_HTTPS;
  },
  get IS_SETUP_HTTPS() {
    return IS_SETUP_HTTPS;
  },
  get IS_CLEAR_CACHE() {
    return IS_CLEAR_CACHE;
  },
  get IS_CACHE_ENABLED() {
    return IS_CACHE_ENABLED;
  },
  get URL() {
    return url;
  },
  get PROTOCOL() {
    return url ? url.protocol.replace(":", "") : null;
  },
  get HOST() {
    return url ? url.host : null;
  },
  get DENYLIST() {
    return parseDenylist();
  },
  isUrlDenylisted,
};
