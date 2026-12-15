import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { Client, StreamableHTTPClientTransport, isInputRequiredResult, type CallToolRequestParams, type CallToolResult } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { ConfigLoader, validateGatewayConfig } from "../src/config.ts";
import { McpGatewayEngine } from "../src/gateway-engine.ts";
import { StreamableHttpGatewayServer } from "../src/http-server.ts";
import { Logger } from "../src/logger.ts";
import { FormElicitationBridge } from "../src/mcp/form-elicitation-bridge.ts";
import { createServiceLock } from "../src/service-lock.ts";
import { ServiceRegistry } from "../src/service-registry.ts";

const service = {
  serviceId: "demo", name: "Demo",
  transport: { type: "stdio", command: process.execPath, args: [resolve("examples/echo-service.ts")] }
};
const a = { threadId: "A" };
const b = { threadId: "B" };
const c = { threadId: "C" };

test("会话独占默认关闭，拒绝无效开关和空闲时长", () => {
  const config = (fields: object) => validateGatewayConfig({ services: [{ ...service, ...fields }] }).services[0];
  assert.equal(config({}).exclusive, false);
  assert.equal(config({ exclusive: true, lockIdleTimeoutSeconds: 1 }).lockIdleTimeoutSeconds, 1);
  for (const exclusive of [null, "true", 1]) assert.throws(() => config({ exclusive }), /exclusive/);
  for (const lockIdleTimeoutSeconds of [null, "5", 0, 1.5, 86401]) {
    assert.throws(() => config({ lockIdleTimeoutSeconds }), /lockIdleTimeoutSeconds/);
  }
});

test("并发申请只有一个持有者，等待按顺序移交且续期不增加释放次数", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const lock = createServiceLock("demo");
  const results = await Promise.allSettled([a, b, c].map(ctx => lock.tryLock(ctx, 0)));
  assert.deepEqual(results.map(r => r.status), ["fulfilled", "rejected", "rejected"]);
  const first = lock.tryLock(b, 600);
  const second = lock.tryLock(c, 600);
  t.mock.timers.tick(299000);
  assert.equal((await lock.tryLock(a, 0)).idleTimeoutSeconds, 300);
  t.mock.timers.tick(1000);
  assert.throws(() => lock.release(b), /another session/);
  lock.release(a);
  assert.ok((await first).acquired);
  await assert.rejects(lock.tryLock(a, 0), /another session/);
  assert.throws(() => lock.release(c), /another session/);
  lock.release(b);
  assert.ok((await second).acquired);
  lock.release(c);
});

test("等待可超时、可取消，失败申请不会占用下一次移交", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const lock = createServiceLock("demo");
  for (const seconds of [1.5, -1, "1", 86401]) await assert.rejects(lock.tryLock(a, seconds), /waitSeconds/);
  await lock.tryLock(a, 0);
  const cancelled = new AbortController();
  const first = assert.rejects(lock.tryLock({ ...b, signal: cancelled.signal }, 2), /cancelled/);
  const second = assert.rejects(lock.tryLock(c, 1), /timed out after 1s/);
  cancelled.abort();
  t.mock.timers.tick(1000);
  await Promise.all([first, second]);
  lock.release(a);
  await lock.tryLock(a, 0);
  const pending = assert.rejects(lock.tryLock(b, 20), /no longer available/);
  lock.dispose();
  await pending;
});

test("执行期间禁止释放，最后一个并行调用失败后从零计时，空闲到期移交等待者", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const lock = createServiceLock("demo", 2);
  await lock.tryLock(a, 0);
  t.mock.timers.tick(1900);
  let fail!: (error: Error) => void;
  const active = lock.run(a, () => new Promise((_, reject) => { fail = reject; }));
  await lock.run(a, async () => ({ content: [] }));
  const queued = lock.tryLock(b, 20);
  t.mock.timers.tick(5000);
  assert.throws(() => lock.release(a), /active calls/);
  await assert.rejects(lock.run(b, async () => assert.fail()), /another session/);
  fail(new Error("downstream failed"));
  await assert.rejects(active, /downstream failed/);
  t.mock.timers.tick(1999);
  assert.throws(() => lock.release(b), /another session/);
  t.mock.timers.tick(1);
  assert.ok((await queued).acquired);
  await assert.rejects(lock.run(a, async () => assert.fail()), /another session/);
  t.mock.timers.tick(2000);
  assert.throws(() => lock.release(b), /expired/);
});

test("独占锁到期会取消旧协议中挂起的审批，下一会话可立即使用连接", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const bridge = new FormElicitationBridge();
  const lock = createServiceLock("demo", 1);
  await lock.tryLock(a, 0);
  let parked!: AbortSignal;
  const result = await lock.run(a, context => bridge.execute("first", {}, context, async signal => {
    parked = signal;
    await bridge.handle({
      mode: "form", message: "Confirm", requestedSchema: { type: "object", properties: {} }
    }, signal);
    return { content: [] };
  }));
  assert.equal(result.resultType, "input_required");
  await lock.tryLock(a, 0);
  t.mock.timers.tick(1000);
  assert.ok(parked.aborted);
  await lock.tryLock(b, 0);
  const next = await lock.run(b, context => bridge.execute("next", {}, context, async () => ({ content: [] })));
  assert.deepEqual(next.content, []);
  lock.release(b);
});

/** 检查 MCP 错误正文，防止只返回无提示的失败状态。 */
function checkError(result: CallToolResult, pattern: RegExp): void {
  assert.equal(result.isError, true);
  assert.match(JSON.stringify(result.content), pattern);
}

test("stdio 启动即发布锁工具，同一连接的等待超时和空闲交接按秒生效", async t => {
  const dir = await mkdtemp(join(tmpdir(), "gateway-exclusive-"));
  const path = join(dir, "config.json");
  const client = new Client({ name: "stdio-lock", version: "1" });
  t.after(async () => {
    await client.close();
    await rm(dir, { recursive: true, force: true });
  });
  await writeFile(path, JSON.stringify({
    services: [{ ...service, exclusive: true, lockIdleTimeoutSeconds: 2 }]
  }));
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [resolve("dist/index.js"), "--config", path, "--no-web"], stderr: "pipe"
  }));
  const tools = (await client.listTools()).tools.map(tool => tool.name);
  assert.ok(tools.includes("gateway_try_lock") && tools.includes("gateway_release_lock"));
  const take = (meta: typeof a, waitSeconds: number) =>
    client.callTool({ name: "gateway_try_lock", arguments: { serviceId: "demo", waitSeconds }, _meta: meta });
  const release = (meta: typeof a) =>
    client.callTool({ name: "gateway_release_lock", arguments: { serviceId: "demo" }, _meta: meta });
  const acquired = { serviceId: "demo", acquired: true, idleTimeoutSeconds: 2 };
  assert.deepEqual((await take(a, 0)).structuredContent, acquired);
  const start = performance.now();
  checkError(await take(b, 1), /timed out after 1s/);
  assert.ok(performance.now() - start >= 900);
  assert.deepEqual((await take(b, 5)).structuredContent, acquired);
  assert.ok(performance.now() - start >= 1900);
  checkError(await release(a), /another session/);
  assert.deepEqual((await release(b)).structuredContent, { serviceId: "demo", released: true });
});

for (const version of ["2026-07-28", "2025-06-18"]) {
  test(`同一 ${version} HTTP 客户端按 _meta.threadId 独占，兼容透明和路由模式`, async t => {
    const logger = new Logger();
    const registry = new ServiceRegistry("unused.json", new ConfigLoader(), logger);
    const engine = new McpGatewayEngine(registry, logger);
    const gateway = new StreamableHttpGatewayServer({
      enable: true, host: "127.0.0.1", port: 0, path: "/mcp"
    }, engine, logger);
    const client = new Client({ name: "test", version: "1" }, {
      supportedProtocolVersions: [version],
      versionNegotiation: { mode: version === "2026-07-28" ? { pin: version } : "legacy" },
      capabilities: { elicitation: { form: {} } },
      inputRequired: { autoFulfill: false }
    });
    t.after(async () => {
      await client.close();
      await gateway.stop();
      await registry.dispose();
    });
    const config = (transparentTools: boolean, exclusive = true, confirm = false) => validateGatewayConfig({
      transparentTools, services: [
        { ...service, exclusive, confirmationRequiredTools: confirm ? ["echo"] : [] },
        { ...service, serviceId: "shared" }
      ]
    });
    await registry.initialize(config(false));
    await gateway.start();
    await client.connect(new StreamableHTTPClientTransport(new URL(gateway.url)));
    const args = { serviceId: "demo" };
    const take = (meta: Record<string, unknown>, waitSeconds = 0) =>
      client.callTool({ name: "gateway_try_lock", arguments: { ...args, waitSeconds }, _meta: meta });
    const release = (meta: Record<string, unknown>) =>
      client.callTool({ name: "gateway_release_lock", arguments: args, _meta: meta });
    const direct = { name: "demo__echo", arguments: { message: "ok" } };
    const routed = { name: "gateway_call_tool", arguments: { ...args, toolName: "echo", arguments: direct.arguments } };
    for (const transparent of [false, true]) {
      await registry.reloadStrict(config(transparent));
      const names = (await client.listTools()).tools.map(tool => tool.name);
      assert.ok(names.includes("gateway_try_lock") && names.includes("gateway_release_lock"));
      assert.ok(!names.includes("gateway_manage_service"));
      const info = await client.callTool({ name: "gateway_get_service", arguments: args });
      assert.equal((info.structuredContent as { exclusive: boolean }).exclusive, true);
      const tool = transparent ? direct : routed;
      for (const meta of [{}, { sessionId: "A", threadid: "A" }, { threadId: "  " }, { threadId: 1 }]) {
        checkError(await take(meta), /_meta.threadId/);
        checkError(await client.callTool({ ...tool, _meta: meta }), /_meta.threadId/);
        checkError(await release(meta), /_meta.threadId/);
      }
      checkError(await client.callTool({ name: "gateway_try_lock", arguments: { ...args, threadId: "A" } }), /Unsupported parameter/);
      checkError(await take(a, -1), /waitSeconds.*integer from 0 to 86400/);
      checkError(await client.callTool({ name: "gateway_try_lock", arguments: { serviceId: "shared" }, _meta: a }), /exclusive mode/);
      checkError(await client.callTool({ ...tool, _meta: a }), /gateway_try_lock/);
      const acquired = { ...args, acquired: true, idleTimeoutSeconds: 300 };
      assert.deepEqual((await take(a)).structuredContent, acquired);
      checkError(await take(b), /another session.*waitSeconds/);
      checkError(await release(b), /another session/);
      checkError(await client.callTool({ ...tool, _meta: b }), /another session/);
      assert.deepEqual((await client.callTool({ ...tool, _meta: a })).structuredContent, { echoed: "ok" });
      const shared = transparent ? { ...direct, name: "shared__echo" }
        : { ...routed, arguments: { ...routed.arguments, serviceId: "shared" } };
      assert.deepEqual((await client.callTool(shared)).structuredContent, { echoed: "ok" });
      const waiting = take(b, 5);
      assert.deepEqual((await release(a)).structuredContent, { ...args, released: true });
      assert.deepEqual((await waiting).structuredContent, acquired);
      assert.deepEqual((await release(b)).structuredContent, { ...args, released: true });
    }
    if (version === "2026-07-28") {
      await registry.reloadStrict(config(true, true, true));
      await take(a);
      const request = async (meta: typeof a) => {
        const result = await client.request({ method: "tools/call", params: { ...direct, _meta: meta } }, { allowInputRequired: true });
        assert.ok(isInputRequiredResult(result));
        return { ...direct, requestState: result.requestState, inputResponses: { confirm: { action: "accept", content: {} } } };
      };
      const stale = await request(a);
      await release(a);
      await take(b);
      checkError(await client.callTool({ ...stale, _meta: b } as CallToolRequestParams), /continuation/);
      const approved = await request(b);
      assert.deepEqual((await client.callTool({ ...approved, _meta: b } as CallToolRequestParams)).structuredContent, { echoed: "ok" });
      await release(b);
    }
    await registry.reloadStrict(config(false));
    await take(a);
    await registry.reloadStrict(config(false));
    checkError(await take(b), /another session/);
    const pending = assert.rejects(engine.executeTool("gateway_try_lock", { ...args, waitSeconds: 30 }, b), /no longer available/);
    await registry.reloadStrict(config(false, false));
    await pending;
    assert.ok(!(await client.listTools()).tools.some(tool => tool.name === "gateway_try_lock"));
    assert.deepEqual((await client.callTool(routed)).structuredContent, { echoed: "ok" });
  });
}
