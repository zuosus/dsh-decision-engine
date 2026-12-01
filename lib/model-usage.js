/**
 * 匿名统计的 provider × model 明细（DEC-096）。
 *
 * 为什么单独一个模块：这段逻辑要同时给「上报体构造」和「测试」用，而它
 * 有一条容易被悄悄改坏的隐私边界——只上报**非免费**模型的服务商与模型名，
 * 且只有次数，没有 token / 耗时 / prompt。纯函数放在这里，测试可以直接
 * 断言；任何被拒的行都静默跳过，绝不因此拖住匿名统计。
 *
 * ## provider 一列记什么（DEC-109）
 *
 * 内置预设记它的 id（`systemone` / `siliconflow`…）——那是稳定的品牌标识。
 * **自定义 provider 记它 baseUrl 的主机名**：`custom` / `custom-2` 只是本机的
 * 槽位名，换台机器就是另一家服务，报上去等于报了个占位符；而主机名回答的是
 * 「这些非免费模型实际跑在哪台服务上」。
 *
 * 这条规则把本模块的隐私边界收窄成一句话：**只发一个主机名**，不带协议、
 * 端口、路径与查询串（见 `hostnameOfBaseUrl`）。取不到就退回 id，绝不猜。
 *
 * 两处容易踩的坑，都已经在代码里处理，改动时别拆掉：
 *
 *   1. **同键必须合并次数**。站点按 (provider, model) 落库并取 MAX，两条
 *      同键记录会被压成较大的那一个——少掉的决策数无声无息。
 *   2. **合并键与发出的值都要按站点口径截到 MAX_FIELD**。否则两条前缀相同
 *      的长主机名在客户端算作两行、到服务端撞成一个键，同样被 MAX 吃掉。
 *
 * @module dsh-decision-engine/model-usage
 */

/** 服务端下发的免费模型 provider id（与 providers.js 的 SERVER_PROVIDER_ID 一致）。 */
export const FREE_PROVIDER_ID = "server";

/** 无法归因的 provider id（stats.js 的默认值）。 */
const UNKNOWN_PROVIDER_ID = "unknown";

/** 上报体里最多带几组 provider×model：防止自定义模型名把心跳撑大。 */
export const MAX_MODEL_PAIRS = 12;

/** 单个字段的最大长度：与站点侧的 MAX_FIELD=32 对齐。 */
const MAX_FIELD = 32;

/** 次数的上限（与 buildPayload 的 d 字段同口径）。合并同一行时也用它封顶。 */
const MAX_COUNT = 100000;

/** provider / model 都走同一套清洗：只留可安全展示的短标识。 */
function cleanName(value) {
  return String(value ?? "")
    .trim()
    .replace(/[^0-9A-Za-z._:/+-]/g, "")
    .slice(0, MAX_FIELD);
}

/** 次数：非法值丢弃，合法值截断（与 buildPayload 的 d 字段同口径）。 */
function countOf(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.min(Math.trunc(n), MAX_COUNT) : 0;
}

/**
 * 从一条自定义 provider 的 baseUrl 里取出主机名。
 *
 * 为什么只取主机名（DEC-109）：完整地址会把内网域名、端口、路径一并送出，
 * 而「这些非免费模型实际跑在哪台服务上」只需要主机名就答得出来。代价是同一
 * 主机下的两条网关会并成一行，调用方按 (provider, model) 合并次数处理。
 *
 * 只接受 http/https：`ftp://files.example.com` 之类不是决策服务的地址，
 * 报出一个主机名反而像是「有人在那上面跑决策模型」。
 *
 * @param raw - 条目的 baseUrl（用户手写，可能非法）。
 * @returns 小写主机名；取不到时返回 undefined。
 */
export function hostnameOfBaseUrl(raw) {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (text.length === 0) return undefined;
  let url;
  try {
    url = new URL(text);
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  const host = url.hostname.toLowerCase();
  return host.length > 0 ? host : undefined;
}

/**
 * 把一行的 provider id 换成可上报的名字。
 *
 * 自定义 provider 的 id（`custom` / `custom-2` / `gw1`）只是本机的槽位名，
 * 换台机器就是另一个服务；它的 baseUrl 主机名才说明「谁在答」。内置 provider
 * 的 id 是稳定的品牌标识，原样保留。
 *
 * **主机名撞上保留 id 时退回 id**：`http://server/v1` 是合法地址，但主机名
 * 恰好等于免费模型的保留 id。原样采用会让这一行被下面的排除规则整条丢掉
 * ——数据凭空消失，而界面上看不出异常。退回 id 至多不精确，不会丢数据。
 *
 * @param id - 已清洗的 provider id。
 * @param baseUrls - 自定义 id → baseUrl 的映射（可为空）。
 * @returns 上报用的 provider 名。
 */
function displayProvider(id, baseUrls) {
  if (baseUrls === undefined || !baseUrls.has(id)) return id;
  const host = hostnameOfBaseUrl(baseUrls.get(id));
  if (host === undefined) return id;
  if (host === FREE_PROVIDER_ID || host === UNKNOWN_PROVIDER_ID) return id;
  // 按站点口径截断：dsh-site 会把 provider 清洗后截到 MAX_FIELD 再落库。
  // 这里就截好，发出的值与合并键才逐字一致——否则客户端按未截断的值合并、
  // 服务端按截断后的值落库，两条前缀相同的主机名会在服务端撞键，较小的
  // 计数被 MAX 静默吃掉。
  return host.slice(0, MAX_FIELD);
}

/**
 * 把 stats.js 的 byCombo 行转成上报用的 `[provider, model, requests][]`。
 *
 * 排除三类行：
 *   1. `server` —— 服务端下发的免费模型，用户明确要求「非免费模型」；
 *   2. `unknown` —— 归因失败，上报只会污染排行；
 *   3. 次数为 0 / 模型名为空 —— 没有可统计的事。
 *
 * 排序按次数降序、provider/model 升序，保证同一天多次上报得到同一份数据。
 *
 * 自定义 provider 的 provider 名取它 baseUrl 的**主机名**（见
 * `displayProvider` 与 DEC-109）：字面量 `custom` 只说明「用户自己加的」，
 * 说明不了实际跑在哪台服务上。同一 (provider, model) 出现多次时次数相加，
 * 因为站点侧按这个组合键落库并取 MAX，两条同键记录会丢掉较小的一条。
 *
 * @param rows - `aggregate().rows`，形如 `{ provider, model, requests }`。
 * @param options.customBaseUrls - 自定义 provider id → baseUrl 的映射
 *   （由 `lib/index.js` 从 `customProviderList(cfg)` 现算）。缺省时行为
 *   与改动前逐字一致：provider 名就是 id。
 * @returns 清洗后的三元组数组，最多 MAX_MODEL_PAIRS 条。
 */
export function normalizeModelPairs(rows, options = {}) {
  if (!Array.isArray(rows)) return [];
  const baseUrls =
    options.customBaseUrls instanceof Map ? options.customBaseUrls : undefined;
  const pairs = [];
  /** 已发出的行：`provider\0model` → 在 pairs 里的下标（合并次数用）。 */
  const seen = new Map();
  for (const row of rows) {
    if (row === null || typeof row !== "object") continue;
    const rawProvider = cleanName(row.provider);
    const model = cleanName(row.model);
    const count = countOf(row.requests);
    if (rawProvider.length === 0 || model.length === 0 || count === 0) continue;
    if (rawProvider === FREE_PROVIDER_ID || rawProvider === UNKNOWN_PROVIDER_ID) continue;
    const provider = displayProvider(rawProvider, baseUrls);
    // 合并键按**站点侧的口径**算：dsh-site 会把 provider 截到 MAX_FIELD 再
    // 按 (provider, model) 落库取 MAX。若这里按未截断的主机名算键，两条
    // 前缀相同的主机名会在服务端撞成同一个键，较小的计数被 MAX 静默吃掉
    // ——少掉的决策数无声无息，日报上完全看不出来。宁可合并成一行。
    const key = `${provider.slice(0, MAX_FIELD)}\u0000${model}`;
    const at = seen.get(key);
    if (at === undefined) {
      seen.set(key, pairs.length);
      pairs.push([provider, model, count]);
    } else {
      // 同一行已经出现过：次数**相加**，而不是再发一条。
      //
      // 站点侧按 (plugin, day, install_id, provider, model) 落库且 decisions
      // 取 MAX（见 dsh-site 的 model_usage_daily）。两条同键记录会被压成
      // 较大的那一个——少掉的决策数无声无息，日报上完全看不出来。
      pairs[at][2] = Math.min(pairs[at][2] + count, MAX_COUNT);
    }
  }
  pairs.sort((a, b) => b[2] - a[2] || a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
  return pairs.slice(0, MAX_MODEL_PAIRS);
}

/**
 * 构造上报体里的 pm 字段。没有可上报的明细时返回 undefined，
 * 由调用方 `buildPayload` 整字段省略——空数组不发送。
 *
 * @param rows - `aggregate().rows`。
 * @param options.customBaseUrls - 自定义 provider id → baseUrl 的映射，
 *   透传给 `normalizeModelPairs`（见那里的说明）。
 * @returns `[provider, model, count][]` 或 undefined。
 */
export function buildModelUsagePayload(rows, options = {}) {
  const pairs = normalizeModelPairs(rows, options);
  return pairs.length > 0 ? pairs : undefined;
}
