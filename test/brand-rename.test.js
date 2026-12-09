/**
 * 品牌更名守卫：本项目的**自有名称**里不允许再出现旧品牌。
 *
 * 为什么需要这条测试：项目改过两次名（`dsh-startlux-guard` →
 * `dsh-startlux-decision` → `dsh-decision-engine`），更名从来不是一次性动作——
 * 类名、错误码、i18n 文案、package.json 关键词、注释会各自漂移，用户最终在
 * 界面上看到「StartLux 守卫」而仓库早就叫 dsh-decision-engine。靠人眼扫
 * 全仓必然漏，所以把边界钉成一条可执行的断言。
 *
 * 边界为什么是「白名单而不是全禁」：有三类字面量**必须**留着旧拼写，
 * 它们不是品牌，是与外界签过的契约，改了就静默失效：
 *
 *   1. `startlux.yml` / `dsh-startlux-*`：老用户磁盘上真实存在的文件名与目录名。
 *      改掉 = 升级后读不到配置，用户唯一感知是「我的 API key 没了」。
 *   2. `StartLux Decision` / `StartLux SystemOne`：第三方网关在
 *      `supported_endpoint_types` 里回给我们的类型字符串，是对方的协议常量。
 *   3. `startlux-decision-v1.1-27b-autothink`：服务商真实模型 id，写在文档和
 *      遥测样例里；改名会让文档描述一个不存在的模型。
 *
 * 新增白名单条目必须能说清「这是谁的契约」——否则就是漏改。
 *
 * 运行：node --test test/
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, extname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/**
 * 允许保留旧拼写的字面量（与外界签过的契约，见文件头）。
 * 顺序无关；匹配区分大小写。
 */
const CONTRACT_LITERALS = [
  // 老用户磁盘上的真实文件名 / 目录名
  "startlux.yml",
  "dsh-startlux-decision",
  "dsh-startlux-guard",
  // 第三方网关声明的端点类型字符串
  "StartLux Decision",
  "StartLux SystemOne",
  // 服务商真实模型 id（含日志里被截断的写法）
  "startlux-decision-v1.1-27b-autothink",
  "startlux-decision-27b",
];

/** 不参与扫描：第三方依赖、git 元数据、append-only 历史日志。 */
const SKIP_DIRS = new Set(["node_modules", ".git", ".agents", "bench"]);
const SCAN_EXT = new Set([".js", ".mjs", ".json", ".md", ".yml"]);

/** 本文件自己在白名单字面量和正则里写了旧拼写，跳过自我扫描。 */
const SKIP_FILES = new Set(["brand-rename.test.js"]);

/**
 * 递归收集需要扫描的文件。
 *
 * DECISIONS.md 单独排除：那是 append-only 日志，历史条目按规矩永不改写，
 * 里面出现旧品牌是**史实**，不是漏改。
 *
 * @param {string} dir 起始目录。
 * @returns {string[]} 绝对路径列表。
 */
function collectFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...collectFiles(full));
      continue;
    }
    if (!SCAN_EXT.has(extname(entry))) continue;
    if (entry === "DECISIONS.md") continue;
    if (SKIP_FILES.has(entry)) continue;
    out.push(full);
  }
  return out;
}

/**
 * 把白名单字面量从文本里挖掉，剩下的旧品牌就是真的漏改。
 *
 * 用等长空格替换而不是删除：报错时行号与列位置仍然对得上原文。
 *
 * @param {string} text 原文。
 * @returns {string} 掩码后的文本。
 */
function maskContracts(text) {
  let masked = text;
  for (const literal of CONTRACT_LITERALS) {
    masked = masked.split(literal).join(" ".repeat(literal.length));
  }
  return masked;
}

test("源码里不再出现旧品牌（白名单契约字面量除外）", () => {
  const offenders = [];
  for (const file of collectFiles(ROOT)) {
    const text = readFileSync(file, "utf8");
    const lines = maskContracts(text).split("\n");
    lines.forEach((line, index) => {
      if (/startlux/i.test(line)) {
        offenders.push(`${relative(ROOT, file)}:${index + 1}: ${line.trim().slice(0, 120)}`);
      }
    });
  }
  assert.deepEqual(
    offenders,
    [],
    `以下位置仍在用旧品牌（要么改成决策引擎的命名，要么说明它属于哪份对外契约）：\n${offenders.join("\n")}`,
  );
});

test("导出面用新名字，旧类名不再存在", async () => {
  const mod = await import("../lib/index.js");
  assert.equal(typeof mod.DecisionEngineClient, "function", "应导出 DecisionEngineClient");
  assert.equal(mod.StartluxClient, undefined, "不应再导出 StartluxClient");
});

test("界面上不再显示旧品牌", () => {
  // 注册时写死的 title 会直接渲染成面板标题，locale 里的 title 兜不住它——
  // 这正是旧品牌最后残留、且用户唯一看得见的地方。
  const source = readFileSync(join(ROOT, "lib/client-src/41-plugin-registration.js"), "utf8");
  assert.match(source, /title:\s*"Decision Engine"/, "面板标题应为 Decision Engine");
  assert.doesNotMatch(source, /StartLux/i, "注册代码里不应再出现旧品牌");
});

test("package.json 关键词里不再挂旧品牌", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const keyword = pkg.keywords.filter((word) => /startlux/i.test(word));
  assert.deepEqual(keyword, [], "关键词里不应再有旧品牌");
});