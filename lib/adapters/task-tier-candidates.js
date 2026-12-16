/**
 * 任务档位的**候选收集** —— 适配器的准备层。
 *
 * 从 `adapters/task-tier.js` 拆出来的（文件尺寸预算：加完 DEC-129 的冷却
 * 过滤后那个文件到了 523 行，超过 500 行硬上限）。这里只做「把三档模型组
 * 展开成决策模型真正能选的候选」，不含任何事件订阅或会话副作用，因此可以
 * 单独读懂、单独测。
 *
 * 三层过滤，顺序即语义：
 *
 *   1. **可见性**（DEC-126）：被模型选择器（dsh-model-flatmap）隐藏的路由跳过。
 *   2. **额度耗尽冷却**（DEC-129）：余额耗尽的额度不会自己恢复，24 小时内
 *      挑它只会换来一次注定失败的请求。
 *   3. **宿主校验**：provider 未注册 / `resolveModelInfo` 查不到 → 跳过。
 *
 * 强度由 `pickTierEffort()` 按档推导（DEC-121），不是配置项。
 *
 * @module dsh-decision-engine/adapters/task-tier-candidates
 */

import { orderEfforts } from "../spawn-model.js";
import { pickTierEffort } from "../task-tier.js";

/** 校验缓存有效期：模型目录与 effort 清单在进程内基本不变，避免每步反复解析。 */
export const VALIDITY_TTL_MS = 60_000;

/**
 * 把 `deps.cooldown`（可选）规整成两个必定可用的函数。
 *
 * 额度耗尽冷却（DEC-129）是**可选**依赖：宿主环境或测试桩没提供时，本点
 * 必须像改动前一样工作（全部路由都不冷却）。因此这里给出一对安全默认值，
 * 调用点不必到处判空。
 *
 * @param cooldown - `{ isCoolingDown?, remaining? }` 或 undefined。
 * @returns `{ isCoolingDown(provider, model), remaining(provider, model) }`。
 */
export function cooldownReaderOf(cooldown) {
  const isCoolingDown = typeof cooldown?.isCoolingDown === "function"
    ? (provider, model) => cooldown.isCoolingDown(provider, model) === true
    : () => false;
  const remaining = typeof cooldown?.remaining === "function"
    ? (provider, model) => {
        const value = Number(cooldown.remaining(provider, model));
        return Number.isFinite(value) && value > 0 ? value : 0;
      }
    : () => 0;
  return { isCoolingDown, remaining };
}

/**
 * 每次决策现查宿主能力，并带一个短 TTL 缓存。
 *
 * @param ctx - 插件上下文（用 `ctx.get("llm")` 取宿主 llm 服务）。
 * @returns `(provider, model) => Promise<string[] | undefined>`：路由可用时返回
 *   该模型公布的强度 id（升序），不可用时返回 undefined。
 */
export function createValidityProbe(ctx) {
  const cache = new Map();
  return async (provider, model) => {
    const llm = ctx.get?.("llm");
    if (llm === undefined || typeof llm.listProviders !== "function" || typeof llm.resolveModelInfo !== "function") {
      return undefined;
    }
    const key = `${provider}\u0000${model}`;
    const now = Date.now();
    let entry = cache.get(key);
    if (entry === undefined || now - entry.at > VALIDITY_TTL_MS) {
      let efforts;
      try {
        const providers = llm.listProviders();
        const known = Array.isArray(providers) && providers.some((item) => item?.id === provider);
        if (known) {
          const info = await llm.resolveModelInfo(provider, model);
          if (info !== undefined && info !== null) efforts = orderEfforts(info?.reasoning?.efforts).map((item) => item.id);
        }
      } catch {
        efforts = undefined;
      }
      entry = { at: now, efforts };
      cache.set(key, entry);
    }
    if (entry.efforts === undefined) return undefined;
    return entry.efforts;
  };
}

/**
 * 展开三档模型组 → 通过宿主校验的候选（`{ tier, provider, model, effort? }`）。
 *
 * `effort` 由 `pickTierEffort()` 按档推导（DEC-121），不是配置项：关键档取
 * 最高强度、常规档不传（跟随默认）、工具档优先 off / low。
 *
 * @param probe - `createValidityProbe()` 的返回值。
 * @param groups - `readTaskTierGroups()` 的三档模型组。
 * @param options - `{ isVisible?, cooldown? }`：可见性判定与冷却查询器（都可选）。
 * @returns 候选数组（顺序与配置一致）。
 */
export async function collectCandidates(probe, groups, options = {}) {
  const out = [];
  const isVisible = typeof options.isVisible === "function" ? options.isVisible : () => true;
  const { isCoolingDown } = cooldownReaderOf(options.cooldown);
  for (const group of groups) {
    for (const route of group.routes) {
      if (!isVisible(route.provider, route.model)) continue;
      // 余额耗尽的额度不会自己恢复：24 小时内挑它只会换来一次注定失败的请求。
      if (isCoolingDown(route.provider, route.model)) continue;
      const efforts = await probe(route.provider, route.model);
      if (efforts === undefined) continue;
      const effort = pickTierEffort(group.id, efforts);
      out.push({
        tier: group.id,
        provider: route.provider,
        model: route.model,
        ...(effort === undefined ? {} : { effort }),
      });
    }
  }
  return out;
}
