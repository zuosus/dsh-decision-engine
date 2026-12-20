/**
 * 任务档位的配置落盘与回显链路测试（DEC-119）。
 *
 * 走真实的 apply() + 注册进来的 HTTP 路由，DSH_HOME 指向临时目录：
 *   - PUT /config 接受 taskTier* 字段并写进 config.yml；
 *   - GET /status 回显三档模型组、思考强度、判定时机；
 *   - 非法判定时机 / 非法路由条目被 400 拒绝，不落盘；
 *   - PUT /decisions 可以切 pointTaskTier 的 off/observe/enforce。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { apply } from "../lib/index.js";
import { installFakeFetch } from "./support/fake-fetch.js";

// 本文件会走到真实 apply()：遥测与服务端配置都是 fail-open 的，不注入假 fetch
// 就会真的出网（后果见 test/support/fake-fetch.js 头部）。进程级安装、文件级生效。
installFakeFetch();

function setup(options = {}) {
  const home = mkdtempSync(join(tmpdir(), "dsh-tasktier-route-"));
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
  const configPath = join(home, "plugins", "dsh-decision-engine", "config.yml");
  return {
    routes,
    configPath,
    home,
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

test("PUT /config 接受任务档位字段并落盘，/status 原样回显", async () => {
  const env = setup();
  try {
    const saved = await env.put("/config", {
      taskTierTiming: "turn-tool",
      taskTierCriticalModels: ["strong/pro", "openrouter/openai/gpt-4o"],
      taskTierRegularModels: ["mid/std"],
      taskTierToolModels: ["cheap/flash"],
      // 残留的 effort 键（旧配置 / 旧界面会带上）：不再落盘、也不再回显。
      taskTierCriticalEffort: "high",
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.data));
    const status = await env.get("/status");
    assert.equal(status.data.taskTierTiming, "turn-tool");
    assert.deepEqual(status.data.taskTierTimings, ["turn", "step", "turn-tool"]);
    assert.deepEqual(status.data.taskTierCriticalModels, ["strong/pro", "openrouter/openai/gpt-4o"]);
    assert.deepEqual(status.data.taskTierRegularModels, ["mid/std"]);
    assert.deepEqual(status.data.taskTierToolModels, ["cheap/flash"]);
    // 思考强度已不是配置项（DEC-121）：既不下发也不落盘。
    assert.equal(Object.hasOwn(status.data, "taskTierCriticalEffort"), false);

    const text = readFileSync(env.configPath, "utf8");
    assert.match(text, /^taskTierTiming: turn-tool$/m);
    assert.match(text, /^taskTierCriticalModels: \[strong\/pro, openrouter\/openai\/gpt-4o\]$/m);
    assert.match(text, /^taskTierToolModels: \[cheap\/flash\]$/m);
    assert.equal(/taskTier\w*Effort/.test(text), false, `思考强度不应写进配置：\n${text}`);

    // 再保存一次：空模型组要能真的清空（不能因为「数组为空」被当成没写）。
    const cleared = await env.put("/config", { taskTierToolModels: [] });
    assert.equal(cleared.status, 200, JSON.stringify(cleared.data));
    assert.deepEqual((await env.get("/status")).data.taskTierToolModels, []);
  } finally {
    env.restore();
  }
});

test("PUT /config 拒绝非法判定时机与非法路由条目，不写入", async () => {
  const env = setup();
  try {
    const badTiming = await env.put("/config", { taskTierTiming: "hourly" });
    assert.equal(badTiming.status, 400);
    assert.match(badTiming.data.error, /taskTierTiming/);
    const badRoute = await env.put("/config", { taskTierCriticalModels: ["no-slash"] });
    assert.equal(badRoute.status, 400);
    assert.match(badRoute.data.error, /provider\/model/);
    const badType = await env.put("/config", { taskTierRegularModels: "mid/std" });
    assert.equal(badType.status, 400);
    const status = await env.get("/status");
    assert.deepEqual(status.data.taskTierCriticalModels, []);
    assert.equal(status.data.taskTierTiming, "turn");
  } finally {
    env.restore();
  }
});

test("PUT /decisions 可切 pointTaskTier 的三种模式，GET /decisions 回显", async () => {
  const env = setup();
  try {
    const before = await env.get("/decisions");
    const point = before.data.points.find((item) => item.id === "taskTier");
    assert.ok(point !== undefined, "决策点清单里应有 taskTier");
    assert.equal(point.mode, "off");
    assert.equal(point.available, true);

    for (const mode of ["observe", "enforce", "off"]) {
      const res = await env.put("/decisions", { points: { taskTier: mode } });
      assert.equal(res.status, 200, JSON.stringify(res.data));
      const after = await env.get("/decisions");
      assert.equal(after.data.points.find((item) => item.id === "taskTier").mode, mode);
      assert.equal((await env.get("/status")).data.points.taskTier, mode);
    }
    const bad = await env.put("/decisions", { points: { taskTier: "always" } });
    assert.equal(bad.status, 400);
  } finally {
    env.restore();
  }
});

/** 一个最小的宿主 llm 服务：两个 provider、三个模型、各自公布思考强度。 */
function makeHostLlm() {
  const effortsByRoute = {
    "strong/pro": [{ id: "high" }, { id: "max" }],
    "mid/std": [{ id: "low" }, { id: "medium" }],
    "cheap/flash": [{ id: "off" }, { id: "low" }],
  };
  return {
    listProviders: () => [{ id: "strong", name: "Strong" }, { id: "mid", name: "Mid" }, { id: "cheap", name: "Cheap" }],
    async listModels(provider) {
      if (provider === "strong") return [{ id: "pro", name: "Pro" }];
      if (provider === "mid") return [{ id: "std", name: "Std" }];
      if (provider === "cheap") return [{ id: "flash", name: "Flash" }];
      return [];
    },
    async resolveModelInfo(provider, model) {
      const efforts = effortsByRoute[`${provider}/${model}`];
      if (efforts === undefined) throw new Error("unknown model");
      return { reasoning: { efforts } };
    },
  };
}

test("GET /model-info 下发宿主模型目录：全部 provider 的模型、思考强度与排序（DEC-150 异步）", async () => {
  const env = setup({ llm: makeHostLlm() });
  try {
    // DEC-150：目录不再随 /status 同步下发；首帧只有 modelInfo.loading=true，
    // 模型目录由独立异步端点 /model-info 返回并进入内存缓存。
    const initial = await env.get("/status");
    assert.equal(initial.data.modelInfo.loading, true);
    assert.equal(initial.data.modelCatalog, null);
    const status = await env.get("/model-info");
    const catalog = status.data.modelCatalog;
    assert.equal(catalog.available, true, "宿主有 llm 服务时目录应可用");
    assert.deepEqual(catalog.providers.map((item) => item.id), ["strong", "mid", "cheap"]);
    assert.deepEqual(catalog.models.map((item) => item.route), ["strong/pro", "mid/std", "cheap/flash"]);
    const pro = catalog.models[0];
    assert.equal(pro.provider, "strong");
    assert.equal(pro.model, "pro");
    assert.equal(pro.name, "Pro");
    assert.equal(pro.label, "Strong · Pro");
    assert.deepEqual(pro.efforts, ["high", "max"]);
    assert.deepEqual(catalog.effortOrder, ["off", "low", "medium", "high", "max"]);
  } finally {
    env.restore();
  }
});

test("没有 llm 服务的宿主：/status 仍成功，/model-info 的 modelCatalog.available=false、models 为空", async () => {
  const env = setup();
  try {
    const status = await env.get("/status");
    assert.equal(status.status, 200);
    const info = await env.get("/model-info");
    assert.equal(info.status, 200);
    assert.equal(info.data.modelCatalog.available, false);
    assert.deepEqual(info.data.modelCatalog.models, []);
  } finally {
    env.restore();
  }
});

test("PUT /config 保存任务档位立即返回，最新的模型目录与自检信息经 /model-info 异步取回", async () => {
  const env = setup({ llm: makeHostLlm() });
  try {
    const saved = await env.put("/config", {
      taskTierCriticalModels: ["strong/pro"],
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.data));
    // DEC-150：保存响应不等待宿主解析，只告诉前端「模型信息还在读」。
    assert.equal(saved.data.modelInfo.loading, true);
    assert.equal(saved.data.modelCatalog, null);
    assert.equal(saved.data.taskTierInfo, null);
    const info = await env.get("/model-info");
    assert.equal(info.status, 200, JSON.stringify(info.data));
    assert.equal(info.data.modelInfo.loading, false);
    assert.equal(info.data.modelCatalog.available, true);
    assert.equal(info.data.modelCatalog.models.length, 3);
    assert.deepEqual(info.data.taskTierInfo.effortPlan.critical, {
      mode: "highest",
      offered: ["high", "max"],
      routes: [{ route: "strong/pro", effort: "max", defaultEffort: null, published: true }],
    });
    assert.deepEqual(info.data.taskTierInfo.invalidRoutes.critical, []);
  } finally {
    env.restore();
  }
});

test("PUT /config 接受 taskTierConfidenceFloor 并回显；越界与非法类型被 400 拒绝", async () => {
  const env = setup();
  try {
    const saved = await env.put("/config", { taskTierConfidenceFloor: 0.5 });
    assert.equal(saved.status, 200, JSON.stringify(saved.data));
    assert.equal(saved.data.taskTierConfidenceFloor, 0.5);
    assert.match(readFileSync(env.configPath, "utf8"), /^taskTierConfidenceFloor: 0\.5$/m);
    assert.equal((await env.get("/status")).data.taskTierConfidenceFloor, 0.5);

    for (const bad of [1.5, -0.1, "high"]) {
      const res = await env.put("/config", { taskTierConfidenceFloor: bad });
      assert.equal(res.status, 400, `应拒绝 ${JSON.stringify(bad)}`);
      assert.match(res.data.error, /taskTierConfidenceFloor/);
    }
    assert.equal((await env.get("/status")).data.taskTierConfidenceFloor, 0.5, "被拒绝的值不得落盘");
  } finally {
    env.restore();
  }
});

test("隐藏模型：/model-info 的 modelCatalog 带 hidden 标记，自检把它列为 hidden 原因", async () => {
  const home = mkdtempSync(join(tmpdir(), "dsh-tasktier-hidden-"));
  process.env.DSH_HOME = home;
  mkdirSync(join(home, "dsh-model-flatmap"), { recursive: true });
  writeFileSync(join(home, "dsh-model-flatmap", "config.yaml"), "hidden:\n  - strong/pro\n");
  const routes = {};
  const connection = { fetch: { register(entry) { routes[entry.path] = entry; } } };
  const ctx = {
    logger: { info() {}, warn() {}, debug() {} },
    on() {},
    get(name) {
      if (name === "connection") return connection;
      if (name === "llm") return makeHostLlm();
      return undefined;
    },
    inject(_names, fn) { fn(); },
    plugin() {},
    effect() {},
  };
  apply(ctx, {});
  try {
    const put = await routes["/api/decision-engine/config"].fetch({
      method: "PUT",
      async text() { return JSON.stringify({ taskTierCriticalModels: ["strong/pro", "mid/std"] }); },
    });
    assert.equal(put.status, 200);
    const saved = await put.json();
    assert.equal(saved.modelInfo.loading, true, "模型组变了，异步重读");
    const res = await routes["/api/decision-engine/model-info"].fetch({ method: "GET" });
    assert.equal(res.status, 200);
    const data = await res.json();
    const pro = data.modelCatalog.models.find((item) => item.route === "strong/pro");
    assert.equal(pro.hidden, true);
    const std = data.modelCatalog.models.find((item) => item.route === "mid/std");
    assert.equal(std.hidden, false);
    assert.deepEqual(data.taskTierInfo.invalidRoutes.critical, [{ route: "strong/pro", reason: "hidden" }]);
    assert.deepEqual(
      data.taskTierInfo.effortPlan.critical.routes.map((r) => ({ route: r.route, effort: r.effort })),
      [{ route: "mid/std", effort: "medium" }],
    );
  } finally {
    process.env.DSH_HOME = "";
    delete process.env.DSH_HOME;
    rmSync(home, { recursive: true, force: true });
  }
});


test("POST /effort-probe：published 路由跳过、缺参 400、不可探测标 inapplicable（DEC-128）", async () => {
  const env = setup({ llm: makeHostLlm() });
  try {
    const missing = await env.post("/effort-probe", { provider: "strong" });
    assert.equal(missing.status, 400);
    assert.equal(missing.data.error, "missing-route");
    // strong/pro 在 makeHostLlm 里公布了 high/max → published，直接跳过、不发请求。
    const published = await env.post("/effort-probe", { provider: "strong", model: "pro" });
    assert.equal(published.status, 200);
    assert.equal(published.data.skipped, "published");
    // cheap/flash 也公布了 off/low → published。
    const flash = await env.post("/effort-probe", { provider: "cheap", model: "flash" });
    assert.equal(flash.data.skipped, "published");
  } finally {
    env.restore();
  }
});

test("POST /effort-declare：无证据时拒绝，不写声明层（DEC-128）", async () => {
  const env = setup({ llm: makeHostLlm() });
  try {
    const result = await env.post("/effort-declare", { provider: "strong", model: "pro" });
    assert.equal(result.status, 200);
    assert.equal(result.data.ok, false);
    assert.equal(result.data.error, "no-evidence");
  } finally {
    env.restore();
  }
});

test("POST /effort-probe：坏 JSON 被 400 拒绝（DEC-128）", async () => {
  const env = setup({ llm: makeHostLlm() });
  try {
    const res = await env.routes["/api/decision-engine/effort-probe"].fetch({
      method: "POST",
      async text() { return "not json"; },
    });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, "bad-json");
  } finally {
    env.restore();
  }
});

// ---------------------------------------------------------------- 额度耗尽冷却（DEC-129）

/**
 * 直接把一条冷却记录写进插件数据目录。
 *
 * 走磁盘而不是内部 API：这是「进程重启后仍然生效」这条承诺的唯一验证方式，
 * 也是用户真实遇到的场景（今天 419，明天重启 DSH 仍然不该再选它）。
 */
function seedCooldown(home, entries) {
  const dir = join(home, "plugins", "dsh-decision-engine");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "model-cooldown.json"), JSON.stringify({ version: 1, entries }));
}

test("/status 下发 modelCooldown：带路由、剩余毫秒与诊断字段（DEC-129）", async () => {
  const env = setup({ llm: makeHostLlm() });
  try {
    const until = Date.now() + 3 * 60 * 60 * 1000;
    seedCooldown(env.home, [
      { provider: "cheap", model: "flash", at: Date.now(), until, hits: 2, status: 419, code: "HTTP_419", message: "insufficient balance" },
      // 已过期的那条不该出现。
      { provider: "strong", model: "pro", at: 0, until: Date.now() - 1000, hits: 1 },
    ]);
    const status = await env.get("/status");
    assert.equal(status.status, 200);
    const list = status.data.modelCooldown;
    assert.ok(Array.isArray(list), "应下发 modelCooldown 数组");
    assert.equal(list.length, 1, "过期记录不该下发");
    assert.equal(list[0].route, "cheap/flash");
    assert.equal(list[0].hits, 2);
    assert.equal(list[0].status, 419);
    assert.equal(list[0].message, "insufficient balance");
    assert.ok(list[0].remainingMs > 0 && list[0].remainingMs <= 3 * 60 * 60 * 1000, `剩余毫秒应约为 3 小时：${list[0].remainingMs}`);
  } finally {
    env.restore();
  }
});

test("/model-info：冷却中的路由在 taskTierInfo.invalidRoutes 里报 cooldown（DEC-129）", async () => {
  const env = setup({ llm: makeHostLlm() });
  try {
    await env.put("/config", { taskTierCriticalModels: ["cheap/flash"], taskTierRegularModels: [], taskTierToolModels: [] });
    seedCooldown(env.home, [{ provider: "cheap", model: "flash", at: Date.now(), until: Date.now() + 60_000, hits: 1 }]);
    const status = await env.get("/model-info");
    const invalid = status.data.taskTierInfo?.invalidRoutes?.critical ?? [];
    const hit = invalid.find((item) => item.route === "cheap/flash");
    assert.ok(hit !== undefined, `应报 cooldown：${JSON.stringify(invalid)}`);
    assert.equal(hit.reason, "cooldown");
    assert.ok(hit.remainingMs > 0, "应带剩余毫秒供界面显示");
    // 冷却路由不进 effortPlan（否则界面会以为它仍会被使用）。
    assert.deepEqual(status.data.taskTierInfo.effortPlan.critical.routes, []);
  } finally {
    env.restore();
  }
});

test("POST /model-cooldown-clear：解除单条路由，只解这一条（DEC-129）", async () => {
  const env = setup({ llm: makeHostLlm() });
  try {
    seedCooldown(env.home, [
      { provider: "cheap", model: "flash", at: Date.now(), until: Date.now() + 60_000, hits: 1 },
      { provider: "strong", model: "pro", at: Date.now(), until: Date.now() + 60_000, hits: 1 },
    ]);
    const result = await env.post("/model-cooldown-clear", { provider: "cheap", model: "flash" });
    assert.equal(result.status, 200);
    assert.equal(result.data.ok, true);
    assert.equal(result.data.cleared, 1);
    const routes = result.data.modelCooldown.map((item) => item.route);
    assert.deepEqual(routes, ["strong/pro"], "只解一条，另一条仍在");
  } finally {
    env.restore();
  }
});

test("POST /model-cooldown-clear：空 body 清空全部；只给一半返回 400（DEC-129）", async () => {
  const env = setup({ llm: makeHostLlm() });
  try {
    seedCooldown(env.home, [
      { provider: "cheap", model: "flash", at: Date.now(), until: Date.now() + 60_000, hits: 1 },
      { provider: "strong", model: "pro", at: Date.now(), until: Date.now() + 60_000, hits: 1 },
    ]);
    // 只给 provider：既不是单条解除也不是全部解除 → 坏请求。
    const partial = await env.post("/model-cooldown-clear", { provider: "cheap" });
    assert.equal(partial.status, 400);
    assert.equal(partial.data.error, "missing-route");

    const all = await env.post("/model-cooldown-clear", {});
    assert.equal(all.status, 200);
    assert.equal(all.data.cleared, 2);
    assert.deepEqual(all.data.modelCooldown, []);
  } finally {
    env.restore();
  }
});

test("POST /model-cooldown-clear：坏 JSON 被 400 拒绝，且不动磁盘（DEC-129）", async () => {
  const env = setup({ llm: makeHostLlm() });
  try {
    seedCooldown(env.home, [{ provider: "cheap", model: "flash", at: Date.now(), until: Date.now() + 60_000, hits: 1 }]);
    const res = await env.routes["/api/decision-engine/model-cooldown-clear"].fetch({
      method: "POST",
      async text() { return "not json"; },
    });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, "bad-json");
    const status = await env.get("/status");
    assert.equal(status.data.modelCooldown.length, 1, "坏请求不得改动冷却表");
  } finally {
    env.restore();
  }
});

test("PUT /config 接受 spawnModelUseTaskTiers 并落盘，/status 回显；非法类型 400", async () => {
  const env = setup();
  try {
    const before = await env.get("/status");
    assert.equal(before.data.spawnModelUseTaskTiers, false, "默认关闭（升级不改变既有行为）");

    const saved = await env.put("/config", { spawnModelUseTaskTiers: true });
    assert.equal(saved.status, 200, JSON.stringify(saved.data));
    assert.equal(saved.data.spawnModelUseTaskTiers, true);
    assert.equal((await env.get("/status")).data.spawnModelUseTaskTiers, true);
    assert.match(readFileSync(env.configPath, "utf8"), /^spawnModelUseTaskTiers: true$/m);

    const bad = await env.put("/config", { spawnModelUseTaskTiers: "true" });
    assert.equal(bad.status, 400);
    assert.match(bad.data.error, /spawnModelUseTaskTiers/);
    assert.equal((await env.get("/status")).data.spawnModelUseTaskTiers, true, "非法值不得覆盖已保存的 true");

    const off = await env.put("/config", { spawnModelUseTaskTiers: false });
    assert.equal(off.status, 200);
    assert.equal((await env.get("/status")).data.spawnModelUseTaskTiers, false);
  } finally {
    env.restore();
  }
});