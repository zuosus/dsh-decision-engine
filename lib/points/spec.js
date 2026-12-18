/**
 * 每个决策点的「问题 / 答案 / 处置」三件套 —— 全部是纯函数。
 *
 * 这一层刻意不含任何 DSH 依赖：不发请求、不碰会话、不读文件。它只做三件事：
 *
 *   build(input)  把某次触发点的现场压成 state + questions（发给决策模型的东西）
 *   parse(answers) 校验决策模型回来的答案形状，不合格一律返回 undefined（→ 降级）
 *   decide(parsed, cfg) 纯函数映射成处置（switch / advise / prune / continue / deny …）
 *
 * 之所以这样切分：决策模型的端点只接受三种题型（choice / score / noul），
 * 每种题型的返回形状都不同，而「答案形状不对」必须降级放行——不能因为模型
 * 返回畸形数据就放宽策略。把形状校验集中在这里，每个决策点都走同一条
 * 「不合格即 undefined」的路径，测试也只需要对着这三个纯函数写。
 *
 * 端点实测约束（写死在这里，避免各决策点各写一套）：
 *
 *   choice  criteria 必须是非空对象或数组 → 回 {type:'choice', choice, confidence,
 *           probabilities, none_probability}
 *   score   criteria 必须是 2–10 个档位 → 回 {type:'score', score: 浮点档位, confidence,
 *           probabilities, legend}
 *   noul    回 {type:'noul', noul: 概率}
 *
 * @module dsh-decision-engine/points/spec
 */

import { SCOPE_KINDS } from "../scope.js";
import { TASK_TIERS, findTier, sameSelection, taskTierConfidenceFloor } from "../task-tier.js";

/**
 * 校验一个概率值：必须是 [0,1] 内的有限数，否则返回 undefined。
 *
 * 刻意**不做夹取**：越界值说明响应是畸形的，应当走降级（不改行为）。
 * 夹取会把 `noul: 1.7` 悄悄变成 1.0，等于让畸形数据取得了最强的效果——
 * 与「形状不符即降级」的原则相反。
 *
 * @param value - 待校验的值。
 * @returns 合法的概率，或 undefined。
 */
function unit(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  if (value < 0 || value > 1) return undefined;
  return value;
}

/**
 * 把浮点比值夹到 [0,1]。
 *
 * 只用于 score 的归一化：`score / (levels-1)` 在浮点边界上可能给出
 * 1.0000000000000002（例如 4/4 的累积误差），那是合法的 1，不该被判畸形。
 *
 * @param value - 比值。
 * @returns 夹取后的值，或 undefined（非有限数）。
 */
function clamp01(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Math.min(1, Math.max(0, value));
}

/**
 * 读一条 choice 答案。
 * @param answers - 端点返回的 answers 对象。
 * @param key - 问题 id。
 * @returns `{choice, confidence, probabilities}`，或 undefined。
 */
export function readChoice(answers, key) {
  const raw = answers?.[key];
  if (raw === null || typeof raw !== "object") return undefined;
  if (raw.type !== "choice") return undefined;
  if (typeof raw.choice !== "string" || raw.choice.length === 0) return undefined;
  const confidence = unit(raw.confidence);
  if (confidence === undefined) return undefined;
  return {
    choice: raw.choice,
    confidence,
    probabilities: raw.probabilities !== null && typeof raw.probabilities === "object" ? raw.probabilities : {},
  };
}

/**
 * 读一条 noul 答案。
 * @param answers - 端点返回的 answers 对象。
 * @param key - 问题 id。
 * @returns 概率，或 undefined。
 */
export function readNoul(answers, key) {
  const raw = answers?.[key];
  if (raw === null || typeof raw !== "object") return undefined;
  if (raw.type !== "noul") return undefined;
  return unit(raw.noul);
}

/**
 * 读一条 score 答案并归一到 [0,1]。
 *
 * 端点把 score 返回成「档位浮点数」（0 …. levels-1），不是概率；例如 5 档时
 * 1.85 表示约 0.46。归一在这里做，下游阈值就都能用 0–1 表达。
 *
 * @param answers - 端点返回的 answers 对象。
 * @param key - 问题 id。
 * @param levels - 该题的档位数。
 * @returns 归一后的分数，或 undefined。
 */
export function readScore(answers, key, levels) {
  const raw = answers?.[key];
  if (raw === null || typeof raw !== "object") return undefined;
  if (raw.type !== "score") return undefined;
  const numeric = Number(raw.score);
  if (!Number.isFinite(numeric)) return undefined;
  // 档位必须落在 [0, levels-1]；越界即畸形，不夹取（同 unit 的理由）。
  const span = Math.max(1, levels - 1);
  if (numeric < 0 || numeric > span) return undefined;
  const score = clamp01(numeric / span);
  if (score === undefined) return undefined;
  return score;
}

/** 统一的证据串：写进 reason 与遥测，方便事后校准时对照。 */
function evidence(parts) {
  return parts
    .filter(([, value]) => value !== undefined)
    .map(([name, value]) => `${name}=${value.toFixed(2)}`)
    .join(" ");
}

/**
 * 分派偏好的取值（DEC-134）。
 *
 * 三个值就是用户在「守卫行为」里看到的三档：
 *
 *   `inline`   优先主 agent 自己做（抬高门槛）
 *   `default`  不偏置，完全按决策模型自己的判断（默认值）
 *   `delegate` 优先分派出去（降低门槛）
 *
 * 值与决策点自己的 scope 选项同名不是巧合：用户选「偏分派」时，最想要的就是
 * 那条 `subagent` / `team` 分支；选「偏内联」时就是 `inline` 分支。同名让
 * 配置、日志、界面三处说的是同一句话。
 */
export const DELEGATE_PREFERENCES = ["inline", "default", "delegate"];

/**
 * 每一档对门槛的平移量（DEC-134）。
 *
 * 正数 = 门槛抬高 = 更难分派。**只平移门槛，不改模型答案**：见 delegate.decide
 * 的注释——给概率加减分会让日志里的 conf 与模型真实输出对不上。
 *
 * 置信闸与并行闸同步平移：只动置信闸的话，「偏分派」在 team 分支上会卡在
 * 并行闸前面，等于偏好只生效了一半。
 */
const DELEGATE_PREFERENCE_BIAS = {
  inline: { confidence: 0.15, parallel: 0.15 },
  default: { confidence: 0, parallel: 0 },
  delegate: { confidence: -0.15, parallel: -0.15 },
};

/**
 * 把配置里的偏好规整成合法取值。
 *
 * 未知值一律当 `default`：配置文件可能被手改错、也可能是更新版本写下的新档位。
 * 静默反转（例如把未知值当 `inline`）会让用户以为自己选的分派偏好被无视，
 * 而退回默认至少行为可预测、且与「没配置」一致。
 *
 * @param value - 配置值。
 * @returns 三个合法取值之一。
 */
export function normalizeDelegatePreference(value) {
  return typeof value === "string" && DELEGATE_PREFERENCES.includes(value) ? value : "default";
}

/**
 * 把门槛夹进 [0,1]。
 *
 * 偏置是加减法，用户可能把门槛本身配到 0 或 1，加减之后就出界了。出界的门槛
 * 会让比较恒真/恒假（`conf < -0.15` 永远不成立），等于偏好变成了强制。
 *
 * @param value - 待夹取的门槛。
 * @returns [0,1] 内的值。
 */
function clampUnit(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

/**
 * 各决策点的规格。
 *
 * 每个条目实现：
 *   build(input)         → { state, questions }
 *   parse(answers)       → 解析结果 或 undefined（形状不合格）
 *   decide(parsed, cfg)  → { kind, reason, … }
 */
export const POINT_SPECS = {
  // ---------------------------------------------------------------- 任务档位
  /**
   * 按任务类别（关键/攻坚、常规、工具）选择模型组里的具体路由（DEC-119）。
   *
   * 一个 choice 同时定「类别」与「组内路由」：选项是「档位 × 模型组路由」的
   * 组合（`r0`…），值写明 `<类别> — <provider>/<model>`。拆成两问会让小模型
   * 给出互相矛盾的答案（类别选了工具、路由却挑了攻坚组的模型），而答案矛盾
   * 时唯一安全的处置是整次放弃——等于白问。组合选项让矛盾在结构上不存在，
   * 合法性也由本地保证：只有经宿主确认可用的路由才会进入 input.candidates。
   *
   * 思考强度不在这里选：它属于用户为这一档配置的「思考强度」，由适配器随
   * 路由一起落地（`effort`），模型不参与猜 effort id。
   */
  taskTier: {
    build(input) {
      const candidates = Array.isArray(input.candidates) ? input.candidates : [];
      const criteria = {};
      candidates.forEach((candidate, index) => {
        const tier = findTier(candidate?.tier);
        const routeText = `${candidate?.provider ?? ""}/${candidate?.model ?? ""}`;
        criteria[`r${index}`] = `${tier?.labelEn ?? candidate?.tier ?? "unknown"} — ${routeText}`;
      });
      const categories = {};
      for (const tier of TASK_TIERS) categories[tier.id] = tier.descriptionEn;
      const current = input.current;
      return {
        state: {
          turn: input.turn,
          step: input.step,
          incoming: input.incoming ?? "",
          recent: input.recent ?? "",
          current:
            typeof current?.provider === "string" && typeof current?.model === "string"
              ? `${current.provider}/${current.model}${current.reasoningEffort ? ` @ ${current.reasoningEffort}` : ""}`
              : "",
          timing: input.timing ?? "turn",
          afterToolResult: input.afterToolResult === true,
          categories,
          candidates: Object.values(criteria),
        },
        questions: {
          route: {
            type: "choice",
            instructions:
              "Classify the work of this step as critical, routine, or tool/mechanical by how much reasoning it truly needs, "
              + "then pick one model route from that category's model group. Each option is labelled "
              + "'<category> — <provider>/<model>'. Prefer a cheaper category for mechanical or routine work, "
              + "and pick critical when the answer needs deep reasoning or a mistake is costly.",
            criteria,
          },
        },
      };
    },
    parse(answers) {
      const route = readChoice(answers, "route");
      if (route === undefined) return undefined;
      if (!/^r\d+$/.test(route.choice)) return undefined;
      return { route: route.choice, confidence: route.confidence };
    },
    decide(parsed, cfg, input) {
      const candidates = Array.isArray(input?.candidates) ? input.candidates : [];
      const index = Number(parsed.route.slice(1));
      const target = Number.isInteger(index) && index >= 0 && index < candidates.length ? candidates[index] : undefined;
      const note = evidence([["conf", parsed.confidence]]);
      if (target === undefined || typeof target.provider !== "string" || typeof target.model !== "string") {
        return { kind: "keep", reason: `decision-engine-tasktier: 候选模型组已变化，沿用当前模型（${note}）` };
      }
      // 置信门槛（DEC-126）：不够就保持当前选择，不能被一次低置信的猜测切走。
      const floor = taskTierConfidenceFloor(cfg, candidates.length);
      if (typeof parsed.confidence === "number" && parsed.confidence < floor) {
        return { kind: "keep", reason: `decision-engine-tasktier: 置信不足（${note} < ${floor.toFixed(2)}），沿用当前模型` };
      }
      const tier = findTier(target.tier);
      const effort = typeof target.effort === "string" && target.effort.length > 0 ? target.effort : undefined;
      const selection = {
        provider: target.provider,
        model: target.model,
        ...(effort === undefined ? {} : { reasoningEffort: effort }),
      };
      const label = tier?.label ?? target.tier;
      const rendered = `${target.provider}/${target.model}${effort === undefined ? "" : ` @ ${effort}`}`;
      if (sameSelection(input?.current, selection)) {
        return {
          kind: "keep",
          tier: target.tier,
          provider: target.provider,
          model: target.model,
          ...(effort === undefined ? {} : { effort }),
          reason: `decision-engine-tasktier: 当前已是 ${label} 档的 ${rendered}（${note}）`,
        };
      }
      return {
        kind: "switch",
        tier: target.tier,
        provider: target.provider,
        model: target.model,
        ...(effort === undefined ? {} : { effort }),
        reason: `decision-engine-tasktier: ${label} → ${rendered}（${note}）`,
      };
    },
  },

  // ------------------------------------------------------------ 子任务分派
  /**
   * 判断该自己接着做、开 subagent、还是组 agent team。
   *
   * 只在「本轮第一步 + 有新的用户输入」时判断：那是唯一可能改变分派决策的时刻，
   * 每步都问等于每步多等 2 秒。生效时注入一条 runtime-context 提示，而不是
   * 替模型去开子代理——工具选择仍然归模型。
   */
  delegate: {
    build(input) {
      const state = {
        turn: input.turn,
        step: input.step,
        incoming: input.incoming ?? "",
        recent: input.recent ?? "",
      };
      return {
        state,
        questions: {
          scope: {
            type: "choice",
            instructions:
              "Should this work continue inline in the current agent, be delegated to one subagent, or require an agent team working in parallel?",
            criteria: {
              inline: "Small, single-threaded work the current agent can finish directly",
              subagent: "Self-contained but sizeable work with its own context, better isolated from this conversation",
              team: "Several genuinely independent parts that must run in parallel and then be merged",
            },
          },
          parallel: {
            type: "noul",
            instructions:
              "Would this work split into parts that could run concurrently without waiting on each other?",
          },
          blocking: {
            type: "noul",
            instructions:
              "Is the next action blocked on a fact the current agent can only learn by doing the work itself right now?",
          },
        },
      };
    },
    parse(answers) {
      const scope = readChoice(answers, "scope");
      const parallel = readNoul(answers, "parallel");
      const blocking = readNoul(answers, "blocking");
      if (scope === undefined || parallel === undefined || blocking === undefined) return undefined;
      if (scope.choice !== "inline" && scope.choice !== "subagent" && scope.choice !== "team") return undefined;
      return { scope: scope.choice, confidence: scope.confidence, parallel, blocking };
    },
    /**
     * @param parsed - 已校验的答案。
     * @param cfg - 当前配置。
     *
     * 实测校准的重要发现：`choice` 的 `confidence` 是**被选中项的概率**，
     * 三个选项平分时天然只有 0.33。实测「明确可并行的大活」给出
     * team=0.99/conf=0.98（可信），而「需要先看代码」给出 inline=0.69/conf=0.53
     * （模糊）。因此置信门槛必须按选项数校准，不能固定 0.6——否则多选项
     * 场景下永远判不出 advise。这里按 `1/选项数` 的相对倍数判定：
     * 概率至少要显著高于均分才认为模型真有倾向。
     *
     * ## 用户偏好（DEC-134）
     *
     * `cfg.delegatePreference` 是用户对这一点的**倾向**，不是指令：它平移
     * 门槛，模型答案一个字都不改。之所以平移门槛而不是给 confidence 加减分：
     *
     *   1. 门槛是「多确定才算数」，本来就是用户能表态的量；给概率本身加减分
     *      会让日志里 `conf=0.62` 与模型真实输出对不上，事后无法复现判断；
     *   2. 平移门槛对**所有**判据（置信闸、并行闸）一致生效，而给概率加分只
     *      影响第一道闸——组队偏好就只成功一半。
     *
     * 平移量取 0.15：实测同一任务在不同提示下 confidence 常见跨度为 0.1~0.2，
     * 0.15 足以把「边缘案例」翻面，又不会把「模型其实没倾向」（≈0.33）也
     * 硬拗成分派。**blocking 是硬否决，不受偏好影响**——「下一步必须自己
     * 先看」是事实约束，不是倾向问题。
     */
    decide(parsed, cfg) {
      const preference = normalizeDelegatePreference(cfg.delegatePreference);
      const bias = DELEGATE_PREFERENCE_BIAS[preference];
      const note = evidence([
        ["conf", parsed.confidence],
        ["par", parsed.parallel],
        ["block", parsed.blocking],
      ]) + (preference === "default" ? "" : ` pref=${preference}`);
      // 三个选项 → 均分 0.333；乘 1.5 得 0.5 作为「有倾向」的门槛。
      const floor = clampUnit(Math.max(cfg.delegateConfidenceFloor, 0.5) + bias.confidence);
      const parallelFloor = clampUnit(cfg.delegateParallelFloor + bias.parallel);
      if (parsed.confidence < floor) {
        return { kind: "inline", reason: `decision-engine-delegate: 分派置信不足（低于 ${floor.toFixed(2)}），接着自己做（${note}）` };
      }
      if (parsed.blocking >= cfg.delegateBlockingFloor) {
        return { kind: "inline", reason: `decision-engine-delegate: 下一步被本地事实阻塞，接着自己做（${note}）` };
      }
      if (parsed.scope === "team") {
        // team 还需要真并行才有意义：串行工作进行组队只是多付上下文。
        if (parsed.parallel >= parallelFloor) {
          return { kind: "advise", target: "team", reason: `decision-engine-delegate: 建议组 agent team（${note}）` };
        }
        return { kind: "inline", reason: `decision-engine-delegate: 建议组队但并行度不足，接着自己做（${note}）` };
      }
      if (parsed.scope === "subagent") {
        return { kind: "advise", target: "subagent", reason: `decision-engine-delegate: 建议开 subagent（${note}）` };
      }
      return { kind: "inline", reason: `decision-engine-delegate: 继续内联处理（${note}）` };
    },
  },
  // ------------------------------------------------------------ 子代理模型
  /**
   * 判断一个派生出的 subagent 适合用哪个模型、哪个推理强度。
   *
   * 宿主默认让子代理**原样继承 lead 的 provider / model / 推理强度**。这个
   * 默认值在两类情况下都是错的，而且错法相反：把调研类任务交给 lead 的强模型
   * 是纯浪费，把强模型的活交给便宜档是一次坏产出。
   *
   * ## 判据是「选哪个候选」而不是「打几分」
   *
   * 决策端点只有三种题型，**没有自由文本**，所以「让决策模型自己挑模型」在
   * 协议上的唯一形态就是 `choice`：把宿主已经确认可用的路由当选项，让模型
   * 直接选一个。这比「打两个分数再本地映射档位」更直接，也更符合本点的目的
   * ——用户要的是插件自己决定，而不是把决定拆成一半再由配置补上。
   *
   * 选项里**始终包含 lead 当前路由**（并标注出来），因此「继承」永远是模型
   * 的一个合法选择，而不是只能从候选里挑一个别的。这一点很重要：当任务确实
   * 需要 lead 那个模型时，模型必须能选它。
   *
   * 合法性由本地保证：选项全部来自宿主确认可用的路由，模型回传的是短 id
   * （`r0`…），本地再映射回真实路由——模型没有机会拼出一条不存在的路由。
   */
  spawnModel: {
    build(input) {
      const routes = Array.isArray(input.routes) ? input.routes : [];
      const criteria = {};
      // 「lead 当前路由」的标注只给第一个匹配的候选：档位候选可能让同一条路由
      // 在多档里各出现一次（关键档与常规档共用同一批模型、只是强度不同），
      // 全标上会让模型分不清哪个才是「原样继承」的那个选项。
      let markedCurrent = false;
      routes.forEach((route, index) => {
        const base =
          typeof route?.provider === "string" && typeof route?.model === "string"
            ? `${route.provider}/${route.model}`
            : "";
        if (base.length === 0) return;
        // 带合法档位的候选（DEC-136）：把档位类别写在路由文本前面，与 taskTier
        // 的 `<category> — <provider>/<model>` 同一格式。档位与路由合成一个
        // 选项，二者就不可能互相矛盾（模型不能选「常规档」却拿到攻坚档的路由）。
        const tier = typeof route?.tier === "string" ? findTier(route.tier) : undefined;
        const text = tier === undefined ? base : `${tier.labelEn} — ${base}`;
        const current =
          !markedCurrent &&
          typeof input.current?.provider === "string" &&
          typeof input.current?.model === "string" &&
          input.current.provider === route.provider &&
          input.current.model === route.model;
        if (current) markedCurrent = true;
        criteria[`r${index}`] = current ? `${text} (the lead's current route)` : text;
      });
      const state = {
        task: input.task ?? "",
        description: input.description ?? "",
        depth: input.depth ?? 0,
        candidates: Object.values(criteria),
        current: typeof input.current?.provider === "string" ? `${input.current.provider}/${input.current.model}` : "",
        recent: input.recent ?? "",
      };
      const hasTierCandidates = routes.some((route) => typeof route?.tier === "string" && findTier(route.tier) !== undefined);
      const tierNote = hasTierCandidates
        ? " Options prefixed with a task category (Critical / Routine / Tool) come from the user's task-tier model groups: "
          + "their reasoning effort is fixed per category (critical = highest the model offers, routine = model default, tool = off / low). "
          + "Pick the category that matches the reasoning the subtask truly needs; an option without a category prefix uses the lead's model with a predicted depth."
        : "";
      return {
        state,
        questions: {
          /**
           * 主判据：这条子任务该用哪个候选路由。
           *
           * 措辞刻意把「能力」与「成本」两件事一起说：只问能力会让模型永远
           * 选最强的那个（保守但毫无收益），只问成本会让它把关键活也下沉。
           */
          route: {
            type: "choice",
            instructions:
              "Which route should this delegated subtask use? Weigh the reasoning capability the work actually needs against cost: "
              + "route mechanical, research, or summarization work to a cheaper route, and keep demanding or high-fidelity work on a stronger one. "
              + "Picking the lead's current route is correct when the task genuinely needs that much capability."
              + tierNote,
            criteria,
          },
          /**
           * 思考深度。与路由分开问，因为二者会分离：一次「照抄一段结论」是
           * 高能力但零思考；一次「把两个互相矛盾的口径算清楚」是低能力但深思考。
           * 合成一个问题会让其中一类必然被估错。
           *
           * 带档位的候选不使用这个分数（强度按档固定推导，DEC-136）；只有
           * 没有档位的回退候选才继续用它映射 effort。
           */
          depth: {
            type: "score",
            instructions:
              "How much step-by-step deliberation does this task need before the answer is safe to state — multi-step derivation, cross-checking conflicting sources, or careful trade-off reasoning?",
            criteria: ["none", "shallow", "some", "deep", "exhaustive"],
          },
        },
      };
    },
    parse(answers) {
      const route = readChoice(answers, "route");
      const depth = readScore(answers, "depth", 5);
      if (route === undefined || depth === undefined) return undefined;
      // 只接受 `r<数字>` 形状：模型偶尔会回传别的字符串（例如它把路由文本
      // 原样填回来）。那种答案无法可靠映射回候选，按形状不合格降级。
      if (!/^r\d+$/.test(route.choice)) return undefined;
      return { route: route.choice, confidence: route.confidence, depth };
    },
    /**
     * @param parsed - 已校验的答案。
     * @param cfg - 当前配置。
     * @param input - 本次现场（含候选，供映射回真实路由）。
     *
     * 两种候选走两条返回协议（DEC-136）：
     *   - 带档位的候选：返回 `tier` 与按档推导好的 `effort`（可能缺省），
     *     不返回 `depth`——强度不再由预测的深度决定。
     *   - 无档位的回退候选：保持旧协议，返回 `depth` 供调用方 `effortForScore`。
     */
    decide(parsed, cfg, input) {
      const routes = Array.isArray(input?.routes) ? input.routes : [];
      const index = Number(parsed.route.slice(1));
      const target = Number.isInteger(index) && index >= 0 && index < routes.length ? routes[index] : undefined;
      const note = evidence([["conf", parsed.confidence], ["depth", parsed.depth]]);
      if (target === undefined) {
        return { kind: "keep", reason: `decision-engine-spawnmodel: 候选路由已变化，沿用 lead 的模型（${note}）` };
      }
      const current = input?.current;
      // 选中的就是 lead 当前路由 → 不必改任何东西（避免一次无意义的 select）。
      if (
        typeof current?.provider === "string" &&
        current.provider === target.provider &&
        current.model === target.model
      ) {
        return { kind: "keep", reason: `decision-engine-spawnmodel: 该任务就该用 lead 的模型（${note}）` };
      }
      const tier = typeof target.tier === "string" ? findTier(target.tier) : undefined;
      if (tier !== undefined) {
        // 档位候选：思考强度按档固定推导（关键 = 最高、常规 = 跟随默认、
        // 工具 = 优先 off / low），推导结果由调用方在装配候选时算好放在
        // `target.effort` 里；这里只负责透传，凭深度回算会破坏「按档固定」。
        const effort = typeof target.effort === "string" && target.effort.length > 0 ? target.effort : undefined;
        return {
          kind: "switch",
          reason: `decision-engine-spawnmodel: 子任务适合${tier.label}档的 ${target.provider}/${target.model}（tier=${target.tier} ${note}）`,
          provider: target.provider,
          model: target.model,
          tier: target.tier,
          ...effort === undefined ? {} : { effort },
        };
      }
      return {
        kind: "switch",
        reason: `decision-engine-spawnmodel: 子任务适合 ${target.provider}/${target.model}（${note}）`,
        // 具体路由由适配器落地：spec 层不持有宿主对象，也就无从 select。
        provider: target.provider,
        model: target.model,
        depth: parsed.depth,
      };
    },
  },

  // ------------------------------------------------------------ 上下文压缩
  /**
   * 判断现在该摘要压缩，还是只丢掉几条已经没用的工具结果。
   *
   * 后者完全不花摘要的钱：compaction-basic 在每一步都会重新测量压力，
   * 我们把体积压到阈值以下，它就直接跳过摘要（`measure.totalTokens <
   * spec.thresholdTokens → return null`）。这是本决策点唯一真实可执行的动作。
   */
  compact: {
    build(input) {
      const state = {
        totalTokens: input.totalTokens,
        triggerTokens: input.triggerTokens,
        oversized: input.oversized ?? 0,
        nodes: input.nodes ?? 0,
        recent: input.recent ?? "",
      };
      return {
        state,
        questions: {
          /**
           * 实测：问「策略该 prune 还是 summarize」时，两类输入都答 prune
           * （0.98 / 0.86），完全没有区分力——因为从模型视角看，丢工具结果
           * 的中间段永远是「便宜且看起来安全」的。
           *
           * 换成问「结论是否已经被写进对话」之后，两类给出 0.81 / 0.41，
           * 这是真正能分开的事实判断：模型只需要看 recent 里有没有落地的
           * 结论，不需要判断抽象的「策略」。
           */
          distilled: {
            type: "noul",
            instructions:
              "Has the essential information from those oversized tool results already been distilled into the recent conversation — a conclusion, decision, or summary the agent has written down?",
          },
          /**
           * 安全否决项：剩余工作仍需要逐字原文时绝不裁掉中间段。
           * 实测两类都低（0.26 / 0.26），因此它只作否决、不作主判据。
           */
          verbatim_needed: {
            type: "noul",
            instructions:
              "Does the remaining work still require the verbatim middle of those tool outputs — exact line numbers, long identifiers, or values not yet copied into the conversation?",
          },
        },
      };
    },
    parse(answers) {
      const distilled = readNoul(answers, "distilled");
      const verbatim = readNoul(answers, "verbatim_needed");
      if (distilled === undefined || verbatim === undefined) return undefined;
      return { distilled, verbatim };
    },
    decide(parsed, cfg) {
      const note = evidence([
        ["dist", parsed.distilled],
        ["verb", parsed.verbatim],
      ]);
      if (parsed.verbatim >= cfg.compactVerbatinFloor) {
        return { kind: "summarize", reason: `decision-engine-compact: 仍需逐字原文，交给摘要压缩（${note}）` };
      }
      if (parsed.distilled >= cfg.compactDistilledFloor) {
        return { kind: "prune", reason: `decision-engine-compact: 结论已落地，只丢陈旧工具结果并跳过摘要（${note}）` };
      }
      return { kind: "summarize", reason: `decision-engine-compact: 结论尚未落地，交给摘要压缩（${note}）` };
    },
  },

  // ------------------------------------------------------------ 轮次延续
  /**
   * 判断再来一轮还有没有增量价值。生效时用 `agent.steer()` 注入一条提示把
   * 轮次再撑起来；不生效就什么都不做，让这一轮自然结束。
   *
   * ## 边界（DEC-045）
   *
   * 本点**不能**在「模型正在等用户」时续轮。那种轮次里的「未完成」不是
   * 活没干完，而是**决定权在用户手上**——插件此时续一轮，等于用一个小模型
   * 的判断把用户的选择权顶掉（「你要不要选 A 还是 B？」被当成「A 还没做完，
   * 我接着做」）。
   *
   * 「是否在等用户」**无法确定性判定**（宿主没有这个状态位，见 DEC-045 的
   * 宿主核对），所以交给模型判；但模型的判断**只用于让位**（本点退出、
   * 不续轮），**不会**用于「替用户选」。
   */
  turnStop: {
    build(input) {
      const state = {
        turn: input.turn,
        last: input.last ?? "",
        pendingTools: input.pendingTools ?? 0,
        steered: input.steered ?? 0,
      };
      return {
        state,
        questions: {
          unfinished: {
            type: "noul",
            instructions:
              "Is there clearly identified remaining work in the user's request that this turn has not done yet?",
          },
          value: {
            type: "noul",
            instructions:
              "Would another round produce a materially better or more complete result, rather than restating or padding what is already said?",
          },
          closed: {
            type: "noul",
            instructions: "Has the user's request been fully answered as stated?",
          },
          /**
           * 边界判定（DEC-045）：这一轮是不是**在等用户**。
           *
           * 问法刻意只问「在等用户」这一件事，不问「在等用户做什么」——
           * 端点没有自由文本，模型也**没有资格**回答后者：那正是「替用户
           * 做决定」的入口。模型能给的只是「这一轮该交给用户了」这一个信号。
           *
           * 三种「在等用户」的形态都算：问了事实、给了几套方案让用户挑、
           * 或者明说「你决定」。
           */
          awaiting_user: {
            type: "noul",
            instructions:
              "Is this turn waiting on the user — asking them a question, presenting alternative options for them to choose from, or deferring a decision to them — rather than waiting for more work to be done?",
          },
        },
      };
    },
    parse(answers) {
      const unfinished = readNoul(answers, "unfinished");
      const value = readNoul(answers, "value");
      const closed = readNoul(answers, "closed");
      if (unfinished === undefined || value === undefined || closed === undefined) return undefined;

      /**
       * 边界问题缺席 = **这个端点跑不了本点**，整点降级，而不是「判不出来就照判」。
       *
       * 曾经的口径是 fail-open：缺席 = 不据此改变行为，直接往下走 unfinished
       * 判据。那条路有个致命形状——旧/兼容端点不认识 `awaiting_user`，于是在
       * 「你要选 A 还是 B？」这种轮次上，模型对 unfinished 必然给高分（确实
       * 「没干完」），实测 unfin 0.83 / value 0.39 双双过线 → `continue`，
       * 插件注入 steer 把轮次撑下去，**用一个小模型的判断把用户的选择权顶掉**。
       * 那正是 DEC-045 要防的事，只是从「判错」换成了「判不出来还硬判」。
       *
       * 为什么不学 fork 那样「缺席即 stop」：`stop` 是一个**裁决**，它会写进
       * 决策历史、计入裁决构成，等于告诉用户「我判断过了，该停」。可实际发生
       * 的是「这一问根本没答案」——把「协议不兼容」伪装成「判断结果是停」，
       * 统计与页面都会被这条假裁决污染。
       *
       * 所以这里返回降级信号（见 lib/engine.js 对 `{ degraded }` 的处理）：
       * 本轮不续轮、**不留裁决**、统计里落在「未裁决」那格，明细能看出原因。
       * 端点补上这一问之后，本点自动恢复——不需要用户做任何事。
       */
      const awaitingUser = readNoul(answers, "awaiting_user");
      if (awaitingUser === undefined) {
        return { degraded: "turnstop-boundary-question-unavailable" };
      }
      return { unfinished, value, closed, awaitingUser };
    },
    /**
     * @param parsed - 已校验的答案。
     * @param cfg - 当前配置。
     *
     * 实测（同一轮两种输入）：
     *   已完成    closed 0.74 / unfin 0.09 / value 0.09
     *   未完成    closed 0.28 / unfin 0.83 / value 0.39
     *
     * 判据顺序很关键：**先看 unfin**。若先看 closed，则「未完成」那组
     * 因为 closed=0.28 不达线，会落到最后的默认 stop —— 而它恰恰是该续轮的。
     * 只有 unfin 低（确实没剩活）时才允许按 closed 收束。
     *
     * **但 unfin 之前还有一道边界（DEC-045）**：模型在等用户时，unfin 会很高
     * （「还没决定用哪个方案」既没干完、也不 closed）。这时续轮就是越权，
     * 所以边界判定排在最前面，且它的结果**只可能是让位**（`defer`）——
     * 本插件不会因为「在等用户」而替用户做任何决定，它只是不插手。
     */
    decide(parsed, cfg) {
      const note = evidence([
        ["unfin", parsed.unfinished],
        ["value", parsed.value],
        ["closed", parsed.closed],
      ]);
      // 边界第一道（DEC-045）：这一轮在等用户 → 让位，绝不续轮。
      //
      // 门槛取 0.5 而不是更高：漏判（把「在等用户」当成「没干完」）的代价是
      // 替用户把选择顶掉——那是本插件最不该犯的错；而误判（把「干完了」当成
      // 「在等用户」）的代价只是少续一轮，收益是保守。
      //
      // 裁决词用 `defer` 而不是 `stop`：两者都不续轮，但 `defer` 明说
      // 「是因为这一轮在等用户，插件主动让位」。这个区别要能在「决策历史」
      // 页看见——否则用户无法回答「插件为什么这次没替我做完」。
      const awaiting = parsed.awaitingUser;
      if (awaiting !== undefined && awaiting >= cfg.turnStopAwaitingUserFloor) {
        return {
          kind: "defer",
          scope: SCOPE_KINDS.awaitingUser,
          reason: `decision-engine-turnstop: 这一轮在等用户决定，插件让位不介入（${note} await=${awaiting.toFixed(2)}）`,
        };
      }
      // 排在前面：确实还有活，且续一轮有增量价值 → 续。
      if (parsed.unfinished >= cfg.turnStopUnfinishedFloor && parsed.value >= cfg.turnStopValueFloor) {
        return { kind: "continue", reason: `decision-engine-turnstop: 仍有未完成的活，续一轮（${note}）` };
      }
      if (parsed.closed >= cfg.turnStopClosedFloor) {
        return { kind: "stop", reason: `decision-engine-turnstop: 请求已完成，收束轮次（${note}）` };
      }
      return { kind: "stop", reason: `decision-engine-turnstop: 再来一轮没有增量价值（${note}）` };
    },
  },

  // ------------------------------------------------------------ 检索必要性
  /**
   * 判断这条信息是否已经知道、或能否直接从上下文推断，避免不必要的搜索与抓取。
   * 只对检索类工具生效（web_search / web_fetch / research / …），其余工具不打扰。
   */
  retrieval: {
    build(input) {
      const state = {
        tool: input.tool,
        query: input.query ?? "",
        recent: input.recent ?? "",
      };
      return {
        state,
        questions: {
          /**
           * 实测：问「这个信息是否已知道」时，两类输入的答案几乎同值
           * （已知 0.30 / 未知 0.12），完全没有区分力。改成问「recent 里
           * 是否**逐字覆盖**了这个事实，只依据那段文本回答」之后，
           * 两类分别给出 0.92 / 0.01 —— 这是本题唯一有效的问法，
           * 因为模型无法靠常识作答，只能查文本。
           */
          covered: {
            type: "noul",
            instructions:
              "Is the queried fact explicitly covered by the recent conversation text above? Answer strictly from that text; do not use outside knowledge.",
          },
          /**
           * 与 covered 成对：即使文本里提过，重新搜索仍可能带来新信息。
           * 实测 0.63 / 0.98 也分得开，作为第二道确认。
           */
          would_add: {
            type: "noul",
            instructions:
              "Would a fresh web search return substantially new information beyond what the recent conversation already states?",
          },
        },
      };
    },
    parse(answers) {
      const covered = readNoul(answers, "covered");
      const wouldAdd = readNoul(answers, "would_add");
      if (covered === undefined || wouldAdd === undefined) return undefined;
      return { covered, wouldAdd };
    },
    decide(parsed, cfg) {
      const note = evidence([
        ["cov", parsed.covered],
        ["add", parsed.wouldAdd],
      ]);
      // 两个条件都必须满足才跳过：文本已覆盖、且再搜也拿不到新东西。
      if (parsed.covered >= cfg.retrievalCoveredFloor && parsed.wouldAdd <= cfg.retrievalWouldAddCeiling) {
        return {
          kind: "skip",
          reason: `decision-engine-retrieval: 上下文已覆盖该事实且再搜无新信息，跳过检索（${note}）`,
        };
      }
      return { kind: "allow", reason: `decision-engine-retrieval: 检索有必要（${note}）` };
    },
  },

  // ------------------------------------------------------------ 技能选择
  /**
   * 判断该装哪个技能。装错再换等于付两遍技能正文的 token，因此把候选清单
   * 交给决策模型挑一个，比让主模型自己试错便宜。
   */
  skillPick: {
    build(input) {
      const candidates = input.candidates ?? [];
      const criteria = {};
      for (const item of candidates) criteria[item.name] = item.description || item.name;
      criteria.none = "No listed skill applies to the current request";
      const state = {
        requested: input.requested ?? "",
        candidates: candidates.map((item) => item.name),
        recent: input.recent ?? "",
      };
      return {
        state,
        questions: {
          best: {
            type: "choice",
            instructions:
              "Which listed skill best matches what the current request actually needs? Pick the one whose own description covers the work; never pick a skill because its name sounds related.",
            criteria,
          },
        },
      };
    },
    parse(answers) {
      const best = readChoice(answers, "best");
      if (best === undefined) return undefined;
      return { best: best.choice, confidence: best.confidence };
    },
    decide(parsed, cfg, input) {
      const note = evidence([["conf", parsed.confidence]]);
      if (parsed.best === "none") {
        return { kind: "allow", reason: `decision-engine-skillpick: 没有更匹配的技能，放行（${note}）` };
      }
      // 模型挑中的正是用户已请求的那个技能：这次调用本来就是对的，不该记成
      // 「改用别的技能」。适配器侧（tools.js 的 suggest !== requested）早就
      // 兜住了动作，但记录兜不住——outcomes.js 会把 redirect 记成 reject，
      // 于是「用户选对了技能」在统计里变成一次拦截。这里让记录追上行为。
      if (parsed.best === input?.requested) {
        return { kind: "allow", reason: `decision-engine-skillpick: 请求的技能已是最匹配项，放行（${note}）` };
      }
      if (parsed.confidence < cfg.skillPickConfidenceFloor) {
        return { kind: "allow", reason: `decision-engine-skillpick: 置信不足，放行（${note}）` };
      }
      return {
        kind: "redirect",
        suggest: parsed.best,
        reason: `decision-engine-skillpick: 更匹配的是「${parsed.best}」（${note}）`,
      };
    },
  },

  // ------------------------------------------------------- 思维链翻译门槛
  /**
   * 判断这条内容是否真的需要翻译。翻译链路按条计费，纯代码块、标识符、
   * 已经是目标语言的内容都可以直接跳过。
   */
  cotTranslate: {
    build(input) {
      const state = {
        target: input.targetLanguage ?? "auto",
        source: input.sourceLanguage ?? "auto",
        chars: input.text?.length ?? 0,
        head: input.head ?? "",
      };
      return {
        state,
        questions: {
          prose: {
            type: "noul",
            instructions:
              "Does this text contain natural-language prose that a reader would need translated, rather than code, identifiers, paths, or punctuation?",
          },
          same_language: {
            type: "noul",
            instructions: "Is this text already written in the requested target language?",
          },
        },
      };
    },
    parse(answers) {
      const prose = readNoul(answers, "prose");
      const sameLanguage = readNoul(answers, "same_language");
      if (prose === undefined || sameLanguage === undefined) return undefined;
      return { prose, sameLanguage };
    },
    decide(parsed, cfg) {
      const note = evidence([
        ["prose", parsed.prose],
        ["same", parsed.sameLanguage],
      ]);
      if (parsed.sameLanguage >= cfg.cotSameLanguageFloor) {
        return { kind: "skip", reason: `decision-engine-cot: 已是目标语言，跳过翻译（${note}）` };
      }
      if (parsed.prose < cfg.cotProseFloor) {
        return { kind: "skip", reason: `decision-engine-cot: 没有需要翻译的正文，跳过（${note}）` };
      }
      return { kind: "translate", reason: `decision-engine-cot: 需要翻译（${note}）` };
    },
  },
};

/**
 * 按 id 取规格。
 * @param id - 决策点 id。
 * @returns 规格对象，或 undefined。
 */
export function findSpec(id) {
  return POINT_SPECS[id];
}
