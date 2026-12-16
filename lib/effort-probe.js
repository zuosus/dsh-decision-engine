/**
 * 思考强度探测 —— 能力判定与最小探测请求（DEC-128）。
 *
 * 这是本插件**唯一**会主动出网的模块，因此：
 *   - 所有 HTTP 调用都走注入的 `fetchImpl`，缺省时直接抛错，绝不回落到
 *     `globalThis.fetch`（测试禁网的硬约束）；
 *   - 探测只在用户显式触发时进行（本模块不含任何自动触发逻辑）；
 *   - 请求体是最小合成 prompt（`max_tokens: 1`），不带任何会话内容。
 *
 * ## 两条探测策略
 *
 *   1. **哨兵探测**（优先）：故意发一个非法强度，很多上游会在 400 里回显完整
 *      合法枚举。一次调用换回整张词表，比逐档试省得多。`extractEffortEnum()`
 *      负责把那张表捞出来。
 *   2. **逐档探测**：对词表里的每个强度各发一次最小请求，看它是否真产生推理
 *      token（confirmed）还是被网关静默忽略（accepted-no-op）。
 *
 * ## 能力判定（通用，不认任何具体 provider）
 *
 *   published    宿主 `resolveModelInfo().reasoning.efforts` 非空
 *   declarable   该 provider 在 `llm.listConfigurableProviders()` 里（有可写的
 *                settings 命名空间，探测结果可回流到声明层）
 *   probeable    能拿到 baseURL（`defaultBaseURL` / `baseURLEnv`）与凭据
 *                （`nativeAuth.env` 经 `credentials.resolve`）
 *   inapplicable 三者皆无 —— 这条路由只能跟随默认，探测无意义
 *
 * @module dsh-decision-engine/effort-probe
 */

import { extractEffortEnum } from "./effort-vocabulary.js";

/** 哨兵探测用的非法强度 id（上游必然拒绝，从而回显合法词表）。 */
export const SENTINEL_EFFORT = "__probe_invalid__";

/** 默认单次探测超时（毫秒）。 */
export const DEFAULT_PROBE_TIMEOUT_MS = 15_000;

/** 从响应体里取推理 token 数（兼容两种常见字段位置）。 */
function reasoningTokensOf(body) {
  const usage = body?.usage;
  if (usage === null || typeof usage !== "object") return 0;
  const direct = usage.reasoning_tokens;
  if (Number.isFinite(direct)) return direct;
  const nested = usage.completion_tokens_details?.reasoning_tokens;
  return Number.isFinite(nested) ? nested : 0;
}

/** 从响应体里取错误文本（兼容 error.message 与顶层 message）。 */
function errorTextOf(body) {
  const message = body?.error?.message ?? body?.message;
  return typeof message === "string" ? message : "";
}

/**
 * 判定一次探测响应的证据分级。
 *
 * @param response - `{ status, body }`。
 * @param effort - 本次请求发出的强度 id。
 * @returns `{ grade, reasoningTokens?, enumFromError? }`。
 */
export function classifyProbeResponse(response, effort) {
  const status = Number.isFinite(response?.status) ? response.status : 0;
  const body = response?.body ?? {};
  if (status === 200) {
    const reasoningTokens = reasoningTokensOf(body);
    return reasoningTokens > 0
      ? { grade: "confirmed", reasoningTokens }
      : { grade: "accepted-no-op", reasoningTokens: 0 };
  }
  if (status === 429 || status >= 500) return { grade: "unknown" };
  // 4xx：只有错误确实指向强度字段（或回显了词表）才敢下「拒绝」结论。
  const text = errorTextOf(body);
  const enumFromError = extractEffortEnum(text);
  const mentionsEffort = /reasoning|effort|thinking/i.test(text);
  if (enumFromError.length > 0 || mentionsEffort) {
    return { grade: "rejected", ...(enumFromError.length > 0 ? { enumFromError } : {}) };
  }
  return { grade: "unknown" };
}

/** 拼出 OpenAI 兼容的 chat/completions 地址。 */
function completionsUrl(baseURL) {
  const base = String(baseURL ?? "").replace(/\/+$/, "");
  return `${base}/chat/completions`;
}

/**
 * 对单个强度发一次最小探测请求。
 *
 * @param options - `{ fetchImpl, baseURL, apiKey, model, effort, timeoutMs?, signal? }`。
 * @returns `{ effort, grade, reasoningTokens?, enumFromError? }`。
 */
export async function probeSingleEffort(options) {
  const { fetchImpl, baseURL, apiKey, model, effort, timeoutMs = DEFAULT_PROBE_TIMEOUT_MS } = options ?? {};
  if (typeof fetchImpl !== "function") throw new Error("effort probe requires a fetchImpl");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(completionsUrl(baseURL), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(typeof apiKey === "string" && apiKey.length > 0 ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: "hi" }],
        max_tokens: 1,
        reasoning_effort: effort,
      }),
      signal: controller.signal,
    });
    let body = {};
    try {
      body = await response.json();
    } catch {
      body = {};
    }
    return { effort, ...classifyProbeResponse({ status: response.status, body }, effort) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 探测一条路由的可用强度词表。
 *
 * 顺序：先哨兵（若启用）回收词表，再对词表逐档探测，直到用完 `maxCalls`。
 * `unknown`（限流/超时）不重试——一次就停，把调用次数留给确定的结论。
 *
 * @param options - `{ fetchImpl, baseURL, apiKey, model, effortIds?, sentinel?, maxCalls?, timeoutMs? }`。
 * @returns `{ enumFromError?, probed: [{ effort, grade, ... }], calls }`。
 */
export async function probeRoute(options) {
  const {
    fetchImpl,
    baseURL,
    apiKey,
    model,
    effortIds = [],
    sentinel = false,
    timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  } = options ?? {};
  if (typeof fetchImpl !== "function") throw new Error("effort probe requires a fetchImpl");
  const list = Array.isArray(effortIds) ? effortIds.filter((id) => typeof id === "string" && id.length > 0) : [];
  const maxCalls = Number.isFinite(options?.maxCalls) && options.maxCalls > 0
    ? Math.floor(options.maxCalls)
    : (sentinel ? 1 : 0) + list.length;

  let calls = 0;
  let enumFromError;
  const probed = [];
  const canCall = () => calls < maxCalls;

  if (sentinel && canCall()) {
    calls += 1;
    const result = await probeSingleEffort({ fetchImpl, baseURL, apiKey, model, effort: SENTINEL_EFFORT, timeoutMs });
    if (Array.isArray(result.enumFromError) && result.enumFromError.length > 0) enumFromError = result.enumFromError;
  }

  // 哨兵回显了上游亲口给的词表时，以它为准（含 ladder 之外的拼写，如 `none`）；
  // 没有回显才退回调用方给的候选表。
  const targets = enumFromError !== undefined && enumFromError.length > 0 ? enumFromError : list;
  for (const effort of targets) {
    if (!canCall()) break;
    calls += 1;
    probed.push(await probeSingleEffort({ fetchImpl, baseURL, apiKey, model, effort, timeoutMs }));
  }
  return { ...(enumFromError !== undefined ? { enumFromError } : {}), probed, calls };
}

/**
 * 判定一个 provider 的可写 / 可探测能力（与具体模型无关，可跨模型复用）。
 *
 *   declarable  在 `llm.listConfigurableProviders()` 里且有 settings 命名空间
 *               —— 探测结果可经 `settings.update` 回流到声明层
 *   probeable   能拿到 baseURL（`defaultBaseURL`）与凭据（`nativeAuth.env` 经
 *               `credentials.resolve`），或本就是无鉴权路由
 *
 * @param ctx - 插件上下文。
 * @param provider - provider id。
 * @returns `{ declarable, probeable, baseURL? }`。
 */
export async function classifyProviderCapabilities(ctx, provider) {
  const llm = ctx?.get?.("llm");
  const result = { declarable: false, probeable: false, baseURL: undefined, credentialEnv: undefined };
  if (llm === undefined || llm === null) return result;

  let entry;
  if (typeof llm.listConfigurableProviders === "function") {
    try {
      const providers = llm.listConfigurableProviders() ?? [];
      entry = Array.isArray(providers) ? providers.find((item) => item?.provider === provider) : undefined;
    } catch {
      entry = undefined;
    }
  }
  if (entry !== undefined && typeof entry.settingsNs === "string" && entry.settingsNs.length > 0) {
    result.declarable = true;
  }

  const baseURL = typeof entry?.defaultBaseURL === "string" && entry.defaultBaseURL.length > 0
    ? entry.defaultBaseURL
    : undefined;
  if (baseURL !== undefined) {
    const credentials = ctx?.get?.("credentials");
    const envRefs = Array.isArray(entry?.nativeAuth?.env) ? entry.nativeAuth.env : [];
    if (typeof credentials?.resolve === "function" && envRefs.length > 0) {
      try {
        const resolved = await credentials.resolve(envRefs[0]);
        if (resolved !== undefined && typeof resolved.value === "string" && resolved.value.length > 0) {
          result.probeable = true;
          result.baseURL = baseURL;
          result.credentialEnv = envRefs[0];
        }
      } catch {
        /* 凭据解析失败按不可探测处理 */
      }
    } else if (envRefs.length === 0) {
      // 无鉴权路由：有 baseURL 即可探测。
      result.probeable = true;
      result.baseURL = baseURL;
    }
  }
  return result;
}

/**
 * 判定一条路由的能力（通用，不认任何具体 provider）。
 *
 * @param ctx - 插件上下文（`ctx.get("llm")` / `ctx.get("credentials")`）。
 * @param provider - provider id。
 * @param model - 模型 id。
 * @returns `{ published, declarable, probeable, observable, inapplicable, baseURL? }`。
 */
export async function classifyRouteCapabilities(ctx, provider, model) {
  const llm = ctx?.get?.("llm");
  const providerCaps = await classifyProviderCapabilities(ctx, provider);
  let published = false;
  if (llm !== undefined && llm !== null && typeof llm.resolveModelInfo === "function") {
    try {
      const info = await llm.resolveModelInfo(provider, model);
      const efforts = Array.isArray(info?.reasoning?.efforts) ? info.reasoning.efforts : [];
      published = efforts.length > 0;
    } catch {
      /* 查不到按未公布处理 */
    }
  }
  return {
    published,
    declarable: providerCaps.declarable,
    probeable: providerCaps.probeable,
    observable: llm !== undefined && llm !== null,
    inapplicable: !published && !providerCaps.declarable && !providerCaps.probeable,
    ...(providerCaps.baseURL !== undefined ? { baseURL: providerCaps.baseURL } : {}),
    ...(providerCaps.credentialEnv !== undefined ? { credentialEnv: providerCaps.credentialEnv } : {}),
  };
}
