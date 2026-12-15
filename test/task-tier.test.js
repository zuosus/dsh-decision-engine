/**
 * 任务档位纯函数层测试（DEC-119）。
 *
 * 覆盖：路由文本解析（model 里带 `/`）、三档配置读取与去重、选择比较、
 * 保存校验、`/status` 回显字段。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_TASK_TIER_CONFIDENCE_FLOOR,
  TASK_TIERS,
  TASK_TIER_TIMINGS,
  taskTierConfidenceFloor,
  findTier,
  pickTierEffort,
  formatSelection,
  formatTierRoute,
  hasAnyTierRoutes,
  normalizeTiming,
  parseTierRoute,
  readTaskTierGroups,
  sameSelection,
  taskTierStatusFields,
  validateTaskTierPatch,
} from "../lib/task-tier.js";

test("固定三档：critical / regular / tool，rank 从高到低", () => {
  assert.deepEqual(TASK_TIERS.map((tier) => tier.id), ["critical", "regular", "tool"]);
  assert.ok(findTier("critical").rank > findTier("regular").rank);
  assert.ok(findTier("regular").rank > findTier("tool").rank);
  assert.equal(findTier("nope"), undefined);
  assert.deepEqual([...TASK_TIER_TIMINGS], ["turn", "step", "turn-tool"]);
});

test("路由文本按第一个 / 切分：model 里的 / 原样保留", () => {
  assert.deepEqual(parseTierRoute("openrouter/openai/gpt-4o"), { provider: "openrouter", model: "openai/gpt-4o" });
  assert.deepEqual(parseTierRoute("  deepseek/deepseek-v4  "), { provider: "deepseek", model: "deepseek-v4" });
  assert.equal(formatTierRoute({ provider: "openrouter", model: "openai/gpt-4o" }), "openrouter/openai/gpt-4o");
  for (const bad of ["", "no-slash", "/model", "provider/", "   ", null, 42]) {
    assert.equal(parseTierRoute(bad), undefined, `应拒绝：${String(bad)}`);
  }
});

test("readTaskTierGroups：读三档、去重、丢弃非法条目、带固定强度策略", () => {
  const cfg = {
    taskTierCriticalModels: ["strong/pro", "strong/pro", "bad", "openrouter/openai/gpt-4o"],
    taskTierCriticalEffort: " high ",
    taskTierRegularModels: ["mid/std"],
    taskTierRegularEffort: "",
    taskTierToolModels: [],
  };
  const groups = readTaskTierGroups(cfg);
  assert.deepEqual(groups.map((group) => group.id), ["critical", "regular", "tool"]);
  assert.deepEqual(groups[0].models, ["strong/pro", "openrouter/openai/gpt-4o"]);
  assert.deepEqual(groups[0].routes, [
    { provider: "strong", model: "pro" },
    { provider: "openrouter", model: "openai/gpt-4o" },
  ]);
  // 思考强度不再是配置项（DEC-121）：即使 yml 里还留着 effort 键也不读。
  assert.equal(Object.hasOwn(groups[0], "effort"), false);
  assert.deepEqual(groups.map((group) => group.effortMode), ["highest", "default", "low"]);
  assert.deepEqual(groups[1].models, ["mid/std"]);
  assert.deepEqual(groups[2].routes, []);
  assert.equal(hasAnyTierRoutes(cfg), true);
  assert.equal(hasAnyTierRoutes({}), false);
});

test("sameSelection：provider/model/显式 effort 全等才算相同", () => {
  const base = { provider: "p", model: "m" };
  assert.equal(sameSelection(base, { provider: "p", model: "m" }), true);
  assert.equal(sameSelection(base, { provider: "p", model: "m", reasoningEffort: "high" }), false);
  assert.equal(
    sameSelection({ ...base, reasoningEffort: "high" }, { provider: "p", model: "m", reasoningEffort: "high" }),
    true,
  );
  assert.equal(sameSelection(base, { provider: "p", model: "other" }), false);
  assert.equal(sameSelection(undefined, base), false);
});

test("formatSelection：带显式强度时显示 @ effort", () => {
  assert.equal(formatSelection({ provider: "p", model: "m" }), "p/m");
  assert.equal(formatSelection({ provider: "p", model: "m", reasoningEffort: "high" }), "p/m @ high");
  assert.equal(formatSelection({ provider: "p", model: "m", effort: "low" }), "p/m @ low");
  assert.equal(formatSelection(undefined), "");
});

test("normalizeTiming：未知值退回 turn", () => {
  assert.equal(normalizeTiming("step"), "step");
  assert.equal(normalizeTiming("turn-tool"), "turn-tool");
  assert.equal(normalizeTiming("bogus"), "turn");
  assert.equal(normalizeTiming(undefined), "turn");
});

test("validateTaskTierPatch：合法补丁通过，非法时机 / 非数组 / 坏路由被拒；effort 键不再校验", () => {
  assert.deepEqual(
    validateTaskTierPatch({
      taskTierTiming: "step",
      taskTierCriticalModels: ["strong/pro"],
    }),
    { ok: true },
  );
  assert.equal(validateTaskTierPatch({ taskTierTiming: "hourly" }).ok, false);
  assert.equal(validateTaskTierPatch({ taskTierRegularModels: "strong/pro" }).ok, false);
  assert.equal(validateTaskTierPatch({ taskTierToolModels: ["no-slash"] }).ok, false);
  // effort 已不是配置项：残留键既不生效也不报错（DEC-121）。
  assert.equal(validateTaskTierPatch({ taskTierCriticalEffort: 5 }).ok, true);
  assert.equal(validateTaskTierPatch({}).ok, true);
});

test("taskTierStatusFields：回显三档模型组与时机，不再回显思考强度", () => {
  const fields = taskTierStatusFields({
    taskTierTiming: "bad",
    taskTierCriticalModels: ["strong/pro", "bad"],
    taskTierCriticalEffort: "high",
    taskTierRegularModels: ["mid/std"],
    taskTierToolModels: ["cheap/flash"],
    taskTierToolEffort: "low",
  });
  assert.equal(fields.taskTierTiming, "turn");
  assert.deepEqual(fields.taskTierTimings, ["turn", "step", "turn-tool"]);
  assert.deepEqual(fields.taskTierCriticalModels, ["strong/pro"]);
  assert.deepEqual(fields.taskTierRegularModels, ["mid/std"]);
  assert.deepEqual(fields.taskTierToolModels, ["cheap/flash"]);
  for (const key of Object.keys(fields)) {
    assert.equal(/Effort/.test(key), false, `不应再回显思考强度字段：${key}`);
  }
});

test("pickTierEffort：关键取最高、常规跟随默认、工具优先 off / low", () => {
  const ascending = ["off", "low", "medium", "high", "max"];
  assert.equal(pickTierEffort("critical", ascending), "max");
  assert.equal(pickTierEffort("critical", ["low", "medium"]), "medium");
  assert.equal(pickTierEffort("regular", ascending), undefined, "常规档不传强度 = 跟随默认");
  assert.equal(pickTierEffort("tool", ascending), "off");
  assert.equal(pickTierEffort("tool", ["low", "high"]), "low");
  assert.equal(pickTierEffort("tool", ["none", "low"]), "none", "none 与 off 等价，优先用它");
  assert.equal(pickTierEffort("tool", ["minimal", "high"]), "minimal");
  assert.equal(pickTierEffort("tool", ["high", "max"]), undefined, "没有低档时跟随默认");
  assert.equal(pickTierEffort("critical", []), undefined, "模型没公布强度就不传");
  assert.equal(pickTierEffort("nope", ascending), undefined);
});

test("taskTierConfidenceFloor：默认 0.35；候选多于 1 个时按 1.5/候选数抬高；单候选不校准", () => {
  assert.equal(DEFAULT_TASK_TIER_CONFIDENCE_FLOOR, 0.35);
  assert.equal(taskTierConfidenceFloor({}, 3), 0.5, "3 个候选时 1.5/3=0.5 应抬高门槛");
  assert.equal(taskTierConfidenceFloor({}, 1), 0.35, "单候选没有歧义，不做校准");
  assert.equal(taskTierConfidenceFloor({ taskTierConfidenceFloor: 0.6 }, 1), 0.6);
  // config.yml 的小数会被解析成字符串，必须也认。
  assert.equal(taskTierConfidenceFloor({ taskTierConfidenceFloor: "0.8" }, 1), 0.8);
  assert.equal(taskTierConfidenceFloor({ taskTierConfidenceFloor: 0.1 }, 4), 0.375, "1.5/4=0.375 高于配置的 0.1");
  assert.equal(taskTierConfidenceFloor({ taskTierConfidenceFloor: "bogus" }, 1), 0.35, "读不出来用默认");
  assert.equal(taskTierConfidenceFloor({}, 0), 0.35, "候选为 0 不除零");
});

test("taskTierStatusFields：回显置信门槛，缺省用默认值", () => {
  assert.equal(taskTierStatusFields({}).taskTierConfidenceFloor, 0.35);
  assert.equal(taskTierStatusFields({ taskTierConfidenceFloor: "0.5" }).taskTierConfidenceFloor, 0.5);
});

test("validateTaskTierPatch：置信门槛必须是 0..1 的数字（含数字字符串）", () => {
  assert.deepEqual(validateTaskTierPatch({ taskTierConfidenceFloor: 0.5 }), { ok: true });
  assert.deepEqual(validateTaskTierPatch({ taskTierConfidenceFloor: "0.5" }), { ok: true });
  for (const bad of [1.5, -0.1, "high", null, Number.NaN]) {
    assert.equal(validateTaskTierPatch({ taskTierConfidenceFloor: bad }).ok, false, `应拒绝 ${String(bad)}`);
  }
});
