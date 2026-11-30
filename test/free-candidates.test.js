/**
 * 多份免费模型配置的归一与排序（lib/free-candidates.js）。
 *
 * 这一层是纯函数，失败模式全是**静默的**：
 *
 *   - 归一漏掉某一项 → 用户少看到一条通道，而界面上没有任何报错；
 *   - 去重写错 → 同一份配置出现两次，两个按钮打的是同一个地址；
 *   - 排序把「没测过」当成「最快」→ 默认选中一个从没连通过的通道。
 *
 * 三者都不会抛错，只能靠断言把住。这里不发任何网络请求。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  LEGACY_CANDIDATE_ID,
  MAX_CANDIDATES,
  candidateSummary,
  normalizeCandidates,
  pickCandidate,
  rankCandidates,
  tierRank,
} from "../lib/free-candidates.js";

/** 一份已经过 parseServerConfig 校验的顶层值（= 老格式的全部内容）。 */
const LEGACY = {
  baseUrl: "https://a.example.com/v1",
  model: "Kev-4B",
  endpointStyle: "systemone",
  key: "sk-legacy-0001",
};

/** 造一条数组项。 */
function entry(over = {}) {
  return {
    baseUrl: "https://b.example.com/v1",
    model: "Kev-4B",
    endpointStyle: "systemone",
    key: "sk-second-0002",
    ...over,
  };
}

// ---------------------------------------------------------------- 归一

test("老载荷（没有 candidates 键）只得到一条候选，且就是顶层那一份", () => {
  const { candidates, skipped } = normalizeCandidates(LEGACY, undefined);
  assert.equal(candidates.length, 1);
  assert.equal(skipped, 0);
  const only = candidates[0];
  assert.equal(only.id, LEGACY_CANDIDATE_ID);
  assert.equal(only.baseUrl, LEGACY.baseUrl);
  assert.equal(only.model, LEGACY.model);
  assert.equal(only.endpointStyle, LEGACY.endpointStyle);
  assert.equal(only.key, LEGACY.key);
  assert.equal(only.source, "legacy");
});

test("数组里重复了顶层那一份时合并，不出现两个一样的按钮", () => {
  const { candidates } = normalizeCandidates(LEGACY, [
    { ...LEGACY, id: "primary", label: "主通道" },
    entry(),
  ]);
  assert.equal(candidates.length, 2, "顶层与数组首项是同一份，应合并成一条");
  assert.equal(candidates[0].id, "primary", "应采纳数组里给出的 id");
  assert.equal(candidates[0].label, "主通道");
  assert.equal(candidates[0].source, "legacy");
  assert.equal(candidates[1].baseUrl, "https://b.example.com/v1");
});

test("数组不含顶层那一份时，顶层排第一、其余依次追加", () => {
  const { candidates } = normalizeCandidates(LEGACY, [entry(), entry({ baseUrl: "https://c.example.com/v1" })]);
  assert.equal(candidates.length, 3);
  assert.equal(candidates[0].source, "legacy");
  assert.equal(candidates[1].baseUrl, "https://b.example.com/v1");
  assert.equal(candidates[2].baseUrl, "https://c.example.com/v1");
});

test("数组里的非法项被逐条跳过，不影响其余项", () => {
  const { candidates, skipped } = normalizeCandidates(LEGACY, [
    null,
    "not-an-object",
    entry({ key: "" }),
    entry({ key: "   " }),
    entry({ baseUrl: "ftp://x.example.com/v1" }),
    entry({ baseUrl: "no-scheme.example.com/v1" }),
    entry({ endpointStyle: "nope" }),
    entry({ baseUrl: "https://ok.example.com/v1" }),
  ]);
  // 只剩「顶层 + 最后那条合法的」。
  assert.equal(candidates.length, 2);
  assert.equal(skipped, 7);
  assert.equal(candidates[1].baseUrl, "https://ok.example.com/v1");
});

test("candidates 不是数组时按「没有」处理，不抛错", () => {
  for (const bad of [null, undefined, "x", 42, {}, true]) {
    const { candidates } = normalizeCandidates(LEGACY, bad);
    assert.equal(candidates.length, 1, `candidates=${String(bad)} 应只留顶层`);
  }
});

test("缺 id 时按 host+model 派生，且同一份配置每次派生出同一个 id", () => {
  const first = normalizeCandidates(LEGACY, [entry()]).candidates[1];
  const again = normalizeCandidates(LEGACY, [entry()]).candidates[1];
  assert.ok(first.id.length > 0, "派生 id 不能为空");
  assert.equal(first.id, again.id, "派生 id 必须稳定，否则用户的手动选择会失效");
  assert.match(first.id, /^[a-z0-9._-]+$/, `id 只应含可安全展示的字符：${first.id}`);
});

test("id 重复时加后缀去重，不丢任何一条", () => {
  const { candidates } = normalizeCandidates(LEGACY, [
    entry({ id: "dup", baseUrl: "https://b.example.com/v1" }),
    entry({ id: "dup", baseUrl: "https://c.example.com/v1" }),
  ]);
  const ids = candidates.map((item) => item.id);
  assert.equal(new Set(ids).size, ids.length, `id 应互不相同：${ids.join(",")}`);
  assert.equal(candidates.length, 3);
});

test("候选数量有上限，超出的截断而不是让界面无限长", () => {
  const many = Array.from({ length: MAX_CANDIDATES + 5 }, (_unused, index) =>
    entry({ id: `c${index}`, baseUrl: `https://c${index}.example.com/v1` }),
  );
  const { candidates } = normalizeCandidates(LEGACY, many);
  assert.equal(candidates.length, MAX_CANDIDATES);
});

// ---------------------------------------------------------------- 排序

test("tierRank：验证越深越靠前，失败垫底、未测过其次", () => {
  assert.ok(tierRank("trial") > tierRank("models"));
  assert.ok(tierRank("models") > tierRank("ping"));
  // 还没测过 ≠ 能连上：它排在 ping 之后。
  assert.ok(tierRank("ping") > tierRank("unknown"));
  // 但测过且失败必须排在最末：一条明确连不上的通道不能排在可能能用的前面。
  assert.ok(tierRank("unknown") > tierRank("failed"));
  assert.equal(tierRank(undefined), tierRank("unknown"));
  assert.equal(tierRank("failed"), 0);
});

test("没有任何探测结果时保持服务端给的顺序", () => {
  const { candidates } = normalizeCandidates(LEGACY, [
    entry({ id: "b", baseUrl: "https://b.example.com/v1" }),
    entry({ id: "c", baseUrl: "https://c.example.com/v1" }),
  ]);
  const ranked = rankCandidates(candidates, {});
  assert.deepEqual(ranked.map((item) => item.id), [LEGACY_CANDIDATE_ID, "b", "c"]);
  // 没测过就不能自称最快：否则默认会选中一条从没连通过的通道。
  assert.equal(ranked.some((item) => item.fastest === true), false);
});

test("按 tier 降序、同 tier 按延迟升序排序", () => {
  const { candidates } = normalizeCandidates(LEGACY, [
    entry({ id: "slow", baseUrl: "https://slow.example.com/v1" }),
    entry({ id: "fast", baseUrl: "https://fast.example.com/v1" }),
    entry({ id: "models-only", baseUrl: "https://m.example.com/v1" }),
  ]);
  const ranked = rankCandidates(candidates, {
    probes: {
      [LEGACY_CANDIDATE_ID]: { tier: "trial", latencyMs: 900 },
      slow: { tier: "trial", latencyMs: 1200 },
      fast: { tier: "trial", latencyMs: 300 },
      "models-only": { tier: "models", latencyMs: 50 },
    },
  });
  // 同 tier 按延迟升序：300 → 900（顶层）→ 1200；tier 更低的垫底。
  assert.deepEqual(ranked.map((item) => item.id), ["fast", LEGACY_CANDIDATE_ID, "slow", "models-only"]);
  assert.equal(ranked[0].fastest, true, "最快的那一条要被标出来");
  assert.equal(ranked.filter((item) => item.fastest === true).length, 1, "只能有一个「最快」");
});

test("tier 高的排前面，哪怕它更慢", () => {
  const { candidates } = normalizeCandidates(LEGACY, [entry({ id: "b", baseUrl: "https://b.example.com/v1" })]);
  const ranked = rankCandidates(candidates, {
    probes: {
      // 顶层只 ping 通但很快；b 真的答了一道题但慢。
      [LEGACY_CANDIDATE_ID]: { tier: "ping", latencyMs: 20 },
      b: { tier: "trial", latencyMs: 3000 },
    },
  });
  assert.equal(ranked[0].id, "b", "能真正作答的通道优先，延迟只在同档内比较");
});

test("用户手动选中的那条排第一并带 chosen 标记", () => {
  const { candidates } = normalizeCandidates(LEGACY, [entry({ id: "b", baseUrl: "https://b.example.com/v1" })]);
  const ranked = rankCandidates(candidates, {
    chosenId: "b",
    probes: { [LEGACY_CANDIDATE_ID]: { tier: "trial", latencyMs: 100 }, b: { tier: "trial", latencyMs: 900 } },
  });
  assert.equal(ranked[0].id, "b");
  assert.equal(ranked[0].chosen, true);
  assert.equal(ranked[0].fastest, false, "手动选的不是最快的，fastest 只标真正最快的那条");
  assert.equal(ranked[1].fastest, true);
});

test("手动选中的 id 已不在下发列表里：回落最快，并报 chosenMissing", () => {
  const { candidates } = normalizeCandidates(LEGACY, [entry({ id: "b", baseUrl: "https://b.example.com/v1" })]);
  const ranked = rankCandidates(candidates, { chosenId: "gone" });
  const picked = pickCandidate(ranked, "gone");
  assert.equal(picked.chosenMissing, true);
  assert.equal(picked.chosen, false);
  assert.equal(picked.candidate.id, LEGACY_CANDIDATE_ID);
});

test("pickCandidate：没选时就是排第一的那条（= 最快）", () => {
  const { candidates } = normalizeCandidates(LEGACY, [entry({ id: "b", baseUrl: "https://b.example.com/v1" })]);
  const ranked = rankCandidates(candidates, {
    probes: { [LEGACY_CANDIDATE_ID]: { tier: "trial", latencyMs: 800 }, b: { tier: "trial", latencyMs: 200 } },
  });
  const picked = pickCandidate(ranked, "");
  assert.equal(picked.candidate.id, "b");
  assert.equal(picked.chosen, false);
});

test("pickCandidate 对空列表不抛错", () => {
  const picked = pickCandidate([], "x");
  assert.equal(picked.candidate, undefined);
  assert.equal(picked.chosen, false);
});

// ------------------------------------------------------------ 对外摘要

test("candidateSummary 只给 key 末四位，绝不含明文", () => {
  const { candidates } = normalizeCandidates(LEGACY, []);
  const summary = candidateSummary(candidates[0]);
  assert.equal(summary.keyHint, "…0001");
  assert.equal(Object.hasOwn(summary, "key"), false, "摘要里不能带明文 key");
  assert.equal(JSON.stringify(summary).includes(LEGACY.key), false);
});
