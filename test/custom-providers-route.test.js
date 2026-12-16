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
import { installFakeFetch } from "./support/fake-fetch.js";

// 本文件会走到真实 apply()：遥测与服务端配置都是 fail-open 的，不注入假 fetch
// 就会真的出网（后果见 test/support/fake-fetch.js 头部）。进程级安装、文件级生效。
installFakeFetch();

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

/* ============================================================
 * 删空列表后老字段不能留下「非法值」（DEC-112）
 *
 * DEC-108/111 清老字段时把 `customEndpointStyle` 写成空串。服务端只接受
 * `auto / decisions / systemone`，于是：
 *   - /status 回显 `customEndpointStyle: ""`；
 *   - 界面每次保存都把这个空串原样提交；
 *   - validateProviderPatch 一律回 400「未知端点风格」；
 *   - 后果：**所有保存都失败**——切 provider 回退到默认、模型列表停在
 *     最初选中的那家（convaiinnovations 的模型串到别的 preset）。
 * ============================================================ */

test("删空列表后 customEndpointStyle 回落成 auto，而不是留下空串（DEC-112）", async () => {
  const { home, routes, configPath } = setup({
    seedConfig: [
      "provider: custom",
      "customBaseUrl: https://legacy.example.com/v1",
      "customEndpointStyle: systemone",
      "customProviders: '[{\"id\":\"custom\",\"label\":\"custom\",\"baseUrl\":\"https://legacy.example.com/v1\",\"endpointStyle\":\"systemone\",\"apiKeyEnv\":\"CUSTOM_API_KEY\",\"model\":\"\"}]'",
      "keyStorage: config",
      "",
    ].join("\n"),
  });
  try {
    // 走 DELETE 单条删除路径（DEC-108 加的）。
    const del = await routes["/api/decision-engine/config/key"].fetch({
      method: "DELETE",
      url: "http://localhost/api/decision-engine/config/key",
      text: async () => JSON.stringify({ provider: "custom" }),
    });
    assert.equal(del.status, 200);

    const yml = readFileSync(configPath, "utf8");
    const styleLine = yml.split("\n").find((line) => line.startsWith("customEndpointStyle:"));
    const styleValue = styleLine.replace("customEndpointStyle:", "").trim();
    assert.equal(
      styleValue,
      "auto",
      `customEndpointStyle 必须是合法值 auto，实际：${JSON.stringify(styleValue)}`,
    );

    const status = await getStatus(routes);
    assert.equal(status.customEndpointStyle, "auto", "/status 回显也必须是合法值");

    // 关键回归：随后切换 provider 的保存不能被空串卡住。
    const saved = await putConfig(routes, {
      provider: "systemone",
      customEndpointStyle: status.customEndpointStyle,
    });
    assert.equal(saved.status, 200, `切换 provider 应成功，实际：${JSON.stringify(saved.data)}`);
    assert.equal((await getStatus(routes)).provider, "systemone");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("PUT 提交空列表后 customEndpointStyle 回落成 auto（DEC-112）", async () => {
  const { home, routes, configPath } = setup({
    seedConfig: [
      "provider: custom",
      "customBaseUrl: https://legacy.example.com/v1",
      "customEndpointStyle: systemone",
      "customProviders: '[{\"id\":\"custom\",\"label\":\"custom\",\"baseUrl\":\"https://legacy.example.com/v1\",\"endpointStyle\":\"systemone\",\"apiKeyEnv\":\"CUSTOM_API_KEY\",\"model\":\"\"}]'",
      "keyStorage: config",
      "",
    ].join("\n"),
  });
  try {
    const saved = await putConfig(routes, { customProviders: "[]", provider: "systemone" });
    assert.equal(saved.status, 200, `保存失败：${JSON.stringify(saved.data)}`);
    // 归一提交：界面接下来会把 /status 的 customEndpointStyle 原样提交。
    const style = saved.data.customEndpointStyle;
    assert.equal(style, "auto", `/status 回显的端点风格必须是合法值，实际：${JSON.stringify(style)}`);
    assert.notEqual(style, "", "空串会让下一次保存 400");

    const next = await putConfig(routes, { provider: "siliconflow", customEndpointStyle: style });
    assert.equal(next.status, 200, `切换 provider 应成功，实际：${JSON.stringify(next.data)}`);
    assert.equal((await getStatus(routes)).provider, "siliconflow");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("历史坏数据（customEndpointStyle 空串）在读取时自动归一，保存不再 400（DEC-112）", async () => {
  // 这正是用户机器上的状态：DEC-108/111 把老字段清成了空串。
  const { home, routes } = setup({
    seedConfig: [
      "provider: impossibl",
      "customBaseUrl:",
      "customEndpointStyle:",
      "customHeaders:",
      "customApiKeyEnv:",
      "customModel:",
      "customApiKey:",
      "customProviders: '[]'",
      "impossiblApiKey: imp-rt-KEY1234567890",
      "keyStorage: config",
      "",
    ].join("\n"),
  });
  try {
    const status = await getStatus(routes);
    assert.equal(
      status.customEndpointStyle,
      "auto",
      `空串必须归一成 auto，实际：${JSON.stringify(status.customEndpointStyle)}`,
    );
    assert.equal(status.legacyCustom.endpointStyle, "auto", "legacyCustom 回显也要归一");

    // 界面把回显值原样提交：这一次必须成功（修复前一律 400）。
    const saved = await putConfig(routes, {
      provider: "siliconflow",
      customEndpointStyle: status.customEndpointStyle,
    });
    assert.equal(saved.status, 200, `切 provider 应成功，实际：${JSON.stringify(saved.data)}`);
    assert.equal((await getStatus(routes)).provider, "siliconflow", "选中的 provider 必须真的落盘");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("切换 provider 后 /models 跟着换（不再停在最初那家）", async () => {
  // 用户原话：「即便我选择了其他 provider，实际使用的还是 Impossibl 的模型」。
  // 根因是保存 400 导致 provider 从未真正切换，/models 一直在解析旧 provider。
  const { home, routes } = setup({
    seedConfig: [
      "provider: impossibl",
      "customEndpointStyle:",
      "customProviders: '[]'",
      "impossiblApiKey: imp-rt-KEY1234567890",
      "siliconflowApiKey: sk-KEY1234567890",
      "keyStorage: config",
      "",
    ].join("\n"),
  });
  const originalFetch = globalThis.fetch;
  const seenHosts = [];
  // 每个 host 只回它自己的模型，用来断言 /models 打的是**新** provider。
  globalThis.fetch = async (url) => {
    const host = String(url).replace(/^https?:\/\//, "").split("/")[0];
    seenHosts.push(host);
    const byHost = {
      "api.impossibl.com": ["convaiinnovations/laya-multilingual", "convaiinnovations/laya"],
      "api.siliconflow.cn": ["Kev-4B", "SemIf"],
    };
    return {
      ok: true,
      status: 200,
      json: async () => ({ data: (byHost[host] ?? []).map((id) => ({ id, supported_endpoint_types: [] })) }),
    };
  };
  try {
    const saved = await putConfig(routes, { provider: "siliconflow", customEndpointStyle: "auto" });
    assert.equal(saved.status, 200, `切 provider 应成功，实际：${JSON.stringify(saved.data)}`);

    const models = await (await routes["/api/decision-engine/models"].fetch({ method: "GET" })).json();
    assert.equal(models.provider, "siliconflow", `/models 应解析到新 provider，实际 ${models.provider}`);
    assert.deepEqual(models.models.map((m) => m.id), ["Kev-4B", "SemIf"], "模型清单应来自新 provider");
    assert.equal(
      models.models.some((m) => m.id.startsWith("convaiinnovations/")),
      false,
      "不应再出现 Impossibl 的模型",
    );
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(home, { recursive: true, force: true });
  }
});
