import { randomUUID } from "node:crypto";
import type { DownstreamCallContext, DownstreamToolResult } from "./mcp/client-types.ts";

export const DEFAULT_LOCK_IDLE_SECONDS = 300;
export const MAX_WAIT_SECONDS = 86400;

/** 每个服务独立排队，取消、超时和交接都会清理监听器。
 * @author chenjd
 * @created 2026-12-14 22:50:20
 */
interface Waiter {
  /** 在同一事件循环内完成移交，不给后来请求插队的机会。 */
  grant(): boolean;
  /** 拒绝本次申请并从队列删除。 */
  cancel(error: Error): void;
}

/** 只接受上游元数据，不使用传输会话、客户端名或业务参数兜底。 */
function requireThread(context: DownstreamCallContext): string {
  if (!context.threadId?.trim()) {
    throw new Error("Missing session ID. The client must send a non-blank string in params._meta.threadId.");
  }
  return context.threadId;
}

/** 同一服务的所有上游连接共享此锁，所有权变更和运行计数都在同步代码中完成。 */
export function createServiceLock(serviceId: string, idleSeconds = DEFAULT_LOCK_IDLE_SECONDS, draining = false) {
  const waiters = new Map<string, Waiter>();
  // 下游可以只返回 inputRequests，此时保留凭据，但不向下游补造 requestState。
  const continuations = new Map<string, string | undefined>();
  const label = `Service '${serviceId}'`;
  const hint = `Call gateway_try_lock with serviceId '${serviceId}' before using it.`;
  let owner: { thread: string; lifetime: AbortController } | undefined;
  let running = 0;
  let idleTimer: NodeJS.Timeout | undefined;
  let idleSince = 0;
  let disposed = false;
  let suspension: Error | undefined;

  /** 释放时作废上一轮持锁期间产生的确认和下游续调凭据。 */
  function handoff(): void {
    clearTimeout(idleTimer);
    owner?.lifetime.abort(new Error(`${label} lock was released.`));
    owner = undefined;
    continuations.clear();
    for (const waiter of waiters.values()) {
      if (waiter.grant()) break;
    }
  }

  /** 事件循环忙时定时器可能滞后，入口也要核对实际截止时间。 */
  function expireIfIdle(): void {
    if (owner && !running && Date.now() - idleSince >= idleSeconds * 1000) handoff();
  }

  /** 只有最后一个并行调用结束后才重新计时。 */
  function scheduleIdle(reset = true): void {
    clearTimeout(idleTimer);
    if (!owner || running || disposed || suspension) return;
    if (reset) idleSince = Date.now();
    const remaining = idleSeconds * 1000 - (Date.now() - idleSince);
    if (remaining <= 0) handoff();
    else idleTimer = setTimeout(handoff, remaining).unref();
  }

  /** 同一会话重复申请只续期，不增加需要释放的次数。 */
  function grant(thread: string) {
    owner ??= { thread, lifetime: new AbortController() };
    scheduleIdle();
    return { serviceId, acquired: true, idleTimeoutSeconds: idleSeconds };
  }

  /** 默认立即尝试；等待者按申请顺序接手，超时或取消后不得再获锁。 */
  async function tryLock(context: DownstreamCallContext, waitSeconds: unknown): Promise<ReturnType<typeof grant>> {
    const thread = requireThread(context);
    if (typeof waitSeconds !== "number" || !Number.isInteger(waitSeconds) || waitSeconds < 0 || waitSeconds > MAX_WAIT_SECONDS) {
      throw new Error(`waitSeconds must be an integer from 0 to ${MAX_WAIT_SECONDS}.`);
    }
    context.signal?.throwIfAborted();
    if (disposed) throw new Error(`${label} lock is no longer available.`);
    if (suspension) throw suspension;
    expireIfIdle();
    if (!draining && (!owner || owner.thread === thread)) return grant(thread);
    if (!waitSeconds) {
      if (draining) throw new Error(`${label} is finishing previous calls. Retry gateway_try_lock with waitSeconds to wait.`);
      throw new Error(`${label} is locked by another session. Retry gateway_try_lock with waitSeconds to wait.`);
    }
    if (waiters.has(thread)) throw new Error(`${label} already has a pending lock request from this session.`);

    return new Promise((resolve, reject) => {
      const signal = context.signal;
      const deadline = Date.now() + waitSeconds * 1000;
      const timeout = () => cancel(new Error(`${label} lock acquisition timed out after ${waitSeconds}s. Retry gateway_try_lock.`));
      const abort = () => cancel(new Error(`${label} lock request was cancelled.`));
      const timer = setTimeout(timeout, waitSeconds * 1000).unref();
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        waiters.delete(thread);
      };
      const cancel = (error: Error) => {
        cleanup();
        reject(error);
      };
      signal?.addEventListener("abort", abort, { once: true });
      waiters.set(thread, {
        grant: () => {
          if (Date.now() >= deadline) {
            timeout();
            return false;
          }
          cleanup();
          resolve(grant(thread));
          return true;
        },
        cancel
      });
    });
  }

  /** 检查持有者，不向其他会话暴露会话标识。 */
  function checkOwner(context: DownstreamCallContext): AbortSignal {
    const thread = requireThread(context);
    if (suspension) throw suspension;
    expireIfIdle();
    if (!owner) throw new Error(`${label} requires a lock. No lock is held or it expired. ${hint}`);
    if (owner.thread !== thread) throw new Error(`${label} is locked by another session. ${hint}`);
    return owner.lifetime.signal;
  }

  /** 显式释放不能让其他会话与尚未结束的调用交叉执行。 */
  function release(context: DownstreamCallContext) {
    checkOwner(context);
    if (running) throw new Error(`${label} still has active calls. Retry gateway_release_lock after they finish.`);
    handoff();
    return { serviceId, released: true };
  }

  /** 仅向本轮持锁者提供一次性续调标识，防止换手后继续之前的审批。 */
  async function run(
    context: DownstreamCallContext,
    invoke: (context: DownstreamCallContext) => Promise<DownstreamToolResult>
  ): Promise<DownstreamToolResult> {
    const lockSignal = checkOwner(context);
    if (context.requestState !== undefined || context.inputResponses !== undefined) {
      if (context.requestState === undefined || !continuations.has(context.requestState)) {
        throw new Error(`${label} continuation is invalid or its lock expired. Restart the tool call.`);
      }
      const state = continuations.get(context.requestState);
      continuations.delete(context.requestState);
      context = { ...context, requestState: state };
    }
    clearTimeout(idleTimer);
    running++;
    try {
      const result = await invoke({ ...context, lockSignal });
      if (result.resultType === "input_required") {
        if (continuations.size >= 1024) throw new Error(`${label} has too many pending continuations.`);
        const token = randomUUID();
        continuations.set(token, typeof result.requestState === "string" ? result.requestState : undefined);
        return { ...result, requestState: token };
      }
      return result;
    } finally {
      running--;
      scheduleIdle();
    }
  }

  /** 热更新超时时长时保留原来的空闲起点。 */
  function setIdleSeconds(seconds = DEFAULT_LOCK_IDLE_SECONDS): void {
    if (seconds === idleSeconds) return;
    idleSeconds = seconds;
    scheduleIdle(false);
  }

  /** 旧模式下的调用全部退出后才允许首次交接。 */
  function finishDraining(): void {
    if (!draining) return;
    draining = false;
    if (!suspension) handoff();
  }

  /** 下游可能仍在操作资源，不能靠计时器或原会话的释放请求推断已停止。 */
  function suspend(reason: Error): void {
    if (disposed || suspension) return;
    suspension = reason;
    clearTimeout(idleTimer);
    for (const waiter of waiters.values()) waiter.cancel(suspension);
    handoff();
  }

  /** 仅在管理员明确重建连接成功且没有未结束的调用时恢复。 */
  function recover(): boolean {
    if (running || draining) return false;
    suspension = undefined;
    return true;
  }

  /** 关停或取消独占时拒绝等待者，不再移交。 */
  function dispose(): void {
    disposed = true;
    for (const waiter of waiters.values()) waiter.cancel(new Error(`${label} lock is no longer available.`));
    handoff();
  }

  return { tryLock, release, run, setIdleSeconds, finishDraining, suspend, recover, dispose };
}
