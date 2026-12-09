/**
 * 多通道测速（lib/free-probe.js）的验收测试。
 *
 * 这一层要发网络请求，因此 fetch 全部注入。三条不变量必须靠断言把住，
 * 它们失败时**都不会报错**：
 *
 *   1. 绝不抛错——探测是旁路，一条通道探测失败不能让整次刷新失败；
 *   2. 绝不无限等待——超时必须真的生效（用永不 resolve 的桩覆盖）；
 *   3. 绝不浪费额度——默认只对最快的几条做 trial，不是对全部做。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_TRIAL_BUDGET,
  PROBE_TIMEOUT_MS,
  probeAll,
  probeCandidate,
} from "../lib/free-probe.js";

/** 一条候选。 */
function candidate(over = {}) {
  return {
    id: "c1",
    baseUrl: "https://one.example.com/v1",
    model: "m-1",
    endpointStyle: "systemone",
    key: "sk-one-1111",
    ...over,
  };
}

/**
 * 假响应。
 *
 * `body` 默认是一份**合法的决策答案**：trial 档现在要读回答案的形状，
 * 只给状态码不再算「这条通道能给出裁决」（见 DEC-117）。
 */
function response(status, body = { answers: { ready: { type: "noul", noul: 0.93 } } }) {
  return {
    status,
    ok: status >= 200 && status < 300,
    async json() {
      return body;
    },
    async text() {
      return JSON.stringify(body);
    },
  };
}

/**
 * 按 URL + method 分派的 fetch 桩。
 *
 * `routes` 是 `{ "GET https://…": status | (() => status) }`。
 */
function stubFetch(routes) {
  const calls = [];
  const impl = async (url, init) => {
    const method = String(init?.method ?? "GET").toUpperCase();
    const key = `${method} ${url}`;
    calls.push({ key, url, init });
    const hit = routes[key] ?? routes[`* ${url}`] ?? routes[method];
    if (hit === undefined) throw new Error(`未预期的请求：${key}`);
    if (typeof hit === "function") return hit();
    return response(hit);
  };
  return { impl, calls };
}

/** 可控时钟：每次调用前进固定毫秒，让延迟可预测。 */
function steppedClock(stepMs) {
  let now = 0;
  return () => {
    const value = now;
    now += stepMs;
    return value;
  };
}

// ------------------------------------------------------------- 单条探测

test("三档全通：tier=trial，延迟取自 trial 那一段", async () => {
  const { impl, calls } = stubFetch({
    "GET https://one.example.com/v1": 200,
    "GET https://one.example.com/v1/models": 200,
    "POST https://one.example.com/v1/systemone": 200,
  });
  const result = await probeCandidate(candidate(), { fetchImpl: impl, now: steppedClock(100) });
  assert.equal(result.tier, "trial");
  assert.equal(result.error, "");
  assert.equal(calls.length, 3, "三档都应发一次");
  // 端点由 baseUrl + endpointStyle 拼出（与实跑同一套规则）。
  assert.equal(calls[2].url, "https://one.example.com/v1/systemone");
});

test("ping 通但 /v1/models 401：tier=failed，且**不再**发 trial", async () => {
  // key 不对时 trial 只会拿回同一个 401，多打一次纯属浪费额度。
  const { impl, calls } = stubFetch({
    "GET https://one.example.com/v1": 200,
    "GET https://one.example.com/v1/models": 401,
  });
  const result = await probeCandidate(candidate(), { fetchImpl: impl, now: steppedClock(50) });
  assert.equal(result.tier, "failed");
  assert.match(result.error, /401|鉴权/);
  assert.equal(calls.some((call) => call.key.startsWith("POST")), false, "鉴权失败后不该再发 trial");
});

test("models 通了但 trial 400：退到 models 档（端点活着，只是不收这道题）", async () => {
  const { impl } = stubFetch({
    "GET https://one.example.com/v1": 200,
    "GET https://one.example.com/v1/models": 200,
    "POST https://one.example.com/v1/systemone": 400,
  });
  const result = await probeCandidate(candidate(), { fetchImpl: impl, now: steppedClock(40) });
  assert.equal(result.tier, "models");
  assert.match(result.error, /trial HTTP 400/);
});

test("models 回 404：只算 ping（有应答，但不证明能用）", async () => {
  const { impl } = stubFetch({
    "GET https://one.example.com/v1": 200,
    "GET https://one.example.com/v1/models": 404,
  });
  const result = await probeCandidate(candidate(), { fetchImpl: impl, now: steppedClock(30) });
  assert.equal(result.tier, "ping");
});

test("ping 回 5xx：tier=failed（服务端故障，链路通也没用）", async () => {
  const { impl } = stubFetch({ "GET https://one.example.com/v1": 503 });
  const result = await probeCandidate(candidate(), { fetchImpl: impl, now: steppedClock(10) });
  assert.equal(result.tier, "failed");
  assert.match(result.error, /503/);
});

test("网络异常不抛错，降级为 failed", async () => {
  const impl = async () => {
    throw new Error("ECONNREFUSED");
  };
  const result = await probeCandidate(candidate(), { fetchImpl: impl, now: steppedClock(10) });
  assert.equal(result.tier, "failed");
  assert.ok(result.error.length > 0);
});

test("deep=false 时只 ping，不发 models / trial", async () => {
  const { impl, calls } = stubFetch({ "GET https://one.example.com/v1": 200 });
  const result = await probeCandidate(candidate(), { fetchImpl: impl, deep: false, now: steppedClock(10) });
  assert.equal(result.tier, "ping");
  assert.equal(calls.length, 1);
});

test("缺 baseUrl / key 时不发任何请求，直接 failed", async () => {
  let called = 0;
  const impl = async () => {
    called += 1;
    return response(200);
  };
  for (const bad of [candidate({ key: "" }), candidate({ baseUrl: "" })]) {
    const result = await probeCandidate(bad, { fetchImpl: impl, now: steppedClock(10) });
    assert.equal(result.tier, "failed");
  }
  assert.equal(called, 0, "参数不全时不该打网络");
});

test("没有可用 fetch 时不抛错", async () => {
  const result = await probeCandidate(candidate(), { fetchImpl: null, now: steppedClock(10) });
  assert.equal(result.tier, "failed");
});

test("超时真的生效：永不 resolve 的 fetch 也会在 timeoutMs 后返回", async () => {
  // 用真实定时器 + 极短超时：这条测的是「定时器真的挂上了」，
  // 不是「数学上能不能算出超时」。
  const impl = () => new Promise(() => {});
  const started = Date.now();
  const result = await probeCandidate(candidate(), { fetchImpl: impl, timeoutMs: 30 });
  const elapsed = Date.now() - started;
  assert.equal(result.tier, "failed");
  assert.ok(elapsed < 2000, `应在超时后立刻返回，实际等了 ${elapsed}ms`);
  assert.ok(PROBE_TIMEOUT_MS >= 1000, "默认超时要给冷启动留出时间");
});

test("鉴权头由注入的构造函数给出（不在本模块里另写一份）", async () => {
  const { impl, calls } = stubFetch({ "GET https://one.example.com/v1": 200 });
  await probeCandidate(candidate(), {
    fetchImpl: impl,
    deep: false,
    now: steppedClock(10),
    headers: (key) => ({ authorization: `Bearer ${key}` }),
  });
  assert.equal(calls[0].init.headers.authorization, "Bearer sk-one-1111");
});

// ------------------------------------------------------------- 批量探测

test("probeAll：先全部 ping，只对最快的 N 条做深探测", async () => {
  const routes = {};
  const list = ["a", "b", "c", "d"].map((name) =>
    candidate({ id: name, baseUrl: `https://${name}.example.com/v1`, key: `sk-${name}` }),
  );
  for (const name of ["a", "b", "c", "d"]) {
    routes[`GET https://${name}.example.com/v1`] = 200;
    routes[`GET https://${name}.example.com/v1/models`] = 200;
    routes[`POST https://${name}.example.com/v1/systemone`] = 200;
  }
  const { impl, calls } = stubFetch(routes);
  // 每条通道的延迟不同：d 最快、a 最慢。
  let tick = 0;
  const now = () => tick++;
  const results = await probeAll(list, { fetchImpl: impl, now, trialBudget: 2 });
  assert.equal(Object.keys(results).length, 4, "每条通道都要有结果（哪怕只是 ping）");
  const trials = calls.filter((call) => call.key.startsWith("POST"));
  assert.equal(trials.length, 2, `trial 只应做 2 条，实际 ${trials.length}`);
  // 至少有一条拿到了 trial 档。
  assert.ok(Object.values(results).some((item) => item.tier === "trial"));
});

test("probeAll：trialBudget=0 时一条 trial 都不做", async () => {
  const routes = { "GET https://a.example.com/v1": 200, "GET https://a.example.com/v1/models": 200 };
  const { impl, calls } = stubFetch(routes);
  await probeAll([candidate({ id: "a", baseUrl: "https://a.example.com/v1" })], {
    fetchImpl: impl,
    trialBudget: 0,
    now: steppedClock(10),
  });
  assert.equal(calls.some((call) => call.key.startsWith("POST")), false);
});

test("probeAll：一条失败不影响其它通道的结果", async () => {
  const routes = {
    "GET https://ok.example.com/v1": 200,
    "GET https://ok.example.com/v1/models": 200,
    "POST https://ok.example.com/v1/systemone": 200,
  };
  const { impl } = stubFetch(routes);
  const results = await probeAll(
    [
      candidate({ id: "bad", baseUrl: "https://bad.example.com/v1" }),
      candidate({ id: "ok", baseUrl: "https://ok.example.com/v1" }),
    ],
    { fetchImpl: impl, now: steppedClock(10) },
  );
  assert.equal(results.bad.tier, "failed");
  assert.equal(results.ok.tier, "trial");
});

test("probeAll 对空列表与非法输入返回空对象，不抛错", async () => {
  for (const bad of [[], null, undefined, "x", 42]) {
    const result = await probeAll(bad, { fetchImpl: async () => response(200) });
    assert.deepEqual(result, {});
  }
});

test("probeAll：深探测退化成 failed 时不盖掉已测通的 ping", async () => {
  // 场景：ping 通了，但深探测那几发全部超时。界面不该因此从「通」闪成「失败」。
  const routes = { "GET https://a.example.com/v1": 200 };
  const { impl } = stubFetch(routes);
  const results = await probeAll([candidate({ id: "a", baseUrl: "https://a.example.com/v1" })], {
    fetchImpl: impl,
    now: steppedClock(10),
  });
  // models 路由未注册 → 桩抛错 → 该档失败，但 ping 已通，最终仍应 >= ping。
  assert.notEqual(results.a.tier, "failed");
});

test("默认 trial 预算是有界的（不会一次打满所有通道）", () => {
  assert.ok(Number.isInteger(DEFAULT_TRIAL_BUDGET));
  assert.ok(DEFAULT_TRIAL_BUDGET >= 1 && DEFAULT_TRIAL_BUDGET <= 5);
});

// --------------------------------------- trial 必须读到答案，而不只是状态码

/** 三档都通、只有 trial 的响应体不同的桩。 */
function trialStub(body) {
  return stubFetch({
    "GET https://one.example.com/v1": 200,
    "GET https://one.example.com/v1/models": 200,
    "POST https://one.example.com/v1/systemone": () => response(200, body),
  });
}

test("trial 成功必须读到合法 noul 答案：答案值写进结果，供界面显示", async () => {
  const { impl } = trialStub({ answers: { ready: { type: "noul", noul: 0.93 } } });
  const result = await probeCandidate(candidate(), { fetchImpl: impl, now: steppedClock(10) });
  assert.equal(result.tier, "trial");
  assert.equal(result.answer, 0.93, "答案应当被读出来，而不是丢弃");
});

test("2xx 但没有 answers：不算 trial（端点活着，但没给出裁决）", async () => {
  const { impl } = trialStub({});
  const result = await probeCandidate(candidate(), { fetchImpl: impl, now: steppedClock(10) });
  assert.equal(result.tier, "models");
  assert.match(result.error, /答案/);
});

test("answers 是空对象：同样不算 trial（这正是旧实现漏掉的那类「200 壳子」）", async () => {
  const { impl } = trialStub({ answers: {} });
  const result = await probeCandidate(candidate(), { fetchImpl: impl, now: steppedClock(10) });
  assert.equal(result.tier, "models");
});

test("答案题型不对（拿 choice 冒充 noul）：不算 trial", async () => {
  const { impl } = trialStub({ answers: { ready: { type: "choice", choice: "true", confidence: 0.9 } } });
  const result = await probeCandidate(candidate(), { fetchImpl: impl, now: steppedClock(10) });
  assert.equal(result.tier, "models");
});

test("noul 越界（1.4）或非数值：不算 trial，不夹取", async () => {
  for (const bad of [1.4, -0.1, Number.NaN, "0.9"]) {
    const { impl } = trialStub({ answers: { ready: { type: "noul", noul: bad } } });
    const result = await probeCandidate(candidate(), { fetchImpl: impl, now: steppedClock(10) });
    assert.equal(result.tier, "models", `noul=${String(bad)} 应判为不可读`);
  }
});

test("响应体不是 JSON（HTML 错误页）：不抛错，退到 models 档", async () => {
  const { impl } = stubFetch({
    "GET https://one.example.com/v1": 200,
    "GET https://one.example.com/v1/models": 200,
    "POST https://one.example.com/v1/systemone": () => ({
      status: 200,
      ok: true,
      async json() {
        throw new SyntaxError("Unexpected token <");
      },
    }),
  });
  const result = await probeCandidate(candidate(), { fetchImpl: impl, now: steppedClock(10) });
  assert.equal(result.tier, "models");
  assert.match(result.error, /答案/);
});

test("只有 JSON 没有 text() 的桩也能存活（不因读错方法而抛错）", async () => {
  const { impl } = stubFetch({
    "GET https://one.example.com/v1": 200,
    "GET https://one.example.com/v1/models": 200,
    "POST https://one.example.com/v1/systemone": () => ({
      status: 200,
      ok: true,
      async json() {
        return { answers: { ready: { type: "noul", noul: 0.7 } } };
      },
    }),
  });
  const result = await probeCandidate(candidate(), { fetchImpl: impl, now: steppedClock(10) });
  assert.equal(result.tier, "trial");
});
