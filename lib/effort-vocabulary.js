/**
 * 思考强度词汇表 —— 纯函数层（DEC-128）。
 *
 * ## 这一层解决什么问题
 *
 * 任务档位要按档推导思考强度（关键取最高、常规跟随默认、工具优先 off/low），
 * 但推导的**输入只有宿主当前公布的强度清单**（`resolveModelInfo().reasoning.efforts`）。
 * 不少 provider 的适配器并不公布这份清单：要么它只是多模型代理、无法离线知道
 * 每个模型接受哪些档位，要么目录来自上游 `/v1/models`、上游从不声明推理能力。
 * 这些模型的 `reasoning` 整个缺席，于是「关键档取最高强度」无从下手，只能
 * 跟随默认。
 *
 * 本模块把这些「宿主没公布」的路由变成可以逐步补齐的本地知识：
 *
 *   - **证据**：某条路由的某个强度，被观察到/探测到「可用」「被接受但没生效」
 *     「被拒绝」「未知（限流/超时，不算证据）」；
 *   - **词汇表状态**：给设置页用的一句话结论（已公布 / 待应用 / 已接受未验证 /
 *     无可用档位 / 未探测 / 已过期 / 不适用）；
 *   - **哨兵回显解析**：很多上游拒绝非法 `reasoning_effort` 时会在 400 里回显
 *     完整合法枚举。一次失败的探测往往比一次成功的探测信息更多——它直接给出
 *     整张表。`extractEffortEnum()` 就负责把那张表捞出来。
 *
 * ## 一条不变式（本模块存在的理由）
 *
 * `resolvedEffortsOf()` **只认宿主公布的清单**，本地证据永远不参与推导。
 *
 * 宿主在请求发出之前就用适配器公布的元数据做本地校验（`resolveCallWithInfo`：
 * `reasoning === undefined` 时任何显式强度都直接抛 `UNSUPPORTED_REASONING_EFFORT`），
 * 未公布的强度根本到不了上游。所以本地证据一旦参与推导，探测结论过期就会变成
 * 「任务档位切过去 → 下一个请求必然失败」。把证据挡在推导之外，最坏情况就退回
 * 今天的行为（跟随默认），而不会更糟。证据只做三件事：判断值不值得探测、
 * 生成回写提案、给界面一句话结论。
 *
 * @module dsh-decision-engine/effort-vocabulary
 */

import { orderEfforts } from "./spawn-model.js";

/**
 * 一条强度证据的分级，从强到弱。
 *
 *   confirmed       上游 200 且确实产生了推理 token（真生效）
 *   accepted-no-op  上游 200 但没产生推理 token（可能被网关忽略或 clamp）
 *   rejected        上游明确拒绝该强度（4xx 且错误指向该字段）
 *   unknown         限流/超时/5xx —— **不是证据**，永不覆盖已有结论
 */
export const EFFORT_GRADES = ["confirmed", "accepted-no-op", "rejected", "unknown"];

/** 设置页展示用的词汇表状态。 */
export const VOCABULARY_STATUSES = [
  "published",
  "pending",
  "unverified",
  "none",
  "unprobed",
  "stale",
  "inapplicable",
];

/** 证据有效期：上游词表会漂移，两周后重新探测。 */
export const DEFAULT_VOCABULARY_TTL_MS = 14 * 24 * 60 * 60 * 1000;

/** 回显里最多接受多少个候选 id（防止把一段长散文当词表）。 */
const MAX_ENUM_CANDIDATES = 16;

/**
 * 一条路由的稳定键。
 *
 * provider 与 model 用 NUL 分隔：模型 id 本身可能带 `/`（聚合路由上的
 * `openai/gpt-4o`），用 `/` 拼键会让 `a/b` + `c` 与 `a` + `b/c` 撞在一起。
 *
 * @param provider - provider id。
 * @param model - 模型 id。
 * @returns 键；任一侧为空时返回空串（调用方据此跳过）。
 */
export function routeKeyOf(provider, model) {
  if (typeof provider !== "string" || provider.length === 0) return "";
  if (typeof model !== "string" || model.length === 0) return "";
  return `${provider}\u0000${model}`;
}

/** 词表里一个候选 id 的形状：小写开头、无空格、长度有限。 */
const CANDIDATE_RE = /^[a-z][a-z0-9_-]{0,15}$/;

/** 触发词表回显的常见措辞（大小写不敏感）。 */
const ENUM_TRIGGERS = [
  /one of\s*[:：]?\s*\[?/i,
  /supported values?\s*(?:are)?\s*[:：]?\s*\[?/i,
  /valid values?\s*(?:are)?\s*[:：]?\s*\[?/i,
  /must be\s*[:：]?\s*\[?/i,
  /allowed values?\s*(?:are)?\s*[:：]?\s*\[?/i,
];

/**
 * 从一段上游错误文本里回收思考强度词表。
 *
 * 很多上游对非法 `reasoning_effort` 的 400 会回显完整合法枚举
 * （`should be one of: none, minimal, low, medium, high, xhigh, max`）。
 * 这是**最省调用次数**的发现手段：一次故意发错的请求就能换回整张表，
 * 不必逐档试。
 *
 * 只认触发词之后的列表段，按逗号/分号切分，每个候选必须是单个 token
 * （含空格的一律丢弃——那是散文，不是词表）。大小写归一后去重保序。
 * 候选少于 2 个时返回空数组：单个词更可能是一句普通英文的残片。
 *
 * @param message - 上游错误文本（或 `error.message`）。
 * @returns 归一后的候选 id 数组（保持回显顺序）；认不出时返回 `[]`。
 */
export function extractEffortEnum(message) {
  if (typeof message !== "string" || message.length === 0) return [];
  for (const trigger of ENUM_TRIGGERS) {
    const matched = trigger.exec(message);
    if (matched === null) continue;
    const tail = message.slice(matched.index + matched[0].length);
    // 列表段到句末/右括号/换行为止；先去掉包裹的方括号。
    const segment = tail.split(/[\n\r]|[)\]}。；]|\.\s/)[0].replace(/[[\]"]/g, "");
    const seen = new Set();
    const out = [];
    for (const raw of segment.split(/[,，;、|]/)) {
      // 句末标点会粘在最后一个候选上（`low, medium, high.`），逐个剥掉。
      const token = raw.trim().toLowerCase().replace(/^[.`'"]+|[.`'"]+$/g, "");
      if (!CANDIDATE_RE.test(token)) continue;
      if (seen.has(token)) continue;
      seen.add(token);
      out.push(token);
      if (out.length >= MAX_ENUM_CANDIDATES) break;
    }
    if (out.length >= 2) return out;
  }
  return [];
}

/**
 * 把一条证据并入条目（不修改入参）。
 *
 * 规则：
 *   - `unknown` 永不覆盖已有结论——429/5xx 是「没测出来」，不是「不支持」；
 *   - 其余分级按时间覆盖（`at` 更大的胜出）；
 *   - 只有调用方给出 `method`（一轮探测真正跑完）时才推进 `probedAt`，
 *     避免把一次瞬时观察当成「探测完成」。
 *
 * @param entry - 现有条目（可为 undefined）。
 * @param evidence - `{ effort, grade, at, method? }`。
 * @returns 新条目（或原条目，当证据不合法）。
 */
export function mergeEvidence(entry, evidence) {
  const base = entry !== null && typeof entry === "object" ? entry : undefined;
  if (evidence === null || typeof evidence !== "object") return base;
  const effort = typeof evidence.effort === "string" ? evidence.effort.trim().toLowerCase() : "";
  if (effort.length === 0) return base;
  const grade = EFFORT_GRADES.includes(evidence.grade) ? evidence.grade : undefined;
  if (grade === undefined) return base;
  const at = Number.isFinite(evidence.at) ? evidence.at : Date.now();
  const efforts = { ...(base?.efforts ?? {}) };
  const previous = efforts[effort];
  const keep = grade === "unknown" && previous !== undefined && previous.grade !== "unknown";
  if (!keep) {
    if (previous !== undefined && Number.isFinite(previous.at) && previous.at > at) {
      // 更旧的证据不覆盖更新的结论。
    } else {
      efforts[effort] = { grade, at };
    }
  }
  const next = { ...(base ?? {}), efforts };
  if (typeof evidence.method === "string" && evidence.method.length > 0) {
    next.method = evidence.method;
    next.probedAt = Math.max(Number.isFinite(base?.probedAt) ? base.probedAt : 0, at);
  }
  return next;
}

/**
 * 参与档位推导的强度清单 —— **只有宿主当前公布的那一份**。
 *
 * `entry`（本地证据）是刻意接受的参数但**永不参与**：见模块头的不变式。
 * 签名里保留它，是为了让「证据不参与推导」在调用点显式可见，而不是靠调用方
 * 自觉不传。
 *
 * @param input - `{ publishedEfforts, entry? }`。
 * @returns 宿主公布的强度 id 数组（原样顺序，去空值）。
 */
export function resolvedEffortsOf(input) {
  const published = Array.isArray(input?.publishedEfforts) ? input.publishedEfforts : [];
  return published.filter((id) => typeof id === "string" && id.length > 0);
}

/**
 * 待应用的强度（回写提案用）。
 *
 * 只取正向证据（`confirmed` / `accepted-no-op`）：`rejected` 写进去会让宿主
 * 公布一个上游会拒绝的档位，`unknown` 根本没有结论。按强弱升序返回，方便
 * 直接拼成 `reasoningEfforts` 的键序。
 *
 * @param entry - 一条路由的词汇表条目。
 * @returns 强度 id 数组（升序）；没有正向证据时为空。
 */
export function pendingEffortsOf(entry) {
  const efforts = entry?.efforts;
  if (efforts === null || typeof efforts !== "object") return [];
  const positive = [];
  for (const [effort, item] of Object.entries(efforts)) {
    if (item?.grade === "confirmed" || item?.grade === "accepted-no-op") positive.push({ id: effort });
  }
  return orderEfforts(positive).map((item) => item.id);
}

/**
 * 一条词汇表条目的「最新证据时间」：`probedAt` 与所有逐档证据 `at` 的最大值。
 *
 * 单条观察（`record`）不写 `probedAt`，只留逐档证据的 `at`；过期判定必须看
 * 最新证据，否则一条刚观察到的正向结论会被误判为过期。
 *
 * @param entry - 一条路由的词汇表条目。
 * @returns 最新时间戳；没有任何记录时为 0。
 */
function entryFreshnessAt(entry) {
  let latest = Number.isFinite(entry?.probedAt) ? entry.probedAt : 0;
  for (const item of Object.values(entry?.efforts ?? {})) {
    if (Number.isFinite(item?.at) && item.at > latest) latest = item.at;
  }
  return latest;
}

/**
 * 证据是否已过期。
 * @param entry - 一条路由的词汇表条目。
 * @param now - 当前时间戳（注入便于测试）。
 * @param ttlMs - 有效期（默认 {@link DEFAULT_VOCABULARY_TTL_MS}）。
 * @returns 从未探测过、或超出有效期时为 true。
 */
export function isStale(entry, now, ttlMs = DEFAULT_VOCABULARY_TTL_MS) {
  const ttl = Number.isFinite(ttlMs) && ttlMs >= 0 ? ttlMs : DEFAULT_VOCABULARY_TTL_MS;
  const freshness = entryFreshnessAt(entry);
  if (freshness === 0) return true;
  return now - freshness > ttl;
}

/**
 * 设置页用的一句话状态。
 *
 * 判定顺序即优先级：宿主已公布 > 能力不适用 > 有正向证据（过期则 stale）>
 * 探测完成但没有可用档位 > 未探测。
 *
 * 「正向证据」分两级：`confirmed`（真生效）算 pending（可以回流了），
 * 只有 `accepted-no-op`（上游接受但没产生推理 token）算 unverified ——
 * 后者写进声明层可能只是把一个无效档位公布出去，值得提示但不足以当作结论。
 *
 * @param input - `{ publishedEfforts, entry?, capabilities?, now?, ttlMs? }`。
 * @returns 见 {@link VOCABULARY_STATUSES} 之一。
 */
export function vocabularyStatusOf(input) {
  const published = resolvedEffortsOf(input);
  if (published.length > 0) return "published";
  if (input?.capabilities?.inapplicable === true) return "inapplicable";
  const entry = input?.entry;
  const now = Number.isFinite(input?.now) ? input.now : Date.now();
  const stale = isStale(entry, now, input?.ttlMs);
  const grades = Object.values(entry?.efforts ?? {}).map((item) => item?.grade);
  if (grades.includes("confirmed")) return stale ? "stale" : "pending";
  if (grades.includes("accepted-no-op")) return stale ? "stale" : "unverified";
  if (entry?.probeState === "done" && grades.includes("rejected")) return "none";
  return "unprobed";
}

/**
 * 「跟随默认」到底是哪一种默认。
 *
 * 宿主在 `resolveCallWithInfo` 里把 `reasoning.defaultEffort` **物化**进请求：
 * 没指定强度时实际发出的是这个值。所以「跟随默认」可能意味着
 * 「按宿主声明的 max 发」或「完全不发、由适配器自己决定」——两者对用户是
 * 不同的信息，界面必须能区分。
 *
 * @param defaultEffort - 宿主公布的 `reasoning.defaultEffort`。
 * @returns `{ kind: 'declared', effort }` 或 `{ kind: 'undeclared' }`。
 */
export function defaultEffortNote(defaultEffort) {
  if (typeof defaultEffort === "string" && defaultEffort.length > 0) {
    return { kind: "declared", effort: defaultEffort };
  }
  return { kind: "undeclared" };
}
