import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { setImmediate as flush, setTimeout as delay } from "node:timers/promises";
import { Client, SdkHttpError } from "@modelcontextprotocol/client";
import { NodeStreamableHTTPServerTransport, toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { ConfigLoader, validateGatewayConfig } from "../src/config.ts";
import { Logger } from "../src/logger.ts";
import { StreamableHttpClient } from "../src/mcp/http-client.ts";
import { ServiceRegistry } from "../src/service-registry.ts";
import type { ServiceConfig } from "../src/types.ts";

const EXPIRED_RESPONSES = [
  { status: 400, body: { jsonrpc: "2.0", error: { code: -32000, message: "Bad Request" }, id: null } },
  { status: 400, body: { jsonrpc: "2.0", error: { code: -32000, message: "Bad Request: Server not initialized" }, id: null } },
  { status: 400, body: { error: "Invalid or missing session ID" } },
  { status: 404, body: { jsonrpc: "2.0", error: { code: -32001, message: "Session not found" }, id: null } }
];

for (const expired of EXPIRED_RESPONSES) {
  const label = `${expired.status} ${JSON.stringify(expired.body)}`;
  test(`HTTP recovery reconnects after ${label} without replaying a tool`, async () => {
    const server = await startRestartableServer(expired);
    const client = new StreamableHttpClient(server.config, new Logger());
    try {
      await client.getMetadata();
      await client.callTool("write_once", {});
      await server.restart();
      await assert.rejects(client.callTool("write_once", {}), /session expired.*did not replay.*next call will reconnect/);
      assert.equal(server.toolRequests(), 2);
      assert.equal(server.executions(), 1);
      assert.equal(server.initializations(), 1);
      await client.callTool("write_once", {});
      assert.equal(server.initializations(), 2);
      assert.equal(server.toolRequests(), 3);
      assert.equal(server.executions(), 2);
      assert.ok(server.authPreserved());
    } finally {
      await client.dispose();
      await server.close();
    }
  });

  test(`HTTP metadata automatically recovers after ${label}`, async () => {
    const server = await startRestartableServer(expired);
    const client = new StreamableHttpClient(server.config, new Logger());
    try {
      await client.getMetadata();
      await server.restart();
      assert.equal((await client.getMetadata()).tools[0]?.name, "write_once");
      assert.equal(server.initializations(), 2);
      assert.equal(server.executions(), 0);
      assert.ok(server.authPreserved());
    } finally {
      await client.dispose();
      await server.close();
    }
  });
}

for (const fault of [
  { status: 401, body: { error: "Invalid MCP token" } },
  { status: 403, body: { error: "Client not authorized" } },
  { status: 400, body: { jsonrpc: "2.0", error: { code: -32602, message: "Invalid params" }, id: null } },
  { status: 400, body: "Bad Request" },
  { status: 400, body: { jsonrpc: "2.0", error: { code: -32000, message: "Bad Request" }, id: 123 } }
]) {
  test(`HTTP recovery preserves unrelated ${fault.status} errors: ${JSON.stringify(fault.body)}`, async () => {
    const server = await startRestartableServer(EXPIRED_RESPONSES[0]);
    const client = new StreamableHttpClient(server.config, new Logger());
    try {
      await client.getMetadata();
      server.failNextRequest(fault);
      await assert.rejects(client.callTool("write_once", {}), (error: unknown) =>
        error instanceof SdkHttpError && error.status === fault.status);
      assert.equal(server.toolRequests(), 1);
      assert.equal(server.executions(), 0);
      await client.callTool("write_once", {});
      assert.equal(server.initializations(), 1);
      assert.equal(server.executions(), 1);
    } finally {
      await client.dispose();
      await server.close();
    }
  });
}

for (const transparentTools of [false, true]) {
  test(`HTTP 服务晚启动后自动恢复目录并重置退避，transparentTools=${transparentTools}`, async (t) => {
    const server = await startRestartableServer(EXPIRED_RESPONSES[0]);
    const { serviceId } = server.config;
    const registry = new ServiceRegistry("unused", new ConfigLoader(), new Logger());
    const changed = t.mock.fn();
    registry.catalogEvents.addEventListener("change", changed);
    try {
      // 用虚拟时钟验证完整退避序列，恢复时走真实 HTTP 握手和工具枚举。
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const offline = t.mock.method(globalThis, "fetch", async () => { throw new TypeError("offline"); });
      await registry.initialize(validateGatewayConfig({ transparentTools, services: [server.config] }));
      assert.equal(registry.getService(serviceId)?.runtime.available, false);
      assert.deepEqual(registry.listTools(serviceId), []);
      let attempts = 1;
      for (const delay of [1000, 2000, 4000, 8000, 16000, 30000, 30000]) {
        t.mock.timers.tick(delay - 1);
        await flush();
        assert.equal(offline.mock.callCount(), attempts);
        t.mock.timers.tick(1);
        await flush();
        assert.equal(offline.mock.callCount(), ++attempts);
      }
      offline.mock.restore();
      t.mock.timers.tick(30000);
      t.mock.timers.reset();
      await t.waitFor(() => assert.equal(registry.getService(serviceId)?.runtime.available, true));
      assert.equal(registry.getService(serviceId)?.runtime.restartAttempts, 0);
      assert.equal(registry.getService(serviceId)?.runtime.lastError, null);
      assert.deepEqual(registry.listTools(serviceId).map(tool => tool.name), ["write_once"]);
      assert.equal(changed.mock.callCount(), transparentTools ? 1 : 0);
      assert.deepEqual(registry.toolCatalog && [...registry.toolCatalog.keys()],
        transparentTools ? ["restartable-http__write_once"] : null);
      assert.equal(server.initializations(), 1);
      assert.equal(server.executions(), 0);
      assert.ok(server.authPreserved());
    } finally {
      await registry.dispose();
      await server.close();
    }
  });
}

test("HTTP 自动重连遵守手动断开、重新连接、禁用和网关关闭", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const offline = t.mock.method(globalThis, "fetch", async () => { throw new TypeError("offline"); });
  const registry = new ServiceRegistry("unused", new ConfigLoader(), new Logger());
  const service = { serviceId: "late", name: "Late", transport: { type: "http", url: "http://localhost/mcp" } };
  const config = validateGatewayConfig({ services: [service] });
  await registry.initialize(config);
  await registry.controlService("late", "stop");
  await registry.reloadStrict(config);
  t.mock.timers.tick(30000);
  await flush();
  assert.equal(offline.mock.callCount(), 1);
  await assert.rejects(registry.controlService("late", "start"), /offline/);
  t.mock.timers.tick(1000);
  await flush();
  assert.equal(offline.mock.callCount(), 3);
  await registry.reloadStrict(validateGatewayConfig({ services: [{ ...service, enable: false }] }));
  t.mock.timers.tick(30000);
  await flush();
  assert.equal(offline.mock.callCount(), 3);
  await registry.reloadStrict(config);
  await registry.dispose();
  t.mock.timers.tick(30000);
  await flush();
  assert.equal(offline.mock.callCount(), 4);
});

test("HTTP 认证被拒绝时不循环发送相同凭据", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const denied = t.mock.method(globalThis, "fetch", async () => new Response("Denied", { status: 401 }));
  const registry = new ServiceRegistry("unused", new ConfigLoader(), new Logger());
  try {
    await registry.initialize(validateGatewayConfig({ transparentTools: true, services: [{
      serviceId: "denied", name: "Denied", transport: { type: "http", url: "http://localhost/mcp" }
    }] }));
    assert.match(registry.getService("denied")!.runtime.lastError!, /401/);
    t.mock.timers.tick(30000);
    await flush();
    assert.equal(denied.mock.callCount(), 1);
  } finally {
    await registry.dispose();
  }
});

test("HTTP 握手成功后订阅和目录分别被拒绝，暂停对应请求并允许配置重载恢复", async (t) => {
  const handler = createMcpHandler(() => {
    const mcp = new McpServer({ name: "denied", version: "1" });
    mcp.registerTool("ping", {}, async () => ({ content: [] }));
    return mcp;
  });
  const serve = toNodeHandler(handler);
  let deniedSubscriptions = 0;
  let restoredSubscriptions = 0;
  let denyList = false;
  let denySubscription = true;
  const server = http.createServer((request, response) => {
    const method = request.headers["mcp-method"];
    if (method === "subscriptions/listen") {
      if (denySubscription) {
        deniedSubscriptions++;
        response.writeHead(403).end("Denied");
        return;
      }
      restoredSubscriptions++;
    }
    if (method === "tools/list" && denyList) {
      response.writeHead(401).end("Denied");
      return;
    }
    return serve(request, response);
  });
  const registry = new ServiceRegistry("unused", new ConfigLoader(), new Logger());
  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const config = validateGatewayConfig({ transparentTools: true, services: [{
      serviceId: "demo", name: "Demo", transport: { type: "http", url: `http://127.0.0.1:${address.port}/mcp` }
    }] });
    await registry.initialize(config);
    await delay(1250);
    assert.equal(deniedSubscriptions, 1);
    assert.ok(registry.toolCatalog?.has("demo__ping"));
    denyList = true;
    await registry.reloadStrict(config);
    assert.equal(registry.listServiceStates()[0].status, "failed");
    assert.equal(registry.toolCatalog?.size, 0);
    denyList = false;
    denySubscription = false;
    await registry.reloadStrict(config);
    await t.waitFor(() => assert.equal(restoredSubscriptions, 1));
    assert.equal(registry.listServiceStates()[0].status, "running");
    assert.ok(registry.toolCatalog?.has("demo__ping"));
  } finally {
    await registry.dispose();
    await handler.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("路由模式空闲时通过 ping 发现旧会话失效，恢复后继续心跳，手动断开后停止", async (t) => {
  const server = await startRestartableServer(EXPIRED_RESPONSES[0]);
  const { serviceId } = server.config;
  const registry = new ServiceRegistry("unused", new ConfigLoader(), new Logger());
  t.mock.timers.enable({ apis: ["setInterval"] });
  const ping = t.mock.method(Client.prototype, "ping");
  try {
    await registry.initialize(validateGatewayConfig({ services: [server.config] }));
    t.mock.timers.tick(9999);
    assert.equal(ping.mock.callCount(), 0);
    t.mock.timers.tick(1);
    await ping.mock.calls[0].result;
    assert.equal(ping.mock.calls[0].arguments[0]?.timeout, 5000);
    await server.restart();
    for (let count = 1; count <= 2; count++) {
      t.mock.timers.tick(10000);
      await assert.rejects(ping.mock.calls[count].result!, SdkHttpError);
      await flush();
      assert.equal(registry.listTools(serviceId).length, count === 1 ? 1 : 0);
    }
    assert.equal(registry.getService(serviceId)?.runtime.available, false);
    await t.waitFor(() => assert.equal(registry.listTools(serviceId).length, 1), { timeout: 5000 });
    assert.equal(server.initializations(), 2);
    t.mock.timers.tick(10000);
    await ping.mock.calls[3].result;
    await registry.controlService(serviceId, "stop");
    t.mock.timers.tick(60000);
    assert.equal(ping.mock.callCount(), 4);
    assert.equal(server.toolRequests(), 0);
    assert.ok(server.authPreserved());
  } finally {
    await registry.dispose();
    await server.close();
  }
});

test("旧版 HTTP 暂时中断时撤下目录，首次补读仍失败也能复用原会话", async (t) => {
  const server = await startRestartableServer(EXPIRED_RESPONSES[0]);
  const registry = new ServiceRegistry("unused", new ConfigLoader(), new Logger());
  t.mock.timers.enable({ apis: ["setInterval"] });
  const ping = t.mock.method(Client.prototype, "ping");
  const unavailable = { status: 503, body: "Offline" };
  try {
    await registry.initialize(validateGatewayConfig({ transparentTools: true, services: [server.config] }));
    for (let index = 0; index < 2; index++) {
      server.failNextRequest(unavailable, "ping");
      t.mock.timers.tick(10000);
      await assert.rejects(ping.mock.calls[index].result!, SdkHttpError);
      await flush();
    }
    assert.equal(registry.toolCatalog?.size, 0);
    assert.equal(registry.listServiceStates()[0].status, "failed");
    server.failNextRequest(unavailable, "tools/list");
    await t.waitFor(() => assert.equal(registry.toolCatalog?.size, 1), { timeout: 5000 });
    assert.equal(registry.listServiceStates()[0].status, "running");
    t.mock.timers.tick(10000);
    await ping.mock.calls[2].result;
    assert.equal(server.initializations(), 1);
    assert.equal(server.toolRequests(), 0);
  } finally {
    await registry.dispose();
    await server.close();
  }
});

test("现代 HTTP 心跳实际发出发现请求，单次故障恢复后重新计数，连续失败才撤下工具", async (t) => {
  const handler = createMcpHandler(() => {
    const mcp = new McpServer({ name: "heartbeat", version: "1" }, { capabilities: { tools: { listChanged: false } } });
    mcp.registerTool("hello", {}, async () => ({ content: [] }));
    return mcp;
  });
  const serve = toNodeHandler(handler);
  let offline = false;
  let probes = 0;
  const server = http.createServer((request, response) => {
    if (request.headers["mcp-method"] === "server/discover") {
      probes++;
      if (offline) {
        response.writeHead(503).end("Offline");
        return;
      }
    }
    return serve(request, response);
  });
  const registry = new ServiceRegistry("unused", new ConfigLoader(), new Logger());
  t.mock.timers.enable({ apis: ["setInterval"] });
  const discover = t.mock.method(Client.prototype, "discover");
  try {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const config = validateGatewayConfig({ transparentTools: true, services: [{
      serviceId: "demo", name: "Demo", transport: { type: "http", url: `http://127.0.0.1:${address.port}/mcp` }
    }] });
    await registry.initialize(config);
    await registry.reloadStrict(config);
    const changed = t.mock.fn();
    registry.catalogEvents.addEventListener("change", changed);
    for (const failure of [true, false, true, true]) {
      offline = failure;
      t.mock.timers.tick(10000);
      const request = discover.mock.calls.at(-1)!.result!;
      if (failure) await assert.rejects(request, SdkHttpError);
      else await request;
      await flush();
      assert.equal(registry.toolCatalog?.has("demo__hello"), probes < 5);
    }
    assert.equal(probes, 5);
    assert.match(registry.listServiceStates()[0].lastError!, /心跳连续失败 2 次/);
    assert.equal(changed.mock.callCount(), 1);
    offline = false;
    await t.waitFor(() => assert.ok(registry.toolCatalog?.has("demo__hello")), { timeout: 5000 });
    assert.equal(changed.mock.callCount(), 2);
    await registry.reloadStrict(validateGatewayConfig({ services: [] }));
    t.mock.timers.tick(60000);
    assert.equal(discover.mock.callCount(), 4);
  } finally {
    await registry.dispose();
    await handler.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("路由模式检测到 HTTP 会话失效后自行恢复目录，不重放工具调用", async (t) => {
  const server = await startRestartableServer(EXPIRED_RESPONSES[0]);
  const { serviceId } = server.config;
  const registry = new ServiceRegistry("unused", new ConfigLoader(), new Logger());
  try {
    await registry.initialize(validateGatewayConfig({ services: [server.config] }));
    await server.restart();
    await assert.rejects(registry.callTool(serviceId, "write_once", {}), /session expired/);
    assert.deepEqual(registry.listTools(serviceId), []);
    await t.waitFor(() => assert.equal(registry.getService(serviceId)?.runtime.available, true), { timeout: 5000 });
    assert.equal(registry.listTools(serviceId)[0]?.name, "write_once");
    assert.equal(server.initializations(), 2);
    assert.equal(server.toolRequests(), 1);
    assert.equal(server.executions(), 0);
  } finally {
    await registry.dispose();
    await server.close();
  }
});

test("ServiceRegistry restores availability on the next tool call after a downstream restart", async (t) => {
  const server = await startRestartableServer(EXPIRED_RESPONSES[0]);
  const loader = new ConfigLoader();
  t.mock.method(loader, "load", async () => ({ services: [server.config], logging: { enable: false, path: null } }));
  const registry = new ServiceRegistry("http-recovery-fixture.json", loader, new Logger());
  try {
    await registry.initialize();
    await server.restart();
    await assert.rejects(registry.callTool(server.config.serviceId, "write_once", {}), /session expired/);
    assert.equal(registry.getService(server.config.serviceId)?.runtime.available, false);
    await registry.callTool(server.config.serviceId, "write_once", {});
    assert.equal(registry.getService(server.config.serviceId)?.runtime.available, true);
    assert.equal(registry.getService(server.config.serviceId)?.runtime.lastError, null);
    assert.equal(server.executions(), 1);
    assert.ok(server.authPreserved());
  } finally {
    await registry.dispose();
    await server.close();
  }
});

test("HTTP metadata does not retry authentication or unrelated request errors", async () => {
  const server = await startRestartableServer(EXPIRED_RESPONSES[0]);
  const client = new StreamableHttpClient(server.config, new Logger());
  try {
    await client.getMetadata();
    for (const status of [400, 401, 403]) {
      server.failNextRequest({ status, body: { error: "Request rejected" } }, "tools/list");
      await assert.rejects(client.listTools(), (error: unknown) =>
        error instanceof SdkHttpError && error.status === status);
      assert.equal(server.initializations(), 1);
    }
    assert.equal((await client.listTools())[0]?.name, "write_once");
  } finally {
    await client.dispose();
    await server.close();
  }
});

test("HTTP recovery clears a closed SDK client before the next call", async () => {
  const server = await startRestartableServer(EXPIRED_RESPONSES[0]);
  const client = new StreamableHttpClient(server.config, new Logger());
  try {
    await client.getMetadata();
    await client.callTool("write_once", {});
    // 模拟 SDK 已经收到传输关闭事件，而网关客户端对象仍然存在。
    await server.restart();
    const sdk = (client as unknown as { client: { close: () => Promise<void> } }).client;
    await sdk.close();
    await client.callTool("write_once", {});
    assert.equal(server.initializations(), 2);
    assert.equal(server.executions(), 2);
  } finally {
    await client.dispose();
    await server.close();
  }
});

/** 创建使用真实 MCP 握手的 HTTP 服务，重启时丢弃会话并保留相同认证要求。 */
async function startRestartableServer(expiredResponse: { status: number; body: unknown }): Promise<{
  config: ServiceConfig;
  restart: () => Promise<void>;
  failNextRequest: (fault: { status: number; body: unknown }, method?: string) => void;
  toolRequests: () => number;
  executions: () => number;
  initializations: () => number;
  authPreserved: () => boolean;
  close: () => Promise<void>;
}> {
  let generation = 0;
  let toolRequests = 0;
  let executions = 0;
  let initializations = 0;
  let authPreserved = true;
  let fault: { status: number; body: unknown } | null = null;
  let faultMethod = "tools/call";
  let transport: NodeStreamableHTTPServerTransport;
  const mcpServers: McpServer[] = [];
  const restart = async (): Promise<void> => {
    generation += 1;
    const sessionId = `recovery-test-session-${generation}`;
    transport = new NodeStreamableHTTPServerTransport({
      sessionIdGenerator: () => sessionId,
      enableJsonResponse: true
    });
    const mcpServer = new McpServer(
      { name: "restartable-http-fixture", version: "1.0.0" },
      { supportedProtocolVersions: ["2025-11-25"] }
    );
    mcpServer.registerTool("write_once", {}, async () => {
      executions += 1;
      return { content: [{ type: "text", text: "written" }] };
    });
    await mcpServer.connect(transport);
    mcpServers.push(mcpServer);
  };
  await restart();
  const server = http.createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
      chunks.push(Buffer.from(chunk));
    }
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
    authPreserved &&= request.headers.authorization === "Bearer recovery-test-token";
    if (body?.method === "initialize") {
      initializations += 1;
    }
    if (body?.method === "tools/call") {
      toolRequests += 1;
    }
    // 独立 SSE 不参与此测试，避免后台重连先于断言清理会话。
    if (request.method === "GET") {
      response.writeHead(405).end();
      return;
    }
    const sessionId = request.headers["mcp-session-id"];
    const failure = body?.method === faultMethod ? fault : null;
    if (failure) {
      fault = null;
    }
    const expired = sessionId && sessionId !== `recovery-test-session-${generation}`;
    const rejected = failure ?? (expired ? expiredResponse : null);
    if (rejected) {
      response.writeHead(rejected.status, { "Content-Type": "application/json" });
      response.end(typeof rejected.body === "string" ? rejected.body : JSON.stringify(rejected.body));
      return;
    }
    await transport.handleRequest(request, response, body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    config: {
      serviceId: "restartable-http",
      name: "Restartable HTTP",
      enable: true,
      callTimeoutMs: 3000,
      transport: {
        type: "http",
        url: `http://127.0.0.1:${address.port}/mcp`,
        headers: { Authorization: "Bearer recovery-test-token" }
      }
    },
    restart,
    failNextRequest: (next, method = "tools/call") => {
      fault = next;
      faultMethod = method;
    },
    toolRequests: () => toolRequests,
    executions: () => executions,
    initializations: () => initializations,
    authPreserved: () => authPreserved,
    close: async () => {
      await Promise.all(mcpServers.map((mcpServer) => mcpServer.close()));
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
        server.closeAllConnections();
      });
    }
  };
}
