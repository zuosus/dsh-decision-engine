/**
 * 3.0.0 发版契约（DEC-133）：主版本号、宿主版本范围、迁移说明三者必须同时成立。
 *
 * 为什么需要这条测试：这三样东西没有任何代码依赖它们。
 *   - `engines.dsh` 写成 `>=0.2.0 <0.3.0` 时，宿主在 0.3.0-rc.2 上会把本插件判为
 *     不兼容（`evaluatePluginCompatibility`），而 taskTier 点真正依赖的
 *     `agent.model.select()` 正是 0.3 才有的——两边一旦漂移，用户看到的是
 *     「插件装不上」或「装上了但任务档位永远降级」，两种都不会有任何测试变红。
 *   - README 里的迁移说明删掉后，npm 上的 3.0.0 只会显示新功能，用户从 2.x
 *     升上来才发现旧的模型路由配置被静默忽略。
 *   - 版本号与文档不同步（写了 3.0.0 却仍说「升级不会改变现有行为」）同理。
 *
 * 所以这里只钉事实，不钉实现：版本号、range 的实际语义、两份 README 的迁移小节。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const ROOT = new URL("..", import.meta.url);
const readText = (path) => readFileSync(new URL(path, ROOT), "utf8");
const PKG = JSON.parse(readText("package.json"));

/** 解析 `x.y.z` 或 `x.y.z-pre.1`（semver 的一个子集，够用于本文件的断言）。 */
function parseVersion(value) {
  const [core, pre] = String(value).split("-");
  return {
    nums: core.split(".").map((part) => Number(part)),
    pre: pre === undefined ? [] : pre.split(".").map((part) => (/^\d+$/.test(part) ? Number(part) : part)),
  };
}

/** semver 的标识符比较：数字段永远小于字母段，数字段按数值比。 */
function compareIdentifier(a, b) {
  const aNum = typeof a === "number";
  const bNum = typeof b === "number";
  if (aNum && bNum) return a - b;
  if (aNum) return -1;
  if (bNum) return 1;
  return a === b ? 0 : a < b ? -1 : 1;
}

function compareVersions(a, b) {
  const left = parseVersion(a);
  const right = parseVersion(b);
  for (let i = 0; i < 3; i += 1) {
    if (left.nums[i] !== right.nums[i]) return left.nums[i] - right.nums[i];
  }
  // 预发布版永远小于同号正式版：0.3.0-rc.2 < 0.3.0
  if (left.pre.length === 0 && right.pre.length === 0) return 0;
  if (left.pre.length === 0) return 1;
  if (right.pre.length === 0) return -1;
  for (let i = 0; i < Math.max(left.pre.length, right.pre.length); i += 1) {
    if (i >= left.pre.length) return -1;
    if (i >= right.pre.length) return 1;
    const diff = compareIdentifier(left.pre[i], right.pre[i]);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** 只支持 `>=a <b` 这种双边界写法——本文件要验的就是这一种。 */
function satisfies(version, range) {
  const bounds = String(range).trim().split(/\s+/);
  for (const bound of bounds) {
    const match = /^(>=|<)(.+)$/.exec(bound);
    if (match === null) throw new Error(`本断言不支持这个 range 片段：${bound}`);
    const order = compareVersions(version, match[2]);
    if (match[1] === ">=" && order < 0) return false;
    if (match[1] === "<" && order >= 0) return false;
  }
  return true;
}

test("版本比较器本身是对的（否则下面的断言毫无意义）", () => {
  assert.equal(compareVersions("0.3.0-rc.2", "0.3.0"), -1, "预发布必须小于同号正式版");
  assert.equal(compareVersions("0.3.0-0", "0.3.0-rc.2"), -1, "数字标识符小于字母标识符");
  assert.equal(compareVersions("0.3.1", "0.3.0"), 1);
  assert.equal(compareVersions("0.3.0", "0.3.0"), 0);
});

test("包版本不低于 3.0.0：主版本已经落在破坏性变更上（DEC-133 / DEC-141）", () => {
  assert.equal(parseVersion(PKG.version).nums[0], 3, "主版本必须仍是 3");
  assert.ok(compareVersions(PKG.version, "3.0.0") >= 0, "版本必须不低于 3.0.0");
});

test("engines.dsh 覆盖 DSH 0.3（含预发布），且不再声称支持 0.2", () => {
  const range = PKG.engines?.dsh;
  assert.equal(typeof range, "string", "engines.dsh 必须是字符串");
  const cases = [
    ["0.3.0-rc.2", true, "本机宿主就是这个版本，判为不兼容会让插件直接装不上"],
    ["0.3.0", true, "0.3 正式版必须覆盖"],
    ["0.3.1", true, "0.3 的补丁版必须覆盖"],
    ["0.2.9", false, "0.2 没有 agent.model.select()，任务档位在那里必然降级"],
    ["0.4.0", false, "0.4 未验证过，不应提前声称支持"],
  ];
  for (const [version, expected, why] of cases) {
    assert.equal(satisfies(version, range), expected, `engines.dsh=${range} 对 ${version} 的判定不对：${why}`);
  }
});

test("包描述与关键词不再把已删除的「模型路由」当成能力", () => {
  assert.match(PKG.description, /task tier/i, "描述里应说明任务档位");
  assert.doesNotMatch(PKG.description, /model routing/i, "model routing 这个决策点已经删除");
  const keywords = PKG.keywords ?? [];
  assert.ok(!keywords.includes("model-routing"), "关键词里不应再有 model-routing");
  assert.ok(keywords.includes("task-tiers"), "关键词应换成 task-tiers");
});

for (const [label, file] of [["英文", "README.md"], ["中文", "README.zh.md"]]) {
  test(`${label} README 有 3.0.0 迁移小节，并写明两条破坏性变更`, () => {
    const text = readText(file);
    const heading = label === "英文" ? /^## Upgrading to 3\.0\.0$/m : /^## 升级到 3\.0\.0$/m;
    assert.match(text, heading, `${file} 缺少 3.0.0 迁移小节`);
    assert.match(text, /pointRoute|routeCheap/, `${file} 必须点名被删除的旧配置键`);
    assert.match(text, /engines\.dsh|DSH 0\.3|DeepSeek Harness 0\.3/, `${file} 必须写明宿主版本要求`);
    assert.match(text, /agent\.model\.select\(\)/, `${file} 必须说明任务档位依赖 0.3 的模型选择契约`);
  });
}
