/**
 * 在真实 DSH 宿主依赖下加载本插件，验证接线与各项契约。
 *
 * 单元测试用的是假 ctx，能覆盖逻辑但覆盖不了「宿主到底给不给这个服务」。
 * 这里用 profile 里真实的 @deepseek-ai/schemastery 加载 lib/index.js，
 * 再造一个尽量照宿主形状的 ctx，逐个确认：
 *
 *   - Config schema 能解析（新加的阈值键都在）
 *   - apply() 不抛、所有监听器都注册上
 *   - 每个决策点的默认模式正确（新点默认 off，不改变现有行为）
 *   - 缺服务时不崩（这是最常见的部署差异）
 *
 * 用法：node scripts/verify-wiring.mjs
 */

import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// providers.js 是零依赖纯模块（请求体构造就住在它里面，数据只读同目录的
// providers.json），直接导入即可：lib/index.js 没有再导出 buildRequestBody，
// 而这里要验的正是它。
import { buildRequestBody } from "../lib/providers.js";

const profileDir = join(homedir(), ".dsh", "profiles", "desktop");
const requireFromProfile = createRequire(join(profileDir, "package.json"));

/** 让 @deepseek-ai/* 从 profile 的 node_modules 解析（宿主的真实依赖）。 */
async function loadPlugin() {
  // schemastery 是 peer 依赖，必须从 profile 解析到真实实现。
  const schemasteryUrl = pathToFileURL(requireFromProfile.resolve("@deepseek-ai/schemastery")).href;
  const schemastery = await import(schemasteryUrl);
  // 把解析结果注入 import.meta.resolve 做不到，改用临时 package.json 方式：
  // 直接在 profile 目录下跑本脚本即可让 Node 走 profile 的解析路径。
  return { schemastery };
}

const failures = [];

function check(name, condition, detail) {
  if (condition) {
    console.log(`✔ ${name}`);
  } else {
    failures.push(`${name}${detail === undefined ? "" : ` — ${detail}`}`);
    console.log(`✖ ${name}${detail === undefined ? "" : ` — ${detail}`}`);
  }
}

/** 照宿主形状造一个 ctx：记录监听器、可注入服务、effect 立即执行。 */
function makeCtx(services = {}) {
  const hooks = new Map();
  const disposers = [];
  return {
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    on(name, listener, options) {
      const list = hooks.get(name) ?? [];
      list.push({ listener, options });
      hooks.set(name, list);
      return () => {};
    },
    effect(body) {
      const result = typeof body === "function" ? body() : body;
      if (typeof result === "function") {
        disposers.push(result);
        return result;
      }
      return () => {};
    },
    get(name) {
      return services[name];
    },
    inject(deps, callback) {
      // 宿主只在依赖可用时调 callback；这里模拟「connection 不可用」，
      // 因为面板 API 不属于决策点主链路，无 connection 也必须能挂。
      if (deps.every((dep) => services[dep] !== undefined)) callback();
      return () => {};
    },
    hooks,
    disposers,
    listeners(name) {
      return (hooks.get(name) ?? []).map((entry) => entry.listener);
    },
  };
}

const { schemastery } = await loadPlugin();
check("从 profile 解析到真实的 @deepseek-ai/schemastery", schemastery !== undefined);

// 用 profile 的解析环境加载插件本体：临时在同目录起一个 loader 太复杂，
// 改为直接把 profile 的 node_modules 加入解析路径 —— 通过 NODE_PATH 不可靠
// （ESM 不读 NODE_PATH），因此用 symlink 到本仓库的 node_modules 是最稳的。
// 这里退一步：先确认 schemastery 能解析，再由调用方保证 node_modules 就位。
const pluginUrl = pathToFileURL(join(process.cwd(), "lib", "index.js")).href;

let plugin;
try {
  plugin = await import(pluginUrl);
  check("加载 lib/index.js", true);
} catch (error) {
  check("加载 lib/index.js", false, error instanceof Error ? error.message : String(error));
  console.log("\n提示：先在仓库里建到 profile 依赖的链接：");
  console.log(`  ln -s ${join(profileDir, "node_modules")} node_modules`);
  process.exit(1);
}

// ---- Config schema -------------------------------------------------------
const schema = plugin.Config;
check("导出 Config schema", schema !== undefined);

const defaults = schema({});
const requiredKeys = [
  "taskTierTiming",
  "taskTierCriticalModels",
  "taskTierCriticalEffort",
  "taskTierRegularModels",
  "taskTierRegularEffort",
  "taskTierToolModels",
  "taskTierToolEffort",
  "delegateConfidenceFloor",
  "compactDistilledFloor",
  "compactVerbatinFloor",
  "turnStopValueFloor",
  "retrievalCoveredFloor",
  "retrievalWouldAddCeiling",
  "skillPickConfidenceFloor",
  "cotProseFloor",
  "cotSameLanguageFloor",
];
for (const key of requiredKeys) {
  check(`Config 含 ${key}`, defaults[key] !== undefined, `实际 ${String(defaults[key])}`);
}

// 每个决策点的配置键都必须在 schema 里。
//
// 这里刻意不写 `?? []`：导出缺失时那会让整轮检查静默跳过、脚本照样报
// 「全部通过」。检查脚本自己静默失败比没有检查更危险，所以缺导出直接判失败。
check("导出 DECISION_POINTS", Array.isArray(plugin.DECISION_POINTS), `实际 ${typeof plugin.DECISION_POINTS}`);
check(
  "决策点数量与实现一致（9 个）",
  Array.isArray(plugin.DECISION_POINTS) && plugin.DECISION_POINTS.length === 9,
  `实际 ${plugin.DECISION_POINTS?.length}`,
);
for (const point of plugin.DECISION_POINTS ?? []) {
  check(`Config 含决策点键 ${point.key}`, defaults[point.key] !== undefined);
  check(`决策点 ${point.id} 标记为已实装`, point.available === true);
}

// ---- 默认行为不变 --------------------------------------------------------
const modes = plugin.effectivePointModes(defaults);
check("authorize 默认跟随旧 mode（observe）", modes.authorize === "observe", `实际 ${modes.authorize}`);
for (const id of ["taskTier", "delegate", "spawnModel", "compact", "turnStop", "retrieval", "skillPick", "cotTranslate"]) {
  check(`${id} 默认 off（升级不改变行为）`, modes[id] === "off", `实际 ${modes[id]}`);
}

// ---- 挂载：缺所有可选服务 ------------------------------------------------
{
  const ctx = makeCtx();
  let threw;
  try {
    plugin.apply(ctx, {});
  } catch (error) {
    threw = error;
  }
  check("缺所有可选服务时 apply 不抛", threw === undefined, threw === undefined ? "" : String(threw));

  const expectedHooks = [
    "tools/pre-execute",
    "agent/pre-step",
    "agent/turn-stopping",
  ];
  for (const hook of expectedHooks) {
    check(`注册了 ${hook}`, ctx.listeners(hook).length > 0, `实际 ${ctx.listeners(hook).length} 个`);
  }
  // tools/pre-execute 应有两个：授权守卫 + 检索/技能
  check(
    "tools/pre-execute 同时挂了授权、检索/技能与子代理阶梯",
    ctx.listeners("tools/pre-execute").length === 3,
    `实际 ${ctx.listeners("tools/pre-execute").length}`,
  );
}

// ---- 挂载：带全部可选服务 ------------------------------------------------
{
  const ctx = makeCtx({
    skills: {
      async list() {
        return [];
      },
    },
    translator: {
      async translate() {
        return "";
      },
    },
    tokenMeter: { measure: () => ({ totalTokens: 0, nodes: [] }) },
    toolResultPruner: { pruneSession: () => ({ pruned: [], charsRemoved: 0 }) },
  });
  let threw;
  try {
    plugin.apply(ctx, {});
  } catch (error) {
    threw = error;
  }
  check("带全部服务时 apply 不抛", threw === undefined, threw === undefined ? "" : String(threw));
  check("translator.translate 已被包装", typeof ctx.get("translator").translate === "function");
}

// ---- 子代理模型：配置键 + 工具注册 -------------------------------------
//
// 候选清单来自宿主已有信息，用户不再为本插件配置路由；这里只校验候选上限
// 与工具注册真的接上了。少一个 schema 键 = 用户填了存不下去；工具没注册
// = 模型看不到它，而两者的表现都是静默的。
for (const key of [
  "spawnModelMaxCandidates",
  "spawnModelTools",
  "spawnModelTaskChars",
  "pointSpawnModel",
]) {
  check(`Config 含子代理模型键 ${key}`, Object.hasOwn(defaults, key), `实际 ${String(defaults[key])}`);
}
check(
  "子代理模型默认候选上限为 12",
  defaults.spawnModelMaxCandidates === 12,
  `实际 ${String(defaults.spawnModelMaxCandidates)}`,
);
check(
  "子代理模型默认覆盖 subagent 工具",
  Array.isArray(defaults.spawnModelTools) && defaults.spawnModelTools.includes("subagent"),
  `实际 ${JSON.stringify(defaults.spawnModelTools)}`,
);
// 用户不该再为本插件配置路由：旧阶梯键必须彻底移除，否则配置页残留的
// 输入框会让人以为还要再填一遍。
for (const removed of ["spawnModelLadder", "spawnModelMaxScore", "spawnModelFidelityFloor"]) {
  check(`已移除旧的阶梯配置键 ${removed}`, !Object.hasOwn(defaults, removed));
}

// 带 llm + tools 服务时，三个模型可调用工具必须注册上。
{
  const registered = [];
  const ctx = makeCtx({
    skills: { async list() { return []; } },
    translator: { async translate() { return ""; } },
    tokenMeter: { measure: () => ({ totalTokens: 0, nodes: [] }) },
    toolResultPruner: { pruneSession: () => ({ pruned: [], charsRemoved: 0 }) },
    llm: {
      listProviders: () => [{ id: "p", name: "P" }],
      listModels: async () => [],
      resolveModelInfo: async (provider, model) => ({ provider, model, name: model }),
    },
    tools: {
      register(definition) {
        registered.push(definition);
        return () => {};
      },
    },
  });
  let threw;
  try {
    plugin.apply(ctx, {});
  } catch (error) {
    threw = error;
  }
  check("带 llm / tools 服务时 apply 不抛", threw === undefined, threw === undefined ? "" : String(threw));
  const names = registered.map((definition) => definition.name);
  for (const name of ["list_models", "set_model", "list_presets"]) {
    check(`注册了模型可调用工具 ${name}`, names.includes(name), `实际 ${JSON.stringify(names)}`);
  }
  // 每个工具都必须声明 output.render：宿主的 tools.register 会直接拒绝没有
  // 它的定义，而那种失败发生在 apply 期，表现为整个插件挂不上。
  for (const definition of registered) {
    check(`工具 ${definition.name} 声明了 output.render`, typeof definition.output?.render === "function");
  }
}

// 缺 llm / tools 服务的宿主：不注册工具，但 apply 不能抛。
{
  const ctx = makeCtx({
    skills: { async list() { return []; } },
    translator: { async translate() { return ""; } },
    tokenMeter: { measure: () => ({ totalTokens: 0, nodes: [] }) },
    toolResultPruner: { pruneSession: () => ({ pruned: [], charsRemoved: 0 }) },
  });
  let threw;
  try {
    plugin.apply(ctx, {});
  } catch (error) {
    threw = error;
  }
  check("缺 llm / tools 服务时 apply 仍不抛", threw === undefined, threw === undefined ? "" : String(threw));
}

// ---- 纯函数契约 ----------------------------------------------------------
check("decode 后的端点规范化", plugin.normalizeEndpoint("https://x.dev/v1").endsWith("/decisions"));
check("规范化幂等", plugin.normalizeEndpoint(plugin.normalizeEndpoint("https://x.dev/v1")) === "https://x.dev/v1/decisions");

// ---- provider 接线 -------------------------------------------------------
//
// 这一节校验的是「provider 抽象真的接进了 Config/解析层」，而不只是文件存在：
// 少一个 schema 键，用户在设置页切到 custom 就会得到一次静默失效。
const providerKeys = [
  "provider",
  // 服务端下发开关（DEC-030）：它不在 schema 里，设置页那个开关拨了也没处存。
  "serverProvider",
  // 免费模型兜底：与上面同一个理由——少一个 schema 键，那一行拨了也存不下。
  "backupModel",
  // 手动选中的免费通道（DEC-099）：少一个 schema 键，「固定用某条」存不下，
  // 下次回显又变回「自动」——用户会以为自己的选择没被记住。
  "freeModelCandidate",
  "baseUrl",
  // 自定义 provider 列表（无限多条）与它们各自的密钥：这两个键是
  // 「用户在界面上增删 provider」的唯一落盘通道，少一个就是「改完不生效」。
  "customProviders",
  "customProviderKeys",
  // 老的单槽字段仍保留在 schema 里：老配置与老界面/脚本还在写它们。
  "customBaseUrl",
  "customEndpointStyle",
  "customHeaders",
  "customApiKey",
  "keyStorage",
  // 各 provider 的三格（模型 / 显式 key / 密钥变量名）**由预设表生成**：
  // 少一个 schema 键，用户在设置页改的那一项就会静默不生效。
  ...(plugin.PROVIDER_PRESETS
    ? Object.values(plugin.PROVIDER_PRESETS).flatMap((preset) => [
        preset.modelField,
        preset.keyField,
        preset.keyEnvField,
      ])
    : []),
];
for (const key of providerKeys) {
  check(`Config 含 provider 键 ${key}`, Object.hasOwn(defaults, key), `实际 ${String(defaults[key])}`);
}

check("导出 PROVIDER_IDS", Array.isArray(plugin.PROVIDER_IDS), `实际 ${typeof plugin.PROVIDER_IDS}`);
// 预设表导出缺失要立刻失败：上面的字段清单靠它生成，用 `?? []` 兜底会让
// 整轮字段检查静默跳过——检查脚本自己静默失败比没有检查更危险。
check("导出 PROVIDER_PRESETS", typeof plugin.PROVIDER_PRESETS === "object", `实际 ${typeof plugin.PROVIDER_PRESETS}`);
check(
  "provider 预设齐备（10 家）",
  [
    "systemone",
    "siliconflow",
    "siliconflow-intl",
    "duanyan",
    "perplexity",
    "openrouter",
    "decisionmodels",
    "google-decisions",
    "openai-decisions",
    "tokenhub",
  ].every((id) => (plugin.PROVIDER_IDS ?? []).includes(id)),
  `实际 ${JSON.stringify(plugin.PROVIDER_IDS)}`,
);
check(
  "内置预设里不再有 custom（改由用户自定义列表提供）",
  (plugin.PROVIDER_IDS ?? []).includes("custom") === false,
  `实际 ${JSON.stringify(plugin.PROVIDER_IDS)}`,
);
check(
  "导出 custom-providers 数据层",
  typeof plugin.customProviderList === "function" && typeof plugin.parseCustomProviders === "function",
  `实际 ${typeof plugin.customProviderList} / ${typeof plugin.parseCustomProviders}`,
);
// 自定义列表真的能解析成 provider：这是「无限多个 custom」的核心承诺。
{
  const customList = [
    { id: "gw1", label: "网关一", baseUrl: "https://gw1.example.com/v1", endpointStyle: "auto", headers: "", apiKeyEnv: "GW1_KEY", model: "m-1" },
    { id: "gw2", label: "网关二", baseUrl: "https://gw2.example.com/v1", endpointStyle: "systemone", headers: "", apiKeyEnv: "GW2_KEY", model: "m-2" },
  ];
  const withCustom = { ...defaults, provider: "gw1", customProviders: JSON.stringify(customList) };
  const resolved = plugin.resolveProvider(withCustom);
  check(
    "自定义列表里的 provider 能被解析（两条都独立）",
    resolved.id === "gw1" && resolved.endpoint === "https://gw1.example.com/v1/decisions",
    `实际 ${resolved.id} → ${resolved.endpoint}`,
  );
  const catalogWithCustom = plugin.providerCatalog(plugin.customProviderList(withCustom));
  check(
    "providerCatalog 追加自定义条目且不带配置字段名",
    catalogWithCustom.length === (plugin.PROVIDER_IDS ?? []).length + 2 &&
      catalogWithCustom.filter((item) => item.userDefined === true).length === 2 &&
      catalogWithCustom.filter((item) => item.userDefined === true).every((item) => item.keyField === "" && item.modelField === ""),
    `实际 ${catalogWithCustom.filter((item) => item.userDefined === true).map((item) => `${item.id}:${item.keyField}`).join(", ")}`,
  );
}
check("默认 provider 保持 systemone（升级不改变行为）", defaults.provider === "systemone", `实际 ${defaults.provider}`);

// 用真实 schema 默认值解析一次：内置 provider 必须给出可请求的端点。
const defaultProvider = plugin.resolveProvider(defaults);
check(
  "默认 provider 解析出 systemone 端点",
  defaultProvider.id === "systemone" && defaultProvider.endpoint.endsWith("/systemone"),
  `实际 ${defaultProvider.id} / ${defaultProvider.endpoint}`,
);

const systemOneProvider = plugin.resolveProvider({ ...defaults, provider: "systemone" });
check(
  "systemone 解析出 /v1/systemone",
  systemOneProvider.endpoint.endsWith("/systemone"),
  `实际 ${systemOneProvider.endpoint}`,
);

// 硅基流动两个站点：只认 /systemone，且把 model 列为必填（实测省略或空串
// 都回 400 `Model field is required.`）。因此「留空」必须回落到预设默认，
// 否则「只填一个 API key 就能用」这条承诺落空，守卫还会静默失效。
for (const id of ["siliconflow", "siliconflow-intl"]) {
  const provider = plugin.resolveProvider({ ...defaults, provider: id });
  check(
    `${id} 解析出 /v1/systemone 且留空时带默认模型`,
    provider.endpoint.endsWith("/systemone") && provider.model.length > 0,
    `实际 ${provider.endpoint} / model=${JSON.stringify(provider.model)}`,
  );
  check(
    `${id} 的候选端点仍是「首选 + 404 回退」`,
    Array.isArray(provider.candidates) && provider.candidates.length === 2,
    `实际 ${JSON.stringify(provider.candidates)}`,
  );
}

// 书生·端砚（Intern InkStone）：只认 /systemone、model 必填（实测省略回 400
// `field `model` must be a string`），且 noul 题必须带 criteria（实测缺了回 400）。
// 三条都是实测结论，因此这里逐条钉住：任一条退化，用户看到的都是「静默失效」。
const duanyanProvider = plugin.resolveProvider({ ...defaults, provider: "duanyan" });
check(
  "duanyan 解析出 /v1/systemone 且留空时带默认模型",
  duanyanProvider.endpoint.endsWith("/v1/systemone") && duanyanProvider.model === "intern-decision-4b",
  `实际 ${duanyanProvider.endpoint} / model=${JSON.stringify(duanyanProvider.model)}`,
);
const duanyanBody = buildRequestBody(duanyanProvider, {
  state: {},
  questions: { irreversible: { type: "noul", instructions: "x" } },
});
check(
  "noul 题带 criteria（端砚缺了就 400）",
  typeof duanyanBody.questions?.irreversible?.criteria?.true === "string"
    && typeof duanyanBody.questions?.irreversible?.criteria?.false === "string",
  `实际 ${JSON.stringify(duanyanBody.questions?.irreversible?.criteria)}`,
);

// custom 缺地址时必须判为不可用，而不是给出一个猜出来的地址。
const brokenCustom = plugin.resolveProvider({ ...defaults, provider: "custom", customBaseUrl: "" });
check("custom 缺 base URL 时 valid=false", brokenCustom.valid === false, `实际 ${brokenCustom.valid}`);

// ---- 服务端下发（DEC-030）------------------------------------------------
//
// 这一节校验的是「下发值真的能接管 provider 解析」，而不只是新文件被 import 了。
// 三个要点各一条：接管后的身份（id/label/source）、下发的 model 不被本地设置
// 覆盖、以及 memoryKey 的优先级——最后一条最重要，因为「下发的地址 + 本地的
// key」这种半桌组合必然 401，而守卫是 fail-open 的，症状是「静默没反应」。
const serverResolved = plugin.resolveProvider(defaults, {
  server: { baseUrl: "https://api.example.com/v1", model: "Kev-4B", endpointStyle: "systemone" },
});
check(
  "下发值接管 provider 解析（id=server）",
  serverResolved.id === "server" && serverResolved.source === "server" && serverResolved.valid === true,
  `实际 ${serverResolved.id} / ${serverResolved.source} / ${String(serverResolved.valid)}`,
);
check(
  "下发值拼出 systemone 端点与候选",
  serverResolved.endpoint.endsWith("/systemone") && serverResolved.candidates.length > 0,
  `实际 ${serverResolved.endpoint} / ${serverResolved.candidates.length} 个候选`,
);
check(
  "下发的 model 原样生效（不被本地 model 覆盖）",
  serverResolved.model === "Kev-4B",
  `实际 ${serverResolved.model}`,
);
// 下发模型留空 = 省略 model 字段（服务端回填默认），不是回落到本地某个默认名。
check(
  "下发 model 留空时保持空串（= 不发送 model 字段）",
  plugin.resolveProvider(defaults, { server: { baseUrl: "https://api.example.com/v1", model: "" } }).model === "",
  "空串语义被改写",
);
check(
  "下发 base URL 非法时 valid=false 且带中文原因",
  plugin.resolveProvider(defaults, { server: { baseUrl: "ftp://x.dev", model: "" } }).valid === false
    && typeof plugin.resolveProvider(defaults, { server: { baseUrl: "ftp://x.dev", model: "" } }).error === "string",
  "非法下发地址没有被拒绝",
);
// 不传 server 时必须与旧签名逐字一致（升级不能改变既有行为）。
check(
  "不传 server 时解析结果与旧签名一致",
  JSON.stringify(plugin.resolveProvider(defaults)) === JSON.stringify(plugin.resolveProvider(defaults, {})),
  "带空 options 的结果与不带时不同",
);
// memoryKey 最高优先级：它必须盖过显式 key、凭据文件与环境变量。
const serverProvider = plugin.resolveProvider(defaults, {
  server: { baseUrl: "https://api.example.com/v1", model: "" },
});
const withAllSources = plugin.resolveKeyFor(serverProvider, {
  memoryKey: "sk-from-server",
  credentialReader: () => "sk-from-credentials",
  env: { TYPESAFE_API_KEY: "sk-from-env" },
});
check(
  "memoryKey 优先于凭据文件与环境变量",
  withAllSources === "sk-from-server",
  `实际 ${withAllSources}`,
);
check(
  "memoryKey 为空串时退回既有来源",
  plugin.resolveKeyFor(
    plugin.resolveProvider({ ...defaults, provider: "systemone", systemoneApiKey: "sk-explicit" }),
    { memoryKey: "", credentialReader: () => "sk-from-credentials" },
  ) === "sk-explicit",
  "空 memoryKey 没有退回既有优先级链",
);
// 同一条优先级链在**默认 provider** 上也必须成立：默认值刚从 systemone 换回
// systemone（撤销 DEC-031），而 systemone 的显式 key 字段是另一个名字
//（systemoneApiKey）。漏了这条，「默认 provider 的 key 字段接错」这种回归
// 不会被任何检查抓到。
check(
  "默认 provider（systemone）的显式 key 与空 memoryKey 链路一致",
  plugin.resolveKeyFor(
    plugin.resolveProvider({ ...defaults, systemoneApiKey: "sk-explicit" }),
    { memoryKey: "", credentialReader: () => "sk-from-credentials" },
  ) === "sk-explicit",
  "默认 provider 的 keyField 没有走通既有优先级链",
);

// 落盘前的校验函数必须真的拦住非法输入。
const rejected = plugin.validateProviderPatch({ provider: "custom", customBaseUrl: "ftp://x.dev" }, defaults);
check("非法 custom base URL 被拒绝", rejected.ok === false, JSON.stringify(rejected));
const accepted = plugin.validateProviderPatch(
  { provider: "custom", customBaseUrl: "https://x.dev/v1" },
  defaults,
);
check("合法 custom base URL 通过校验", accepted.ok === true, JSON.stringify(accepted));

// 请求构造：换 provider 后端点里不得残留别的服务商域名。
const customProvider = plugin.resolveProvider({
  ...defaults,
  provider: "custom",
  customBaseUrl: "https://gw.example.com/v1",
});
check(
  "custom 请求构造不残留 systemone 域名",
  !customProvider.endpoint.includes("systemone"),
  `实际 ${customProvider.endpoint}`,
);

// 端点回退：404 时换另一条路径。路径后缀由服务商决定（实测 SiliconFlow
// 的 Kev-4B 只通 /v1/systemone），只拼一条路径必然踩空并静默降级。
check(
  "resolveProvider 给出候选端点（404 时有路可退）",
  Array.isArray(customProvider.candidates) && customProvider.candidates.length === 2,
  `实际 ${JSON.stringify(customProvider.candidates)}`,
);
check(
  "候选端点覆盖 decisions 与 systemone 两条路径",
  customProvider.candidates.some((item) => item.endsWith("/decisions")) &&
    customProvider.candidates.some((item) => item.endsWith("/systemone")),
  `实际 ${JSON.stringify(customProvider.candidates)}`,
);
check(
  "地址已自带端点时只给一个候选（用户的明确决定不被改写）",
  plugin
    .resolveProvider({ ...defaults, provider: "custom", customBaseUrl: "https://gw.example.com/v1/systemone" })
    .candidates.length === 1,
  "实际候选多于一个",
);

console.log("");
if (failures.length === 0) {
  console.log("全部接线检查通过");
  process.exit(0);
}
console.log(`${failures.length} 项失败：`);
for (const failure of failures) console.log(`  - ${failure}`);
process.exit(1);
