const process = require("node:process");
const parseArgs = require("minimist");
const argv = parseArgs(process.argv.slice(2), {
  boolean: ["help", "version"],
  alias: { h: "help", v: "version" },
});

const DEFAULT_PORT = 8000;
// Bind to loopback only: a caching proxy replays whatever it fetched to any
// client, so it must not be reachable from the network by default.
const DEFAULT_HOST = "127.0.0.1";
const IS_SETUP_HTTPS = Boolean(argv["setup-https"]);
const IS_CLEAR_CACHE = Boolean(argv["clear-cache"]);
const IS_CACHE_ENABLED = argv.cache !== false && !argv["no-cache"];
const urlArg = argv._[0] ?? argv.url;

function printUsage() {
  console.log(
    [
      "run-proxy-server",
      "",
      `Usage: run-proxy-server URL [--host ${DEFAULT_HOST}] [--port ${DEFAULT_PORT}] [--denylist PATTERNS] [--no-cache] [--clear-cache] [--setup-https]`,
      "       run-proxy-server --help | --version",
      "",
      "Arguments:",
      "  URL                     Target URL to proxy (for example https://example.com or http://host/base)",
      "",
      "Options:",
      `  --host NAME             Interface to listen on (default: ${DEFAULT_HOST})`,
      `  --port NUMBER           Local proxy port (default: ${DEFAULT_PORT})`,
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
      "  run-proxy-server https://api.github.com --port 8443",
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

const url = urlArg ? new URL(urlArg) : null;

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
    return argv.host ?? DEFAULT_HOST;
  },
  get APP_PORT() {
    return argv.port ?? DEFAULT_PORT;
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
