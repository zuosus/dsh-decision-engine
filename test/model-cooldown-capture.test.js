/**
 * 额度耗尽采集适配器测试。
 *
 * 这一层只有两个职责，但两条都是「做错就出事」的：
 *
 *   1. **认出失败属于哪条路由**。`agent/request-error` 的 payload 只给
 *      `provider`，model 必须从 `session.requestHeader().config` 取——取错了
 *      就会把无辜的模型锁 24 小时。
 *   2. **永远调 `next()`**。这是宿主的重试入口（`dsh-llm-retry` 就在这条链上），
 *      抢答会让宿主的重试策略失效；抛异常更会把「记一笔」升级成「请求失败」。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { mountModelCooldownCapture } from "../lib/adapters/model-cooldown.js";
import { createModelCooldownStore } from "../lib/model-cooldown-store.js";

const AT = 1_700_000_000_000;

function makeCtx() {
  const hooks = new Map();
  return {
    logger: { info() {}, warn() {} },
    on(name, listener, options) {
      const list = hooks.get(name) ?? [];
      list.push({ listener, options });
      hooks.set(name, list);
      return () => {};
    },
    listener(name) {
      return hooks.get(name)?.[0]?.listener;
    },
    optionsOf(name) {
      return hooks.get(name)?.[0]?.options;
    },
  };
}

function makeSession({ provider = "acme", model = "m1" } = {}) {
  return {
    id: "s1",
    header: { cwd: "/tmp" },
    requestHeader: () => ({ config: { provider, model } }),
  };
}

const payloadOf = (over = {}) => ({
  agent: { session: makeSession() },
  turn: 1,
  step: 1,
  provider: "acme",
  failure: { message: "insufficient balance", code: "HTTP_419", status: 419 },
  signal: { aborted: false },
  ...over,
});

/**
 * 造一个临时目录里的 store 并把控制权交给回调。
 *
 * 必须是 async：监听器本身是异步的，若在同步 finally 里删目录，回调里
 * 的写盘会落在已被删掉的目录上（表现为「测试结束后才炸」）。
 */
async function withStore(fn) {
  const dir = mkdtempSync(join(tmpdir(), "dsh-cooldown-capture-"));
  try {
    return await fn(createModelCooldownStore({ dir, now: () => AT }), dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("挂载：监听 agent/request-error，且 prepend（先记账，再让别的插件决定重试）", () => {
  withStore((store) => {
    const ctx = makeCtx();
    mountModelCooldownCapture(ctx, { store, telemetry: { noteAdapterError() {} } });
    assert.ok(ctx.listener("agent/request-error") !== undefined);
    assert.deepEqual(ctx.optionsOf("agent/request-error"), { prepend: true });
  });
});

test("419 失败：记下 payload.provider + requestHeader 里的 model，并放行给 next()", async () => {
  withStore(async (store) => {
    const ctx = makeCtx();
    mountModelCooldownCapture(ctx, { store, telemetry: { noteAdapterError() {} } });
    let nextCalled = 0;
    const result = await ctx.listener("agent/request-error")(payloadOf(), async () => {
      nextCalled += 1;
      return { kind: "retry" };
    });
    assert.equal(nextCalled, 1, "必须调 next()，否则宿主的重试策略失效");
    assert.deepEqual(result, { kind: "retry" }, "必须原样返回下游的结论");
    assert.equal(store.isCoolingDown("acme", "m1"), true);
    assert.equal(store.remaining("acme", "m1"), 24 * 60 * 60 * 1000);
  });
});

test("provider 以 payload 为准（失败发生在哪条路由，就记哪条）", async () => {
  withStore(async (store) => {
    const ctx = makeCtx();
    mountModelCooldownCapture(ctx, { store, telemetry: { noteAdapterError() {} } });
    // requestHeader 还停留在上一条路由，payload 才是本次失败的 provider。
    await ctx.listener("agent/request-error")(
      payloadOf({ provider: "other", agent: { session: makeSession({ provider: "other", model: "m2" }) } }),
      async () => undefined,
    );
    assert.equal(store.isCoolingDown("other", "m2"), true);
    assert.equal(store.isCoolingDown("acme", "m1"), false);
  });
});

test("限流失败：不记账，但照样放行", async () => {
  withStore(async (store) => {
    const ctx = makeCtx();
    mountModelCooldownCapture(ctx, { store, telemetry: { noteAdapterError() {} } });
    await ctx.listener("agent/request-error")(
      payloadOf({ failure: { message: "rate limit exceeded", code: "RATE_LIMIT", status: 429 } }),
      async () => undefined,
    );
    assert.deepEqual(store.all(), [], "限流不能锁 24 小时");
  });
});

test("取不到 model 时不记账（宁可不记，也不锁错模型）", async () => {
  withStore(async (store) => {
    const ctx = makeCtx();
    mountModelCooldownCapture(ctx, { store, telemetry: { noteAdapterError() {} } });
    let nextCalled = 0;
    const noModel = { id: "s2", header: {}, requestHeader: () => ({ config: { provider: "acme" } }) };
    await ctx.listener("agent/request-error")(payloadOf({ agent: { session: noModel } }), async () => {
      nextCalled += 1;
      return undefined;
    });
    assert.deepEqual(store.all(), []);
    assert.equal(nextCalled, 1, "拿不到 model 也必须放行");
  });
});

test("session 完全没有 requestHeader 也不抛，仍然放行", async () => {
  withStore(async (store) => {
    const ctx = makeCtx();
    mountModelCooldownCapture(ctx, { store, telemetry: { noteAdapterError() {} } });
    let nextCalled = 0;
    const bare = { id: "s3", header: {} };
    await ctx.listener("agent/request-error")(payloadOf({ agent: { session: bare } }), async () => {
      nextCalled += 1;
      return undefined;
    });
    assert.deepEqual(store.all(), []);
    assert.equal(nextCalled, 1);
  });
});

test("存储写盘失败：吞掉异常、记 telemetry，绝不让请求因此失败", async () => {
  const errors = [];
  const ctx = makeCtx();
  const brokenStore = {
    record() {
      throw new Error("disk full");
    },
    isCoolingDown: () => false,
    remaining: () => 0,
    all: () => [],
  };
  mountModelCooldownCapture(ctx, {
    store: brokenStore,
    telemetry: { noteAdapterError(point, error) { errors.push({ point, error }); } },
  });
  let nextCalled = 0;
  const result = await ctx.listener("agent/request-error")(payloadOf(), async () => {
    nextCalled += 1;
    return { kind: "retry" };
  });
  assert.equal(nextCalled, 1);
  assert.deepEqual(result, { kind: "retry" });
  assert.equal(errors.length, 1);
  assert.equal(errors[0].point, "modelCooldown");
});

test("next() 自己抛错时原样抛出（不得吞掉宿主的失败）", async () => {
  withStore(async (store) => {
    const ctx = makeCtx();
    mountModelCooldownCapture(ctx, { store, telemetry: { noteAdapterError() {} } });
    await assert.rejects(
      () =>
        ctx.listener("agent/request-error")(payloadOf(), async () => {
          throw new Error("downstream boom");
        }),
      /downstream boom/,
    );
  });
});

test("没有 store 时挂载不抛（降级为不记账）", async () => {
  const ctx = makeCtx();
  assert.doesNotThrow(() => mountModelCooldownCapture(ctx, { telemetry: { noteAdapterError() {} } }));
  let nextCalled = 0;
  await ctx.listener("agent/request-error")(payloadOf(), async () => {
    nextCalled += 1;
    return undefined;
  });
  assert.equal(nextCalled, 1);
});

test("子代理会话同样记账（子代理模型选择也要跳过冷却路由）", async () => {
  withStore(async (store) => {
    const ctx = makeCtx();
    mountModelCooldownCapture(ctx, { store, telemetry: { noteAdapterError() {} } });
    const child = { id: "s4", header: { origin: "subagent" }, requestHeader: () => ({ config: { provider: "acme", model: "child-model" } }) };
    await ctx.listener("agent/request-error")(payloadOf({ agent: { session: child } }), async () => undefined);
    assert.equal(store.isCoolingDown("acme", "child-model"), true);
  });
});
