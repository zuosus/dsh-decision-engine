/**
 * 模型信息快照（宿主模型目录 + 任务档位自检）—— 内存缓存与后台刷新（DEC-150）。
 *
 * `/status` 是配置页首屏的唯一数据源，但它此前要 await 两件很重的宿主调用：
 * `readModelCatalog`（每个 provider × model 一次 `resolveModelInfo`）与
 * `inspectTaskTierGroups`（三档模型组逐条 `resolveModelInfo`）。宿主 adapter
 * 解析模型可能要拿连接/凭据，几十次串行调用会把配置页拖住数秒。
 *
 * 这里把两件事从 `/status` 的同步路径上挪走：
 *
 *   - `peek()`      同步读内存里的最近快照（只认同指纹同代数的）；
 *   - `ensure()`    不阻塞：没有新鲜快照就触发一次后台刷新；
 *   - `get()`       给独立异步端点用：新鲜就直接返回，否则等共享的那一次刷新；
 *   - `refresh()`   重读（并发去重：同指纹同代数只跑一次 load；force 排到其后重来）；
 *   - `invalidate()` 显式作废（强制刷新前用）：代数 +1，进行中的旧读取结果不再被采用；
 *   - `generation()` 输入指纹每变一次或显式作废一次自增：前端据此丢弃过期的异步结果。
 *
 * 指纹由调用方给出（档位模型组 + 隐藏清单 + 冷却表 + 宿主 provider 清单），
 * 变了就视为没有快照；TTL 只用于让陈旧快照静默刷新，不让它冒充当前结果。
 *
 * @module dsh-decision-engine/model-info-cache
 */

/** 快照默认有效期：与模型目录的 TTL 一致，60 秒内不重复打宿主。 */
export const MODEL_INFO_TTL_MS = 60_000;

/**
 * 创建内存快照缓存。
 *
 * @param options.load - `(options?) => Promise<{ modelCatalog, taskTierInfo }>`：真正读宿主。
 * @param options.fingerprint - `() => string`：当前输入指纹（同步、轻量）。
 * @param options.now - 时钟（测试注入）。
 * @param options.ttlMs - 快照有效期。
 * @returns `{ peek, isFresh, ensure, get, refresh, invalidate, generation, error }`。
 */
export function createModelInfoCache(options = {}) {
  const load = options.load;
  const fingerprint = typeof options.fingerprint === "function" ? options.fingerprint : () => "";
  const now = typeof options.now === "function" ? options.now : () => Date.now();
  const ttlMs = Number.isFinite(options.ttlMs) && options.ttlMs >= 0 ? options.ttlMs : MODEL_INFO_TTL_MS;
  /** 最近一次成功快照：`{ modelCatalog, taskTierInfo, at, key, generation }`。 */
  let snapshot = null;
  /** 进行中的加载：`{ key, generation, force, promise }`。 */
  let inflight = null;
  let lastError = null;
  /** 上一次同步观察到的输入指纹，以及当前代数（指纹变或显式作废都 +1）。 */
  let observedKey = null;
  let currentGeneration = 0;

  /** 读指纹并在变化时推进代数；所有入口都先走这里。 */
  const syncKey = () => {
    const key = fingerprint();
    if (key !== observedKey) {
      observedKey = key;
      currentGeneration += 1;
    }
    return key;
  };

  /** 同指纹同代数的最近快照（可能已过 TTL，由调用方决定是否展示）。 */
  const peek = () => {
    const key = syncKey();
    if (snapshot === null || snapshot.key !== key || snapshot.generation !== currentGeneration) return null;
    return snapshot;
  };

  const isFresh = () => {
    const current = peek();
    return current !== null && now() - current.at < ttlMs;
  };

  const refresh = (loadOptions) => {
    const key = syncKey();
    const generation = currentGeneration;
    const force = loadOptions?.force === true;
    if (inflight !== null) {
      if (!force && inflight.key === key && inflight.generation === generation) return inflight.promise;
      // 进行中的加载属于旧指纹/旧代数（或被要求强制重来）：等它收尾后按当前状态重来，
      // 不并发打宿主。
      return inflight.promise.catch(() => {}).then(() => refresh(loadOptions));
    }
    let started;
    try {
      // 同步发起：ensure() 返回时 load 已经开始，而不是排到下一个微任务。
      started = Promise.resolve(load(loadOptions));
    } catch (error) {
      started = Promise.reject(error);
    }
    const promise = started
      .then((value) => {
        if (generation === currentGeneration && key === syncKey()) {
          snapshot = {
            modelCatalog: value?.modelCatalog ?? null,
            taskTierInfo: value?.taskTierInfo ?? null,
            at: now(),
            key,
            generation,
          };
        }
        lastError = null;
        return {
          modelCatalog: value?.modelCatalog ?? null,
          taskTierInfo: value?.taskTierInfo ?? null,
          at: now(),
          key,
          generation,
        };
      })
      .catch((error) => {
        lastError = error;
        throw error;
      })
      .finally(() => {
        if (inflight !== null && inflight.promise === promise) inflight = null;
      });
    inflight = { key, generation, force, promise };
    return promise;
  };

  /** 不阻塞：新鲜就直接返回 true；否则踢一次后台刷新并返回 false。 */
  const ensure = () => {
    if (isFresh()) return true;
    void refresh().catch(() => {});
    return false;
  };

  /** 等待一份对应当前指纹与代数的新鲜快照（独立异步端点用）。 */
  const get = async () => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const current = peek();
      if (current !== null && now() - current.at < ttlMs) return current;
      const next = await refresh();
      if (next.key === syncKey() && next.generation === currentGeneration) return next;
    }
    return refresh();
  };

  return {
    peek,
    isFresh,
    ensure,
    get,
    refresh,
    /** 显式作废：代数 +1，旧快照与进行中的旧读取都不再被采用。 */
    invalidate() {
      snapshot = null;
      currentGeneration += 1;
    },
    generation: () => {
      syncKey();
      return currentGeneration;
    },
    error: () => lastError,
  };
}

