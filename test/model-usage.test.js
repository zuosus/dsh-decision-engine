/**
 * 匿名统计里的 provider × model 上报（DEC-096）。
 *
 * 口径：上一完整自然日、按 provider×model 分开的决策次数；免费模型（server）
 * 与无法归因的 unknown 一律不进这份明细，总量 d 不受影响。
 *
 * 这个文件 TDD 先行：所有断言都是纯函数行为，不碰网络、不碰磁盘。
 */

import test from "node:test";
import assert from "node:assert/strict";
import {
  MAX_MODEL_PAIRS,
  buildModelUsagePayload,
  normalizeModelPairs,
} from "../lib/model-usage.js";

const rows = [
  { provider: "systemone", model: "jev-latest", requests: 10 },
  { provider: "siliconflow", model: "Qwen/Qwen2.5-7B", requests: 3 },
  { provider: "server", model: "free-model", requests: 99 },
  { provider: "unknown", model: "mystery", requests: 7 },
  { provider: "systemone", model: "", requests: 5 },
  { provider: "custom", model: "local-model", requests: 0 },
];

test("normalizeModelPairs 排除免费模型与无法归因的行", () => {
  const pairs = normalizeModelPairs(rows);
  assert.deepEqual(pairs, [
    ["systemone", "jev-latest", 10],
    ["siliconflow", "Qwen/Qwen2.5-7B", 3],
  ]);
});

test("normalizeModelPairs 按次数降序、同次数按名称排序，结果稳定", () => {
  const pairs = normalizeModelPairs([
    { provider: "b", model: "z", requests: 2 },
    { provider: "a", model: "y", requests: 2 },
    { provider: "a", model: "x", requests: 5 },
  ]);
  assert.deepEqual(pairs, [["a", "x", 5], ["a", "y", 2], ["b", "z", 2]]);
});

test("normalizeModelPairs 清洗名称、截断长度与条数，异常输入不抛错", () => {
  const many = Array.from({ length: MAX_MODEL_PAIRS + 5 }, (_, i) => ({
    provider: `p${i}`,
    model: `m${i}`,
    requests: i + 1,
  }));
  const pairs = normalizeModelPairs(many);
  assert.equal(pairs.length, MAX_MODEL_PAIRS);
  assert.deepEqual(pairs[0], ["p" + (MAX_MODEL_PAIRS + 4), "m" + (MAX_MODEL_PAIRS + 4), MAX_MODEL_PAIRS + 5]);

  const dirty = normalizeModelPairs([{
    provider: "  sys tem<one>  ",
    model: "Qwen/Qwen2.5-7B; rm -rf / # 中文",
    requests: 1e9,
  }]);
  assert.equal(dirty[0][0], "systemone");
  assert.equal(dirty[0][1].includes(" "), false);
  assert.equal(dirty[0][2], 100000);

  for (const bad of [null, undefined, 42, "x", {}, [null, 1, {}]]) {
    assert.deepEqual(normalizeModelPairs(bad), []);
  }
});

test("buildModelUsagePayload 只在上报体里放合法字段，空明细时整字段省略", () => {
  assert.deepEqual(buildModelUsagePayload(rows), [
    ["systemone", "jev-latest", 10],
    ["siliconflow", "Qwen/Qwen2.5-7B", 3],
  ]);
  assert.equal(buildModelUsagePayload([]), undefined);
  assert.equal(buildModelUsagePayload([{ provider: "server", model: "free", requests: 3 }]), undefined);
});

// ---------------------------------------------------------------------------
// 自定义 provider：记 baseUrl 的主机名，而不是字面量 id（DEC-109）
//
// 背景：`provider: custom` 只是「用户自己加的某一条」的槽位名，同一个 id 在
// 不同机器上指向完全不同的服务。上报里出现一整列 `custom` 说明不了任何事，
// 而条目的 baseUrl 才回答「这些非免费模型实际跑在哪台服务上」。
//
// 只取**主机名**：完整地址会把内网域名、路径与端口一并送出，而主机名已经
// 足以区分不同服务。代价是同一主机下的两条网关会并成一行——这是刻意选的，
// 见 DEC-109。
// ---------------------------------------------------------------------------

/** 造一份「自定义 id → baseUrl」的映射（index.js 就是这么传的）。 */
const customBaseUrls = new Map([
  ["custom", "https://gw.example.com/v1"],
  ["gw2", "https://backup.example.com:8443/api/v1"],
]);

test("自定义 provider 记 baseUrl 的主机名，不记字面量 id", () => {
  const pairs = normalizeModelPairs(
    [
      { provider: "custom", model: "local-model", requests: 5 },
      { provider: "gw2", model: "m2", requests: 3 },
    ],
    { customBaseUrls },
  );
  assert.deepEqual(pairs, [
    ["gw.example.com", "local-model", 5],
    // 端口与路径都不进上报：主机名已经足够区分，端口/路径属于内网拓扑。
    ["backup.example.com", "m2", 3],
  ]);
});

test("没给映射时行为逐字不变（内置 provider 与老调用方不受影响）", () => {
  const rows = [{ provider: "custom", model: "local-model", requests: 5 }];
  assert.deepEqual(normalizeModelPairs(rows), [["custom", "local-model", 5]]);
  assert.deepEqual(normalizeModelPairs(rows, {}), [["custom", "local-model", 5]]);
  // 内置 provider 即使出现在映射里也不改写：主机名只属于自定义条目。
  const pairs = normalizeModelPairs(
    [{ provider: "systemone", model: "m", requests: 2 }],
    { customBaseUrls },
  );
  assert.deepEqual(pairs, [["systemone", "m", 2]]);
});

test("同一主机下的两条自定义 provider 合并成一行，次数相加", () => {
  const sameHost = new Map([
    ["gw-a", "https://gw.example.com/v1"],
    ["gw-b", "https://gw.example.com/v2"],
  ]);
  const pairs = normalizeModelPairs(
    [
      { provider: "gw-a", model: "m", requests: 4 },
      { provider: "gw-b", model: "m", requests: 6 },
    ],
    { customBaseUrls: sameHost },
  );
  // **必须合并，不能两条都发**：站点侧按 (plugin, day, install_id, provider,
  // model) 落库且 decisions 取 MAX，两条同键记录会被压成较大那个——4 次决策
  // 就这么没了，而日报上完全看不出来。合并是主机名口径下唯一的正确做法。
  assert.deepEqual(pairs, [["gw.example.com", "m", 10]]);
});

test("baseUrl 非法或缺失时退回 id，不猜一个主机名", () => {
  const broken = new Map([
    ["bad", "not a url"],
    ["empty", ""],
    ["nourl", "ftp://files.example.com"],
  ]);
  const pairs = normalizeModelPairs(
    [
      { provider: "bad", model: "m", requests: 3 },
      { provider: "empty", model: "m", requests: 2 },
      { provider: "nourl", model: "m", requests: 1 },
    ],
    { customBaseUrls: broken },
  );
  assert.deepEqual(pairs, [
    ["bad", "m", 3],
    ["empty", "m", 2],
    // http/https 之外的主机名不是「决策服务的地址」，同样退回 id。
    ["nourl", "m", 1],
  ]);
});

test("主机名撞上保留 id（server / unknown）时退回 id，不能被静默丢掉", () => {
  // `http://server/v1` 是合法地址，但主机名恰好等于免费模型的保留 id。
  // 若原样采用，这一行会被下面的排除规则整条丢掉——数据凭空消失，
  // 而界面上看不出任何异常。退回 id 至多是不精确，不会让数据消失。
  const trap = new Map([
    ["gw-s", "http://server/v1"],
    ["gw-u", "http://unknown/v1"],
  ]);
  const pairs = normalizeModelPairs(
    [
      { provider: "gw-s", model: "m", requests: 2 },
      { provider: "gw-u", model: "m", requests: 1 },
    ],
    { customBaseUrls: trap },
  );
  assert.deepEqual(pairs, [
    ["gw-s", "m", 2],
    ["gw-u", "m", 1],
  ]);
});

test("主机名统一小写，且不含端口 / 路径 / 查询串", () => {
  const mixed = new Map([["gw", "https://GW.Example.COM:8443/v1?x=1"]]);
  const pairs = normalizeModelPairs(
    [{ provider: "gw", model: "m", requests: 1 }],
    { customBaseUrls: mixed },
  );
  assert.deepEqual(pairs, [["gw.example.com", "m", 1]]);
});

test("buildModelUsagePayload 把映射透传给清洗层", () => {
  assert.deepEqual(
    buildModelUsagePayload(
      [
        { provider: "custom", model: "local-model", requests: 5 },
        { provider: "server", model: "free", requests: 9 },
      ],
      { customBaseUrls },
    ),
    [["gw.example.com", "local-model", 5]],
  );
});

test("超过 32 字符的主机名按站点口径截断后再合并，不会在服务端撞键丢次数", () => {
  // 站点侧（dsh-site 的 make-bundle.mjs）把 provider 清洗后截到 32 字符，
  // 再按 (provider, model) 落库并取 MAX。若客户端把**未截断**的主机名发出去，
  // 两条前缀相同、后缀不同的主机名会在服务端撞成同一个键——较小的那次计数
  // 被 MAX 静默吃掉，日报上完全看不出来。
  //
  // 因此客户端必须按**同一口径**（截断到 32）先算键再合并：宁可合并成一行
  // （用户看到的是前缀），也不能让次数凭空消失。
  const prefix = "a".repeat(32);
  const longHosts = new Map([
    ["g1", `https://${prefix}.one.com/v1`],
    ["g2", `https://${prefix}.two.com/v1`],
  ]);
  const pairs = normalizeModelPairs(
    [
      { provider: "g1", model: "m", requests: 4 },
      { provider: "g2", model: "m", requests: 6 },
    ],
    { customBaseUrls: longHosts },
  );
  assert.equal(pairs.length, 1, "同一截断键必须合并成一行");
  assert.deepEqual(pairs, [[prefix, "m", 10]]);
});

test("短主机名不受截断影响，仍是完整主机名", () => {
  const pairs = normalizeModelPairs(
    [{ provider: "custom", model: "m", requests: 1 }],
    { customBaseUrls: new Map([["custom", "https://gw.example.com/v1"]]) },
  );
  assert.deepEqual(pairs, [["gw.example.com", "m", 1]]);
});
