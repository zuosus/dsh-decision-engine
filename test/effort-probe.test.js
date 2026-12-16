/**
 * 思考强度探测测试（DEC-128）。
 *
 * 全部用注入的 fetchImpl 打桩，**测试期间零真实出网**：未登记的调用直接抛，
 * 由调用计数兜底。覆盖：
 *   - 单次探测的响应分级（200+推理token=confirmed、200无token=accepted-no-op、
 *     4xx=rejected、429/5xx=unknown）；
 *   - 哨兵探测：故意发非法强度，从 400 回显里回收整张词表；
 *   - 逐档探测遵守 maxCalls 上限、unknown 不重试；
 *   - 能力判定：published / declarable / probeable / inapplicable。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  classifyProbeResponse,
  classifyRouteCapabilities,
  probeRoute,
  probeSingleEffort,
} from "../lib/effort-probe.js";

/** 构造一个只放行登记调用的 fetchImpl，返回 { fetch, calls }。 */
function stubFetch(responses) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    const match = responses.find((entry) => entry.match(url, init));
    if (match === undefined) throw new Error(`unexpected fetch to ${url}`);
    return match.reply();
  };
  return { fetch, calls };
}

const okResponse = (reasoningTokens) => ({
  ok: true,
  status: 200,
  json: async () => ({
    choices: [{ message: { content: "ok" } }],
    usage: { prompt_tokens: 5, completion_tokens: 10, reasoning_tokens: reasoningTokens },
  }),
});

test("classifyProbeResponse：200 且有推理 token → confirmed", () => {
  const result = classifyProbeResponse({ status: 200, body: { usage: { reasoning_tokens: 42 } } }, "high");
  assert.equal(result.grade, "confirmed");
  assert.equal(result.reasoningTokens, 42);
});

test("classifyProbeResponse：200 但无推理 token → accepted-no-op", () => {
  const result = classifyProbeResponse({ status: 200, body: { usage: { reasoning_tokens: 0 } } }, "high");
  assert.equal(result.grade, "accepted-no-op");
});

test("classifyProbeResponse：200 但 usage 里根本没有 reasoning_tokens 字段 → accepted-no-op", () => {
  const result = classifyProbeResponse({ status: 200, body: { usage: { completion_tokens: 10 } } }, "high");
  assert.equal(result.grade, "accepted-no-op");
});

test("classifyProbeResponse：4xx 且错误指向强度字段 → rejected，并回收词表", () => {
  const result = classifyProbeResponse(
    { status: 400, body: { error: { message: "should be one of: none, minimal, low, medium, high, xhigh, max" } } },
    "ultra",
  );
  assert.equal(result.grade, "rejected");
  assert.deepEqual(result.enumFromError, ["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
});

test("classifyProbeResponse：429 / 5xx → unknown（不是证据）", () => {
  assert.equal(classifyProbeResponse({ status: 429, body: {} }, "high").grade, "unknown");
  assert.equal(classifyProbeResponse({ status: 503, body: {} }, "high").grade, "unknown");
});

test("classifyProbeResponse：4xx 但错误与强度无关 → unknown（不敢下否定结论）", () => {
  const result = classifyProbeResponse({ status: 400, body: { error: { message: "model is not found" } } }, "high");
  assert.equal(result.grade, "unknown");
});

test("probeSingleEffort：发出最小请求（合成 prompt、max_tokens=1、带强度）", async () => {
  const { fetch, calls } = stubFetch([{ match: () => true, reply: async () => okResponse(7) }]);
  const result = await probeSingleEffort({
    fetchImpl: fetch,
    baseURL: "https://api.example.com/v1",
    apiKey: "sk-test",
    model: "m1",
    effort: "high",
  });
  assert.equal(result.grade, "confirmed");
  assert.equal(calls.length, 1);
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.model, "m1");
  assert.equal(body.max_tokens, 1);
  assert.equal(body.reasoning_effort, "high");
  assert.equal(calls[0].init.headers.Authorization, "Bearer sk-test");
  assert.deepEqual(body.messages, [{ role: "user", content: "hi" }]);
});

test("probeRoute：哨兵命中词表后，逐档探测遵守 maxCalls 上限", async () => {
  const { fetch, calls } = stubFetch([
    // 哨兵：非法强度 → 400 回显词表
    { match: (u, i) => JSON.parse(i.body).reasoning_effort === "__probe_invalid__", reply: async () => ({ ok: false, status: 400, json: async () => ({ error: { message: "should be one of: low, high, max" } }) }) },
    // 其余任何请求 → 200 有推理 token
    { match: () => true, reply: async () => okResponse(5) },
  ]);
  const result = await probeRoute({
    fetchImpl: fetch,
    baseURL: "https://api.example.com/v1",
    apiKey: "sk-test",
    model: "m1",
    sentinel: true,
    maxCalls: 2,
  });
  assert.deepEqual(result.enumFromError, ["low", "high", "max"]);
  assert.equal(calls.length, 2);
  assert.equal(result.probed.length, 1);
  assert.equal(result.probed[0].effort, "low");
});

test("probeRoute：没有哨兵时按给定 effortIds 逐档探测", async () => {
  const { fetch, calls } = stubFetch([
    { match: (u, i) => JSON.parse(i.body).reasoning_effort === "low", reply: async () => okResponse(3) },
    { match: (u, i) => JSON.parse(i.body).reasoning_effort === "high", reply: async () => ({ ok: false, status: 429, json: async () => ({}) }) },
  ]);
  const result = await probeRoute({
    fetchImpl: fetch,
    baseURL: "https://api.example.com/v1",
    apiKey: "sk-test",
    model: "m1",
    effortIds: ["low", "high"],
    sentinel: false,
  });
  assert.equal(calls.length, 2);
  const grades = Object.fromEntries(result.probed.map((p) => [p.effort, p.grade]));
  assert.deepEqual(grades, { low: "confirmed", high: "unknown" });
});

test("probeRoute：unknown 不重试，一次就停", async () => {
  let count = 0;
  const fetch = async () => { count += 1; return { ok: false, status: 500, json: async () => ({}) }; };
  const result = await probeRoute({
    fetchImpl: fetch,
    baseURL: "https://x/v1",
    apiKey: "k",
    model: "m",
    effortIds: ["low"],
    sentinel: false,
  });
  assert.equal(count, 1);
  assert.equal(result.probed[0].grade, "unknown");
});

test("probeRoute：没有 fetchImpl 时直接失败，绝不碰网络", async () => {
  await assert.rejects(
    () => probeRoute({ baseURL: "https://x/v1", apiKey: "k", model: "m", effortIds: ["low"] }),
    /fetch/,
  );
});

test("classifyRouteCapabilities：宿主已公布强度 → published", async () => {
  const ctx = {
    get: (name) => {
      if (name === "llm") return {
        async resolveModelInfo() { return { reasoning: { efforts: [{ id: "high" }] } }; },
        listConfigurableProviders: () => [],
      };
      return undefined;
    },
  };
  const caps = await classifyRouteCapabilities(ctx, "p", "m");
  assert.equal(caps.published, true);
  assert.equal(caps.inapplicable, false);
});

test("classifyRouteCapabilities：无强度、无可配置 provider、无凭据 → inapplicable", async () => {
  const ctx = {
    get: (name) => {
      if (name === "llm") return {
        async resolveModelInfo() { return {}; },
        listConfigurableProviders: () => [],
      };
      return undefined;
    },
  };
  const caps = await classifyRouteCapabilities(ctx, "p", "m");
  assert.equal(caps.published, false);
  assert.equal(caps.declarable, false);
  assert.equal(caps.probeable, false);
  assert.equal(caps.inapplicable, true);
});

test("classifyRouteCapabilities：有 baseURL + 凭据 → probeable", async () => {
  const ctx = {
    get: (name) => {
      if (name === "llm") return {
        async resolveModelInfo() { return {}; },
        listConfigurableProviders: () => [
          { provider: "p", settingsNs: "ns", defaultBaseURL: "https://api.example.com/v1", baseURLEnv: ["P_URL"], nativeAuth: { env: ["P_KEY"], oauth: false } },
        ],
      };
      if (name === "credentials") return {
        async resolve(ref) { return ref.endsWith("KEY") ? { value: "sk", source: "env" } : undefined; },
      };
      return undefined;
    },
  };
  const caps = await classifyRouteCapabilities(ctx, "p", "m");
  assert.equal(caps.probeable, true);
  assert.equal(caps.declarable, true);
  assert.equal(caps.inapplicable, false);
});
