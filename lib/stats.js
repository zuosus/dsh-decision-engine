/**
 * 统计与对比的纯计算模块。
 *
 * 这里只做纯函数：不读文件、不发请求、不依赖宿主。负责把原始记录归一化、
 * 按时间区间与 provider × model 等维度聚合，并产出用量与裁决统计。
 *
 * @module dsh-decision-engine/stats
 */

import { OUTCOME_LABELS, OUTCOME_MATRIX, OUTCOMES, outcomeOf } from "./outcomes.js";

export { OUTCOME_LABELS, OUTCOME_MATRIX, OUTCOMES, outcomeOf };

/** 预设时间范围。`custom` 表示用户自己给了起止时刻。 */
export const RANGE_PRESETS = ["today", "week", "month", "year", "custom"];

/** 预设范围的中文名（界面直接用，服务端下发避免前端抄一份）。 */
export const RANGE_LABELS = {
  today: "当日",
  week: "本周",
  month: "本月",
  year: "本年",
  custom: "自定义",
};

/**
 * token 数的来源标记。
 *
 * 用户必须能分清「这个数字是服务端报的还是估的」——两者混在一起时，
 * 一个自建服务（不报 usage）的数字会看起来和另一家的实测数字一样可信。
 */
export const TOKEN_SOURCES = {
  /** 服务端 usage 字段返回的精确值。 */
  api: "api",
  /** 本插件用估算器算出来的值。 */
  estimated: "estimated",
  /** 拿不到任何值（0）。 */
  unknown: "unknown",
  /**
   * 服务端明确没有返回这个计量值。
   *
   * 与 `unknown` 的区别：`unknown` 是「老记录没带来源字段」，`missing` 是
   * 「这次请求确实没有 output token 可用」。两者都不能当成 0 参与总量，
   * 但 `missing` 需要单独计数以便报告覆盖率。
   */
  missing: "missing",
};

/**
 * 记录所属的决策点模式。
 *
 * 与 `lib/decision-points.js` 的三态一致：`off` 不参与、`observe` 只记录、
 * `enforce` 真正生效。
 */
export const RECORD_MODES = ["observe", "enforce", "off", "unknown"];

/**
 * 归一化记录的模式字段。
 *
 * 非法值一律降级成 `unknown`，而不是猜一个。
 *
 * @param value - 原始模式值。
 * @returns `observe` / `enforce` / `off` / `unknown`。
 */
export function normalizeMode(value) {
  return RECORD_MODES.includes(value) ? value : "unknown";
}

/**
 * 造一条统计记录。
 *
 * 这是唯一的写入端构造入口：字段口径在这里定死，别处不再各算一套。
 *
 * @param options - 字段：
 *   - `ts`  ISO 时间串（默认现在）。
 *   - `provider` / `model`  维度。
 *   - `point`  决策点 id。
 *   - `mode`  决策点模式（observe / enforce / off）。
 *   - `action` / `detail`  裁决与原因。
 *   - `cached`  是否命中缓存。
 *   - `degraded`  是否降级。
 *   - `inputTokens` / `outputTokens`  实际消耗。
 *   - `inputSource` / `outputSource`  上面两个数字的来源。
 *   - `durationMs`  端到端耗时。
 *   - `baseInputTokens` / `baseOutputTokens` / `baseDurationMs`  兼容字段。
 * @returns 记录对象（字段齐整，可直接 JSON 化）。
 */
export function buildRecord(options = {}) {
  const num = (value) => (typeof value === "number" && Number.isFinite(value) ? value : 0);
  const source = (value) =>
    TOKEN_SOURCES[value] === TOKEN_SOURCES.api ||
    TOKEN_SOURCES[value] === TOKEN_SOURCES.estimated ||
    TOKEN_SOURCES[value] === TOKEN_SOURCES.missing
      ? value
      : TOKEN_SOURCES.unknown;
  const inputTokens = num(options.inputTokens);
  const outputTokens = num(options.outputTokens);
  const durationMs = num(options.durationMs);
  // 兼容字段：缺省时跟随实际值，保持既有记录的字段形态。
  const baseInputTokens =
    options.baseInputTokens === undefined ? inputTokens : num(options.baseInputTokens);
  const baseOutputTokens =
    options.baseOutputTokens === undefined ? outputTokens : num(options.baseOutputTokens);
  const baseDurationMs =
    options.baseDurationMs === undefined ? durationMs : num(options.baseDurationMs);
  return {
    ts: typeof options.ts === "string" ? options.ts : new Date().toISOString(),
    provider: typeof options.provider === "string" && options.provider.length > 0 ? options.provider : "unknown",
    model: typeof options.model === "string" && options.model.length > 0 ? options.model : "unknown",
    point: typeof options.point === "string" && options.point.length > 0 ? options.point : "unknown",
    // 模式字段：老记录没有时为 unknown。
    mode: normalizeMode(options.mode),
    action: typeof options.action === "string" ? options.action : "",
    detail: typeof options.detail === "string" ? options.detail : "",
    cached: options.cached === true,
    degraded: options.degraded === true,
    // 这条记录来自「免费模型兜底」（backup model）：provider 已经能说明
    // 「是谁答的」，这个标记说明「为什么换人」。可缺省——老记录没有它。
    ...(options.backup === true ? { backup: true } : {}),
    inputTokens,
    outputTokens,
    durationMs,
    baseInputTokens,
    baseOutputTokens,
    baseDurationMs,
    inputSource: source(options.inputSource),
    outputSource: source(options.outputSource),
    /**
     * output token 未知。
     *
     * 此前 `outputTokens` 缺失时被写成 0、来源却标 estimated——等于把一个
     * 「不知道」伪装成「测得 0」，总量被系统性低估。现在显式带一个标记，
     * 聚合时**不把未知值加进已知总量**，只累计未计量条数，界面再报覆盖率。
     */
    outputTokensMissing:
      options.outputTokensMissing === true || options.outputSource === "missing",
  };
}

/**
 * 一天的毫秒数。
 *
 * 用 `Date` 的本地时间语义做加减（`setDate` / `setHours`），而不是
 * `24 * 3600 * 1000`：后者在有夏令时的时区上会让「当日」变成 23 或 25 小时。
 */
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * 把「年-月-日 时:分」解析成本地时间的时刻。
 *
 * `Date` 构造器对 `YYYY-MM-DDTHH:mm` 的解析在 ES 规范里是**本地时间**，
 * 而 `YYYY-MM-DD`（不带时间）会被当成 UTC——两者差一个时区，跨时区部署时
 * 「当日 00:00」会差一整天。因此这里**手工拆字段**再 `new Date(y, m-1, d, …)`，
 * 语义完全由本函数说了算，不依赖引擎的字符串解析细节。
 *
 * @param value - `YYYY-MM-DDTHH:mm` 或 `YYYY-MM-DD HH:mm` 形态的字符串。
 * @returns 本地时刻；解析失败返回 undefined。
 */
export function parseLocalDateTime(value) {
  if (typeof value !== "string") return undefined;
  const matched = value
    .trim()
    .match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/);
  if (matched === null) return undefined;
  const [, year, month, day, hour, minute, second] = matched;
  const y = Number(year);
  const mo = Number(month) - 1;
  const d = Number(day);
  const h = Number(hour ?? "0");
  const mi = Number(minute ?? "0");
  const s = Number(second ?? "0");
  // 月/日越界会让 Date 静默滚到下个月（例如 2 月 31 日 → 3 月 3 日），
  // 这种「看起来正常」的越界比直接报错更难发现，因此显式校验。
  if (mo < 0 || mo > 11 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59) return undefined;
  const date = new Date(y, mo, d, h, mi, s, 0);
  if (Number.isNaN(date.getTime())) return undefined;
  // 回读一遍：挡住「2 月 31 日」这类会被 Date 静默进位的输入。
  if (date.getFullYear() !== y || date.getMonth() !== mo || date.getDate() !== d) return undefined;
  return date;
}

/**
 * 把一个时刻规整到当天 00:00（本地时间）。
 *
 * @param date - 任意时刻。
 * @returns 当天 00:00:00.000 的时刻。
 */
function startOfDay(date) {
  const out = new Date(date.getTime());
  out.setHours(0, 0, 0, 0);
  return out;
}

/**
 * 本周周一 00:00（本地时间）。
 *
 * `getDay()` 里 0 是周日，因此周一需要减 1。这个偏移用 `setDate` 做，
 * 跨月跨年由 Date 自己处理。
 *
 * @param date - 任意时刻。
 * @returns 本周周一 00:00 的时刻。
 */
function startOfWeek(date) {
  const out = startOfDay(date);
  const weekday = out.getDay();
  const offset = weekday === 0 ? 6 : weekday - 1;
  out.setDate(out.getDate() - offset);
  return out;
}

/**
 * 本月 1 日 00:00（本地时间）。
 *
 * @param date - 任意时刻。
 * @returns 本月 1 日 00:00 的时刻。
 */
function startOfMonth(date) {
  const out = startOfDay(date);
  out.setDate(1);
  return out;
}

/**
 * 本年 1 月 1 日 00:00（本地时间）。
 *
 * @param date - 任意时刻。
 * @returns 本年 1 月 1 日 00:00 的时刻。
 */
function startOfYear(date) {
  const out = startOfDay(date);
  out.setMonth(0, 1);
  return out;
}

/**
 * 把范围请求解析成具体的时间区间。
 *
 * 区间统一用**左闭右开** `[start, end)`：
 *
 *   - 「当日 00:00-24:00」= 今天 00:00 到明天 00:00；
 *   - 「本周周一至周日」= 本周一 00:00 到下周一 00:00（周日整天都在里面）；
 *   - 「自定义」精确到分钟：结束时刻按「含该整分钟」处理，因此 end 取该
 *     分钟的下一分钟起点。
 *
 * 左闭右开还有个好处：相邻区间（本月 → 本年）不会在边界上重复计入同一条
 * 记录，而闭区间会。
 *
 * @param options.preset - `RANGE_PRESETS` 之一；非法值按 `today` 处理。
 * @param options.start - 自定义起始（`YYYY-MM-DDTHH:mm`）。
 * @param options.end - 自定义结束（`YYYY-MM-DDTHH:mm`）。
 * @param options.now - 「当前时刻」，便于测试注入固定时间。
 * @returns `{ preset, label, start, end, startMs, endMs, valid, error }`。
 */
export function resolveRange(options = {}, now = new Date()) {
  const requested = typeof options.preset === "string" ? options.preset : "today";
  const preset = RANGE_PRESETS.includes(requested) ? requested : "today";
  const base = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();

  if (preset === "custom") {
    const start = parseLocalDateTime(options.start);
    const end = parseLocalDateTime(options.end);
    if (start === undefined || end === undefined) {
      return {
        preset,
        label: RANGE_LABELS.custom,
        start: undefined,
        end: undefined,
        startMs: 0,
        endMs: 0,
        valid: false,
        error: "自定义范围需要合法的起止时间（YYYY-MM-DDTHH:mm）",
      };
    }
    // 结束时刻按「含该整分钟」处理：用户填 12:30 表示到 12:30:59.999 为止。
    const endExclusive = new Date(end.getTime() + 60 * 1000);
    if (endExclusive.getTime() <= start.getTime()) {
      return {
        preset,
        label: RANGE_LABELS.custom,
        start,
        end: endExclusive,
        startMs: start.getTime(),
        endMs: endExclusive.getTime(),
        valid: false,
        error: "结束时间必须晚于开始时间",
      };
    }
    return {
      preset,
      label: RANGE_LABELS.custom,
      start,
      end: endExclusive,
      startMs: start.getTime(),
      endMs: endExclusive.getTime(),
      valid: true,
      error: "",
    };
  }

  let start;
  let end;
  if (preset === "week") {
    start = startOfWeek(base);
    end = new Date(start.getTime());
    end.setDate(end.getDate() + 7);
  } else if (preset === "month") {
    start = startOfMonth(base);
    end = new Date(start.getTime());
    end.setMonth(end.getMonth() + 1);
  } else if (preset === "year") {
    start = startOfYear(base);
    end = new Date(start.getTime());
    end.setFullYear(end.getFullYear() + 1);
  } else {
    start = startOfDay(base);
    end = new Date(start.getTime() + DAY_MS);
    // 用 setDate 而不是 +DAY_MS：夏令时切换日当天的长度可能不是 24 小时。
    end = new Date(start.getTime());
    end.setDate(end.getDate() + 1);
  }
  return {
    preset,
    label: RANGE_LABELS[preset] ?? RANGE_LABELS.today,
    start,
    end,
    startMs: start.getTime(),
    endMs: end.getTime(),
    valid: true,
    error: "",
  };
}

/**
 * 一条统计记录的**规范化**形状。
 *
 * 写入端与读取端都走它：字段缺失时补零，而不是让 `undefined` 渗进聚合
 * 运算里变成 NaN。NaN 出现在统计指标上时，界面显示的是空白或
 * `NaN%`——那是很难自查的一类数字错误。
 */
function normalizeRecord(raw) {
  const ts = typeof raw?.ts === "string" ? Date.parse(raw.ts) : Number.NaN;
  const num = (value) => (typeof value === "number" && Number.isFinite(value) ? value : 0);
  const provider = typeof raw?.provider === "string" && raw.provider.length > 0 ? raw.provider : "unknown";
  const model = typeof raw?.model === "string" && raw.model.length > 0 ? raw.model : "unknown";
  return {
    ts: Number.isNaN(ts) ? 0 : ts,
    provider,
    model,
    point: typeof raw?.point === "string" && raw.point.length > 0 ? raw.point : "unknown",
    // 老记录没有 mode → unknown。
    mode: normalizeMode(raw?.mode),
    action: typeof raw?.action === "string" ? raw.action : "",
    cached: raw?.cached === true,
    degraded: raw?.degraded === true,
    // 兜底标记：老记录没有这个字段，读端一律按 false 处理。
    backup: raw?.backup === true,
    detail: typeof raw?.detail === "string" ? raw.detail : "",
    inputTokens: num(raw?.inputTokens),
    outputTokens: num(raw?.outputTokens),
    durationMs: num(raw?.durationMs),
    baseInputTokens: num(raw?.baseInputTokens),
    baseOutputTokens: num(raw?.baseOutputTokens),
    baseDurationMs: num(raw?.baseDurationMs),
    inputSource: typeof raw?.inputSource === "string" ? raw.inputSource : "unknown",
    outputSource: typeof raw?.outputSource === "string" ? raw.outputSource : "unknown",
    outputTokensMissing:
      raw?.outputTokensMissing === true || raw?.outputSource === "missing",
    /** 缓存命中的兼容标记。 */
    baselineEstimated: raw?.baselineEstimated === true,
    // 预拼的「provider\0model」组合键：在归一化时算一次即可。
    // 前缀 `\u0000` 保证它不会与被当作记录字段读取的键撞名。
    comboKey: `${provider}\u0000${model}`,
  };
}

/**
 * 判断一条记录是否落在区间内（左闭右开）。
 *
 * @param record - 原始记录。
 * @param range - `resolveRange()` 的结果。
 * @returns 是否在区间内。
 */
export function isInRange(record, range) {
  const ts = normalizeRecord(record).ts;
  if (ts === 0) return false;
  return ts >= range.startMs && ts < range.endMs;
}

/**
 * 把一组记录累加成一个「桶」。
 *
 * **降级记录单独计数，不进用量口径。**
 *
 * 降级（超时、鉴权失败、端点 404……）的这次决策：
 *
 *   - 没有拿到任何模型答案 → 没有 token 可统计；
 *   - 也没有裁决 → 在裁决分账里属于「未裁决」；
 *   - 但它确实花掉了等待时间（实测 280 次降级共 35 分钟，其中 124 次是
 *     8 秒超时）——这段时间是真实成本，只是它**不是**「一次模型请求的耗时」。
 *
 * 因此降级记录累加到 `degraded` 与 `degradedDurationMs` 两个**独立**字段，
 * 不混进 `requests` / `durationMs`。混进去的话，「均耗时」的分母会多出
 * 一批根本没得到回答的请求，数字就不再是「一次请求多快」。
 *
 * @param bucket - 累加目标（原地修改）。
 * @param record - 已规范化的记录。
 */
function accumulate(bucket, record) {
  // 「尝试」= 发出去（或准备发出去）的每一次，含降级；「请求」= 拿到回答的
  // 那部分。两者分开后，趋势图与汇总表可以用同一个分母对账：
  //   attempts = requests + degraded
  bucket.attempts += 1;
  if (record.degraded === true) {
    bucket.degraded += 1;
    bucket.degradedDurationMs += record.durationMs;
    return;
  }
  bucket.requests += 1;
  if (record.cached === true) bucket.cached += 1;
  bucket.inputTokens += record.inputTokens;
  if (record.outputTokensMissing === true) {
    // 未知值不进入已知总量，只计数；界面据此报「N 条未计量」。
    bucket.outputTokensUnmeasured += 1;
  } else {
    bucket.outputTokens += record.outputTokens;
  }
  bucket.durationMs += record.durationMs;
}

/**
 * 把桶清零（原地）。
 *
 * 重新累加前必须先清零——否则旧值会被再加一遍，数字直接翻倍。
 *
 * @param bucket - 累加桶。
 */
function resetBucket(bucket) {
  const fresh = emptyBucket();
  for (const key of Object.keys(fresh)) bucket[key] = fresh[key];
}

/**
 * 造一个空的累加桶。
 *
 * @returns 桶。
 */
function emptyBucket() {
  return {
    /** 尝试次数 = requests + degraded；对账用。 */
    attempts: 0,
    requests: 0,
    cached: 0,
    degraded: 0,
    /** 降级累计等待耗时（不进「总耗时」，见 accumulate 的说明）。 */
    degradedDurationMs: 0,
    inputTokens: 0,
    outputTokens: 0,
    /** output token 未知的记录数（不进入 outputTokens，见 accumulate）。 */
    outputTokensUnmeasured: 0,
    durationMs: 0,
  };
}

/**
 * 造一个空的「裁决分账桶」。
 *
 * 三格之外另有一个 `none`：表示「这次没有裁决」（模型降级、答案形状
 * 不符、点被关掉）。它**不是**第四种裁决——降级时插件根本没有改变
 * 任何行为，把它算成「放行」会虚增放行次数，算成「拦截」会虚增拦截
 * 次数，两者都是错的。所以它单列一格，界面上明确写出「未裁决」。
 *
 * @returns 桶。
 */
function emptyOutcomeBucket() {
  return {
    allow: 0,
    ask: 0,
    reject: 0,
    none: 0,
  };
}

/**
 * 把一次裁决记进桶。
 *
 * @param bucket - 累加目标（原地修改）。
 * @param outcome - `outcomeOf()` 的结果。
 */
function accumulateOutcome(bucket, outcome) {
  if (outcome === "allow" || outcome === "ask" || outcome === "reject") {
    bucket[outcome] += 1;
    return;
  }
  bucket.none += 1;
}

/**
 * 把桶整理成对外的形状：补上平均值等派生指标。
 *
 * @param bucket - 累加桶。
 * @returns 对外字段。
 */
function finalizeBucket(bucket) {
  /**
   * 「平均」一律按**真实请求**算，不含缓存命中。
   *
   * 缓存命中的那次没有发请求：token 是 0、耗时也是 0。把它算进分母，
   * 「平均耗时」会随着命中率升高而变好看——那说的就不是「一次请求多快」，
   * 而是「我们有多久没请求」，两个意思混在一个数字里，最容易被误读。
   * 需求原话是「每次请求从发起至完整响应的端到端耗时」，缓存命中根本没有
   * 这段过程，所以它不该出现在分母里。
   */
  const realRequests = Math.max(0, bucket.requests - bucket.cached);
  /** 有 output 计量的真实请求：平均 output 的分母不能把未知值当 0。 */
  const measuredRequests = Math.max(0, realRequests - bucket.outputTokensUnmeasured);
  return {
    attempts: bucket.attempts,
    requests: bucket.requests,
    realRequests,
    cached: bucket.cached,
    degraded: bucket.degraded,
    /** 降级累计等待耗时（与「总耗时」分开，见 accumulate 的说明）。 */
    degradedDurationMs: bucket.degradedDurationMs,
    inputTokens: bucket.inputTokens,
    outputTokens: bucket.outputTokens,
    /** output token 未能计量的记录数；>0 时总量是「已知部分」。 */
    outputTokensUnmeasured: bucket.outputTokensUnmeasured,
    /** 有 output 计量的真实请求数（= realRequests - 未计量）。 */
    measuredRequests,
    totalTokens: bucket.inputTokens + bucket.outputTokens,
    durationMs: bucket.durationMs,
    avgDurationMs: realRequests === 0 ? 0 : Math.round(bucket.durationMs / realRequests),
    avgInputTokens: realRequests === 0 ? 0 : Math.round(bucket.inputTokens / realRequests),
    avgOutputTokens: measuredRequests === 0 ? 0 : Math.round(bucket.outputTokens / measuredRequests),
  };
}

/**
 * 按指标排序对比表。
 *
 * 支持的 `key`：inputTokens / outputTokens / totalTokens / durationMs /
 * avgDurationMs / requests。
 *
 * 未知键一律按 `inputTokens` 排——排序写错不该让整张表乱序。
 *
 * @param rows - 对比表。
 * @param key - 排序字段。
 * @param direction - `desc`（默认）或 `asc`。
 * @returns 排序后的**新**数组（不改原数组）。
 */
/**
 * 允许排序的字段白名单。
 *
 * 提到模块级：过去每次调用都新建一个 13 元素的 Set。统计页一次刷新会按
 * 三四列各排一遍，这些 Set 全部立刻变成垃圾。白名单是常量，没有理由重建。
 */
const SORTABLE_FIELDS = new Set([
  "inputTokens",
  "outputTokens",
  "totalTokens",
  "durationMs",
  "avgDurationMs",
  "requests",
]);

export function sortRows(rows, key, direction = "desc") {
  const field = SORTABLE_FIELDS.has(key) ? key : "inputTokens";
  const sign = direction === "asc" ? 1 : -1;
  return [...rows].sort((a, b) => {
    const left = Number(a[field] ?? 0);
    const right = Number(b[field] ?? 0);
    if (left === right) {
      // 同值时按 provider/model 排，保证顺序稳定（不稳定的排序会让界面
      // 每次刷新都换顺序，用户以为数字在动）。
      const byProvider = String(a.provider ?? "").localeCompare(String(b.provider ?? ""));
      if (byProvider !== 0) return byProvider;
      return String(a.model ?? "").localeCompare(String(b.model ?? ""));
    }
    return (left - right) * sign;
  });
}

/**
 * 统计与对比的主入口。
 *
 * @param records - 原始记录数组（不限于区间内的，函数内部自己筛）。
 * @param range - `resolveRange()` 的结果。
 * @returns
 *   - `range`：区间信息（含标签与起止 ISO 字符串）
 *   - `totals`：全量汇总
 *   - `rows`：provider × model 的对比表
 *   - `byProvider`：只按 provider 汇总
 *   - `byPoint`：按决策点汇总
 */
/**
 * 走势图的分桶粒度：按区间长度自适应。
 *
 * 三个候选，各自对应一种阅读场景：
 *   hour  区间 ≤ 2 天：按小时看「今天什么时候最忙」。
 *   day   区间 ≤ 62 天：按天看「这一周/这个月的节奏」。
 *   month 更长：按月，年内四个季度各花了多少。
 *
 * 上界不是随便取的：一个桶至少要有可读的宽度，而统计页的走势图
 * 只有几百像素宽；超过 62 个桶就挤成一片，读的人只看到噪声。
 *
 * @param spanMs - 区间长度（毫秒）。
 * @returns `hour` | `day` | `month`
 */
export function pickBucket(spanMs) {
  const HOUR = 3600 * 1000;
  const DAY = 24 * HOUR;
  if (spanMs <= 2 * DAY) return "hour";
  if (spanMs <= 62 * DAY) return "day";
  return "month";
}

/**
 * 把一个时刻归到它所属的桶（本地时区）。
 *
 * 为什么按**本地**时间切桶而不是 UTC：用户看的是「今天哪几个小时忙」，
 * 而「今天」是他所在时区的今天。按 UTC 切会让东八区的用户在早上 8 点
 * 之前看到的前一天数据错位成「今天」——这种偏差不会报错，只会让图
 * 看起来「和表格对不上」。
 *
 * 月桶用 `YYYY-MM` 作键；小时/天桶用本地时间构造的 Date 的 ISO 片段，
 * 保证同一个本地时刻永远落进同一个桶。
 *
 * @param ts - 毫秒时间戳。
 * @param bucket - `pickBucket()` 的结果。
 * @returns 桶键（可排序的字符串）。
 */
export function bucketKey(ts, bucket) {
  const date = new Date(ts);
  if (bucket === "month") {
    // getMonth() 是 0 基，补 1 再补零，保证 `2026-03` 这种键按字符串排也对。
    const month = String(date.getMonth() + 1).padStart(2, "0");
    return `${date.getFullYear()}-${month}`;
  }
  const day = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  if (bucket === "day") return day;
  return `${day}T${String(date.getHours()).padStart(2, "0")}`;
}

/**
 * 把一个桶键解析回该桶**起点**的毫秒时间戳（本地时区）。
 *
 * `bucketKey(ts, bucket)` 的反向操作，且必须严格互逆：对任意 ts，
 * `bucketStartMs(bucketKey(ts, bucket), bucket) <= ts`，并且解析出的起点
 * 再喂回 `bucketKey` 必须得到同一个键。做不到这一点的输入（格式不认识、
 * 日期越界、本地时区里不存在的那一刻）一律返回 NaN，让调用方走退化分支，
 * 而不是猜一个时刻——猜出来的起点差一小时，`futureStartIndex` 的虚线边界
 * 就会错一格，而图上完全看不出来。
 *
 * 为什么手工拆字段再 `new Date(y, m-1, d, h)`：`Date.parse("2026-11-10")`
 * 会把**不带时间**的日期按 UTC 零点解析（ES 规范如此），东八区解出来是
 * 本地早上 8 点——比日桶真实起点晚 8 个小时，正好吞掉当天前 8 个未来桶。
 * 与 `parseLocalDateTime` 是同一个坑，见它上方的注释。
 *
 * @param key - `bucketKey()` 产出的键（`2026-11` / `2026-11-10` / `2026-11-10T14`）。
 * @param bucket - `pickBucket()` 的结果，决定按哪种格式解析。
 * @returns 桶起点的毫秒时间戳；无法识别时 `NaN`。
 */
export function bucketStartMs(key, bucket) {
  if (typeof key !== "string") return Number.NaN;
  let matched = null;
  if (bucket === "month") matched = key.match(/^(\d{4})-(\d{2})$/);
  else if (bucket === "day") matched = key.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  else if (bucket === "hour") matched = key.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2})$/);
  else return Number.NaN;
  if (matched === null) return Number.NaN;

  const y = Number(matched[1]);
  const mo = Number(matched[2]) - 1;
  const d = bucket === "month" ? 1 : Number(matched[3]);
  const h = bucket === "hour" ? Number(matched[4]) : 0;
  // 字段越界先拦一道：月 00/13、日 00/35、小时 24 都不是 `bucketKey` 会
  // 产出的键，落到 `new Date` 会被静默进位成相邻的合法时刻。
  if (mo < 0 || mo > 11 || d < 1 || d > 31 || h < 0 || h > 23) return Number.NaN;
  const date = new Date(y, mo, d, h, 0, 0, 0);
  const ms = date.getTime();
  if (Number.isNaN(ms)) return Number.NaN;
  // 回读校验（与 `parseLocalDateTime` 同一手法）：进位后的字段必须仍是原值，
  // 挡两类输入——「2 月 31 日」这类被 Date 滚进下个月的假键，以及年 0000-0099
  // （`new Date(5, …)` 会被映射到 1905 年）；日/月桶还顺带挡住本地时区里
  // 不存在的 00:00 / 0 时（历史上的夏令时切换），解析不回来就宁可 NaN。
  if (
    date.getFullYear() !== y ||
    date.getMonth() !== mo ||
    date.getDate() !== d ||
    date.getHours() !== h
  ) {
    return Number.NaN;
  }
  return ms;
}

/**
 * 为区间生成**连续**的桶键序列（含空桶）。
 *
 * 这一步是走势图能不能读的关键。只返回「有记录的那些桶」会得到一个
 * 骗人的图：周一有 100 次、周五有 100 次，中间三天没请求，折线却会
 * 把周一直连到周五——看上去像是「一直在稳定请求」。
 *
 * 空桶补 0 让「没有请求」在图上真的表现为**掉到零**，这才是那三天的
 * 事实。代价是长区间要生成很多键，所以桶粒度上面已经按区间收敛过了。
 *
 * @param range - `resolveRange()` 的结果。
 * @param bucket - `pickBucket()` 的结果。
 * @returns 桶键数组，从区间起点到终点。
 */
export function bucketKeys(range, bucket) {
  const keys = [];
  const start = range.startMs;
  const end = range.endMs;
  if (!(end > start)) return keys;
  const cursor = new Date(start);
  // 上限兜底：异常区间（比如手填了一个横跨百年的自定义范围）不该让
  // 服务端在这里生成几十万个键。超过上限就返回空序列，界面显示的是
  // 「这段区间太长了，换短一点看」而不是卡死。
  const MAX_KEYS = 400;
  if (bucket === "month") {
    cursor.setDate(1);
    cursor.setHours(0, 0, 0, 0);
    while (cursor.getTime() < end && keys.length < MAX_KEYS) {
      keys.push(bucketKey(cursor.getTime(), "month"));
      cursor.setMonth(cursor.getMonth() + 1);
    }
    return keys;
  }
  if (bucket === "day") {
    cursor.setHours(0, 0, 0, 0);
    while (cursor.getTime() < end && keys.length < MAX_KEYS) {
      keys.push(bucketKey(cursor.getTime(), "day"));
      cursor.setDate(cursor.getDate() + 1);
    }
    return keys;
  }
  cursor.setMinutes(0, 0, 0);
  while (cursor.getTime() < end && keys.length < MAX_KEYS) {
    keys.push(bucketKey(cursor.getTime(), "hour"));
    cursor.setHours(cursor.getHours() + 1);
  }
  return keys;
}

/**
 * 找出「第一个还没开始的桶」的下标——`series.nowIndex` 就在这里算。
 *
 * 判定只看桶**起点**：`bucketStartMs(key) > nowMs` 才算未来。为什么不用
 * 桶终点：进行中的桶（起点 ≤ now < 终点）里已经有真实数据了，而它的终点
 * 永远晚于 now——按终点判定会把正在进行的这一格划进未来段，图上最后一段
 * 真实折线被画成虚线，读者以为「还没发生」，其实那就是刚刚发生的事。
 * 起点判定则天然满足「严格大于」：now 恰好等于桶起点时该桶已开始，算过去。
 *
 * 为什么必须在**服务端**算好下发：前端手上只有桶键字符串与全 0 的序列，
 * 不知道「现在」是几点；让它自己解析键再比较，时间运算就出现了第二处，
 * 解析口径（本地时区、补零、夏令时）只要与服务端差一点，虚线边界就漂移，
 * 而漂移表现为「图看着还挺正常」，是最难排查的一类错。本仓库的原则是
 * 时间运算只在服务端出现一次（见 `buildSeries` 与 `aggregate` 里的注释），
 * 这里就是那条原则在未来段上的落点。
 *
 * 复杂度 O(n)：桶键按时间升序（`bucketKeys` 保证），找到第一个起点晚于
 * now 的键立即返回。遇到解析不了的键**立即放弃整段判断**，返回
 * `buckets.length`（=「没有未来段」），而不是返回出错位置：非法键之前的
 * 桶都已确认是过去（否则早已从循环返回），之后的桶却无法归类——返回
 * 出错位置等于把「说不清」画成「还没发生」，前端会凭空画出一段假虚线；
 * 返回 length 至多是虚线缺席，图上不出现编造的内容。宁可没有，不可造假
 * ——键不认识往往意味着生成端与解析端版本没对齐，猜出来的分界线比没有
 * 分界线更危险。
 *
 * @param buckets - `bucketKeys()` 产出的、按时间升序的桶键数组。
 * @param bucket - `pickBucket()` 的结果，决定键格式。
 * @param nowMs - 「现在」的毫秒时间戳；非有限数字按退化处理。
 * @returns 第一个未来桶的下标；全段都是过去（或退化情况）为 `buckets.length`，
 *   全段都在未来为 0。
 */
export function futureStartIndex(buckets, bucket, nowMs) {
  const list = Array.isArray(buckets) ? buckets : [];
  if (typeof nowMs !== "number" || !Number.isFinite(nowMs)) return list.length;
  for (let i = 0; i < list.length; i++) {
    const start = bucketStartMs(list[i], bucket);
    if (Number.isNaN(start)) return list.length;
    if (start > nowMs) return i;
  }
  return list.length;
}

/**
 * 把 buildSeries 的 `now` 参数规整成毫秒数。
 *
 * 接受 `Date` 或毫秒数；两者之外的值（含无效 Date、NaN、字符串）退回系统
 * 时钟——与 `resolveRange` 对 `now` 的容忍方式一致：宁可多算一毫秒的偏差，
 * 也不要因为一个坏参数让整个统计接口 500。
 *
 * @param now - `Date` 或毫秒时间戳。
 * @returns 毫秒时间戳。
 */
function toNowMs(now) {
  if (now instanceof Date && !Number.isNaN(now.getTime())) return now.getTime();
  if (typeof now === "number" && Number.isFinite(now)) return now;
  return Date.now();
}

/**
 * 构造走势序列。
 *
 * 每条序列都是与 `buckets` **等长且同序**的数组，界面按索引对齐即可，
 * 不需要再做任何时间运算——时间运算只在这里出现一次。
 *
 * 序列的选择直接对应统计页要回答的问题：
 *   requests  请求次数：量有多大、忙不忙
 *   input      input token：钱主要花在哪（input 通常远大于 output）
 *   output     output token
 *   durationMs 总耗时
 *   allow / ask / reject  裁决随时间的构成
 *
 * 序列尾部可能带一段**还没开始**的桶：`resolveRange` 的区间上界经常落在
 * 未来（「当日」到明天 0 点、「本年」到年末）。那段桶的 0 与「已经发生、
 * 真的没有请求」的 0 是两种不同的事实，画成同一条实线就是在骗人，所以
 * 这里随序列一起下发 `nowIndex`（判定只看桶起点、为什么必须在服务端算，
 * 见 `futureStartIndex`）。
 *
 * @param records - 区间内已归一化的记录。
 * @param range - `resolveRange()` 的结果。
 * @param now - 判定「哪些桶还没开始」的基准时刻（`Date` 或毫秒）；
 *   省略时取当前时间。坏参数同样退回系统时钟（见 `toNowMs`）。
 * @returns `{ bucket, buckets, series, total, nowIndex }`
 */
export function buildSeries(records, range, now = new Date()) {
  const spanMs = Math.max(0, (range.endMs ?? 0) - (range.startMs ?? 0));
  const bucket = pickBucket(spanMs);
  const buckets = bucketKeys(range, bucket);
  /** 桶键 → 索引，避免每个记录都去 buckets 里线性找一遍。 */
  const indexOf = new Map();
  buckets.forEach((key, index) => indexOf.set(key, index));

  const series = {
    /** 尝试次数（含降级）；与 totals.attempts 同口径。 */
    attempts: new Array(buckets.length).fill(0),
    /** 拿到回答的请求数（不含降级）；与 totals.requests 同口径。 */
    requests: new Array(buckets.length).fill(0),
    /** 降级次数；与 totals.degraded 同口径。 */
    degraded: new Array(buckets.length).fill(0),
    inputTokens: new Array(buckets.length).fill(0),
    outputTokens: new Array(buckets.length).fill(0),
    /** 该桶里 output token 未知的记录数（不进入 outputTokens）。 */
    outputTokensUnmeasured: new Array(buckets.length).fill(0),
    /** 已回答请求的耗时（不含降级）；与 totals.durationMs 同口径。 */
    durationMs: new Array(buckets.length).fill(0),
    /** 降级累计等待耗时；与 totals.degradedDurationMs 同口径。 */
    degradedDurationMs: new Array(buckets.length).fill(0),
    allow: new Array(buckets.length).fill(0),
    ask: new Array(buckets.length).fill(0),
    reject: new Array(buckets.length).fill(0),
    none: new Array(buckets.length).fill(0),
  };

  for (const record of Array.isArray(records) ? records : []) {
    if (record.ts === 0) continue;
    const index = indexOf.get(bucketKey(record.ts, bucket));
    // 落在区间外的记录（理论上已被筛掉）直接跳过：宁少一个点，
    // 也不要把它的值塞进错误的桶里——那会让图与表对不上。
    if (index === undefined) continue;
    series.attempts[index] += 1;
    if (record.degraded === true) {
      // 与 accumulate 完全同口径：降级只进 attempts / degraded，
      // 不进 requests / token / 回答耗时，否则「分桶之和」又对不上汇总。
      series.degraded[index] += 1;
      series.degradedDurationMs[index] += record.durationMs;
      series.none[index] += 1;
      continue;
    }
    series.requests[index] += 1;
    series.inputTokens[index] += record.inputTokens;
    if (record.outputTokensMissing === true) series.outputTokensUnmeasured[index] += 1;
    else series.outputTokens[index] += record.outputTokens;
    series.durationMs[index] += record.durationMs;
    const hasVerdict = record.action.length > 0;
    const outcome = hasVerdict ? outcomeOf(record.point, record.action) : "none";
    series[outcome === "none" ? "none" : outcome][index] += 1;
  }

  return {
    /** 分桶粒度：`hour` | `day` | `month`。 */
    bucket,
    /** 桶键（`2026-11-10` 或 `2026-11-10T14` 或 `2026-11`），等长同序。 */
    buckets,
    series,
    /** 桶的总数（= 每条序列的长度），界面拿它校验对齐。 */
    total: buckets.length,
    /**
     * 第一个「还没开始」的桶的下标（见 `futureStartIndex`）。
     *
     * `total` 表示没有未来段；`0` 表示整段都在未来。区间的上界经常落在
     * 未来（`today`→次日 0 点、`month`→月末、`year`→年末），那之后的桶
     * 值恒为 0——**必须**由界面把这一段画成虚线，否则读者会把「还没到的
     * 时间」读成「这段时间一次请求都没有」。
     */
    nowIndex: futureStartIndex(buckets, bucket, toNowMs(now)),
  };
}

export function aggregate(records, range) {
  const totals = emptyBucket();
  /** @type {Map<string, ReturnType<typeof emptyBucket>>} */
  const byCombo = new Map();
  /** @type {Map<string, ReturnType<typeof emptyBucket>>} */
  const byProvider = new Map();
  /** @type {Map<string, ReturnType<typeof emptyBucket>>} */
  const byPoint = new Map();
  /** 区间内的规范化记录，留给时间序列复用。 */
  const scoped = [];

  // ---- 裁决分账（allow / ask / reject）--------------------------------
  //
  // 与上面的用量分账是**两套独立的口径**：
  //
  //   用量分账  按「这一次决策花了多少」算，含缓存命中与降级。
  //   裁决分账  按「这一次裁决让事情过去了还是被拦下了」算。
  //
  // 两套不能合并：一次降级没有裁决（不计入任何一格），但它照样花了一次
  // 请求的 token；反过来一次缓存命中的裁决也是真实裁决（照常计入），
  // 却没花任何 token。硬合成一张表，两边都得打折。
  const outcomeTotals = emptyOutcomeBucket();
  /** @type {Map<string, ReturnType<typeof emptyOutcomeBucket>>} */
  const outcomeByPoint = new Map();
  /**
   * 未登记的裁决词（point/kind 组合在 OUTCOME_MATRIX 里查不到）。
   *
   * 单独收集而不是直接丢弃：新增决策点忘了登记时，数字会**少得悄无声息**
   * ——界面看着仍然合理，只是偏小。这里把它显式列出来，界面上提示
   * 「有 N 条裁决未分类」，让漏登记变成一眼可见的事。
   */
  const otherVerdicts = new Map();


  for (const raw of Array.isArray(records) ? records : []) {
    // 只归一化一次：`isInRange` 内部也会 `normalizeRecord`，过去这就意味
    // 着每条记录被完整归一化两遍（19 个字段 + 一次 Date.parse）。这里先
    // 归一化、再就地判区间，口径与 `isInRange` 逐字相同（ts===0 视为越界）。
    const record = normalizeRecord(raw);
    if (record.ts === 0 || record.ts < range.startMs || record.ts >= range.endMs) continue;
    scoped.push(record);

    accumulate(totals, record);
    // 组合键必须用**不会出现在 id 里**的分隔符：provider 与 model 直接拼接
    // 时，"ab" + "c" 与 "a" + "bc" 会撞成同一个键，两组数据被合并统计——
    // 而 provider/model 都可能含任意字符（自定义服务的模型名尤其）。
    const comboKey = record.comboKey;
    let combo = byCombo.get(comboKey);
    if (combo === undefined) {
      combo = emptyBucket();
      byCombo.set(comboKey, combo);
    }
    accumulate(combo, record);
    let providerBucket = byProvider.get(record.provider);
    if (providerBucket === undefined) {
      providerBucket = emptyBucket();
      byProvider.set(record.provider, providerBucket);
    }
    accumulate(providerBucket, record);
    let pointBucket = byPoint.get(record.point);
    if (pointBucket === undefined) {
      pointBucket = emptyBucket();
      byPoint.set(record.point, pointBucket);
    }
    accumulate(pointBucket, record);

    // ---- 裁决分类 ---------------------------------------------------
    //
    // 「没有裁决」与「有裁决但查不到分类」必须分开：
    //
    //   action 为空 / degraded  → 这次根本没裁决（模型降级、答案形状不符）
    //   action 有值但未登记      → 有裁决，只是没归类（新增 kind 忘了登记）
    //
    // 前者计入 `none`；后者单独列进 `otherVerdicts` 并在界面上提示。
    // 把两者混为一谈会让「未登记」看起来像「降级」，掩盖真正的漏登记。
    const hasVerdict = record.action.length > 0 && record.degraded !== true;
    if (!hasVerdict) {
      accumulateOutcome(outcomeTotals, "none");
      let noneBucket = outcomeByPoint.get(record.point);
      if (noneBucket === undefined) {
        noneBucket = emptyOutcomeBucket();
        outcomeByPoint.set(record.point, noneBucket);
      }
      accumulateOutcome(noneBucket, "none");
      continue;
    }
    const outcome = outcomeOf(record.point, record.action);
    if (outcome === "none") {
      const verdictKey = `${record.point}/${record.action}`;
      otherVerdicts.set(verdictKey, (otherVerdicts.get(verdictKey) ?? 0) + 1);
    }
    accumulateOutcome(outcomeTotals, outcome);
    let pointOutcome = outcomeByPoint.get(record.point);
    if (pointOutcome === undefined) {
      pointOutcome = emptyOutcomeBucket();
      outcomeByPoint.set(record.point, pointOutcome);
    }
    accumulateOutcome(pointOutcome, outcome);
  }



  const rows = [...byCombo.entries()].map(([comboKey, bucket]) => {
    const [provider, model] = comboKey.split("\u0000");
    return { provider, model, ...finalizeBucket(bucket) };
  });
  const providers = [...byProvider.entries()].map(([provider, bucket]) => ({
    provider,
    ...finalizeBucket(bucket),
  }));
  const points = [...byPoint.entries()].map(([point, bucket]) => ({
    point,
    ...finalizeBucket(bucket),
  }));
  const outcomePoints = [...outcomeByPoint.entries()].map(([point, bucket]) => ({
    point,
    ...bucket,
  }));
  /**
   * 安全口径（审计 P1）：`authorize` 的 reject 才是「安全拒绝」。
   *
   * retrieval.skip / skillPick.redirect / route.switch / compact.prune 都是
   * 流程优化，它们也会产生 reject/allow，但与「有没有放行一次危险调用」
   * 不是同一件事。把所有点的 reject 合成一个「拦截率」，启用越多优化
   * 拦截率越高，而安全策略可能一点没变。这里单独给出 authorize 的分账，
   * 其它点的 reject 只计数、不进入安全拦截率。
   */
  const authorizeOutcome = outcomeByPoint.get("authorize") ?? emptyOutcomeBucket();
  const safety = {
    point: "authorize",
    allow: authorizeOutcome.allow,
    ask: authorizeOutcome.ask,
    reject: authorizeOutcome.reject,
    /** 其它决策点产生的 reject（流程优化，不计入安全拦截率）。 */
    otherPointRejects: Math.max(0, outcomeTotals.reject - authorizeOutcome.reject),
    note:
      "安全拦截率只统计 authorize 点；retrieval / skillPick / taskTier / compact 的 reject 属于流程优化，不计入。",
  };
  /**
   * 裁决总览：三格 + 未裁决 + 未分类明细。
   *
   * `decided` 是三格之和——「这次到底裁决了多少次」。它与用量分账里的
   * `requests` 不同：后者数的是**决策请求**（含降级与缓存命中），
   * 前者数的是**产生了裁决的次数**。两个数不一样是正常的，也是必要的。
   */
  const decided = outcomeTotals.allow + outcomeTotals.ask + outcomeTotals.reject;
  const otherVerdictList = [...otherVerdicts.entries()]
    .map(([verdict, count]) => ({ verdict, count }))
    .sort((a, b) => b.count - a.count || a.verdict.localeCompare(b.verdict));

  /**
   * 时间序列（折线/柱状走势的数据源）。
   *
   * 为什么必须在**服务端**算而不是让前端从 rows 里自己推：rows 是
   * provider × model 的聚合，记录的时间维度在聚合时已经被合并掉了。
   * 前端手上没有任何时间戳，想画走势就只能另开一个接口把原始记录
   * 全量传过去——那是几千条记录乘以十九个字段，比多返回一条序列贵得多。
   *
   * 分桶粒度按区间长度自适应（见 `pickBucket`）：固定成「一天」时，
   * 「当日」区间只有一个点，画出来的走势是一条直线，看着像坏了；
   * 固定成「一小时」时，「本年」区间会有 8760 个点，既画不出也读不出。
   *
   * `now` 在这里现取（不给 aggregate 加参数：对外签名保持 `(records, range)`
   * 不变）——必须与 `resolveRange` 同一台机器同一个时钟。区间端点与未来段
   * 边界一旦来自两处时钟（哪怕差一个时区），`nowIndex` 的虚线起点就整体
   * 漂移，而漂移在图上表现为「看起来仍然正常」，是最难排查的错。
   */
  const series = buildSeries(scoped, range, new Date());

  return {
    range: {
      preset: range.preset,
      label: range.label,
      start: range.start instanceof Date ? range.start.toISOString() : "",
      end: range.end instanceof Date ? range.end.toISOString() : "",
      startMs: range.startMs,
      endMs: range.endMs,
      valid: range.valid !== false,
      error: range.error ?? "",
    },
    totals: finalizeBucket(totals),
    rows,
    byProvider: providers,
    byPoint: points,
    /**
     * 时间序列：走势图的数据源（见 `buildSeries`）。
     *
     * 与 `rows` 并列而不是嵌进去：`rows` 是「按 provider × model 分」，
     * 序列是「按时间分」，两者的分桶维度不同，硬合进一个对象只会让
     * 前端两边都得拆。桶粒度随区间自适应，随响应一起下发，前端不猜。
     *
     * 里面的 `nowIndex` 是「未来段从哪里开始」的下标：区间的上界常常
     * 在未来（月末、年末），那之后的桶恒为 0。界面靠它把那段画成虚线，
     * 不然读者会把「还没到」看成「一次请求都没有」。
     */
    series,
    recordCount: scoped.length,

    /** 安全分账：只有 authorize 点算安全拦截（见上）。 */
    safety,

    /**
     * 裁决统计（allow / ask / reject）。
     *
     * 与 `totals`（用量）并列，互不换算——两套口径回答两个不同问题。
     */
    outcomes: {
      ...outcomeTotals,
      decided,
      total: outcomeTotals.allow + outcomeTotals.ask + outcomeTotals.reject + outcomeTotals.none,
      byPoint: outcomePoints,
      /**
       * 未登记的裁决词。列表非空说明 `OUTCOME_MATRIX` 漏登记了某个
       * （point, kind）——界面必须提示，否则这类错误会静默地少算。
       */
      otherVerdicts: otherVerdictList,
      otherVerdictCount: otherVerdictList.reduce((sum, item) => sum + item.count, 0),
    },
  };
}
