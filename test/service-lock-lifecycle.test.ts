import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import { resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler, inputRequired, McpServer } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { z } from "zod";
import { ConfigLoader, validateGatewayConfig } from "../src/config.ts";
import { McpGatewayEngine } from "../src/gateway-engine.ts";
import { StreamableHttpGatewayServer } from "../src/http-server.ts";
import { Logger } from "../src/logger.ts";
import { ServiceRegistry } from "../src/service-registry.ts";
import { createServiceLock } from "../src/service-lock.ts";
import { ToolConfirmationInterceptor } from "../src/mcp/tool-confirmation.ts";

const a = { threadId: "A" };
const b = { threadId: "B" };
const serviceId = "demo";

/** 同步测试步骤，避免依赖网络请求耗时。 */
function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>(ready => { resolve = ready; });
  return { promise, resolve };
}

/** 由测试决定下游何时真正结束，故意不配合上游取消。 */
async function fixture(t: TestContext, exclusive = true, callTimeoutMs = 10000) {
  const started = barrier();
  const finish = barrier();
  const events: string[] = [];
  const handler = createMcpHandler(() => {
    const server = new McpServer({ name: "local", version: "1" }, { supportedProtocolVersions: ["2026-07-28"] });
    server.registerTool("work", { inputSchema: z.object({ id: z.string() }) }, async ({ id }) => {
      events.push(id + " start");
      if (id === "A") {
        started.resolve();
        await finish.promise;
      }
      events.push(id + " end");
      return { content: [] };
    });
    server.registerTool("approve", { inputSchema: z.object({}) }, async (_, context) => {
      if (!context.mcpReq.inputResponses?.approve) {
        return inputRequired({ inputRequests: {
          approve: inputRequired.elicit({ message: "Approve", requestedSchema: z.object({}) })
        } });
      }
      events.push("approved");
      return { content: [], structuredContent: { hasState: context.mcpReq.requestState() !== undefined } };
    });
    return server;
  });
  const downstream = http.createServer(toNodeHandler(handler));
  downstream.listen(0, "127.0.0.1");
  await once(downstream, "listening");
  const address = downstream.address();
  assert.ok(address && typeof address === "object");
  const config = (exclusive: boolean, enable = true) => validateGatewayConfig({ services: [{
    serviceId, name: "Demo", exclusive, enable, lockIdleTimeoutSeconds: 1, callTimeoutMs,
    transport: { type: "http", url: `http://127.0.0.1:${address.port}/mcp` }
  }] });
  const logger = new Logger();
  const registry = new ServiceRegistry("unused", new ConfigLoader(), logger);
  const engine = new McpGatewayEngine(registry, logger);
  t.after(async () => {
    finish.resolve();
    await registry.dispose();
    await handler.close();
    downstream.closeAllConnections();
    downstream.close();
  });
  await registry.initialize(config(exclusive));
  const take = (ctx: typeof a, waitSeconds = 0) => engine.executeTool("gateway_try_lock", { serviceId, waitSeconds }, ctx);
  const release = (ctx: typeof a) => engine.executeTool("gateway_release_lock", { serviceId }, ctx);
  const work = (ctx: typeof a, signal?: AbortSignal) => engine.executeTool("gateway_call_tool", {
    serviceId, toolName: "work", arguments: { id: ctx.threadId }
  }, { ...ctx, signal });
  return { config, registry, engine, logger, take, release, work, events, started, finish };
}

test("热开启独占后，最后一个共享调用结束前不能获得锁", async t => {
  const f = await fixture(t, false);
  const first = f.work(a);
  await f.started.promise;
  await f.registry.reloadStrict(f.config(true));
  await assert.rejects(f.take(b), /previous|active/);
  await assert.rejects(f.work(b), /requires a lock/);
  const next = f.take(b, 3);
  f.finish.resolve();
  await first;
  await next;
  await f.work(b);
  assert.deepEqual(f.events, ["A start", "A end", "B start", "B end"]);
});

test("共享表单挂起时热开启独占，旧协议下游处理取消后新持有者可直接调用", async t => {
  const logger = new Logger();
  const registry = new ServiceRegistry("unused", new ConfigLoader(), logger);
  t.after(() => registry.dispose());
  const engine = new McpGatewayEngine(registry, logger);
  const config = (exclusive: boolean) => validateGatewayConfig({ services: [{
    serviceId, name: "Demo", exclusive, callTimeoutMs: 5000,
    transport: { type: "stdio", command: process.execPath, args: [resolve("test/fixtures/mcp-2025-stdio-service.ts")] }
  }] });
  await registry.initialize(config(false));
  const call = { serviceId, toolName: "mcp_2025_approval", arguments: { operation: "edit" } };
  const first = await engine.executeTool("gateway_call_tool", call, a);
  assert.equal(first.resultType, "input_required");
  assert.ok(typeof first.requestState === "string");
  await registry.reloadStrict(config(true));
  await engine.executeTool("gateway_try_lock", { serviceId, waitSeconds: 3 }, b);
  await assert.rejects(engine.executeTool("gateway_call_tool", call, { ...b, requestState: first.requestState }), /continuation/);
  const next = await engine.executeTool("gateway_call_tool", {
    serviceId, toolName: "mcp_2025_echo", arguments: { message: "B" }
  }, b);
  assert.deepEqual(next.structuredContent, { echoed: "B" });
});

test("下游仅返回 inputRequests 时也要求本轮一次性凭据，并在续调时移除网关凭据", async t => {
  const f = await fixture(t);
  const call = { serviceId, toolName: "approve", arguments: {} };
  const start = async () => {
    const result = await f.engine.executeTool("gateway_call_tool", call, a);
    assert.equal(result.resultType, "input_required");
    assert.ok(typeof result.requestState === "string");
    return result.requestState;
  };
  const resume = (requestState?: string) => f.engine.executeTool("gateway_call_tool", call, {
    ...a, requestState, inputResponses: { approve: { action: "accept", content: {} } }
  });
  await f.take(a);
  const old = await start();
  await f.release(a);
  await f.take(b);
  await f.work(b);
  await f.release(b);
  await f.take(a);
  await assert.rejects(resume(old), /continuation/);
  await assert.rejects(resume(), /continuation/);
  const fresh = await start();
  assert.deepEqual((await resume(fresh)).structuredContent, { hasState: false });
  await assert.rejects(resume(fresh), /continuation/);
  assert.deepEqual(f.events, ["B start", "B end", "approved"]);
});

test("直接禁用正在执行独占操作的服务后，再启用也不能推断远端已停止", async t => {
  const f = await fixture(t);
  await f.take(a);
  const pending = assert.rejects(f.work(a), /unknown/);
  await f.started.promise;
  await f.registry.reloadStrict(f.config(true, false));
  await pending;
  await f.registry.reloadStrict(f.config(true));
  await assert.rejects(f.take(b), /unknown/);
  assert.deepEqual(f.events, ["A start"]);
});

test("下游执行状态未知时，管理工具重连、禁用再启用、切换共享均保留暂停", async t => {
  const f = await fixture(t);
  await f.take(a);
  const ctrl = new AbortController();
  const pending = assert.rejects(f.work(a, ctrl.signal));
  await f.started.promise;
  ctrl.abort();
  await pending;
  const reconnect = await f.engine.executeTool("gateway_manage_service", { serviceId, action: "reconnect" });
  assert.deepEqual(reconnect.structuredContent, { serviceId, action: "reconnect", enabled: true, available: false });
  await f.registry.reloadStrict(f.config(true, false));
  assert.equal(f.registry.hasExclusiveServices, false);
  await f.registry.reloadStrict(f.config(true));
  await assert.rejects(f.take(b), /unknown/);
  await f.registry.reloadStrict(f.config(false));
  assert.equal(f.registry.getService(serviceId)?.runtime.available, false);
  await assert.rejects(f.work(b), /unknown/);
  await f.registry.reloadStrict(f.config(true));
  await assert.rejects(f.take(b), /unknown/);
  assert.deepEqual(f.events, ["A start"]);
  f.finish.resolve();
  await t.waitFor(() => assert.ok(f.events.includes("A end")));
  await f.registry.controlService(serviceId, "restart");
  await f.take(b);
  await f.work(b);
  assert.deepEqual(f.events, ["A start", "A end", "B start", "B end"]);
});

for (const reason of ["取消", "超时"]) {
  test(`独占调用${reason}且下游未确认结束时，阻止手动和空闲交接，人工恢复后可用`, async t => {
    const f = await fixture(t, true, reason === "超时" ? 350 : 10000);
    await f.take(a);
    const ctrl = new AbortController();
    const pending = assert.rejects(f.work(a, ctrl.signal));
    await f.started.promise;
    const waiter = assert.rejects(f.take(b, 5), /unknown/);
    if (reason === "取消") ctrl.abort();
    await pending;
    await assert.rejects(f.release(a), /unknown/);
    await waiter;
    await f.registry.reloadStrict(f.config(true));
    assert.equal(f.registry.getService(serviceId)?.runtime.available, false);
    assert.match(f.registry.listServiceStates()[0].lastError ?? "", /unknown/);
    await delay(1100);
    await assert.rejects(f.take(b), /unknown/);
    await assert.rejects(f.work(a), /unknown/);
    assert.deepEqual(f.events, ["A start"]);
    f.finish.resolve();
    await t.waitFor(() => assert.ok(f.events.includes("A end")));
    await f.registry.controlService(serviceId, "restart");
    assert.equal(f.registry.getService(serviceId)?.runtime.available, true);
    assert.equal(f.registry.listServiceStates()[0].lastError, null);
    await f.take(b);
    await f.work(b);
    assert.deepEqual(f.events, ["A start", "A end", "B start", "B end"]);
  });
}

test("交接时回收未确认和已批准续调的全局审批名额", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const gate = new ToolConfirmationInterceptor({ maxStates: 1 });
  const lock = createServiceLock(serviceId, 1);
  const request = (threadId: string, state?: string) => lock.run({
    threadId, clientCapabilities: { elicitation: { form: {} } },
    ...(state ? { requestState: state, inputResponses: { confirm: { action: "accept", content: {} } } } : {})
  }, ctx => gate.execute(serviceId, "work", {}, ctx, async () => ({
    resultType: "input_required", inputRequests: {}, requestState: "next"
  })));
  await lock.tryLock(a, 0);
  await request("A");
  lock.release(a);
  await lock.tryLock(b, 0);
  const first = await request("B");
  assert.ok(typeof first.requestState === "string");
  await request("B", first.requestState);
  t.mock.timers.tick(1000);
  await lock.tryLock(a, 0);
  assert.equal((await request("A")).resultType, "input_required");
  lock.dispose();
});

/** 通过 SDK 建立真实旧协议会话，再区分正常取消与 TCP 中断。 */
async function httpFixture(t: TestContext, maxConcurrentRequests: number) {
  const f = await fixture(t);
  const gateway = new StreamableHttpGatewayServer({
    enable: true, host: "127.0.0.1", port: 0, path: "/mcp", maxConcurrentRequests
  }, f.engine, f.logger);
  const version = "2025-06-18";
  const client = new Client({ name: "test", version: "1" }, {
    supportedProtocolVersions: [version], versionNegotiation: { mode: "legacy" }
  });
  await gateway.start();
  const transport = new StreamableHTTPClientTransport(new URL(gateway.url));
  t.after(async () => { await client.close(); await gateway.stop(); });
  await client.connect(transport);
  const entered = barrier();
  const aborted = barrier();
  const lock = f.registry.getServiceLock(serviceId);
  const take = lock.tryLock;
  t.mock.method(lock, "tryLock", (...args: Parameters<typeof take>) => {
    const result = take(...args);
    if (args[0].threadId === "B") {
      args[0].signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
      entered.resolve();
    }
    return result;
  });
  await f.take(a);
  let id = 300;
  const send = async (threadId: string, waitSeconds?: number, signal?: AbortSignal) => {
    const response = await fetch(gateway.url, {
      method: "POST", signal,
      headers: {
        "Content-Type": "application/json", Accept: "application/json, text/event-stream",
        "Mcp-Session-Id": transport.sessionId!, "MCP-Protocol-Version": version
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: {
        name: waitSeconds === undefined ? "gateway_release_lock" : "gateway_try_lock",
        arguments: { serviceId, waitSeconds }, _meta: { threadId }
      } })
    });
    return { status: response.status, text: await response.text() };
  };
  return { ...f, send, entered, aborted };
}

test("HTTP 并发为 1 时等锁队列单独限流，持有者仍可主动释放", async t => {
  const f = await httpFixture(t, 1);
  const waiting = f.send("B", 5);
  await f.entered.promise;
  assert.equal((await f.send("C", 4)).status, 503);
  assert.match((await f.send("A")).text, /"released":true/);
  assert.match((await waiting).text, /"acquired":true/);
});

test("旧协议 HTTP 等锁请求异常断开后不再接手", async t => {
  const f = await httpFixture(t, 2);
  const ctrl = new AbortController();
  const disconnected = assert.rejects(f.send("B", 5, ctrl.signal), /abort/i);
  await f.entered.promise;
  ctrl.abort();
  await disconnected;
  await Promise.race([f.aborted.promise, delay(2000, undefined, { ref: false }).then(() => assert.fail("断连未通知等待队列"))]);
  await f.release(a);
  await f.take({ threadId: "C" });
});
