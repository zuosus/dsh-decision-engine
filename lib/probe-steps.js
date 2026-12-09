/**
 * 三档探测的**实现细节**：ping / models / trial 各一步，外加它们共用的上下文。
 *
 * 与 `free-probe.js` 的分工：那里是「对哪些通道、按什么顺序、怎么并发」，
 * 这里是「每一档具体怎么发、怎么判」。拆开的直接原因是文件预算——三档加
 * 上下文与注入项的处理已经超过单文件目标（见 DEC-117 的尺寸记录）。
 *
 * ## 判据的形状
 *
 *   1. `ping`   有应答即算通（401/403/404 都算）；5xx 与网络异常才判不可用。
 *   2. `models` 2xx 证明 key 与地址搭配正确；401/403 直接判不可用（换 trial
 *      也只会 401）；其余（404/5xx）只说明「没提供这个路径」，退到 ping 档。
 *   3. `trial`  真的发一道题，并且**读回答案**：HTTP 2xx **且** `answers.ready`
 *      是合法 noul 才算 `trial` 档。2xx 但答案不可读只到 `models` 档——
 *      「端点收了请求」与「端点给出了裁决」是两件事，过去混为一谈（DEC-117）。
 *
 * 三档都**绝不抛错**：探测是旁路，任何失败都只是「这条通道慢 / 不可用」。
 *
 * @module dsh-decision-engine/probe-steps
 */

import { buildDecisionBody, readAnswers } from "./wire-protocol.js";
import { buildEndpoint } from "./provider-endpoint.js";
// 答案形状的权威：与各决策点共用同一条「不合格即 undefined」的路径。
import { readNoul } from "./points/spec.js";

/** 每条通道单档探测的超时（毫秒）。 */
export const PROBE_TIMEOUT_MS = 8000;

/**
 * trial 探测用的问题。
 *
 * 两个要点，都是 2026-12-07 那次复盘（DEC-117）改出来的：
 *
 *   1. **必须是一句答案确定的陈述**，不能是「这个请求良构吗？」这种反问。
 *      反问没有客观答案，拿它当通过判据等于让模型自由发挥；`noul: 0.001`
 *      就是对那种问题的合理回答，而它曾被误读成「请求畸形」的证据。
 *   2. **显式写 criteria**，不依赖 `normalizeNoulCriteria` 的兜底描述。兜底是
 *      给「懒得写」的决策点用的通用句子；探测题的判据要自己说清，否则模型
 *      照通用句子答，答案就不可解读。
 *
 * 这句话对任何正常请求体都为真（我们发的 body 一定带非空 `questions`），
 * 因此健康端点应当给出**高** noul。方向只用于诊断展示，不用作通过判据
 * ——见 `readTrialAnswer` 的说明。
 */
const TRIAL_QUESTIONS = {
  ready: {
    type: "noul",
    instructions: "The request body contains a non-empty questions object.",
    criteria: {
      true: "The request body has a questions object with at least one question.",
      false: "The request body has no questions object, or the object is empty.",
    },
  },
};

/**
 * 探测用的最小请求体。
 *
 * 必须由 `wire-protocol.buildDecisionBody()` 构造，**不再手写**（DEC-114）。
 * 候选通道只有 `{ model, baseUrl, key, endpointStyle }`，凑不出一个完整
 * provider——这正是当初手写一份的动机，代价却已经兑现过：noul 题补
 * `criteria` 的改动只落在构造器里，探测体没跟上，两份形状分了家。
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
 * 读出 trial 的答案。
 *
 * 这是 DEC-114 之后仍缺的那一半：那次只让请求**良构**，仍然只看状态码，
 * 于是「200 壳子里没有答案」「拿 choice 冒充 noul」「noul 越界」全都算通过。
 * 现在「这条通道能给出裁决」的证据是：HTTP 2xx **且** `answers.ready` 是一个
 * 合法的 noul（`readNoul` 的规则：`type === "noul"`、有限、落在 [0,1]）。
 *
 * 为什么用 `readNoul` 而不是自己写一遍校验：答案形状的权威在
 * `lib/points/spec.js`，各决策点用的就是它。探测若另写一套，就会出现
 * 「探测说能裁决、实跑却解析不出答案」——那正是本模块要消灭的偏差。
 *
 * 为什么**不**把 noul 的方向（是否 ≥ 0.5）当作通过判据：模型校准各不相同，
 * 一道明确为真的题答成 0.4 属于模型偏差，不是通道不可用。方向照原样带回去
 * 显示，由人判断；档位只表示「端点确实答得出来」。
 *
 * @param response - trial 的响应对象。
 * @returns `{ answer }` 或 `{ error }`；**绝不抛错**。
 */
async function readTrialAnswer(response) {
  let body;
  try {
    body = await response.json();
  } catch {
    return { error: "答案不是 JSON" };
  }
  // 走 readAnswers 而不是直接取 body.answers：题型映射属于线协议，将来加协议
  // 时这里不该再写第二个分支。
  const answers = readAnswers({ protocol: "systemone" }, body);
  if (answers === null || typeof answers !== "object") return { error: "答案里没有 answers" };
  const value = readNoul(answers, "ready");
  if (value === undefined) return { error: "答案里没有可读的 noul" };
  return { answer: value };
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

/** 把 base URL 反推成 origin（`/v1/models` 是 OpenAI 兼容路径）。 */
function originOf(baseUrl) {
  try {
    const url = new URL(baseUrl);
    return `${url.protocol}//${url.host}`;
  } catch {
    return "";
  }
}

/** 一条探测结果。tier 的语义见 `free-probe.js` 头部的三档说明。 */
export function result(tier, latencyMs, status, error = "", answer) {
  const out = { tier, latencyMs: Math.round(latencyMs), status, error };
  if (typeof answer === "number") out.answer = answer;
  return out;
}

/** 一条 failed 结果：状态码一律 0（没有应答），错误文案截断以免进日志时过长。 */
export function failed(error, latencyMs) {
  return {
    tier: "failed",
    latencyMs: Number.isFinite(latencyMs) ? Math.max(0, Math.round(latencyMs)) : undefined,
    status: 0,
    error: String(error ?? "探测失败").slice(0, 120),
  };
}

/**
 * 把注入项压成一个上下文对象。
 *
 * 为什么单独抽出来：三个步骤都要 fetch / now / 鉴权头 / 超时，逐个传参会写出
 * 一长串位置参数，改一个就得动三处调用。
 */
export function contextOf(candidate, options) {
  return {
    // `??` 会把显式的 `null` 也落到 globalThis.fetch 上——那会让一条「没有 fetch
    // 的环境」的测试真的去打网络（本项目的测试全是离线的）。因此按「键是否
    // 存在」判断：传了就用传的（哪怕是 null），没传才取全局。
    fetchImpl: Object.hasOwn(options, "fetchImpl") ? options.fetchImpl : globalThis.fetch,
    now: typeof options.now === "function" ? options.now : Date.now,
    timeoutMs: Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : PROBE_TIMEOUT_MS,
    buildAuth: typeof options.headers === "function" ? options.headers : () => ({}),
    deep: options.deep !== false,
    baseUrl: typeof candidate?.baseUrl === "string" ? candidate.baseUrl : "",
    key: typeof candidate?.key === "string" ? candidate.key : "",
    endpointStyle: typeof candidate?.endpointStyle === "string" ? candidate.endpointStyle : "auto",
    model: candidate?.model,
  };
}

/**
 * 第一档：ping。只回答「有没有人应答」。
 *
 * 401/403/404 都算通——那证明确实有服务在监听；`error` 非空表示这条通道此刻
 * 不可用（5xx、超时、网络错误）。
 */
export async function pingStep(ctx) {
  const start = ctx.now();
  try {
    const response = await fetchWithTimeout(
      ctx.fetchImpl,
      ctx.baseUrl,
      { method: "GET", headers: { ...ctx.buildAuth(ctx.key) } },
      ctx.timeoutMs,
    );
    const status = Number(response?.status ?? 0);
    const latencyMs = ctx.now() - start;
    if (status >= 500) return { ok: false, status, latencyMs, error: `ping HTTP ${status}` };
    return { ok: true, status, latencyMs, error: "" };
  } catch (error) {
    return {
      ok: false,
      status: 0,
      latencyMs: ctx.now() - start,
      error: error?.name === "AbortError" ? "超时" : "网络错误",
    };
  }
}

/**
 * 第二档：`/v1/models`。证明 key 与地址的搭配是对的（401/403 在这里暴露）。
 *
 * 三种回落，区别在 `kind`：
 *   - `ok`     — 2xx，可以往下走 trial；
 *   - `auth`   — 401/403，key 不对，换 trial 也白搭，直接判不可用；
 *   - `skipped`— 没有这个路径或服务端出错，只说明「不提供 models」，退到 ping 档。
 */
export async function modelsStep(ctx) {
  const origin = originOf(ctx.baseUrl);
  if (origin.length === 0) return { kind: "skipped", status: 0, latencyMs: 0, error: "" };
  const start = ctx.now();
  try {
    const response = await fetchWithTimeout(
      ctx.fetchImpl,
      `${origin}/v1/models`,
      { method: "GET", headers: { ...ctx.buildAuth(ctx.key) } },
      ctx.timeoutMs,
    );
    const status = Number(response?.status ?? 0);
    const latencyMs = ctx.now() - start;
    if (status === 401 || status === 403) {
      return { kind: "auth", status, latencyMs, error: `鉴权被拒（HTTP ${status}）` };
    }
    if (status >= 200 && status < 300) return { kind: "ok", status, latencyMs, error: "" };
    return { kind: "skipped", status, latencyMs, error: `models HTTP ${status}` };
  } catch (error) {
    return {
      kind: "skipped",
      status: 0,
      latencyMs: ctx.now() - start,
      error: `models ${error?.name === "AbortError" ? "超时" : "失败"}`,
    };
  }
}

/**
 * 第三档：真的发一道决策题，并**读回答案**。
 *
 * 三种收尾，区别很重要：
 *   - 答案合法 → `trial`：这条通道能给出裁决，这是唯一能证明它的证据；
 *   - 2xx 但答案不可读 → `models`：端点活着，但不为这道题给出可用裁决；
 *   - 非 2xx / 超时 → `models`：同上，且错误文案带上状态码。
 *
 * 后两种都停在 models 档而不是 failed：`/v1/models` 通过已经证明了认证与地址
 * 是对的，把通道判死会让用户失去一条可能只是「不收这道题」的通道。
 */
export async function trialStep(ctx, models) {
  const start = ctx.now();
  try {
    const response = await fetchWithTimeout(
      ctx.fetchImpl,
      buildEndpoint(ctx.baseUrl, ctx.endpointStyle),
      {
        method: "POST",
        headers: { ...ctx.buildAuth(ctx.key), "content-type": "application/json" },
        body: trialBody(ctx.model),
      },
      ctx.timeoutMs,
    );
    const status = Number(response?.status ?? 0);
    const latencyMs = ctx.now() - start;
    if (status < 200 || status >= 300) {
      return result("models", models.latencyMs, models.status, `trial HTTP ${status}`);
    }
    const read = await readTrialAnswer(response);
    if (read.error !== undefined) {
      return result("models", latencyMs, models.status, `trial 答案不可读：${read.error}`);
    }
    return result("trial", latencyMs, status, "", read.answer);
  } catch (error) {
    return result(
      "models",
      models.latencyMs,
      models.status,
      `trial ${error?.name === "AbortError" ? "超时" : "失败"}`,
    );
  }
}