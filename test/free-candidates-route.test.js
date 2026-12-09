/**
 * 多份免费模型配置（DEC-099）的端到端接线测试。
 *
 * 这一组测的不是「纯函数算得对不对」（那在 test/free-candidates.test.js 与
 * test/free-probe.test.js），而是**四条承诺有没有兑现**——它们只能靠真走
 * 一遍 apply() 与路由来确认：
 *
 *   1. **老载荷逐字不变**：只下发一份时，实际请求打的还是它，`/status` 里
 *      只有一条通道，界面上不出现「选哪条」的问题。
 *   2. **默认用最快的**：下发多份、测速结果不同时，实际请求落到最快那条。
 *   3. **手动选择压过测速**：存了 `freeModelCandidate` 就打那一条，哪怕它更慢。
 *   4. **选中的 id 失效时回落**：服务端下线的通道不会让免费模型整段失效，
 *      而是回落最快的那条，并在 `/status` 里说明（chosenMissing）。
 *
 * 做法与 test/backup-model-route.test.js 一致：`DSH_HOME` 指到临时目录，
 * 用最小假 ctx 走真实 `apply()`，网络全部用桩。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { apply } from "../lib/index.js";
import { DEFAULT_TTL_SECONDS, SERVER_CONFIG_ENDPOINT } from "../lib/server-config.js";

/** 三条通道的地址：断言按地址做，不看内部 id。 */
const FAST_ORIGIN = "https://fast.example.com";
const SLOW_ORIGIN = "https://slow.example.com";
const OTHER_ORIGIN = "https://other.example.com";

/** 下发体：顶层是慢的那条，数组里有更快的一条。 */
function multiBody(over = {}) {
  return {
    ok: true,
    v: 1,
    baseUrl: `${SLOW_ORIGIN}/v1`,
    model: "m-slow",
    endpointStyle: "systemone",
    key: "sk-slow-0001",
    ttlSeconds: DEFAULT_TTL_SECONDS,
    candidates: [
      {
        id: "fast",
        baseUrl: `${FAST_ORIGIN}/v1`,
        model: "m-fast",
        endpointStyle: "systemone",
        key: "sk-fast-0002",
      },
      {
        id: "other",
        baseUrl: `${OTHER_ORIGIN}/v1`,
        model: "m-other",
        endpointStyle: "systemone",
        key: "sk-other-0003",
      },
    ],
    ...over,
  };
}

/**
 * 造一套隔离环境。
 *
 * `options.body` 决定下发什么；`options.latency` 是 `{ host: ms }`，
 * 让不同通道的探测延迟不同（决定谁最快）。
 */
function setup(options = {}) {
  const home = mkdtempSync(join(tmpdir(), "dsh-candidates-"));
  process.env.DSH_HOME = home;
  if (options.seedConfig !== undefined) {
    const dir = join(home, "plugins", "dsh-decision-engine");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "config.yml"), options.seedConfig, { encoding: "utf8", mode: 0o600 });
  }
  const decisionCalls = [];
  const originalFetch = globalThis.fetch;
  const body = options.body ?? multiBody();
  const latency = options.latency ?? { [FAST_ORIGIN]: 10, [SLOW_ORIGIN]: 200, [OTHER_ORIGIN]: 400 };

  globalThis.fetch = async (url, init) => {
    const target = String(url);
    if (target === SERVER_CONFIG_ENDPOINT) {
      return {
        ok: true,
        status: 200,
        async json() {
          return body;
        },
        async text() {
          return "";
        },
      };
    }
    // 按 host 找出这条请求该「花多久」——探测的延迟排序就靠它。
    let delay = 0;
    for (const [origin, ms] of Object.entries(latency)) {
      if (target.startsWith(origin)) delay = ms;
    }
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    // 探测里的 ping / models 都是 GET；决策请求是 POST。
    const method = String(init?.method ?? "GET").toUpperCase();
    if (method !== "POST") {
      return { ok: true, status: 200, async json() { return { data: [] }; }, async text() { return "{}"; } };
    }
    decisionCalls.push({ url: target, init });
    return {
      ok: true,
      status: 200,
      headers: { get: () => undefined },
      async json() {
        // trial 探针现在会读 `answers.ready`（DEC-117）：缺了它，任何通道都
        // 只能到 models 档。决策点自己的题（risk 等）与探测无关。
        return {
          answers: { ready: { type: "noul", noul: 0.91 }, risk: { type: "noul", noul: 0.1 } },
          model: "free-model",
        };
      },
      async text() {
        return "{}";
      },
    };
  };

  const routes = {};
  const connection = { fetch: { register(entry) { routes[entry.path] = entry; } } };
  const ctx = {
    logger: { info() {}, warn() {}, debug() {} },
    on() {},
    get(name) {
      return name === "connection" ? connection : undefined;
    },
    inject(_names, fn) {
      fn();
    },
    plugin() {},
    effect() {},
  };
  apply(ctx, {});

  return {
    home,
    routes,
    decisionCalls,
    restore() {
      globalThis.fetch = originalFetch;
      rmSync(home, { recursive: true, force: true });
    },
  };
}

/** 走一次 GET /status。 */
async function getStatus(routes) {
  const res = await routes["/api/decision-engine/status"].fetch({
    method: "GET",
    url: "http://localhost/api/decision-engine/status",
  });
  return { status: res.status, data: await res.json() };
}

/** 走一次 POST /server-provider（强制刷新下发值 + 等测速跑完）。 */
async function postRefresh(routes) {
  const res = await routes["/api/decision-engine/server-provider"].fetch({
    method: "POST",
    url: "http://localhost/api/decision-engine/server-provider",
  });
  return { status: res.status, data: await res.json() };
}

/** 走一次 PUT /config。 */
async function putConfig(routes, body) {
  const res = await routes["/api/decision-engine/config"].fetch({
    method: "PUT",
    url: "http://localhost/api/decision-engine/config",
    async text() {
      return JSON.stringify(body);
    },
  });
  return { status: res.status, data: await res.json() };
}

/** 走一次 POST /test，看它实际打到哪个地址。 */
async function postTest(routes) {
  const res = await routes["/api/decision-engine/test"].fetch({
    method: "POST",
    url: "http://localhost/api/decision-engine/test",
  });
  return { status: res.status, data: await res.json() };
}

/** 打开免费模型开关的配置（全新安装的默认就是它，这里显式写出来）。 */
const FREE_CONFIG = "enabled: true\nserverProvider: true\ncacheSize: 0\nretryAttempts: 0\n";

// -------------------------------------------------- 1. 老载荷逐字不变

test("老载荷（只有一份配置）：/status 里只有一条通道，且它就是生效值", async () => {
  const env = setup({
    seedConfig: FREE_CONFIG,
    body: {
      ok: true,
      v: 1,
      baseUrl: `${SLOW_ORIGIN}/v1`,
      model: "m-slow",
      endpointStyle: "systemone",
      key: "sk-slow-0001",
      ttlSeconds: DEFAULT_TTL_SECONDS,
    },
  });
  try {
    // 先强制取一次：/status 只会「补一发后台刷新」（不 await），
    // 首屏本来就可能还没有配置——那是设计如此，不是这条用例要测的东西。
    await postRefresh(env.routes);
    const status = await getStatus(env.routes);
    const sp = status.data.serverProvider;
    assert.equal(sp.candidates.items.length, 1, "只有一份配置时不该冒出第二条通道");
    assert.equal(sp.candidates.items[0].baseUrl, `${SLOW_ORIGIN}/v1`);
    assert.equal(sp.candidates.activeId, sp.candidates.items[0].id);
    assert.equal(sp.baseUrl, `${SLOW_ORIGIN}/v1`, "生效地址必须还是那一份");
    assert.equal(sp.model, "m-slow");
  } finally {
    env.restore();
  }
});

// ------------------------------------------------ 2. 默认用最快的

test("多份配置：测速后默认打最快的那条", async () => {
  const env = setup({ seedConfig: FREE_CONFIG });
  try {
    // /server-provider 会等测速跑完（用户点了按钮正在等）。
    const refreshed = await postRefresh(env.routes);
    const items = refreshed.data.serverProvider.candidates.items;
    assert.equal(items.length, 3, "顶层 + 数组两条 = 三条通道");
    const fastest = items.find((item) => item.fastest === true);
    assert.ok(fastest !== undefined, "应有一条被标成最快");
    assert.equal(fastest.baseUrl, `${FAST_ORIGIN}/v1`, "fast 的延迟最低，应被判为最快");
    // 没手动选时，实际生效的就是最快那条。
    assert.equal(refreshed.data.serverProvider.candidates.activeId, fastest.id);
    assert.equal(refreshed.data.serverProvider.baseUrl, `${FAST_ORIGIN}/v1`);
    // 真实请求也必须落到它（生效值与实际请求不能各说一套）。
    const test1 = await postTest(env.routes);
    assert.equal(test1.data.ok, true);
    assert.ok(
      env.decisionCalls.some((call) => call.url.startsWith(FAST_ORIGIN)),
      `决策请求应打到最快通道，实际：${env.decisionCalls.map((call) => call.url).join(",")}`,
    );
  } finally {
    env.restore();
  }
});

test("/status 的通道列表带测速结果（延迟与档位），供界面显示", async () => {
  const env = setup({ seedConfig: FREE_CONFIG });
  try {
    await postRefresh(env.routes);
    const status = await getStatus(env.routes);
    const items = status.data.serverProvider.candidates.items;
    for (const item of items) {
      assert.ok(["failed", "unknown", "ping", "models", "trial"].includes(item.tier), `tier 非法：${item.tier}`);
      assert.equal(typeof item.keyHint, "string");
      assert.equal(item.keyHint.length > 0, true, "每条都应有 key 末四位，便于用户区分");
      assert.equal(JSON.stringify(item).includes("sk-"), false, "摘要里不能带明文 key");
    }
    assert.ok(status.data.serverProvider.candidates.probedAt > 0, "应记录测速时间");
  } finally {
    env.restore();
  }
});

// ---------------------------------------------- 3. 手动选择压过测速

test("存了 freeModelCandidate：打那一条，哪怕它不是最快的", async () => {
  // 选最慢的那条（other），验证「手动选择压过测速结论」。
  const env = setup({ seedConfig: `${FREE_CONFIG}freeModelCandidate: other\n` });
  try {
    const refreshed = await postRefresh(env.routes);
    const sp = refreshed.data.serverProvider;
    assert.equal(sp.candidates.chosenId, "other");
    assert.equal(sp.candidates.activeId, "other", "手动选的通道应生效");
    assert.equal(sp.candidates.chosen, true);
    assert.equal(sp.baseUrl, `${OTHER_ORIGIN}/v1`);
    // 同时仍要如实报告「哪条最快」——用户得能看出自己的选择是不是次优的。
    const fastest = sp.candidates.items.find((item) => item.fastest === true);
    assert.equal(fastest.baseUrl, `${FAST_ORIGIN}/v1`);
    // 真实请求落在选中的那条上。
    await postTest(env.routes);
    assert.ok(
      env.decisionCalls.some((call) => call.url.startsWith(OTHER_ORIGIN)),
      `决策请求应打到手动选中的通道，实际：${env.decisionCalls.map((call) => call.url).join(",")}`,
    );
  } finally {
    env.restore();
  }
});

test("freeModelCandidate 走 PUT /config 白名单（拨了要能落盘）", async () => {
  const env = setup({ seedConfig: FREE_CONFIG });
  try {
    // 先把下发配置取回来：没有值时「生效地址」本就该是空串（那是另一种状态，
    // 由上面「关闭开关」那条用例覆盖）。这条测的是「保存后选择生效」。
    await postRefresh(env.routes);
    const res = await putConfig(env.routes, { freeModelCandidate: "other" });
    assert.equal(res.status, 200);
    assert.equal(res.data.serverProvider.candidates.chosenId, "other", "落盘后回显应是新选择");
    assert.equal(res.data.serverProvider.baseUrl, `${OTHER_ORIGIN}/v1`, "生效值应跟着换");
  } finally {
    env.restore();
  }
});

test("freeModelCandidate 只接受字符串（拒绝数字等会静默失效的值）", async () => {
  const env = setup({ seedConfig: FREE_CONFIG });
  try {
    const res = await putConfig(env.routes, { freeModelCandidate: 42 });
    assert.equal(res.status, 400, "非字符串应被拒绝，而不是存下一个永远匹配不上的值");
  } finally {
    env.restore();
  }
});

// --------------------------------------------- 4. 选中的 id 失效时回落

test("选中的 id 已不在下发列表：回落最快那条，并报 chosenMissing", async () => {
  const env = setup({ seedConfig: `${FREE_CONFIG}freeModelCandidate: gone-channel\n` });
  try {
    const refreshed = await postRefresh(env.routes);
    const sp = refreshed.data.serverProvider;
    assert.equal(sp.candidates.chosenMissing, true, "界面需要这个标志才能解释为什么没按用户选的走");
    assert.equal(sp.candidates.chosen, false);
    // 仍然要有一条在用：整段失效比回落更糟。
    assert.ok(sp.candidates.activeId.length > 0);
    assert.equal(sp.baseUrl, `${FAST_ORIGIN}/v1`, "应回落到最快的那条");
    const test1 = await postTest(env.routes);
    assert.equal(test1.data.ok, true, "回落之后请求仍应成功");
  } finally {
    env.restore();
  }
});

// -------------------------------------------------- 5. 开关关闭时不生效

test("关闭「使用免费模型」时不测速、不生效（行为与升级前逐字一致）", async () => {
  const env = setup({ seedConfig: "enabled: true\nserverProvider: false\ncacheSize: 0\n" });
  try {
    const status = await getStatus(env.routes);
    const sp = status.data.serverProvider;
    assert.equal(sp.enabled, false);
    assert.equal(sp.active, false);
    // 关着的时候不去取配置，也就没有通道可列。
    assert.equal(sp.candidates.items.length, 0, "关着时不该有任何通道");
    assert.equal(sp.candidates.activeId, "", "关着时不该有生效通道");
  } finally {
    env.restore();
  }
});

// ---------------------------------------- 6. trial 结论按指纹缓存（DEC-114）

/** 只挑出「探测用的决策请求」：body 里带 `state.probe`。 */
function trialCalls(env) {
  return env.decisionCalls.filter((call) => {
    try {
      return JSON.parse(String(call.init?.body ?? "{}")).state?.probe === true;
    } catch {
      return false;
    }
  });
}

test("trial 结论按通道指纹缓存：第二次重新获取不再重发决策探针", async () => {
  const env = setup({ seedConfig: FREE_CONFIG });
  try {
    await postRefresh(env.routes);
    const first = trialCalls(env).length;
    assert.equal(first, 3, `第一轮应对三条通道各做一次 trial，实际 ${first}`);

    env.decisionCalls.length = 0;
    const second = await postRefresh(env.routes);
    assert.equal(trialCalls(env).length, 0, "结论没过期时不得再发决策探针");

    // 只做 ping 的那一轮里，缓存结论必须把档位补回去——否则一条已证明能
    // 裁决的通道会在两轮之间掉档，排序和默认通道跟着抖。
    const items = second.data.serverProvider.candidates.items;
    assert.deepEqual(
      items.map((item) => item.tier),
      ["trial", "trial", "trial"],
      `第二次刷新后仍应保留 trial 档，实际 ${JSON.stringify(items.map((item) => item.tier))}`,
    );
  } finally {
    env.restore();
  }
});
