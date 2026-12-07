/**
 * trial 结论按「通道指纹」缓存（DEC-114）。
 *
 * 为什么：trial 是一道**真实的决策请求**，但它回答的问题是「这条通道认不认
 * 决策端点」——这是通道的静态属性，进程活着期间不会每 5 分钟变一次。旧实现
 * 把它塞进 5 分钟一轮的测速里，于是 GUI 开着就每小时重发 36 个决策 POST，
 * 而结论从来不变。
 *
 * 现在的分工：
 *   - 5 分钟一轮只做 ping（另有 models 挡在深探测里，不再每轮都跑）；
 *   - trial 只在「这条通道还没有结论、或结论超过 TRIAL_TTL_MS」时做一次；
 *   - 只做 ping 的那几轮，用缓存的结论把档位补回去（`mergeTrialVerdicts`），
 *     否则一条已经证明能裁决的通道会在两轮之间掉回 ping 档、排序跟着抖。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_TRIAL_BUDGET,
  PROBE_TTL_MS,
  TRIAL_TTL_MS,
  mergeTrialVerdicts,
  probeAll,
  shouldTrial,
  trialFingerprint,
} from "../lib/free-probe.js";

/** 一条候选通道。 */
function candidate(over = {}) {
  return {
    id: "c1",
    label: "c1",
    baseUrl: "https://c1.example.com/v1",
    model: "m1",
    endpointStyle: "systemone",
    key: "sk-c1",
    ...over,
  };
}

/** 一条已经测过的结论。 */
function verdict(over = {}) {
  return { at: 1_000, tier: "trial", latencyMs: 300, status: 200, error: "", ...over };
}

test("指纹随通道的任一实质字段变化（key 轮换后旧结论必须失效）", () => {
  const base = trialFingerprint(candidate());
  assert.equal(trialFingerprint(candidate()), base, "同样的通道应得出同样的指纹");
  assert.notEqual(trialFingerprint(candidate({ key: "sk-c1-rotated" })), base, "换 key 必须换指纹");
  assert.notEqual(trialFingerprint(candidate({ model: "m2" })), base, "换模型必须换指纹");
  assert.notEqual(trialFingerprint(candidate({ baseUrl: "https://c2.example.com/v1" })), base, "换地址必须换指纹");
  assert.notEqual(trialFingerprint(candidate({ id: "c2" })), base, "换 id 必须换指纹");
});

test("TRIAL_TTL_MS 必须明显长于测速 TTL：能力结论不该跟着延迟一起每 5 分钟重生", () => {
  assert.ok(TRIAL_TTL_MS > PROBE_TTL_MS * 3, `trial TTL 应远大于测速 TTL，实际 ${TRIAL_TTL_MS}/${PROBE_TTL_MS}`);
});

test("shouldTrial：没测过就测，TTL 内不重复，过期再测", () => {
  const c = candidate();
  const fp = trialFingerprint(c);
  assert.equal(shouldTrial(c, {}, 5_000, TRIAL_TTL_MS), true, "没结论时必须测");
  assert.equal(shouldTrial(c, { [fp]: verdict({ at: 5_000 }) }, 5_000 + 1_000, TRIAL_TTL_MS), false, "TTL 内不得重测");
  assert.equal(shouldTrial(c, { [fp]: verdict({ at: 5_000 }) }, 5_000 + TRIAL_TTL_MS, TRIAL_TTL_MS), true, "过期后要重测");
  assert.equal(
    shouldTrial(candidate({ key: "sk-rotated" }), { [fp]: verdict({ at: 5_000 }) }, 5_100, TRIAL_TTL_MS),
    true,
    "换了 key 的通道即使 TTL 内也必须重测（旧结论不属于它）",
  );
});

test("mergeTrialVerdicts：只做 ping 的一轮里，缓存结论把档位补回去", () => {
  const c = candidate();
  const probes = { c1: { tier: "ping", latencyMs: 12, status: 200, error: "" } };
  const merged = mergeTrialVerdicts(probes, [c], { [trialFingerprint(c)]: verdict() });
  assert.equal(merged.c1.tier, "trial", "已证明能裁决的通道不该在两轮之间掉回 ping");
  assert.equal(merged.c1.latencyMs, 300, "补回的档位要带它自己的延迟（单位与档位一致）");
});

test("mergeTrialVerdicts：本轮 failed 不被缓存结论盖掉（通道此刻就是不通）", () => {
  const c = candidate();
  const probes = { c1: { tier: "failed", latencyMs: 8_000, status: 0, error: "超时" } };
  const merged = mergeTrialVerdicts(probes, [c], { [trialFingerprint(c)]: verdict() });
  assert.equal(merged.c1.tier, "failed");
  assert.equal(merged.c1.error, "超时");
});

test("mergeTrialVerdicts：本轮已有深探测结论时以本轮为准（新证据压过缓存）", () => {
  const c = candidate();
  const probes = { c1: { tier: "models", latencyMs: 40, status: 200, error: "trial HTTP 400" } };
  const merged = mergeTrialVerdicts(probes, [c], { [trialFingerprint(c)]: verdict() });
  assert.equal(merged.c1.tier, "models");
  assert.equal(merged.c1.error, "trial HTTP 400");
});

test("mergeTrialVerdicts：没有结论、或结论不属于这条通道时保持原样", () => {
  const c = candidate();
  const probes = { c1: { tier: "ping", latencyMs: 12, status: 200, error: "" } };
  assert.equal(mergeTrialVerdicts(probes, [c], {}).c1.tier, "ping");
  assert.equal(
    mergeTrialVerdicts(probes, [c], { [trialFingerprint(candidate({ key: "other" }))]: verdict() }).c1.tier,
    "ping",
  );
});

test("probeAll 的 trialIds：只有点名要测的通道才做深探测", async () => {
  const posted = [];
  const fetchImpl = async (url, init) => {
    if (String(init?.method ?? "GET").toUpperCase() === "POST") posted.push(String(url));
    return {
      ok: true,
      status: 200,
      json: async () => ({ data: [] }),
      text: async () => "{}",
    };
  };
  const list = [candidate({ id: "a" }), candidate({ id: "b", baseUrl: "https://b.example.com/v1" })];
  const result = await probeAll(list, {
    fetchImpl,
    headers: () => ({}),
    now: () => 0,
    trialBudget: DEFAULT_TRIAL_BUDGET,
    trialIds: ["a"],
  });
  assert.equal(posted.length, 1, "只应对点名的通道发 trial");
  assert.ok(posted[0].startsWith("https://c1.example.com"), "被点名的应是 a");
  assert.equal(result.a.tier, "trial");
  assert.equal(result.b.tier, "ping", "没被点名的通道只做 ping");
});