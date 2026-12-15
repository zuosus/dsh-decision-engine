/**
 * 任务档位纯函数层测试（DEC-119）。
 *
 * 覆盖：路由文本解析（model 里带 `/`）、三档配置读取与去重、选择比较、
 * 保存校验、`/status` 回显字段。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  TASK_TIERS,
  TASK_TIER_TIMINGS,
  findTier,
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

test("readTaskTierGroups：读三档、去重、丢弃非法条目、trim effort", () => {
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
  assert.equal(groups[0].effort, "high");
  assert.deepEqual(groups[1].models, ["mid/std"]);
  assert.equal(groups[1].effort, "");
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

test("validateTaskTierPatch：合法补丁通过，非法时机 / 非数组 / 坏路由 / 非字符串 effort 被拒", () => {
  assert.deepEqual(
    validateTaskTierPatch({
      taskTierTiming: "step",
      taskTierCriticalModels: ["strong/pro"],
      taskTierCriticalEffort: "high",
    }),
    { ok: true },
  );
  assert.equal(validateTaskTierPatch({ taskTierTiming: "hourly" }).ok, false);
  assert.equal(validateTaskTierPatch({ taskTierRegularModels: "strong/pro" }).ok, false);
  assert.equal(validateTaskTierPatch({ taskTierToolModels: ["no-slash"] }).ok, false);
  assert.equal(validateTaskTierPatch({ taskTierCriticalEffort: 5 }).ok, false);
  assert.equal(validateTaskTierPatch({}).ok, true);
});

test("taskTierStatusFields：回显三档模型组与强度、时机", () => {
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
  assert.equal(fields.taskTierCriticalEffort, "high");
  assert.deepEqual(fields.taskTierRegularModels, ["mid/std"]);
  assert.equal(fields.taskTierRegularEffort, "");
  assert.deepEqual(fields.taskTierToolModels, ["cheap/flash"]);
  assert.equal(fields.taskTierToolEffort, "low");
});
