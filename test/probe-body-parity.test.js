/**
 * 探测请求体与真实决策请求体的**形状一致性**（DEC-114）。
 *
 * 为什么需要这组测试：`lib/free-probe.js` 曾经手写一份请求体（绕开
 * `wire-protocol.js` 的 `buildRequestBody`）。2026-11-23 给 noul 题补
 * `criteria` 的改动只落在构造器里，那份副本没跟上，于是探测发出去的请求
 * 按线协议是畸形的——模型对它的回答是「不是良构」（实测 `noul: 0.001`），
 * 而探测只看 HTTP 状态码，把这个结论整个丢掉了。
 *
 * 这类漂移用「两份代码长得像」防不住，只能用断言把形状钉在一起：
 * 探测发出去的每一个字节，都必须与 `buildRequestBody()` 对同一目标构造的
 * 结果逐字相同。再加一条静态守卫，防止以后又有人为了「省一次 import」
 * 把协议字段抄回去。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { probeCandidate } from "../lib/free-probe.js";
import { buildRequestBody } from "../lib/wire-protocol.js";

const BASE_URL = "https://candidate.example.com/v1";
const MODEL = "convaiinnovations/laya-multilingual";

/** 一条候选通道（形状与 `normalizeCandidates()` 一致）。 */
function candidate(over = {}) {
  return {
    id: "c1",
    label: "c1",
    baseUrl: BASE_URL,
    model: MODEL,
    endpointStyle: "systemone",
    key: "sk-candidate-0001",
    ...over,
  };
}

/** 记录所有 POST 请求体；GET（ping / models）直接成功。 */
function recorder() {
  const posts = [];
  const fetchImpl = async (url, init) => {
    const method = String(init?.method ?? "GET").toUpperCase();
    if (method !== "POST") {
      return { ok: true, status: 200, json: async () => ({ data: [] }), text: async () => "{}" };
    }
    posts.push({ url: String(url), body: JSON.parse(String(init.body)) });
    return {
      ok: true,
      status: 200,
      json: async () => ({ answers: { alive: { type: "noul", noul: 0.001 } } }),
      text: async () => "{}",
    };
  };
  return { posts, fetchImpl };
}

/** 真实决策路径对这一目标会发出的请求体。 */
function expectedBody(model = MODEL) {
  return buildRequestBody(
    { model, protocol: "systemone", supportsThinkMode: true },
    {
      state: { probe: true },
      questions: { alive: { type: "noul", instructions: "Is this request well formed?" } },
      thinkMode: "never",
    },
  );
}

test("trial 探针体必须由 buildRequestBody 构造：与真实决策请求逐字同形", async () => {
  const { posts, fetchImpl } = recorder();
  await probeCandidate(candidate(), {
    fetchImpl,
    headers: () => ({ authorization: "Bearer sk-candidate-0001" }),
    now: () => 0,
  });

  assert.equal(posts.length, 1, "一次 trial 只应发一个决策请求");
  const expected = expectedBody();
  assert.deepEqual(posts[0].body, expected, "探测体与实跑体必须完全一致");
});

test("探针的 noul 题必须带 criteria（端砚等端点缺了回 400，也是模型判「不良构」的原因）", async () => {
  const { posts, fetchImpl } = recorder();
  await probeCandidate(candidate(), {
    fetchImpl,
    headers: () => ({}),
    now: () => 0,
  });
  const question = posts[0].body.questions.alive;
  assert.equal(question.type, "noul");
  assert.deepEqual(question.criteria, {
    true: "The stated condition is true.",
    false: "The stated condition is false.",
  });
});

test("三种 endpointStyle 的探测体一致：协议都是 systemone，只有路径不同", async () => {
  const bodies = [];
  for (const style of ["auto", "decisions", "systemone"]) {
    const { posts, fetchImpl } = recorder();
    await probeCandidate(candidate({ endpointStyle: style }), {
      fetchImpl,
      headers: () => ({}),
      now: () => 0,
    });
    assert.equal(posts.length, 1, `${style}: 应发出一次 trial`);
    bodies.push(posts[0].body);
  }
  assert.deepEqual(bodies[1], bodies[0]);
  assert.deepEqual(bodies[2], bodies[0]);
});

test("静态守卫：free-probe 里不得再出现第二份线协议实现", () => {
  const source = readFileSync(new URL("../lib/free-probe.js", import.meta.url), "utf8");
  // 判据不是「有没有提到字段名」（注释里提一句很正常），而是「有没有第二处
  // 手拼序列化」：手写请求体必然要自己 `JSON.stringify` 一次。全文件只允许
  // 一处，且它必须直接包住 buildDecisionBody 的结果。
  const stringifies = source.match(/JSON\.stringify\(/g) ?? [];
  assert.equal(stringifies.length, 1, "只应有一处 JSON.stringify：包住 buildDecisionBody 的结果");
  assert.match(
    source,
    /JSON\.stringify\(\s*buildDecisionBody\(/,
    "唯一那处序列化必须包住 buildDecisionBody，而不是自拼对象",
  );
});