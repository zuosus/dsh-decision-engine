/**
 * 模型信息异步加载 + 内存缓存（DEC-150）。
 *
 * `/status` 只读配置与内存快照，不再 await 宿主模型解析；模型目录与任务档位
 * 自检由后台刷新写入缓存，前端通过 `/model-info` 异步取回。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { apply } from "../lib/index.js";
import { createModelInfoCache } from "../lib/model-info-cache.js";
import { inspectTaskTierGroups } from "../lib/adapters/task-tier.js";
import { installFakeFetch } from "./support/fake-fetch.js";

installFakeFetch();

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

function makeSlowLlm({ delayMs = 60 } = {}) {
  const calls = { listProviders: 0, listModels: 0, resolveModelInfo: 0 };
  const effortsByRoute = {
    "strong/pro": [{ id: "high" }, { id: "max" }],
    "mid/std": [{ id: "low" }, { id: "medium" }],
    "cheap/flash": [{ id: "off" }, { id: "low" }],
  };
  return {
    calls,
    listProviders() { calls.listProviders += 1; return [{ id: "strong", name: "Strong" }, { id: "mid", name: "Mid" }, { id: "cheap", name: "Cheap" }]; },
    async listModels(provider) {
      calls.listModels += 1;
      await tick(delayMs);
      if (provider === "strong") return [{ id: "pro", name: "Pro" }];
      if (provider === "mid") return [{ id: "std", name: "Std" }];
      if (provider === "cheap") return [{ id: "flash", name: "Flash" }];
      return [];
    },
    async resolveModelInfo(provider, model) {
      calls.resolveModelInfo += 1;
      await tick(delayMs);
      const efforts = effortsByRoute[`${provider}/${model}`];
      if (efforts === undefined) throw new Error("unknown model");
      return { reasoning: { efforts } };
    },
  };
}

function setup(options = {}) {
  const home = mkdtempSync(join(tmpdir(), "dsh-modelinfo-async-"));
  process.env.DSH_HOME = home;
  const routes = {};
  const connection = { fetch: { register(entry) { routes[entry.path] = entry; } } };
  const ctx = {
    logger: { info() {}, warn() {}, debug() {} },
    on() {},
    get(name) {
      if (name === "connection") return connection;
      if (name === "llm") return options.llm;
      return undefined;
    },
    inject(_names, fn) { fn(); },
    plugin() {},
    effect() {},
  };
  apply(ctx, {});
  return {
    home,
    routes,
    async get(path) {
      const res = await routes[`/api/decision-engine${path}`].fetch({ method: "GET" });
      return { status: res.status, data: await res.json() };
    },
    async put(path, body) {
      const res = await routes[`/api/decision-engine${path}`].fetch({
        method: "PUT",
        async text() { return JSON.stringify(body); },
      });
      return { status: res.status, data: await res.json() };
    },
    async post(path, body) {
      const res = await routes[`/api/decision-engine${path}`].fetch({
        method: "POST",
        async text() { return JSON.stringify(body); },
      });
      return { status: res.status, data: await res.json() };
    },
    restore() {
      process.env.DSH_HOME = "";
      delete process.env.DSH_HOME;
      rmSync(home, { recursive: true, force: true });
    },
  };
}

// ---------------------------------------------------------------- 缓存单元

test("createModelInfoCache：ensure 不等待加载；同一指纹的并发读取共享一次 load", async () => {
  let loads = 0;
  let release;
  let fingerprint = "a";
  let clock = 1000;
  const cache = createModelInfoCache({
    load: () => { loads += 1; return new Promise((resolve) => { release = () => resolve({ modelCatalog: { available: true }, taskTierInfo: { n: loads } }); }); },
    fingerprint: () => fingerprint,
    now: () => clock,
    ttlMs: 500,
  });
  assert.equal(cache.peek(), null);
  assert.equal(cache.isFresh(), false);
  assert.equal(cache.ensure(), false, "没有快照时 ensure 立即返回、后台刷新");
  assert.equal(loads, 1, "ensure 应触发一次后台 load");
  const p1 = cache.get();
  const p2 = cache.get();
  assert.equal(loads, 1, "并发 get 共享同一次加载");
  release();
  const [a, b] = await Promise.all([p1, p2]);
  assert.equal(a, b);
  assert.equal(cache.peek().modelCatalog.available, true);
  assert.equal(cache.isFresh(), true);
  assert.equal(cache.ensure(), true, "新鲜快照不再触发加载");
  assert.equal(loads, 1);
  clock = 1600;
  assert.equal(cache.isFresh(), false, "超过 TTL 不再是新鲜快照");
  assert.ok(cache.peek() !== null, "过期但仍同指纹的快照可以先用（stale-while-revalidate）");
  const p3 = cache.get();
  assert.equal(loads, 2, "过期后 get 触发重新加载");
  release();
  await p3;
  fingerprint = "b";
  assert.equal(cache.peek(), null, "指纹变了旧快照立即作废");
  const p4 = cache.get();
  assert.equal(loads, 3);
  release();
  await p4;
});

test("createModelInfoCache：加载失败可重试；force 绕过并发中的非强制加载", async () => {
  let attempts = 0;
  let fail = true;
  const cache = createModelInfoCache({
    load: async () => { attempts += 1; if (fail) throw new Error("boom"); return { modelCatalog: { available: true }, taskTierInfo: {} }; },
  });
  await assert.rejects(() => cache.get(), /boom/);
  assert.equal(cache.peek(), null);
  fail = false;
  await cache.get();
  assert.equal(attempts, 2, "失败后下一次 get 会重试");
  assert.equal(cache.peek().modelCatalog.available, true);
  assert.equal(typeof cache.generation(), "number");
});

// ---------------------------------------------------------------- 路由集成

test("/status 不等慢的宿主模型解析；/model-info 异步取回并进入内存缓存", async () => {
  const llm = makeSlowLlm({ delayMs: 60 });
  const env = setup({ llm });
  try {
    const saved = await env.put("/config", {
      taskTierCriticalModels: ["strong/pro", "mid/std"],
      taskTierRegularModels: ["mid/std"],
      taskTierToolModels: ["cheap/flash"],
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.data));
    assert.equal(saved.data.modelInfo.loading, true, "保存响应不等模型解析");
    const t0 = performance.now();
    const status = await env.get("/status");
    const elapsed = performance.now() - t0;
    assert.equal(status.status, 200);
    assert.ok(elapsed < 250, ` /status 应毫秒级返回，实际 ${elapsed.toFixed(1)}ms`);
    assert.equal(status.data.modelInfo.loading, true);
    assert.equal(status.data.modelCatalog, null, "模型目录未就绪时不拿默认值冒充");
    assert.equal(status.data.taskTierInfo, null);
    assert.deepEqual(status.data.taskTierCriticalModels, ["strong/pro", "mid/std"], "轻量配置字段立即可用");

    const info = await env.get("/model-info");
    assert.equal(info.status, 200, JSON.stringify(info.data));
    assert.equal(info.data.modelCatalog.available, true);
    assert.deepEqual(info.data.modelCatalog.models.map((item) => item.route), ["strong/pro", "mid/std", "cheap/flash"]);
    assert.deepEqual(info.data.taskTierInfo.invalidRoutes.critical, []);
    assert.deepEqual(
      info.data.taskTierInfo.effortPlan.critical.routes.map((r) => ({ route: r.route, effort: r.effort })),
      [{ route: "strong/pro", effort: "max" }, { route: "mid/std", effort: "medium" }],
    );
    assert.equal(info.data.modelInfo.loading, false);

    const listCalls = llm.calls.listModels;
    const resolveCalls = llm.calls.resolveModelInfo;
    const cached = await env.get("/status");
    assert.equal(cached.data.modelInfo.loading, false, "快照新鲜时 /status 直接给缓存");
    assert.equal(cached.data.modelCatalog.available, true);
    assert.equal(cached.data.taskTierInfo.invalidRoutes.critical.length, 0);
    const again = await env.get("/model-info");
    assert.equal(again.data.modelCatalog.models.length, 3);
    assert.equal(llm.calls.listModels, listCalls, "TTL 内不重复读宿主目录");
    assert.equal(llm.calls.resolveModelInfo, resolveCalls, "TTL 内不重复解析模型信息");
  } finally {
    env.restore();
  }
});

test("修改任务档位模型组：保存立即返回、旧快照作废，新自检由 /model-info 异步给出且复用目录缓存", async () => {
  const llm = makeSlowLlm({ delayMs: 30 });
  const env = setup({ llm });
  try {
    await env.put("/config", { taskTierCriticalModels: ["strong/pro"] });
    const first = await env.get("/model-info");
    assert.equal(first.status, 200);
    const listCallsAfterFirst = llm.calls.listModels;

    const t0 = performance.now();
    const saved = await env.put("/config", { taskTierCriticalModels: ["mid/std"] });
    const elapsed = performance.now() - t0;
    assert.equal(saved.status, 200, JSON.stringify(saved.data));
    assert.ok(elapsed < 250, `保存不应等待自检，实际 ${elapsed.toFixed(1)}ms`);
    assert.equal(saved.data.modelInfo.loading, true, "模型组变了，旧自检不能回显成新结果");
    assert.equal(saved.data.taskTierInfo, null);
    assert.deepEqual(saved.data.taskTierCriticalModels, ["mid/std"]);

    const next = await env.get("/model-info");
    assert.deepEqual(next.data.taskTierInfo.effortPlan.critical.routes.map((r) => r.route), ["mid/std"]);
    assert.equal(llm.calls.listModels, listCallsAfterFirst, "目录本身未变，复用 60s 目录缓存");
    const status = await env.get("/status");
    assert.equal(status.data.modelInfo.loading, false);
    assert.deepEqual(status.data.taskTierInfo.effortPlan.critical.routes.map((r) => r.route), ["mid/std"]);
  } finally {
    env.restore();
  }
});

test("冷却表变化会使快照失效；/model-info 返回冷却原因且并发请求去重", async () => {
  const llm = makeSlowLlm({ delayMs: 20 });
  const env = setup({ llm });
  try {
    await env.put("/config", { taskTierCriticalModels: ["cheap/flash"], taskTierRegularModels: [], taskTierToolModels: [] });
    const first = await env.get("/model-info");
    assert.equal(first.status, 200);
    const dir = join(env.home, "plugins", "dsh-decision-engine");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "model-cooldown.json"), JSON.stringify({
      version: 1,
      entries: [{ provider: "cheap", model: "flash", at: Date.now(), until: Date.now() + 60_000, hits: 1 }],
    }));
    const status = await env.get("/status");
    assert.equal(status.data.modelInfo.loading, true, "冷却表变了，旧自检作废");
    assert.equal(status.data.modelCatalog, null);
    const before = llm.calls.resolveModelInfo;
    // 上面 /status 已经踢了后台刷新（同一指纹），这两个并发 get 应共享它。
    const [a, b] = await Promise.all([env.get("/model-info"), env.get("/model-info")]);
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    const hit = a.data.taskTierInfo.invalidRoutes.critical.find((item) => item.route === "cheap/flash");
    assert.ok(hit !== undefined && hit.reason === "cooldown", JSON.stringify(a.data.taskTierInfo.invalidRoutes));
    assert.deepEqual(a.data.taskTierInfo.effortPlan.critical.routes, []);
    assert.equal(llm.calls.resolveModelInfo - before, 0, "并发请求共享进行中的那次刷新，不额外打宿主");
    // 首次目录 3 个模型 + 首次自检 1 条路由 + 冷却变化后自检 1 条路由 = 5；
    // 目录仍在 TTL 内，不再重复解析。
    assert.equal(llm.calls.resolveModelInfo, 5, "整段只跑两轮自检 + 一次目录");
  } finally {
    env.restore();
  }
});

test("inspectTaskTierGroups：跨档重复路由只解析一次；解析失败不拖垮其它路由（DEC-150）", async () => {
  const calls = [];
  const llm = {
    listProviders: () => [{ id: "strong" }, { id: "mid" }, { id: "bad" }],
    async resolveModelInfo(provider, model) {
      calls.push(`${provider}/${model}`);
      await tick(5);
      if (provider === "bad") throw new Error("boom");
      return { reasoning: { efforts: [{ id: provider === "strong" ? "high" : "low" }] } };
    },
  };
  const ctx = { get: (name) => (name === "llm" ? llm : undefined) };
  const cfg = {
    taskTierCriticalModels: ["strong/pro", "mid/std", "bad/x"],
    taskTierRegularModels: ["strong/pro", "mid/std"],
    taskTierToolModels: ["mid/std", "bad/x"],
  };
  const result = await inspectTaskTierGroups(ctx, cfg);
  assert.deepEqual(calls.sort(), ["bad/x", "mid/std", "strong/pro"], "三个不同路由各只解析一次，跨档复用");
  assert.deepEqual(result.effortPlan.critical.routes.map((r) => [r.route, r.effort]), [["strong/pro", "high"], ["mid/std", "low"]]);
  assert.deepEqual(result.effortPlan.regular.routes.map((r) => r.route), ["strong/pro", "mid/std"]);
  assert.deepEqual(result.invalidRoutes.critical, [{ route: "bad/x", reason: "unknown-model" }]);
  assert.deepEqual(result.invalidRoutes.regular, [], "别的档位里同一路由可用时不受另一档的失败影响");
  assert.deepEqual(result.invalidRoutes.tool, [{ route: "bad/x", reason: "unknown-model" }], "失败结果也被缓存，不在第三档重试");
});

test("没有 llm 服务的宿主：/status 不等，/model-info 返回 available=false", async () => {
  const env = setup();
  try {
    const status = await env.get("/status");
    assert.equal(status.status, 200);
    assert.equal(status.data.modelInfo.loading, true);
    assert.equal(status.data.modelCatalog, null);
    const info = await env.get("/model-info");
    assert.equal(info.status, 200);
    assert.equal(info.data.modelCatalog.available, false);
    assert.deepEqual(info.data.modelCatalog.models, []);
  } finally {
    env.restore();
  }
});

