English | [简体中文](./README_zh.md)

# MCP Gateway

Discover and call tools from multiple MCP services through one endpoint. Supports stdio and Streamable HTTP with MCP `2026-07-28`, `2025-11-25`, and `2025-06-18`. Legacy `/sse` endpoints are unsupported.

## Quick Start

Requires Node.js 24 or later.

```bash
npm install -g @jadchene/mcp-gateway-service
```

Create `config.json` and replace `your-mcp-service` with the command for an installed downstream server. See [config.example.json](./config.example.json) for additional options and an HTTP example.

```json
{
  "services": [
    {
      "serviceId": "local-tools",
      "name": "Local Tools",
      "transport": { "type": "stdio", "command": "your-mcp-service" }
    }
  ]
}
```

### Stdio

The client starts the gateway. Run the command for your client with an absolute config path, such as `C:/mcp/gateway/config.json` on Windows.

```bash
# Codex
codex mcp add gateway -- mcp-gateway-service --config /absolute/path/config.json

# Claude Code
claude mcp add gateway -- mcp-gateway-service --config /absolute/path/config.json
```

### Streamable HTTP

To share one gateway across clients, start the server once and connect each client to it.

```bash
mcp-gateway-service --http --config ./config.json
```

In another terminal, run the command for your client.

```bash
# Codex
codex mcp add gateway --url http://127.0.0.1:3000/mcp

# Claude Code
claude mcp add --transport http gateway http://127.0.0.1:3000/mcp
```

Binding to a non-loopback address requires a bearer token. The gateway reads `MCP_GATEWAY_AUTH_TOKEN` by default.

## Gateway Tools

- **Routing (default)** — Call downstream tools on demand with `gateway_call_tool`.
- **Transparent** — Set `"transparentTools": true` at the top level to search and call downstream tools directly.

Use `gateway_list_services` to check services and the current mode, or `gateway_get_service` for one service's status. See the [MCP Gateway Skill](./skills/mcp-gateway/SKILL.md) for discovery and calling instructions.

Both modes forward `clientInfo` and custom `params._meta` fields such as `threadId` to downstream services, including remote HTTP servers. Connect only to trusted services.

## Config File

The gateway reloads saved changes automatically and keeps the last valid configuration if a reload fails.

| Service field | Usage |
| --- | --- |
| `serviceId` | Unique service ID. |
| `confirmationRequiredTools` | Require confirmation for matching tool names. Matches are case-sensitive. `*` matches any number of characters and `?` matches one. |
| `disabledTools` | Hide and block tools using the same patterns. Takes precedence over confirmation rules. |
| `transport.cwd`, `transport.args` | Prefer absolute paths. Relative working directories resolve from the gateway process directory. |
| `transport.env`, `transport.envAllowlist` | Set values or allow named variables through. `transport.inheritEnv: true` inherits the full environment. Config strings do not expand `${VAR}`. |

For Codex automatic review of gateway confirmations, set `"codexAutoReview": true` on the service and start Codex with `codex -c approvals_reviewer=auto_review`. Configure downstream approvals separately.

### Exclusive services

Services are shared by default. Add these fields to a service to limit access to one session at a time. Locks apply to one `serviceId` within one gateway process.

```json
{
  "exclusive": true,
  "lockIdleTimeoutSeconds": 300
}
```

The client must supply a unique, stable `params._meta.threadId` per session. Acquire the lock with `gateway_try_lock` before the task and release it with `gateway_release_lock` afterward. Locks expire after 300 idle seconds by default. Active calls do not count as idle.

### Web configuration

```bash
mcp-gateway-service --config ./config.json --web --web-port 3100
```

The Web UI is off by default, binds only to `127.0.0.1`, and requires no token. `--web` and `--no-web` override `web.enabled`. Restart the gateway after changing the port or turning the UI on or off.

### CLI Options

| Option | Usage | Default |
| --- | --- | --- |
| `--config <path>` | Config file | `MCP_GATEWAY_CONFIG`, then `./config.json` |
| `--http` | Enable HTTP alongside stdio | Off |
| `--host`, `--port`, `--path` | HTTP address, port, and path | `127.0.0.1`, `3000`, `/mcp` |
| `--auth-token-env <name>` | Bearer token environment variable | `MCP_GATEWAY_AUTH_TOKEN` |
| `--http-admin-tools` | Expose the management tool over HTTP. Requires a bearer token. | Off |
| `--max-concurrent-requests <n>` | Separate limits for ordinary requests, notification streams, and lock waits | `64` each |
| `--max-request-body-bytes <n>` | Request body size in bytes, up to 64 MiB | `16777216` (16 MiB) |
| `--max-legacy-sessions <n>` | Legacy HTTP session limit | `256` |
| `--version`, `-v` | Show the installed version | — |

## Downstream disconnects and recovery

- **Missing tools** — The gateway retries HTTP connections automatically. For stdio, it attempts up to three restarts after a process exits. It republishes tools on recovery without replaying failed calls. If Codex still lists stale tools, reload MCP and start a new thread.
- **Connection rejected** — Check the URL and credentials, then save the config or connect manually under **服务状态**.
- **Unknown execution status** — Verify that the downstream operation has stopped, then restart or reconnect the service under **服务状态**. If the Web UI is disabled, restart the gateway. Calling `gateway_manage_service` with `reconnect` leaves the suspension in place.

## Development

Run `npm install` and `npm run verify` in the repository root. Start the development server with `npm run dev -- --config ./config.json`.

[MIT](./LICENSE)
