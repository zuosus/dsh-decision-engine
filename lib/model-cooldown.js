/**
 * 额度耗尽（credit / balance exhausted）路由的冷却判定 —— 纯函数层。
 *
 * ## 它解决什么
 *
 * 任务档位与子代理模型选择都会在多条 `provider/model` 之间挑一条。某条路由
 * 的账号余额耗尽时（例如 `419 insufficient balance`），挑中它只会得到一次
 * 失败：档位切换把会话切过去，请求立刻报错，用户还得手动改回来。
 *
 * 所以「这条路由刚才因为余额耗尽失败过」必须变成一条**有寿命的事实**：
 * 记住它，24 小时内不再挑它，到点自动恢复。
 *
 * ## 为什么判定要看 code 与文案，不能只看状态码
 *
 * 同一个 429 在不同服务商那里是两件事：
 *
 *   - OpenAI 的额度不足就是 `429 insufficient_quota`；
 *   - 限流也是 429（`rate limit exceeded`）。
 *
 * 只按状态码判，会把限流当成额度耗尽——限流几秒后就恢复，锁 24 小时等于
 * 自己把一条可用路由废掉一整天。反过来只认 419，就会漏掉 OpenAI 这种最
 * 常见的额度不足形态。因此判定是「结构化字段优先，文案兜底」：
 *
 *   status ∈ {402, 419}        → 额度耗尽（语义明确，不看文案）
 *   code ∈ {QUOTA, ACCOUNT_QUOTA} → 额度耗尽（宿主已归一）
 *   文案命中余额措辞            → 额度耗尽（没有结构化 code 时的兜底）
 *
 * 并且**否决项优先**：`RATE_LIMIT` / `AUTH` / `ABORTED` 一旦命中就直接判
 * 「不是额度耗尽」，压过文案匹配。网关常把两件事写进同一句
 *（"rate limit hit, check your balance"），按文案就会误锁一整天。
 *
 * ## 为什么是 24 小时滚动续期
 *
 * `until = 最近一次命中 + 24h`，不是「首次命中后满 24 小时就放行」。余额
 * 耗尽后 23 小时再撞一次，说明它仍然没恢复——从那一刻重新计时才符合
 * 「再给它一天」的语义；从首次算会让 23:59 的失败在 1 分钟后被忘掉。
 *
 * 本模块不 import 任何东西、不读时钟（时间一律由调用方传入），因此可以
 * 被裸 Node 直接单测（见 test/model-cooldown.test.js）。
 *
 * @module dsh-decision-engine/model-cooldown
 */

/** 冷却时长：24 小时。 */
export const COOLDOWN_MS = 24 * 60 * 60 * 1000;

/** 诊断文案的截断长度（落盘与界面都只用来辨认，不需要全文）。 */
const MAX_MESSAGE_CHARS = 200;

/**
 * 判定为「额度耗尽」的 HTTP 状态码。
 *
 * 419 是部分网关对「credit 用尽」的自定义码；402 是欠费的标准语义。
 * 刻意**不含 429**：429 主要是限流，额度不足那一半由 code / 文案判定。
 */
const BALANCE_STATUSES = Object.freeze([402, 419]);

/**
 * 宿主 `dsh-llm` 已归一的额度类 code。
 *
 * `QUOTA` 来自 `isQuotaExceededError()`（它认 `insufficient_quota` /
 * `insufficient_balance` / `out of credits` 等措辞），`ACCOUNT_QUOTA` 是
 * 账号级配额。两者语义都是「充钱才能继续」。
 */
const BALANCE_CODES = Object.freeze(["QUOTA", "ACCOUNT_QUOTA"]);

/**
 * 否决项 code：命中即判「不是额度耗尽」，压过文案匹配。
 *
 *   RATE_LIMIT  限流，几秒后自己恢复
 *   AUTH        鉴权失败，改 key 就好；锁 24 小时会掩盖真正的配置问题
 *   ABORTED     用户主动取消，与余额无关
 */
const VETO_CODES = Object.freeze(["RATE_LIMIT", "AUTH", "ABORTED"]);

/**
 * 余额耗尽的文案形态（与 `dsh-llm` 的 `isQuotaExceededError` 同口径）。
 *
 * 这里只认**明确指向余额**的措辞，不认泛化的 "error" / "failed"。
 */
const BALANCE_WORDING = [
  /\binsufficient[\s_-]+(?:quota|balance|credits?)\b/i,
  /\b(?:balance|credits?)[\s_-]+(?:exhausted|depleted)\b/i,
  /\bout[\s_-]+of[\s_-]+(?:credits?|budget)\b/i,
  /\bcredit[\s_-]+balance[\s_-]+(?:exhausted|insufficient|depleted)\b/i,
  /\b(?:quota|usage[\s_-]+limit)[\s_-]+(?:exceeded|exhausted|reached)\b/i,
];

/** 取一个有限整数状态码；不是数字就当没有。 */
function statusOf(value) {
  return typeof value === "number" && Number.isInteger(value) ? value : undefined;
}

/** 取一个非空 code 文本（大写归一，便于比较）。 */
function codeOf(value) {
  return typeof value === "string" && value.trim().length > 0 ? value.trim().toUpperCase() : undefined;
}

/** 截断诊断文案；非字符串返回 undefined。 */
function messageOf(value) {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (text.length === 0) return undefined;
  if (text.length <= MAX_MESSAGE_CHARS) return text;
  // 截断后的总长度（含省略号）也不许超过上限：上限是落盘与界面的契约，
  // 加个省略号就超 1 个字符，等于上限说了不算。
  return `${text.slice(0, MAX_MESSAGE_CHARS - 1)}…`;
}

/**
 * 这条失败是不是「额度耗尽」。
 *
 * 判定顺序固定为：否决 code → 状态码 → 额度 code → 文案。顺序即语义：
 * 结构化证据压过文本匹配，文本只是兜底。
 *
 * @param failure - 宿主 `agent/request-error` 的 `failure`（`{ message, code, status? }`）。
 * @returns 是否属于额度耗尽。畸形输入一律 false，绝不抛错。
 */
export function isBalanceExhaustion(failure) {
  if (failure === null || typeof failure !== "object") return false;
  const code = codeOf(failure.code);
  // 否决项优先：限流 / 鉴权 / 取消压过任何文案匹配。
  if (code !== undefined && VETO_CODES.includes(code)) return false;

  const status = statusOf(failure.status);
  if (status !== undefined && BALANCE_STATUSES.includes(status)) return true;
  if (code !== undefined && BALANCE_CODES.includes(code)) return true;

  const message = typeof failure.message === "string" ? failure.message : "";
  return BALANCE_WORDING.some((pattern) => pattern.test(message));
}

/**
 * 把一条失败整理成可落盘的诊断字段。
 *
 * 只保留「用户能据此判断该充值还是该改配置」的三项：状态码、宿主 code、
 * 截断后的文案。原文可能很长，也可能带着不该落盘的片段，因此截断。
 *
 * @param failure - 宿主 `agent/request-error` 的 `failure`。
 * @returns `{ balanceExhaustion, status?, code?, message? }`。
 */
export function classifyFailure(failure) {
  const status = statusOf(failure?.status);
  const code = typeof failure?.code === "string" && failure.code.length > 0 ? failure.code : undefined;
  const message = messageOf(failure?.message);
  return {
    balanceExhaustion: isBalanceExhaustion(failure),
    ...(status === undefined ? {} : { status }),
    ...(code === undefined ? {} : { code }),
    ...(message === undefined ? {} : { message }),
  };
}

/**
 * 一条路由的稳定键（provider 与 model 用 NUL 分隔）。
 *
 * 为什么不用 `/`：模型 id 本身可能带 `/`（聚合路由上的 `openai/gpt-4o`），
 * 用 `/` 拼会让 `a` + `b/c` 与 `a/b` + `c` 撞成同一个键。
 *
 * @param provider - provider id。
 * @param model - 模型 id。
 * @returns 键；任一侧缺失时返回空串（调用方按「无效」处理）。
 */
export function routeKey(provider, model) {
  const p = typeof provider === "string" ? provider.trim() : "";
  const m = typeof model === "string" ? model.trim() : "";
  if (p.length === 0 || m.length === 0) return "";
  return `${p}\u0000${m}`;
}

/**
 * 构造一条冷却记录。
 *
 * `until` 一律从**本次命中时间**重算（滚动续期），已有记录只贡献 `hits`。
 *
 * @param options - `{ provider, model, at, failure?, previous? }`。
 * @returns 冷却记录 `{ provider, model, at, until, hits, status?, code?, message? }`；
 *   provider/model 不合法时返回 undefined。
 */
export function cooldownEntryOf(options) {
  const provider = typeof options?.provider === "string" ? options.provider.trim() : "";
  const model = typeof options?.model === "string" ? options.model.trim() : "";
  if (provider.length === 0 || model.length === 0) return undefined;
  const at = Number.isFinite(options?.at) ? options.at : 0;
  const hits = Number.isInteger(options?.previous?.hits) && options.previous.hits > 0 ? options.previous.hits + 1 : 1;
  const { status, code, message } = classifyFailure(options?.failure);
  return {
    provider,
    model,
    at,
    until: at + COOLDOWN_MS,
    hits,
    ...(status === undefined ? {} : { status }),
    ...(code === undefined ? {} : { code }),
    ...(message === undefined ? {} : { message }),
  };
}

/**
 * 这条记录此刻是否仍在冷却。
 *
 * 边界取**严格大于**：`now === until` 即放行（满 24 小时就该恢复）。
 * 畸形记录返回 false——宁可放行，也不因一条坏数据永远锁死一条路由。
 *
 * @param entry - 冷却记录。
 * @param now - 当前时间（毫秒）。
 * @returns 是否仍在冷却。
 */
export function isCoolingDown(entry, now) {
  return remainingMs(entry, now) > 0;
}

/**
 * 距离恢复还有多少毫秒。
 *
 * @param entry - 冷却记录。
 * @param now - 当前时间（毫秒）。
 * @returns 剩余毫秒（过期或畸形返回 0，不给负数）。
 */
export function remainingMs(entry, now) {
  const until = Number(entry?.until);
  const current = Number(now);
  if (!Number.isFinite(until) || !Number.isFinite(current)) return 0;
  const left = until - current;
  return left > 0 ? left : 0;
}

/**
 * 丢掉已过期的记录（读盘时顺手清理，文件不会无界增长）。
 *
 * 不修改入参：返回新数组，调用方决定是否落盘。
 *
 * @param entries - 记录数组。
 * @param now - 当前时间（毫秒）。
 * @returns 仍未过期的记录。
 */
export function pruneEntries(entries, now) {
  if (!Array.isArray(entries)) return [];
  return entries.filter((entry) => isCoolingDown(entry, now));
}

/**
 * 剩余时间的可读文本。
 *
 * 分钟级取整：10 分钟不能显示成「0 小时」——那会让人以为已经恢复了。
 * 满 1 小时后按小时显示，带半小时精度（1.5 小时）。
 *
 * @param ms - 剩余毫秒。
 * @returns 形如「24 小时」「45 分钟」「即将恢复」。
 */
export function formatRemaining(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value <= 0) return "即将恢复";
  const minutes = Math.ceil(value / 60_000);
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.round((value / 3_600_000) * 10) / 10;
  return Number.isInteger(hours) ? `${hours} 小时` : `${hours} 小时`;
}
