/**
 * 模型目录（DEC-120）—— 列出宿主 llm 服务当前登记的全部 provider × model
 * 及每个模型公布的思考强度，供「任务档位」页的模型组勾选列表使用。
 *
 * 为什么不在前端拼目录：前端的 /models 走的是**决策端点**的 `/v1/models`
 * （免费模型/本地决策模型那一套），与本插件要让用户挑选来做任务切换的
 * 「宿主聊天模型」完全是两回事。聊天模型的唯一真相在宿主的 `llm` 服务：
 * `listProviders()` → `listModels(provider)` → `resolveModelInfo(provider, model)`。
 * 这里只读这三步并把结果整理成前端好画的数据，不做任何猜测。
 *
 * @module dsh-decision-engine/model-catalog
 */

import { orderEfforts } from "./spawn-model.js";
import { createVisibilityReader } from "./model-visibility.js";
import { vocabularyStatusOf } from "./effort-vocabulary.js";
import { classifyProviderCapabilities } from "./effort-probe.js";

/** 目录缓存时间：模型目录平时很稳定，避免配置页每次重绘都重查一遍宿主。 */
export const CATALOG_TTL_MS = 60_000;

/** 把一条路由格式化成 `provider/model`（与 task-tier.js 的存储格式一致）。 */
export function formatCatalogRoute(provider, model) {
  return `${provider}/${model}`;
}

/** 把思考强度按强弱排序（复用 spawn-model.js 的 orderEfforts；未知 id 保留原顺序）。 */
function sortEfforts(efforts) {
  return orderEfforts(efforts).map((item) => item.id);
}

/**
 * 读取宿主模型目录。
 *
 * @param ctx - 插件上下文（用 `ctx.get("llm")` 取宿主 llm 服务）。
 * @param options - 可选 `{ visibility, vocabulary }`：模型可见性读取器（默认读取
 *   flatmap 配置）与思考强度词汇表存储（DEC-128，用于给每个模型标注强度状态）。
 * @returns `{ available: boolean, providers: [{ id, name }], models: [{ provider, model, name, route, label, efforts, hidden }] }`。
 *   `available` 为 false 表示宿主没有 llm 服务或它没有提供目录方法——此时
 *   `models` 为空数组，UI 会显示「宿主没有可用的模型目录」而不是假装没有模型。
 *   `hidden` 表示该模型在模型选择器（dsh-model-flatmap）中被用户隐藏。
 */
export async function readModelCatalog(ctx, options = {}) {
  const visibility = options.visibility ?? createVisibilityReader();
  const vocabulary = options.vocabulary;
  const llm = ctx?.get?.("llm");
  if (
    llm === undefined
    || llm === null
    || typeof llm.listProviders !== "function"
    || typeof llm.listModels !== "function"
  ) {
    return { available: false, providers: [], models: [], effortOrder: [] };
  }

  let rawProviders;
  try {
    rawProviders = llm.listProviders();
  } catch {
    return { available: false, providers: [], models: [], effortOrder: [] };
  }
  const providers = (Array.isArray(rawProviders) ? rawProviders : [])
    .filter((item) => typeof item?.id === "string" && item.id.length > 0)
    .map((item) => ({ id: item.id, name: typeof item.name === "string" && item.name.length > 0 ? item.name : item.id }));

  const models = [];
  for (const provider of providers) {
    // provider 级能力（可声明 / 可探测）每个 provider 只算一次，供其下所有模型复用。
    const providerCaps = await classifyProviderCapabilities(ctx, provider.id);
    let list;
    try {
      list = await llm.listModels(provider.id);
    } catch {
      continue;
    }
    for (const item of Array.isArray(list) ? list : []) {
      if (typeof item?.id !== "string" || item.id.length === 0) continue;
      let info;
      if (typeof llm.resolveModelInfo === "function") {
        try {
          info = await llm.resolveModelInfo(provider.id, item.id);
        } catch {
          info = undefined;
        }
      }
      const efforts = sortEfforts(info?.reasoning?.efforts);
      const defaultEffort = typeof info?.reasoning?.defaultEffort === "string" && info.reasoning.defaultEffort.length > 0
        ? info.reasoning.defaultEffort
        : undefined;
      const entry = typeof vocabulary?.get === "function" ? vocabulary.get(provider.id, item.id) : undefined;
      const vocabularyNow = typeof vocabulary?.now === "function" ? vocabulary.now() : undefined;
      const declarable = providerCaps.declarable === true;
      const probeable = providerCaps.probeable === true;
      const effortStatus = vocabularyStatusOf({
        publishedEfforts: efforts,
        entry,
        now: vocabularyNow,
        capabilities: { inapplicable: efforts.length === 0 && !declarable && !probeable },
      });
      const name = typeof item.name === "string" && item.name.length > 0 ? item.name : item.id;
      models.push({
        provider: provider.id,
        model: item.id,
        name,
        route: formatCatalogRoute(provider.id, item.id),
        label: `${provider.name} · ${name}`,
        efforts,
        defaultEffort,
        effortStatus,
        declarable,
        probeable,
        hidden: visibility.isHidden(provider.id, item.id) === true,
      });
    }
  }
  // 全部模型公布过的思考强度，按强弱排序：UI 用它给某档的思考强度下拉排顺序，
  // 不必在前端再抄一份 EFFORT_RANK。
  const seenEfforts = new Set();
  const effortObjects = [];
  for (const item of models) {
    for (const id of item.efforts) {
      if (seenEfforts.has(id)) continue;
      seenEfforts.add(id);
      effortObjects.push({ id });
    }
  }
  const effortOrder = orderEfforts(effortObjects).map((item) => item.id);
  return { available: true, providers, models, effortOrder };
}

/**
 * 带 TTL 的模型目录读取器：配置页每次打开/刷新只读一次目录，TTL 内复用结果；
 * 并发请求共享同一次读取，避免同时打多轮宿主调用。
 *
 * @param ctx - 插件上下文。
 * @param options - `{ ttlMs?, now?, visibility?, vocabulary? }`（测试注入时钟/可见性/词汇表存储）。
 * @returns `{ get(force?: boolean): Promise<catalog> }`。
 */
export function createModelCatalogReader(ctx, options = {}) {
  const ttlMs = Number.isFinite(options.ttlMs) && options.ttlMs >= 0 ? options.ttlMs : CATALOG_TTL_MS;
  const now = typeof options.now === "function" ? options.now : () => Date.now();
  let cached = null;
  let cachedAt = 0;
  let inflight = null;

  const get = async (force = false) => {
    const current = now();
    if (!force && cached !== null && current - cachedAt < ttlMs) return cached;
    if (inflight !== null) return inflight;
    inflight = readModelCatalog(ctx, { visibility: options.visibility, vocabulary: options.vocabulary })
      .then((catalog) => {
        cached = catalog;
        cachedAt = now();
        return catalog;
      })
      .finally(() => {
        inflight = null;
      });
    return inflight;
  };

  return { get };
}
