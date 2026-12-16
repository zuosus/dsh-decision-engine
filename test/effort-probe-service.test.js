/**
 * 探测编排服务测试（DEC-128）。
 *
 * 全部注入假 ctx / 假 fetchImpl / 临时目录 store，测试期间零真实出网。
 * 覆盖：published 路由跳过探测、哨兵命中词表后只测交集、探测结果落盘、
 * 回写提案走 settings.mutate 的 CAS 路径、证据不足时拒绝回写。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { createEffortProbeService, PROBE_LADDER } from "../lib/effort-probe-service.js";
import { createVocabularyStore } from "../lib/effort-vocabulary-store.js";

const dirs = [];
function tempStore() {
  const dir = mkdtempSync(join(tmpdir(), "dsh-probe-svc-"));
  dirs.push(dir);
  return createVocabularyStore({ dir, now: () => 5000 });
}
process.on("exit", () => {
  for (const dir of dirs) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

const CONFIGURABLE = {
  provider: "p",
  settingsNs: "ns-p",
  defaultBaseURL: "https://api.example.com/v1",
  nativeAuth: { env: ["P_API_KEY"], oauth: false },
};

/** 假 ctx：llm 未公布强度、provider 可配置、credentials 能解析出 key。 */
function makeCtx(overrides = {}) {
  const state = { mutated: [], described: [{ ns: "ns-p", revision: 7 }], ...overrides };
  const llm = {
    listProviders: () => [{ id: "p" }],
    async listModels() { return [{ id: "m" }]; },
    async resolveModelInfo() { return state.info ?? {}; },
    listConfigurableProviders: () => (state.configurable === undefined ? [CONFIGURABLE] : state.configurable),
  };
  const credentials = {
    async resolve(ref) {
      return ref === "P_API_KEY" ? { value: "sk-test", source: "env" } : undefined;
    },
  };
  const settings = {
    describe: () => state.described,
    async mutate(ns, ops, revision) {
      state.mutated.push({ ns, ops, revision });
      if (state.mutateError !== undefined) throw state.mutateError;
    },
  };
  const ctx = { get: (name) => ({ llm, credentials, settings })[name] };
  return { ctx, state };
}

/** 假 fetch：按 reasoning_effort 决定响应。 */
function makeFetch(handler) {
  const calls = [];
  return {
    calls,
    fetch: async (url, init) => {
      const body = JSON.parse(init.body);
      calls.push(body);
      return handler(body.reasoning_effort, calls.length);
    },
  };
}

const reply = (status, payload) => ({ ok: status === 200, status, json: async () => payload });
const okTokens = (n) => reply(200, { choices: [{ message: { content: "ok" } }], usage: { reasoning_tokens: n } });

test("PROBE_LADDER 覆盖已知的全部强度拼写（弱到强）", () => {
  assert.deepEqual(PROBE_LADDER, ["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
});

test("probe：宿主已公布强度时跳过探测（published 无需扩张）", async () => {
  const { ctx, state } = makeCtx({ info: { reasoning: { efforts: [{ id: "high" }] } } });
  const service = createEffortProbeService({ ctx, store: tempStore(), fetchImpl: () => { throw new Error("must not fetch"); } });
  const result = await service.probe("p", "m");
  assert.equal(result.skipped, "published");
  assert.equal(state.mutated.length, 0);
});

test("probe：哨兵回显词表后只探测交集档位，结果落盘", async () => {
  const { ctx } = makeCtx();
  const store = tempStore();
  const { fetch, calls } = makeFetch((effort) => {
    if (effort === "__probe_invalid__") return reply(400, { error: { message: "should be one of: none, low, medium, high, max" } });
    if (effort === "none") return reply(400, { error: { message: "field ReasoningEffort invalid" } });
    return okTokens(9);
  });
  const service = createEffortProbeService({ ctx, store, fetchImpl: fetch });
  const result = await service.probe("p", "m");
  assert.deepEqual(result.enumFromError, ["none", "low", "medium", "high", "max"]);
  // 哨兵 1 次 + 交集 5 档：off 不在回显里就不测（词表是上游给的，不是猜的）。
  assert.equal(calls.length, 6);
  assert.equal(result.grades.low, "confirmed");
  assert.equal(result.grades.none, "rejected");
  const entry = store.get("p", "m");
  assert.equal(entry.probeState, "done");
  assert.equal(entry.efforts.max.grade, "confirmed");
});

test("probe：哨兵没回显词表时按整个 ladder 探测（预算内）", async () => {
  const { ctx } = makeCtx();
  const { fetch, calls } = makeFetch(() => okTokens(3));
  const service = createEffortProbeService({ ctx, store: tempStore(), fetchImpl: fetch });
  const result = await service.probe("p", "m");
  assert.equal(calls.length, PROBE_LADDER.length + 1);
  assert.equal(result.grades.max, "confirmed");
});

test("probe：maxCalls 封顶，超出即停", async () => {
  const { ctx } = makeCtx();
  const { fetch, calls } = makeFetch(() => okTokens(3));
  const service = createEffortProbeService({ ctx, store: tempStore(), fetchImpl: fetch });
  await service.probe("p", "m", { maxCalls: 3 });
  assert.equal(calls.length, 3);
});

test("probe：provider 不可探测时返回 inapplicable，不发请求", async () => {
  const { ctx } = makeCtx({ configurable: [] });
  const service = createEffortProbeService({ ctx, store: tempStore(), fetchImpl: () => { throw new Error("must not fetch"); } });
  const result = await service.probe("p", "m");
  assert.equal(result.skipped, "inapplicable");
});

test("plan：正向证据 → modelOverrides 提案（升序、逐档 set op）", async () => {
  const { ctx } = makeCtx();
  const store = tempStore();
  store.record("p", "m", { effort: "max", grade: "confirmed", at: 4000 });
  store.record("p", "m", { effort: "low", grade: "confirmed", at: 4000 });
  store.record("p", "m", { effort: "xhigh", grade: "rejected", at: 4000 });
  const service = createEffortProbeService({ ctx, store, fetchImpl: () => { throw new Error("must not fetch"); } });
  const plan = await service.plan("p", "m");
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.efforts, ["low", "max"]);
  assert.equal(plan.ns, "ns-p");
  assert.equal(plan.revision, 7);
  assert.deepEqual(plan.ops[0], { op: "set", path: ["providers", "p", "modelOverrides", "m", "reasoningEfforts", "low"], value: "low" });
});

test("plan：无正向证据时拒绝，绝不写空表", async () => {
  const { ctx } = makeCtx();
  const service = createEffortProbeService({ ctx, store: tempStore(), fetchImpl: () => { throw new Error("must not fetch"); } });
  const plan = await service.plan("p", "m");
  assert.equal(plan.ok, false);
  assert.equal(plan.error, "no-evidence");
});

test("declare：按提案 CAS 写 settings.mutate，ns/ops/revision 原样传递", async () => {
  const { ctx, state } = makeCtx();
  const store = tempStore();
  store.record("p", "m", { effort: "high", grade: "confirmed", at: 4000 });
  const service = createEffortProbeService({ ctx, store, fetchImpl: () => { throw new Error("must not fetch"); } });
  const result = await service.declare("p", "m");
  assert.equal(result.ok, true);
  assert.equal(state.mutated.length, 1);
  assert.equal(state.mutated[0].ns, "ns-p");
  assert.equal(state.mutated[0].revision, 7);
  assert.deepEqual(state.mutated[0].ops, [
    { op: "set", path: ["providers", "p", "modelOverrides", "m", "reasoningEfforts", "high"], value: "high" },
  ]);
});

test("declare：CAS 冲突原样报错，不重试", async () => {
  const { ctx } = makeCtx({ mutateError: new Error("revision mismatch") });
  const store = tempStore();
  store.record("p", "m", { effort: "high", grade: "confirmed", at: 4000 });
  const service = createEffortProbeService({ ctx, store, fetchImpl: () => { throw new Error("must not fetch"); } });
  const result = await service.declare("p", "m");
  assert.equal(result.ok, false);
  assert.match(result.error, /revision mismatch/);
});

test("declare：provider 不可声明时拒绝", async () => {
  const { ctx, state } = makeCtx();
  state.configurable = [{ provider: "p" }]; // 没有 settingsNs → 不可声明
  const store = tempStore();
  store.record("p", "m", { effort: "high", grade: "confirmed", at: 4000 });
  const service = createEffortProbeService({ ctx, store, fetchImpl: () => { throw new Error("must not fetch"); } });
  const result = await service.declare("p", "m");
  assert.equal(result.ok, false);
  assert.equal(result.error, "not-declarable");
});
