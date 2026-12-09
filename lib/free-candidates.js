/**
 * 多份免费模型配置（`candidates`）的归一、探测结果合并与排序。
 *
 * ## 它解决什么
 *
 * 授权服务下发的免费配置原来只有**一份**（顶层 `baseUrl` / `model` /
 * `endpointStyle` / `key`）。只有一份时，「这条通道慢了 / 挂了」没有替代
 * 方案：用户能做的只有关掉免费模型、自己填 key。现在服务端可以下发一个
 * `candidates` 数组，一次给多条通道，客户端逐条测速、默认用最快的、并让
 * 用户手动改选。
 *
 * ## 为什么是一个纯模块
 *
 * 与 `backup-model.js` / `server-config.js` 同一分层：这里**不 import 任何
 * 东西**、不读环境变量、不发网络请求、不读时钟，因此可以在裸 Node 下直接
 * 单测。真正发请求的地方是 `lib/index.js` 的探测循环，探测结果的形状由
 * 本模块的 `rankCandidates()` 定义。
 *
 * ## 向后兼容的形状
 *
 * 老载荷没有 `candidates` 键，此时归一结果就是「只有顶层那一份」——与改动
 * 前逐字一致。新载荷把顶层**同时**写成 `candidates[0]` 的镜像，客户端按
 * 「地址 + 模型」去重合并，所以两种写法不会得到两条一模一样的通道。
 *
 * @module dsh-decision-engine/free-candidates
 */

import { ENDPOINT_STYLES, validateBaseUrl } from "./providers.js";

/**
 * 老格式（顶层单份配置）那条候选的固定 id。
 *
 * 固定而不是派生的原因：用户手动选中的 id 要落盘进 `config.yml`，而老载荷
 * 的 host 可能随服务端迁移而变——id 一变，用户的选择就静默失效了。
 */
export const LEGACY_CANDIDATE_ID = "primary";

/** 一次最多认几条候选：界面上是一排按钮，再多就没有「一眼看完」的意义了。 */
export const MAX_CANDIDATES = 8;

/**
 * 探测层级——数字越大表示「这条通道被验证得越深」。
 *
 * 排序时**先比层级再比延迟**：一条 ping 20ms 但答不了题的通道，不该排在
 * 一条真答出了决策 800ms 的通道前面。层级的名词与 `probeServerCandidate()`
 * 的返回值一一对应：
 *
 *   - `trial`   真的答了一道决策题（最可信）；
 *   - `models`  能列出模型（端点活着、鉴权也对）；
 *   - `ping`    只有 TCP/TLS/HTTP 层面的连通（可能是 401/404）；
 *   - `failed`  探测失败；
 *   - `unknown` 还没测过。
 */
const TIER_ORDER = ["failed", "unknown", "ping", "models", "trial"];

/**
 * 一个 tier 的说服力分值。
 *
 * 五档的**相对位置**都有理由，改任何一个都会造成具体的错排序：
 *
 *   - `failed` < `unknown`：测过且失败的通道必须排到「还没测」后面。反过来的
 *     后果是「一条明确连不上的通道排在一条可能能用的通道前面」，而且这个顺序
 *     会随探测跑完而跳变。
 *   - `unknown` < `ping`：还没测过**不是**「能连上」的证据，不能让「未探测」
 *     冒充「测通了」。
 *   - `ping` < `models` < `trial`：验证得越深越可信（见上方 TIER 说明）。
 *
 * @param tier - 探测层级。
 * @returns 0..4 的分值；无法识别时为 0（与 `failed` 同档）。
 */
export function tierRank(tier) {
  const name = String(tier ?? "").trim();
  const index = TIER_ORDER.indexOf(name.length > 0 ? name : "unknown");
  return index < 0 ? 0 : index;
}

/** 只留可安全展示、可写进配置文件的短标识。 */
function cleanId(value) {
  return String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 48);
}

/** 从 base URL 取 host：派生 id 与展示都靠它。 */
function hostOf(baseUrl) {
  try {
    return new URL(baseUrl).host.toLowerCase();
  } catch {
    return "";
  }
}

/**
 * 派生一个稳定 id。
 *
 * 用 `host` + `model` 而不是数组下标：下标会随服务端重排而变，而用户的选择
 * 是按 id 落盘的——下标当 id 等于「服务端一改顺序，用户的选择就漂到别人身上」。
 */
function deriveId(baseUrl, model) {
  const host = hostOf(baseUrl).replace(/[^a-z0-9.-]/g, "-");
  const suffix = String(model ?? "").trim().toLowerCase().replace(/[^a-z0-9._-]/g, "-");
  const id = cleanId(suffix.length > 0 ? `${host}-${suffix}` : host);
  return id.length > 0 ? id : "candidate";
}

/** 校验并归一单条候选；不合法时返回 undefined（调用方计数后跳过）。 */
function normalizeOne(raw, fallbackId) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const checked = validateBaseUrl(raw.baseUrl);
  if (!checked.ok) return undefined;
  const key = typeof raw.key === "string" ? raw.key.trim() : "";
  if (key.length === 0) return undefined;
  // endpointStyle 非法就整条跳过而不是回落 auto：猜一条路径的代价是一次 404，
  // 而 404 在本插件里表现为静默失效（与 server-config.js 同一口径）。
  let endpointStyle = "auto";
  if (raw.endpointStyle !== undefined) {
    if (!ENDPOINT_STYLES.includes(raw.endpointStyle)) return undefined;
    endpointStyle = raw.endpointStyle;
  }
  const model = typeof raw.model === "string" ? raw.model.trim() : "";
  const baseUrl = checked.value;
  const id = cleanId(raw.id).length > 0 ? cleanId(raw.id) : fallbackId ?? deriveId(baseUrl, model);
  const label = typeof raw.label === "string" ? raw.label.trim().slice(0, 60) : "";
  return { id, label, baseUrl, model, endpointStyle, key };
}

/** 两份配置是否指向同一个「地址 + 模型」组合（去重键）。 */
function sameTarget(a, b) {
  return a.baseUrl === b.baseUrl && a.model === b.model;
}

/**
 * 把「顶层那份 + candidates 数组」归一成一份候选清单。
 *
 * 顶层永远排第一（老载荷因此得到逐字不变的行为），数组里与顶层指向同一
 * 目标的项合并到顶层那一条上（采纳数组给出的 id / label）。
 *
 * @param legacy - 已过 `parseServerConfig` 校验的顶层值（`baseUrl` / `model` /
 *   `endpointStyle` / `key`）。缺字段时返回空列表。
 * @param rawCandidates - 服务端下发的 `candidates`（任意类型，不可信）。
 * @returns `{ candidates, skipped }`：`skipped` 是被跳过的数组项数（供诊断，
 *   不含 `candidates` 不是数组的情况）。
 */
export function normalizeCandidates(legacy, rawCandidates) {
  const list = Array.isArray(rawCandidates) ? rawCandidates : [];
  const candidates = [];
  const legacyOne = normalizeOne(legacy ?? {}, LEGACY_CANDIDATE_ID);
  if (legacyOne !== undefined) {
    legacyOne.source = "legacy";
    candidates.push(legacyOne);
  }
  let skipped = 0;
  for (const raw of list) {
    const one = normalizeOne(raw);
    if (one === undefined) {
      skipped += 1;
      continue;
    }
    // 与已有的某条指向同一目标：只补 id / label，不新增一条重复通道。
    const twin = candidates.find((item) => sameTarget(item, one));
    if (twin !== undefined) {
      if (twin.source === "legacy" && one.id !== LEGACY_CANDIDATE_ID) {
        // 采纳数组里的 id：服务端显式给了名字，就按它来（用户的选择也按它存）。
        twin.id = one.id;
      }
      if (one.label.length > 0 && twin.label.length === 0) twin.label = one.label;
      continue;
    }
    one.source = "array";
    candidates.push(one);
  }
  // id 去重：服务端可能给两个同名 id，界面按钮的 key 与用户的选择都靠它。
  const seen = new Set();
  for (const item of candidates) {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      continue;
    }
    let n = 2;
    while (seen.has(`${item.id}-${n}`)) n += 1;
    item.id = `${item.id}-${n}`;
    seen.add(item.id);
  }
  return { candidates: candidates.slice(0, MAX_CANDIDATES), skipped };
}

/**
 * 合并探测结果并排序。
 *
 * 排序口径（依次比较）：
 *
 *   1. 用户手动选中的那条永远排第一（`chosen: true`）——手动选择是**明确
 *      决定**，不能被「测出来更快」推翻，否则用户的选择会在下次刷新时
 *      悄悄失效；
 *   2. 其余按 `tierRank` 降序（验证得越深越靠前）；
 *   3. 同层级按延迟升序（`latencyMs` 缺省或非数字视为无穷大，排在最后）；
 *   4. 仍然相同则保持服务端给的顺序（稳定排序）。
 *
 * `fastest` 只标**真正最快**的那一条（按 2–4 的口径），与「用户选了谁」无关：
 * 界面要能同时显示「你选的是 B」和「A 才是最快的」，否则用户看不出自己
 * 的选择是不是次优的。
 *
 * @param candidates - `normalizeCandidates()` 的结果。
 * @param options.chosenId - 用户手动选中的 id（可为空串）。
 * @param options.probes - `{ [id]: { tier, latencyMs } }` 探测结果。
 * @returns 排好序的新数组（不修改入参），每项多出 `tier` / `latencyMs` /
 *   `chosen` / `fastest` 四个展示字段。
 */
export function rankCandidates(candidates, options = {}) {
  const list = Array.isArray(candidates) ? candidates : [];
  const chosenId = typeof options?.chosenId === "string" ? options.chosenId.trim() : "";
  const probes = options?.probes !== null && typeof options?.probes === "object" ? options.probes : {};
  const decorated = list.map((item, index) => {
    const probe = probes[item.id];
    const tier = typeof probe?.tier === "string" && TIER_ORDER.includes(probe.tier) ? probe.tier : "unknown";
    const latency = Number(probe?.latencyMs);
    return {
      ...item,
      tier,
      latencyMs: Number.isFinite(latency) && latency >= 0 ? Math.round(latency) : undefined,
      chosen: chosenId.length > 0 && item.id === chosenId,
      fastest: false,
      index,
    };
  });
  const bySpeed = (a, b) => {
    const tierDiff = tierRank(b.tier) - tierRank(a.tier);
    if (tierDiff !== 0) return tierDiff;
    const aLat = a.latencyMs === undefined ? Number.POSITIVE_INFINITY : a.latencyMs;
    const bLat = b.latencyMs === undefined ? Number.POSITIVE_INFINITY : b.latencyMs;
    if (aLat !== bLat) return aLat - bLat;
    return a.index - b.index;
  };
  const ranked = [...decorated].sort(bySpeed);
  // 「最快」= 排序口径下的第一名，但**排除**用户手动选中的干扰：
  // 手动选择只影响展示顺序，不该改写「哪条真的更快」这个事实。
  //
  // 必须有「真的连通过」的证据（tier >= ping）才配叫最快：一条从没测过的
  // 通道拿到 fastest 标记，界面就会把「还没测」显示成「最快」，而默认选中
  // 它之后第一次请求可能直接失败。
  const fastest = [...decorated].sort(bySpeed)[0];
  if (fastest !== undefined && tierRank(fastest.tier) >= tierRank("ping")) {
    const hit = ranked.find((item) => item.id === fastest.id);
    if (hit !== undefined) hit.fastest = true;
  }
  // 手动选中的提到最前面（稳定：其余保持上面算好的相对顺序）。
  const chosen = ranked.filter((item) => item.chosen === true);
  const rest = ranked.filter((item) => item.chosen !== true);
  return [...chosen, ...rest].map(({ index: _index, ...item }) => item);
}

/**
 * 决定「此刻该用哪一条」。
 *
 * 与 `rankCandidates()` 分开的理由：排序是**展示**问题（要让用户看见全部
 * 通道的测速结果），选谁是**生效**问题。两者在「用户选的那条已经不在下发
 * 列表里」时给出不同答案——展示上它无处可放，生效上必须回落。
 *
 * @param ranked - `rankCandidates()` 的结果。
 * @param chosenId - 用户手动选中的 id（可为空串）。
 * @returns `{ candidate, chosen, chosenMissing }`：`candidate` 为 undefined
 *   表示一条可用候选都没有；`chosenMissing` 表示用户选的 id 已不存在。
 */
export function pickCandidate(ranked, chosenId) {
  const list = Array.isArray(ranked) ? ranked : [];
  const wanted = typeof chosenId === "string" ? chosenId.trim() : "";
  if (list.length === 0) return { candidate: undefined, chosen: false, chosenMissing: wanted.length > 0 };
  const hit = wanted.length > 0 ? list.find((item) => item.id === wanted) : undefined;
  if (hit !== undefined) return { candidate: hit, chosen: true, chosenMissing: false };
  return { candidate: list[0], chosen: false, chosenMissing: wanted.length > 0 };
}

/**
 * 对外（`/status`）的一条摘要。**绝不含明文 key**——这个对象会进浏览器。
 *
 * @param candidate - 一条候选（`rankCandidates()` 的结果更好，带展示字段）。
 * @returns 可序列化的摘要对象。
 */
export function candidateSummary(candidate) {
  const item = candidate ?? {};
  const key = typeof item.key === "string" ? item.key : "";
  return {
    id: typeof item.id === "string" ? item.id : "",
    label: typeof item.label === "string" ? item.label : "",
    baseUrl: typeof item.baseUrl === "string" ? item.baseUrl : "",
    model: typeof item.model === "string" ? item.model : "",
    endpointStyle: typeof item.endpointStyle === "string" ? item.endpointStyle : "",
    keyHint: key.length > 0 ? `…${key.slice(-4)}` : "",
    tier: typeof item.tier === "string" ? item.tier : "unknown",
    latencyMs: typeof item.latencyMs === "number" ? item.latencyMs : undefined,
    // trial 那次真实决策请求的答案（noul 0..1）。只有真答出来的通道才有——
    // 界面据此能说「这条通道答得出题」，而不只是「有状态码」（DEC-117）。
    answer: typeof item.answer === "number" ? item.answer : undefined,
    chosen: item.chosen === true,
    fastest: item.fastest === true,
    source: item.source === "legacy" ? "legacy" : "array",
  };
}
