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

/** 真实决策路径对这一目标会发出的请求体（题面见 probe-steps.js 的 TRIAL_QUESTIONS）。 */
function expectedBody(model = MODEL) {
  return buildRequestBody(
    { model, protocol: "systemone", supportsThinkMode: true },
    {
      state: { probe: true },
      questions: {
        ready: {
          type: "noul",
          instructions: "The request body contains a non-empty questions object.",
          criteria: {
            true: "The request body has a questions object with at least one question.",
            false: "The request body has no questions object, or the object is empty.",
          },
        },
      },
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

test("探针的 noul 题带**自己的** criteria，而不是构造器的通用兜底", async () => {
  const { posts, fetchImpl } = recorder();
  await probeCandidate(candidate(), {
    fetchImpl,
    headers: () => ({}),
    now: () => 0,
  });
  const question = posts[0].body.questions.ready;
  assert.equal(question.type, "noul");
  // 通用兜底（"The stated condition is true."）是给「懒得写 criteria」的决策点用的；
  // 探测题要自己说清判据，否则模型照通用句子答，答案不可解读（DEC-117）。
  assert.notDeepEqual(question.criteria, {
    true: "The stated condition is true.",
    false: "The stated condition is false.",
  });
  assert.equal(typeof question.criteria.true, "string");
  assert.equal(typeof question.criteria.false, "string");
});

test("探针题必须是一句答案确定的陈述，不能是反问", () => {
  const body = expectedBody();
  const instructions = body.questions.ready.instructions;
  assert.equal(/\?\s*$/.test(instructions), false, `题面不得是反问：${instructions}`);
  assert.match(instructions, /^The request body/, "应是一句关于请求体的事实陈述");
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

test("静态守卫：探测侧不得再出现第二份线协议实现", () => {
  // 判据不是「有没有提到字段名」（注释里提一句很正常），而是「有没有第二处
  // 手拼序列化」：手写请求体会自己 `JSON.stringify` 一次，并且要自己写
  // `think_mode` 字段名。两处都只允许零 / 一次，且那一次必须包住构造器。
  const files = ["../lib/free-probe.js", "../lib/probe-steps.js"];
  let stringifies = 0;
  for (const file of files) {
    const source = readFileSync(new URL(file, import.meta.url), "utf8");
    assert.equal(
      source.includes("think_mode"),
      false,
      `${file} 不得手写 think_mode：请求体只能来自 wire-protocol.buildDecisionBody`,
    );
    stringifies += (source.match(/JSON\.stringify\(/g) ?? []).length;
  }
  assert.equal(stringifies, 1, "探测侧只应有一处 JSON.stringify：包住 buildDecisionBody 的结果");
  const steps = readFileSync(new URL("../lib/probe-steps.js", import.meta.url), "utf8");
  assert.match(
    steps,
    /JSON\.stringify\(\s*buildDecisionBody\(/,
    "唯一那处序列化必须包住 buildDecisionBody，而不是自拼对象",
  );
});