# run-proxy-server

<!-- prettier-ignore-start -->
![cli-available](https://badgen.net/static/cli/available/?icon=terminal)
[![node version](https://img.shields.io/node/v/run-proxy-server.svg)](https://www.npmjs.com/package/run-proxy-server)
[![npm version](https://img.shields.io/npm/v/run-proxy-server.svg)](https://www.npmjs.com/package/run-proxy-server)
[![downloads](https://img.shields.io/npm/dm/run-proxy-server.svg)](https://www.npmjs.com/package/run-proxy-server)
[![size](https://img.shields.io/bundlephobia/minzip/run-proxy-server.svg)](https://bundlephobia.com/package/run-proxy-server)
[![license](https://img.shields.io/npm/l/run-proxy-server.svg)](https://www.npmjs.com/package/run-proxy-server)
[![github-ci](https://github.com/piecioshka/run-proxy-server/actions/workflows/ci.yml/badge.svg)](https://github.com/piecioshka/run-proxy-server/actions/workflows/ci.yml)
<!-- prettier-ignore-end -->

Simple CLI tool to run a local HTTP/HTTPS proxy server with built-in caching, powered by vanilla Node.js.

![](demo/run-proxy-server.gif)

> Give a ⭐️ if this project helped you!

## Features

- 🚀 Create a local proxy server for HTTP or HTTPS targets (served over HTTP, or HTTPS with `--https`)
- ⚡ Cache proxied responses to avoid redundant network requests
- 💾 Cache stored in `~/.cache/run-proxy-server`, keyed by a SHA-256 hash of the full URL
- 🧰 Supports a denylist to exclude specific URLs or patterns from caching
- 🎯 Denylist patterns support wildcards (`*`)
- 🔒 Only `GET` responses are cached; `Set-Cookie`, `Cache-Control: private/no-store`, authorized requests and 5xx are always fetched fresh
- 🏠 Listens on loopback (`127.0.0.1`) only unless you opt in with `--host`

## Quick Start

### Install

```bash
npm install -g run-proxy-server
```

Or run without installing:

```bash
npx run-proxy-server https://example.com --port 8000
```

### HTTP

The proxy listens on plain HTTP by default, whatever the protocol of the target. An `https://` target is fetched over HTTPS, and you talk to the proxy over HTTP:

```bash
run-proxy-server https://example.com --port 8000
```

Then make requests to the proxy:

```bash
curl http://localhost:8000/
```

### HTTPS

To serve the proxy itself over HTTPS, generate a local certificate once:

```bash
run-proxy-server --setup-https
# or
npx run-proxy-server --setup-https
```

This creates `key.pem` and `cert.pem` in `$XDG_CONFIG_HOME/run-proxy-server/certs` (falling back to `~/.config/run-proxy-server/certs`). The certificates belong to the user, not to the package, so a global reinstall does not wipe them.

Then start the proxy with `--https` (works for both `http://` and `https://` targets):

```bash
run-proxy-server https://example.com --port 8443 --https

# -k: the certificate is self-signed
curl -k https://localhost:8443/
```

If you prefer manual certificate creation instead of `--setup-https`, you can run:

```bash
mkdir -p ~/.config/run-proxy-server/certs
openssl req -x509 -newkey rsa:2048 -keyout ~/.config/run-proxy-server/certs/key.pem -out ~/.config/run-proxy-server/certs/cert.pem -days 365 -nodes -subj "/CN=localhost"
```

> **Note:** Browsers will show a security warning for self-signed certificates - this is expected in local development. For production, use a certificate from a trusted CA (e.g. [Let's Encrypt](https://letsencrypt.org/)).

> [!IMPORTANT]
>
> **Upgrading from 1.x:** up to 1.2.0 an `https://` target switched the proxy to HTTPS on its own (and failed without certificates). Since 2.0.0 the proxy always listens on HTTP unless you pass `--https`. If you ran `run-proxy-server https://... --port 8443` with certificates from `--setup-https` and connect to `https://localhost:8443`, add `--https` to the command. The proxy prints a reminder when it finds those certificates but runs without `--https`.

## Options

| Argument/Option | Required | Default | Description |
| --- | --- | --- | --- |
| `URL` | yes | - | Target URL to proxy requests to; its path is kept as a base (`http://host/base` maps `/a` to `/base/a`) |
| `--host` | no | `127.0.0.1` | Interface to listen on (`0.0.0.0` exposes the proxy to the network) |
| `--port` | no | `8000` | Port for the local proxy server (integer 1-65535) |
| `--https` | no | `false` | Serve the proxy over HTTPS with the certificates from `--setup-https`; without it the proxy listens on HTTP |
| `--denylist` | no | - | Comma-separated URL patterns to exclude from cache |
| `--no-cache` | no | `false` | Disable cache reads and writes for this process |
| `--clear-cache` | no | `false` | Remove all cached responses and exit |
| `--setup-https` | no | `false` | Generate local HTTPS certificates and exit |
| `-h`, `--help` | no | - | Show usage and exit |
| `-v`, `--version` | no | - | Show the installed version and exit |

Invalid arguments (a port outside 1-65535, a target that is not an absolute `http://` or `https://` URL) and a port that is already taken end with a one-line message on stderr and exit code 1.

## Examples

### Proxy an API with caching

```bash
run-proxy-server https://api.github.com --port 8000

# First request - proxied and cached
curl http://localhost:8000/users/octocat

# Second request - served from cache (no network call)
curl http://localhost:8000/users/octocat
```

### Proxy a sub-path of the target

The path of the target URL is a base for every request, with or without a trailing slash:

```bash
run-proxy-server https://example.com/docs --port 8000

# Fetches https://example.com/docs/guide?page=2
curl "http://localhost:8000/guide?page=2"
```

### Exclude dynamic endpoints from cache

```bash
run-proxy-server https://example.com --port 8000 --denylist "*/api/*,*.json"

# API calls are never cached (always fresh)
curl http://localhost:8000/api/users

# Static assets are cached
curl http://localhost:8000/index.html
```

### Expose the proxy to other devices

By default the proxy listens on loopback (`127.0.0.1`) only, because it replays cached responses to every client. Opt in explicitly when you need it on the network:

```bash
run-proxy-server https://example.com --host 0.0.0.0 --port 8000
```

### Disable cache entirely for a run

```bash
run-proxy-server https://example.com --port 8000 --no-cache

# Every request is fetched from upstream (cache is bypassed)
curl http://localhost:8000/
```

### Denylist pattern syntax

Patterns are matched against the full URL. `*` matches any characters.

| Pattern                     | Matches                               |
| --------------------------- | ------------------------------------- |
| `*.json`                    | `https://example.com/data.json`       |
| `*/api/*`                   | `https://example.com/api/users`       |
| `*/admin/*`                 | `https://example.com/admin/dashboard` |
| `https://cdn.example.com/*` | `https://cdn.example.com/image.png`   |

Multiple patterns are separated by commas:

```bash
--denylist "*/api/*,*.json,*/admin/*"
```

## Cache

Responses live in `$XDG_CACHE_HOME/run-proxy-server`, falling back to `~/.cache/run-proxy-server`. The cache belongs to the user, not to the package - installed globally, the package directory sits inside `node_modules`, which is read-only in many setups and wiped on every reinstall.

- **First request**: proxied to the target, response saved to the cache
- **Subsequent requests**: served directly from the cache
- **Only `GET`**: `HEAD`, `POST` and other methods always go upstream and are never stored
- **Never stored**: responses with `Set-Cookie` or `Cache-Control: private` / `no-store`, responses to requests carrying `Authorization`, and 5xx errors
- **Redirects**: 3xx responses are passed to the client, not followed, and never cached. A `Location` on the target origin under the target path is rewritten to a path on the proxy (`https://example.com/docs/new` becomes `/new` for target `https://example.com/docs`); any other `Location` is passed unchanged
- **`Vary`**: each combination of the request headers named in `Vary` gets its own entry; `Vary: *` is never cached, and `Accept-Encoding` is ignored because the proxy always serves a decoded body
- **Denylisted URLs**: always fetched fresh, never cached
- **`--no-cache` mode**: cache is fully disabled (no reads and no writes)
- **Expiry**: entries are valid for 365 days; set `CACHE_TTL_HOURS` to change the window, or `0` to keep them forever

Each entry is a JSON file named after the first 32 hex characters of the SHA-256 hash of the URL. Binary bodies are stored base64-encoded.

```bash
# Keep responses for an hour instead of a year
CACHE_TTL_HOURS=1 run-proxy-server https://example.com
```

Clear the cache at any time:

```bash
run-proxy-server --clear-cache
# or
npx run-proxy-server --clear-cache
```

---

## Development

Run with auto-reload on file changes:

```bash
npm run dev -- https://example.com --port 8000
```

## Testing

```bash
npm test
```

Tests cover cache operations, denylist pattern matching, request handling (cache rules, hop-by-hop headers, binary bodies, 502/504 mapping), target paths, redirects and `Vary` against a local origin, an HTTP proxy in front of a self-signed HTTPS origin, `--https`, argument validation, CLI flags and certificate lookup across Node.js 20, 22, and 24.

Format and lint before committing:

```bash
npm run format:check
npm run lint
```

## 🤝 Contributing

Contributions, issues and feature requests are welcome!<br /> Feel free to check [issues page](https://github.com/piecioshka/run-proxy-server/issues/).

## License

[The MIT License](https://piecioshka.mit-license.org) @ 2026
