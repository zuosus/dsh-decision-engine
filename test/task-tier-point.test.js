/**
 * 任务档位适配器测试（DEC-119）。
 *
 * 不起 DSH：用最小 ctx / session / agent 桩记录真实副作用（model.select 调用、
 * reject 决定、消息重新入队），配真实 runner（spec 走 POINT_SPECS）。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { mountTaskTierPoint, inspectTaskTierGroups } from "../lib/adapters/task-tier.js";
import { POINT_SPECS } from "../lib/points/spec.js";

const LLM_TABLE = {
  "strong/pro": ["high", "max"],
  "mid/std": ["low", "medium"],
  "cheap/flash": ["off", "low"],
};

const LLM = {
  listProviders: () => [{ id: "strong" }, { id: "mid" }, { id: "cheap" }],
  async resolveModelInfo(provider, model) {
    const efforts = LLM_TABLE[`${provider}/${model}`];
    if (efforts === undefined) throw new Error(`unknown model ${provider}/${model}`);
    return { reasoning: { efforts: efforts.map((id) => ({ id, name: id })) } };
  },
};

const baseCfg = (over = {}) => ({
  recentMessages: 0,
  recentMessageChars: 240,
  taskTierTiming: "turn",
  taskTierCriticalModels: ["strong/pro"],
  taskTierRegularModels: ["mid/std"],
  taskTierToolModels: ["cheap/flash"],
  ...over,
});

const choice = (value, confidence = 0.9) => ({
  type: "choice",
  choice: value,
  confidence,
  probabilities: {},
});

function makeRunner({ mode = "enforce", cfg = baseCfg(), answers } = {}) {
  const calls = [];
  const runner = {
    participates: (id) => id === "taskTier" && mode !== "off",
    enforces: (id) => id === "taskTier" && mode === "enforce",
    async ask(id, input, meta) {
      calls.push({ id, input, meta });
      if (mode === "off") return { mode: "off", action: undefined };
      const spec = POINT_SPECS[id];
      const raw = typeof answers === "function" ? answers(input) : answers;
      const parsed = spec.parse(raw ?? {});
      const action = parsed === undefined ? undefined : spec.decide(parsed, cfg, input);
      return { mode, action };
    },
  };
  return { runner, calls };
}

function makeCtx(services = {}) {
  const llm = Object.hasOwn(services, "llm") ? services.llm : LLM;
  const hooks = new Map();
  return {
    logger: { info() {}, warn() {} },
    on(name, listener, options) {
      const list = hooks.get(name) ?? [];
      list.push({ listener, options });
      hooks.set(name, list);
      return () => {};
    },
    get(name) {
      return name === "llm" ? llm ?? undefined : undefined;
    },
    listener(name) {
      return hooks.get(name)?.[0]?.listener;
    },
    optionsOf(name) {
      return hooks.get(name)?.[0]?.options;
    },
  };
}

let seq = 0;
function makeSession({ origin, events = [] } = {}) {
  seq += 1;
  return {
    id: `session-${seq}`,
    header: { cwd: "/tmp", ...(origin === undefined ? {} : { origin }) },
    events,
    surface: { nodes: [] },
    snapshotEvents: () => events,
    eventAt: (index) => events[index],
  };
}

function makeAgent(session, over = {}) {
  let release;
  const gate = over.gateIdle === true ? new Promise((resolve) => { release = resolve; }) : null;
  const selectCalls = [];
  const followupCalls = [];
  const spliceCalls = [];
  const agent = {
    session,
    model: { select(selection) { selectCalls.push(selection); } },
    followup(message) { followupCalls.push(message); },
    inbox: { splice(target, start, deleteCount, inserted) { spliceCalls.push({ target, start, deleteCount, inserted }); return []; } },
    whenIdle: over.noWhenIdle === true ? undefined : () => gate ?? Promise.resolve(),
    selectCalls,
    followupCalls,
    spliceCalls,
    releaseIdle() { release?.(); },
  };
  if (over.selectError === true) agent.model.select = () => { throw new Error("select boom"); };
  return agent;
}

const userMessage = (id, text) => ({
  id,
  role: "user",
  content: [{ type: "text", text }],
  source: { kind: "user" },
});

const payloadOf = (agent, over = {}) => ({
  agent,
  turn: 1,
  step: 1,
  messages: [],
  modelSelection: { provider: "mid", model: "std" },
  ...over,
});

const nextEnter = (payload) => async () => ({ kind: "enter", messages: payload.messages });
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function deps(runner, cfg, telemetry = { noteAdapterError() {} }) {
  return { runner, getConfig: () => cfg, digestRecent: () => "recent", telemetry };
}

test("enforce + turn：攻坚档 → select 新路由并 reject，idle 后原样重新入队；重入队后不再重问", async () => {
  const cfg = baseCfg();
  const { runner, calls } = makeRunner({ cfg, answers: () => ({ route: choice("r0") }) });
  const ctx = makeCtx();
  mountTaskTierPoint(ctx, deps(runner, cfg));
  assert.deepEqual(ctx.optionsOf("agent/pre-step"), { prepend: true });
  const session = makeSession();
  const agent = makeAgent(session, { gateIdle: true });
  const message = userMessage("m-1", "请帮我做架构重构");
  const payload = payloadOf(agent, { messages: [message] });
  const listener = ctx.listener("agent/pre-step");

  const first = await listener(payload, nextEnter(payload));
  assert.deepEqual(first, { kind: "reject" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].id, "taskTier");
  assert.equal(calls[0].input.incoming, "请帮我做架构重构");
  assert.equal(calls[0].input.timing, "turn");
  assert.equal(calls[0].input.afterToolResult, false);
  assert.deepEqual(calls[0].input.current, { provider: "mid", model: "std" });
  assert.equal(agent.selectCalls.length, 1);
  // 关键档固定取该模型公布的最高强度：strong/pro 公布 high / max → max。
  assert.deepEqual(agent.selectCalls[0], { provider: "strong", model: "pro", reasoningEffort: "max" });
  assert.equal(agent.followupCalls.length, 0, "turn 收敛为 idle 之前不得重新入队");

  agent.releaseIdle();
  await tick();
  assert.deepEqual(agent.followupCalls, [message], "必须重新入队同一个消息对象");

  // 重入队后的 pre-step：同一消息 → 不重问，直接放行。
  const secondPayload = payloadOf(agent, {
    turn: 2,
    messages: [message],
    modelSelection: { provider: "strong", model: "pro", reasoningEffort: "max" },
  });
  const second = await listener(secondPayload, nextEnter(secondPayload));
  assert.deepEqual(second, { kind: "enter", messages: [message] });
  assert.equal(calls.length, 1, "重入队的那一步不得再次询问决策模型");
  assert.equal(agent.selectCalls.length, 1);
});

test("observe：会询问，但不 select、不 reject", async () => {
  const cfg = baseCfg();
  const { runner, calls } = makeRunner({ cfg, mode: "observe", answers: () => ({ route: choice("r0") }) });
  const ctx = makeCtx();
  mountTaskTierPoint(ctx, deps(runner, cfg));
  const agent = makeAgent(makeSession());
  const message = userMessage("m-1", "重构");
  const payload = payloadOf(agent, { messages: [message] });
  const result = await ctx.listener("agent/pre-step")(payload, nextEnter(payload));
  assert.deepEqual(result, { kind: "enter", messages: [message] });
  assert.equal(calls.length, 1);
  assert.equal(agent.selectCalls.length, 0);
  assert.equal(agent.followupCalls.length, 0);
});

test("off：不询问、直接放行", async () => {
  const cfg = baseCfg();
  const { runner, calls } = makeRunner({ cfg, mode: "off" });
  const ctx = makeCtx();
  mountTaskTierPoint(ctx, deps(runner, cfg));
  const agent = makeAgent(makeSession());
  const payload = payloadOf(agent, { messages: [userMessage("m-1", "重构")] });
  const result = await ctx.listener("agent/pre-step")(payload, nextEnter(payload));
  assert.equal(result.kind, "enter");
  assert.equal(calls.length, 0);
});

test("三档都没配模型组 → 完全不问，直接放行", async () => {
  const cfg = baseCfg({
    taskTierCriticalModels: [],
    taskTierRegularModels: [],
    taskTierToolModels: [],
  });
  const { runner, calls } = makeRunner({ cfg, answers: () => ({ route: choice("r0") }) });
  const ctx = makeCtx();
  mountTaskTierPoint(ctx, deps(runner, cfg));
  const agent = makeAgent(makeSession());
  const payload = payloadOf(agent, { messages: [userMessage("m-1", "重构")] });
  const result = await ctx.listener("agent/pre-step")(payload, nextEnter(payload));
  assert.equal(result.kind, "enter");
  assert.equal(calls.length, 0);
});

test("候选只保留宿主可用路由；强度按档推导（关键=最高、常规=默认、工具=off）", async () => {
  const cfg = baseCfg({
    // 配置里残留的 effort 键不再生效（DEC-121）：即使写成 low 也不会过滤路由。
    taskTierCriticalModels: ["strong/pro", "ghost/model", "strong/missing"],
    taskTierCriticalEffort: "low",
    taskTierRegularModels: ["mid/std"],
    taskTierToolModels: ["cheap/flash"],
  });
  const { runner, calls } = makeRunner({
    cfg,
    answers: () => ({ route: choice("r0") }),
  });
  const ctx = makeCtx();
  mountTaskTierPoint(ctx, deps(runner, cfg));
  const agent = makeAgent(makeSession());
  const payload = payloadOf(agent, {
    messages: [userMessage("m-1", "查一下")],
    modelSelection: { provider: "strong", model: "pro" },
  });
  await ctx.listener("agent/pre-step")(payload, nextEnter(payload));
  assert.deepEqual(calls[0].input.candidates, [
    { tier: "critical", provider: "strong", model: "pro", effort: "max" },
    { tier: "regular", provider: "mid", model: "std" },
    { tier: "tool", provider: "cheap", model: "flash", effort: "off" },
  ]);
  assert.deepEqual(agent.selectCalls[0], { provider: "strong", model: "pro", reasoningEffort: "max" });
});

test("没有任何可用路由 → 不问；宿主没有 llm 服务 → 也不问", async () => {
  const cfg = baseCfg({ taskTierCriticalModels: ["ghost/model"], taskTierRegularModels: [], taskTierToolModels: [] });
  const { runner, calls } = makeRunner({ cfg });
  const ctx = makeCtx();
  mountTaskTierPoint(ctx, deps(runner, cfg));
  const agent = makeAgent(makeSession());
  const payload = payloadOf(agent, { messages: [userMessage("m-1", "x")] });
  await ctx.listener("agent/pre-step")(payload, nextEnter(payload));
  assert.equal(calls.length, 0);

  const noLlmCtx = makeCtx({ llm: null });
  const runner2 = makeRunner({ cfg: baseCfg() });
  mountTaskTierPoint(noLlmCtx, deps(runner2.runner, baseCfg()));
  const agent2 = makeAgent(makeSession());
  const payload2 = payloadOf(agent2, { messages: [userMessage("m-2", "x")] });
  await noLlmCtx.listener("agent/pre-step")(payload2, nextEnter(payload2));
  assert.equal(runner2.calls.length, 0);
});

test("选中的路由与当前选择一致 → 不 select、不 reject", async () => {
  const cfg = baseCfg();
  const { runner, calls } = makeRunner({ cfg, answers: () => ({ route: choice("r0") }) });
  const ctx = makeCtx();
  mountTaskTierPoint(ctx, deps(runner, cfg));
  const agent = makeAgent(makeSession());
  const message = userMessage("m-1", "架构");
  const payload = payloadOf(agent, {
    messages: [message],
    modelSelection: { provider: "strong", model: "pro", reasoningEffort: "max" },
  });
  const result = await ctx.listener("agent/pre-step")(payload, nextEnter(payload));
  assert.equal(result.kind, "enter");
  assert.equal(calls.length, 1);
  assert.equal(agent.selectCalls.length, 0);
  assert.equal(agent.followupCalls.length, 0);
});

test("turn：同一轮第 2 步不再判；下一轮新消息再判", async () => {
  const cfg = baseCfg();
  const { runner, calls } = makeRunner({
    cfg,
    answers: (input) => ({ route: choice(input.turn === 3 ? "r0" : "r2") }),
  });
  const ctx = makeCtx();
  mountTaskTierPoint(ctx, deps(runner, cfg));
  const listener = ctx.listener("agent/pre-step");
  const session = makeSession();
  const agent = makeAgent(session);
  const message = userMessage("m-1", "跑个命令");
  const first = payloadOf(agent, { messages: [message] });
  assert.deepEqual(await listener(first, nextEnter(first)), { kind: "reject" });
  await tick();
  assert.deepEqual(agent.selectCalls[0], { provider: "cheap", model: "flash", reasoningEffort: "off" });
  // 重入队第 1 步：跳过
  const second = payloadOf(agent, {
    turn: 2,
    messages: [message],
    modelSelection: { provider: "cheap", model: "flash", reasoningEffort: "off" },
  });
  assert.equal((await listener(second, nextEnter(second))).kind, "enter");
  assert.equal(calls.length, 1);
  // 同轮第 2 步：跳过（turn 模式整轮沿用）
  const third = payloadOf(agent, {
    turn: 2,
    step: 2,
    messages: [],
    modelSelection: { provider: "cheap", model: "flash", reasoningEffort: "off" },
  });
  assert.equal((await listener(third, nextEnter(third))).kind, "enter");
  assert.equal(calls.length, 1, "turn 模式第 2 步不得再问");
  // 下一轮新消息：重新判
  const fourth = payloadOf(agent, {
    turn: 3,
    messages: [userMessage("m-2", "帮我设计缓存")],
    modelSelection: { provider: "cheap", model: "flash", reasoningEffort: "off" },
  });
  assert.deepEqual(await listener(fourth, nextEnter(fourth)), { kind: "reject" });
  await tick();
  assert.equal(calls.length, 2);
  assert.deepEqual(agent.selectCalls[1], { provider: "strong", model: "pro", reasoningEffort: "max" });
});

test("step：首步切换并 reject；重入队首步不重问；第 2 步再判、只 select 不 reject", async () => {
  const cfg = baseCfg({ taskTierTiming: "step" });
  const answers = (input) => ({ route: choice(input.step === 1 ? "r0" : "r1") });
  const { runner, calls } = makeRunner({ cfg, answers });
  const ctx = makeCtx();
  mountTaskTierPoint(ctx, deps(runner, cfg));
  const listener = ctx.listener("agent/pre-step");
  const agent = makeAgent(makeSession());
  const message = userMessage("m-1", "先分析再改");
  const first = payloadOf(agent, { messages: [message] });
  assert.deepEqual(await listener(first, nextEnter(first)), { kind: "reject" });
  await tick();
  assert.deepEqual(agent.selectCalls[0], { provider: "strong", model: "pro", reasoningEffort: "max" });
  // 重入队第 1 步：不重问
  const second = payloadOf(agent, {
    turn: 2,
    messages: [message],
    modelSelection: { provider: "strong", model: "pro", reasoningEffort: "max" },
  });
  assert.equal((await listener(second, nextEnter(second))).kind, "enter");
  assert.equal(calls.length, 1);
  // 第 2 步：再判 → regular；select 但本步不 reject（下一步生效）
  const third = payloadOf(agent, {
    turn: 2,
    step: 2,
    messages: [],
    modelSelection: { provider: "strong", model: "pro", reasoningEffort: "max" },
  });
  const thirdResult = await listener(third, nextEnter(third));
  assert.equal(thirdResult.kind, "enter");
  assert.equal(calls.length, 2);
  assert.deepEqual(agent.selectCalls[1], { provider: "mid", model: "std" });
});

test("turn-tool：工具结果后的步骤只在已定档位以内选择（可降档，不可升档）", async () => {
  const cfg = baseCfg({ taskTierTiming: "turn-tool" });
  // 首步用 r2（工具档）：candidates 顺序 critical,regular,tool → r2 = tool；
  // 后续步骤在降档候选（只剩 tool）里用 r0。
  const answers = (input) => ({ route: choice(input.step === 1 ? "r2" : "r0") });
  const { runner, calls } = makeRunner({ cfg, answers });
  const ctx = makeCtx();
  mountTaskTierPoint(ctx, deps(runner, cfg));
  const listener = ctx.listener("agent/pre-step");
  const session = makeSession();
  const agent = makeAgent(session);
  const message = userMessage("m-1", "执行这个脚本");
  const first = payloadOf(agent, { messages: [message] });
  assert.deepEqual(await listener(first, nextEnter(first)), { kind: "reject" });
  await tick();
  assert.deepEqual(agent.selectCalls[0], { provider: "cheap", model: "flash", reasoningEffort: "off" });
  // 重入队第 1 步（跳过）
  const second = payloadOf(agent, {
    turn: 2,
    messages: [message],
    modelSelection: { provider: "cheap", model: "flash", reasoningEffort: "off" },
  });
  await listener(second, nextEnter(second));
  assert.equal(calls.length, 1);
  // 第 2 步，上一条是工具结果 → 再判，但只给出 ≤ tool 档的候选
  session.events.push({ type: "tool/result", data: {} });
  const third = payloadOf(agent, {
    turn: 2,
    step: 2,
    messages: [],
    modelSelection: { provider: "cheap", model: "flash", reasoningEffort: "off" },
  });
  const thirdResult = await listener(third, nextEnter(third));
  assert.equal(thirdResult.kind, "enter");
  assert.equal(calls.length, 2);
  assert.equal(calls[1].input.afterToolResult, true);
  assert.deepEqual(calls[1].input.candidates, [
    { tier: "tool", provider: "cheap", model: "flash", effort: "off" },
  ]);
  // 第 3 步，上一条不是工具结果（是用户消息）→ 不问
  session.events.push({ type: "user/message", data: {} });
  const fourth = payloadOf(agent, {
    turn: 2,
    step: 3,
    messages: [],
    modelSelection: { provider: "cheap", model: "flash", reasoningEffort: "off" },
  });
  await listener(fourth, nextEnter(fourth));
  assert.equal(calls.length, 2);
});

test("子代理会话（origin=subagent）不参与", async () => {
  const cfg = baseCfg();
  const { runner, calls } = makeRunner({ cfg, answers: () => ({ route: choice("r0") }) });
  const ctx = makeCtx();
  mountTaskTierPoint(ctx, deps(runner, cfg));
  const agent = makeAgent(makeSession({ origin: "subagent" }));
  const payload = payloadOf(agent, { messages: [userMessage("m-1", "子任务")] });
  const result = await ctx.listener("agent/pre-step")(payload, nextEnter(payload));
  assert.equal(result.kind, "enter");
  assert.equal(calls.length, 0);
  assert.equal(agent.selectCalls.length, 0);
});

test("select 抛错 → 记录适配器异常并放行，不 reject", async () => {
  const cfg = baseCfg();
  const { runner } = makeRunner({ cfg, answers: () => ({ route: choice("r0") }) });
  const ctx = makeCtx();
  const errors = [];
  const telemetry = { noteAdapterError(point, error) { errors.push({ point, message: error.message }); } };
  mountTaskTierPoint(ctx, { ...deps(runner, cfg), telemetry });
  const agent = makeAgent(makeSession(), { selectError: true });
  const message = userMessage("m-1", "架构");
  const payload = payloadOf(agent, { messages: [message] });
  const result = await ctx.listener("agent/pre-step")(payload, nextEnter(payload));
  assert.equal(result.kind, "enter");
  assert.equal(errors.length, 1);
  assert.equal(errors[0].point, "taskTier");
  assert.equal(agent.followupCalls.length, 0);
});

test("决策调用抛错 → 记录适配器异常并放行", async () => {
  const cfg = baseCfg();
  const runner = {
    participates: () => true,
    enforces: () => true,
    ask: async () => { throw new Error("endpoint down"); },
  };
  const ctx = makeCtx();
  const errors = [];
  mountTaskTierPoint(ctx, { ...deps(runner, cfg), telemetry: { noteAdapterError(point) { errors.push(point); } } });
  const agent = makeAgent(makeSession());
  const message = userMessage("m-1", "架构");
  const payload = payloadOf(agent, { messages: [message] });
  const result = await ctx.listener("agent/pre-step")(payload, nextEnter(payload));
  assert.equal(result.kind, "enter");
  assert.deepEqual(errors, ["taskTier"]);
});

test("多消息批次：前缀回 next-step、最后一条 followup 唤醒", async () => {
  const cfg = baseCfg();
  const { runner } = makeRunner({ cfg, answers: () => ({ route: choice("r0") }) });
  const ctx = makeCtx();
  mountTaskTierPoint(ctx, deps(runner, cfg));
  const agent = makeAgent(makeSession());
  const first = userMessage("m-1", "第一部分");
  const second = userMessage("m-2", "第二部分");
  const payload = payloadOf(agent, { messages: [first, second] });
  const result = await ctx.listener("agent/pre-step")(payload, nextEnter(payload));
  assert.deepEqual(result, { kind: "reject" });
  await tick();
  assert.deepEqual(agent.spliceCalls, [{ target: "next-step", start: 0, deleteCount: 0, inserted: [first] }]);
  assert.deepEqual(agent.followupCalls, [second]);
});

test("inspectTaskTierGroups：给出每档推导出的强度与无效路由原因", async () => {
  const cfg = baseCfg({
    taskTierCriticalModels: ["strong/pro", "strong/pro", "ghost/model", "strong/missing"],
    taskTierRegularModels: ["mid/std"],
    taskTierToolModels: ["cheap/flash"],
  });
  const info = await inspectTaskTierGroups(makeCtx(), cfg);
  // DEC-128 起每条 route 额外带 defaultEffort / published（展示用），
  // 这里只钉推导结果（mode / offered / effort）。
  const routesOf = (tier) => info.effortPlan[tier].routes.map((r) => ({ route: r.route, effort: r.effort }));
  assert.deepEqual(info.effortPlan.critical.mode, "highest");
  assert.deepEqual(info.effortPlan.critical.offered, ["high", "max"]);
  assert.deepEqual(routesOf("critical"), [{ route: "strong/pro", effort: "max" }]);
  assert.deepEqual(info.effortPlan.regular.mode, "default");
  assert.deepEqual(info.effortPlan.regular.offered, ["low", "medium"]);
  assert.deepEqual(routesOf("regular"), [{ route: "mid/std", effort: null }]);
  assert.deepEqual(info.effortPlan.tool.mode, "low");
  assert.deepEqual(info.effortPlan.tool.offered, ["off", "low"]);
  assert.deepEqual(routesOf("tool"), [{ route: "cheap/flash", effort: "off" }]);
  // 无效路由只剩三种「模型本身」的原因，不再有 effort-unsupported。
  assert.deepEqual(info.invalidRoutes.critical, [
    { route: "ghost/model", reason: "unknown-provider" },
    { route: "strong/missing", reason: "unknown-model" },
  ]);
  assert.deepEqual(info.invalidRoutes.regular, []);
  const noLlm = await inspectTaskTierGroups(makeCtx({ llm: null }), baseCfg());
  assert.deepEqual(noLlm.invalidRoutes.critical, [{ route: "strong/pro", reason: "no-llm" }]);
});

// ---------------------------------------------------------------- DEC-126

const stubVisibility = (hiddenRoutes = []) => {
  const hidden = new Set(hiddenRoutes);
  return {
    isHidden: (provider, model) => hidden.has(provider) || hidden.has(`${provider}/${model}`),
  };
};

test("隐藏路由不进候选：被 flatmap 隐藏的模型不会被选中，候选只留可见路由", async () => {
  const cfg = baseCfg({
    taskTierCriticalModels: ["strong/pro"],
    taskTierRegularModels: ["mid/std"],
    taskTierToolModels: ["cheap/flash"],
  });
  // 隐藏 strong/pro 与整个 cheap 域
  const { runner, calls } = makeRunner({ cfg, answers: () => ({ route: choice("r0") }) });
  const ctx = makeCtx();
  mountTaskTierPoint(ctx, { ...deps(runner, cfg), visibility: stubVisibility(["strong/pro", "cheap"]) });
  const agent = makeAgent(makeSession());
  const message = userMessage("m-1", "架构改造");
  // 当前模型设为别的路由，才能观察到插件是否切到了可见候选 mid/std。
  const payload = payloadOf(agent, { messages: [message], modelSelection: { provider: "mid", model: "fast" } });
  assert.deepEqual(await ctx.listener("agent/pre-step")(payload, nextEnter(payload)), { kind: "reject" });
  assert.deepEqual(
    calls[0].input.candidates.map((c) => `${c.provider}/${c.model}`),
    ["mid/std"],
    "被隐藏的 strong/pro 与 cheap/flash 不应进入候选",
  );
  await tick();
  assert.deepEqual(agent.selectCalls[0], { provider: "mid", model: "std" });
});

test("全部候选都被隐藏 → 不询问、不切换、不 reject", async () => {
  const cfg = baseCfg();
  const { runner, calls } = makeRunner({ cfg, answers: () => ({ route: choice("r0") }) });
  const ctx = makeCtx();
  mountTaskTierPoint(ctx, { ...deps(runner, cfg), visibility: stubVisibility(["strong/pro", "mid/std", "cheap/flash"]) });
  const agent = makeAgent(makeSession());
  const message = userMessage("m-1", "动手改");
  const payload = payloadOf(agent, { messages: [message] });
  assert.equal((await ctx.listener("agent/pre-step")(payload, nextEnter(payload))).kind, "enter");
  assert.equal(calls.length, 0);
  assert.equal(agent.selectCalls.length, 0);
});

test("inspectTaskTierGroups：隐藏路由归为 hidden 原因，不进入 effortPlan", async () => {
  const cfg = baseCfg({
    taskTierCriticalModels: ["strong/pro", "mid/std"],
    taskTierRegularModels: ["mid/std"],
    taskTierToolModels: ["cheap/flash"],
  });
  const info = await inspectTaskTierGroups(makeCtx(), cfg, { visibility: stubVisibility(["strong/pro"]) });
  assert.deepEqual(info.invalidRoutes.critical, [{ route: "strong/pro", reason: "hidden" }]);
  // DEC-128 给每条 route 补了 defaultEffort（宿主声明的默认档）与 published（是否公布强度），
  // 这里只断言推导结果本身，避免把展示字段也钉进这条用例。
  assert.deepEqual(
    info.effortPlan.critical.routes.map((r) => ({ route: r.route, effort: r.effort })),
    [{ route: "mid/std", effort: "medium" }],
  );
  assert.deepEqual(
    info.effortPlan.regular.routes.map((r) => ({ route: r.route, effort: r.effort })),
    [{ route: "mid/std", effort: null }],
  );
});

test("手动选择模型后本轮不再抢：新会话首次手动选择不切、不 reject，下一轮恢复自动路由", async () => {
  const cfg = baseCfg({ taskTierTiming: "step" });
  const { runner, calls } = makeRunner({ cfg, answers: () => ({ route: choice("r0", 0.9) }) });
  const ctx = makeCtx();
  const session = makeSession();
  // 模拟用户在轮前手动选择：model/selection 事件不是本插件写的。
  session.events.push({ type: "model/selection", seq: 1, data: { provider: "mid", model: "std" } });
  mountTaskTierPoint(ctx, { ...deps(runner, cfg), visibility: stubVisibility() });
  const agent = makeAgent(session);
  const message = userMessage("m-1", "写个函数");
  const payload = payloadOf(agent, { messages: [message], modelSelection: { provider: "mid", model: "std" } });
  const result = await ctx.listener("agent/pre-step")(payload, nextEnter(payload));
  assert.equal(result.kind, "enter");
  assert.equal(calls.length, 0, "手动选择后的本轮不应询问或切换");
  assert.equal(agent.selectCalls.length, 0);

  // 同一轮第 2 步仍不抢
  const step2 = payloadOf(agent, { step: 2, messages: [], modelSelection: { provider: "mid", model: "std" } });
  assert.equal((await ctx.listener("agent/pre-step")(step2, nextEnter(step2))).kind, "enter");
  assert.equal(calls.length, 0);

  // 本轮结束，下一轮恢复自动路由
  session.events.push({ type: "turn/end", seq: 2, data: {} });
  const nextTurn = payloadOf(agent, { turn: 2, messages: [userMessage("m-2", "继续")], modelSelection: { provider: "mid", model: "std" } });
  assert.deepEqual(await ctx.listener("agent/pre-step")(nextTurn, nextEnter(nextTurn)), { kind: "reject" });
  assert.equal(calls.length, 1);
  await tick();
  assert.equal(agent.selectCalls.length, 1);
});

test("插件自己 select 写入的 model/selection 不算手动选择：重入队后照常放行且不再重问", async () => {
  const cfg = baseCfg({ taskTierTiming: "step" });
  const { runner, calls } = makeRunner({ cfg, answers: () => ({ route: choice("r0", 0.9) }) });
  const ctx = makeCtx();
  const session = makeSession();
  let seq = 1;
  const select = (selection) => {
    agent.selectCalls.push(selection);
    session.events.push({ type: "model/selection", seq: seq++, data: selection });
  };
  mountTaskTierPoint(ctx, { ...deps(runner, cfg), visibility: stubVisibility() });
  const agent = makeAgent(session);
  agent.model.select = select;
  const message = userMessage("m-1", "改个配置");
  const payload = payloadOf(agent, { messages: [message] });
  assert.deepEqual(await ctx.listener("agent/pre-step")(payload, nextEnter(payload)), { kind: "reject" });
  await tick();
  assert.equal(agent.selectCalls.length, 1);
  // 重入队第 1 步：插件自己写的 selection 不算手动，仍按原逻辑跳过且不再问。
  const second = payloadOf(agent, {
    turn: 2,
    messages: [message],
    modelSelection: { provider: "strong", model: "pro", reasoningEffort: "max" },
  });
  assert.equal((await ctx.listener("agent/pre-step")(second, nextEnter(second))).kind, "enter");
  assert.equal(calls.length, 1);
  // 同轮第 2 步（step 模式）仍会自动判定：证明没有被自己的 selection 误判为手动而停用。
  const third = payloadOf(agent, {
    turn: 2,
    step: 2,
    messages: [],
    modelSelection: { provider: "strong", model: "pro", reasoningEffort: "max" },
  });
  await ctx.listener("agent/pre-step")(third, nextEnter(third));
  assert.equal(calls.length, 2);
});

test("低置信答案 → keep，不切模型；置信度足够才切", async () => {
  const cfg = baseCfg();
  // 14 个候选时门槛取 max(0.35, 1.5/14≈0.107) = 0.35；conf 0.19 不够。
  const low = makeRunner({ cfg, answers: () => ({ route: choice("r0", 0.19) }) });
  const ctxLow = makeCtx();
  mountTaskTierPoint(ctxLow, { ...deps(low.runner, cfg), visibility: stubVisibility() });
  const agentLow = makeAgent(makeSession());
  const msg = userMessage("m-1", "干活");
  const payload = payloadOf(agentLow, { messages: [msg] });
  assert.equal((await ctxLow.listener("agent/pre-step")(payload, nextEnter(payload))).kind, "enter");
  assert.equal(low.calls.length, 1);
  assert.equal(low.calls[0].input.candidates.length, 3);
  assert.equal(agentLow.selectCalls.length, 0, "conf=0.19 低于门槛不应切模型");

  const high = makeRunner({ cfg, answers: () => ({ route: choice("r0", 0.6) }) });
  const ctxHigh = makeCtx();
  mountTaskTierPoint(ctxHigh, { ...deps(high.runner, cfg), visibility: stubVisibility() });
  const agentHigh = makeAgent(makeSession());
  assert.deepEqual(await ctxHigh.listener("agent/pre-step")(payloadOf(agentHigh, { messages: [msg] }), nextEnter(payloadOf(agentHigh, { messages: [msg] }))), { kind: "reject" });
  assert.equal(agentHigh.selectCalls.length, 1);
});

// ---------------------------------------------------------------- 额度耗尽冷却

/** 一个假的冷却查询器：按 `provider/model` 命中即冷却。 */
const stubCooldown = (coolingRoutes = []) => {
  const cooling = new Set(coolingRoutes);
  return {
    isCoolingDown: (provider, model) => cooling.has(`${provider}/${model}`),
    remaining: (provider, model) => (cooling.has(`${provider}/${model}`) ? 3 * 60 * 60 * 1000 : 0),
  };
};

test("冷却中的路由不进候选：额度耗尽的路由不会被选中，候选只留其余路由", async () => {
  const cfg = baseCfg();
  const { runner, calls } = makeRunner({ cfg, answers: () => ({ route: choice("r0") }) });
  const ctx = makeCtx();
  mountTaskTierPoint(ctx, {
    ...deps(runner, cfg),
    visibility: stubVisibility(),
    cooldown: stubCooldown(["strong/pro"]),
  });
  const agent = makeAgent(makeSession());
  const message = userMessage("m-1", "架构改造");
  const payload = payloadOf(agent, { messages: [message], modelSelection: { provider: "mid", model: "fast" } });
  assert.deepEqual(await ctx.listener("agent/pre-step")(payload, nextEnter(payload)), { kind: "reject" });
  assert.deepEqual(
    calls[0].input.candidates.map((c) => `${c.provider}/${c.model}`),
    ["mid/std", "cheap/flash"],
    "余额耗尽的 strong/pro 不应进入候选",
  );
  assert.deepEqual(agent.selectCalls[0], { provider: "mid", model: "std" });
});

test("全部候选都在冷却 → 不询问、不切换、不 reject（保持当前模型）", async () => {
  const cfg = baseCfg();
  const { runner, calls } = makeRunner({ cfg, answers: () => ({ route: choice("r0") }) });
  const ctx = makeCtx();
  mountTaskTierPoint(ctx, {
    ...deps(runner, cfg),
    visibility: stubVisibility(),
    cooldown: stubCooldown(["strong/pro", "mid/std", "cheap/flash"]),
  });
  const agent = makeAgent(makeSession());
  const message = userMessage("m-1", "继续");
  const payload = payloadOf(agent, { messages: [message] });
  assert.equal((await ctx.listener("agent/pre-step")(payload, nextEnter(payload))).kind, "enter");
  assert.equal(calls.length, 0, "全部额度耗尽时不该再问决策模型");
  assert.equal(agent.selectCalls.length, 0, "也不该切换");
  assert.equal(agent.followupCalls.length, 0, "更不该 reject 重排");
});

test("冷却到期后自动回到候选（不缓存「不可用」这个结论）", async () => {
  const cfg = baseCfg();
  let cooling = true;
  const toggle = { isCoolingDown: () => cooling, remaining: () => (cooling ? 1000 : 0) };
  const { runner, calls } = makeRunner({ cfg, answers: () => ({ route: choice("r0") }) });
  const ctx = makeCtx();
  mountTaskTierPoint(ctx, { ...deps(runner, cfg), visibility: stubVisibility(), cooldown: toggle });
  const agent = makeAgent(makeSession());
  const message = userMessage("m-1", "架构");
  const payload = payloadOf(agent, { messages: [message] });
  await ctx.listener("agent/pre-step")(payload, nextEnter(payload));
  assert.equal(calls.length, 0, "冷却中：不问");

  cooling = false;
  const later = payloadOf(agent, { turn: 2, messages: [userMessage("m-2", "架构")] });
  await ctx.listener("agent/pre-step")(later, nextEnter(later));
  assert.equal(calls.length, 1, "到期后应重新参与候选");
});

test("inspectTaskTierGroups：冷却路由归为 cooldown 原因并带剩余毫秒，不进入 effortPlan", async () => {
  const cfg = baseCfg({
    taskTierCriticalModels: ["strong/pro", "mid/std"],
    taskTierRegularModels: ["mid/std"],
    taskTierToolModels: ["cheap/flash"],
  });
  const info = await inspectTaskTierGroups(makeCtx(), cfg, {
    visibility: stubVisibility(),
    cooldown: stubCooldown(["strong/pro"]),
  });
  assert.deepEqual(info.invalidRoutes.critical, [
    { route: "strong/pro", reason: "cooldown", remainingMs: 3 * 60 * 60 * 1000 },
  ]);
  assert.deepEqual(
    info.effortPlan.critical.routes.map((r) => ({ route: r.route, effort: r.effort })),
    [{ route: "mid/std", effort: "medium" }],
  );
  // 没有冷却的路由不出现 cooldown 原因。
  assert.deepEqual(info.invalidRoutes.regular, []);
});

test("隐藏优先于冷却：同时隐藏且冷却的路由只报 hidden（用户该先取消隐藏）", async () => {
  const cfg = baseCfg({
    taskTierCriticalModels: ["strong/pro"],
    taskTierRegularModels: ["mid/std"],
    taskTierToolModels: [],
  });
  const info = await inspectTaskTierGroups(makeCtx(), cfg, {
    visibility: stubVisibility(["strong/pro"]),
    cooldown: stubCooldown(["strong/pro"]),
  });
  assert.deepEqual(info.invalidRoutes.critical, [{ route: "strong/pro", reason: "hidden" }]);
});
