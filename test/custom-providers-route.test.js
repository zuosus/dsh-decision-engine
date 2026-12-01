/**
 * 多个自定义 provider 的**端到端**验收（走真实 apply() 与真实路由）。
 *
 * `test/custom-providers.test.js` 测的是数据层纯函数；这里测的是那些承诺
 * 有没有真的兑现——它们只有跑完整链路才能确认：
 *
 *   1. **能存下、能读回**：两条自定义 provider 各自保存后，重新打开看到的
 *      是自己填的那份，而不是对方的。
 *   2. **能同时存在**：给 A 配 key 不影响 B 的 key，两个变量名各归各的。
 *   3. **密钥不落错地方**：`keyStorage=credentials` 时条目里不许留明文，
 *      明文只在凭据文件里。
 *   4. **能选中、能请求**：`provider: <自定义 id>` 时，决策请求真的打到那条
 *      条目自己的地址。
 *   5. **老配置不变**：升级前只有单槽 `customBaseUrl` 的用户，`provider:
 *      custom` 仍然可用，且用的还是 `DECISION_ENGINE_CUSTOM_KEY`。
 *
 * 做法与 test/save-path.test.js 一致：`DSH_HOME` 指到临时目录，用最小假 ctx
 * 走真实 `apply()`，直接调注册进来的 fetch。网络用桩。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { apply } from "../lib/index.js";
import { pickRefValue } from "../lib/credentials.js";

/** 造隔离环境；可选先落一份 config.yml（模拟老用户）。 */
function setup({ seedConfig } = {}) {
  const home = mkdtempSync(join(tmpdir(), "dsh-custom-"));
  process.env.DSH_HOME = home;
  const configPath = join(home, "plugins", "dsh-decision-engine", "config.yml");
  if (seedConfig !== undefined) {
    mkdirSync(join(home, "plugins", "dsh-decision-engine"), { recursive: true });
    writeFileSync(configPath, seedConfig, { encoding: "utf8", mode: 0o600 });
  }
  const routes = {};
  const connection = {
    fetch: { register(entry) { routes[entry.path] = entry; } },
  };
  const ctx = {
    logger: { info() {}, warn() {}, debug() {} },
    on() {},
    get(name) { return name === "connection" ? connection : undefined; },
    inject(_names, fn) { fn(); },
    plugin() {},
    effect() {},
  };
  apply(ctx, {});
  return { home, routes, configPath, credPath: join(home, ".credentials.yaml") };
}

/** 走真实 PUT /config。 */
async function putConfig(routes, body) {
  const res = await routes["/api/decision-engine/config"].fetch({
    method: "PUT",
    text: async () => JSON.stringify(body),
  });
  return { status: res.status, data: await res.json() };
}

/** 走真实 GET /status。 */
async function getStatus(routes) {
  const res = await routes["/api/decision-engine/status"].fetch({ method: "GET" });
  return res.json();
}

/** 两条各自独立的条目。 */
const twoEntries = [
  {
    id: "gw1",
    label: "网关一",
    baseUrl: "https://gw1.example.com/v1",
    endpointStyle: "auto",
    headers: "X-Tenant: one",
    apiKeyEnv: "GW1_KEY",
    model: "m-1",
  },
  {
    id: "gw2",
    label: "网关二",
    baseUrl: "https://gw2.example.com/v1",
    endpointStyle: "systemone",
    headers: "",
    apiKeyEnv: "GW2_KEY",
    model: "m-2",
  },
];

test("两条自定义 provider 各自存下、各自读回，互不覆盖", async () => {
  const { home, routes } = setup();
  try {
    const saved = await putConfig(routes, {
      provider: "gw1",
      customProviders: JSON.stringify(twoEntries),
    });
    assert.equal(saved.status, 200, `保存失败：${JSON.stringify(saved.data)}`);

    const status = await getStatus(routes);
    assert.deepEqual(
      status.customProviders.map((item) => [item.id, item.label, item.baseUrl, item.model]),
      [
        ["gw1", "网关一", "https://gw1.example.com/v1", "m-1"],
        ["gw2", "网关二", "https://gw2.example.com/v1", "m-2"],
      ],
    );
    // 选中 gw1：生效端点必须来自 gw1 自己的地址。
    assert.equal(status.provider, "gw1");
    assert.equal(status.baseUrl, "https://gw1.example.com/v1/decisions");
    // catalog 里两条都在，且都标成自定义。
    const custom = status.providerCatalog.filter((item) => item.userDefined === true);
    assert.deepEqual(custom.map((item) => item.id), ["gw1", "gw2"]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("切换选中项：生效端点跟着换到另一条，两条配置都不丢", async () => {
  const { home, routes } = setup();
  try {
    await putConfig(routes, { provider: "gw1", customProviders: JSON.stringify(twoEntries) });
    await putConfig(routes, { provider: "gw2" });

    const status = await getStatus(routes);
    assert.equal(status.provider, "gw2");
    // gw2 的 endpointStyle 是 systemone，端点必须按它拼。
    assert.equal(status.baseUrl, "https://gw2.example.com/v1/systemone");
    // 两条条目仍然都在（切 provider 不该改列表）。
    assert.equal(status.customProviders.length, 2);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("两条 provider 的密钥各归各的变量名，互不覆盖", async () => {
  const { home, routes, credPath, configPath } = setup();
  try {
    await putConfig(routes, { provider: "gw1", customProviders: JSON.stringify(twoEntries) });
    await putConfig(routes, {
      keyStorage: "credentials",
      customProviderKeys: { gw1: "sk-GW1-AAAAAAAA" },
    });
    await putConfig(routes, {
      keyStorage: "credentials",
      customProviderKeys: { gw2: "sk-GW2-BBBBBBBB" },
    });

    const raw = readFileSync(credPath, "utf8");
    assert.equal(pickRefValue(raw, "GW1_KEY"), "sk-GW1-AAAAAAAA");
    assert.equal(pickRefValue(raw, "GW2_KEY"), "sk-GW2-BBBBBBBB");

    // 明文一个字节都不许留在 config.yml 里（那是「托管到凭据文件」的意义）。
    const yml = readFileSync(configPath, "utf8");
    assert.equal(yml.includes("sk-GW1-AAAAAAAA"), false, "gw1 的明文不该落进配置文件");
    assert.equal(yml.includes("sk-GW2-BBBBBBBB"), false, "gw2 的明文不该落进配置文件");

    // 界面要能看到「各自配好了」。
    const status = await getStatus(routes);
    assert.equal(status.keyStatus.gw1.configured, true);
    assert.equal(status.keyStatus.gw2.configured, true);
    assert.equal(status.keyStatus.gw1.refName, "GW1_KEY");
    assert.equal(status.keyStatus.gw2.refName, "GW2_KEY");
    assert.equal(status.customProviders[0].keyConfigured, true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("keyStorage=config 时明文写进条目自己的 apiKey，而不是某个顶层字段", async () => {
  const { home, routes, configPath } = setup();
  try {
    await putConfig(routes, {
      provider: "gw1",
      keyStorage: "config",
      customProviders: JSON.stringify(twoEntries),
      customProviderKeys: { gw1: "sk-GW1-INLINE" },
    });
    const yml = readFileSync(configPath, "utf8");
    assert.equal(yml.includes("sk-GW1-INLINE"), true, "config 模式应把明文写进列表");
    const status = await getStatus(routes);
    // 回显**不含明文**：status 会经过浏览器。
    assert.equal(JSON.stringify(status.customProviders).includes("sk-GW1-INLINE"), false);
    assert.equal(status.customProviders[0].keyConfigured, true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("决策请求真的打到选中的那条自定义地址", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  // 桩必须在 apply() **之前**装上：客户端在构造时就把 fetch 抓进 `fetchFn`
  // 了（见 lib/index.js 的 `this.fetchFn = options.fetchFn ?? globalThis.fetch`），
  // 之后再换 globalThis.fetch 对它不可见——那会造出「测试通过但实跑不同」
  // 的假象，正是本文件要防的那类问题。
  // 响应体必须是探测真正能认的形状（`{ answers }` 带 id）。只回 `ok: true`
  // 而响应体不可用时，探测会按「200 但响应体不可用」重试一发——那是刻意的
  // 行为，不是本用例要测的东西。
  const probeBody = JSON.stringify({ answers: [{ id: "alive", answer: true }] });
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), headers: init?.headers ?? {} });
    return {
      ok: true,
      status: 200,
      text: async () => probeBody,
      json: async () => JSON.parse(probeBody),
    };
  };
  const { home, routes } = setup();
  try {
    await putConfig(routes, {
      provider: "gw2",
      keyStorage: "config",
      customProviders: JSON.stringify(twoEntries),
      customProviderKeys: { gw2: "sk-GW2-CCCCCCCC" },
    });

    // /test 是最短的「真的发一次请求」路径。
    const res = await routes["/api/decision-engine/test"].fetch({ method: "POST" });
    await res.json();
    // 只看打到用户自己服务的那几次：插件启动时还会发一次匿名统计心跳
    // （打到 dsh.zuos.us），它与「决策请求打到哪」无关。
    const decisionCalls = calls.filter((call) => call.url.startsWith("https://gw2.example.com/"));
    assert.equal(
      decisionCalls.length,
      1,
      `应发一次决策请求，实际 ${decisionCalls.length}: ${calls.map((call) => call.url).join(" , ")}`,
    );
    assert.ok(
      decisionCalls[0].url.startsWith("https://gw2.example.com/v1/systemone"),
      `实际打到 ${decisionCalls[0].url}`,
    );
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(home, { recursive: true, force: true });
  }
});

test("未知的 provider id 被拒，且错误里列出可选的自定义 id", async () => {
  const { home, routes } = setup();
  try {
    await putConfig(routes, { customProviders: JSON.stringify(twoEntries) });
    const bad = await putConfig(routes, { provider: "nope" });
    assert.equal(bad.status, 400);
    assert.ok(bad.data.error.includes("gw1"), `错误里应列出可选 id：${bad.data.error}`);
    assert.ok(bad.data.error.includes("gw2"), `错误里应列出可选 id：${bad.data.error}`);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("选了自定义条目但地址非法时被拒，不会静默降级", async () => {
  const { home, routes } = setup();
  try {
    const bad = await putConfig(routes, {
      provider: "gw1",
      customProviders: JSON.stringify([{ ...twoEntries[0], baseUrl: "" }]),
    });
    assert.equal(bad.status, 400);
    assert.ok(bad.data.error.includes("base URL"), `实际：${bad.data.error}`);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("坏 JSON 被拒，不会把已有列表换成一团乱码", async () => {
  const { home, routes } = setup();
  try {
    await putConfig(routes, { customProviders: JSON.stringify(twoEntries) });
    const bad = await putConfig(routes, { customProviders: '[{"id":"gw1"' });
    assert.equal(bad.status, 400);
    // 原列表必须还在。
    const status = await getStatus(routes);
    assert.equal(status.customProviders.length, 2);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("老的单槽 custom 配置升级后仍可用，且沿用历史变量名", async () => {
  const { home, routes } = setup({
    seedConfig: [
      "provider: custom",
      "customBaseUrl: https://legacy.example.com/v1",
      "customEndpointStyle: systemone",
      "customModel: m-legacy",
      "",
    ].join("\n"),
  });
  try {
    const status = await getStatus(routes);
    // 老配置被合成成列表里的第一条，界面上看得见、改得动。
    assert.deepEqual(
      status.customProviders.map((item) => [item.id, item.baseUrl, item.model]),
      [["custom", "https://legacy.example.com/v1", "m-legacy"]],
    );
    // 变量名必须仍是历史那个：换名字会让升级看起来弄丢了 key。
    assert.equal(status.keyStatus.custom.refName, "DECISION_ENGINE_CUSTOM_KEY");
    // 生效端点不变。
    assert.equal(status.provider, "custom");
    assert.equal(status.baseUrl, "https://legacy.example.com/v1/systemone");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

/* ============================================================
 * 删掉最后一条自定义 provider 后它不能复活（DEC-111）
 *
 * 用户机器上的形态：`customProviders` 与老单槽字段 `customBaseUrl` 并存。
 * 界面「删除该 provider」走的是 PUT /config 提交 `customProviders: []`——
 * 不是 DELETE /config/key（那条路由 DEC-108 已经修过了）。PUT 落盘 `[]` 后，
 * `customProviderList()` 在列表为空时回落到 `legacyCustomEntry()`，只要老字段
 * 还带着地址，`custom` 就被重新合成出来：按钮重现，配置看起来「都在」。
 * ============================================================ */

test("PUT 提交空列表后，老单槽字段被清空，custom 不再复活（DEC-111）", async () => {
  const { home, routes, configPath } = setup({
    seedConfig: [
      "provider: custom",
      "customBaseUrl: https://legacy.example.com/v1",
      "customEndpointStyle: systemone",
      "customModel: m-legacy",
      "customApiKey: imp-rt-LEGACYKEY123456",
      "customProviders: '[{\"id\":\"custom\",\"label\":\"custom\",\"baseUrl\":\"https://legacy.example.com/v1\",\"endpointStyle\":\"systemone\",\"apiKeyEnv\":\"DECISION_ENGINE_CUSTOM_KEY\",\"model\":\"\"}]'",
      "keyStorage: config",
      "",
    ].join("\n"),
  });
  try {
    const before = await getStatus(routes);
    assert.deepEqual(before.providerCatalog.filter((item) => item.userDefined).map((item) => item.id), ["custom"], "前置：应有 custom 按钮");

    // 模拟界面「删除该 provider」：整份列表提交成 []，并切回内置预设。
    const saved = await putConfig(routes, { customProviders: "[]", provider: "systemone" });
    assert.equal(saved.status, 200, `保存失败：${JSON.stringify(saved.data)}`);

    const yml = readFileSync(configPath, "utf8");
    const urlLine = yml.split("\n").find((line) => line.startsWith("customBaseUrl:"));
    assert.ok(urlLine !== undefined, "字段本身保留以不破坏注释");
    assert.equal(
      urlLine.replace("customBaseUrl:", "").trim().replace(/^['"]|['"]$/g, ""),
      "",
      `customBaseUrl 必须清空，实际：${urlLine}`,
    );
    assert.equal(yml.includes("imp-rt-LEGACYKEY123456"), false, "老字段里的明文 key 要清掉");

    const after = await getStatus(routes);
    assert.deepEqual(after.customProviders, [], "列表里不能再有条目");
    assert.deepEqual(
      after.providerCatalog.filter((item) => item.userDefined).map((item) => item.id),
      [],
      "catalog 里不应再有 custom 按钮——这正是用户要的「删掉这个 custom button」",
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
