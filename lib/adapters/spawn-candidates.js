/**
 * 子代理候选的装配与来源（DEC-137 从 adapters/spawn.js 抽出，避免文件越界）。
 *
 * 两种来源：
 *   - 宿主候选：`subagent/model-selection-policy` 的 `allowedModels` → 适配器
 *     枚举 → 仅 lead 当前路由。这是既有行为（默认，也是档位不可用时的回退）。
 *   - 档位候选：任务档位的三档模型组，受宿主授权上限约束。仅在
 *     `spawnModelUseTaskTiers` 打开且确有可用档位候选时启用。
 *
 * 本模块只做候选装配，不含事件订阅与落盘——那两件事留在 `adapters/spawn.js`。
 *
 * @module dsh-decision-engine/adapters/spawn-candidates
 */

import { candidateRoutes, isRoute, sameRoute } from "../spawn-model.js";
import { sessionEventsOf } from "../session-events.js";
import { readTaskTierGroups } from "../task-tier.js";
import { collectCandidates as collectTierCandidatesRaw, createValidityProbe } from "./task-tier-candidates.js";

/**
 * 收集候选路由，**不需要用户为本插件单独配置**。
 *
 * 三级回退，每一级都只用宿主已有的信息：
 *
 *   1. 会话的 `subagent/model-selection-policy`（用户在 DSH 设置里配好的授权路由）；
 *   2. `llm.listProviders()` × `llm.listModels()` 的真实枚举；
 *   3. lead 当前路由（保证「继承」永远是合法选项）。
 *
 * 为什么按这个顺序：第 1 级是**用户明确的授权**——它既表达了「这些路由可以用」，
 * 也隐含了「其余的别碰」。枚举可能包含用户不想让子代理用的路由（例如昂贵的
 * 旗舰模型），所以只有在没有任何授权策略时才退回枚举。
 *
 * @param ctx - 插件上下文（用于 `ctx.get('llm')`）。
 * @param parent - 派生的父 agent。
 * @param current - lead 当前路由。
 * @param cfg - 当前配置。
 * @returns 候选路由数组（可能只含 lead 当前路由）。
 */
export async function collectHostCandidates(ctx, parent, current, cfg, cooldown) {
  // 1) 宿主授权的子代理路由。
  const allowed = policyRoutes(parent.session);
  if (allowed.length > 0) {
    return withCurrent(coolingFiltered(candidateRoutes(allowed, cfg.spawnModelMaxCandidates), cooldown), current);
  }

  // 2) 适配器枚举的真实路由。
  const llm = ctx.get?.("llm");
  if (llm !== undefined && typeof llm.listProviders === "function" && typeof llm.listModels === "function") {
    const enumerated = [];
    try {
      for (const provider of llm.listProviders()) {
        if (typeof provider?.id !== "string" || provider.id.length === 0) continue;
        // 枚举是**尽力而为**：任何一家的失败不该让整份候选清单消失。
        const models = await llm.listModels(provider.id).catch(() => []);
        for (const model of Array.isArray(models) ? models : []) {
          if (typeof model?.id === "string" && model.id.length > 0) {
            enumerated.push({ provider: provider.id, model: model.id });
          }
        }
      }
    } catch {
      /* 枚举失败就退回第 3 级 */
    }
    if (enumerated.length > 0) {
      return withCurrent(coolingFiltered(candidateRoutes(enumerated, cfg.spawnModelMaxCandidates), cooldown), current);
    }
  }

  // 3) 至少给「继承」这一个选项。
  return withCurrent([], current);
}

/**
 * 剔除正在「额度耗尽冷却」中的候选（DEC-129）。
 *
 * 与任务档位同一口径：余额耗尽的模型在 24 小时内挑它只会换来一次注定失败
 * 的请求。**但 lead 当前路由不在此列**——它由 `withCurrent()` 在之后补回，
 * 因为「继承 lead 的模型」必须永远是合法选项，否则模型被迫换到别处。
 *
 * @param routes - 已规整的候选。
 * @param cooldown - `{ isCoolingDown? }` 或 undefined（缺省时不过滤）。
 * @returns 过滤后的候选。
 */
export function coolingFiltered(routes, cooldown) {
  if (typeof cooldown?.isCoolingDown !== "function") return routes;
  return routes.filter((route) => cooldown.isCoolingDown(route.provider, route.model) !== true);
}

/**
 * 确保候选里含 lead 当前路由。
 *
 * 这一条不能省：模型必须始终能选「就用 lead 那个模型」。若候选里没有它，
 * 最合理的答案（继承）反而成了非法选项，模型只能被迫换一个——那是本适配器
 * 最不该做的事。
 *
 * @param routes - 已规整的候选。
 * @param current - lead 当前路由。
 * @returns 含 current 的候选（current 排在最前）。
 */
export function withCurrent(routes, current) {
  if (!isRoute(current)) return routes;
  const rest = routes.filter((route) => !sameRoute(route, current));
  return [{ provider: current.provider, model: current.model }, ...rest];
}

/**
 * 读会话里宿主的子代理路由授权策略。
 *
 * 宿主把这份白名单作为一条 log-only 事件写进会话（`subagent/model-selection-policy`，
 * 不带 `surfaceOp`、不进模型历史）。直接读事件而不是注册同名投影，是因为投影
 * 定义没有公开导出——而事件本身是宿主自己写的、形状稳定。
 *
 * @param session - 父会话。
 * @returns 授权路由数组；没有策略时返回空数组。
 */
export function policyRoutes(session) {
  try {
    const events = sessionEventsOf(session);
    // 从后往前找：策略只在会话早期写入一次，但 resume 后可能有更多。
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index];
      if (event?.type !== "subagent/model-selection-policy") continue;
      const allowed = event.data?.allowedModels;
      if (Array.isArray(allowed)) return allowed.filter(isRoute);
    }
  } catch {
    /* 读不到就当没有策略 */
  }
  return [];
}

/**
 * 档位候选桥接（DEC-137）：把任务档位的三档模型组展开成子代理要选的候选。
 *
 * 复用 `adapters/task-tier-candidates.js` 的 `collectCandidates()`（可见性 / 冷却 /
 * provider 与 model 有效性校验完全同一口径），再叠一层**宿主授权上限**：
 * 父会话存在 `subagent/model-selection-policy` 的 `allowedModels` 时，只保留
 * 已被授权的路由——桥接只提供「额外的一类候选来源」，绝不扩大宿主允许子代理
 * 使用的范围。
 *
 * 返回的候选带 `tier` 与按档推导好的 `effort`（`pickTierEffort` 的结果；
 * 常规档为 undefined，表示跟随模型默认）。
 *
 * @param ctx - 插件上下文。
 * @param parent - 派生的父 agent。
 * @param cfg - 当前配置。
 * @param options - `{ probe?, cooldown?, visibility? }`（probe 可复用；visibility 为 `{ isHidden }`）。
 * @returns 档位候选数组（可能为空：未配置档位、全被授权/可见性/冷却/有效性刷掉）。
 */
export async function collectTierCandidates(ctx, parent, cfg, options = {}) {
  const groups = readTaskTierGroups(cfg);
  if (groups.every((group) => group.routes.length === 0)) return [];
  const probe = options.probe ?? createValidityProbe(ctx);
  const cooldown = options.cooldown;
  const visibility = options.visibility;
  // 与任务档位共用的候选收集：跳过隐藏路由与冷却中的路由，并通过
  // resolveModelInfo 确认 provider/model 有效，同时按档推导 effort。
  const built = await collectTierCandidatesRaw(probe, groups, {
    ...(visibility?.isHidden === undefined ? {} : { isVisible: (provider, model) => !visibility.isHidden(provider, model) }),
    ...(cooldown === undefined ? {} : { cooldown }),
  });
  // 宿主授权上限：策略存在时只保留已授权的 provider/model 组合。
  const allowed = policyRoutes(parent?.session);
  let filtered = built;
  if (allowed.length > 0) {
    const allowedKeys = new Set(allowed.map((route) => `${route.provider}\u0000${route.model}`));
    filtered = built.filter((route) => allowedKeys.has(`${route.provider}\u0000${route.model}`));
  }
  // 上限截断在授权/可见性/冷却过滤之后；档位顺序即 TASK_TIERS 顺序。
  const max = Number.isFinite(cfg?.spawnModelMaxCandidates) && cfg.spawnModelMaxCandidates > 0
    ? Math.floor(cfg.spawnModelMaxCandidates)
    : 12;
  return filtered.slice(0, max);
}

/**
 * 子代理候选的完整装配（DEC-137）：档位优先，失败则回退到原有来源。
 *
 *   - 开关 `spawnModelUseTaskTiers` 打开且有可用档位候选 → 用档位候选
 *     （带 tier / effort），不做 `withCurrent` 去重：同一条路由可能在不同档位
 *     各出现一次（常规档与关键档共用模型，但强度不同），都是合法选项。
 *   - 否则 → 原来的三级回退：宿主授权清单 → 适配器枚举 → 仅继承。
 *
 * @param ctx - 插件上下文。
 * @param parent - 派生的父 agent。
 * @param current - lead 当前路由。
 * @param cfg - 当前配置。
 * @param options - `{ cooldown?, visibility?, probe? }`。
 * @returns `{ routes, source: "tier" | "host" }`。
 */
export async function collectSpawnCandidates(ctx, parent, current, cfg, options = {}) {
  if (cfg?.spawnModelUseTaskTiers === true) {
    const tierRoutes = await collectTierCandidates(ctx, parent, cfg, options);
    // 至少要有「除 lead 当前路由以外」的一个档位选项才有意义；只剩 lead 自己
    // 那条档位候选时，回退到原逻辑（如果原逻辑也只剩 lead 路由，调用方会不问）。
    if (tierRoutes.length > 0 && !(tierRoutes.length === 1 && sameRoute(tierRoutes[0], current))) {
      // 「继承 lead 的模型」必须始终是合法选项：档位组里没有 lead 当前路由时，
      // 把它作为**不带档位标签**的候选补在最前面（不带 tier → 走 depth 协议，
      // 选中它等同继承）。它不占 spawnModelMaxCandidates 的名额。
      const withoutCurrent = tierRoutes.filter((route) => !sameRoute(route, current));
      if (isRoute(current) && withoutCurrent.length === tierRoutes.length) {
        return { routes: [{ provider: current.provider, model: current.model }, ...tierRoutes], source: "tier" };
      }
      return { routes: tierRoutes, source: "tier" };
    }
  }
  return { routes: await collectHostCandidates(ctx, parent, current, cfg, options.cooldown), source: "host" };
}