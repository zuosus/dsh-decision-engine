/**
 * DSH 统一凭据源（~/.dsh/.credentials.yaml）的读写助手。
 *
 * 从 `lib/index.js` 拆出来的。所有密钥相关判断都走这里，避免「配置里写了
 * key，却从别的地方读」这类最难自查的故障。
 *
 * ## 为什么直读文件而不依赖 credentials 服务
 *
 * 该服务是可选注入的，且在插件加载早期不一定就绪；直读只是一次同步 I/O，
 * 失败即返回 undefined，不会让补全路径抛错。
 *
 * @module dsh-decision-engine/credentials-store
 */

import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { resolveDshHome } from "./home-paths.js";
import {
  applyRefUpdates,
  listRefNames,
  pickRefValue,
} from "./credentials.js";
import { resolveKeyFor, resolveProvider } from "./providers.js";

/**
 * 解析生效的 API key。优先级：
 *
 *   0. `options.memoryKey`——服务端随配置一起下发的 key（DEC-030，最高优先级）
 *   1. 当前 provider 的显式 key（`apiKey` 或 `customApiKey`，适合临机覆盖）
 *   2. `~/.dsh/.credentials.yaml` 的 `refs:` 段（**推荐**，与其他服务统一管理）
 *   3. 环境变量（该 provider 自己的变量名，如 TYPESAFE_API_KEY）
 *
 * 第 2 项是本插件的默认路径：key 和 DeepSeek / ModelScope 等放在一起，
 * 由 DSH 统一托管，不必在插件目录里另存一份明文。
 *
 * 变量名由 provider 决定，因此「换 provider」也会自动换到它自己的凭据，
 * 不会误用上一个 provider 的 key。
 *
 * 第 0 项为什么排最前：服务端下发是一整套配置（地址 + key），只取地址而
 * 拿本地 key 去打，等于用另一个账号的凭据请求，几乎必然 401（见
 * providers.js 的 resolveKeyFor）。memoryKey 只从内存来、绝不进 cfg——
 * 这是「下发的 key 永不落盘」不变量的一部分（DEC-030）。
 *
 * @param cfg - 当前配置。
 * @param provider - 可选的已解析 provider（避免重复解析）。
 * @param options - 透传给 `resolveKeyFor`（memoryKey / env 等）；provider 缺省时
 *   同时透给 `resolveProvider`，这样 `{ server }` 也能在这里生效。
 * @returns 密钥，或 undefined。
 */
/**
 * 凭据文件文本缓存：只缓存「读到的文本」，不缓存「结论」。
 *
 * 为什么要有它：这个函数在**每一次决策**上都会被调用（resolveKeyFor 传进来
 * 当 credentialReader，systemone 这类 provider 有 2 个候选变量名），而
 * 过去每次调用都 readFileSync 整个文件、再从头解析一遍 refs。实测单次
 * resolveKeyFor 因此要 16.6–33 µs，其中大头就是这些同步读盘。
 *
 * 为什么仍然「改了配置立刻生效」：每次调用都先 stat 一次，键是
 * **(路径, mtimeMs, size)**。用户改文件 → mtime 或 size 变 → 自动重读。
 * 这一点必须保住——「不重启就生效」是本插件的设计前提。
 *
 * 两个刻意的例外：
 *
 *   1. **不缓存失败**。文件不存在 / 读不了时不写缓存，下次仍然重新 stat
 *      与读取：用户完全可能先开插件、后补 key，那条路径必须能通。
 *   2. stat 本身失败时退回直接读（与旧行为一致），绝不让缓存层把
 *      「能读」变成「读不到」。
 */
let credentialTextCache = { path: "", mtimeMs: 0, size: 0, text: undefined };

export function resolveKey(cfg, provider, options = {}) {
  const resolved = provider ?? resolveProvider(cfg, options);
  return resolveKeyFor(resolved, { credentialReader: readCredentialFromDsh, ...options });
}

/**
 * 从 DSH 统一的 `~/.dsh/.credentials.yaml`（`refs:` 段）读取密钥。
 *
 * 这是本插件的首选来源：与 DeepSeek / ModelScope 等其他服务的 key 放在一起，
 * 由 DSH 统一管理，不必在插件私有配置里存第二份明文。
 *
 * 刻意直读文件而不依赖 `credentials` 服务：该服务是可选注入的，且在插件
 * 加载早期不一定就绪；直读只是一次同步 I/O，且失败即返回 undefined，
 * 不会让补全路径抛错。
 *
 * @param ref - refs 段的键名（如 TYPESAFE_API_KEY）。
 * @returns 密钥，或 undefined（文件缺失 / 键不存在 / 值为空）。
 */
export function readCredentialFromDsh(ref) {
  const name = typeof ref === "string" ? ref.trim() : "";
  if (name.length === 0) return undefined;
  // 读侧与写侧必须用**同一套**规则，否则会出现"存了却读不回"。
  // 两边都交给 resolveDshHome()，候选只剩一个路径。
  const path = join(resolveDshHome(), ".credentials.yaml");
  const raw = readCredentialText(path);
  return raw === undefined ? undefined : pickRefValue(raw, name);
}

/**
 * 读取凭据文件文本（带 mtime+size 失效）。
 *
 * @param path - 凭据文件路径。
 * @returns 文件文本；读不到时 undefined。
 */
function readCredentialText(path) {
  let stat;
  try {
    stat = statSync(path);
  } catch {
    // 文件不存在：清掉缓存（可能刚被删），保持「读不到」的语义。
    credentialTextCache = { path: "", mtimeMs: 0, size: 0, text: undefined };
    return undefined;
  }
  if (
    credentialTextCache.path === path &&
    credentialTextCache.mtimeMs === stat.mtimeMs &&
    credentialTextCache.size === stat.size
  ) {
    return credentialTextCache.text;
  }
  let raw;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
  credentialTextCache = { path, mtimeMs: stat.mtimeMs, size: stat.size, text: raw };
  return raw;
}

/**
 * 读服务端下发的共享门禁令牌（DEC-030）。
 *
 * 顺序：环境变量 `DECISION_SERVER_CONFIG_TOKEN` 优先，其次
 * `.credentials.yaml` 的同名 refs 键——与 API key 的既有取法一致，
 * 管理员部署时既可以写进 launchd 环境，也可以放进统一凭据文件。
 *
 * 为什么要单独抽出来：这个令牌**不是**任何 provider 的 API key，它只是
 * 领取配置的准入凭据；取回后原样交给 ServerConfigSource（非空才会附
 * `x-provider-token` 头）。它同样只在内存里，绝不进 cfg / config.yml。
 *
 * @returns 令牌字符串；没有时为空串。
 */
export function readServerToken() {
  const fromEnv = typeof process.env.DECISION_SERVER_CONFIG_TOKEN === "string"
    ? process.env.DECISION_SERVER_CONFIG_TOKEN.trim()
    : "";
  if (fromEnv.length > 0) return fromEnv;
  const fromCredentials = readCredentialFromDsh("DECISION_SERVER_CONFIG_TOKEN");
  return typeof fromCredentials === "string" ? fromCredentials.trim() : "";
}

/**
 * DSH 统一凭据文件的路径。
 *
 * 优先 `$DSH_HOME/.credentials.yaml`，其次 `~/.dsh/.credentials.yaml`——
 * 与读取侧保持同一套候选，避免"读得到但写不进去"。
 *
 * @returns 凭据文件绝对路径（不保证已存在）。
 */
export function credentialFilePath() {
  // 读取侧（readCredentialFromDsh）与写入侧必须用**同一套**规则，否则会
  // 出现"保存成功但读不回来"——写到了 A 文件、读的是 B 文件。
  // 早先写入侧只认 ~/.dsh，就是在这一步把 key 写进真实家目录的。
  // 现在两侧都从 resolveDshHome() 派生，规则只有一份。
  return join(resolveDshHome(), ".credentials.yaml");
}

/**
 * 把密钥写进 `~/.dsh/.credentials.yaml` 的 `refs:` 段。
 *
 * 为什么需要写：本插件允许把 key 托管在 DSH 的统一凭据文件里，而面板上的
 * "粘贴 key → 保存"必须真的落盘。只读不写会让用户以为保存了，实际没存。
 *
 * 安全性上的取舍：
 *
 *   - 只改 `refs:` 段，`records:`（授权记录）与注释一律不动；
 *   - 写入前先整份读出来做文本变换，再一次性覆盖，不做增量 append
 *    （append 会在键已存在时产生重复键）；
 *   - 权限固定 600，与 DSH 自己创建该文件时保持一致；
 *   - 值为空字符串表示**删除**该键（用户清空即撤销）。
 *
 * @param ref - 键名。
 * @param value - 密钥；传 "" 删除。
 * @returns `{ ok: true }` 或 `{ ok: false, error }`。
 */
export async function writeCredentialToDsh(ref, value) {
  const name = typeof ref === "string" ? ref.trim() : "";
  if (name.length === 0) return { ok: false, error: "密钥变量名为空，无法保存" };
  const { writeFile } = await import("node:fs/promises");
  const path = credentialFilePath();
  let raw = "";
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    // 文件不存在就新建一个最小骨架（version + refs）。
    raw = "version: 1\nrefs:\n";
  }
  try {
    const next = applyRefUpdates(raw, { [name]: typeof value === "string" ? value.trim() : "" });
    await writeFile(path, next, { encoding: "utf8", mode: 0o600 });
    // 写后立即失效读缓存：mtime + size 在「同一毫秒写入等长内容」时可能
    // 完全不变，靠 stat 兜不住。原来读写都在 index.js 时测试路径恰好没
    // 踩到，拆模块后加载顺序变了才暴露——显式失效才是对的修法。
    credentialTextCache = { path: "", mtimeMs: 0, size: 0, text: undefined };
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * 列出凭据文件里已配置的键名（不返回值）。
 *
 * @returns 键名数组；读不到文件时为空数组。
 */
export function listCredentialRefs() {
  try {
    return listRefNames(readFileSync(credentialFilePath(), "utf8"));
  } catch {
    return [];
  }
}
