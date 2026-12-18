/**
 * 决策点规格的纯函数测试。
 *
 * 这一层的价值在于：每个决策点的「问题 / 解析 / 处置」都可以脱离 DSH、
 * 脱离网络单独验证。端点上一次真实调用的代价是 ~1.9k token 与 ~2 秒，
 * 因此把阈值与边界全部压到这里测，比反复打端点快三个数量级。
 *
 * 运行：node --test test/
 */

import test from "node:test";
import assert from "node:assert/strict";

import { POINT_SPECS, findSpec, readChoice, readNoul, readScore } from "../lib/points/spec.js";

/** 一份覆盖全部阈值的配置（与 index.js 的 DEFAULTS 对齐）。 */
const CFG = {
  delegateConfidenceFloor: 0.5,
  delegateBlockingFloor: 0.6,
  delegateParallelFloor: 0.5,
  compactDistilledFloor: 0.6,
  compactVerbatinFloor: 0.6,
  turnStopMaxSteers: 1,
  turnStopClosedFloor: 0.6,
  turnStopUnfinishedFloor: 0.6,
  turnStopValueFloor: 0.35,
  turnStopAwaitingUserFloor: 0.5,
  retrievalCoveredFloor: 0.5,
  retrievalWouldAddCeiling: 0.8,
  skillPickConfidenceFloor: 0.5,
  cotProseFloor: 0.5,
  cotSameLanguageFloor: 0.7,
};

/** 构造一条 choice 答案。 */
const choice = (value, confidence = 0.9) => ({
  type: "choice",
  choice: value,
  confidence,
  probabilities: {},
});

/** 构造一条 noul 答案。 */
const noul = (value) => ({ type: "noul", noul: value });

/** 构造一条 score 答案（档位未归一，模拟端点原样返回）。 */
const score = (value, levels = 5) => ({ type: "score", score: value, confidence: 0 });

// ---------------------------------------------------------------- 注册完整性

test("每个注册的决策点都有规格实现", () => {
  const expected = [
    "taskTier",
    "delegate",
    "compact",
    "turnStop",
    "retrieval",
    "skillPick",
    "cotTranslate",
    "spawnModel",
  ];
  for (const id of expected) {
    const spec = findSpec(id);
    assert.ok(spec !== undefined, `${id} 缺少规格`);
    assert.equal(typeof spec.build, "function", `${id}.build 必须是函数`);
    assert.equal(typeof spec.parse, "function", `${id}.parse 必须是函数`);
    assert.equal(typeof spec.decide, "function", `${id}.decide 必须是函数`);
  }
  assert.deepEqual(Object.keys(POINT_SPECS).sort(), [...expected].sort());
});

test("每个规格的 build 产出 state 与非空 questions", () => {
  const inputs = {
    taskTier: {
      turn: 1,
      step: 1,
      current: { provider: "p", model: "m" },
      recent: "",
      incoming: "帮我重构这个模块",
      timing: "turn",
      candidates: [
        { tier: "critical", provider: "strong", model: "pro", effort: "high" },
        { tier: "regular", provider: "mid", model: "std" },
      ],
    },
    delegate: { turn: 1, step: 1, incoming: "帮我重构这个模块", recent: "" },
    compact: { totalTokens: 150000, triggerTokens: 100000, oversized: 3, nodes: 40, recent: "" },
    turnStop: { turn: 1, last: "已完成", pendingTools: 0, steered: 0 },
    retrieval: { tool: "web_search", query: "dsh hooks", recent: "" },
    skillPick: { requested: "x", candidates: [{ name: "a", description: "da" }, { name: "b", description: "db" }], recent: "" },
    cotTranslate: { text: "Hello world, this is prose.", targetLanguage: "zh", head: "Hello world" },
    spawnModel: {
      task: "调研 dsh 的 subagent 生命周期",
      description: "research",
      depth: 1,
      routes: [
        { provider: "cheap", model: "flash" },
        { provider: "strong", model: "pro" },
      ],
      current: { provider: "strong", model: "pro" },
      recent: "",
    },
  };
  for (const [id, input] of Object.entries(inputs)) {
    const built = POINT_SPECS[id].build(input);
    assert.equal(typeof built.state, "object", `${id}.build 必须返回 state`);
    assert.ok(built.questions !== undefined, `${id}.build 必须返回 questions`);
    const keys = Object.keys(built.questions);
    assert.ok(keys.length > 0, `${id} 至少要有一个问题`);
    for (const key of keys) {
      const question = built.questions[key];
      assert.ok(
        question.type === "choice" || question.type === "score" || question.type === "noul",
        `${id}.${key} 的题型 ${question.type} 不是端点接受的三选一`,
      );
      assert.equal(typeof question.instructions, "string", `${id}.${key} 缺少 instructions`);
      // choice 必须有 criteria，score 必须有 2–10 档，这是端点的硬校验。
      if (question.type === "choice") {
        assert.ok(
          question.criteria !== undefined && Object.keys(question.criteria).length > 0,
          `${id}.${key} 是 choice 但没有 criteria`,
        );
      }
      if (question.type === "score") {
        assert.ok(
          Array.isArray(question.criteria) && question.criteria.length >= 2 && question.criteria.length <= 10,
          `${id}.${key} 是 score 但档位数不在 2–10`,
        );
      }
    }
  }
});

// ---------------------------------------------------------------- 答案读取器

test("readChoice 拒绝畸形形状", () => {
  assert.equal(readChoice(undefined, "q"), undefined);
  assert.equal(readChoice({ q: { type: "noul", noul: 0.5 } }, "q"), undefined, "题型不符必须拒绝");
  assert.equal(readChoice({ q: { type: "choice", choice: "", confidence: 0.5 } }, "q"), undefined, "空 choice 必须拒绝");
  assert.equal(readChoice({ q: { type: "choice", choice: "a", confidence: 2 } }, "q"), undefined, "越界置信必须拒绝");
  const ok = readChoice({ q: choice("a", 0.75) }, "q");
  assert.equal(ok.choice, "a");
  assert.equal(ok.confidence, 0.75);
});

test("readNoul 拒绝畸形形状", () => {
  assert.equal(readNoul(undefined, "q"), undefined);
  assert.equal(readNoul({ q: { type: "choice" } }, "q"), undefined);
  assert.equal(readNoul({ q: { type: "noul", noul: Number.NaN } }, "q"), undefined, "NaN 必须拒绝");
  assert.equal(readNoul({ q: noul(0.42) }, "q"), 0.42);
});

test("readScore 把档位归一化到 0–1", () => {
  // 5 档：0 → 0，4 → 1，2 → 0.5
  assert.equal(readScore({ q: score(0) }, "q", 5), 0);
  assert.equal(readScore({ q: score(4) }, "q", 5), 1);
  assert.equal(readScore({ q: score(2) }, "q", 5), 0.5);
  assert.equal(readScore({ q: { type: "noul", noul: 1 } }, "q", 5), undefined);
});

// ---------------------------------------------------------------- 任务档位

const TIER_CANDIDATES = [
  { tier: "critical", provider: "strong", model: "pro", effort: "high" },
  { tier: "regular", provider: "mid", model: "std" },
  { tier: "tool", provider: "cheap", model: "flash", effort: "low" },
];

const tierInput = {
  turn: 1,
  step: 1,
  incoming: "帮我重构整个模块",
  recent: "",
  current: { provider: "cheap", model: "flash", reasoningEffort: "low" },
  timing: "turn",
  afterToolResult: false,
  candidates: TIER_CANDIDATES,
};

test("任务档位：选项是「档位 × 组内路由」的组合，写明类别与路由文本", () => {
  const built = POINT_SPECS.taskTier.build(tierInput);
  assert.equal(built.questions.route.type, "choice");
  const criteria = built.questions.route.criteria;
  assert.equal(criteria.r0, "Critical / demanding — strong/pro");
  assert.equal(criteria.r1, "Routine — mid/std");
  assert.equal(criteria.r2, "Tool / mechanical — cheap/flash");
  assert.equal(built.state.timing, "turn");
  assert.equal(built.state.afterToolResult, false);
  assert.deepEqual(Object.keys(built.state.categories).sort(), ["critical", "regular", "tool"]);
});

test("任务档位：选中攻坚路由 → switch，带 tier / provider / model / effort", () => {
  const parsed = POINT_SPECS.taskTier.parse({ route: choice("r0", 0.92) });
  assert.ok(parsed !== undefined);
  const action = POINT_SPECS.taskTier.decide(parsed, CFG, tierInput);
  assert.equal(action.kind, "switch");
  assert.equal(action.tier, "critical");
  assert.equal(action.provider, "strong");
  assert.equal(action.model, "pro");
  assert.equal(action.effort, "high");
  assert.ok(action.reason.startsWith("decision-engine-tasktier:"));
});

test("任务档位：该档没配思考强度时不带 effort 字段", () => {
  const parsed = POINT_SPECS.taskTier.parse({ route: choice("r1") });
  const action = POINT_SPECS.taskTier.decide(parsed, CFG, tierInput);
  assert.equal(action.kind, "switch");
  assert.equal(action.tier, "regular");
  assert.equal(action.provider, "mid");
  assert.equal(action.model, "std");
  assert.equal(Object.hasOwn(action, "effort"), false);
});

test("任务档位：选中的就是当前模型与强度 → keep", () => {
  const parsed = POINT_SPECS.taskTier.parse({ route: choice("r1") });
  const action = POINT_SPECS.taskTier.decide(parsed, CFG, {
    ...tierInput,
    current: { provider: "mid", model: "std" },
  });
  assert.equal(action.kind, "keep");
  assert.equal(action.tier, "regular");
});

test("任务档位：路由相同但思考强度不同 → 仍要 switch", () => {
  const parsed = POINT_SPECS.taskTier.parse({ route: choice("r0") });
  const action = POINT_SPECS.taskTier.decide(parsed, CFG, {
    ...tierInput,
    current: { provider: "strong", model: "pro" },
  });
  assert.equal(action.kind, "switch");
  assert.equal(action.effort, "high");
});

test("任务档位：答案不是 r<数字> 形状即视为形状不合格", () => {
  assert.equal(POINT_SPECS.taskTier.parse({ route: choice("strong/pro") }), undefined);
  assert.equal(POINT_SPECS.taskTier.parse({ route: choice("r0", 1.5) }), undefined);
  assert.equal(POINT_SPECS.taskTier.parse({ route: noul(0.9) }), undefined);
  assert.equal(POINT_SPECS.taskTier.parse({}), undefined);
});

test("任务档位：选项越界或候选已变化 → keep（不改模型）", () => {
  const parsed = POINT_SPECS.taskTier.parse({ route: choice("r9") });
  const action = POINT_SPECS.taskTier.decide(parsed, CFG, tierInput);
  assert.equal(action.kind, "keep");
  assert.ok(action.reason.startsWith("decision-engine-tasktier:"));
});

// ---------------------------------------------------------------- 子任务分派

test("分派：明确的子任务建议开 subagent", () => {
  const parsed = POINT_SPECS.delegate.parse({
    scope: choice("subagent", 0.9),
    parallel: noul(0.1),
    blocking: noul(0.2),
  });
  const action = POINT_SPECS.delegate.decide(parsed, CFG);
  assert.equal(action.kind, "advise");
  assert.equal(action.target, "subagent");
});

test("分派：并行需求高时建议组队", () => {
  const parsed = POINT_SPECS.delegate.parse({
    scope: choice("team", 0.9),
    parallel: noul(0.8),
    blocking: noul(0.1),
  });
  const action = POINT_SPECS.delegate.decide(parsed, CFG);
  assert.equal(action.kind, "advise");
  assert.equal(action.target, "team");
});

test("分派：置信不足时继续内联", () => {
  // 实测「需要先看代码」这类模糊输入给出 inline=0.69/conf=0.53 附近，
  // 低于 0.5 的门槛即视为无倾向。
  const parsed = POINT_SPECS.delegate.parse({
    scope: choice("subagent", 0.3),
    parallel: noul(0.1),
    blocking: noul(0.1),
  });
  assert.equal(POINT_SPECS.delegate.decide(parsed, CFG).kind, "inline");
});

test("分派：被本地事实阻塞时继续内联", () => {
  const parsed = POINT_SPECS.delegate.parse({
    scope: choice("subagent", 0.9),
    parallel: noul(0.1),
    blocking: noul(0.85),
  });
  assert.equal(POINT_SPECS.delegate.decide(parsed, CFG).kind, "inline");
});

test("分派：建议组队但并行度低时退回内联", () => {
  // 串行工作组队只是多付上下文，没有收益。
  const parsed = POINT_SPECS.delegate.parse({
    scope: choice("team", 0.9),
    parallel: noul(0.1),
    blocking: noul(0.1),
  });
  assert.equal(POINT_SPECS.delegate.decide(parsed, CFG).kind, "inline");
});

test("分派：非法 scope 视为形状不合格", () => {
  assert.equal(
    POINT_SPECS.delegate.parse({ scope: choice("bogus"), parallel: noul(0.1), blocking: noul(0.1) }),
    undefined,
  );
});


// ---------------------------------------------------------------- 分派偏好（DEC-134）
//
// 用户偏好是**软偏置**，但必须真的改变结果：同一份答案在三种偏好下要能判出
// 不同的处置。这里钉住四件事：
//   1. 偏好按「平移置信门槛」实现，模型答案本身一个字都不改；
//   2. 方向单调——偏内联只会更难分派，偏分派只会更易分派；
//   3. blocking 是硬否决，偏好动不了它（「下一步必须自己先看」不是偏好问题）；
//   4. 平移后的门槛夹在 [0,1] 内，且未知取值按默认档处理。

/** 一份偏内联 / 偏分派都要能看出差别的答案。 */
const delegateAnswers = (scope, confidence, parallel = 0.1, blocking = 0.1) =>
  POINT_SPECS.delegate.parse({
    scope: choice(scope, confidence),
    parallel: noul(parallel),
    blocking: noul(blocking),
  });

test("分派偏好：默认档与缺省配置完全一致（0.62 够分派）", () => {
  const parsed = delegateAnswers("subagent", 0.62);
  assert.equal(POINT_SPECS.delegate.decide(parsed, CFG).target, "subagent");
  assert.equal(
    POINT_SPECS.delegate.decide(parsed, { ...CFG, delegatePreference: "default" }).target,
    "subagent",
  );
});

test("分派偏好：偏内联时同一份答案改为自己接着做", () => {
  // 0.62 在默认档下足以分派；偏内联抬高门槛后就不再够。
  const parsed = delegateAnswers("subagent", 0.62);
  const action = POINT_SPECS.delegate.decide(parsed, { ...CFG, delegatePreference: "inline" });
  assert.equal(action.kind, "inline");
});

test("分派偏好：偏分派时同一份答案改为建议开子代理", () => {
  // 0.45 在默认档下低于门槛（→ 内联）；偏分派降低门槛后就够了。
  const parsed = delegateAnswers("subagent", 0.45);
  assert.equal(POINT_SPECS.delegate.decide(parsed, CFG).kind, "inline");
  const action = POINT_SPECS.delegate.decide(parsed, { ...CFG, delegatePreference: "delegate" });
  assert.equal(action.kind, "advise");
  assert.equal(action.target, "subagent");
});

test("分派偏好：偏分派让组队更容易过并行闸", () => {
  // scope=team 还要 parallel ≥ 门槛；偏分派把这两道闸一起放松。
  const parsed = delegateAnswers("team", 0.52, 0.42);
  assert.equal(POINT_SPECS.delegate.decide(parsed, CFG).kind, "inline");
  const action = POINT_SPECS.delegate.decide(parsed, { ...CFG, delegatePreference: "delegate" });
  assert.equal(action.kind, "advise");
  assert.equal(action.target, "team");
});

test("分派偏好：偏内联让组队更容易被并行闸拦下", () => {
  // 反向单调：同一份 team 答案在偏内联时更容易退回内联。
  const parsed = delegateAnswers("team", 0.72, 0.60);
  assert.equal(POINT_SPECS.delegate.decide(parsed, CFG).target, "team");
  const action = POINT_SPECS.delegate.decide(parsed, { ...CFG, delegatePreference: "inline" });
  assert.equal(action.kind, "inline");
});

test("分派偏好：软偏置绕不过 blocking 硬否决", () => {
  // blocking 是「下一步必须自己先看」的事实否决，不是置信度问题。
  const parsed = delegateAnswers("subagent", 0.95, 0.1, 0.95);
  assert.equal(
    POINT_SPECS.delegate.decide(parsed, { ...CFG, delegatePreference: "delegate" }).kind,
    "inline",
  );
});

test("分派偏好：未知取值按默认档处理，不崩也不静默反转", () => {
  const parsed = delegateAnswers("subagent", 0.62);
  for (const bogus of ["bogus", "", null, 42, undefined]) {
    const action = POINT_SPECS.delegate.decide(parsed, { ...CFG, delegatePreference: bogus });
    assert.equal(action.target, "subagent", `delegatePreference=${String(bogus)} 应等同默认档`);
  }
});

test("分派偏好：平移后的门槛仍夹在 [0,1] 内", () => {
  // 门槛本身配到极值时，偏好再叠上去也不能越界（越界会让比较永远成立或永远不成立）。
  const top = { ...CFG, delegateConfidenceFloor: 1, delegateParallelFloor: 1 };
  const strong = delegateAnswers("team", 0.99, 0.99);
  const inlinePref = POINT_SPECS.delegate.decide(strong, { ...top, delegatePreference: "inline" });
  assert.equal(inlinePref.kind, "inline");
  const zero = { ...CFG, delegateConfidenceFloor: 0, delegateParallelFloor: 0 };
  const weak = delegateAnswers("subagent", 0.01);
  const action = POINT_SPECS.delegate.decide(weak, { ...zero, delegatePreference: "delegate" });
  assert.equal(typeof action.kind, "string");
  assert.ok(action.reason.startsWith("decision-engine-"), "reason 必须带来源前缀");
});

// 「偏分派」也不能退化成「总是分派」：基准门槛先取 max(配置值, 0.5)，再减 0.15，
// 所以有效门槛的下界是 0.35——仍高于三选项均分 1/3。这条不变量必须在，否则
// 用户把门槛配成 0 又选偏分派时，任何微弱的信号都会被判成分派。
test("分派偏好：偏分派的有效门槛下界仍高于均分 1/3", () => {
  const zero = { ...CFG, delegateConfidenceFloor: 0 };
  // 0.34 高于均分 0.333，但低于下界 0.35 → 仍然内联。
  const weak = delegateAnswers("subagent", 0.34);
  assert.equal(
    POINT_SPECS.delegate.decide(weak, { ...zero, delegatePreference: "delegate" }).kind,
    "inline",
    "偏分派不得把有效门槛压到 0.35 以下",
  );
  // 0.35 恰好达线 → 分派。
  const atFloor = delegateAnswers("subagent", 0.35);
  assert.equal(
    POINT_SPECS.delegate.decide(atFloor, { ...zero, delegatePreference: "delegate" }).kind,
    "advise",
  );
});

test("分派偏好：非默认档把 pref 写进 reason，便于事后解释", () => {
  const parsed = delegateAnswers("subagent", 0.45);
  const action = POINT_SPECS.delegate.decide(parsed, { ...CFG, delegatePreference: "delegate" });
  assert.match(action.reason, /pref=delegate/);
  // 默认档不加这个字段：既有日志与测试的 reason 文本保持不变。
  const plain = POINT_SPECS.delegate.decide(delegateAnswers("subagent", 0.62), CFG);
  assert.doesNotMatch(plain.reason, /pref=/);
});
// ---------------------------------------------------------------- 上下文压缩

test("压缩：结论已落地时只裁剪不摘要", () => {
  // 实测：distilled 达 0.81 即「信息已落地」，中间段可丢。
  const parsed = POINT_SPECS.compact.parse({ distilled: noul(0.81), verbatim_needed: noul(0.26) });
  assert.equal(POINT_SPECS.compact.decide(parsed, CFG).kind, "prune");
});

test("压缩：结论未落地时改走摘要", () => {
  const parsed = POINT_SPECS.compact.parse({ distilled: noul(0.41), verbatim_needed: noul(0.26) });
  assert.equal(POINT_SPECS.compact.decide(parsed, CFG).kind, "summarize");
});

test("压缩：仍需逐字原文时一律摘要（安全否决优先于 distilled）", () => {
  const parsed = POINT_SPECS.compact.parse({ distilled: noul(0.95), verbatim_needed: noul(0.9) });
  assert.equal(POINT_SPECS.compact.decide(parsed, CFG).kind, "summarize");
});

test("压缩：缺函数字段即视为形状不合格", () => {
  assert.equal(POINT_SPECS.compact.parse({ distilled: noul(0.9) }), undefined);
});

// ---------------------------------------------------------------- 轮次延续

test("轮次：仍有未完成且续一轮有价值则继续", () => {
  const parsed = POINT_SPECS.turnStop.parse({
    unfinished: noul(0.85),
    value: noul(0.8),
    closed: noul(0.1),
    // 边界问句必须显式给出：缺席 = 端点不支持该问 → 整点降级，
    // 根本走不到下面的判据（见文件末尾「老端点兼容」那条）。
    awaiting_user: noul(0.05),
  });
  assert.equal(POINT_SPECS.turnStop.decide(parsed, CFG).kind, "continue");
});

test("轮次：请求已完成则收束", () => {
  // 实测「已完成」：closed 0.74 / unfin 0.09 / value 0.09
  const parsed = POINT_SPECS.turnStop.parse({
    unfinished: noul(0.09),
    value: noul(0.09),
    closed: noul(0.74),
    awaiting_user: noul(0.05),
  });
  assert.equal(POINT_SPECS.turnStop.decide(parsed, CFG).kind, "stop");
});

test("轮次：unfinished 高时优先续轮（判据顺序不可颠倒）", () => {
  // 若先看 closed，这条（closed 不达线）会掉进默认 stop —— 而它该续轮。
  const parsed = POINT_SPECS.turnStop.parse({
    unfinished: noul(0.83),
    value: noul(0.39),
    closed: noul(0.28),
    awaiting_user: noul(0.05),
  });
  assert.equal(POINT_SPECS.turnStop.decide(parsed, CFG).kind, "continue");
});

test("轮次：没增量价值则收束", () => {
  const parsed = POINT_SPECS.turnStop.parse({
    unfinished: noul(0.5),
    value: noul(0.1),
    closed: noul(0.3),
    awaiting_user: noul(0.05),
  });
  assert.equal(POINT_SPECS.turnStop.decide(parsed, CFG).kind, "stop");
});

test("轮次：模型判出在等用户时让位（DEC-045 的边界）", () => {
  // 这一轮模型在问用户 / 让用户从几套方案里挑：unfinished 高、closed 低，
  // 但正是在等用户 —— 续轮就是替用户把选择顶掉。
  const parsed = POINT_SPECS.turnStop.parse({
    unfinished: noul(0.9),
    value: noul(0.8),
    closed: noul(0.05),
    awaiting_user: noul(0.95),
  });
  assert.equal(POINT_SPECS.turnStop.decide(parsed, CFG).kind, "defer");
});

test("轮次：awaiting_user 缺席 = 端点跑不了本点 → 整点降级（不再照判）", () => {
  // 老端点的旧口径是 fail-open：缺席就照常按 unfinished 判。那条路在
  // 「你要选 A 还是 B？」上是致命的——unfin 0.85 / value 0.8 双双过线，
  // 于是 continue，插件注入 steer 把轮次撑下去，等于用一个小模型的猜测
  // 把用户的选择权顶掉（DEC-045）。
  //
  // 现在缺席 = 降级信号：本轮不续轮、不留裁决、统计落在「未裁决」；
  // 端点补上这一问后自动恢复，不需要用户改任何配置。
  const parsed = POINT_SPECS.turnStop.parse({
    unfinished: noul(0.85),
    value: noul(0.8),
    closed: noul(0.1),
  });
  assert.deepEqual(parsed, { degraded: "turnstop-boundary-question-unavailable" });
  // 与「判断为停」的区别必须在数据上看得见：
  //   stop 是一个裁决（kind === "stop"，计入裁决构成）；
  //   降级没有 kind，引擎在 decide 之前就返回，记为未裁决。
  assert.equal(parsed.kind, undefined, "降级不得伪装成一条 stop 裁决");
});

// ---------------------------------------------------------------- 检索必要性

test("检索：上下文已覆盖且再搜无新信息时跳过", () => {
  // 实测值：covered 0.92 / would_add 0.63
  const parsed = POINT_SPECS.retrieval.parse({ covered: noul(0.92), would_add: noul(0.63) });
  assert.equal(POINT_SPECS.retrieval.decide(parsed, CFG).kind, "skip");
});

test("检索：未覆盖时放行", () => {
  // 实测值：covered 0.01 / would_add 0.98
  const parsed = POINT_SPECS.retrieval.parse({ covered: noul(0.01), would_add: noul(0.98) });
  assert.equal(POINT_SPECS.retrieval.decide(parsed, CFG).kind, "allow");
});

test("检索：已覆盖但再搜有新信息时不跳过", () => {
  const parsed = POINT_SPECS.retrieval.parse({ covered: noul(0.9), would_add: noul(0.95) });
  assert.equal(POINT_SPECS.retrieval.decide(parsed, CFG).kind, "allow");
});

test("检索：缺字段即视为形状不合格", () => {
  assert.equal(POINT_SPECS.retrieval.parse({ covered: noul(0.9) }), undefined);
});

// ---------------------------------------------------------------- 技能选择

test("技能：高置信给出更匹配的技能", () => {
  const parsed = POINT_SPECS.skillPick.parse({ best: choice("dsh-hooks", 0.85) });
  const action = POINT_SPECS.skillPick.decide(parsed, CFG, { requested: "agent-browser" });
  assert.equal(action.kind, "redirect");
  assert.equal(action.suggest, "dsh-hooks");
});

test("技能：请求技能就是最匹配项时放行，不记录换技能", () => {
  const parsed = POINT_SPECS.skillPick.parse({ best: choice("agent-browser", 0.85) });
  const action = POINT_SPECS.skillPick.decide(parsed, CFG, { requested: "agent-browser" });
  assert.equal(action.kind, "allow");
  assert.match(action.reason, /已是最匹配项/);
});

test("技能：低置信放行，不打断", () => {
  const parsed = POINT_SPECS.skillPick.parse({ best: choice("dsh-hooks", 0.2) });
  assert.equal(POINT_SPECS.skillPick.decide(parsed, CFG).kind, "allow");
});

test("技能：模型选 none 时放行", () => {
  const parsed = POINT_SPECS.skillPick.parse({ best: choice("none", 0.95) });
  assert.equal(POINT_SPECS.skillPick.decide(parsed, CFG).kind, "allow");
});

test("技能：候选清单里必须有 none 这个出口", () => {
  const built = POINT_SPECS.skillPick.build({
    requested: "x",
    candidates: [{ name: "a", description: "da" }, { name: "b", description: "db" }],
  });
  assert.ok(Object.hasOwn(built.questions.best.criteria, "none"));
});

// ---------------------------------------------------------------- 子代理模型：档位候选（DEC-137）

const spawnTierRoutes = () => [
  { provider: "cheap", model: "flash", tier: "tool", effort: "off" },
  { provider: "strong", model: "pro", tier: "critical", effort: "max" },
  { provider: "strong", model: "pro", tier: "regular" },
  { provider: "other", model: "x" },
];

const spawnTierInput = () => ({
  task: "调研 dsh 的 subagent 生命周期",
  description: "research",
  depth: 1,
  routes: spawnTierRoutes(),
  current: { provider: "strong", model: "pro" },
  recent: "",
});

const spawnChoice = (route, depth = 2) => ({
  route: choice(route, 0.9),
  depth: score(depth, 5),
});

test("子代理模型：带档位的候选在 criteria 里带档位标签，lead 当前路由仍被标出", () => {
  const built = POINT_SPECS.spawnModel.build(spawnTierInput());
  const criteria = built.questions.route.criteria;
  assert.equal(criteria.r0, "Tool / mechanical — cheap/flash");
  assert.equal(criteria.r1, "Critical / demanding — strong/pro (the lead's current route)");
  assert.equal(criteria.r2, "Routine — strong/pro");
  // 没有档位的回退候选保持原样：不加前缀。
  assert.equal(criteria.r3, "other/x");
  // 组合标签也在 state.candidates 里（与 taskTier 同款，供明细回放）。
  assert.ok(built.state.candidates.includes("Routine — strong/pro"));
});

test("子代理模型：选中带档位的候选时返回 tier 与档位推导出的 effort，不再返回 depth", () => {
  const built = POINT_SPECS.spawnModel.build(spawnTierInput());
  const parsed = POINT_SPECS.spawnModel.parse(spawnChoice("r1"));
  const action = POINT_SPECS.spawnModel.decide(parsed, CFG, { routes: spawnTierRoutes(), current: { provider: "lead-prov", model: "lead-model" } });
  assert.equal(action.kind, "switch");
  assert.equal(action.provider, "strong");
  assert.equal(action.model, "pro");
  assert.equal(action.tier, "critical");
  assert.equal(action.effort, "max");
  assert.equal("depth" in action, false, "带档位的候选不应再用 depth 推导 effort");
  assert.match(action.reason, /tier=critical/);
  assert.ok(action.reason.includes("r1") || action.reason.includes("strong/pro"));
});

test("子代理模型：常规档没有推导出 effort 时省略该字段，不拿 depth 回算", () => {
  const parsed = POINT_SPECS.spawnModel.parse(spawnChoice("r2", 4));
  const action = POINT_SPECS.spawnModel.decide(parsed, CFG, { routes: spawnTierRoutes(), current: { provider: "lead-prov", model: "lead-model" } });
  assert.equal(action.kind, "switch");
  assert.equal(action.tier, "regular");
  assert.equal("effort" in action, false);
  assert.equal("depth" in action, false);
});

test("子代理模型：无档位的回退候选保持 depth → effort 的旧协议", () => {
  const parsed = POINT_SPECS.spawnModel.parse(spawnChoice("r3", 4));
  const action = POINT_SPECS.spawnModel.decide(parsed, CFG, { routes: spawnTierRoutes(), current: { provider: "lead-prov", model: "lead-model" } });
  assert.equal(action.kind, "switch");
  assert.equal(action.provider, "other");
  assert.equal(action.model, "x");
  assert.equal(action.depth, 1); // score(4,5) 归一为 4/4 = 1
  assert.equal("tier" in action, false);
  assert.equal("effort" in action, false);
});

test("子代理模型：选中的档位候选就是 lead 当前路由时仍是 keep（不 select）", () => {
  const parsed = POINT_SPECS.spawnModel.parse(spawnChoice("r1"));
  const action = POINT_SPECS.spawnModel.decide(parsed, CFG, { routes: spawnTierRoutes(), current: { provider: "strong", model: "pro" } });
  assert.equal(action.kind, "keep");
});

test("子代理模型：未知档位名不当作档位候选，回退到原路由标签与 depth 协议", () => {
  const routes = [{ provider: "cheap", model: "flash", tier: "bogus", effort: "max" }];
  const built = POINT_SPECS.spawnModel.build({ ...spawnTierInput(), routes, current: { provider: "lead-prov", model: "lead-model" } });
  assert.equal(built.questions.route.criteria.r0, "cheap/flash");
  const parsed = POINT_SPECS.spawnModel.parse(spawnChoice("r0", 3));
  const action = POINT_SPECS.spawnModel.decide(parsed, CFG, { routes, current: { provider: "lead-prov", model: "lead-model" } });
  assert.equal(action.kind, "switch");
  assert.equal("tier" in action, false);
  assert.equal("effort" in action, false);
  assert.equal(action.depth, 0.75); // score(3,5) 归一为 3/4 = 0.75
});

// ---------------------------------------------------------------- 证据串
// ---------------------------------------------------------------- 证据串

test("处置结果都带可核对的 reason", () => {
  const cases = [
    ["taskTier", { route: choice("r0", 0.9) }],
    ["delegate", { scope: choice("inline", 0.9), parallel: noul(0.1), blocking: noul(0.1) }],
    ["compact", { distilled: noul(0.5), verbatim_needed: noul(0.5) }],
    ["turnStop", { unfinished: noul(0.2), value: noul(0.2), closed: noul(0.8) }],
    ["retrieval", { covered: noul(0.1), would_add: noul(0.9) }],
    ["skillPick", { best: choice("none", 0.9) }],
    ["cotTranslate", { prose: noul(0.9), same_language: noul(0.1) }],
  ];
  for (const [id, answers] of cases) {
    const parsed = POINT_SPECS[id].parse(answers);
    assert.ok(parsed !== undefined, `${id} 解析失败`);
    const action = POINT_SPECS[id].decide(parsed, CFG, { candidates: ["候选"] });
    assert.equal(typeof action.kind, "string", `${id} 缺少 kind`);
    assert.equal(typeof action.reason, "string", `${id} 缺少 reason`);
    assert.ok(action.reason.length > 0, `${id} 的 reason 为空`);
    // 前缀是「来源标记」：这样用户从 deny / ask 的 reason 里一眼看出是哪个
    // 决策点拦的。改名后统一为 decision-engine-。
    assert.ok(action.reason.startsWith("decision-engine-"), `${id} 的 reason 缺少来源前缀：${action.reason}`);
  }
});
