/**
 * 思考强度词汇表纯函数层测试（DEC-128）。
 *
 * 覆盖三件必须离线钉住的事：
 *   1. **不变式**：参与档位推导的强度只能来自宿主当前公布的清单，
 *      本地证据永远不参与——否则「探测结论过期」会变成请求失败。
 *   2. 证据合并：按时间覆盖，`unknown`（429/5xx）永不覆盖已有结论。
 *   3. 哨兵错误回显解析：一次失败的探测能换回整张强度表。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_VOCABULARY_TTL_MS,
  EFFORT_GRADES,
  VOCABULARY_STATUSES,
  defaultEffortNote,
  extractEffortEnum,
  isStale,
  mergeEvidence,
  pendingEffortsOf,
  resolvedEffortsOf,
  routeKeyOf,
  vocabularyStatusOf,
} from "../lib/effort-vocabulary.js";

test("导出稳定枚举：证据分级与界面状态", () => {
  assert.deepEqual([...EFFORT_GRADES], ["confirmed", "accepted-no-op", "rejected", "unknown"]);
  assert.deepEqual(
    [...VOCABULARY_STATUSES],
    ["published", "pending", "unverified", "none", "unprobed", "stale", "inapplicable"],
  );
  assert.equal(DEFAULT_VOCABULARY_TTL_MS, 14 * 24 * 60 * 60 * 1000);
});

test("routeKeyOf：provider 与 model 用 NUL 分隔，模型 id 里的 / 不产生歧义", () => {
  assert.equal(routeKeyOf("p", "m"), "p\u0000m");
  assert.notEqual(routeKeyOf("a", "b/c"), routeKeyOf("a/b", "c"));
  assert.equal(routeKeyOf(undefined, "m"), "");
  assert.equal(routeKeyOf("p", ""), "");
});

test("extractEffortEnum：从上游 400 回显里回收整张强度表", () => {
  assert.deepEqual(
    extractEffortEnum("field ReasoningEffort invalid, should be one of: none, minimal, low, medium, high, xhigh, max"),
    ["none", "minimal", "low", "medium", "high", "xhigh", "max"],
  );
  assert.deepEqual(
    extractEffortEnum("Invalid value 'ultra' for 'reasoning_effort': supported values are low, medium, high."),
    ["low", "medium", "high"],
  );
  assert.deepEqual(extractEffortEnum("reasoning_effort must be one of [low, high]"), ["low", "high"]);
});

test("extractEffortEnum：无关错误、空输入、单个词都不当成词表", () => {
  assert.deepEqual(extractEffortEnum("rate limited"), []);
  assert.deepEqual(extractEffortEnum("model is not found"), []);
  assert.deepEqual(extractEffortEnum(undefined), []);
  assert.deepEqual(extractEffortEnum(null), []);
  assert.deepEqual(extractEffortEnum(""), []);
  // 只有一个候选不构成「词表」——更可能是一句普通英文里的列表残片。
  assert.deepEqual(extractEffortEnum("should be one of: high"), []);
});

test("extractEffortEnum：去重、保序、丢掉不像 id 的片段", () => {
  assert.deepEqual(
    extractEffortEnum("must be one of: low, LOW, high, not a real id, max"),
    ["low", "high", "max"],
  );
});

test("mergeEvidence：新证据按时间覆盖旧证据", () => {
  const first = mergeEvidence(undefined, { effort: "max", grade: "accepted-no-op", at: 100 });
  assert.deepEqual(first.efforts.max, { grade: "accepted-no-op", at: 100 });
  const second = mergeEvidence(first, { effort: "max", grade: "confirmed", at: 200 });
  assert.deepEqual(second.efforts.max, { grade: "confirmed", at: 200 });
  const third = mergeEvidence(second, { effort: "max", grade: "rejected", at: 300 });
  assert.deepEqual(third.efforts.max, { grade: "rejected", at: 300 });
});

test("mergeEvidence：unknown 永不覆盖已有结论（429/5xx 不是证据）", () => {
  const base = mergeEvidence(undefined, { effort: "high", grade: "confirmed", at: 100 });
  const after = mergeEvidence(base, { effort: "high", grade: "unknown", at: 999 });
  assert.deepEqual(after.efforts.high, { grade: "confirmed", at: 100 });
});

test("mergeEvidence：不修改入参，并记录探测元信息", () => {
  const base = mergeEvidence(undefined, { effort: "low", grade: "confirmed", at: 100 });
  const next = mergeEvidence(base, { effort: "high", grade: "confirmed", at: 200, method: "sentinel" });
  assert.deepEqual(Object.keys(base.efforts), ["low"]);
  assert.equal(next.method, "sentinel");
  assert.equal(next.probedAt, 200);
});

test("mergeEvidence：非法输入原样返回已有条目", () => {
  const base = mergeEvidence(undefined, { effort: "low", grade: "confirmed", at: 100 });
  assert.equal(mergeEvidence(base, { effort: "", grade: "confirmed", at: 200 }), base);
  assert.equal(mergeEvidence(base, { effort: "low", grade: "bogus", at: 200 }), base);
  assert.equal(mergeEvidence(base, null), base);
});

test("不变式：resolvedEffortsOf 只认宿主公布的清单，本地证据永远不参与推导", () => {
  const entry = {
    efforts: { max: { grade: "confirmed", at: 100 }, ultra: { grade: "confirmed", at: 100 } },
  };
  assert.deepEqual(resolvedEffortsOf({ publishedEfforts: ["low", "high"] }), ["low", "high"]);
  // 传入本地证据也不改变结果——这是「缓存过期不会导致请求失败」的结构性保证。
  assert.deepEqual(resolvedEffortsOf({ publishedEfforts: ["low", "high"], entry }), ["low", "high"]);
  assert.deepEqual(resolvedEffortsOf({ publishedEfforts: undefined, entry }), []);
  assert.deepEqual(resolvedEffortsOf({}), []);
});

test("pendingEffortsOf：只取正向证据，按强弱升序，供回流提案用", () => {
  const entry = {
    efforts: {
      max: { grade: "confirmed", at: 1 },
      high: { grade: "accepted-no-op", at: 2 },
      low: { grade: "rejected", at: 3 },
      medium: { grade: "unknown", at: 4 },
    },
  };
  assert.deepEqual(pendingEffortsOf(entry), ["high", "max"]);
  assert.deepEqual(pendingEffortsOf(undefined), []);
  assert.deepEqual(pendingEffortsOf({ efforts: {} }), []);
});

test("isStale：没有探测记录算过期，TTL 内不过期", () => {
  const now = 10_000_000;
  assert.equal(isStale(undefined, now), true);
  assert.equal(isStale({ probedAt: now - 1000 }, now), false);
  assert.equal(isStale({ probedAt: now - DEFAULT_VOCABULARY_TTL_MS - 1 }, now), true);
  assert.equal(isStale({ probedAt: now - 500 }, now, 100), true);
});

test("vocabularyStatusOf：宿主已公布 → published（不论本地证据）", () => {
  assert.equal(vocabularyStatusOf({ publishedEfforts: ["low", "max"] }), "published");
});

test("vocabularyStatusOf：能力判定为不适用 → inapplicable", () => {
  assert.equal(vocabularyStatusOf({ publishedEfforts: [], capabilities: { inapplicable: true } }), "inapplicable");
});

test("vocabularyStatusOf：无证据 → unprobed；有正向证据 → pending", () => {
  const now = 1000;
  assert.equal(vocabularyStatusOf({ publishedEfforts: [], now }), "unprobed");
  const confirmed = { probedAt: now, efforts: { max: { grade: "confirmed", at: now } } };
  assert.equal(vocabularyStatusOf({ publishedEfforts: [], entry: confirmed, now }), "pending");
  const unverified = { probedAt: now, efforts: { max: { grade: "accepted-no-op", at: now } } };
  assert.equal(vocabularyStatusOf({ publishedEfforts: [], entry: unverified, now }), "unverified");
});

test("vocabularyStatusOf：只有否定证据且探测完成 → none", () => {
  const now = 1000;
  const entry = { probedAt: now, probeState: "done", efforts: { max: { grade: "rejected", at: now } } };
  assert.equal(vocabularyStatusOf({ publishedEfforts: [], entry, now }), "none");
});

test("vocabularyStatusOf：过期证据 → stale（优先于 pending）", () => {
  const entry = { probedAt: 1, efforts: { max: { grade: "confirmed", at: 1 } } };
  // TTL 内仍是 pending，越过 TTL 才降级为 stale。
  assert.equal(vocabularyStatusOf({ publishedEfforts: [], entry, now: DEFAULT_VOCABULARY_TTL_MS }), "pending");
  assert.equal(vocabularyStatusOf({ publishedEfforts: [], entry, now: DEFAULT_VOCABULARY_TTL_MS + 2 }), "stale");
});

test("defaultEffortNote：区分「宿主声明了默认档」与「完全没声明」", () => {
  assert.deepEqual(defaultEffortNote("max"), { kind: "declared", effort: "max" });
  assert.deepEqual(defaultEffortNote(undefined), { kind: "undeclared" });
  assert.deepEqual(defaultEffortNote(""), { kind: "undeclared" });
});
