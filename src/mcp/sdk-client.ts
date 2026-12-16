import { setTimeout as delay } from "node:timers/promises";
import {
  Client,
  CLIENT_INFO_META_KEY,
  ProtocolError,
  ProtocolErrorCode,
  isInputRequiredResult,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  type CallToolRequestParams,
  type CallToolResult,
  type ClientOptions,
  type ElicitRequestFormParams,
  type InputRequiredResult,
  type Tool,
  type Transport
} from "@modelcontextprotocol/client";
import { Logger } from "../logger.ts";
import type { ServiceConfig, ServiceMetadata, ToolDefinition } from "../types.ts";
import { VERSION } from "../version.ts";
import type { DownstreamCallContext, McpClient } from "./client-types.ts";
import { FormElicitationBridge } from "./form-elicitation-bridge.ts";
import { downstreamValidator } from "./input-schema.ts";
import { SUPPORTED_MCP_PROTOCOL_VERSIONS } from "./versions.ts";

const MAX_RESTART_ATTEMPTS = 3;
const CONNECT_TIMEOUT_MS = 30_000;
const HTTP_PING_INTERVAL_MS = 10_000;
const HTTP_PING_TIMEOUT_MS = 5_000;
const HTTP_PING_FAILURE_LIMIT = 2;
const DEFAULT_CALL_TIMEOUT_MS = 120_000;
const MAX_DOWNSTREAM_TOOLS = 5_000;
const MAX_TOOL_CATALOG_BYTES = 5 * 1024 * 1024;

/** MCP 保留无前缀的进度与追踪字段，以及前缀第二段为 mcp 或 modelcontextprotocol 的命名空间。 */
const RESERVED_META_KEYS = new Set(["progressToken", "traceparent", "tracestate", "baggage"]);
const RESERVED_META_PREFIX = /^[^./]+\.(?:mcp|modelcontextprotocol)(?:\.[^/]+)?\//i;

/** 仅透传本次调用的扩展字段，保留原始客户端身份，其余协议字段由下游 SDK 管理。 */
function downstreamRequestMeta({ requestMeta, clientInfo }: DownstreamCallContext): CallToolRequestParams["_meta"] {
  const meta = Object.fromEntries(Object.entries(requestMeta ?? {}).filter(
    ([key]) => !RESERVED_META_KEYS.has(key) && !RESERVED_META_PREFIX.test(key)
  ));
  if (clientInfo) meta[CLIENT_INFO_META_KEY] = clientInfo;
  return Object.keys(meta).length ? structuredClone(meta) : undefined;
}

/**
 * Creates one fresh SDK transport for a downstream connection attempt.
 */
type SdkTransportFactory = () => Transport;

/**
 * Implements shared MCP SDK v2 client behavior for stdio and HTTP transports.
 */
export class SdkMcpClient implements McpClient {
  /**
   * Identifies this client in logs.
   */
  public readonly key: string;

  private readonly service: ServiceConfig;
  private readonly logger: Logger;
  private readonly transportFactory: SdkTransportFactory;
  private client: Client | null = null;
  private disposed = false;
  private connecting: Promise<void> | null = null;
  private restartAttempts = 0;
  private unavailableReason: string | null = null;
  private tools = new Map<string, Tool>();
  /** 与当前 SDK 连接绑定的最近一次完整目录。 */
  private metadata: ServiceMetadata | null = null;
  /** 透明模式的注册表刷新回调和当前现代协议订阅。 */
  private toolsChanged?: () => void;
  /** 只在非主动关闭时通知注册表。 */
  private connectionClosed?: () => void;
  /** 心跳只属于建立它的 HTTP 会话，切换连接时同时取消计时器和请求。 */
  private heartbeat?: AbortController;
  /** 在后台重连前向服务状态页说明下架原因，不阻止后续建连。 */
  private heartbeatFailure: string | null = null;
  /** HTTP 请求被明确拒绝时暂停自动补读，手动操作仍可重试。 */
  private requestRejected = false;
  private toolSubscription?: AbortController;
  private readonly formElicitationBridge = new FormElicitationBridge();

  /**
   * Creates a reusable SDK-backed downstream client.
   */
  public constructor(
    service: ServiceConfig,
    logger: Logger,
    transportFactory: SdkTransportFactory
  ) {
    this.service = structuredClone(service);
    this.key = service.serviceId;
    this.logger = logger;
    this.transportFactory = transportFactory;
  }

  /**
   * Indicates whether recovery attempts have been exhausted.
   */
  public get isUnavailable(): boolean {
    return this.unavailableReason !== null;
  }

  /** 暂时保留会话标识以便恢复时，服务仍然处于离线状态。 */
  public get isConnected(): boolean { return this.client !== null && !this.heartbeatFailure; }

  /** 配置热更新时可以沿用同一连接的有效目录。 */
  public get cachedMetadata(): ServiceMetadata | null { return this.metadata; }

  /** 旧协议表单占用下游连接，交接前须等下游处理完取消答复。 */
  public cancelParkedForm(): Promise<void> | undefined {
    return this.formElicitationBridge.cancelParkedForm();
  }

  /** 仅由显式启动或恢复操作重新启用连接。 */
  public activate(): void { this.disposed = false; }

  /** 进程重启次数耗尽或 HTTP 请求被拒绝时，停止后台重试。 */
  public get canRetryMetadata(): boolean {
    return !this.disposed && !this.isUnavailable && !this.requestRejected;
  }

  /** 切换工具监听时保留已建立的下游会话。 */
  public watchTools(listener?: () => void, onDisconnect = listener): void {
    const changed = Boolean(this.toolsChanged) !== Boolean(listener);
    this.toolsChanged = listener;
    this.connectionClosed = onDisconnect;
    // 手动重载配置时，也允许恢复此前被下游拒绝的订阅。
    if (this.client && (changed || (listener && !this.toolSubscription))) {
      this.configureToolSubscription(this.client);
    }
  }

  /** 旧版协议直接推送通知，现代协议通过 SDK 订阅目录变更。 */
  private configureToolSubscription(client: Client): void {
    this.toolSubscription?.abort();
    this.toolSubscription = undefined;
    if (!this.toolsChanged || !client.getServerCapabilities()?.tools?.listChanged
      || client.getProtocolEra() !== "modern") return;
    const subscription = new AbortController();
    this.toolSubscription = subscription;
    void this.listenForToolChanges(client, subscription.signal);
  }

  /** 订阅结束后退避重连；每次订阅得到确认时补读中断期间的目录。 */
  private async listenForToolChanges(client: Client, signal: AbortSignal): Promise<void> {
    let retryMs = 1000;
    while (!signal.aborted) {
      try {
        const subscription = await client.listen({ toolsListChanged: true }, { signal });
        if (signal.aborted) return;
        this.toolsChanged?.();
        retryMs = 1000;
        await subscription.closed;
      } catch (error) {
        if (!signal.aborted) this.logger.warn("downstream.tools_subscription_failed", {
          serviceId: this.key, message: String(error)
        });
        if (!signal.aborted && isHttpRequestRejected(error)) {
          this.toolSubscription = undefined;
          return;
        }
      }
      if (signal.aborted) return;
      await delay(retryMs, undefined, { signal, ref: false }).catch(() => undefined);
      retryMs = Math.min(retryMs * 2, 30_000);
    }
  }

  /** 返回重启次数耗尽或连续心跳失败的原因。 */
  public get unavailableMessage(): string | null {
    return this.unavailableReason ?? this.heartbeatFailure;
  }

  /** stdio 记录进程重启次数，HTTP 记录连续读取目录失败次数。 */
  public get restartCount(): number {
    return this.restartAttempts;
  }

  /**
   * Checks whether this client can be reused after config reload.
   */
  public matchesConfig(service: ServiceConfig): boolean {
    // 页面地址、名称及工具过滤由注册表处理，不应触发下游进程重启。
    return JSON.stringify(this.service.transport) === JSON.stringify(service.transport)
      && this.service.callTimeoutMs === service.callTimeoutMs;
  }

  /**
   * Establishes an SDK connection with the configured era negotiation policy.
   */
  public async ensureConnected(): Promise<void> {
    if (this.disposed) throw new Error(`Service '${this.key}' is stopped.`);
    if (this.client) {
      return;
    }
    if (this.unavailableReason) {
      throw new Error(this.unavailableReason);
    }
    if (this.connecting) {
      return this.connecting;
    }

    this.connecting = this.connectOnce();
    try {
      await this.connecting;
    } finally {
      this.connecting = null;
    }
  }

  /**
   * Closes the SDK client and clears lifecycle errors.
   */
  public async dispose(): Promise<void> {
    this.disposed = true;
    await this.connecting?.catch(() => undefined);
    this.restartAttempts = 0;
    this.unavailableReason = null;
    await this.disposeConnection();
  }

  /**
   * Refreshes server identity and the complete tool catalog.
   */
  public async getMetadata(): Promise<ServiceMetadata> {
    return this.executeWithRecovery("metadata", async (client) => {
      const tools = await this.requestToolsList(client);
      if (this.client !== client) throw new Error("Downstream connection changed while reading its catalog.");
      this.metadata = {
        protocolVersion: client.getNegotiatedProtocolVersion() ?? null,
        protocolEra: client.getProtocolEra() ?? null,
        serverInfo: toJsonObject(client.getServerVersion()),
        tools,
        refreshedAt: new Date().toISOString()
      };
      return this.metadata;
    });
  }

  /**
   * Lists the downstream tools using SDK caching and pagination behavior.
   */
  public async listTools(): Promise<ToolDefinition[]> {
    return this.executeWithRecovery("tools", (client) => this.requestToolsList(client));
  }

  /**
   * Calls a downstream tool while preserving cancellation, custom headers, and MRTR state.
   */
  public async callTool(
    name: string,
    args: Record<string, unknown>,
    context: DownstreamCallContext = {}
  ): Promise<CallToolResult | InputRequiredResult> {
    let client: Client | null = null;
    const timeout = this.service.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
    const executionFailure = (code: string, cause: Error) => new UnknownExecutionError(
      `Downstream tool '${name}' in service '${this.key}' failed (${code}, timeout ${timeout} ms). ` +
      "The execution status is unknown and the gateway did not replay it.",
      { cause }
    );
    try {
      client = await this.requireClient();
      const callClient = client;
      const meta = downstreamRequestMeta(context);
      const params: CallToolRequestParams = {
        name,
        arguments: args,
        ...(meta ? { _meta: meta } : {}),
        ...(context.inputResponses ? { inputResponses: context.inputResponses } : {}),
        ...(context.requestState !== undefined ? { requestState: context.requestState } : {})
      };
      const invoke = async (
        signal: AbortSignal, onExecutionUnknown = context.onExecutionUnknown
      ): Promise<CallToolResult | InputRequiredResult> => {
        const callSignal = combineWithTimeout(signal, timeout);
        const tool = this.tools.get(name);
        // 手动处理现代协议的确认轮次时，SDK 2.4 会过早校验中间结果。
        const finalOutput = callClient.getProtocolEra() === "modern" ? tool?.outputSchema : undefined;
        const validateOutput = finalOutput ? compileOutputSchema(name, finalOutput) : undefined;
        callSignal.throwIfAborted();
        context.lockSignal?.throwIfAborted();
        const result = await callClient.callTool(params, {
          signal: callSignal,
          timeout,
          allowInputRequired: true,
          toolDefinition: finalOutput && tool ? { ...tool, outputSchema: undefined } : tool
        }).catch(error => {
          // 调用取消、超时或传输中断均不能证明下游已停止。明确的协议拒绝无需暂停。
          const parkedRelease = context.lockSignal?.aborted && callSignal.reason === context.lockSignal.reason;
          const cause = normalizeError(error);
          if (parkedRelease || (!callSignal.aborted && isNonRetryable(cause))) throw cause;

          const code = callFailureCode(cause, signal, callSignal, context.lockSignal);
          const failure = executionFailure(code, cause);
          this.logger.warn("downstream.execution_unknown", { serviceId: this.key, toolName: name, timeoutMs: timeout, code });
          onExecutionUnknown?.(failure);
          throw failure;
        });
        if (validateOutput && !isInputRequiredResult(result) && !result.isError) {
          const checked = validateOutput(result.structuredContent);
          if (result.structuredContent === undefined || !checked.valid) {
            throw new ProtocolError(ProtocolErrorCode.InvalidParams,
              `Invalid structured output for '${name}': ${checked.errorMessage ?? "missing structuredContent"}`);
          }
        }
        return result as CallToolResult | InputRequiredResult;
      };
      if (client.getProtocolEra() === "legacy") {
        return await this.formElicitationBridge.execute(name, args, context, invoke);
      }
      const result = await invoke(context.signal ?? new AbortController().signal);
      return result as CallToolResult | InputRequiredResult;
    } catch (error) {
      const normalized = normalizeError(error);
      if (this.isSessionExpired(normalized, client)) {
        await this.disposeConnection(client);
        throw new Error(
          `Downstream session expired while calling '${name}'; the gateway did not replay it. The next call will reconnect. ${normalized.message}`,
          { cause: normalized }
        );
      }
      if (isNonRetryable(normalized) || context.signal?.aborted) {
        throw normalized;
      }
      await this.disposeConnection(client);
      if (normalized instanceof UnknownExecutionError) throw normalized;
      // 旧协议下 SDK 先通知连接关闭，表单桥可能早于请求的拒绝回调返回。
      if (normalized instanceof SdkError && normalized.code === SdkErrorCode.ConnectionClosed) {
        throw executionFailure(normalized.code, normalized);
      }
      throw new Error(
        `Downstream tool '${name}' failed; execution status is unknown and the gateway did not replay it. ${normalized.message}`,
        { cause: normalized }
      );
    }
  }

  /** 判断传输层是否明确报告当前会话已失效，默认传输不作此判断。 */
  protected isSessionExpired(_error: Error, _client: Client | null): boolean {
    return false;
  }

  /**
   * Connects one fresh SDK client and transport.
   */
  private async connectOnce(): Promise<void> {
    await this.connectCandidate(this.transportFactory);
  }

  /**
   * Connects one transport candidate with its own protocol negotiation policy.
   */
  private async connectCandidate(transportFactory: SdkTransportFactory): Promise<void> {
    const options: ClientOptions = {
      jsonSchemaValidator: downstreamValidator,
      supportedProtocolVersions: [...SUPPORTED_MCP_PROTOCOL_VERSIONS],
      capabilities: {
        elicitation: {
          form: {}
        }
      },
      versionNegotiation: {
        mode: "auto",
        probe: {
          timeoutMs: 5_000
        }
      },
      inputRequired: {
        autoFulfill: false,
        maxRounds: 8
      }
    };
    const client = new Client({ name: "mcp-gateway", version: VERSION }, options);
    client.setNotificationHandler("notifications/tools/list_changed", () => {
      if (this.client === client) this.toolsChanged?.();
    });
    client.setRequestHandler("elicitation/create", async (request, context) => {
      const params = request.params as ElicitRequestFormParams;
      return this.formElicitationBridge.handle(params, context.mcpReq.signal);
    });
    client.onerror = (error) => {
      this.logger.warn("downstream.sdk_error", {
        serviceId: this.key,
        message: error.message
      });
    };
    client.onclose = () => {
      // 能正常列出工具却反复退出的进程，也必须受 stdio 重启次数限制。
      if (this.client === client && !this.disposed && this.metadata && this.service.transport.type === "stdio") {
        if (this.restartAttempts >= MAX_RESTART_ATTEMPTS) {
          this.unavailableReason = `Service '${this.key}' exited after ${MAX_RESTART_ATTEMPTS} restart attempts.`;
        } else {
          this.restartAttempts += 1;
        }
      }
      this.clearConnection(client);
    };

    const transport = transportFactory();
    try {
      await client.connect(transport, { timeout: CONNECT_TIMEOUT_MS });
      if (this.disposed) {
        await client.close();
        throw new Error(`Service '${this.key}' is stopped.`);
      }
      this.client = client;
      if (this.service.transport.type === "http") this.startHeartbeat(client);
      this.configureToolSubscription(client);
      this.logger.info("downstream.connected", {
        serviceId: this.key,
        protocolEra: client.getProtocolEra(),
        protocolVersion: client.getNegotiatedProtocolVersion()
      });
    } catch (error) {
      await client.close().catch(() => undefined);
      throw error;
    }
  }

  /** 独立检查空闲 HTTP 会话，不占用注册表的重载队列，也不重放工具请求。 */
  private startHeartbeat(client: Client): void {
    this.heartbeatFailure = null;
    const controller = new AbortController();
    this.heartbeat = controller;
    const { signal } = controller;
    let failures = 0;
    let pending = false;
    const timer = setInterval(async () => {
      if (pending || signal.aborted || this.disposed || this.client !== client) return;
      pending = true;
      try {
        const options = { timeout: HTTP_PING_TIMEOUT_MS, signal };
        // 现代协议没有 ping，使用握手时已成功的只读发现请求确认服务仍能响应。
        if (client.getProtocolEra() === "modern") await client.discover(options);
        else await client.ping(options);
        failures = 0;
      } catch (error) {
        if (signal.aborted || this.disposed || this.client !== client) return;
        // 部分下游未实现 ping，协议层明确返回“方法不存在”仍表明服务在线。
        if (client.getProtocolEra() === "legacy" && error instanceof ProtocolError
          && error.code === ProtocolErrorCode.MethodNotFound) {
          failures = 0;
          return;
        }
        failures += 1;
        const cause = normalizeError(error);
        this.logger.warn("downstream.heartbeat_failed", { serviceId: this.key, failures, message: cause.message });
        if (failures < HTTP_PING_FAILURE_LIMIT) return;
        this.heartbeatFailure = `HTTP 心跳连续失败 ${failures} 次：${cause.message}`;
        const expired = this.isSessionExpired(cause, client);
        this.requestRejected = !expired && isHttpRequestRejected(cause);
        // 旧版单会话服务不接受重复初始化。网络中断时撤下工具，保留会话供只读恢复。
        if (!expired && !this.requestRejected && client.getProtocolEra() === "legacy" && client.transport?.sessionId) {
          controller.abort();
          this.metadata = null;
          this.tools.clear();
          this.connectionClosed?.();
          return;
        }
        await this.disposeConnection(client);
      } finally {
        pending = false;
      }
    }, HTTP_PING_INTERVAL_MS);
    timer.unref();
    signal.addEventListener("abort", () => clearInterval(timer), { once: true });
  }

  /**
   * Returns the connected client after awaiting any in-flight connection.
   */
  private async requireClient(): Promise<Client> {
    await this.ensureConnected();
    if (!this.client) {
      throw new Error(`Downstream service '${this.key}' is not connected.`);
    }
    return this.client;
  }

  /**
   * Fetches and stores full SDK tool definitions without simplifying JSON Schema.
   */
  private async requestToolsList(client: Client): Promise<ToolDefinition[]> {
    const result = await client.listTools(undefined, {
      cacheMode: this.toolsChanged || this.heartbeatFailure ? "refresh" : "use",
      timeout: this.heartbeatFailure ? HTTP_PING_TIMEOUT_MS : undefined
    });
    if (this.client !== client) throw new Error("Downstream connection changed while listing tools.");
    if (result.tools.length > MAX_DOWNSTREAM_TOOLS) {
      throw new ResourceLimitError(`Service '${this.key}' returned more than ${MAX_DOWNSTREAM_TOOLS} tools.`);
    }
    if (Buffer.byteLength(JSON.stringify(result.tools), "utf8") > MAX_TOOL_CATALOG_BYTES) {
      throw new ResourceLimitError(`Service '${this.key}' returned a tool catalog larger than ${MAX_TOOL_CATALOG_BYTES} bytes.`);
    }
    this.tools = new Map(result.tools.map((tool) => [tool.name, tool]));
    return result.tools.map(normalizeToolDefinition);
  }

  /**
   * 重试只读元数据请求的传输或会话错误，保留其他协议及 HTTP 错误。
   */
  private async executeWithRecovery<T>(
    read: "metadata" | "tools",
    operation: (client: Client) => Promise<T>
  ): Promise<T> {
    const http = this.service.transport.type === "http";
    let renewedSession = false;
    while (true) {
      if (this.unavailableReason) {
        throw new Error(this.unavailableReason);
      }
      let client: Client | null = null;
      try {
        client = await this.requireClient();
        const result = await operation(client);
        if (http) {
          this.restartAttempts = 0;
          this.requestRejected = false;
          if (this.heartbeatFailure && client === this.client) this.startHeartbeat(client);
        }
        return result;
      } catch (error) {
        const normalized = normalizeError(error);
        const expired = this.isSessionExpired(normalized, client);
        if (http) {
          // 已失效的旧会话允许立即换一次，其他连接错误交给注册表退避重试。
          // 注册表读取被拒绝时撤下旧目录并停止订阅，单次工具查询保留会话。
          this.requestRejected = !expired && isHttpRequestRejected(normalized);
          const resuming = client && this.heartbeatFailure && client === this.client;
          if (expired || (!resuming && !isNonRetryable(normalized)) || (read === "metadata" && this.requestRejected)) {
            await this.disposeConnection(client);
          }
          if (expired && !renewedSession) {
            renewedSession = true;
            continue;
          }
          this.restartAttempts += 1;
          throw normalized;
        }
        if (isNonRetryable(normalized)) {
          throw normalized;
        }
        await this.disposeConnection(client);
        if (this.restartAttempts >= MAX_RESTART_ATTEMPTS) {
          this.unavailableReason = `Service '${this.key}' is unavailable after ${MAX_RESTART_ATTEMPTS} restart attempts. Last error: ${normalized.message}`;
          throw new Error(this.unavailableReason);
        }
        this.restartAttempts += 1;
        this.logger.warn("downstream.restart_attempt", {
          serviceId: this.key,
          attempt: this.restartAttempts,
          message: normalized.message
        });
      }
    }
  }

  /**
   * 关闭失败请求所属的连接，避免旧请求误关闭已经建立的新连接。
   */
  private async disposeConnection(expectedClient?: Client | null): Promise<void> {
    const client = this.client;
    if (expectedClient !== undefined && client !== expectedClient) {
      return;
    }
    if (client) {
      this.clearConnection(client);
      await client.close().catch(() => undefined);
    }
  }

  /** 清理当前连接的派生状态；已替换连接的关闭事件不影响新连接。 */
  private clearConnection(client: Client): void {
    if (this.client !== client) {
      return;
    }
    this.formElicitationBridge.reset(new SdkError(
      SdkErrorCode.ConnectionClosed, `Downstream service '${this.key}' connection was closed.`
    ));
    this.heartbeat?.abort();
    this.heartbeat = undefined;
    this.toolSubscription?.abort();
    this.toolSubscription = undefined;
    this.client = null;
    this.tools.clear();
    this.metadata = null;
    if (!this.disposed) this.connectionClosed?.();
  }
}

/** 在发送调用前检查契约，使无效声明以协议错误返回并保留当前连接。 */
function compileOutputSchema(name: string, schema: NonNullable<Tool["outputSchema"]>) {
  try {
    return downstreamValidator.getValidator(schema);
  } catch (error) {
    throw new ProtocolError(ProtocolErrorCode.InvalidParams,
      `Tool '${name}' has an invalid outputSchema: ${normalizeError(error).message}`);
  }
}

/**
 * Preserves the complete MCP tool definition in the gateway metadata view.
 */
function normalizeToolDefinition(tool: Tool): ToolDefinition {
  return {
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: tool.inputSchema,
    outputSchema: tool.outputSchema ?? null,
    annotations: tool.annotations,
    icons: tool.icons,
    execution: tool.execution,
    _meta: tool._meta
  };
}

/**
 * Converts optional SDK identity values to the gateway JSON object type.
 */
function toJsonObject(input: Record<string, unknown> | undefined): Record<string, unknown> | null {
  return input ?? null;
}

/**
 * Prevents protocol and explicit HTTP failures from being disguised as reconnects.
 */
function isNonRetryable(error: Error): boolean {
  if (error instanceof ProtocolError || error instanceof ResourceLimitError) {
    return true;
  }
  return error instanceof SdkHttpError && error.status >= 400 && error.status < 500;
}

/** 明确的参数和鉴权拒绝应等待人工重连或配置重载，旧会话失效由调用方优先处理。 */
function isHttpRequestRejected(error: unknown): boolean {
  return error instanceof SdkHttpError && [400, 401, 403].includes(error.status);
}

class ResourceLimitError extends Error {}

/** 已包含本次调用的公开诊断，原始错误仅保留在 cause 中。
 * @author chenjd
 * @created 2026-12-16 14:38:38
 */
class UnknownExecutionError extends Error {}

/** SDK 也会将主动取消包装成 REQUEST_TIMEOUT，以最先触发的信号为准。 */
function callFailureCode(error: Error, signal: AbortSignal, callSignal: AbortSignal, lock?: AbortSignal): string {
  if (callSignal.aborted) {
    if (callSignal.reason !== signal.reason) return SdkErrorCode.RequestTimeout;
    if (signal.reason instanceof SdkError && signal.reason.code === SdkErrorCode.ConnectionClosed) return signal.reason.code;
    return lock?.aborted ? "LOCK_ENDED" : "UPSTREAM_CANCELLED";
  }
  return error instanceof SdkError ? error.code : error.name;
}

/**
 * Normalizes unknown thrown values into Error instances.
 */
function normalizeError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/**
 * Applies the configured deadline while preserving caller cancellation.
 */
function combineWithTimeout(signal: AbortSignal, timeoutMs: number): AbortSignal {
  return AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
}
