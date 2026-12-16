/**
 * 决策引擎的决策客户端：端点解析、重试、兜底与统计。
 *
 * 从 `lib/index.js` 拆出来的（该文件原本近 6000 行，超过尺寸预算）。
 * 拆分只移动代码、不改行为：拆分前后全量测试必须逐条一致。
 *
 * @module dsh-decision-engine/engine-client
 */

import {
  backupPlanOf,
  shouldFallback,
} from "./backup-model.js";
import { DEFAULTS } from "./config-schema.js";
import { DecisionCache } from "./decision-cache.js";
import {
  EndpointMemory,
  sendWithEndpointFallback,
} from "./endpoint-fallback.js";
import { failed } from "./probe-steps.js";
import { resolveKey as resolveKeyFromProviders, resolveProvider } from "./providers.js";
import {
  QuestionLimitMemory,
  chunkQuestions,
  isTooManyQuestions,
  mergeAnswers,
  normalizeMaxQuestions,
  runChunks,
} from "./question-batching.js";
import {
  isRetryableReason,
  nextCooldownMs,
  shouldRetry,
} from "./resilience.js";
import { ServerConfigSource } from "./server-config.js";
import { recordTelemetry, styleOfEndpoint } from "./telemetry-helpers.js";
import { backfillFromTelemetry } from "./stats-store.js";
import { buildRecord } from "./stats.js";
import { estimateRequestTokens } from "./tokenizer.js";
import {
  buildHeaders,
  buildRequestBody,
  readAnswers,
} from "./wire-protocol.js";

/**
 * 决策引擎的决策客户端。
 *
 * endpoint / model / key 三者**每次请求都从 cfg 现读**，因此改 Base URL、
 * 换模型、换 key 都对下一次决策立即生效——这正是旧插件缺失的能力。
 *
 * @param options - 运行时依赖。
 */
export class DecisionEngineClient {
  constructor(options) {
    this.getConfig = options.getConfig;
    this.logger = options.logger;
    /**
     * 密钥解析器由调用方注入。
     *
     * 为什么不用 providers.js 的同名导出：本插件的 `resolveKey()` 额外传了
     * `credentialReader: readCredentialFromDsh`（统一读 ~/.dsh/.credentials.yaml），
     * 直接换成 providers.js 版会让统一凭据读不到——表现为"配了 key 却说没 key"。
     */
    this.resolveKey = options.resolveKey ?? resolveKeyFromProviders;
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    // 遥测目录由 apply() 注入：它要兼顾「更名前的旧目录里已有历史记录」，
    // 这个判断需要文件系统探测，不适合放进纯客户端。
    this.telemetryDir = options.telemetryDir;
    /**
     * 统计存储：按 provider × model 记 token 与耗时。
     *
     * 与遥测分开存（见 lib/stats-store.js 的说明）：遥测缺 provider、
     * output token 与基线，满足不了统计需求。
     *
     * 可缺省：单元测试里不注入也能跑（此时不记统计）。
     */
    this.statsStore = options.statsStore ?? null;
    /**
     * 连续慢调用监视器（DEC-090）。
     *
     * 可缺省：单元测试里不注入也能跑（此时不做慢调用判定）。注入的是同一个
     * 实例，`/slow-calls` 路由读它，因此「喂数」与「读状态」永远是同一份。
     */
    this.slowCalls = options.slowCalls ?? null;
    // 缓存也传「取值函数」而不是快照：与 endpoint/model/key 同一套
    // 原则——配置改了立刻对下一次生效，不要求重启。
    this.cache = new DecisionCache(
      () => this.getConfig().cacheSize,
      () => this.getConfig().cacheTtlMs,
    );
    this.failures = 0;
    this.cooldownUntil = 0;
    /**
     * 半开冷却（half-open）的两个游标。
     *
     * `cooldownNextProbe` 是「冷却期内下一个允许试探的时刻」：冷却期间只有过了
     * 这个时刻的那**一次**请求被放行，其余照旧快速降级——否则冷却就形同虚设。
     * `cooldownStreak` 是「连续第几轮进入冷却」，供指数退避使用，只在成功时归零。
     */
    this.cooldownNextProbe = 0;
    this.cooldownStreak = 0;
    this.lastDegrade = undefined;
    this.stats = { requests: 0, cached: 0, degraded: 0, ok: 0, lastStatus: undefined };
    /** 按决策点分账：不分开统计就无法判断哪个点值得留。 */
    this.byPoint = new Map();
    /**
     * 记住「哪条路径真的能用」。
     *
     * 路径后缀由服务商决定（实测 SiliconFlow 只通 /systemone），而守卫是
     * fail-open 的——路径踩空等于静默失效。404 时换另一条再试，并记住胜出的
     * 那条，下次直接打它，省掉热路径上多余的一次往返。
     */
    this.endpointMemory = new EndpointMemory();
    /**
     * 记住「这个端点 × 模型实际能带几道题」。
     *
     * 声明（providers.json 的 `maxQuestions`）覆盖已知服务商，学习覆盖其余的：
     * 服务回 `too_many_questions` 时把它学成 1 并重发，之后不再重复踩坑。
     */
    this.questionLimits = new QuestionLimitMemory();
    /**
     * 服务端下发（DEC-030）：由 apply() 注入的两个回调。
     *
     *   - `getServerOverride()`：返回「此刻生效」的下发值
     *     `{ baseUrl, model, endpointStyle, key, … }`，未开启或未取到返回 undefined；
     *   - `refreshServer()`：开着而值不可用时后台补一发（不 await、绝不抛）。
     *
     * 为什么是注入而不是客户端自建：网络与内存缓存归 apply() 作用域里那个
     * ServerConfigSource 实例（宿主重载插件即随之销毁，key 不留存），客户端
     * 只消费「现在生效」的结果。缺省视为「没有服务端下发」——直接 `new` 的
     * 既有调用方（含单测）行为逐字不变。
     */
    this.getServerOverride = typeof options.getServerOverride === "function" ? options.getServerOverride : undefined;
    this.refreshServer = typeof options.refreshServer === "function" ? options.refreshServer : undefined;
    /**
     * 免费模型兜底（backup model）：由 apply() 注入的第三个回调。
     *
     * `getBackupOverride()` 只在「兜底可用」时返回下发值（含明文 key），
     * 否则返回 undefined。**可用性判断留在 apply() 里**——它要看
     * `cfg.backupModel`、`cfg.serverProvider` 与下发值的过期状态，这三样都
     * 只活在那个作用域（判断本身是 lib/backup-model.js 的 `backupPlanOf`）。
     * 客户端只消费结论，不重复实现一遍闸门。
     *
     * 缺省（直接 `new` 的既有调用方，含全部单测）= 永远不可用，于是
     * 「主模型失败就降级」这条既有行为逐字不变。
     */
    this.getBackupOverride =
      typeof options.getBackupOverride === "function" ? options.getBackupOverride : undefined;
    /** 热路径上的「顺手补一发」（不 await）；缺省即什么都不做。 */
    this.prefetchBackup =
      typeof options.prefetchBackup === "function" ? options.prefetchBackup : undefined;
    /** 兜底成功次数（面板显示「已兜底 N 次」，也是排查时的第一现场）。 */
    this.backupUses = 0;
  }

  /** 取（或建）某个决策点的计数器。 */
  pointCounter(point) {
    const id = point ?? "unknown";
    let entry = this.byPoint.get(id);
    if (entry === undefined) {
      entry = { requests: 0, cached: 0, degraded: 0, ok: 0, tokens: 0, latencySum: 0, latencyMax: 0 };
      this.byPoint.set(id, entry);
    }
    return entry;
  }

  /**
   * 失败累计到阈值后进入冷却，避免对着故障端点反复烧钱。
   *
   * 冷却时长按**连续进入冷却的轮次**指数退避（见 resilience.js 的
   * `nextCooldownMs`）：一次瞬时抖动不该换来一整分钟的静默。上限取
   * `10 × cooldownMs`，既让连续故障时等待真的变长，又不会长到用户以为插件坏了。
   *
   * @param options.duringCooldown - 这次失败发生在**冷却期的试探**里：立即按指数
   *   退避重新封锁，不等失败计数再攒满一轮。冷却开始时 `failures` 刚被归零，
   *   若还要攒满 `failureThreshold` 次才延长，试探失败就只是把冷却**原地续期**
   *   （或干脆什么都没发生），半开冷却退化成「每 10 秒白试一次」。
   */
  noteFailure({ duringCooldown = false } = {}) {
    this.failures += 1;
    if (duringCooldown || this.failures >= this.getConfig().failureThreshold) {
      const cfg = this.getConfig();
      // 直接 `new` 的调用方（含单测）可能只给了一部分配置：缺项回落到 DEFAULTS。
      // 不兜底的话 `Date.now() + undefined` 会得到 NaN，而 `now < NaN` 恒为 false
      // ——冷却游标一旦是 NaN，半开判定就会静默失效（每次请求都当成试探放行）。
      const baseCooldownMs = Number(cfg.cooldownMs ?? DEFAULTS.cooldownMs);
      const probeGapMs = Number(cfg.cooldownProbeMs ?? DEFAULTS.cooldownProbeMs);
      // streak 从 1 起：本轮是第几次进入冷却。首轮正好等于 cooldownMs（与
      // 改动前逐字一致），之后逐轮翻倍——这正是「指数退避」的语义。
      this.cooldownStreak += 1;
      const waitMs = nextCooldownMs({
        baseCooldownMs,
        streak: this.cooldownStreak,
        maxCooldownMs: baseCooldownMs * 10,
      });
      this.cooldownUntil = Date.now() + waitMs;
      // 下一个试探窗口从现在开始算：刚进冷却就立刻试探等于没有冷却。
      this.cooldownNextProbe = Date.now() + (Number.isFinite(probeGapMs) && probeGapMs > 0 ? probeGapMs : DEFAULTS.cooldownProbeMs);
      this.failures = 0;
      this.logger?.warn?.(`dsh-decision-engine: 连续失败，进入 ${waitMs}ms 冷却`);
    }
  }

  /**
   * 成功：清空失败计数与冷却状态。
   *
   * 冷却里的一次试探成功必须**彻底**解除冷却（`cooldownUntil = 0`）并归零
   * streak——否则下一轮失败会接着上一轮翻倍，服务端明明已经恢复，等待却越来越长。
   */
  noteSuccess() {
    this.failures = 0;
    this.cooldownUntil = 0;
    this.cooldownStreak = 0;
    this.cooldownNextProbe = 0;
  }

  /**
   * 对**一个** provider 发起一次决策请求，并把「失败」也归一成一个返回值。
   *
   * 为什么从这里抽出来（D1）：兜底模型要做的正是「换一套 provider + key，
   * 把同一份问题再问一遍」。若把发送逻辑留在 `classify()` 里，兜底就只能
   * 复制一份重试循环、端点 404 回退、状态码分支与响应体解析——那是四段
   * 最容易各自漂移的代码，而漂移的后果是「主模型与兜底模型对同一份题给出
   * 不可比的结论」。
   *
   * 刻意**不**在这里写遥测/统计：本方法只回答「这一次请求结果如何」，
   * 记账仍归 `classify()`。这样一次调用里发生两次请求（主 + 兜底）时，
   * 账只会被记一次，不会被记成两次决策。
   *
   * 本方法是**单次请求**那一半：`questions` 必须是已经按上限切好的一份。
   * 拆题、合并答案与「学到上限后重发」都在 `#attempt()` 里。
   *
   * @param provider - 已解析的 provider（含 candidates）。
   * @param key - 与它配套的 API key。
   * @param params - `{ state, questions, thinkMode, signal, started, timeoutMs,
   *   maxAttempts, maxBudgetMs, cooldownProbe }`。
   * @returns `{ ok: true, ... }` 或 `{ ok: false, reason, extra }`：
   *   后者是**已经走完重试**的终局失败，调用方据此降级或兜底。
   */
  /**
   * 发起一次决策——按「单次请求能带几道题」的上限拆成若干次请求。
   *
   * 为什么必须有这一层（2026-11-25 实测）：decisionmodels.io 的 `s1-fast`
   * 只接受**一道**题（`GET /v1/models` 里 `max_questions: 1`），而本插件的
   * 决策点动辄一次问 2–4 道。旧实现把整套题一次塞进去，于是**每一次**决策
   * 都被回 400 `too_many_questions` 后静默降级：面板显示「已连接、模型正确」，
   * 守卫却一次都没生效过。
   *
   * 上限有两个来源，取更严的那个：
   *
   *   1. **声明**：`providers.json` 的 `maxQuestions`（已知服务商的默认模型）；
   *   2. **学习**：服务回 `too_many_questions` 时把它记成 1 并重发一次
   *      （没声明上限的服务因此也能自愈，只是第一次多付一次往返）。
   *
   * 不超上限时**逐字走原路径**（一次请求）：绝大多数 provider 一次能问完，
   * 拆分不能给它们多出任何请求或延迟。
   *
   * @param provider - 已解析的 provider（含 candidates）。
   * @param key - 与它配套的 API key。
   * @param params - 同 `#attemptOnce`。
   * @returns `{ ok: true, ... }`（答案已合并）或 `{ ok: false, reason, extra }`。
   */
  async #attempt(provider, key, params) {
    const declared = normalizeMaxQuestions(provider.maxQuestions);
    const learned = this.questionLimits.get(provider);
    // 两个上限都表示「最多几道」，谁更严谁说了算；0 表示没限制。
    const limit =
      declared === 0 ? learned : learned === 0 ? declared : Math.min(declared, learned);
    const chunks = chunkQuestions(params.questions, limit);
    // 不超上限（含「只有一道题」）：与改动前逐字一致，一次请求发完。
    if (chunks.length <= 1) {
      const single = await this.#attemptOnce(provider, key, params);
      // 没声明上限，服务却说「一次只能问一道」：记住它，拆开重发一次。
      // 这不是重试策略——它换的是**请求形状**，不是把同一份请求再发一遍。
      if (single.ok || limit === 1 || !isTooManyQuestions(single.extra?.body)) return single;
      this.questionLimits.set(provider, 1);
      this.logger?.warn?.(
        `dsh-decision-engine: ${provider.id} 一次只收一道题（HTTP ${single.extra?.status ?? "?"}），已记住并拆开重发`,
      );
      return this.#sendChunks(provider, key, params, chunkQuestions(params.questions, 1));
    }
    return this.#sendChunks(provider, key, params, chunks);
  }

  /**
   * 依次发出若干份题目，把答案合并成一份。
   *
   * 为什么串行而不并发：这些题目属于**同一次**决策，并发发出去会把单次决策的
   * 请求数放大成 N 倍瞬时并发；而限流（429）恰好是这个插件最不该自己制造的东西。
   *
   * 任何一份失败都**整体失败**：只拿到半份答案就裁决，等于让决策点对着缺字段
   * 的对象做判断，而它的 `parse()` 会返回 undefined——看起来像降级，实际是
   * 「一部分题目根本没问」。宁可整体降级，也不拿半份答案冒充完整答案。
   *
   * @param provider - 已解析的 provider。
   * @param key - API key。
   * @param params - 同 `#attemptOnce`。
   * @param chunks - 已切好的若干份 `{ id: question }`。
   * @returns 合并后的成功结果，或第一份失败的原样结果。
   */
  async #sendChunks(provider, key, params, chunks) {
    // 串行与「一份失败即整体失败」的规则在 question-batching.js 里（可直接单测）。
    const run = await runChunks(chunks, (chunk) =>
      this.#attemptOnce(provider, key, { ...params, questions: chunk }),
    );
    if (!run.ok) return run.failure;
    const parts = run.parts;
    const last = parts[parts.length - 1];
    // token 按次累加：遥测记的是「这次决策到底花了多少」，拆成几发就是几发之和。
    let reportedInput = 0;
    let reportedOutput = 0;
    let statInputTokens = 0;
    let statOutputTokens = 0;
    let allReportedInput = true;
    for (const part of parts) {
      if (typeof part.inputTokens === "number") reportedInput += part.inputTokens;
      else allReportedInput = false;
      if (typeof part.outputTokens === "number") reportedOutput += part.outputTokens;
      statInputTokens += part.statInputTokens ?? 0;
      statOutputTokens += part.statOutputTokens ?? 0;
    }
    return {
      ...last,
      // 合并后的答案才是这一份决策的完整答案。
      answers: mergeAnswers(parts.map((part) => part.answers)),
      // 延迟按**整次决策**算：拆成三发时，用户等的是三发之和。
      latencyMs: Date.now() - params.started,
      // 有一发没报 usage 就不假装知道总数（保持 undefined，与单发语义一致）。
      inputTokens: allReportedInput && reportedInput > 0 ? reportedInput : last?.inputTokens,
      outputTokens: reportedOutput > 0 ? reportedOutput : last?.outputTokens,
      statInputTokens,
      statOutputTokens,
    };
  }

  async #attemptOnce(provider, key, params) {
    const { state, questions, thinkMode, signal, started, timeoutMs, maxAttempts, maxBudgetMs, cooldownProbe } = params;
    const endpoint = provider.endpoint;
    // 允许留空：不发送 model 字段时，服务端会用它当前的默认决策模型
    //（实测省略 model 返回 200 且 model 回填为实际使用的模型）。
    // 这样即便服务商将来换模型名，留空配置也不会因此 400。
    const model = (provider.model ?? "").trim();
    // 请求体只构造一次：换路径重试时内容必须完全相同，否则第二次请求
    // 与第一次不可比（缓存键也随之失配）。
    const bodyText = JSON.stringify(
      buildRequestBody(provider, { state, questions, thinkMode }),
    );
    // 候选端点：主路径优先，404 时换另一条。记忆里验证过的路径会被提到最前，
    // 因此只有第一次探测会多一次往返。
    const candidates = this.endpointMemory.order(provider.baseUrl, provider.candidates ?? [endpoint]);
    let response;
    let usedEndpoint = endpoint;
    let attempts = [];
    for (let attempt = 0; ; attempt += 1) {
      // 每次尝试各自一份 timer：上一次的 AbortSignal 已经 abort，复用它会让
      // 第二发**立刻**以同一个超时失败，重试就成了纯粹的浪费。
      const timer = AbortSignal.timeout(timeoutMs);
      const attemptSignal = signal === undefined ? timer : AbortSignal.any([signal, timer]);
      try {
        const result = await sendWithEndpointFallback(candidates, async (target) => {
          usedEndpoint = target;
          return this.fetchFn(target, {
            method: "POST",
            // 鉴权与请求头同样由 provider 构造：custom 可以带额外头，
            // 但 authorization / content-type 永远由本插件决定。
            headers: buildHeaders(provider, key),
            body: bodyText,
            signal: attemptSignal,
          });
        });
        response = result.response;
        usedEndpoint = result.endpoint;
        attempts = result.attempts;
        // 探测到可用路径：记住它，下次直接打（省掉一次多余往返）。
        if (response?.ok === true) {
          const style = styleOfEndpoint(usedEndpoint);
          if (style !== undefined) this.endpointMemory.record(provider.baseUrl, usedEndpoint, style);
        }
        break;
      } catch (error) {
        if (signal?.aborted) return { ok: false, reason: "caller-aborted" };
        const reason = timer.aborted || error?.name === "AbortError" ? "timeout" : "network-error";
        // 只有 timeout 与 network-error 值得重试（见 resilience.js 的实测理由）：
        // 冷启动首发被掐断时服务端已被焐热，第二发通常 1–2 秒返回。4xx/5xx 走不到
        // 这里（它们不是抛错），而它们的重试逻辑刻意**不存在**。
        if (
          shouldRetry({
            reason,
            attempt,
            elapsedMs: Date.now() - started,
            timeoutMs,
            maxAttempts,
            maxBudgetMs,
          })
        ) {
          continue;
        }
        // **只在最终失败时记一次**：重试的中间那次不代表端点已被判定故障，
        // 每次都 noteFailure 会让失败阈值提前触发，冷却反而更容易被点着。
        this.noteFailure({ duringCooldown: cooldownProbe });
        // 值得重试却还是失败了（重试次数或总预算用尽）：单独留一条日志。
        // 它与「本来就不该重试的失败」是两件事，混在一起会让人以为重试没生效。
        if (isRetryableReason(reason) && attempt > 0) {
          this.logger?.warn?.(
            `dsh-decision-engine: ${reason} 重试后仍失败（共 ${attempt + 1} 次尝试，预算 ${maxBudgetMs}ms）`,
          );
        }
        if (reason === "timeout") {
          return { ok: false, reason: "timeout", extra: { timeoutMs, endpoint: usedEndpoint, attempts: attempt + 1 } };
        }
        return {
          ok: false,
          reason: "network-error",
          extra: {
            endpoint: usedEndpoint,
            message: error instanceof Error ? error.message : String(error),
            attempts: attempt + 1,
          },
        };
      }
    }

    this.stats.lastStatus = response.status;

    if (!response.ok) {
      let errorBody = "";
      try {
        errorBody = (await response.text()).slice(0, 400);
      } catch {
        /* 读不到 body 就只报状态码 */
      }
      // 4xx 是配置错误（地址/模型/key），不该重试；5xx 计入失败阈值。
      if (response.status >= 500) this.noteFailure({ duringCooldown: cooldownProbe });
      // 401/403 单列一类：这是「key 不对」而不是「地址不对」，两者的
      // 修复动作完全不同，混成一个 http-4xx 会让用户去改错的字段。
      if (response.status === 401 || response.status === 403) {
        return {
          ok: false,
          reason: "auth-failed",
          extra: {
            provider: provider.id,
            endpoint: usedEndpoint,
            status: response.status,
            keyEnv: provider.apiKeyEnv,
            body: errorBody,
            hint: `鉴权被拒（HTTP ${response.status}）：检查 ${provider.id} 的 API key 是否有效、是否与地址匹配`,
          },
        };
      }
      // 404 且两条路径都试过：路径风格不对是最常见的原因，必须说清楚
      // 试过哪两条——否则用户只看到「HTTP 404」，完全猜不到是路径选错。
      const tried = attempts.map((item) => item.endpoint);
      const allMissing = response.status === 404 && attempts.length > 1;
      return {
        ok: false,
        reason: `http-${response.status}`,
        extra: {
          provider: provider.id,
          endpoint: usedEndpoint,
          model,
          body: errorBody,
          ...(tried.length > 1 ? { tried } : {}),
          ...(allMissing
            ? {
                hint:
                  `路径不存在（HTTP 404）：已试过 ${tried.join(" 与 ")}。` +
                  `若该服务用的是另一条路径，请在配置页把「端点风格」改成对应的那条。`,
              }
            : {}),
        },
      };
    }

    let body;
    try {
      body = await response.json();
    } catch {
      this.noteFailure({ duringCooldown: cooldownProbe });
      return { ok: false, reason: "invalid-json", extra: { endpoint: usedEndpoint } };
    }
    if (body === null || typeof body !== "object") {
      this.noteFailure({ duringCooldown: cooldownProbe });
      return { ok: false, reason: "invalid-response", extra: { endpoint: usedEndpoint } };
    }

    // 答案形状按**协议**归一：OpenAI 回的是 `answers` 数组（靠 name 认领），
    // 其余协议回的是按 id 索引的对象。归一放在传输层，九个决策点的 parse()
    // 才不必各自为协议写分支——漏一个就是那个点静默失效。
    const answers = readAnswers(provider, body);
    if (answers === null || typeof answers !== "object") {
      return { ok: false, reason: "missing-answers", extra: { endpoint: usedEndpoint } };
    }

    const usage = typeof body.usage === "object" && body.usage !== null ? body.usage : {};
    // API 返回的 token 计数（优先采信）。缺失时用估算器兜底——
    // 统计需求明确要求「优先采用 API 返回计数，缺失时用 tokenizer 估算」。
    //
    // 这条兜底只对 **input** 成立：请求体就在手上，`estimateRequestTokens()`
    // 能算出一个像样的数。**output 没有估算器**——回答是服务端生成的，本地
    // 无从推算。因此 output 缺失时不能写成 0 再标 estimated：那是把「不知道」
    // 伪装成「测得 0」，总量被系统性低估，均值分母还会把这几条算进去
    // （审计 P0-1，来自 fork 的同一修复）。
    const apiInputTokens = typeof usage.input_tokens === "number" ? usage.input_tokens : undefined;
    const apiOutputTokens = typeof usage.output_tokens === "number" ? usage.output_tokens : undefined;
    const inputSource = apiInputTokens === undefined ? "estimated" : "api";
    const outputSource = apiOutputTokens === undefined ? "missing" : "api";
    return {
      ok: true,
      answers,
      model: typeof body.model === "string" ? body.model : model || "(server-default)",
      // 这次决策实际用的服务商。遥测必须带上它：遥测是回填历史统计的唯一
      // 来源，缺了 provider 就只能靠模型名反推，反推不上只能记 unknown，
      // 界面上便是整块「未知（历史）」（见 lib/stats-store.js 的
      // backfillFromTelemetry）。
      provider: provider.id,
      latencyMs: Date.now() - started,
      // **只放 API 报的值**（没有就 undefined）。
      //
      // 遥测（telemetry.jsonl）是「服务端到底说了什么」的审计记录：把估算值
      // 塞进去会让人把推算当成实测。而统计（stats.jsonl）有自己的字段与
      // 来源标记（inputSource / outputSource），估算值放在那里才有出处。
      inputTokens: apiInputTokens,
      outputTokens: apiOutputTokens,
      inputSource,
      outputSource,
      // 统计用的 token 数。与上面的「API 原始值」分开存：
      // 前者进遥测（审计记录），后者进统计与缓存基线。
      //
      // input 缺失时用估算器补；output 缺失时留 **null** 并置
      // `outputTokensMissing`——聚合时这个值不进入已知总量，只累计
      // 「未计量条数」，界面据此报覆盖率（见 lib/stats.js 的 accumulate）。
      statInputTokens: apiInputTokens ?? estimateRequestTokens(bodyText),
      statOutputTokens: apiOutputTokens ?? null,
      outputTokensMissing: apiOutputTokens === undefined,
      endpoint: usedEndpoint,
    };
  }

  /**
   * 把一次成功请求整理成 `classify()` 的返回值（含 `statsFacts`）。
   *
   * 抽出来是因为现在有两条成功路径（主模型与兜底模型），而「记一条统计」
   * 的字段口径必须逐字一致——否则同一个决策点按 provider 对比时，两条路径
   * 的数字不可比（见 lib/stats.js 顶部的口径说明）。
   *
   * @param parsed - `#attempt()` 的成功返回值。
   * @param point - 决策点 id。
   * @param pointMode - 该点此刻的三态模式。
   * @returns 可直接返回给调用方的结果对象。
   */
  #successResult(parsed, point, pointMode) {
    const result = {
      answers: parsed.answers,
      model: parsed.model,
      provider: parsed.provider,
      latencyMs: parsed.latencyMs,
      inputTokens: parsed.inputTokens,
      outputTokens: parsed.outputTokens,
      inputSource: parsed.inputSource,
      outputSource: parsed.outputSource,
      statInputTokens: parsed.statInputTokens,
      statOutputTokens: parsed.statOutputTokens,
      // output 未知的标记必须一起透出去：statsFacts 与缓存命中回放都读它，
      // 少了这一行，「未计量」在缓存命中的那条记录上又会变回 0。
      outputTokensMissing: parsed.outputTokensMissing === true,
      cached: false,
    };
    // 记一条统计：这次请求的实际消耗。
    //
    // 这里**只把消耗事实挂到返回值上，不立刻写盘**——裁决（allow / ask /
    // reject）是调用方算出 `spec.decide()` 之后才有的，而写盘必须带上它，
    // 否则统计里永远缺「这次裁决了什么」这一维（见 recordDecision 的说明）。
    //
    // 基线默认 = 实际（`buildRecord` 的语义）：本次决策请求本身没有可归因
    // 优化——插件省的是**别的**东西（缓存命中省掉整次请求、上下文截断
    // 省掉 input token），那些在各自的位置记基线。
    //
    // 这里用**含估算**的 inputTokens / outputTokens：统计要的是「花了多少」，
    // 服务方不报数时用估算值填上，并靠 inputSource / outputSource 标明来源。
    result.statsFacts = {
      point,
      provider: parsed.provider,
      model: parsed.model,
      // 模式决定这条记录是否计入节省量（见 lib/stats.js 顶部说明）：
      // 只有观察模式计入，因为只有那时「普通 LLM 路径」与「决策模型路径」
      // 跑在同一批工作上，反事实才成立。
      mode: pointMode ?? "unknown",
      inputTokens: parsed.statInputTokens,
      outputTokens: parsed.statOutputTokens,
      outputTokensMissing: parsed.outputTokensMissing === true,
      durationMs: parsed.latencyMs,
      inputSource: parsed.inputSource,
      outputSource: parsed.outputSource,
    };
    return result;
  }

  /**
   * 发起一次决策。
   * @param call - 问题、state 与取消信号。
   * @returns 决策结果，或 `null` 表示降级（调用方应放行）。
   */
  async classify(call) {
    const cfg = this.getConfig();
    const started = Date.now();
    const point = call.point ?? "authorize";
    const counter = this.pointCounter(point);

    const degrade = async (reason, extra) => {
      this.stats.degraded += 1;
      counter.degraded += 1;
      /**
       * 降级时回传给调用方的东西。
       *
       * `backupAttempted` 只在「兜底试过但也没成」时出现：它让决策明细与
       * 审计能回答「为什么这次没兜底」——否则看起来像兜底根本没被考虑过。
       */
      const degradeResult = {
        degraded: reason,
        ...(extra && typeof extra.status === "number" ? { status: extra.status } : {}),
        ...(extra && typeof extra.backupAttempted === "string"
          ? { backupAttempted: extra.backupAttempted }
          : {}),
      };
      const previous = this.lastDegrade;
      this.lastDegrade = { reason, at: Date.now() };
      // 同一原因的降级 60s 内只记一条，避免日志刷屏。
      // 即便不写遥测，也要把降级原因回传给调用方——否则「标记」列只能写
      // 一个笼统的 degraded，用户扫表格时完全看不出这次到底是 404 还是 401。
      if (previous && previous.reason === reason && Date.now() - previous.at < 60000) return degradeResult;
      // 即便 60s 内只记一条遥测，也要把降级原因与状态码回传，否则「标记」列只能写 degraded。
      // 降级**也要记统计**：这次决策确实消耗了时间（可能还有 token），
      // 而它在裁决分账里属于「未裁决」——两套口径互不排斥。
      //
      // 这里记的消耗是「到降级为止」的量：provider / model 在解析失败时
      // 可能还不知道（invalid-base-url / no-key），此时只能用 unknown，
      // 不能猜一个服务商名——猜错会让「按 provider 对比」出现一家不存在的。
      const degradedProvider = provider?.id ?? "unknown";
      // 记录降级时实际会用的模型：配置里留空则回落到该 provider 的默认模型。
      // 这里绝不
      // 猜 provider，只补 model——provider 在降级时已经解析出来了（id 已知）。
      const degradedModel = provider?.model || provider?.defaultModel || "";
      this.recordDecision({
        facts: {
          point,
          provider: degradedProvider,
          model: degradedModel,
          // 降级记录也要带模式：它同样可能来自观察模式，虽然降级没有
          // 裁决、基线也没什么可归因的，但模式是这次决策的事实。
          mode: call.pointMode ?? "unknown",
          inputTokens: 0,
          outputTokens: 0,
          durationMs: Date.now() - started,
          inputSource: "unknown",
          outputSource: "unknown",
        },
        action: "degraded",
        detail: reason,
        degraded: true,
      });
      await recordTelemetry(this.telemetryDir ?? defaultTelemetryDir(), {
        ts: new Date().toISOString(),
        point,
        tag: call.tag,
        mode: call.mode,
        ...(call.tool === undefined ? {} : { tool: call.tool }),
        // 遥测必须自带 provider 与 model：遥测是**回填历史统计的唯一来源**
        // （见 lib/stats-store.js 的 backfillFromTelemetry）。缺了它们，回填
        // 只能把记录归到 "unknown"，界面上就会出现「未知（历史）」整块——
        // 降级记录尤其惨：它们没有 model（没拿到任何答案），于是连按模型名
        // 反推都做不到，只能整块记成 unknown / unknown。
        //
        // provider 在降级时已经解析出来了（id 已知），model 用的是「本来会
        // 用」的那个——失败也要归因到发起失败的那个服务商，否则「按 provider
        // 对比」会把失败藏起来。
        ...(degradedProvider === "unknown" ? {} : { provider: degradedProvider }),
        ...(degradedModel.length > 0 ? { model: degradedModel } : {}),
        action: "degraded",
        detail: reason,
        ...(extra === undefined ? {} : { extra }),
        latencyMs: Date.now() - started,
      });
      // 把降级原因回传给调用方（之前是 null）：明细与「标记」列才能写出
      // 真实失败情况（http-404 / auth-failed / timeout …），而不是只有 degraded。
      return degradeResult;
    };

    // 服务端下发（DEC-030）：有可用值时整段覆盖本地 provider——resolveProvider
    // 的 server 分支刻意不读本地配置（用户机器上的残留地址不该盖掉管理员的
    // 改动）。热路径**绝不 await 网络**：拿不到值就照旧走本地，只顺带喊一发
    // 后台刷新（并发去重与 30s 重试下限都收敛在 ServerConfigSource 里）。
    const server = this.getServerOverride?.();
    if (server === undefined) this.refreshServer?.();
    // 兜底同理：开着而手上没有可用下发值时顺手补一发（不 await）。热路径上
    // 只做一次「该不该刷」的本地判断，网络动作全在后台。
    this.prefetchBackup?.();
    // provider 每请求重新解析：换 provider / 改地址立刻对下一次决策生效。
    // 解析失败（custom 地址非法）时直接降级，而不是打到一个猜出来的地址上——
    // 「静默 404」是本插件最难自查的故障。
    const provider = server !== undefined ? resolveProvider(cfg, { server }) : resolveProvider(cfg);
    if (!provider.valid) {
      return degrade("invalid-base-url", { provider: provider.id, hint: provider.error });
    }
    // memoryKey 是随下发一起到达的明文 key：与地址必须来自**同一套**下发，
    // 拿本地 key 打下发地址等于用错账号（必 401 且症状像地址坏了）。它只在
    // 这次调用的参数里出现——绝不写进 cfg，绝不进任何持久化 patch（DEC-030）。
    const key = this.resolveKey(cfg, provider, { memoryKey: server?.key });
    if (key === undefined) {
      return degrade("no-key", {
        provider: provider.id,
        hint:
          provider.apiKeyEnv.length > 0
            // 指名该 provider 自己的字段（siliconflowApiKey / systemoneApiKey /
            // customApiKey …）。写死 apiKey 会让人把 key 填进 systemone 的格子，
            // 而其它 provider 并不读它——遥测里就会出现「填了 key 仍报 no-key」。
            ? `设置 ${provider.preset?.keyField ?? "apiKey"} 或导出 $${provider.apiKeyEnv}`
            : `为 ${provider.id} 填写 ${provider.preset?.keyField ?? "自定义 key 字段"}，或设置 ${provider.preset?.keyEnvField ?? "密钥变量名"}`,
      });
    }
    const endpoint = provider.endpoint;
    // 允许留空：不发送 model 字段时，服务端会用它当前的默认决策模型
    //（实测省略 model 返回 200 且 model 回填为实际使用的模型）。
    // 这样即便服务商将来换模型名，留空配置也不会因此 400。
    const model = (provider.model ?? "").trim();

    const exactKey = DecisionCache.exactKey([endpoint, model, call.state, call.questions]);
    // 软键（归一化「同类」复用）默认关闭，fail-closed：只有调用方显式传
    // `softCacheable: true` 才启用。授权（authorize）这类安全检查绝不启用——
    // 归一化签名只保留「工具名 + 命令族 + 风险标记」，丢弃了参数内容，
    // 一次低风险放行会被扩散到参数完全不同的调用上（评审意见 2026-10：
    // bind authorization caching to the full call/context, or disable soft reuse）。
    const softKey =
      call.softCacheable === true && typeof call.signatureText === "string" && call.signatureText.length > 0
        ? DecisionCache.softKey(`${point}:${call.tool ?? ""}`, call.signatureText)
        : undefined;

    const hit = this.cache.get(exactKey) ?? (softKey === undefined ? undefined : this.cache.get(softKey));
    if (hit !== undefined) {
      this.stats.cached += 1;
      counter.cached += 1;
      // 缓存命中：这次没发请求，0 token、0 毫秒。但它**替掉**了一次完整
      // 请求——那份开销就是省下来的量，基线取被复用那次记录里的数值。
      //
      // 缓存里存的是**上一次真实请求**的结果（含它当时的 input token 与
      // 耗时），所以直接拿来当基线：省下的正是「本来要再付一次」的那份。
      //
      // 基线优先用 **statInputTokens**（含估算的数）：上一次请求若遇到服务
      // 方不报 usage，它的 input token 只能用估算值，而那才是「本来要付
      // 多少」的真实量级。
      //
      // 这里**不写**统计记录，只把「消耗事实」挂在返回值上：裁决（allow /
      // ask / reject）是调用方算出 `spec.decide()` 之后才有的，写在
      // classify 里会永远缺这一维（见 recordDecision 的说明）。
      return {
        ...hit,
        cached: true,
        latencyMs: 0,
        statsFacts: {
          point,
          provider: provider.id,
          model: hit.model ?? model ?? "(server-default)",
          // 缓存命中的节省量是「省得最多的一类」，但它只在观察模式下
          // 才是有意义的实测对比（见 lib/stats.js 顶部说明）。
          mode: call.pointMode ?? "unknown",
          cached: true,
          inputTokens: 0,
          outputTokens: 0,
          durationMs: 0,
          baseInputTokens: hit.statInputTokens ?? hit.inputTokens ?? 0,
          baseOutputTokens: hit.statOutputTokens ?? hit.outputTokens ?? 0,
          baseDurationMs: hit.latencyMs ?? 0,
          inputSource: hit.inputSource ?? "unknown",
          outputSource: hit.outputSource ?? "unknown",
        },
      };
    }

    /**
     * 半开冷却：冷却期内**每隔 cooldownProbeMs 放行一次**试探请求，其余照旧快速降级。
     *
     * 位置很关键：这一关必须放在**缓存查找之后**。冷却拦的是「要发出去的请求」，
     * 而缓存命中根本不出网——把冷却放在缓存之前，会让冷却期里本来 0 token、
     * 0 毫秒就能答的命中一起变成 `degrade("cooldown")`，等于服务抖一下就连
     * 缓存一起废掉。既有实现里这一关在缓存之前，是 93 次 cooldown 之外的另一层
     * 放大：本该被缓存吸收的调用也全被算进了降级。
     *
     * 改动前这里是「冷却期内一律降级」，于是 60 秒冷却期间所有决策都在 0–1ms
     * 内失败——遥测里那 93 次 cooldown 不是服务真的坏了 60 秒，而是保护机制
     * 把一次 3 秒的抖动放大成了一分钟的全黑。现在每 cooldownProbeMs 放行一次
     * 试探：成功由 `noteSuccess()` 彻底解除冷却，失败则 `noteFailure()` 按
     * streak 指数退避重设冷却并后推试探窗口。detail 保持 "cooldown" 不变
     * ——遥测与统计里都有对它的既有断言。
     */
    const nowMs = Date.now();
    /** 本次调用是不是「冷却期里被放行的那一次试探」。它决定失败时怎么记。 */
    let cooldownProbe = false;
    /**
     * 冷却期间**跳过主模型、直接走兜底**（backup model）。
     *
     * 为什么：冷却的意义是「别再对着故障端点烧钱」，不是「放弃这次决策」。
     * 若兜底可用却仍整段冷却降级，最有用的能力恰好在最需要的时刻失效——
     * 而那时免费通道往往还活着（它和主模型是两套账号）。这里只跳过**主模型
     * 那一发**；`cooldownNextProbe` 的节奏不变，到了窗口仍会放行一次主模型
     * 试探，成功即彻底解除冷却。
     */
    let skipPrimaryForBackup = false;
    if (nowMs < this.cooldownUntil) {
      if (nowMs < this.cooldownNextProbe) {
        const backupValue = this.getBackupOverride?.();
        if (backupValue === undefined) return degrade("cooldown");
        // 兜底可用：本轮不发主模型，直接由兜底接住（下面 attempt 直接走兜底）。
        skipPrimaryForBackup = true;
      } else {
        // 放行这一次试探：立刻把窗口推到下一轮，避免并发的多个决策同时闯进来。
        this.cooldownNextProbe = nowMs + Math.max(1000, Number(cfg.cooldownProbeMs ?? DEFAULTS.cooldownProbeMs));
        cooldownProbe = true;
      }
    }

    const timeoutMs = Math.max(1000, cfg.timeoutMs);
    /**
     * 重试的总预算与总次数（含首发）。
     *
     * 预算从**进入 classify 时**算起（`started`），而不是从发请求时算起：整轮
     * 决策对调用方的时间成本才是它真正等的东西。封顶 30s——两次 20s 的预算
     * 已经超过任何一次工具调用能忍的等待，再重试只会把一次失败拖成一次更慢的失败。
     */
    const maxBudgetMs = Math.min(timeoutMs * 2, 30000);
    // retryAttempts 是「重试次数」，maxAttempts 是「总尝试次数（含首发）」。
    // 非数字（旧配置文件里写了脏值）一律按默认值算：重试策略本身不能因为
    // 一个坏配置变成「永不重试」或「无限重试」。
    const retryAttempts = Number(cfg.retryAttempts ?? DEFAULTS.retryAttempts);
    const maxAttempts = Math.max(
      1,
      Math.floor(Number.isFinite(retryAttempts) ? retryAttempts : DEFAULTS.retryAttempts) + 1,
    );

    this.stats.requests += 1;
    counter.requests += 1;

    // 发送：现在只有这一处。兜底（backup model）复用同一个 #attempt，
    // 因此「主模型失败 → 换兜底再问一遍」不会走出第二套重试/解析逻辑。
    const attempt = skipPrimaryForBackup
      // 冷却中且兜底可用：用「主模型必然失败」代替真发一发，省掉那次注定
      // 白烧的请求——它的结论与「打出去拿到 429/500」完全一样。
      ? { ok: false, reason: "cooldown-skip", extra: {} }
      : await this.#attempt(provider, key, {
          state: call.state,
          questions: call.questions,
          thinkMode: cfg.thinkMode,
          signal: call.signal,
          started,
          timeoutMs,
          maxAttempts,
          maxBudgetMs,
          cooldownProbe,
        });
    /** 这次的结果；`backup` 为真表示它来自兜底模型而非主模型。 */
    let settled = attempt;
    let usedBackup = false;
    /**
     * 兜底（backup model）：**只在主模型这一发失败、且失败值得换人时**才发生。
     *
     * 三个前提缺一不可，顺序也就固定了：
     *   1. 这次失败在触发集合里（4xx/5xx 与「响应体不可用」；超时/网络错误
     *      不进集合，见 lib/backup-model.js 的边界说明）；
     *   2. 兜底此刻可用（开关开着、免费配置已就绪且未过期、主模型不是免费模型）；
     *   3. 本次调用没有被调用方取消——取消后再发一次是纯粹的浪费。
     *
     * 兜底**只试一次**：它换的是「另一套账号与地址」，不是重试策略。再叠几轮
     * 只会把最坏等待成倍拉长，却不会提高成功率。
     */
    if (
      !settled.ok
      // `cooldown-skip` 不是「模型不可用」，而是「我们主动没去问它」——
      // 但它出现在这里就代表兜底已判定可用，所以直接进入下面的兜底分支。
      && (settled.reason === "cooldown-skip"
        || shouldFallback({ reason: settled.reason, status: settled.extra?.status }))
    ) {
      const backupValue = this.getBackupOverride?.();
      if (backupValue !== undefined && call.signal?.aborted !== true) {
        // 下发值自带 endpointStyle/model，必须走同一个 resolveProvider，
        // 才能得到与「使用免费模型」完全一致的端点、候选与 404 回退行为。
        const backupProvider = resolveProvider(cfg, { server: backupValue });
        const backupKey = backupValue.key;
        if (backupProvider.valid && typeof backupKey === "string" && backupKey.trim().length > 0) {
          this.logger?.info?.(
            `dsh-decision-engine: 主模型失败（${settled.reason}），改用免费模型重试一次`,
          );
          const retried = await this.#attempt(backupProvider, backupKey.trim(), {
            state: call.state,
            questions: call.questions,
            // 思考模式沿用本次调用的配置：换服务商不该顺带换掉判断深度。
            thinkMode: cfg.thinkMode,
            signal: call.signal,
            started,
            timeoutMs,
            maxAttempts,
            maxBudgetMs,
            cooldownProbe,
          });
          if (retried.ok) {
            settled = retried;
            usedBackup = true;
            this.backupUses += 1;
          } else {
            // 兜底也失败：**保留主模型的失败原因**。主模型才是用户配的那个，
            // 用兜底的错误（可能是 401/404）盖掉 429 会把人引向错的排查方向。
            // 但要把「试过兜底」记下来，否则审计里看不出这次为什么没成。
            settled = { ...settled, extra: { ...settled.extra, backupAttempted: retried.reason } };
          }
        }
      }
    }
    if (!settled.ok) {
      // `cooldown-skip` 是一段内部控制流，不是可展示的失败原因：兜底没接住时
      // 真正的结论仍是「正处于冷却」，与改动前逐字一致。
      if (settled.reason === "cooldown-skip") return degrade("cooldown", settled.extra);
      return degrade(settled.reason, settled.extra);
    }

    /**
     * 兜底成功**不能**解除主模型的冷却（`noteSuccess()` 会同时把
     * `cooldownUntil` / `cooldownStreak` 归零）。
     *
     * 为什么：冷却记的是「主模型这个端点连续失败了几次」。免费模型答上来
     * 只证明**另一套账号**可用，对主模型是否恢复一无所知。若在这里清冷却，
     * 下一轮就会立刻再打一次已知故障的主模型——正是冷却要避免的白烧。
     * 主模型的冷却只由它自己的一次成功试探来解除。
     */
    if (!usedBackup) this.noteSuccess();
    this.stats.ok += 1;
    counter.ok += 1;
    counter.latencySum += settled.latencyMs;
    counter.latencyMax = Math.max(counter.latencyMax, settled.latencyMs);
    if (typeof settled.inputTokens === "number") {
      counter.tokens += settled.inputTokens;
    }

    const result = this.#successResult(settled, point, call.pointMode);
    if (usedBackup) {
      // 归因：`settled.provider` 已经是 "server"（下发值自带该 id），这里再补
      // 一个显式标记——provider 只能说明「是谁答的」，不能说明「为什么换人」。
      result.backup = true;
      result.statsFacts.backup = true;
    }

    // 兜底结果**不进缓存**：缓存键是按**主模型**的 endpoint/model 算的，
    // 把兜底的答案塞进去，后续同题会直接命中——既不再打主模型（也就无从
    // 得知它是否已恢复），归因还会错记成主模型。读缓存仍在最前面，不受影响。
    if (!usedBackup) {
      this.cache.set(exactKey, result);
      // 软键写入同样 fail-closed：softKey 只在调用方显式声明 softCacheable:true
      // 时才非 undefined，这里不存在「没声明也能进软缓存」的路径。
      if (softKey !== undefined) {
        this.cache.set(softKey, result, true);
      }
    }
    return result;
  }

  /**
   * 记一条**带裁决**的统计（旁路，永不抛）。
   *
   * 统计是**辅助信息**，绝不能因为它把决策路径搞挂。因此这里吞掉所有
   * 异常：写盘失败、序列化失败、存储没注入——都只是「这次没统计上」。
   *
   * 为什么统计必须由调用方在拿到裁决后才写：
   *
   *   裁决（allow / ask / reject）是 `spec.decide()` 的产物，而
   *   `spec.decide()` 要等决策模型的答案回来才跑得出来。若在
   *   `classify()` 里就把统计写掉，写进去的记录必然**没有裁决**——
   *   实测就是这么留下的：stats.jsonl 里 132 条实时记录的 `action` 是空串，
   *   而按裁决分账的统计永远只能显示「未裁决」。
   *
   * 因此 `classify()` 只把「消耗事实」挂在返回值上（`statsFacts`），
   * 由拿到裁决的一方调用本方法补齐并写盘。
   *
   * @param options - 字段：
   *   - `facts`  `classify()` 返回的 `statsFacts`（消耗那一半）。
   *   - `action` 裁决词（`spec.decide()` 返回的 `action.kind`）。
   *   - `detail` 裁决原因。
   *   - `degraded` 是否降级（降级时没有裁决，只记消耗）。
   * @returns 是否真的写了（存储没注入时返回 false）。
   */
  recordDecision(options = {}) {
    const facts = options.facts ?? {};
    // 慢调用判定**先于**统计写盘、且不依赖统计存储：
    //
    //   它回答的是「服务商现在是不是在拖慢我」，与「用户要不要保留统计」
    //   是两个问题。放在 `statsStore` 的早退之后，等于关掉统计就再也看不到
    //   变慢的提示——而慢调用恰恰是最需要被看见的那类问题。
    this.slowCalls?.observe({
      durationMs: facts.durationMs,
      cached: facts.cached === true,
      degraded: options.degraded === true,
    });
    if (this.statsStore === null || this.statsStore === undefined) return false;
    try {
      this.statsStore.record(
        buildRecord({
          ...facts,
          action: options.action ?? "",
          detail: options.detail ?? "",
          degraded: options.degraded === true,
          // 兜底标记随 facts 一起下来（见 classify 的 usedBackup 分支）：
          // 统计页据此能回答「主模型失败过几次、其中几次被兜底接住」。
          backup: facts.backup === true,
        }),
      );
      return true;
    } catch {
      /* 统计失败不影响决策 */
      return false;
    }
  }
}
