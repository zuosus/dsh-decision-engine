/**
 * trial 结论的缓存：把「这条通道认不认决策端点」与「这条通道此刻多快」分开。
 *
 * ## 为什么单独成模块
 *
 * 测速结果有两种寿命，混在一个 TTL 里必然出错（DEC-114 踩过）：
 *
 *   - **延迟**是网络事实，几十秒就会变，所以要每 5 分钟重测（`PROBE_TTL_MS`）；
 *   - **能力**是通道的静态属性（地址 / key / 模型没变，它就不会变），重测一次
 *     就是一次真实的决策请求，没有理由跟着延迟的节奏重生。
 *
 * 把能力结论的缓存、失效判据与合并规则收在这里，`free-probe.js` 只负责发请求，
 * 各自都能守住文件预算。
 *
 * ## 两条不变量
 *
 *   1. **失效靠指纹，不靠时间**：id 相同但 key / 地址 / 模型换过，旧结论必须
 *      作废——拿旧结论评价「看起来同名、实际已换目标」的通道，比没有结论更糟。
 *   2. **本轮的直接证据永远压过缓存**：此刻 `failed` 就是不通；本轮已经做过
 *      深探测（`models` / `trial`）就以本轮为准。缓存只在「本轮只 ping 到」时
 *      负责把档位补回去，且**不覆盖本轮的延迟**——否则界面会显示半小时前的
 *      数字，而 `probedAt` 却说刚刚测过。
 *
 * @module dsh-decision-engine/trial-cache
 */

import { tierRank } from "./free-candidates.js";

/**
 * trial 结论的有效期。
 *
 * 30 分钟：长到「一个会话里最多测一两次」，又短到 key 轮换、网关短暂故障这类
 * 变化不会在进程里定格一整天。真正的失效判据是**指纹**，TTL 只兜住
 * 「同一目标的行为变了」这一种情况。
 */
export const TRIAL_TTL_MS = 30 * 60 * 1000;

/** 一个字段的规范化文本：非字符串一律当空串，避免指纹被类型错误弄脏。 */
function text(value) {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * 一条通道的探测指纹。
 *
 * 为什么不是只用 `id`：服务端会在配置刷新时换 key、换地址、换模型，而 id
 * 可能不变。
 *
 * **含明文 key**：只在内存里当对象键用，绝不写日志、绝不进 `/status`
 * （上报走 `candidateSummary`，逐字段挑选，不含它）。
 *
 * @param candidate - 一条候选通道。
 * @returns 指纹字符串。
 */
export function trialFingerprint(candidate) {
  return [text(candidate?.id), text(candidate?.baseUrl), text(candidate?.model), text(candidate?.key)].join("\u0000");
}

/**
 * 这一轮要不要对这条通道做 trial。
 *
 * 三种情况要测：从没测过、结论超过 TTL、指纹对不上（等价于从没测过）。
 *
 * @param candidate - 一条候选通道。
 * @param verdicts - `{ [fingerprint]: { at, tier, ... } }`。
 * @param now - 当前时间（毫秒）。
 * @param ttlMs - 结论有效期。
 * @returns 是否该测。
 */
export function shouldTrial(candidate, verdicts, now, ttlMs = TRIAL_TTL_MS) {
  const cached = verdicts?.[trialFingerprint(candidate)];
  if (cached === undefined) return true;
  const at = Number(cached.at);
  if (!Number.isFinite(at) || at <= 0) return true;
  const ttl = Number(ttlMs) > 0 ? Number(ttlMs) : TRIAL_TTL_MS;
  return now - at >= ttl;
}

/**
 * 把缓存里的 trial 结论并回本轮结果。
 *
 * 只补**档位**，不补延迟：延迟永远用本轮的测量值。这一条是 DEC-114 的更正的
 * 核心——合并之后界面显示的必须是刚测到的数字，档位才是半小时前那次判断。
 *
 * @param probes - 本轮 `probeAll` 的结果。
 * @param candidates - 本轮通道清单（用于算指纹）。
 * @param verdicts - 缓存的结论。
 * @returns 新的结果对象（不修改入参）。
 */
export function mergeTrialVerdicts(probes, candidates, verdicts) {
  const list = Array.isArray(candidates) ? candidates : [];
  const fresh = probes !== null && typeof probes === "object" ? probes : {};
  const cached = verdicts !== null && typeof verdicts === "object" ? verdicts : {};
  const out = {};
  for (const [id, value] of Object.entries(fresh)) out[id] = value;
  for (const item of list) {
    const current = fresh[item?.id];
    if (current === undefined) continue;
    // 此刻不通，以本轮为准。
    if (current.tier === "failed") continue;
    // 本轮已有深探测结论 → 新证据压过缓存。
    if (tierRank(current.tier) >= tierRank("models")) continue;
    const cachedOne = cached[trialFingerprint(item)];
    if (cachedOne === undefined) continue;
    if (tierRank(cachedOne.tier) <= tierRank(current.tier)) continue;
    out[item.id] = { ...current, tier: cachedOne.tier, cachedAt: Number(cachedOne.at) || undefined };
  }
  return out;
}

/**
 * 用本轮结果更新结论表。
 *
 * 只有「真的走到了深探测」的通道才刷新时间戳：没轮到的通道保留旧结论，否则它
 * 下一轮又会被当成「从没测过」，白重测一次。
 *
 * @param probes - 本轮 `probeAll` 的结果。
 * @param candidates - 本轮通道清单。
 * @param trialIds - 本轮被点名做深探测的 id。
 * @param verdicts - 现有结论表。
 * @param now - 本轮的时间戳（毫秒）。
 * @returns 新的结论表。
 */
export function recordVerdicts(probes, candidates, trialIds, verdicts, now) {
  const list = Array.isArray(candidates) ? candidates : [];
  const due = new Set(Array.isArray(trialIds) ? trialIds : []);
  const fresh = probes !== null && typeof probes === "object" ? probes : {};
  const cached = verdicts !== null && typeof verdicts === "object" ? verdicts : {};
  const next = {};
  for (const item of list) {
    const fingerprint = trialFingerprint(item);
    const probe = fresh[item?.id];
    // 深探测给出的是「端点活着但不收这道题」（models）或「真答出来了」（trial），
    // 两者都值得记住，否则失败的通道会每轮被重测一遍。
    const deep = due.has(item?.id) && probe !== undefined && tierRank(probe.tier) >= tierRank("models");
    if (deep) {
      next[fingerprint] = {
        at: now,
        tier: probe.tier,
        status: probe.status,
        error: probe.error ?? "",
        answer: typeof probe.answer === "number" ? probe.answer : undefined,
      };
      continue;
    }
    const previous = cached[fingerprint];
    if (previous !== undefined) next[fingerprint] = previous;
  }
  return next;
}