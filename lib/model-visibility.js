/**
 * 模型可见性 —— 读取 `dsh-model-flatmap` 的隐藏清单（DEC-126）。
 *
 * 为什么需要这一层：任务档位的候选来自宿主 `llm` 服务（`listProviders` /
 * `resolveModelInfo`），而模型选择器（flatmap 插件）可以让用户把某些模型
 * 或整个 provider 隐藏掉。被隐藏的模型仍在宿主目录里，任务档位若把它当成
 * 合法候选取中，就会把会话切到一个选择器里根本找不到的路由：按钮回退成
 * 「请选择模型 · Off」，后续请求也可能直接失败。
 *
 * 这里只做一件事：读 `$DSH_HOME/dsh-model-flatmap/config.yaml` 里的
 * `hidden` 段，并复用 flatmap 自己的可见性规则——
 *
 *   - `provider/model` → 只隐藏该模型
 *   - `provider`       → 隐藏该 provider 下的全部模型
 *
 * flatmap 的配置缺失、损坏或不可读时按「没有隐藏任何模型」处理（fail-open）：
 * 本插件是附加层，不能因为另一个插件的私有文件格式变化而让任务档位整体失效。
 * 不缓存跨文件修改：按 mtime + size 判断是否需要重新解析。
 *
 * @module dsh-decision-engine/model-visibility
 */

import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { resolveDshHome } from "./home-paths.js";

/** flatmap 在 DSH 家目录下的目录名与文件名（与 flatmap config.js 保持一致）。 */
export const FLATMAP_CONFIG_DIR = "dsh-model-flatmap";
export const FLATMAP_CONFIG_NAME = "config.yaml";

/**
 * flatmap 配置文件的绝对路径。
 * @param options.env - 环境变量表（默认 process.env），注入便于单测。
 * @returns `$DSH_HOME/dsh-model-flatmap/config.yaml`。
 */
export function flatmapConfigPath(options = {}) {
  return join(resolveDshHome({ env: options.env }), FLATMAP_CONFIG_DIR, FLATMAP_CONFIG_NAME);
}

/** 去掉行尾注释（保留引号里的 #），与 flatmap config.js 的 stripComment 同规则。 */
function stripComment(line) {
  let quote = null;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (quote !== null) {
      if (char === "\\" && quote === '"') { index += 1; continue; }
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") { quote = char; continue; }
    if (char === "#" && (index === 0 || /\s/.test(line[index - 1]))) return line.slice(0, index);
  }
  return line;
}

/** 去引号：支持单引号与双引号，未加引号的原样返回。 */
function parseScalar(raw) {
  const text = raw.trim();
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    return text.slice(1, -1).replace(/\\(["\\nt])/g, (_, char) => (char === "n" ? "\n" : char === "t" ? "\t" : char));
  }
  if (text.length >= 2 && text.startsWith("'") && text.endsWith("'")) {
    return text.slice(1, -1).replace(/''/g, "'");
  }
  return text;
}

/**
 * 从 flatmap 的 config.yaml 文本解析隐藏清单。
 *
 * 只识别顶层 `hidden:` 段：块列表（`- key`）或空流式列表 `[]` / 行内
 * `[a, b]`。其余内容忽略——真正的格式合法性由 flatmap 自己校验，这里只做
 * 容错读取，坏行跳过而不是抛出。
 *
 * @param text - 文件全文。
 * @returns `Set<string>` 隐藏键。
 */
export function parseFlatmapHidden(text) {
  const hidden = new Set();
  const lines = String(text ?? "").split(/\r?\n/);
  let inHidden = false;
  for (const rawLine of lines) {
    const line = stripComment(rawLine);
    if (line.trim().length === 0) continue;
    const top = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line);
    if (top !== null) {
      const [, key, rest] = top;
      if (key !== "hidden") { inHidden = false; continue; }
      const inline = rest.trim();
      if (inline.length === 0) { inHidden = true; continue; }
      inHidden = false;
      if (inline === "[]") continue;
      if (inline.startsWith("[") && inline.endsWith("]")) {
        for (const part of inline.slice(1, -1).split(",")) {
          const value = parseScalar(part.trim());
          if (value.length > 0) hidden.add(value);
        }
      }
      continue;
    }
    if (!inHidden) continue;
    const item = /^\s*-\s*(.*)$/.exec(line);
    if (item === null) continue;
    const value = parseScalar(item[1].trim());
    if (value.length > 0) hidden.add(value);
  }
  return hidden;
}

/**
 * 带文件指纹缓存的可见性读取器。
 *
 * @param options.env - 环境变量表（默认 process.env）。
 * @param options.path - 直接指定配置文件路径（测试用，优先于 env）。
 * @param options.onError - 读取/解析失败时的回调（只回调一次同一错误信息）。
 * @returns `{ configPath(), getHidden(), isHidden(provider, model) }`。
 */
export function createVisibilityReader(options = {}) {
  const explicitPath = typeof options.path === "string" && options.path.length > 0 ? options.path : undefined;
  let cache = null;
  let lastError = "";

  const resolvePath = () => explicitPath ?? flatmapConfigPath({ env: options.env });

  const reportError = (error) => {
    const message = error instanceof Error ? error.message : String(error);
    if (message === lastError) return;
    lastError = message;
    try { options.onError?.(message); } catch { /* 回调异常不影响读取 */ }
  };

  const getHidden = () => {
    const path = resolvePath();
    let stat;
    try {
      stat = statSync(path);
      if (!stat.isFile()) throw new Error("not a file");
    } catch (error) {
      cache = null;
      if (error?.code !== "ENOENT") reportError(error);
      return new Set();
    }
    if (cache !== null && cache.path === path && cache.mtimeMs === stat.mtimeMs && cache.size === stat.size) {
      return cache.hidden;
    }
    let text;
    try {
      text = readFileSync(path, "utf8");
    } catch (error) {
      reportError(error);
      return new Set();
    }
    lastError = "";
    const hidden = parseFlatmapHidden(text);
    cache = { path, mtimeMs: stat.mtimeMs, size: stat.size, hidden };
    return hidden;
  };

  const isHidden = (provider, model) => {
    if (typeof provider !== "string" || provider.length === 0) return false;
    const hidden = getHidden();
    if (hidden.size === 0) return false;
    if (hidden.has(provider)) return true;
    return typeof model === "string" && model.length > 0 && hidden.has(`${provider}/${model}`);
  };

  return { configPath: resolvePath, getHidden, isHidden };
}
