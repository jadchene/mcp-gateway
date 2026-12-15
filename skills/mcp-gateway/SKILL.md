---
name: mcp-gateway
description: Use when discovering or calling downstream tools through MCP Gateway without loading every tool schema.
---

# MCP Gateway

## Calling tools

Reuse known service IDs and tools. If the service ID or mode is unclear, check `gateway_list_services` for `serviceId` and `transparentTools`.

- **Transparent (`true`)** — Search by service ID and action if needed. Use the published tool's own arguments.
- **Routing (`false`)** — Pass `serviceId`, `toolName`, and `arguments` to `gateway_call_tool`. Use `{}` for no arguments. Find missing names with `gateway_list_tools`. Check unfamiliar or safety-sensitive arguments with `includeSchema: true` or `gateway_get_tool_schema`. In a partial batch result, resolve only the names in `errors`.

## Exclusive services

In either mode, lock the service before the first call if the tool description requires it or the service reports `exclusive: true`. If unsure, check `gateway_get_service`.

1. Call `gateway_try_lock` with `serviceId`. Optional `waitSeconds` sets the maximum wait (default 0). Proceed only on `acquired: true`.
2. Hold the lock across task steps. If it expires, discard pending continuations, reacquire the lock, and verify the current state before continuing.
3. After all calls finish, release any lock you still hold, even on failure. Call `gateway_release_lock` once with the same `serviceId`.

## Results and recovery

- For `input_required`, use the client's continuation flow with the actual responses and the latest `requestState` if supplied. Exclusive services issue a single-use token for each round.
- Check gateway and downstream errors. If execution status is unknown, stop using the service. Ask the operator to verify that the operation has stopped before restoring service. Do not retry automatically.
- Use `gateway_manage_service` only when explicitly requested. `reconnect` preserves the config and any suspension. `enable` and `disable` persist changes.
