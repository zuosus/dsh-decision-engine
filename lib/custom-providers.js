/**
 * 用户自定义 provider 的列表：解析、校验、归一、解析成 provider。
 *
 * 为什么要单独一个文件：
 *
 * 1. **以前只有一个**。`providers.json` 里的 `custom` 是「用户自己填地址」的
 *    唯一一格，字段固定为 `customBaseUrl` / `customEndpointStyle` /
 *    `customHeaders` / `customApiKeyEnv` / `customModel` / `customApiKey`。
 *    一家服务一格，想接第二家只能改源码——这正是本次要解决的问题。
 * 2. **现在有无限多个**。列表存在 `config.yml` 的一个键里（JSON 数组字符串），
 *    本模块负责「字符串 ↔ 条目数组 ↔ provider 对象」的三段转换。
 * 3. 它必须是**零 I/O、零宿主依赖**的：坏数据不能把插件带崩，而这些转换
 *    只有靠单测才能穷举（`test/custom-providers.test.js`）。
 *
 * 三条贯穿全文件的原则：
 *
 *   - **坏数据不抛错**。`customProviders` 是用户手写的 JSON，截断、非法 id、
 *     地址写错都会发生。解析失败给空列表 + 原因，单条坏掉给 `valid: false`
 *     + 原因，都留在列表里——丢弃等于「用户看不到它、也没地方改好它」。
 *   - **老配置逐字不变**。升级前只有单槽 `custom*` 字段；列表为空时把它们
 *     在**内存里**合成一条 id = `custom` 的条目，行为与改动前一致，且不写盘。
 *   - **条目之间互不串台**。每个条目的地址、密钥、模型只属于它自己。
 *
 * @module dsh-decision-engine/custom-providers
 */

import { endpointPlanOf, parseCustomHeaders, validateBaseUrl } from "./provider-endpoint.js";
import { ENDPOINT_STYLES } from "./provider-presets.js";
import { normalizeMaxQuestions } from "./question-batching.js";

/**
 * 自定义 provider 的 id 规则。
 *
 * 与内置预设同一套（`providers.json` 的校验）：小写字母 / 数字 / 连字符。
 * 为什么不放宽到任意字符串：id 会进 `config.yml` 的 JSON、进统计的
 * `provider` 列、进界面的按钮 key，一个带空格或大写的 id 在这三处都会出问题。
 */
export const CUSTOM_PROVIDER_ID_RE = /^[a-z0-9][a-z0-9-]*$/;

/**
 * 老的单槽 custom 使用的 id。
 *
 * 它曾经是 `providers.json` 里的一条内置预设；现在那条预设没了，但
 * `provider: custom` 的老配置必须继续解析成「迁移出来的那一条自定义条目」。
 * 这个名字因此有三处含义，全部指向同一个 id：
 *   1. 迁移条目的 id（`legacyCustomEntry`）；
 *   2. `deriveCustomProviderId` 优先分配的名字；
 *   3. `resolveProvider` 里保留的老路径。
 */
export const LEGACY_CUSTOM_ID = "custom";

/**
 * 保留 id：内置预设与服务端下发专用。
 *
 * 延迟计算而不是模块级常量：`providers.js` 会 import 本模块，
 * 模块级互引会在 ESM 里形成 TDZ 陷阱。这里由调用方（`providers.js`）在
 * 自己加载完之后把清单注进来，本模块只保留一个可替换的集合。
 */
let reservedIds = new Set(["server"]);

/**
 * 注入「不可占用的 id」清单（内置预设 + `server`）。
 *
 * 由 `providers.js` 在模块加载完成后调用一次。默认值只有 `server`，
 * 因此本模块即使被单独 import（测试）也不会因为拿不到预设清单而崩。
 *
 * @param ids - 保留 id 数组。
 */
export function setReservedProviderIds(ids) {
  reservedIds = new Set(["server", ...(Array.isArray(ids) ? ids : [])]);
}

/** id → 环境变量名（my-gw → MY_GW_API_KEY），与内置预设的推导规则一致。 */
function defaultKeyEnv(id) {
  return `${String(id).replace(/[^A-Za-z0-9]+/g, "_").toUpperCase()}_API_KEY`;
}

/** 取可选字符串；空白串视为缺省。 */
function optionalText(raw) {
  return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : undefined;
}

/**
 * 把一个原始条目归一成完整形状。
 *
 * **不判断 id 是否重复**（那要看整份列表，见 `parseCustomProviders`），
 * 只做单条自己的校验与缺省填充。
 *
 * @param raw - 原始条目（来自 JSON 或老的单槽字段）。
 * @param options.reserved - 保留 id 集合；缺省用注入的那份。
 * @returns 归一后的条目，带 `valid` 与 `error`。
 */
export function normalizeCustomProvider(raw, options = {}) {
  const source = raw !== null && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const id = typeof source.id === "string" ? source.id.trim() : "";
  const baseUrl = typeof source.baseUrl === "string" ? source.baseUrl.trim() : "";
  const reserved = options.reserved ?? reservedIds;

  const errors = [];
  if (!CUSTOM_PROVIDER_ID_RE.test(id)) {
    errors.push(
      id.length === 0
        ? "缺少 id（小写字母 / 数字 / 连字符）"
        : `id 只能用小写字母、数字与连字符：${id}`,
    );
  } else if (reserved.has(id)) {
    errors.push(`id 与内置 provider 冲突：${id}`);
  }

  const checked = validateBaseUrl(baseUrl);
  if (!checked.ok) errors.push(checked.error);

  // 风格必须是三者之一；非法值回落 auto，避免拼出 `/undefined` 这类路径
  //（与 resolveProvider 对内置预设的处理一致）。
  const style = ENDPOINT_STYLES.includes(source.endpointStyle) ? source.endpointStyle : "auto";
  const apiKeyEnv = optionalText(source.apiKeyEnv) ?? (id.length > 0 ? defaultKeyEnv(id) : "");

  return {
    id,
    label: optionalText(source.label) ?? id,
    baseUrl: checked.ok ? checked.value : baseUrl,
    endpointStyle: style,
    headers: typeof source.headers === "string" ? source.headers.trim() : "",
    apiKeyEnv,
    model: typeof source.model === "string" ? source.model.trim() : "",
    // 只有 keyStorage=config 时才会有明文 key；credentials 模式下由调用方
    // 在落盘前剥离，这里原样带着（内存里要用）。
    apiKey: typeof source.apiKey === "string" ? source.apiKey.trim() : "",
    valid: errors.length === 0,
    error: errors.join("；"),
  };
}

/**
 * 找出**重名**的条目，给界面一句可展示的提醒。
 *
 * 为什么不判非法：名称是给人看的，不是键。真正的身份是 `id`，所以两条叫
 * 同一个名字完全能工作；把它们拒掉反而挡住「先把几条都建出来、之后再逐个
 * 命名」这种最常见的操作顺序。这里只提醒，让人自己有意识地改。
 *
 * 空名字不算重名：缺省会回落到 id（天然唯一），它们本来就能分辨。
 *
 * @param list - 归一后的条目数组。
 * @returns 可展示的原因数组；没有重名时为空数组。
 */
function labelWarningsOf(list) {
  const seen = new Map();
  const out = [];
  for (const item of list) {
    const name = typeof item.label === "string" ? item.label.trim() : "";
    if (name.length === 0) continue;
    const first = seen.get(name);
    if (first === undefined) {
      seen.set(name, item.id);
      continue;
    }
    out.push(`${name}（${first} 与 ${item.id} 同名）`);
  }
  return out;
}

/**
 * 解析 `customProviders` 的原始值。
 *
 * 接受三种形态：JSON 字符串（`config.yml` 里的形态）、数组（已在内存里）、
 * 以及其它任何东西（当作空列表）。**任何输入都不抛错**。
 *
 * @param raw - 配置里的原始值。
 * @param options.reserved - 保留 id 集合（透传给归一）。
 * @returns `{ list, error }`：error 只在整份解析失败时非空。
 */
export function parseCustomProviders(raw, options = {}) {
  if (Array.isArray(raw)) {
    const list = normalizeList(raw, options);
    return { list, error: "", labelWarnings: labelWarningsOf(list) };
  }
  const text = typeof raw === "string" ? raw.trim() : "";
  if (text.length === 0) return { list: [], error: "", labelWarnings: [] };
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    // 固定文案，不回显原文：JSON 原文里可能带着明文 key。
    return { list: [], error: "customProviders 不是合法 JSON", labelWarnings: [] };
  }
  if (!Array.isArray(parsed)) {
    return { list: [], error: "customProviders 必须是 JSON 数组", labelWarnings: [] };
  }
  const list = normalizeList(parsed, options);
  return { list, error: "", labelWarnings: labelWarningsOf(list) };
}

/**
 * 逐条归一，并把「重复 id」判给后来者。
 *
 * 重复必须在这里判而不是单条归一里：`normalizeCustomProvider` 看不到别人。
 * 只保留**第一条**可用，后来者标 `valid: false`——保留下来是为了让用户
 * 在界面上看到它并改掉，直接丢弃会让那份配置凭空消失。
 *
 * @param raw - 原始条目数组。
 * @param options.reserved - 保留 id 集合。
 * @returns 归一后的条目数组。
 */
function normalizeList(raw, options = {}) {
  const seen = new Set();
  return raw.map((item) => {
    const normalized = normalizeCustomProvider(item, options);
    if (!normalized.valid || normalized.id.length === 0) return normalized;
    if (seen.has(normalized.id)) {
      return { ...normalized, valid: false, error: `id 重复：${normalized.id}` };
    }
    seen.add(normalized.id);
    return normalized;
  });
}

/**
 * 老的单槽 custom 的默认密钥变量名。
 *
 * 这个常量以前住在 `providers.json` 的 `custom` 条目里（`apiKeyEnv`）。该条目
 * 已经被「无限多个自定义 provider」取代，但**老用户的 key 还躺在这个名字下**
 *（`~/.dsh/.credentials.yaml` 的 `DECISION_ENGINE_CUSTOM_KEY`，或同名环境变量）。
 * 若让迁移后的条目退回按 id 推导的 `CUSTOM_API_KEY`，升级就会表现为
 * 「我的 key 不见了」——而守卫是 fail-open 的，症状只是「配了没反应」。
 */
const LEGACY_CUSTOM_KEY_ENV = "DECISION_ENGINE_CUSTOM_KEY";

/**
 * 把老的单槽 `custom*` 字段合成一条条目。
 *
 * 只在列表为空、且老地址非空时才合成：老用户升级后 `provider: custom`
 * 必须继续能用，而老字段**不删不写**（配置里可能有明文 key，删错一次就要
 * 用户重填）。用户下一次在界面上保存时，整份列表才真正落进
 * `customProviders`。
 *
 * @param cfg - 当前配置。
 * @returns 归一后的单条目；不需要迁移时返回 undefined。
 */
function legacyCustomEntry(cfg) {
  const source = cfg !== null && typeof cfg === "object" ? cfg : {};
  const baseUrl = typeof source.customBaseUrl === "string" ? source.customBaseUrl.trim() : "";
  if (baseUrl.length === 0) return undefined;
  const keyEnv = typeof source.customApiKeyEnv === "string" ? source.customApiKeyEnv.trim() : "";
  return normalizeCustomProvider({
    id: "custom",
    label: "custom",
    baseUrl,
    endpointStyle: source.customEndpointStyle,
    headers: source.customHeaders,
    // 老配置没填变量名时必须回落到历史默认名（见 LEGACY_CUSTOM_KEY_ENV），
    // 不能按 id 推导成 CUSTOM_API_KEY——那会让升级看起来弄丢了 key。
    apiKeyEnv: keyEnv.length > 0 ? keyEnv : LEGACY_CUSTOM_KEY_ENV,
    model: source.customModel,
    apiKey: source.customApiKey,
  });
}

/**
 * 此刻生效的自定义 provider 清单。
 *
 * 列表非空就用列表（老字段一概不看——用户已经在界面上管理列表了，再把老值
 * 混进来会让「删掉的条目又冒出来」）；列表为空时才看老字段。
 *
 * @param cfg - 当前配置。
 * @returns 归一后的条目数组（可能为空）。
 */
export function customProviderList(cfg) {
  const parsed = parseCustomProviders(cfg?.customProviders);
  if (parsed.list.length > 0) return parsed.list;
  const legacy = legacyCustomEntry(cfg);
  return legacy === undefined ? [] : [legacy];
}

/**
 * 清单里的全部 id（含老配置合成的 `custom`）。
 *
 * 供 `PROVIDER_IDS` 之外的校验使用：`provider` 可以是内置 id **或**这些 id。
 *
 * @param cfg - 当前配置。
 * @returns id 数组（按列表顺序）。
 */
export function customProviderIds(cfg) {
  return customProviderList(cfg).map((item) => item.id);
}

/**
 * 为新条目挑一个空 id。
 *
 * 优先 `custom`（与历史行为同名，老用户看到的名字不变），被占用则
 * `custom-2` / `custom-3`……只避让**真正被占用**的 id：用户把第一条改名后，
 * `custom` 应当又能用。
 *
 * @param taken - 已占用的 id（含内置预设与现有条目）。
 * @returns 可用的 id。
 */
export function deriveCustomProviderId(taken) {
  const used = new Set(Array.isArray(taken) ? taken : []);
  if (!used.has("custom")) return "custom";
  for (let index = 2; index < 1000; index += 1) {
    const candidate = `custom-${index}`;
    if (!used.has(candidate)) return candidate;
  }
  // 1000 条自定义 provider 之后才走到这里；用时间戳保证仍然唯一。
  return `custom-${Date.now()}`;
}

/**
 * 把清单序列化成 `config.yml` 里存的 JSON 字符串。
 *
 * 只写条目字段，不写 `valid` / `error` 这类运行时结论：它们是**算出来的**，
 * 落盘后再读回来会与实际校验结果漂移（用户修好地址后文件里还写着旧的错误）。
 *
 * @param list - 条目数组。
 * @returns JSON 字符串。
 */
export function serializeCustomProviders(list) {
  const rows = (Array.isArray(list) ? list : []).map((item) => ({
    id: item?.id ?? "",
    label: item?.label ?? "",
    baseUrl: item?.baseUrl ?? "",
    endpointStyle: item?.endpointStyle ?? "auto",
    headers: item?.headers ?? "",
    apiKeyEnv: item?.apiKeyEnv ?? "",
    model: item?.model ?? "",
    ...(typeof item?.apiKey === "string" && item.apiKey.length > 0 ? { apiKey: item.apiKey } : {}),
  }));
  return JSON.stringify(rows);
}

/**
 * 把一条自定义条目解析成与内置预设同形状的 provider 对象。
 *
 * 形状必须与 `resolveProvider` 的两个分支完全一致：上层（发送、鉴权、统计、
 * 界面）不认识「自定义」这个身份，只认识这个对象。
 *
 * @param cfg - 当前配置（用来取清单）。
 * @param id - 目标条目 id。
 * @returns provider 对象；条目不存在时 `valid: false` 并给出原因。
 */
export function resolveCustomProvider(cfg, id) {
  const target = String(id ?? "").trim();
  const found = customProviderList(cfg).find((item) => item.id === target);
  const entry = found ?? normalizeCustomProvider({ id: target, baseUrl: "" });
  const checked = validateBaseUrl(entry.baseUrl);
  // checked 不通过时计划退化为空端点/空候选（与内置预设的既有行为一致）。
  const plan = checked.ok ? endpointPlanOf(entry.baseUrl, entry.endpointStyle) : { endpoint: "", candidates: [] };
  const headers = parseCustomHeaders(entry.headers);
  return {
    id: entry.id,
    label: entry.label,
    labelEn: entry.label,
    // 没有预设表条目：与 server 分支一样，`preset` 为 undefined。
    preset: undefined,
    source: "custom",
    /** 本插件自己的标记：界面据此把条目归到「自定义」那一组。 */
    userDefined: true,
    baseUrl: entry.baseUrl,
    endpoint: plan.endpoint,
    candidates: [...plan.candidates],
    endpointStyle: entry.endpointStyle,
    protocol: "systemone",
    // 自定义端点不声明能力：按协议推，只有 systemone 线协议有 think_mode。
    capabilities: { thinkMode: true },
    supportsThinkMode: true,
    // 不声明题目上限（0 = 不限制）：真遇到只收一道题的服务，运行期会从
    // 400 学到上限并重发（QuestionLimitMemory）。
    maxQuestions: normalizeMaxQuestions(0),
    model: entry.model,
    defaultModel: "",
    thinkMode: undefined,
    apiKeyEnv: entry.apiKeyEnv,
    legacyApiKeyEnvs: [],
    explicitKey: entry.apiKey,
    headers,
    valid: entry.valid && checked.ok,
    // 原因的分派规则：
    //
    //   - 老的单槽 id（`custom`）即使列表里没有它，也要给**它自己的**原因
    //     （「base URL 不能为空」）。老配置选了 custom 却没填地址，正确提示
    //     就是缺地址；报「未知的 provider」会把人引向完全错误的方向。
    //   - 其余不存在的 id 才是「未知」。
    //   - 找到了且没问题 → undefined，否则界面会把正常条目显示成红字。
    error:
      found === undefined && target !== LEGACY_CUSTOM_ID
        ? `未知的自定义 provider：${target}`
        : entry.error.length > 0
          ? entry.error
          : undefined,
  };
}

/**
 * 供界面展示的自定义条目回显（**不含明文 key**）。
 *
 * 与 `providerCatalog` 的分工：catalog 回答「有哪些可选」，这里回答
 * 「每个自定义条目此刻填的是什么」。分开是因为界面要**编辑**条目，
 * 而编辑需要完整字段（headers / apiKeyEnv 等），那些字段不属于选择器。
 *
 * @param cfg - 当前配置。
 * @param options.keyStatusOf - `(id) => { configured, hint }`，由调用方注入。
 * @returns 条目回显数组。
 */
export function customProviderViews(cfg, options = {}) {
  const statusOf = typeof options.keyStatusOf === "function" ? options.keyStatusOf : undefined;
  return customProviderList(cfg).map((entry) => {
    const status = statusOf?.(entry.id) ?? undefined;
    return {
      id: entry.id,
      label: entry.label,
      baseUrl: entry.baseUrl,
      endpointStyle: entry.endpointStyle,
      headers: entry.headers,
      apiKeyEnv: entry.apiKeyEnv,
      model: entry.model,
      keyConfigured: status !== undefined ? status.configured === true : entry.apiKey.length > 0,
      keyHint: status !== undefined ? status.hint ?? "" : "",
      valid: entry.valid,
      error: entry.error,
    };
  });
}
