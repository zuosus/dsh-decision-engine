/**
 * 额度耗尽冷却的**持久化**层。
 *
 * 落点 `$DSH_HOME/plugins/dsh-decision-engine/model-cooldown.json`，与
 * `telemetry.jsonl` / `effort-vocabulary.json` 同目录（见 home-paths.js 的惯例）。
 *
 * ## 为什么存数组而不是以 `provider/model` 为键的对象
 *
 * 与 `effort-vocabulary-store.js` 同一条理由：模型 id 可能含 `/`，用它拼键
 * 会产生歧义；NUL 作 JSON 键虽然合法但不可读、也没法用肉眼核对。数组 +
 * 显式字段最稳。
 *
 * ## 容错原则
 *
 * 文件缺失 / 损坏 / 字段畸形一律按「空冷却表」处理（fail-open）。这是**附加
 * 知识**，绝不能因为一个坏 JSON 让任务档位整体失效——那会把「某条路由余额
 * 耗尽」升级成「模型选择功能坏了」。
 *
 * ## 写入
 *
 * 原子落盘（tmp + rename）：进程在写一半时被杀，读到的仍是上一版完整文件，
 * 而不是半个 JSON。落盘前整行过 `maskSecrets`——错误原文里可能带着 key，
 * 而这条记录会进磁盘、也会下发给界面。
 *
 * @module dsh-decision-engine/model-cooldown-store
 */

import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dshPluginDataPath } from "./home-paths.js";
import { maskSecrets } from "./decision-store.js";
import { cooldownEntryOf, isCoolingDown as entryCoolingDown, pruneEntries, remainingMs, routeKey } from "./model-cooldown.js";

/** 冷却文件名。 */
export const COOLDOWN_FILE_NAME = "model-cooldown.json";

/** 存储 schema 版本（字段变更时递增并迁移）。 */
export const COOLDOWN_VERSION = 1;

/** 插件数据目录名（与 index.js 的 DATA_DIR_NAME 一致）。 */
const PLUGIN_DIR_NAME = "dsh-decision-engine";

/**
 * 冷却文件的绝对路径。
 * @param options.env - 环境变量表（默认 process.env），注入便于单测。
 * @returns 文件绝对路径。
 */
export function cooldownFilePath(options = {}) {
  return join(dshPluginDataPath(PLUGIN_DIR_NAME, options), COOLDOWN_FILE_NAME);
}

/** 读文件并解析；坏文件返回空表。 */
function readStoreFile(path) {
  let raw;
  try {
    raw = readFileSync(path, "utf-8");
  } catch {
    return { version: COOLDOWN_VERSION, entries: [] };
  }
  try {
    const parsed = JSON.parse(raw);
    const entries = Array.isArray(parsed?.entries) ? parsed.entries : [];
    return { version: Number.isFinite(parsed?.version) ? parsed.version : COOLDOWN_VERSION, entries };
  } catch {
    return { version: COOLDOWN_VERSION, entries: [] };
  }
}

/**
 * 规整一条读回来的记录。
 *
 * 只接受「provider 与 model 都是非空字符串、until 是有限数字」的条目；其余
 * 一律丢弃。宁可少一条冷却，也不要让一条畸形记录把某条路由锁死到天荒地老。
 *
 * @param entry - 磁盘上的原始条目。
 * @returns 规整后的记录，或 undefined。
 */
function normalizeEntry(entry) {
  if (entry === null || typeof entry !== "object") return undefined;
  const provider = typeof entry.provider === "string" ? entry.provider.trim() : "";
  const model = typeof entry.model === "string" ? entry.model.trim() : "";
  const until = Number(entry.until);
  if (provider.length === 0 || model.length === 0 || !Number.isFinite(until)) return undefined;
  const at = Number(entry.at);
  const hits = Number.isInteger(entry.hits) && entry.hits > 0 ? entry.hits : 1;
  return {
    provider,
    model,
    at: Number.isFinite(at) ? at : until,
    until,
    hits,
    ...(Number.isInteger(entry.status) ? { status: entry.status } : {}),
    ...(typeof entry.code === "string" && entry.code.length > 0 ? { code: entry.code } : {}),
    ...(typeof entry.message === "string" && entry.message.length > 0 ? { message: entry.message } : {}),
  };
}

/**
 * 创建一个冷却存储实例（内存缓存 + 落盘）。
 *
 * 构造时读一次文件并**顺手清掉过期条目**：文件因此不会无界增长，也不需要在
 * 别处再安排一次清理任务。
 *
 * @param options - `{ dir?, env?, now? }`：`dir` 覆盖数据目录（测试注入临时目录），
 *   `now` 覆盖时钟（默认 `Date.now`）。
 * @returns `{ all, isCoolingDown, remaining, record, clear, clearAll, path }`。
 */
export function createModelCooldownStore(options = {}) {
  const dir = typeof options.dir === "string" && options.dir.length > 0
    ? options.dir
    : dshPluginDataPath(PLUGIN_DIR_NAME, { env: options.env });
  const path = join(dir, COOLDOWN_FILE_NAME);
  const now = typeof options.now === "function" ? options.now : () => Date.now();

  /** 读盘并把原始条目规整成可用的记录（丢弃畸形项与已过期项）。 */
  const loadFromDisk = () => {
    const loaded = readStoreFile(path);
    return pruneEntries(
      loaded.entries.map((entry) => normalizeEntry(entry)).filter((entry) => entry !== undefined),
      now(),
    );
  };

  /**
   * 文件指纹：用来发现「别人改过这个文件」。
   *
   * 为什么必须做这件事：同一个 DSH 家目录可能被多个进程共用（桌面端与 CLI
   * 同时开着，或同一用户开了两个窗口）。只在构造时读一次，内存里的快照就会
   * 与磁盘分叉——A 进程记下的冷却 B 进程看不见，B 进程写一次还会把它覆盖掉。
   * 按 mtime + size 判断是否需要重读，代价是一次 stat，换的是「重启/多开
   * 之后仍然记得」这条承诺。
   */
  const fingerprint = () => {
    try {
      const info = statSync(path);
      return `${info.mtimeMs}:${info.size}`;
    } catch {
      return "";
    }
  };

  let entries = loadFromDisk();
  /** 上次读盘（或写盘）时的文件指纹；`""` 表示文件不存在。 */
  let seen = fingerprint();

  /**
   * 若文件被别的进程改过就重读。
   *
   * 读失败（文件刚被删）按「没有记录」处理，下一次写入会重新建文件。
   */
  const refresh = () => {
    const current = fingerprint();
    if (current === seen) return;
    entries = loadFromDisk();
    seen = current;
  };

  /** 原子落盘（整行过脱敏；key 绝不能因为一条错误原文进磁盘）。 */
  const persist = () => {
    const payload = maskSecrets(JSON.stringify({ version: COOLDOWN_VERSION, entries }, null, 2));
    const tmp = `${path}.tmp-${process.pid}`;
    mkdirSync(dir, { recursive: true });
    writeFileSync(tmp, payload, "utf-8");
    renameSync(tmp, path);
    // 写完立刻记下指纹：否则下一次 refresh 会把自己刚写的内容当成「别人改的」
    // 再读一遍（无害但白读一次）。
    seen = fingerprint();
  };

  /** 找一条记录的下标（先同步磁盘上的最新状态）。 */
  const indexOf = (provider, model) => {
    const key = routeKey(provider, model);
    if (key.length === 0) return -1;
    refresh();
    return entries.findIndex((entry) => routeKey(entry.provider, entry.model) === key);
  };

  return {
    path,

    /** 当前全部未过期的冷却记录（拷贝，调用方改不到内部状态）。 */
    all() {
      // 先同步磁盘（别的进程可能刚记了一笔），再清理过期条目：
      // 长跑进程里 entries 可能攒着早已过期的记录，而「全部过期」应当
      // 表现为空表，不是一堆 until 在过去的条目。
      refresh();
      entries = pruneEntries(entries, now());
      return entries.map((entry) => ({ ...entry }));
    },

    /** 这条路由此刻是否仍在冷却。 */
    isCoolingDown(provider, model) {
      const index = indexOf(provider, model);
      if (index < 0) return false;
      return entryCoolingDown(entries[index], now());
    },

    /** 这条路由还有多少毫秒恢复（不在冷却时为 0）。 */
    remaining(provider, model) {
      const index = indexOf(provider, model);
      if (index < 0) return 0;
      return remainingMs(entries[index], now());
    },

    /**
     * 记一次命中（调用方已判定它属于额度耗尽）。
     *
     * 24 小时内重复命中会**滚动续期**：`until` 从这一次重算，`hits` 累加。
     *
     * @param options - `{ provider, model, failure? }`。
     * @returns 写入的记录；provider/model 不合法时返回 undefined（不写盘）。
     */
    record(hit) {
      const provider = typeof hit?.provider === "string" ? hit.provider.trim() : "";
      const model = typeof hit?.model === "string" ? hit.model.trim() : "";
      if (provider.length === 0 || model.length === 0) return undefined;
      const at = now();
      const index = indexOf(provider, model);
      const previous = index < 0 ? undefined : entries[index];
      const entry = cooldownEntryOf({ provider, model, at, failure: hit?.failure, previous });
      if (entry === undefined) return undefined;
      // 顺手清掉过期条目：写入是唯一会碰磁盘的时刻，这里清理代价最低。
      const kept = pruneEntries(entries.filter((_, i) => i !== index), at);
      entries = [...kept, entry];
      persist();
      return { ...entry };
    },

    /**
     * 手动解除一条路由的冷却（用户充值后不必干等 24 小时）。
     *
     * @returns 是否真的删掉了一条记录。
     */
    clear(provider, model) {
      const index = indexOf(provider, model);
      if (index < 0) return false;
      entries = entries.filter((_, i) => i !== index);
      persist();
      return true;
    },

    /** 一次清空全部冷却记录。@returns 清掉的条数。 */
    clearAll() {
      // 先同步磁盘：别的进程刚记下的条目也必须被这次「全部解除」清掉，
      // 否则用户点了按钮，下次 /status 又冒出那条记录。
      refresh();
      const count = entries.length;
      if (count === 0) return 0;
      entries = [];
      persist();
      return count;
    },
  };
}
