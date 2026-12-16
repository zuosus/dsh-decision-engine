/**
 * 额度耗尽采集 —— `agent/request-error` 适配器。
 *
 * ## 它做什么
 *
 * 每次模型请求失败时，宿主的 agent loop 会把结构化失败派发到
 * `agent/request-error`（waterfall）。这里判断这次失败是不是「额度耗尽」，
 * 是的话把 `provider/model` 记进冷却表，24 小时内不再让任务档位与子代理
 * 模型选择挑到它。
 *
 * ## 三条硬约束
 *
 * 1. **永远调 `next()`，并原样返回它的结论。** 这是宿主的**重试入口**——
 *    `dsh-llm-retry` 就挂在这条链上。这里只是旁路记账，不参与「要不要重试」
 *    的决定；抢答会让宿主的重试策略静默失效（表现为「重试没了」）。
 * 2. **绝不抛。** 记账失败（磁盘满、序列化炸）只记 telemetry。把「记一笔」
 *    升级成「请求失败」是本末倒置——用户会看到一个与真实原因无关的错误。
 * 3. **model 只能从 `session.requestHeader()` 取。** payload 里只有 provider；
 *    model 是宿主在上一次请求头里落下的那条路由（`spawn.js` 用的是同一路径）。
 *    取不到就不记：宁可漏记一条，也不要把无辜的模型锁 24 小时。
 *
 * ## 为什么不用 `llm/stream` 包装
 *
 * 那一层拿不到 session，也就拿不到 model；而且它包的是每次流式调用，
 * 连决策端点自己的请求都会路过。`agent/request-error` 是宿主的**官方恢复
 * 扩展点**，载荷里已经带了归一化好的 `LlmFailure`，正是为这种用途准备的。
 *
 * @module dsh-decision-engine/adapters/model-cooldown
 */

import { isBalanceExhaustion } from "../model-cooldown.js";

/**
 * 读一条 agent 当前生效的路由。
 *
 * 与 `adapters/spawn.js` 的 `currentRoute()` 同口径：最新一次请求 header 优先。
 * 失败发生在「刚发出、还没落下新 header」的窗口里时，header 仍是上一次的值，
 * 所以 provider 以 payload 为准（它明确说是哪家失败的），model 才用 header。
 *
 * @param agent - 宿主 Agent。
 * @returns `{ provider?, model? }`。
 */
function routeOf(agent) {
  let config;
  try {
    config = agent?.session?.requestHeader?.()?.config;
  } catch {
    config = undefined;
  }
  return {
    provider: typeof config?.provider === "string" ? config.provider : undefined,
    model: typeof config?.model === "string" ? config.model : undefined,
  };
}

/**
 * 挂载额度耗尽采集。
 *
 * @param ctx - cordis 插件上下文。
 * @param deps - `{ store?, telemetry? }`：`store` 是 `createModelCooldownStore()`
 *   的实例；缺省时本适配器只放行、不记账（宿主环境不完整时降级，不报错）。
 */
export function mountModelCooldownCapture(ctx, deps = {}) {
  const store = deps.store;
  const telemetry = deps.telemetry;

  ctx.on(
    "agent/request-error",
    async (payload, next) => {
      try {
        capture(payload, store);
      } catch (error) {
        // 记账是旁路：它的失败绝不能变成请求的失败。
        telemetry?.noteAdapterError?.("modelCooldown", error, ctx);
      }
      return next();
    },
    // prepend：先记账再交给下游。下游可能是「换一条路由重试」，而我们希望
    // 无论下游怎么决定，这次额度耗尽的证据都已经落下。
    { prepend: true },
  );
}

/**
 * 把一次失败记进冷却表（内部实现，异常由调用方吞掉）。
 *
 * @param payload - `agent/request-error` 的载荷。
 * @param store - 冷却存储（可为 undefined）。
 */
function capture(payload, store) {
  if (store === undefined || store === null) return;
  if (typeof store.record !== "function") return;
  const failure = payload?.failure;
  if (!isBalanceExhaustion(failure)) return;

  const route = routeOf(payload?.agent);
  // provider 以 payload 为准：它明确说是哪一家失败的。payload 缺时才退回 header。
  const provider = typeof payload?.provider === "string" && payload.provider.length > 0
    ? payload.provider
    : route.provider;
  const model = route.model;
  // 取不到 model 就不记：锁错模型的代价（一整天用不上一条好路由）远大于漏记。
  if (typeof provider !== "string" || provider.length === 0) return;
  if (typeof model !== "string" || model.length === 0) return;

  store.record({ provider, model, failure });
}
