[English](./README.md) | 简体中文

# MCP Gateway

通过一个入口访问多个 MCP 服务，按需查找和调用工具。支持 stdio 和 Streamable HTTP，兼容 MCP `2026-07-28`、`2025-11-25` 和 `2025-06-18`，不支持旧版 `/sse`。

## 快速开始

需要 Node.js 24 或更高版本。

```bash
npm install -g @jadchene/mcp-gateway-service
```

创建 `config.json`，将 `your-mcp-service` 换成已安装的下游服务命令。更多参数和 HTTP 下游示例见 [config.example.json](./config.example.json)。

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

由客户端启动网关。选择对应命令，将配置文件路径换成绝对路径（如 `C:/mcp/gateway/config.json`）。

```bash
# Codex
codex mcp add gateway -- mcp-gateway-service --config /absolute/path/config.json

# Claude Code
claude mcp add gateway -- mcp-gateway-service --config /absolute/path/config.json
```

### Streamable HTTP

多个客户端共享一个网关时，启动一次服务，再分别连接。

```bash
mcp-gateway-service --http --config ./config.json
```

在另一终端按客户端选择一条命令。

```bash
# Codex
codex mcp add gateway --url http://127.0.0.1:3000/mcp

# Claude Code
claude mcp add --transport http gateway http://127.0.0.1:3000/mcp
```

监听非回环地址时必须设置 Bearer Token，默认读取环境变量 `MCP_GATEWAY_AUTH_TOKEN`。

## 网关工具

- **路由模式（默认）** 通过 `gateway_call_tool` 按需调用下游工具。
- **透明模式** 在配置顶层设置 `"transparentTools": true`，即可搜索并直接调用下游工具。

用 `gateway_list_services` 查看服务和当前模式，用 `gateway_get_service` 查看单个服务的状态。工具发现和调用流程见 [MCP Gateway Skill](./skills/mcp-gateway/SKILL.md)。

两种模式都会向下游转发 `clientInfo` 和 `params._meta` 中的自定义字段（如 `threadId`）。远程 HTTP 服务也会收到这些信息，请仅连接可信服务。

## 配置文件

保存后自动重载，配置无效时保留上次有效配置。

| 服务字段 | 用途 |
| --- | --- |
| `serviceId` | 服务唯一标识。 |
| `confirmationRequiredTools` | 调用前需确认的工具。按原始工具名区分大小写，`*` 匹配任意数量字符，`?` 匹配单个字符。 |
| `disabledTools` | 按同样规则隐藏并禁止调用，优先于确认规则。 |
| `transport.cwd`、`transport.args` | 建议使用绝对路径。相对工作目录以网关进程目录为基准。 |
| `transport.env`、`transport.envAllowlist` | 指定变量值或允许继承的变量名。`transport.inheritEnv: true` 继承完整环境。配置字符串不展开 `${VAR}`。 |

要让 Codex 自动审查网关确认请求，在服务上设置 `"codexAutoReview": true`，用 `codex -c approvals_reviewer=auto_review` 启动 Codex。下游审批单独配置。

### 会话独占

服务默认共享。在对应服务中添加以下字段后，同一网关进程内的同一 `serviceId` 同时只允许一个会话调用。

```json
{
  "exclusive": true,
  "lockIdleTimeoutSeconds": 300
}
```

客户端须为每个会话提供唯一且稳定的 `params._meta.threadId`。任务开始前用 `gateway_try_lock` 获取锁，结束后用 `gateway_release_lock` 释放。默认空闲 300 秒自动释放，调用执行期间不计时。

### Web 配置页面

```bash
mcp-gateway-service --config ./config.json --web --web-port 3100
```

Web 默认关闭，仅监听 `127.0.0.1`，无需令牌。`--web` 和 `--no-web` 优先于 `web.enabled`。更改开关或端口后须重启网关。

### 启动参数

| 参数 | 用途 | 默认值 |
| --- | --- | --- |
| `--config <path>` | 配置文件 | `MCP_GATEWAY_CONFIG`，其次为 `./config.json` |
| `--http` | 在 stdio 之外启用 HTTP | 关闭 |
| `--host`、`--port`、`--path` | HTTP 地址、端口和路径 | `127.0.0.1`、`3000`、`/mcp` |
| `--auth-token-env <name>` | Bearer Token 环境变量 | `MCP_GATEWAY_AUTH_TOKEN` |
| `--http-admin-tools` | 通过 HTTP 开放管理工具，须配置 Bearer Token | 关闭 |
| `--max-concurrent-requests <n>` | 普通请求、通知长连接、等锁请求各自的并发上限 | `64` |
| `--max-request-body-bytes <n>` | 请求体字节上限，最多 64 MiB | `16777216`（16 MiB） |
| `--max-legacy-sessions <n>` | 旧版 HTTP 会话上限 | `256` |
| `--version`、`-v` | 查看版本 | — |

## 下游断线与恢复

- **工具消失** 网关自动重连 HTTP 下游或重启已退出的 stdio 进程（最多 3 次）。恢复后重新发布工具，不重放失败的调用。若 Codex 仍显示旧工具，重新加载 MCP 并打开新会话。
- **连接被拒绝** 检查地址和凭据，保存配置或在 Web「服务状态」页手动连接。
- **执行状态未知** 先确认下游操作已停止，再到 Web「服务状态」页重启或重连服务。未启用 Web 时重启网关。`gateway_manage_service` 的 `reconnect` 无法解除暂停。

## 开发

在仓库根目录运行 `npm install` 和 `npm run verify`，再用 `npm run dev -- --config ./config.json` 启动开发服务。

[MIT](./LICENSE)
