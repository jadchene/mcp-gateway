import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import { resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Client, SdkError, SdkErrorCode, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler, inputRequired, McpServer } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { z } from "zod";
import { ConfigLoader, validateGatewayConfig } from "../src/config.ts";
import { McpGatewayEngine } from "../src/gateway-engine.ts";
import { StreamableHttpGatewayServer } from "../src/http-server.ts";
import { Logger } from "../src/logger.ts";
import { SdkMcpClient } from "../src/mcp/sdk-client.ts";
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
async function fixture(t: TestContext, exclusive = true, callTimeoutMs = 10000, version = "2026-07-28") {
  const started = barrier();
  const finish = barrier();
  const events: string[] = [];
  const handler = createMcpHandler(() => {
    const server = new McpServer({ name: "local", version: "1" }, { supportedProtocolVersions: [version] });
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
  const serve = toNodeHandler(handler);
  const downstream = http.createServer((request, response) => {
    // 旧版服务不支持现代协议探测，让 SDK 回退到 initialize 握手。
    if (version === "2025-11-25" && request.headers["mcp-method"] === "server/discover") {
      response.writeHead(400).end();
      return;
    }
    return serve(request, response);
  });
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

test("旧协议 SDK 先超时时保留原始异常，暂停后不重放", async t => {
  const f = await fixture(t, true, 90000, "2025-11-25");
  await f.take(a);
  const cause = new SdkError(SdkErrorCode.RequestTimeout, "private details");
  const sdk = t.mock.method(Client.prototype, "callTool", async () => { throw cause; });
  await assert.rejects(f.work(a), (error: Error) => {
    assert.equal(error.cause, cause);
    assert.match(error.message, /REQUEST_TIMEOUT/);
    assert.doesNotMatch(error.message, /private details|lock ended/);
    return true;
  });
  await assert.rejects(f.take(b), /unknown/);
  await assert.rejects(f.work(a), /unknown/);
  assert.equal(sdk.mock.callCount(), 1);
  assert.equal(f.registry.getService(serviceId)?.runtime.available, false);
});

test("旧协议 SDK 断线且重试耗尽时，调用和暂停状态都保留断线原因", async t => {
  const f = await fixture(t, true, 90000, "2025-11-25");
  const sdk = t.mock.method(Client.prototype, "callTool");
  await f.take(a);
  const pending = assert.rejects(f.work(a), /work.*demo.*CONNECTION_CLOSED.*90000.*unknown/);
  await f.started.promise;
  const client = sdk.mock.calls[0].this;
  assert.ok(client instanceof Client);
  t.mock.getter(SdkMcpClient.prototype, "isUnavailable", () => true);
  t.mock.getter(SdkMcpClient.prototype, "unavailableMessage", () => "Restart attempts exhausted.");
  await client.close();
  await pending;
  await assert.rejects(f.take(b), /CONNECTION_CLOSED/);
  assert.deepEqual(f.events, ["A start"]);
});

test("并行调用在重启时断线，保留首次暂停原因且本次重启不能解除暂停", async t => {
  const f = await fixture(t);
  await f.take(a);
  const ctrl = new AbortController();
  const first = assert.rejects(f.work(a, ctrl.signal), /UPSTREAM_CANCELLED/);
  const second = assert.rejects(f.work(a), /CONNECTION_CLOSED/);
  await t.waitFor(() => assert.deepEqual(f.events, ["A start", "A start"]));
  ctrl.abort();
  await first;
  const reason = f.registry.getService(serviceId)?.runtime.lastError;
  assert.match(reason ?? "", /UPSTREAM_CANCELLED/);
  await f.registry.controlService(serviceId, "restart");
  await second;
  await assert.rejects(f.take(b), /UPSTREAM_CANCELLED/);
  assert.equal(f.registry.getService(serviceId)?.runtime.lastError, reason);
  f.finish.resolve();
  await t.waitFor(() => assert.equal(f.events.length, 4));
  await f.registry.controlService(serviceId, "restart");
  await f.take(b);
});

test("共享服务取消后仍可直接调用，不进入独占暂停状态", async t => {
  const f = await fixture(t, false, 10000, "2025-11-25");
  const ctrl = new AbortController();
  const pending = assert.rejects(f.work(a, ctrl.signal), /UPSTREAM_CANCELLED/);
  await f.started.promise;
  ctrl.abort();
  await pending;
  f.finish.resolve();
  await f.work(b);
  assert.equal(f.registry.getService(serviceId)?.runtime.available, true);
});

for (const version of ["2026-07-28", "2025-11-25"]) {
  for (const reason of ["取消", "超时"]) {
    test(`${version} 独占调用${reason}且下游未确认结束时，阻止手动和空闲交接，人工恢复后可用`, async t => {
      const timeout = reason === "超时" ? 350 : 10000;
      const code = reason === "超时" ? "REQUEST_TIMEOUT" : "UPSTREAM_CANCELLED";
      const f = await fixture(t, true, timeout, version);
      assert.equal(f.registry.getService(serviceId)?.metadata.protocolVersion, version);
      const warnings = t.mock.method(f.logger, "warn");
      await f.take(a);
      const ctrl = new AbortController();
      const pending = assert.rejects(f.work(a, ctrl.signal), (error: Error) => {
        assert.match(error.message, /demo/);
        assert.match(error.message, /work/);
        assert.match(error.message, new RegExp(code));
        assert.match(error.message, new RegExp(String(timeout)));
        assert.match(error.message, /unknown.*did not replay/);
        assert.doesNotMatch(error.message, /lock ended/);
        return true;
      });
      await f.started.promise;
      const waiter = assert.rejects(f.take(b, 5), /unknown/);
      if (reason === "取消") ctrl.abort(new Error("private cancellation details"));
      await pending;
      assert.deepEqual(warnings.mock.calls.filter(call => call.arguments[0] === "downstream.execution_unknown")
        .map(call => call.arguments[1]), [{ serviceId, toolName: "work", timeoutMs: timeout, code }]);
      await assert.rejects(f.release(a), /unknown/);
      await waiter;
      await f.registry.reloadStrict(f.config(true));
      assert.equal(f.registry.getService(serviceId)?.runtime.available, false);
      assert.match(f.registry.listServiceStates()[0].lastError ?? "", /unknown/);
      assert.match(f.registry.listServiceStates()[0].lastError ?? "", new RegExp(code));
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
async function httpFixture(t: TestContext, maxConcurrentRequests: number, downstreamVersion?: string) {
  const f = await fixture(t, true, 10000, downstreamVersion);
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
  const post = async (threadId: string, name: string, args: object, signal?: AbortSignal) => {
    const response = await fetch(gateway.url, {
      method: "POST", signal,
      headers: {
        "Content-Type": "application/json", Accept: "application/json, text/event-stream",
        "Mcp-Session-Id": transport.sessionId!, "MCP-Protocol-Version": version
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: {
        name, arguments: { serviceId, ...args }, _meta: { threadId }
      } })
    });
    return { status: response.status, text: await response.text() };
  };
  const send = (threadId: string, waitSeconds?: number, signal?: AbortSignal) =>
    post(threadId, waitSeconds === undefined ? "gateway_release_lock" : "gateway_try_lock", { waitSeconds }, signal);
  return { ...f, send, post, entered, aborted };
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

test("旧协议 HTTP 上游在执行中断线时暂停独占服务，保留取消原因", async t => {
  const f = await httpFixture(t, 2, "2025-11-25");
  const ctrl = new AbortController();
  const disconnected = assert.rejects(f.post("A", "gateway_call_tool", {
    toolName: "work", arguments: { id: "A" }
  }, ctrl.signal), /abort/i);
  await f.started.promise;
  ctrl.abort();
  await disconnected;
  await t.waitFor(() => assert.match(f.registry.getService(serviceId)?.runtime.lastError ?? "", /UPSTREAM_CANCELLED/));
  await assert.rejects(f.take(b), /unknown/);
  assert.deepEqual(f.events, ["A start"]);
});
