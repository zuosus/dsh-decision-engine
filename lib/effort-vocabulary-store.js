/**
 * 思考强度词汇表存储 —— 把探测/观察到的证据持久化到插件数据目录（DEC-128）。
 *
 * 落点 `$DSH_HOME/plugins/dsh-decision-engine/effort-vocabulary.json`（与
 * telemetry.jsonl、decisions.jsonl 同目录，见 home-paths.js 的惯例）。
 *
 * 为什么存数组而不是以 `provider\u0000model` 为键的对象：NUL 作 JSON 键虽合法
 * 但不可读，且模型 id 可能含 `/`，数组 + 显式字段最稳。
 *
 * 容错原则与 model-visibility.js 一致：文件缺失 / 损坏 / 不可读一律按「空词表」
 * 处理（fail-open）——本存储是附加知识，绝不能因为一个坏文件让任务档位整体失效。
 *
 * @module dsh-decision-engine/effort-vocabulary-store
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dshPluginDataPath } from "./home-paths.js";
import { mergeEvidence } from "./effort-vocabulary.js";

/** 词汇表文件名。 */
export const VOCABULARY_FILE_NAME = "effort-vocabulary.json";

/** 当前存储 schema 版本（将来字段变更时递增并迁移）。 */
export const VOCABULARY_VERSION = 1;

/** 插件数据目录名（与 index.js 的 DATA_DIR_NAME 一致）。 */
const PLUGIN_DIR_NAME = "dsh-decision-engine";

/**
 * 词汇表文件的绝对路径。
 * @param options.env - 环境变量表（默认 process.env），注入便于单测。
 * @returns 文件绝对路径。
 */
export function vocabularyFilePath(options = {}) {
  return join(dshPluginDataPath(PLUGIN_DIR_NAME, options), VOCABULARY_FILE_NAME);
}

/** 读文件并解析成 `{ version, entries }`；坏文件返回空结构。 */
function readStoreFile(path) {
  let raw;
  try {
    raw = readFileSync(path, "utf-8");
  } catch {
    return { version: VOCABULARY_VERSION, entries: [] };
  }
  try {
    const parsed = JSON.parse(raw);
    const entries = Array.isArray(parsed?.entries) ? parsed.entries : [];
    return { version: Number.isFinite(parsed?.version) ? parsed.version : VOCABULARY_VERSION, entries };
  } catch {
    return { version: VOCABULARY_VERSION, entries: [] };
  }
}

/** 原子落盘：先写临时文件再 rename，避免写一半被读到。 */
function writeStoreFile(path, data) {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), "utf-8");
  renameSync(tmp, path);
}

/**
 * 创建一个词汇表存储实例（内存缓存 + 落盘）。
 *
 * @param options - `{ dir?, env?, now? }`：`dir` 覆盖数据目录（测试注入临时目录）。
 * @returns `{ get, record, recordProbeResult, all, clear, path }`。
 */
export function createVocabularyStore(options = {}) {
  const dir = typeof options.dir === "string" && options.dir.length > 0
    ? options.dir
    : dshPluginDataPath(PLUGIN_DIR_NAME, { env: options.env });
  const path = join(dir, VOCABULARY_FILE_NAME);
  const now = typeof options.now === "function" ? options.now : () => Date.now();

  let state = readStoreFile(path);
  let dirty = false;

  const persist = () => {
    if (!dirty) return;
    try {
      mkdirSync(dir, { recursive: true });
      writeStoreFile(path, state);
      dirty = false;
    } catch {
      /* 落盘失败不抛：内存态仍可用，下次写再试 */
    }
  };

  const findEntry = (provider, model) =>
    state.entries.find((entry) => entry.provider === provider && entry.model === model);

  const upsert = (provider, model, mutate) => {
    let entry = findEntry(provider, model);
    if (entry === undefined) {
      entry = { provider, model, efforts: {} };
      state.entries.push(entry);
    }
    mutate(entry);
    dirty = true;
    persist();
    return entry;
  };

  return {
    path,

    /** 存储使用的时钟（供调用方做过期判定时对齐同一时间基准）。 */
    now: () => now(),

    /** 读一条路由的词汇表条目（无则 undefined）。 */
    get(provider, model) {
      const entry = findEntry(provider, model);
      return entry === undefined ? undefined : { ...entry, efforts: { ...entry.efforts } };
    },

    /** 并入一条证据（复用 mergeEvidence 的覆盖规则；入参是完整条目形状）。 */
    record(provider, model, evidence) {
      return upsert(provider, model, (entry) => {
        const merged = mergeEvidence(entry, evidence);
        entry.efforts = merged?.efforts ?? entry.efforts;
        if (typeof merged?.method === "string") entry.method = merged.method;
        if (Number.isFinite(merged?.probedAt)) entry.probedAt = merged.probedAt;
      });
    },

    /** 并入一次完整探测结果：逐档证据 + 哨兵词表 + probeState=done。 */
    recordProbeResult(provider, model, probeResult) {
      return upsert(provider, model, (entry) => {
        for (const item of Array.isArray(probeResult?.probed) ? probeResult.probed : []) {
          if (item === null || typeof item !== "object") continue;
          const merged = mergeEvidence(entry, { effort: item.effort, grade: item.grade, at: now() });
          entry.efforts = merged?.efforts ?? entry.efforts;
        }
        if (Array.isArray(probeResult?.enumFromError) && probeResult.enumFromError.length > 0) {
          entry.enumFromError = [...probeResult.enumFromError];
        }
        entry.probeState = "done";
        entry.probedAt = now();
      });
    },

    /** 全部条目（副本）。 */
    all() {
      return state.entries.map((entry) => ({ ...entry, efforts: { ...entry.efforts } }));
    },

    /** 清除一条路由的条目。 */
    clear(provider, model) {
      const index = state.entries.findIndex((entry) => entry.provider === provider && entry.model === model);
      if (index >= 0) {
        state.entries.splice(index, 1);
        dirty = true;
        persist();
      }
    },
  };
}
