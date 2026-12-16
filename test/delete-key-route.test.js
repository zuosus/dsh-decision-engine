/**
 * 「删除配置」按钮的服务端验收（DEC-080）。
 *
 * 按钮删的是**当前 provider 的 API Key**，两处存储都要清：
 *   - keyStorage=credentials → ~/.dsh/.credentials.yaml 的 refs 项；
 *   - keyStorage=config      → config.yml 里的显式 key 字段。
 * 其余配置（provider / 模型 / 地址 / 变量名）必须原样保留。
 *
 * 做法与 save-path.test.js 一致：DSH_HOME 指到临时目录，用最小假 ctx 走真实
 * apply()，直接调注册进来的 fetch，再读磁盘断言结果。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { apply } from "../lib/index.js";
import { pickRefValue } from "../lib/credentials.js";
import { installFakeFetch } from "./support/fake-fetch.js";

// 本文件会走到真实 apply()：遥测与服务端配置都是 fail-open 的，不注入假 fetch
// 就会真的出网（后果见 test/support/fake-fetch.js 头部）。进程级安装、文件级生效。
installFakeFetch();

function setup({ config, credentials, env } = {}) {
  const home = mkdtempSync(join(tmpdir(), "dsh-delkey-"));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  if (credentials !== undefined) {
    writeFileSync(join(home, ".credentials.yaml"), credentials, { encoding: "utf8", mode: 0o600 });
  }
  const configDir = join(home, "plugins", "dsh-decision-engine");
  const configPath = join(configDir, "config.yml");
  if (config !== undefined) {
    mkdirSync(configDir, { recursive: true });
    writeFileSync(configPath, config, { encoding: "utf8", mode: 0o600 });
  }
  const savedEnv = {};
  for (const [name, value] of Object.entries(env ?? {})) {
    savedEnv[name] = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  const routes = {};
  const ctx = {
    logger: { info() {}, warn() {}, debug() {} },
    on() {},
    get(name) {
      return name === "connection" ? { fetch: { register(entry) { routes[entry.path] = entry; } } } : undefined;
    },
    inject(_names, fn) { fn(); },
    plugin() {},
    effect() {},
  };
  apply(ctx, {});
  return {
    home,
    routes,
    configPath,
    credPath: join(home, ".credentials.yaml"),
    cleanup() {
      process.env.DSH_HOME = previousHome ?? "";
      for (const [name, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      rmSync(home, { recursive: true, force: true });
    },
  };
}

async function callDeleteKey(routes, body) {
  const route = routes["/api/decision-engine/config/key"];
  assert.ok(route, "应注册 DELETE /api/decision-engine/config/key 路由");
  assert.ok(route.methods.includes("DELETE"), "路由应允许 DELETE 方法");
  const res = await route.fetch({
    method: "DELETE",
    url: "http://localhost/api/decision-engine/config/key",
    text: async () => JSON.stringify(body),
  });
  return { status: res.status, data: await res.json() };
}

test("删除凭据模式下的 key：refs 项消失，其它 provider 的 key 与其它配置保留（DEC-080）", async () => {
  const { routes, credPath, configPath, cleanup } = setup({
    credentials: [
      "version: 1",
      "refs:",
      "  TYPESAFE_API_KEY: sk-TYPESAFE-1234567890",
      "  SILICONFLOW_API_KEY: sk-SILICONFLOW-1234567890",
      "records:",
      "  keep: this",
      "",
    ].join("\n"),
    config: [
      "provider: systemone",
      "model: keep-model",
      "enabled: true",
      "keyStorage: credentials",
      "",
    ].join("\n"),
  });
  try {
    const { status, data } = await callDeleteKey(routes, { provider: "systemone" });
    assert.equal(status, 200, `删除应成功，实际：${JSON.stringify(data)}`);
    const raw = readFileSync(credPath, "utf8");
    assert.equal(pickRefValue(raw, "TYPESAFE_API_KEY"), undefined, "当前 provider 的 key 应被删除");
    assert.equal(
      pickRefValue(raw, "SILICONFLOW_API_KEY"),
      "sk-SILICONFLOW-1234567890",
      "其它 provider 的 key 不能受影响",
    );
    assert.ok(raw.includes("records:"), "refs 以外的段必须原样保留");
    const cfg = readFileSync(configPath, "utf8");
    assert.ok(cfg.includes("model: keep-model"), "模型等其它配置保留");
    assert.equal(data.keyStatus?.systemone?.configured, false, "返回的状态里该 provider 应变成未配置");
    assert.equal(data.keyStatus?.siliconflow?.configured, true, "其它 provider 状态不变");
  } finally {
    cleanup();
  }
});

test("删除配置文件模式下的 key：显式 key 字段消失，其它字段保留（DEC-080）", async () => {
  const { routes, configPath, cleanup } = setup({
    config: [
      "provider: systemone",
      "keyStorage: config",
      "systemoneApiKey: sk-PLAINTEXT-1234567890",
      "systemoneModel: keep-model",
      "enabled: true",
      "",
    ].join("\n"),
  });
  try {
    const { status, data } = await callDeleteKey(routes, { provider: "systemone" });
    assert.equal(status, 200, `删除应成功，实际：${JSON.stringify(data)}`);
    const raw = readFileSync(configPath, "utf8");
    const valueLine = raw.split("\n").find((line) => line.startsWith("systemoneApiKey:"));
    assert.ok(valueLine !== undefined && valueLine.replace("systemoneApiKey:", "").trim() === "", "config.yml 里的明文 key 应被清空（按键保留空行，不破坏注释/其它字段）");
    assert.equal(raw.includes("sk-PLAINTEXT-1234567890"), false, "明文 key 不应残留在文件里");
    assert.ok(raw.includes("systemoneModel: keep-model"), "模型字段保留");
    assert.ok(raw.includes("enabled: true"), "开关保留");
    assert.equal(data.keyStatus?.systemone?.configured, false, "返回状态应显示未配置");
  } finally {
    cleanup();
  }
});

test("删除不存在的 key 是安全的空操作（DEC-080）", async () => {
  const { routes, credPath, cleanup } = setup({
    credentials: "version: 1\nrefs:\n  SILICONFLOW_API_KEY: sk-KEEP-1234567890\n",
  });
  try {
    const before = readFileSync(credPath, "utf8");
    const { status, data } = await callDeleteKey(routes, { provider: "systemone" });
    assert.equal(status, 200, `本来就没有 key，删除也应成功：${JSON.stringify(data)}`);
    assert.equal(readFileSync(credPath, "utf8"), before, "没有 key 时凭据文件不应被改写");
    assert.equal(data.keyStatus?.systemone?.configured, false);
  } finally {
    cleanup();
  }
});

test("拒绝未知 provider，且不碰任何凭据（DEC-080）", async () => {
  const { routes, credPath, cleanup } = setup({
    credentials: "version: 1\nrefs:\n  TYPESAFE_API_KEY: sk-KEEP-1234567890\n",
  });
  try {
    const before = readFileSync(credPath, "utf8");
    const { status, data } = await callDeleteKey(routes, { provider: "not-a-provider" });
    assert.equal(status, 400, "未知 provider 应被拒绝，避免删错 key");
    assert.ok(typeof data.error === "string" && data.error.length > 0, "应返回原因");
    assert.equal(readFileSync(credPath, "utf8"), before, "失败的删除不能碰凭据文件");
  } finally {
    cleanup();
  }
});

test("删除后重新打开 /status 仍显示未配置（状态不是只在本次响应里改了）（DEC-080）", async () => {
  const { routes, credPath, cleanup } = setup({
    credentials: "version: 1\nrefs:\n  TYPESAFE_API_KEY: sk-TYPESAFE-1234567890\n",
  });
  try {
    await callDeleteKey(routes, { provider: "systemone" });
    assert.equal(pickRefValue(readFileSync(credPath, "utf8"), "TYPESAFE_API_KEY"), undefined);
    const res = await routes["/api/decision-engine/status"].fetch({
      method: "GET",
      url: "http://localhost/api/decision-engine/status",
    });
    const data = await res.json();
    assert.equal(data.keyStatus?.systemone?.configured, false, "再次读状态应仍是未配置");
  } finally {
    cleanup();
  }
});

test("keyStorage=config 时删除不会去动凭据文件里同名的 ref（DEC-080）", async () => {
  const { routes, credPath, cleanup } = setup({
    credentials: "version: 1\nrefs:\n  TYPESAFE_API_KEY: sk-CREDENTIALS-1234567890\n",
    config: ["provider: systemone", "keyStorage: config", "systemoneApiKey: sk-CONFIG-1234567890", ""].join("\n"),
  });
  try {
    await callDeleteKey(routes, { provider: "systemone" });
    // 切换存储位置时旧值不清除是既有约定（persistKeys 的规则 2）；删除只针对
    // 当前生效位置，凭据里的旧值保留，用户切回去还能用。
    assert.equal(
      pickRefValue(readFileSync(credPath, "utf8"), "TYPESAFE_API_KEY"),
      "sk-CREDENTIALS-1234567890",
      "删除当前生效位置的 key，不应顺手删掉另一处保存的值",
    );
  } finally {
    cleanup();
  }
});

test("凭据文件不存在时删除 key 不报错（DEC-080）", async () => {
  const { routes, credPath, cleanup } = setup();
  try {
    assert.equal(existsSync(credPath), false, "前置：凭据文件应不存在");
    const { status, data } = await callDeleteKey(routes, { provider: "systemone" });
    assert.equal(status, 200, `没有凭据文件时删除也应安全返回：${JSON.stringify(data)}`);
  } finally {
    cleanup();
  }
});

/* ============================================================
 * 自定义 provider 的「删除配置」= 删整条条目（DEC-108）
 *
 * 用户反馈：custom provider 点「Delete Config」没生效，配置都在，custom 作为
 * provider 还显示着；而且只有 custom 需要「删掉按钮」这件事，预设的删除配置
 * 只删 key、按钮本来也不该消失。
 *
 * 两个根因都在服务端：
 *   1. `DELETE /config/key` 只认 `PROVIDER_PRESETS` 里的内置 id，自定义 id
 *      一律 400「未知的 provider」——按钮点了等于没点。
 *   2. 即使把列表提交成 `[]`，老的单槽字段 `customBaseUrl` 还在，于是
 *      `legacyCustomEntry()` 又把 `custom` 合成回来——条目复活、按钮重现。
 * ============================================================ */

const CUSTOM_LIST = JSON.stringify([
  {
    id: "custom",
    label: "custom",
    baseUrl: "https://api.impossibl.com/v1",
    endpointStyle: "systemone",
    headers: "",
    apiKeyEnv: "CUSTOM_API_KEY",
    model: "",
  },
]);

/** 一份「老字段 + 新列表同时存在」的配置：正是用户机器上的形态。 */
function legacyPlusListConfig() {
  return [
    "enabled: true",
    "provider: custom",
    `customProviders: '${CUSTOM_LIST}'`,
    "customBaseUrl: 'https://api.impossibl.com/v1'",
    "customEndpointStyle: systemone",
    "customApiKeyEnv:",
    "customHeaders:",
    "customModel: convaiinnovations/laya-multilingual",
    "customApiKey: imp-rt-LEGACYKEY123456",
    "keyStorage: config",
    "",
  ].join("\n");
}

async function getStatus(routes) {
  const res = await routes["/api/decision-engine/status"].fetch({
    method: "GET",
    url: "http://localhost/api/decision-engine/status",
  });
  return res.json();
}

test("删除自定义 provider：DELETE /config/key 删掉整条条目，不再是 400（DEC-108）", async () => {
  const { routes, cleanup } = setup({ config: legacyPlusListConfig() });
  try {
    const before = await getStatus(routes);
    assert.equal(before.customProviders.length, 1, "前置：应有一条自定义条目");

    const { status, data } = await callDeleteKey(routes, { provider: "custom" });
    assert.equal(status, 200, `删除自定义 provider 应成功，实际：${JSON.stringify(data)}`);
    assert.deepEqual(data.customProviders, [], "返回状态里该条目应已消失");

    const after = await getStatus(routes);
    assert.deepEqual(after.customProviders, [], "重新读状态条目仍应消失");
    assert.equal(
      after.providerCatalog.some((item) => item.userDefined === true),
      false,
      "catalog 里不应再有自定义按钮——这正是用户要求的「删掉这个 custom button」",
    );
  } finally {
    cleanup();
  }
});

test("删除自定义 provider 必须清掉老的单槽字段，否则条目会复活（DEC-108）", async () => {
  const { routes, configPath, cleanup } = setup({ config: legacyPlusListConfig() });
  try {
    await callDeleteKey(routes, { provider: "custom" });
    const yml = readFileSync(configPath, "utf8");
    // 老字段只要还留着地址，legacyCustomEntry() 就会把 custom 合成回来。
    const urlLine = yml.split("\n").find((line) => line.startsWith("customBaseUrl:"));
    assert.ok(urlLine !== undefined, "字段本身保留（不破坏注释），但值必须被清空");
    assert.equal(
      urlLine.replace("customBaseUrl:", "").trim().replace(/^['"]|['"]$/g, ""),
      "",
      `customBaseUrl 必须清空，实际这一行是：${urlLine}`,
    );
    assert.equal(yml.includes("imp-rt-LEGACYKEY123456"), false, "老字段里的明文 key 也要一并清掉");

    const after = await getStatus(routes);
    assert.deepEqual(after.customProviders, [], "清掉老字段后条目不能再被合成回来");
  } finally {
    cleanup();
  }
});

test("删除自定义 provider 后选中项回落到内置预设，不留悬空 id（DEC-108）", async () => {
  const { routes, configPath, cleanup } = setup({ config: legacyPlusListConfig() });
  try {
    await callDeleteKey(routes, { provider: "custom" });
    const after = await getStatus(routes);
    assert.notEqual(after.provider, "custom", "不能留下指向已删条目的 provider");
    assert.equal(after.providerValid, true, "回落后的预设必须是可用的");
    const yml = readFileSync(configPath, "utf8");
    assert.equal(
      yml.split("\n").some((line) => line.trim() === "provider: custom"),
      false,
      "provider 行不能还是 custom",
    );
  } finally {
    cleanup();
  }
});

test("只删目标条目：同名的另一条自定义 provider 不受影响（DEC-108）", async () => {
  const twoCustom = JSON.stringify([
    { id: "custom", label: "custom", baseUrl: "https://a.example.com/v1", endpointStyle: "auto", apiKeyEnv: "A_KEY" },
    { id: "gw2", label: "网关二", baseUrl: "https://b.example.com/v1", endpointStyle: "auto", apiKeyEnv: "B_KEY" },
  ]);
  const { routes, cleanup } = setup({
    config: ["provider: custom", `customProviders: '${twoCustom}'`, "keyStorage: config", ""].join("\n"),
  });
  try {
    const { status } = await callDeleteKey(routes, { provider: "custom" });
    assert.equal(status, 200);
    const after = await getStatus(routes);
    assert.deepEqual(after.customProviders.map((item) => item.id), ["gw2"], "只删 custom，gw2 必须还在");
  } finally {
    cleanup();
  }
});

test("内置预设的删除配置仍然只删 key，不删 provider 按钮（DEC-108）", async () => {
  const { routes, configPath, cleanup } = setup({
    config: [
      "provider: systemone",
      "keyStorage: config",
      "systemoneApiKey: sk-PLAINTEXT-1234567890",
      "systemoneModel: keep-model",
      "enabled: true",
      "",
    ].join("\n"),
  });
  try {
    const { status } = await callDeleteKey(routes, { provider: "systemone" });
    assert.equal(status, 200);
    const after = await getStatus(routes);
    // 预设按钮必须还在（用户原话：其他 preset provider button 的 delete config 不会删除按钮）。
    assert.ok(
      after.providerCatalog.some((item) => item.id === "systemone"),
      "内置预设按钮不能因为删 key 而消失",
    );
    assert.equal(after.provider, "systemone", "选中项不变");
    assert.equal(after.keyStatus?.systemone?.configured, false, "key 应已删除");
    assert.ok(readFileSync(configPath, "utf8").includes("systemoneModel: keep-model"), "模型等配置保留");
  } finally {
    cleanup();
  }
});
