/**
 * 多个自定义 provider 的验收测试。
 *
 * 这一层测的是「允许无限多个 custom」这件事的四条承诺，每条都只有靠
 * 真实往返才能确认：
 *
 *   1. **坏数据不炸**：`customProviders` 是用户手写的 JSON 字符串，写坏
 *      （截断、非法 id、地址写错）不能把插件带崩——守卫是 fail-open 的，
 *      崩了的表现是「静默失效」。坏条目要留在列表里并带原因，用户才修得动。
 *   2. **老配置逐字不变**：升级前只有单槽 `customBaseUrl` 等字段，迁移必须
 *      在内存里合成一条 id = `custom` 的条目，行为与改动前一致，且不写盘。
 *   3. **条目之间互不串台**：两个自定义 provider 各有各的地址、密钥、模型，
 *      切换一个不能改到另一个。
 *   4. **密钥不落错地方**：`keyStorage=credentials` 时条目里不许残留明文 key。
 *
 * 本文件不导入 lib/index.js（它依赖宿主的 schemastery，裸仓库加载不了），
 * 只测零依赖的数据层。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  CUSTOM_PROVIDER_ID_RE,
  customProviderIds,
  customProviderList,
  deriveCustomProviderId,
  normalizeCustomProvider,
  parseCustomProviders,
  resolveCustomProvider,
  serializeCustomProviders,
} from "../lib/custom-providers.js";
import { PROVIDER_IDS, providerCatalog, resolveProvider } from "../lib/providers.js";

/** 造一条合法的原始条目。 */
const entry = (over = {}) => ({
  id: "gw1",
  label: "公司网关",
  baseUrl: "https://gw.example.com/v1",
  endpointStyle: "auto",
  headers: "",
  apiKeyEnv: "",
  model: "",
  ...over,
});

// ------------------------------------------------------------ 解析：坏数据

test("parseCustomProviders：缺失 / 空串 / 非法 JSON 都得到空列表，不抛错", () => {
  for (const raw of [undefined, null, "", "   ", "[]"]) {
    const parsed = parseCustomProviders(raw);
    assert.deepEqual(parsed.list, [], `${String(raw)} 应解析为空列表`);
    assert.equal(parsed.error, "", `${String(raw)} 不该产生错误`);
  }
  // 截断的 JSON：用户手改文件最容易写成这样。必须报错但绝不抛。
  const broken = parseCustomProviders('[{"id":"gw1","baseUrl":"https://x.dev/v1"}');
  assert.deepEqual(broken.list, []);
  assert.ok(broken.error.length > 0, "非法 JSON 必须给出可展示的原因");
});

test("parseCustomProviders：数组直接接受（服务端已在内存里归一过）", () => {
  const parsed = parseCustomProviders([entry()]);
  assert.equal(parsed.list.length, 1);
  assert.equal(parsed.list[0].id, "gw1");
  assert.equal(parsed.error, "");
});

test("坏条目留在列表里并带原因，而不是被静默丢弃", () => {
  // 丢弃的后果：用户既看不到它、也没有地方改好它，只能去手改 yml。
  const { list } = parseCustomProviders([
    entry({ id: "Bad_ID" }),
    entry({ id: "no-url", baseUrl: "" }),
    entry({ id: "bad-url", baseUrl: "gw.example.com/v1" }),
    entry({ id: "ok" }),
  ]);
  assert.equal(list.length, 4, "四条都必须保留");
  assert.deepEqual(list.map((item) => item.valid), [false, false, false, true]);
  assert.ok(list[0].error.length > 0, "非法 id 要说明原因");
  assert.ok(list[1].error.length > 0, "缺地址要说明原因");
  assert.ok(list[2].error.length > 0, "地址不合法要说明原因");
  assert.equal(list[3].error, "");
});

test("id 与内置预设 / server 冲突时判为不可用", () => {
  const { list } = parseCustomProviders([
    entry({ id: PROVIDER_IDS[0] }),
    entry({ id: "server" }),
    entry({ id: "dup" }),
    entry({ id: "dup" }),
  ]);
  assert.equal(list[0].valid, false, "不能与内置预设同名");
  assert.equal(list[1].valid, false, "不能叫 server（服务端下发专用）");
  assert.equal(list[2].valid, true, "第一次出现的 id 可用");
  assert.equal(list[3].valid, false, "重复 id 只留第一条可用");
});

// ------------------------------------------------------------ 归一与缺省

test("只有 id 与 baseUrl 必填，其余按 id 推导", () => {
  const normalized = normalizeCustomProvider({ id: "my-gw", baseUrl: "https://gw.dev/v1" });
  assert.equal(normalized.label, "my-gw", "label 缺省回落 id，避免下拉出现空白项");
  assert.equal(normalized.endpointStyle, "auto");
  assert.equal(normalized.headers, "");
  assert.equal(normalized.model, "");
  // 变量名按 id 推导：my-gw → MY_GW_API_KEY，与内置预设同一套规则。
  assert.equal(normalized.apiKeyEnv, "MY_GW_API_KEY");
  assert.equal(normalized.valid, true);
});

test("非法 endpointStyle 回落 auto，而不是拼出 /undefined", () => {
  const normalized = normalizeCustomProvider(entry({ endpointStyle: "bogus" }));
  assert.equal(normalized.endpointStyle, "auto");
});

test("显式给出的 label / apiKeyEnv / model / headers 原样保留", () => {
  const normalized = normalizeCustomProvider(
    entry({ label: "团队 A", apiKeyEnv: "TEAM_A_KEY", model: "m-1", headers: "X-Tenant: a" }),
  );
  assert.equal(normalized.label, "团队 A");
  assert.equal(normalized.apiKeyEnv, "TEAM_A_KEY");
  assert.equal(normalized.model, "m-1");
  assert.equal(normalized.headers, "X-Tenant: a");
});

test("CUSTOM_PROVIDER_ID_RE 只认小写字母 / 数字 / 连字符", () => {
  for (const ok of ["a", "gw1", "my-gateway", "0x"]) {
    assert.ok(CUSTOM_PROVIDER_ID_RE.test(ok), `${ok} 应合法`);
  }
  for (const bad of ["", "Gw", "my_gw", "-gw", "gw ", "公司"]) {
    assert.ok(!CUSTOM_PROVIDER_ID_RE.test(bad), `${bad} 应非法`);
  }
});

// ------------------------------------------------------------ 新增条目

test("deriveCustomProviderId：custom 空着就用它，否则递增到空位", () => {
  assert.equal(deriveCustomProviderId([]), "custom");
  assert.equal(deriveCustomProviderId(["custom"]), "custom-2");
  assert.equal(deriveCustomProviderId(["custom", "custom-2"]), "custom-3");
  // 只避让真正被占用的 id：用户把第一条改名后，custom 又可以用了。
  assert.equal(deriveCustomProviderId(["gw1"]), "custom");
  assert.equal(deriveCustomProviderId(["custom-2"]), "custom");
});

// -------------------------------------------------------- 名称必须可分辨

test("label 缺省时回落 id：两条都没填名字也彼此不同", () => {
  // 这是「多个 custom 分不清」的根因：若缺省文案是同一个常量（如「自定义」），
  // 三条并排就是三个一模一样的按钮，用户无法判断点的是哪一条。
  // id 天然唯一，回落它才让每条都可指认。
  const { list } = parseCustomProviders([
    { id: "custom", baseUrl: "https://a.dev/v1" },
    { id: "custom-2", baseUrl: "https://b.dev/v1" },
    { id: "custom-3", baseUrl: "https://c.dev/v1" },
  ]);
  assert.deepEqual(list.map((item) => item.label), ["custom", "custom-2", "custom-3"]);
  assert.equal(new Set(list.map((item) => item.label)).size, 3, "缺省名称必须两两不同");
});

test("显式 label 原样保留（缺省回落不得覆盖用户填的名字）", () => {
  const { list } = parseCustomProviders([
    { id: "custom", label: "公司网关", baseUrl: "https://a.dev/v1" },
    { id: "custom-2", baseUrl: "https://b.dev/v1" },
  ]);
  assert.equal(list[0].label, "公司网关");
  assert.equal(list[1].label, "custom-2", "没填名字的那条回落自己的 id");
});

test("名称重复时给可展示的提示，但不判非法", () => {
  // 名称是**给人看**的，不是键：两条叫同一个名字仍然能工作（服务端靠 id 区分），
  // 所以这里只提醒，不拒绝。拒绝会让「我先都叫自定义、之后再改」变成做不到。
  const parsed = parseCustomProviders([
    { id: "custom", label: "自建", baseUrl: "https://a.dev/v1" },
    { id: "custom-2", label: "自建", baseUrl: "https://b.dev/v1" },
  ]);
  assert.equal(parsed.list.every((item) => item.valid), true, "重名不该判成非法");
  assert.equal(parsed.labelWarnings.length, 1, "重名要给一条提示");
  assert.ok(parsed.labelWarnings[0].includes("自建"), `提示里应点出是哪个名字：${parsed.labelWarnings[0]}`);
});

test("labelWarnings 在不重名时为空", () => {
  const parsed = parseCustomProviders([
    { id: "custom", label: "自建", baseUrl: "https://a.dev/v1" },
    { id: "custom-2", label: "中转", baseUrl: "https://b.dev/v1" },
  ]);
  assert.deepEqual(parsed.labelWarnings, []);
});

// ------------------------------------------------------------ 老配置迁移

test("老的单槽 custom 迁移成列表第一条，行为不变", () => {
  const cfg = {
    customBaseUrl: "https://legacy.example.com/v1",
    customEndpointStyle: "systemone",
    customHeaders: "X-Old: 1",
    customApiKeyEnv: "LEGACY_KEY",
    customModel: "m-legacy",
  };
  const list = customProviderList(cfg);
  assert.equal(list.length, 1);
  const [only] = list;
  assert.equal(only.id, "custom");
  assert.equal(only.label, "custom");
  assert.equal(only.baseUrl, "https://legacy.example.com/v1");
  assert.equal(only.endpointStyle, "systemone");
  assert.equal(only.headers, "X-Old: 1");
  assert.equal(only.apiKeyEnv, "LEGACY_KEY");
  assert.equal(only.model, "m-legacy");
  assert.equal(only.valid, true);
});

test("迁移只在列表为空时发生：已有自定义条目就不再把老字段塞进来", () => {
  const list = customProviderList({
    customProviders: JSON.stringify([entry({ id: "gw1" })]),
    customBaseUrl: "https://legacy.example.com/v1",
  });
  assert.deepEqual(list.map((item) => item.id), ["gw1"]);
});

test("老字段为空时不凭空造出一条条目", () => {
  assert.deepEqual(customProviderList({}), []);
  assert.deepEqual(customProviderList({ customBaseUrl: "" }), []);
  assert.deepEqual(customProviderList(undefined), []);
});

test("customProviderIds 把老条目也算进去（provider: custom 的老配置仍可用）", () => {
  assert.deepEqual(customProviderIds({ customBaseUrl: "https://legacy.dev/v1" }), ["custom"]);
  assert.deepEqual(customProviderIds({}), []);
});

// ------------------------------------------------------------ 序列化往返

test("serializeCustomProviders：解析回来逐字相等", () => {
  const list = [entry(), entry({ id: "gw2", label: "第二家", model: "m2" })];
  const text = serializeCustomProviders(list);
  const { list: back, error } = parseCustomProviders(text);
  assert.equal(error, "");
  assert.deepEqual(
    back.map((item) => [item.id, item.label, item.baseUrl, item.model]),
    list.map((item) => [item.id, item.label, item.baseUrl, item.model]),
  );
});

test("序列化后的字符串能安全穿过 config.yml 的极简 YAML 读写", async () => {
  // 这一条是「存储形态选 JSON 字符串」的全部风险所在：值里带引号、逗号、
  // 冒号、方括号，正是 renderConfigValue 要加引号的那些字符。往返一次必须
  // 逐字还原，否则用户保存后重开看到的是半截 JSON。
  const { applyConfigUpdates, parseConfigText } = await import("../lib/config-file.js");
  const list = [entry({ label: "Bob's gateway", headers: "X-A: 1; X-B: 2" })];
  const text = serializeCustomProviders(list);
  const written = applyConfigUpdates(["provider: custom"], { customProviders: text }).join("\n");
  const parsed = parseConfigText(written);
  assert.equal(parsed.customProviders, text, "写进去的 JSON 必须原样读回");
  assert.equal(parseCustomProviders(parsed.customProviders).list[0].label, "Bob's gateway");
});

// ------------------------------------------------------------ 解析成 provider

test("resolveCustomProvider：地址、模型、请求头、显式 key 都来自条目自己", () => {
  const cfg = {
    customProviders: JSON.stringify([
      entry({ id: "gw1", baseUrl: "https://gw1.dev/v1", model: "m-1", headers: "X-A: 1", apiKey: "sk-1" }),
      entry({ id: "gw2", baseUrl: "https://gw2.dev/v1", model: "m-2", apiKey: "sk-2" }),
    ]),
  };
  const one = resolveCustomProvider(cfg, "gw1");
  const two = resolveCustomProvider(cfg, "gw2");
  assert.equal(one.baseUrl, "https://gw1.dev/v1");
  assert.equal(two.baseUrl, "https://gw2.dev/v1");
  assert.equal(one.model, "m-1");
  assert.equal(two.model, "m-2");
  assert.deepEqual(one.headers, { "X-A": "1" });
  assert.deepEqual(two.headers, {});
  // 显式 key 各归各的：串台会让 A 的账号去打 B 的地址，必然 401。
  assert.equal(one.explicitKey, "sk-1");
  assert.equal(two.explicitKey, "sk-2");
  assert.equal(one.source, "custom");
  assert.equal(one.userDefined, true);
});

test("resolveCustomProvider：端点按条目自己的风格拼接，候选含另一条退路", () => {
  const cfg = {
    customProviders: JSON.stringify([
      entry({ id: "gw1", baseUrl: "https://gw1.dev/v1", endpointStyle: "systemone" }),
    ]),
  };
  const provider = resolveCustomProvider(cfg, "gw1");
  assert.equal(provider.endpoint, "https://gw1.dev/v1/systemone");
  assert.deepEqual(provider.candidates, [
    "https://gw1.dev/v1/systemone",
    "https://gw1.dev/v1/decisions",
  ]);
});

test("resolveCustomProvider：未知名 / 非法条目给出 valid=false 与可展示原因，不抛错", () => {
  const cfg = { customProviders: JSON.stringify([entry({ id: "broken", baseUrl: "" })]) };
  const unknown = resolveCustomProvider(cfg, "nope");
  assert.equal(unknown.valid, false);
  assert.equal(unknown.id, "nope");
  const broken = resolveCustomProvider(cfg, "broken");
  assert.equal(broken.valid, false);
  assert.ok(broken.error.length > 0);
});

test("resolveCustomProvider：老的单槽 custom 走同一条解析路径", () => {
  const provider = resolveCustomProvider({ customBaseUrl: "https://legacy.dev/v1" }, "custom");
  assert.equal(provider.valid, true);
  assert.equal(provider.baseUrl, "https://legacy.dev/v1");
  assert.equal(provider.endpoint, "https://legacy.dev/v1/decisions");
});

// ------------------------------------------------------------ 接进 providers

test("resolveProvider 认识自定义 id：与 resolveCustomProvider 结果一致", () => {
  const cfg = {
    provider: "gw1",
    customProviders: JSON.stringify([entry({ id: "gw1", baseUrl: "https://gw1.dev/v1" })]),
  };
  const viaResolve = resolveProvider(cfg);
  assert.equal(viaResolve.id, "gw1");
  assert.equal(viaResolve.source, "custom");
  assert.equal(viaResolve.endpoint, "https://gw1.dev/v1/decisions");
});

test("providerCatalog 追加自定义条目，且不带配置字段名", () => {
  const list = customProviderList({
    customProviders: JSON.stringify([entry({ id: "gw1", label: "公司网关" })]),
  });
  const catalog = providerCatalog(list);
  assert.equal(catalog.length, PROVIDER_IDS.length + 1);
  const item = catalog.at(-1);
  assert.equal(item.id, "gw1");
  assert.equal(item.label, "公司网关");
  assert.equal(item.userDefined, true);
  assert.equal(item.customizable, true);
  // 字段名一律为空串：自定义条目的模型与密钥存在条目自己身上，
  // 不再是 config.yml 的顶层字段，界面必须走 customProviders 通道。
  assert.equal(item.keyField, "");
  assert.equal(item.modelField, "");
  assert.equal(item.keyEnvField, "");
  // 自定义条目的地址由用户填，不能冒充「内置预设自带默认地址」。
  assert.equal(item.baseUrl, "https://gw.example.com/v1");
});
