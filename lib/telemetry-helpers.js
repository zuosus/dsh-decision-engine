/**
 * 遥测落盘与端点风格的共享助手。
 *
 * 从 `lib/index.js` 拆出来的：`DecisionEngineClient`（engine-client.js）与
 * 插件入口都要用 `recordTelemetry` / `styleOfEndpoint`，放在入口里会让
 * 客户端模块反向依赖入口（循环依赖）。
 *
 * @module dsh-decision-engine/telemetry-helpers
 */

import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { dshPluginDataPath } from "./home-paths.js";

/** 插件数据目录名（与 index.js 的 DATA_DIR_NAME 一致）。 */
const DATA_DIR_NAME = "dsh-decision-engine";

/** 已经建好的遥测目录（避免每次决策都发一次 mkdir 系统调用）。 */
const readyTelemetryDirs = new Set();

export function defaultTelemetryDir() {
  // 家目录解析统一走 home-paths.js：优先级、空白值处理、~ 展开与
  // 绝对路径规范化都与宿主 @deepseek-ai/dsh-home-paths 一致。
  // 早期各处手写一份 `DSH_HOME || ~/.dsh`，既重复又漏了规范化。
  // 「插件数据放 $DSH_HOME/plugins/<name>/」这条惯例同样只在 home-paths.js
  // 里写一份，避免某个入口漏掉 plugins/ 这一层。
  return dshPluginDataPath(DATA_DIR_NAME);
}

export async function recordTelemetry(dir, entry) {
  const line = `${JSON.stringify(entry)}\n`;
  const file = join(dir, "telemetry.jsonl");
  try {
    if (!readyTelemetryDirs.has(dir)) {
      await mkdir(dir, { recursive: true });
      readyTelemetryDirs.add(dir);
    }
    await appendFile(file, line, "utf8");
  } catch {
    // 目录可能刚被删掉：忘掉记忆、重建一次再试。仍失败就放弃（遥测是旁路）。
    readyTelemetryDirs.delete(dir);
    try {
      await mkdir(dir, { recursive: true });
      readyTelemetryDirs.add(dir);
      await appendFile(file, line, "utf8");
    } catch {
      /* 遥测是旁路，失败即忽略 */
    }
  }
}

export function styleOfEndpoint(endpoint) {
  try {
    return endpointStyleOfPath(new URL(endpoint).pathname);
  } catch {
    return undefined;
  }
}
