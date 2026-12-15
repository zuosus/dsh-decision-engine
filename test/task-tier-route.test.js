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
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { apply } from "../lib/index.js";

function setup() {
  const home = mkdtempSync(join(tmpdir(), "dsh-tasktier-route-"));
  process.env.DSH_HOME = home;
  const routes = {};
  const connection = { fetch: { register(entry) { routes[entry.path] = entry; } } };
  const ctx = {
    logger: { info() {}, warn() {}, debug() {} },
    on() {},
    get(name) { return name === "connection" ? connection : undefined; },
    inject(_names, fn) { fn(); },
    plugin() {},
    effect() {},
  };
  apply(ctx, {});
  const configPath = join(home, "plugins", "dsh-decision-engine", "config.yml");
  return {
    routes,
    configPath,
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
      taskTierCriticalEffort: "high",
      taskTierRegularModels: ["mid/std"],
      taskTierRegularEffort: "",
      taskTierToolModels: ["cheap/flash"],
      taskTierToolEffort: "low",
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.data));
    const status = await env.get("/status");
    assert.equal(status.data.taskTierTiming, "turn-tool");
    assert.deepEqual(status.data.taskTierTimings, ["turn", "step", "turn-tool"]);
    assert.deepEqual(status.data.taskTierCriticalModels, ["strong/pro", "openrouter/openai/gpt-4o"]);
    assert.equal(status.data.taskTierCriticalEffort, "high");
    assert.deepEqual(status.data.taskTierRegularModels, ["mid/std"]);
    assert.equal(status.data.taskTierRegularEffort, "");
    assert.deepEqual(status.data.taskTierToolModels, ["cheap/flash"]);
    assert.equal(status.data.taskTierToolEffort, "low");

    const text = readFileSync(env.configPath, "utf8");
    assert.match(text, /^taskTierTiming: turn-tool$/m);
    assert.match(text, /^taskTierCriticalModels: \[strong\/pro, openrouter\/openai\/gpt-4o\]$/m);
    assert.match(text, /^taskTierCriticalEffort: high$/m);
    assert.match(text, /^taskTierToolModels: \[cheap\/flash\]$/m);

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
