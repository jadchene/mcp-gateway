import type {
  CallToolResult,
  ElicitRequestFormParams,
  ElicitResult,
  InputRequiredResult
} from "@modelcontextprotocol/client";
import type { ServiceConfig, ServiceMetadata, ToolDefinition } from "../types.ts";

/**
 * Carries request-scoped modern MCP context through the gateway proxy.
 */
export interface DownstreamCallContext {
  /**
   * Cancels only the active downstream call.
   */
  signal?: AbortSignal;
  /**
   * Declares the upstream client's capabilities for this request.
   */
  clientCapabilities?: Record<string, unknown>;
  /** 当前调用的原始上游客户端身份，随请求传递给下游。 */
  clientInfo?: Record<string, unknown>;
  /**
   * Carries MRTR input responses from the upstream retry.
   */
  inputResponses?: Record<string, unknown>;
  /**
   * Carries opaque MRTR state from the preceding downstream result.
   */
  requestState?: string;
  /**
   * Forwards a 2025-era downstream form request to a 2025-era upstream client.
   */
  elicitForm?: (params: ElicitRequestFormParams, signal: AbortSignal) => Promise<ElicitResult>;
}

/**
 * Represents a complete downstream tool result or a modern MRTR continuation.
 */
export type DownstreamToolResult = CallToolResult | InputRequiredResult;

/**
 * Describes the transport-independent downstream MCP client contract.
 */
export interface McpClient {
  /**
   * Returns a stable key for logs.
   */
  readonly key: string;
  /** 当前协议连接是否仍然存在。 */
  readonly isConnected: boolean;
  /** 当前连接最近一次读成功的目录，连接关闭即清除。 */
  readonly cachedMetadata: ServiceMetadata | null;
  /** 允许已显式停止的客户端重新建立连接。 */
  activate(): void;
  /** 目录订阅与断线处理分开，路由模式可只监听断线。 */
  watchTools(listener?: () => void, onDisconnect?: () => void): void;
  /** 自动补读是否允许继续，避免重复发送被拒绝的请求。 */
  readonly canRetryMetadata: boolean;
  /**
   * Indicates whether the service has become unavailable after recovery exhaustion.
   */
  readonly isUnavailable: boolean;
  /** 最近一次断线或停止自动恢复的原因。 */
  readonly unavailableMessage: string | null;
  /** stdio 的进程重启次数或 HTTP 的连续目录读取失败次数。 */
  readonly restartCount: number;
  /**
   * Checks whether the current client still matches a desired service config.
   */
  matchesConfig(service: ServiceConfig): boolean;
  /**
   * Ensures that the downstream transport is connected and initialized.
   */
  ensureConnected(): Promise<void>;
  /**
   * Stops the downstream transport and clears runtime error state.
   */
  dispose(): Promise<void>;
  /**
   * Refreshes downstream metadata.
   */
  getMetadata(): Promise<ServiceMetadata>;
  /**
   * Lists tools exposed by the downstream service.
   */
  listTools(): Promise<ToolDefinition[]>;
  /**
   * Calls one downstream tool with the provided arguments.
   */
  callTool(name: string, args: Record<string, unknown>, context?: DownstreamCallContext): Promise<DownstreamToolResult>;
}
