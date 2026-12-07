/**
 * 对多条免费模型通道逐条测速（ping / list models / trial request）。
 *
 * ## 为什么单独成模块
 *
 * 与 `free-candidates.js` 的分工：那个模块回答「有哪些通道、谁该排前面」，
 * 本模块回答「每条通道到底有多快」——它要发网络请求，因此**不能**在裸 Node
 * 下靠断言驱动纯逻辑，只能注入 `fetchImpl` 与 `now()` 来测。
 *
 * 三档探测，由浅入深，**任何一档成功就停止加深**：
 *
 *   1. `ping`   `HEAD`/`GET` base URL —— 只证明 DNS/TLS/HTTP 链路通。它不
 *      消耗额度，但也不证明 key 有效（401 也算通）。
 *   2. `models` `GET {origin}/v1/models` —— 证明 key 与 base URL 的搭配是
 *      对的（401/403 会在这里暴露），仍然不打决策端点。
 *   3. `trial`  真的发一道最小决策题 —— 唯一能证明「这条通道能给出裁决」
 *      的证据。它消耗一次请求额度，因此**只在必要时**做（见 `probeAll`）。
 *
 * 为什么不能只做 trial：服务端一次可能下发 8 条通道，全做 trial 就是 8 次
 * 真实决策请求，而这只是「打开配置页」的副作用。因此默认策略是「先全部
 * ping，只对 ping 通得最快的几条做 trial」——`trialBudget` 控制这一点。
 *
 * ## 红线
 *
 *   - **绝不抛错**：探测是旁路，任何失败都只是「这条通道慢/不可用」。
 *   - **绝不记录明文 key**：结果对象会进 `/status` 与日志。
 *   - **绝不无限等待**：每条通道、每一档都有独立超时。
 *
 * @module dsh-decision-engine/free-probe
 */

import { buildEndpoint } from "./provider-endpoint.js";
import { tierRank } from "./free-candidates.js";
import { buildDecisionBody } from "./wire-protocol.js";

/** 每条通道单档探测的超时（毫秒）。 */
export const PROBE_TIMEOUT_MS = 8000;

/**
 * 默认对几条通道做「真的答一道题」的 trial 探测。
 *
 * 为什么是 3：用户打开配置页时，界面上能看见的「测速」里最有说服力的是
 * trial，但每条都是一次真实决策请求。3 条足够覆盖「主通道 + 两个备选」的
 * 常见情形，又不会让一次打开面板就打出 8 个请求。
 */
export const DEFAULT_TRIAL_BUDGET = 3;

/**
 * 探测结果**不落盘**，只在内存里活这么久。
 *
 * 5 分钟：够用户在配置页里反复切换而不必每次重测，又短到「服务端刚恢复」
 * 这类变化不会被一份陈旧结果盖住。
 */
export const PROBE_TTL_MS = 5 * 60 * 1000;

/**
 * trial 结论（「这条通道认不认决策端点」）的缓存时长。
 *
 * 为什么必须比 `PROBE_TTL_MS` 长得多（DEC-114）：trial 是一道**真实的决策
 * 请求**，但它的结论是通道的静态属性——地址、key、模型没变，它就变不了。
 * 旧实现让它跟着 5 分钟的测速一起重生，于是 GUI 开着时每小时发出 36 个决策
 * POST，而每条通道的答案从头到尾都一样。
 *
 * 30 分钟是一个折中：长到「一个会话里最多测一两次」，又短到 key 轮换、网关
 * 短暂故障这类变化不会在进程里定格一整天。真正的失效判据是**指纹**（见
 * `trialFingerprint`），TTL 只负责兜住「同一目标的行为变了」。
 */
export const TRIAL_TTL_MS = 30 * 60 * 1000;

/** trial 探测用的问题：一道最简单的 noul，任何决策端点都该答得出。 */
const TRIAL_QUESTIONS = {
  alive: { type: "noul", instructions: "Is this request well formed?" },
};

/**
 * 一条通道的探测指纹。
 *
 * 为什么不是只用 `id`：服务端会在配置刷新时换 key、换地址、换模型，而 id
 * 可能不变。拿旧结论去评价一条「id 相同、实际目标已经不同」的通道，正是
 * 最误导人的那种复用。指纹包含 id / 地址 / 模型 / key，任一变化即失效。
 *
 * **含明文 key**：只在内存里当 Map 键用，绝不写日志、绝不进 `/status`
 * （结果对象由 `candidateSummary` 逐字段挑选，不含它）。
 *
 * @param candidate - 一条候选通道。
 * @returns 指纹字符串。
 */
export function trialFingerprint(candidate) {
  const text = (value) => (typeof value === "string" ? value.trim() : "");
  return [text(candidate?.id), text(candidate?.baseUrl), text(candidate?.model), text(candidate?.key)].join("\u0000");
}

/**
 * 这一轮要不要对这条通道做 trial。
 *
 * 三种情况要测：从没测过、结论超过 TTL、指纹对不上（等价于从没测过）。
 *
 * @param candidate - 一条候选通道。
 * @param verdicts - `{ [fingerprint]: { at, tier, latencyMs, status, error } }`。
 * @param now - 当前时间（毫秒）。
 * @param ttlMs - 结论有效期，默认 `TRIAL_TTL_MS`。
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
 * 为什么需要：只做 ping 的那几轮里，ping 只能证明「链路通」。一条已经证明
 * 能裁决的通道若因此掉回 ping 档，排序会在两轮之间抖动，默认通道跟着换——
 * 而它什么都没变。反过来，本轮 `failed` 是「此刻就是不通」的直接证据，
 * 缓存不该盖过它；本轮已经做过深探测时，新证据压过缓存。
 *
 * @param probes - 本轮 `probeAll` 的结果（`{ [id]: {tier, latencyMs, status, error} }`）。
 * @param candidates - 本轮通道清单（用于算指纹）。
 * @param verdicts - 缓存的结论。
 * @returns 新的结果对象（不修改入参）。
 */
export function mergeTrialVerdicts(probes, candidates, verdicts) {
  const list = Array.isArray(candidates) ? candidates : [];
  const fresh = probes !== null && typeof probes === "object" ? probes : {};
  const cached = verdicts !== null && typeof verdicts === "object" ? verdicts : {};
  const out = { ...fresh };
  for (const item of list) {
    const current = fresh[item?.id];
    if (current === undefined) continue;
    // 此刻不通，以本轮为准。
    if (current.tier === "failed") continue;
    // 本轮已有深探测结论（models / trial）→ 新证据压过缓存。
    if (tierRank(current.tier) >= tierRank("models")) continue;
    const cachedOne = cached[trialFingerprint(item)];
    if (cachedOne === undefined) continue;
    if (tierRank(cachedOne.tier) <= tierRank(current.tier)) continue;
    out[item.id] = {
      tier: cachedOne.tier,
      latencyMs: cachedOne.latencyMs,
      status: cachedOne.status,
      error: cachedOne.error ?? "",
    };
  }
  return out;
}

/** 把 base URL 反推成 origin（`/v1/models` 是 OpenAI 兼容路径）。 */
function originOf(baseUrl) {
  try {
    const url = new URL(baseUrl);
    return `${url.protocol}//${url.host}`;
  } catch {
    return "";
  }
}

/**
 * 探测用的最小请求体。
 *
 * 必须由 `wire-protocol.buildDecisionBody()` 构造，**不再手写**（DEC-114）。
 * 候选通道只有 `{ model, baseUrl, key, endpointStyle }`，凑不出一个完整
 * provider——这正是当初手写一份的动机，代价却已经兑现过：noul 题补
 * `criteria` 的改动只落在构造器里，探测体没跟上，端点于是判定「请求不良构」
 * （实测 `noul: 0.001`），而探测只看状态码，把这句话丢掉了。
 *
 * 候选的 `endpointStyle`（auto / decisions / systemone）只决定**路径**，
 * 不改变线协议：三条都是 System One 形状，因此这里固定 `protocol: "systemone"`。
 * `supportsThinkMode: true` 与老行为一致——探测要发的就是线上真实的那个字段。
 */
function trialBody(model) {
  return JSON.stringify(
    buildDecisionBody(
      { model, protocol: "systemone", supportsThinkMode: true },
      { state: { probe: true }, questions: TRIAL_QUESTIONS, thinkMode: "never" },
    ),
  );
}

/**
 * 一次带超时的 fetch。
 *
 * 超时用「与定时器赛跑」而不是只给 abort signal：真实 fetch 收到 abort 会
 * 立刻 reject，但**注入的桩**（尤其是测试里「永不 resolve」那种）不会。
 * 只靠 abort 的话，一个卡住的实现对探测方就是永久挂起——而探测是旁路，
 * 它绝不能把整次刷新拖住。这与 `server-config.js` 的超时实现同一口径。
 *
 * @returns 响应对象；超时或网络错误时抛错（调用方降级）。
 */
async function fetchWithTimeout(fetchImpl, url, init, timeoutMs) {
  const controller = new AbortController();
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      const error = new Error("探测超时");
      error.name = "AbortError";
      reject(error);
    }, timeoutMs);
  });
  try {
    return await Promise.race([fetchImpl(url, { ...init, signal: controller.signal }), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 探测一条通道，返回 `{ tier, latencyMs, status, error }`。
 *
 * @param candidate - 一条候选（`baseUrl` / `model` / `endpointStyle` / `key`）。
 * @param options.fetchImpl - 注入的 fetch。
 * @param options.now - 注入的时钟（毫秒），默认 `Date.now`。
 * @param options.timeoutMs - 单档超时。
 * @param options.headers - `(key) => object`：鉴权头构造函数（由调用方注入，
 *   避免本模块 import wire-protocol.js 而把「零依赖」破坏掉）。
 * @param options.deep - 是否继续做 models / trial 两档（false 时只 ping）。
 * @returns 探测结果；**绝不抛错**。
 */
export async function probeCandidate(candidate, options = {}) {
  // `??` 会把显式的 `null` 也落到 globalThis.fetch 上——那会让一条「没有 fetch
  // 的环境」的测试真的去打网络（本项目的测试全是离线的）。因此这里按
  // 「键是否存在」判断：传了就用传的（哪怕是 null），没传才取全局。
  const fetchImpl = Object.hasOwn(options, "fetchImpl") ? options.fetchImpl : globalThis.fetch;
  const now = typeof options.now === "function" ? options.now : Date.now;
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : PROBE_TIMEOUT_MS;
  const buildAuth = typeof options.headers === "function" ? options.headers : () => ({});
  const deep = options.deep !== false;
  const baseUrl = typeof candidate?.baseUrl === "string" ? candidate.baseUrl : "";
  const key = typeof candidate?.key === "string" ? candidate.key : "";
  const endpointStyle = typeof candidate?.endpointStyle === "string" ? candidate.endpointStyle : "auto";
  const failed = (error, latencyMs) => ({
    tier: "failed",
    latencyMs: Number.isFinite(latencyMs) ? Math.max(0, Math.round(latencyMs)) : undefined,
    status: 0,
    error: String(error ?? "探测失败").slice(0, 120),
  });
  if (typeof fetchImpl !== "function") return failed("当前运行环境没有可用的 fetch");
  if (baseUrl.length === 0 || key.length === 0) return failed("候选缺少 base URL 或 key");

  // ---- 1) ping：只证明链路通 -------------------------------------------
  const pingStart = now();
  try {
    const response = await fetchWithTimeout(
      fetchImpl,
      baseUrl,
      { method: "GET", headers: { ...buildAuth(key) } },
      timeoutMs,
    );
    const latencyMs = now() - pingStart;
    // 401/403/404 都算「链路通」：ping 只回答「有没有人应答」。
    // 只有 5xx 与网络异常才算这条通道此刻不可用。
    const status = Number(response?.status ?? 0);
    if (status >= 500) return failed(`ping HTTP ${status}`, latencyMs);
    if (!deep) return { tier: "ping", latencyMs: Math.round(latencyMs), status, error: "" };

    // ---- 2) models：证明 key 与地址的搭配是对的 -------------------------
    const origin = originOf(baseUrl);
    if (origin.length > 0) {
      const modelsStart = now();
      try {
        const response2 = await fetchWithTimeout(
          fetchImpl,
          `${origin}/v1/models`,
          { method: "GET", headers: { ...buildAuth(key) } },
          timeoutMs,
        );
        const modelsLatency = now() - modelsStart;
        const status2 = Number(response2?.status ?? 0);
        // 401/403：key 不对。换 trial 也只会 401，因此就此打住——
        // 它比 ping 更能说明问题，所以报 models 这一档的失败。
        if (status2 === 401 || status2 === 403) return failed(`鉴权被拒（HTTP ${status2}）`, modelsLatency);
        if (status2 >= 200 && status2 < 300) {
          // ---- 3) trial：真的答一道题 -----------------------------------
          const trialStart = now();
          try {
            const response3 = await fetchWithTimeout(
              fetchImpl,
              buildEndpoint(baseUrl, endpointStyle),
              {
                method: "POST",
                headers: { ...buildAuth(key), "content-type": "application/json" },
                body: trialBody(candidate?.model),
              },
              timeoutMs,
            );
            const trialLatency = now() - trialStart;
            const status3 = Number(response3?.status ?? 0);
            if (status3 >= 200 && status3 < 300) {
              return { tier: "trial", latencyMs: Math.round(trialLatency), status: status3, error: "" };
            }
            // trial 失败但 models 通了：报 models 档（端点活着，只是不收这道题）。
            return {
              tier: "models",
              latencyMs: Math.round(modelsLatency),
              status: status2,
              error: `trial HTTP ${status3}`,
            };
          } catch (error) {
            return {
              tier: "models",
              latencyMs: Math.round(modelsLatency),
              status: status2,
              error: `trial ${error?.name === "AbortError" ? "超时" : "失败"}`,
            };
          }
        }
        // models 回 404/5xx 等：仍比只 ping 有信息量，但不算证明能用。
        return { tier: "ping", latencyMs: Math.round(latencyMs), status, error: `models HTTP ${status2}` };
      } catch (error) {
        // models 探测本身失败（超时/网络）：退回 ping 的结论。
        return {
          tier: "ping",
          latencyMs: Math.round(latencyMs),
          status,
          error: `models ${error?.name === "AbortError" ? "超时" : "失败"}`,
        };
      }
    }
    return { tier: "ping", latencyMs: Math.round(latencyMs), status, error: "" };
  } catch (error) {
    const latencyMs = now() - pingStart;
    return failed(error?.name === "AbortError" ? "超时" : "网络错误", latencyMs);
  }
}

/**
 * 对全部候选测速。
 *
 * 两轮：先全部 ping（便宜、并发），再按 ping 延迟挑最快的 `trialBudget` 条
 * 做深探测。**并发的**：串行探测在 8 条通道 × 8 秒超时下最坏要一分钟，
 * 而这是一次界面打开时的后台动作。
 *
 * @param candidates - `normalizeCandidates()` 的结果。
 * @param options - 同 `probeCandidate`，另有 `trialBudget`。
 * @returns `{ [id]: { tier, latencyMs, status, error } }`（**绝不抛错**）。
 */
export async function probeAll(candidates, options = {}) {
  const list = Array.isArray(candidates) ? candidates : [];
  if (list.length === 0) return {};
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
    list.map((item) => probeCandidate(item, { ...options, deep: false })),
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
      const deep = await probeCandidate(item, { ...options, deep: true });
      // 只接受「更深」的结果：深探测偶尔会因超时退化，别用它盖掉一个已经
      // 测通的 ping 结论（那会让界面在两次刷新之间闪一下「失败」）。
      if (deep.tier !== "failed" || results[item.id].tier === "failed") results[item.id] = deep;
    }),
  );
  return results;
}
