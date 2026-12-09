/**
 * 对多条免费模型通道逐条测速（ping / list models / trial request）。
 *
 * ## 为什么单独成模块
 *
 * 与 `free-candidates.js` 的分工：那个模块回答「有哪些通道、谁该排前面」，
 * 本模块回答「每条通道到底有多快、能不能给出裁决」——它要发网络请求，因此
 * **不能**在裸 Node 下靠断言驱动纯逻辑，只能注入 `fetchImpl` 与 `now()` 来测。
 *
 * 三档探测，由浅入深，**任何一档失败就停止加深**（实现见 `probe-steps.js`）：
 *
 *   1. `ping`   `GET` base URL —— 只证明 DNS/TLS/HTTP 链路通。它不消耗额度，
 *      但也不证明 key 有效（401 也算通）。
 *   2. `models` `GET {origin}/v1/models` —— 证明 key 与 base URL 的搭配是
 *      对的（401/403 会在这里暴露），仍然不打决策端点。
 *   3. `trial`  真的发一道最小决策题，**并读回答案** —— 唯一能证明「这条
 *      通道能给出裁决」的证据。它消耗一次请求额度，因此**只在必要时**做
 *      （见 `probeAll`）；「能给出裁决」的判据是答案形状合格，不是 HTTP 2xx
 *      （DEC-117）。
 *
 * ## 红线
 *
 *   - **绝不抛错**：探测是旁路，任何失败都只是「这条通道慢/不可用」。
 *   - **绝不记录明文 key**：结果对象会进 `/status` 与日志。
 *   - **绝不无限等待**：每条通道、每一档都有独立超时。
 *
 * @module dsh-decision-engine/free-probe
 */

import {
  PROBE_TIMEOUT_MS,
  contextOf,
  failed,
  modelsStep,
  pingStep,
  result,
  trialStep,
} from "./probe-steps.js";

/** 单档超时的公开出口：老调用方从这里取。 */
export { PROBE_TIMEOUT_MS };

/**
 * 默认对几条通道做「真的答一道题」的 trial 探测。
 *
 * 为什么是 3：用户打开配置页时，界面上能看见的「测速」里最有说服力的是
 * trial，但每条都是一次真实决策请求。3 条足够覆盖「主通道 + 两个备选」的
 * 常见情形，又不会让一次打开面板就打出 8 个请求。
 */
export const DEFAULT_TRIAL_BUDGET = 3;

/**
 * 延迟结论的有效期。
 *
 * 5 分钟：够用户在配置页里反复切换而不必每次重测，又短到「服务端刚恢复」
 * 这类变化不会被一份陈旧结果盖住。
 *
 * 注意这**只是延迟**的有效期：trial 的结论另有 30 分钟的寿命（见
 * `lib/trial-cache.js`）。两者混用一个 TTL 曾导致「为了刷新延迟而每 5 分钟
 * 重发一次决策请求」，是 DEC-114 / DEC-117 的主体。
 */
export const PROBE_TTL_MS = 5 * 60 * 1000;

/** 只挑出 `probeCandidate` 认识的注入项，防止调用方的私有参数混进去。 */
function probeOptionsOf(options) {
  const out = {};
  for (const key of ["fetchImpl", "now", "timeoutMs", "headers", "deep"]) {
    if (Object.hasOwn(options, key)) out[key] = options[key];
  }
  return out;
}

/**
 * 探测一条通道，返回 `{ tier, latencyMs, status, error, answer? }`。
 *
 * @param candidate - 一条候选（`baseUrl` / `model` / `endpointStyle` / `key`）。
 * @param options.fetchImpl - 注入的 fetch。
 * @param options.now - 注入的时钟（毫秒），默认 `Date.now`。
 * @param options.timeoutMs - 单档超时。
 * @param options.headers - `(key) => object`：鉴权头构造函数（由调用方注入，
 *   避免本模块自己拼鉴权头而写出第二份线协议）。
 * @param options.deep - 是否继续做 models / trial 两档（false 时只 ping）。
 * @returns 探测结果；**绝不抛错**。
 */
export async function probeCandidate(candidate, options = {}) {
  const ctx = contextOf(candidate, options);
  if (typeof ctx.fetchImpl !== "function") return failed("当前运行环境没有可用的 fetch");
  if (ctx.baseUrl.length === 0 || ctx.key.length === 0) return failed("候选缺少 base URL 或 key");

  // 一档失败就停：每加深一档都要多花一次请求，浅档已经能定性的不往上走。
  const ping = await pingStep(ctx);
  if (!ping.ok) return failed(ping.error, ping.latencyMs);
  if (!ctx.deep) return result("ping", ping.latencyMs, ping.status);

  const models = await modelsStep(ctx);
  // 鉴权被拒是硬结论：换 trial 也只会 401。
  if (models.kind === "auth") return failed(models.error, models.latencyMs);
  // 没有 /v1/models 这个路径（自建网关常如此）只算链路通。
  if (models.kind === "skipped") return result("ping", ping.latencyMs, ping.status, models.error);

  return trialStep(ctx, models);
}

/**
 * 对全部候选测速。
 *
 * 两轮：先全部 ping（便宜、并发），再按 ping 延迟挑最快的 `trialBudget` 条
 * 做深探测。**并发的**：串行探测在 8 条通道 × 8 秒超时下最坏要一分钟，
 * 而这是一次界面打开时的后台动作。
 *
 * @param candidates - `normalizeCandidates()` 的结果。
 * @param options - 同 `probeCandidate`，另有 `trialBudget` 与 `trialIds`。
 * @param options.trialBudget - 这一轮最多对几条通道做深探测。
 * @param options.trialIds - 只对这些 id 做深探测；`undefined` = 不限。
 * @returns `{ [id]: { tier, latencyMs, status, error } }`（**绝不抛错**）。
 */
export async function probeAll(candidates, options = {}) {
  const list = Array.isArray(candidates) ? candidates : [];
  if (list.length === 0) return {};
  const opts = probeOptionsOf(options);
  const budget = Number.isInteger(options.trialBudget) && options.trialBudget >= 0
    ? options.trialBudget
    : DEFAULT_TRIAL_BUDGET;
  // 只对「点名要测」的通道做深探测（DEC-114）：结论没过期的通道这一轮只 ping。
  // `undefined` 表示不限（老调用方的行为逐字不变）。
  const allowed = options.trialIds === undefined
    ? undefined
    : new Set(Array.isArray(options.trialIds) ? options.trialIds : []);
  // 第一轮：只 ping，全部并发。
  const shallow = await Promise.all(
    list.map((item) => probeCandidate(item, { ...opts, deep: false })),
  );
  const results = {};
  list.forEach((item, index) => {
    results[item.id] = shallow[index];
  });
  // 第二轮：只给 ping 得最快的前 N 条做深探测。
  const shortlist = list
    .map((item, index) => ({ item, probe: shallow[index], index }))
    .filter((entry) => entry.probe.tier !== "failed" && (allowed === undefined || allowed.has(entry.item.id)))
    .sort((a, b) => (a.probe.latencyMs ?? Number.POSITIVE_INFINITY) - (b.probe.latencyMs ?? Number.POSITIVE_INFINITY))
    .slice(0, budget);
  await Promise.all(
    shortlist.map(async ({ item }) => {
      const deep = await probeCandidate(item, { ...opts, deep: true });
      // 只接受「更深」的结果：深探测偶尔会因超时退化，别用它盖掉一个已经
      // 测通的 ping 结论（那会让界面在两次刷新之间闪一下「失败」）。
      if (deep.tier !== "failed" || results[item.id].tier === "failed") results[item.id] = deep;
    }),
  );
  return results;
}