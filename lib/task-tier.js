/**
 * 任务档位（taskTier）—— 纯函数层。
 *
 * 用固定的三个任务类别取代旧「模型路由」点（DEC-119）：
 *
 *   - critical  关键/攻坚任务：模型思考能力要求高
 *   - regular   常规任务：思考能力要求普通
 *   - tool      工具任务：思考能力要求低
 *
 * 用户只配置「模型组」（若干条 `provider/model` 路由）。**思考强度不再由用户
 * 选择**（DEC-121）：它按档固定推导——关键档用该模型公布的最高强度、常规档
 * 跟随模型默认、工具档优先 off / low（没有就跟随默认）。决策引擎在「档位 ×
 * 组内路由」的选项里选一条（spec.js 的 taskTier），本模块只负责配置的读取、
 * 规整、校验与强度推导——不含任何宿主依赖，可以脱离 DSH 单测。
 *
 * @module dsh-decision-engine/task-tier
 */

/** 固定三档，rank 越大越「强」（用于「工具结果后可降档」的上限判断）。 */
export const TASK_TIERS = [
  {
    id: "critical",
    modelsKey: "taskTierCriticalModels",
    /** 强度策略：highest = 该模型公布的最高强度；default = 跟随模型默认；low = 优先 off / low。 */
    effortMode: "highest",
    effortLabel: "最高强度",
    effortLabelEn: "highest effort",
    label: "关键/攻坚任务",
    labelEn: "Critical / demanding",
    description: "需要强推理、复杂拆解或高可靠结论的任务：架构设计、疑难排障、关键改动、跨文件重构。",
    descriptionEn:
      "Demanding work that needs strong reasoning: architecture, hard debugging, critical edits, cross-file refactors.",
    rank: 2,
  },
  {
    id: "regular",
    modelsKey: "taskTierRegularModels",
    effortMode: "default",
    effortLabel: "跟随模型默认",
    effortLabelEn: "model default",
    label: "常规任务",
    labelEn: "Routine",
    description: "日常的编码、修改、解释与查询，需要普通的思考能力。",
    descriptionEn: "Everyday implementation, edits, explanations and lookups of ordinary difficulty.",
    rank: 1,
  },
  {
    id: "tool",
    modelsKey: "taskTierToolModels",
    effortMode: "low",
    effortLabel: "优先 off / low",
    effortLabelEn: "off / low when offered",
    label: "工具任务",
    labelEn: "Tool / mechanical",
    description: "执行已经决定好的动作、格式整理、机械性读写等，对思考能力要求很低。",
    descriptionEn: "Mechanical follow-through: applying an already-decided action, formatting, simple lookups.",
    rank: 0,
  },
];

/**
 * 判定时机的三种取值：
 *   turn       每轮开头一次，整轮沿用
 *   step       每一步都判
 *   turn-tool  每轮一次；上一条是工具结果时再判一次，且只允许降到不高于本轮档位的档
 */
export const TASK_TIER_TIMINGS = ["turn", "step", "turn-tool"];

/** 按 id 取档位定义。 */
export function findTier(id) {
  return TASK_TIERS.find((tier) => tier.id === id);
}

/** 把配置里的时机值归一成合法值（未知值退回默认 turn）。 */
export function normalizeTiming(value) {
  return TASK_TIER_TIMINGS.includes(value) ? value : "turn";
}

/**
 * 把 `provider/model` 文本拆成一条路由。
 *
 * provider 取第一个 `/` 之前的部分，model 取其余全部——模型 id 本身可能带
 * `/`（例如聚合路由上的 `openai/gpt-4o`），按最后一个 `/` 切会把 provider
 * 读错。
 */
export function parseTierRoute(text) {
  if (typeof text !== "string") return undefined;
  const trimmed = text.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash === trimmed.length - 1) return undefined;
  const provider = trimmed.slice(0, slash).trim();
  const model = trimmed.slice(slash + 1).trim();
  if (provider.length === 0 || model.length === 0) return undefined;
  return { provider, model };
}

/** 一条路由 → `provider/model` 文本。 */
export function formatTierRoute(route) {
  if (route === null || typeof route !== "object") return "";
  const provider = typeof route.provider === "string" ? route.provider : "";
  const model = typeof route.model === "string" ? route.model : "";
  if (provider.length === 0 || model.length === 0) return "";
  return `${provider}/${model}`;
}

/**
 * 工具档优先尝试的强度 id：能关思考就关，关不了用最轻的一档。
 *
 * `off` 与 `none` 是同一件事的两种叫法（不同适配器用词不同），两者都算
 * 「已关闭」；再退一步才是 `minimal` / `low`。
 */
export const TOOL_EFFORT_PREFERENCE = ["off", "none", "minimal", "low"];

/** 任务档位判定的默认置信门槛（可在配置里改；DEC-126）。 */
export const DEFAULT_TASK_TIER_CONFIDENCE_FLOOR = 0.35;

/**
 * 把配置里的数值读成 number。
 *
 * `config.yml` 的极简解析器只把整数推断成数字（小数原样留成字符串，
 * 与既有 `guardDenyConfidence: 0.85` 等键一致），所以这里两种形状都要认，
 * 否则「用户存了 0.5、读回来却是字符串」会让门槛悄悄退回默认值。
 *
 * @param value - 配置值（number 或数字字符串）。
 * @returns 有限数字，或 undefined。
 */
function toFiniteNumber(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

/**
 * 任务档位的有效置信门槛。
 *
 * 候选越多、模型随手选中某一条的自然概率越低，所以候选数大于 1 时门槛至少取
 * `1.5 / 候选数` 作为选项数校准（与 delegate 的按候选数校准同一思路），
 * 再与用户配置的 `taskTierConfidenceFloor`（默认 0.35）取较高者。
 * 只有一个候选时没有选择歧义，不做选项数校准；候选为空时同样只按配置值。
 * 用户显式调低配置时以配置为准（选项数校准仍然生效）。
 *
 * @param cfg - 当前配置。
 * @param candidateCount - 本次送给决策模型的候选路由数。
 * @returns 有效的置信门槛（0..1）。
 */
export function taskTierConfidenceFloor(cfg, candidateCount) {
  const raw = toFiniteNumber(cfg?.taskTierConfidenceFloor) ?? DEFAULT_TASK_TIER_CONFIDENCE_FLOOR;
  const configured = Math.min(1, Math.max(0, raw));
  const count = Number.isInteger(candidateCount) && candidateCount > 0 ? candidateCount : 1;
  const calibrated = count > 1 ? Math.min(1, 1.5 / count) : 0;
  return Math.max(configured, calibrated);
}

/**
 * 按档位策略推导这次要用哪个思考强度（DEC-121）。
 *
 * 用户不再为每一档手选强度——那要求用户先知道每个模型公布了哪些 id，而填错
 * 只会让整条路由被跳过（「该模型不提供这个思考强度」）。改成按档固定推导：
 *
 *   critical  取该模型公布的**最高**强度（清单升序，取最后一个）
 *   regular   不传强度，跟随模型自己的默认
 *   tool      优先 off / none / minimal / low，都没有就跟随默认
 *
 * @param tierId - 档位 id（critical / regular / tool）。
 * @param effortIds - 该模型公布的强度 id，**按强弱升序**（调用方用
 *   `orderEfforts()` 排过）。空数组 / 未知档位 → undefined（= 不传强度）。
 * @returns 要传的强度 id，或 undefined。
 */
export function pickTierEffort(tierId, effortIds) {
  const ids = Array.isArray(effortIds)
    ? effortIds.filter((id) => typeof id === "string" && id.length > 0)
    : [];
  const tier = findTier(tierId);
  if (tier === undefined || ids.length === 0) return undefined;
  if (tier.effortMode === "highest") return ids[ids.length - 1];
  if (tier.effortMode === "low") return TOOL_EFFORT_PREFERENCE.find((id) => ids.includes(id));
  return undefined;
}

/**
 * 读三档配置：每档 `{ id, label, labelEn, description, descriptionEn, rank,
 * effortMode, effortLabel, effortLabelEn, models, routes }`。
 *
 * `models` 是规整后的 `provider/model` 文本（去重、丢弃非法项），`routes` 是
 * 与之一一对应的 `{ provider, model }`。顺序保留配置里的顺序。
 */
export function readTaskTierGroups(cfg) {
  return TASK_TIERS.map((tier) => {
    const rawModels = Array.isArray(cfg?.[tier.modelsKey]) ? cfg[tier.modelsKey] : [];
    const seen = new Set();
    const models = [];
    const routes = [];
    for (const item of rawModels) {
      const route = parseTierRoute(item);
      if (route === undefined) continue;
      const key = `${route.provider}\u0000${route.model}`;
      if (seen.has(key)) continue;
      seen.add(key);
      models.push(formatTierRoute(route));
      routes.push(route);
    }
    return {
      id: tier.id,
      rank: tier.rank,
      label: tier.label,
      labelEn: tier.labelEn,
      description: tier.description,
      descriptionEn: tier.descriptionEn,
      effortMode: tier.effortMode,
      effortLabel: tier.effortLabel,
      effortLabelEn: tier.effortLabelEn,
      models,
      routes,
    };
  });
}

/** 至少有一档配了合法路由才值得问决策模型。 */
export function hasAnyTierRoutes(cfg) {
  return readTaskTierGroups(cfg).some((group) => group.routes.length > 0);
}

/** 两个模型选择是否等价（provider、model、显式 effort 都相同）。 */
export function sameSelection(left, right) {
  if (left === null || typeof left !== "object") return false;
  if (right === null || typeof right !== "object") return false;
  return (
    left.provider === right.provider &&
    left.model === right.model &&
    (left.reasoningEffort ?? undefined) === (right.reasoningEffort ?? undefined)
  );
}

/** 一条选择的可读文本：`provider/model` 或 `provider/model @ effort`。 */
export function formatSelection(selection) {
  const text = formatTierRoute(selection);
  if (text.length === 0) return "";
  const effort = typeof selection?.reasoningEffort === "string" && selection.reasoningEffort.length > 0
    ? selection.reasoningEffort
    : typeof selection?.effort === "string" && selection.effort.length > 0
      ? selection.effort
      : "";
  return effort.length > 0 ? `${text} @ ${effort}` : text;
}

/**
 * 校验要写进 config.yml 的任务档位字段（保存前调用，坏配置不许落盘）。
 * @returns `{ ok: true }` 或 `{ ok: false, error }`。
 */
export function validateTaskTierPatch(patch) {
  if (Object.hasOwn(patch, "taskTierTiming") && !TASK_TIER_TIMINGS.includes(patch.taskTierTiming)) {
    return { ok: false, error: `未知的判定时机（taskTierTiming）: ${String(patch.taskTierTiming)}` };
  }
  if (Object.hasOwn(patch, "taskTierConfidenceFloor")) {
    const floor = toFiniteNumber(patch.taskTierConfidenceFloor);
    if (floor === undefined || floor < 0 || floor > 1) {
      return { ok: false, error: `taskTierConfidenceFloor 必须是 0 到 1 之间的数字: ${String(patch.taskTierConfidenceFloor)}` };
    }
  }
  for (const tier of TASK_TIERS) {
    if (Object.hasOwn(patch, tier.modelsKey)) {
      const models = patch[tier.modelsKey];
      if (!Array.isArray(models)) return { ok: false, error: `${tier.modelsKey} 必须是字符串数组` };
      for (const item of models) {
        if (typeof item !== "string" || parseTierRoute(item) === undefined) {
          return { ok: false, error: `${tier.label}的模型组条目不合法（应为 provider/model）: ${String(item)}` };
        }
      }
    }
  }
  return { ok: true };
}

/**
 * `/status` 回显的任务档位字段（三档模型组 + 判定时机）。
 *
 * 思考强度不再回显：它不是用户配置（DEC-121），而是由适配器按档推导，
 * 结果走 `taskTierInfo.effortPlan` 单独下发，避免「配置项」与「推导结果」
 * 共用同一个字段。
 */
export function taskTierStatusFields(cfg) {
  const groups = readTaskTierGroups(cfg);
  const out = {
    taskTierTiming: normalizeTiming(cfg?.taskTierTiming),
    taskTierTimings: [...TASK_TIER_TIMINGS],
    taskTierConfidenceFloor: toFiniteNumber(cfg?.taskTierConfidenceFloor) ?? DEFAULT_TASK_TIER_CONFIDENCE_FLOOR,
  };
  for (const [index, tier] of TASK_TIERS.entries()) {
    out[tier.modelsKey] = [...groups[index].models];
  }
  return out;
}
