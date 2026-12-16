/**
 * 任务档位（taskTier）—— 适配器。
 *
 * 取代旧的「模型路由」点（DEC-119）：旧点只能把机械步骤下沉到*一条*固定的
 * 便宜路由，本点按任务类别从用户配置的三档「模型组 + 思考强度」里做选择：
 *
 *   critical  关键/攻坚任务（高思考要求）→ 用该模型公布的最高强度
 *   regular   常规任务（普通思考要求）  → 跟随模型默认
 *   tool      工具任务（低思考要求）    → 优先 off / low，没有就跟随默认
 *
 * 思考强度**不是用户配置**（DEC-121）：用户只勾模型组，强度按档推导。
 * 因此不存在「用户填的强度该模型不支持 → 整条路由被跳过」这种状态。
 *
 * ## 什么时候判（taskTierTiming，用户可选）
 *
 *   turn       每轮第 1 步判一次，整轮沿用
 *   step       每一步都判
 *   turn-tool  每轮第 1 步判一次；上一条相关事件是工具结果时再判一次，且只允许
 *              选不高于本轮档位的档（「工具结果后可降档」）
 *
 * ## 怎么落地（DSH 0.3 的模型选择契约）
 *
 * DSH 0.3 起 `agent/request` 不能再改 provider/model（会直接抛错），唯一合法
 * 途径是 `agent.model.select()`；而它在**进入 pre-step 之前**就已把本步的
 * selection 快照走了（`preStep()` 先 `model.current()` 再派发瀑布）。因此：
 *
 *   - 步中（step / turn-tool 的降档）调用 `select()`：按宿主自己的模型切换语义，
 *     从**下一步**起生效；
 *   - 轮首（step === 1）若档位与当前选择不同：只 select 的话第一步仍会在旧
 *     模型上跑——单步任务甚至永远用不上新档位。所以这里把刚被 claim 的消息
 *     暂存、返回 `{ kind: 'reject' }` 让本次空转结束（不消耗 step、不发请求、
 *     不写 user/message），等 turn 收敛为 idle 后用**同一个消息对象**重新入队；
 *     重入队的那次 pre-step 凭消息 id 认出「本轮已判过」，直接放行，于是新档位
 *     从第一步起生效。
 *
 * ## 不介入的边界（全部 fail-open）
 *
 *   - 点没开 / 只观察（observe 会记录裁决但不改选择）
 *   - 三档模型组都没配，或配了但没有一条能通过宿主校验（provider 未注册、
 *     resolveModelInfo 查不到、该模型不提供这一档配置的 effort）
 *   - 该路由在模型选择器（dsh-model-flatmap）中被用户隐藏（DEC-126）
 *   - 用户在本轮内手动选过模型：本轮不抢（DEC-126）
 *   - 决策模型给出的置信度不够（`taskTierConfidenceFloor`，DEC-126）
 *   - 子代理会话（子代理模型由 spawnModel 点负责，本点不插手）
 *   - 决策降级 / 答案形状不符 / 当前已是目标选择 / 宿主没有 agent.model.select
 *
 * @module dsh-decision-engine/adapters/task-tier
 */

import { sessionEventsOf } from "../session-events.js";
import { orderEfforts } from "../spawn-model.js";
import { createVisibilityReader } from "../model-visibility.js";
import {
  findTier,
  formatSelection,
  normalizeTiming,
  pickTierEffort,
  readTaskTierGroups,
  sameSelection,
} from "../task-tier.js";

/** 校验缓存有效期：模型目录与 effort 清单在进程内基本不变，避免每步反复解析。 */
const VALIDITY_TTL_MS = 60_000;

/**
 * 挂载任务档位决策。
 * @param ctx - cordis 插件上下文。
 * @param deps - 运行期依赖（同其余决策点）。
 */
export function mountTaskTierPoint(ctx, deps) {
  const { runner, getConfig, digestRecent, telemetry } = deps;
  const perSession = new WeakMap();
  const probe = createValidityProbe(ctx);
  const visibility = deps.visibility ?? createVisibilityReader({
    onError: (message) => telemetry?.noteAdapterError?.("taskTier", new Error(`visibility: ${message}`), ctx),
  });
  /** 本插件主动 select 之后写入的 `model/selection` 事件 seq（用于与手动选择区分）。 */
  const pluginSelectionSeqs = new Set();
  /** 无 seq 的老宿主/测试桩：按事件对象身份识别本插件写入的 selection。 */
  const pluginSelectionEvents = new WeakSet();

  const stateFor = (session) => {
    let state = perSession.get(session);
    if (state === undefined) {
      state = { decidedKey: undefined, turnTier: undefined };
      perSession.set(session, state);
    }
    return state;
  };

  /**
   * 判定并（在 enforce 下）落地本次选择。
   * @returns `{ kind: 'reject' }` 表示要让本步作废、消息稍后重新入队；否则 undefined（照常 next）。
   */
  const evaluate = async (payload) => {
    const agent = payload?.agent;
    const session = agent?.session;
    if (session === undefined) return undefined;
    if (isSubagent(session)) return undefined;
    if (!runner.participates("taskTier")) return undefined;

    const cfg = getConfig();
    const timing = normalizeTiming(cfg.taskTierTiming);
    const groups = readTaskTierGroups(cfg);
    if (groups.every((group) => group.routes.length === 0)) return undefined;

    const state = stateFor(session);
    const freshTurn = payload.step === 1;
    const messageKey = messageKeyOf(payload.messages);
    // 重入队的同一批消息：本轮已判过，直接放行（否则会在两个档位之间反复拒绝）。
    if (freshTurn && messageKey !== undefined && state.decidedKey === messageKey) return undefined;
    // 用户本轮手动选过模型（非本插件写入的 model/selection）：本轮不抢，
    // 下一轮恢复自动路由（DEC-126）。
    if (turnHasManualSelection(session, pluginSelectionSeqs, pluginSelectionEvents)) return undefined;

    const afterToolResult = lastRelevantKind(session) === "after-tool-result";
    const shouldDecide = timing === "step" ? true : timing === "turn" ? freshTurn : freshTurn || afterToolResult;
    if (!shouldDecide) return undefined;

    const allCandidates = await collectCandidates(probe, groups, {
      isVisible: (provider, model) => !visibility.isHidden(provider, model),
    });
    if (allCandidates.length === 0) return undefined;
    let offered = allCandidates;
    if (timing === "turn-tool" && !freshTurn) {
      // 「工具结果后可降档」：只给出不高于本轮已定档位的选项；本轮没定过档就全给。
      const cap = findTier(state.turnTier);
      if (cap !== undefined) offered = allCandidates.filter((item) => (findTier(item.tier)?.rank ?? -1) <= cap.rank);
      if (offered.length === 0) return undefined;
    }

    const current = selectionOf(payload.modelSelection);
    if (freshTurn) state.turnTier = undefined;
    const result = await runner.ask(
      "taskTier",
      {
        turn: payload.turn,
        step: payload.step,
        incoming: messagesText(payload.messages).slice(0, 1600),
        recent: digestRecent(session, cfg.recentMessages, cfg.recentMessageChars),
        current,
        timing,
        afterToolResult,
        candidates: offered,
      },
      { signal: payload.signal, session, turn: payload.turn, step: payload.step },
    );
    const action = result?.action;
    if (freshTurn) state.decidedKey = messageKey;
    if (action === undefined || action === null) return undefined;
    if (typeof action.tier === "string") state.turnTier = action.tier;
    if (action.kind !== "switch") return undefined;
    if (!runner.enforces("taskTier")) return undefined;

    const selection = {
      provider: action.provider,
      model: action.model,
      ...(typeof action.effort === "string" && action.effort.length > 0 ? { reasoningEffort: action.effort } : {}),
    };
    if (sameSelection(current, selection)) return undefined;
    if (typeof agent.model?.select !== "function") return undefined;

    const seqBefore = typeof session.seq === "number" ? session.seq : undefined;
    agent.model.select(selection);
    rememberPluginSelection(session, seqBefore, pluginSelectionSeqs, pluginSelectionEvents);
    ctx.logger?.info?.(
      `dsh-decision-engine: 任务档位 ${action.tier} 切换模型 ${formatSelection(current) || "(未设置)"} → ${formatSelection(selection)}`,
    );

    if (freshTurn && messageKey !== undefined) {
      const batch = Array.isArray(payload.messages) ? [...payload.messages] : [];
      if (batch.length > 0) {
        scheduleRequeue(agent, batch, ctx, telemetry);
        return { kind: "reject" };
      }
    }
    return undefined;
  };

  // prepend：拒绝本步之前不能先让别的 pre-step 监听器产生副作用（例如裁剪上下文）。
  ctx.on(
    "agent/pre-step",
    async (payload, next) => {
      let rejection;
      try {
        rejection = await evaluate(payload);
      } catch (error) {
        telemetry.noteAdapterError("taskTier", error, ctx);
      }
      if (rejection !== undefined) return rejection;
      return next();
    },
    { prepend: true },
  );
}

/**
 * 本轮最近一次 `turn/end` 之后是否出现过非本插件写入的 `model/selection`。
 *
 * 只读事件（不依赖代理对象的方法），事件源优先 `snapshotEvents()`；拿不到
 * 事件时返回 false（fail-open：不因读不到日志而永远不切）。
 *
 * 本插件自己调用 `model.select()` 后，把会话里新追加的 `model/selection`
 * 事件的 seq 记进 `pluginSelectionSeqs`（不按事件对象身份比较——宿主的快照
 * 每次可能给出新的对象）。宿主在轮首 reject 前不会追加 selection，因此新
 * 会话的第一次手动选择也能被看到。
 */
function turnHasManualSelection(session, pluginSelectionSeqs, pluginSelectionEvents) {
  const events = sessionEventsOf(session);
  if (!Array.isArray(events) || events.length === 0) return false;
  let lastTurnEnd = -1;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (events[index]?.type === "turn/end") { lastTurnEnd = index; break; }
  }
  for (let index = events.length - 1; index > lastTurnEnd; index -= 1) {
    const event = events[index];
    if (event?.type !== "model/selection") continue;
    const seq = typeof event.seq === "number" ? event.seq : undefined;
    if (seq !== undefined && pluginSelectionSeqs.has(seq)) continue;
    if (pluginSelectionEvents.has(event)) continue;
    return true;
  }
  return false;
}

/**
 * 记录插件自己 select 后新追加的 model/selection 事件 seq。
 *
 * 宿主 session 有单调递增的 `seq`（下一次 append 的位置），用它区分「本次
 * select 追加的事件」与窗口里更早的事件；测试桩或老宿主没有 `seq` 时退回
 * 「最近一次 turn/end 之后」的全部 selection 事件（该处只会出现插件刚写的
 * 那一条，因为手动选择会让 evaluate 提前返回、不会走到 select）。
 */
function rememberPluginSelection(session, seqBefore, pluginSelectionSeqs, pluginSelectionEvents) {
  const events = sessionEventsOf(session);
  if (!Array.isArray(events)) return;
  let lastTurnEnd = -1;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (events[index]?.type === "turn/end") { lastTurnEnd = index; break; }
  }
  for (let index = events.length - 1; index > lastTurnEnd; index -= 1) {
    const event = events[index];
    if (event?.type !== "model/selection") continue;
    if (typeof event.seq !== "number") {
      pluginSelectionEvents.add(event);
      continue;
    }
    if (seqBefore !== undefined && event.seq < seqBefore) continue;
    pluginSelectionSeqs.add(event.seq);
    pluginSelectionEvents.add(event);
  }
}

/**
 * 让被 reject 的那批消息在 turn 收敛为 idle 后原样重新入队。
 *
 * 保持原有批次形状：除最后一条（原 next-turn）外的前缀放回 next-step，最后
 * 一条走 `agent.followup` 以唤醒驱动；这样新一开的 turn 里 claim 到的仍是
 * 同一批消息（顺序也一致）。
 */
function scheduleRequeue(agent, batch, ctx, telemetry) {
  const deliver = () => {
    try {
      if (batch.length > 1 && typeof agent.inbox?.splice === "function") {
        agent.inbox.splice("next-step", 0, 0, batch.slice(0, -1));
      }
      const last = batch[batch.length - 1];
      if (typeof agent.followup === "function") agent.followup(last);
      else if (typeof agent.send === "function") agent.send(last, "next-turn", true);
    } catch (error) {
      telemetry.noteAdapterError("taskTier", error, ctx);
    }
  };
  if (typeof agent.whenIdle === "function") {
    Promise.resolve(agent.whenIdle()).then(deliver, deliver);
  } else {
    setTimeout(deliver, 0);
  }
}

/** 子代理会话不归本点管：模型由 spawnModel 点在派生时决定。 */
function isSubagent(session) {
  return session?.header?.origin === "subagent";
}

/** 当前步骤的模型选择（payload.modelSelection，可能是 undefined/异常形状）。 */
function selectionOf(modelSelection) {
  if (modelSelection === null || typeof modelSelection !== "object") return {};
  return {
    provider: modelSelection.provider,
    model: modelSelection.model,
    ...(typeof modelSelection.reasoningEffort === "string" && modelSelection.reasoningEffort.length > 0
      ? { reasoningEffort: modelSelection.reasoningEffort }
      : {}),
  };
}

/**
 * 最近一条「相关事件」的归类：工具结果之后，还是用户消息之后（读不到 → undefined）。
 * 与旧 route 适配器同一口径：只认 tool/result 与 user/message。
 */
function lastRelevantKind(session) {
  try {
    const events = sessionEventsOf(session);
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const type = events[index]?.type;
      if (type === "tool/result") return "after-tool-result";
      if (type === "user/message") return "after-user-message";
    }
  } catch {
    /* 读不到事件按「未知」处理 */
  }
  return undefined;
}

/** 一批被 claim 的消息的稳定标识（消息 id；缺失时退回文本摘要）。 */
function messageKeyOf(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return undefined;
  const parts = messages.map((message) => {
    if (typeof message?.id === "string" && message.id.length > 0) return `id:${message.id}`;
    return `text:${textOf(message).slice(0, 64)}`;
  });
  return parts.join("\u0001");
}

function textOf(message) {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => (block?.type === "text" && typeof block.text === "string" ? block.text : ""))
    .filter((part) => part.length > 0)
    .join(" ");
}

function messagesText(messages) {
  if (!Array.isArray(messages)) return "";
  return messages
    .map((message) => textOf(message))
    .filter((text) => text.length > 0)
    .join("\n");
}

/**
 * 每次决策现查宿主能力，并带一个短 TTL 缓存。
 *
 * @returns `(provider, model) => Promise<string[] | undefined>`：路由可用时返回
 *   该模型公布的强度 id（升序），不可用时返回 undefined。
 */
function createValidityProbe(ctx) {
  const cache = new Map();
  return async (provider, model) => {
    const llm = ctx.get?.("llm");
    if (llm === undefined || typeof llm.listProviders !== "function" || typeof llm.resolveModelInfo !== "function") {
      return undefined;
    }
    const key = `${provider}\u0000${model}`;
    const now = Date.now();
    let entry = cache.get(key);
    if (entry === undefined || now - entry.at > VALIDITY_TTL_MS) {
      let efforts;
      try {
        const providers = llm.listProviders();
        const known = Array.isArray(providers) && providers.some((item) => item?.id === provider);
        if (known) {
          const info = await llm.resolveModelInfo(provider, model);
          if (info !== undefined && info !== null) efforts = orderEfforts(info?.reasoning?.efforts).map((item) => item.id);
        }
      } catch {
        efforts = undefined;
      }
      entry = { at: now, efforts };
      cache.set(key, entry);
    }
    if (entry.efforts === undefined) return undefined;
    return entry.efforts;
  };
}

/**
 * 展开三档模型组 → 通过宿主校验的候选（`{ tier, provider, model, effort? }`）。
 *
 * `effort` 由 `pickTierEffort()` 按档推导（DEC-121），不是配置项：关键档取
 * 最高强度、常规档不传（跟随默认）、工具档优先 off / low。
 */
async function collectCandidates(probe, groups, options = {}) {
  const out = [];
  const isVisible = typeof options.isVisible === "function" ? options.isVisible : () => true;
  for (const group of groups) {
    for (const route of group.routes) {
      if (!isVisible(route.provider, route.model)) continue;
      const efforts = await probe(route.provider, route.model);
      if (efforts === undefined) continue;
      const effort = pickTierEffort(group.id, efforts);
      out.push({
        tier: group.id,
        provider: route.provider,
        model: route.model,
        ...(effort === undefined ? {} : { effort }),
      });
    }
  }
  return out;
}

/**
 * 给 `/status` 用的分组自检（配置页据此展示每档实际会用的强度与无效路由）。
 *
 * 强度不再是「可选值清单」而是**推导结果**（DEC-121）：每档给出 `mode`
 * （highest / default / low）与逐路由的 `effort`（null = 跟随模型默认）。
 * 无效路由只可能是「宿主没有 llm 服务 / provider 未注册 / 模型查不到」——
 * 不再有「该模型不提供这个思考强度」这一种。
 *
 * @param ctx - 插件上下文。
 * @param cfg - 当前配置。
 * @returns `{ effortPlan: { tier: { mode, offered, routes: [{ route, effort }] } }, invalidRoutes: { tier: [{ route, reason }] } }`。
 */
export async function inspectTaskTierGroups(ctx, cfg, options = {}) {
  const visibility = options.visibility ?? createVisibilityReader();
  const groups = readTaskTierGroups(cfg);
  const result = { effortPlan: {}, invalidRoutes: {} };
  for (const group of groups) {
    result.effortPlan[group.id] = { mode: group.effortMode, offered: [], routes: [] };
    result.invalidRoutes[group.id] = [];
  }
  let providerIds;
  const llm = ctx.get?.("llm");
  if (llm !== undefined && typeof llm.listProviders === "function") {
    try {
      providerIds = new Set((llm.listProviders() ?? []).map((item) => item?.id).filter((id) => typeof id === "string"));
    } catch {
      providerIds = undefined;
    }
  }
  for (const group of groups) {
    const offered = [];
    for (const route of group.routes) {
      const text = `${route.provider}/${route.model}`;
      const invalid = (reason) => result.invalidRoutes[group.id].push({ route: text, reason });
      if (llm === undefined || typeof llm.resolveModelInfo !== "function" || providerIds === undefined) {
        invalid("no-llm");
        continue;
      }
      if (!providerIds.has(route.provider)) {
        invalid("unknown-provider");
        continue;
      }
      let info;
      try {
        info = await llm.resolveModelInfo(route.provider, route.model);
      } catch {
        info = undefined;
      }
      if (info === undefined || info === null) {
        invalid("unknown-model");
        continue;
      }
      if (visibility.isHidden(route.provider, route.model)) {
        invalid("hidden");
        continue;
      }
      const ids = orderEfforts(info?.reasoning?.efforts).map((item) => item.id);
      for (const id of ids) {
        if (!offered.includes(id)) offered.push(id);
      }
      // 「跟随默认」到底是哪一种：宿主声明了 defaultEffort 时请求其实会带上它，
      // 只有完全没声明才是「什么都不发、由适配器决定」。界面要能区分（DEC-128）。
      const declaredDefault = typeof info?.reasoning?.defaultEffort === "string" && info.reasoning.defaultEffort.length > 0
        ? info.reasoning.defaultEffort
        : null;
      result.effortPlan[group.id].routes.push({
        route: text,
        effort: pickTierEffort(group.id, ids) ?? null,
        defaultEffort: declaredDefault,
        published: ids.length > 0,
      });
    }
    result.effortPlan[group.id].offered = offered;
  }
  return result;
}
