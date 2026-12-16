/**
 * 任务档位的模型目录测试（DEC-120）。
 *
 * 验证 `readModelCatalog` 能从宿主 llm 服务读出全部 provider × model 及各自的
 * 思考强度，供「任务档位」页的模型组勾选列表使用。
 */

import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";

import { readModelCatalog, createModelCatalogReader, formatCatalogRoute } from "../lib/model-catalog.js";
import { createVocabularyStore } from "../lib/effort-vocabulary-store.js";

const LLM = {
  listProviders: () => [{ id: "p1", name: "Provider One" }, { id: "p2", name: "Provider Two" }],
  async listModels(provider) {
    if (provider === "p1") return [{ id: "m1", name: "Model 1" }, { id: "m2", name: "Model 2" }];
    if (provider === "p2") return [{ id: "mm", name: "Two M" }];
    throw new Error("boom");
  },
  async resolveModelInfo(provider, model) {
    if (provider === "p1" && model === "m1") return { reasoning: { efforts: [{ id: "high" }, { id: "max" }] } };
    if (provider === "p1" && model === "m2") return { reasoning: { efforts: [{ id: "low" }] } };
    if (provider === "p2" && model === "mm") return { reasoning: { efforts: [{ id: "xhigh" }, { id: "low" }, { id: "medium" }] } };
    return null;
  },
};

const makeCtx = (llm) => ({ get: (name) => (name === "llm" ? llm : undefined) });

test("readModelCatalog：列出宿主全部 provider 的模型与排序后的思考强度", async () => {
  const result = await readModelCatalog(makeCtx(LLM));
  assert.equal(result.available, true);
  assert.equal(result.providers.length, 2);
  assert.equal(result.models.length, 3);
  const m1 = result.models.find((m) => m.provider === "p1" && m.model === "m1");
  assert.equal(m1.route, "p1/m1");
  assert.equal(m1.name, "Model 1");
  assert.equal(m1.label, "Provider One · Model 1");
  assert.deepEqual(m1.efforts, ["high", "max"]);
  const m2 = result.models.find((m) => m.provider === "p1" && m.model === "m2");
  assert.deepEqual(m2.efforts, ["low"]);
  const mm = result.models.find((m) => m.provider === "p2" && m.model === "mm");
  assert.equal(mm.route, "p2/mm");
  assert.deepEqual(mm.efforts, ["low", "medium", "xhigh"]);
  assert.deepEqual(result.effortOrder, ["low", "medium", "high", "max", "xhigh"]);
});

test("readModelCatalog：没有 llm 服务或没有目录方法时 available=false、models 为空", async () => {
  for (const llm of [undefined, {}, { listProviders: () => [] }]) {
    const result = await readModelCatalog(makeCtx(llm));
    assert.equal(result.available, false);
    assert.deepEqual(result.models, []);
    assert.deepEqual(result.effortOrder, []);
  }
});

test("readModelCatalog：某个 provider 的 listModels 抛错或某模型 resolveModelInfo 抛错不拖垮整份目录", async () => {
  const flaky = {
    listProviders: () => [{ id: "p1" }, { id: "p2" }],
    async listModels(provider) {
      if (provider === "p1") return [{ id: "a" }, { id: "b" }];
      throw new Error("provider p2 unavailable");
    },
    async resolveModelInfo(provider, model) {
      if (model === "a") throw new Error("resolve failed");
      return { reasoning: { efforts: [{ id: "medium" }] } };
    },
  };
  const result = await readModelCatalog(makeCtx(flaky));
  assert.equal(result.available, true);
  assert.deepEqual(result.models.map((m) => m.route), ["p1/a", "p1/b"]);
  assert.deepEqual(result.models[0].efforts, []);
  assert.deepEqual(result.models[1].efforts, ["medium"]);
});

test("formatCatalogRoute：provider/model；模型 id 含 / 时保留", () => {
  assert.equal(formatCatalogRoute("openrouter", "openai/gpt-4o"), "openrouter/openai/gpt-4o");
});

test("createModelCatalogReader：TTL 内复用缓存、force 重新读、并发共享一次读取", async () => {
  let calls = 0;
  let clock = 1000;
  const llm = {
    listProviders: () => { calls += 1; return [{ id: "p" }]; },
    async listModels() { return [{ id: "m" }]; },
  };
  const reader = createModelCatalogReader(makeCtx(llm), { ttlMs: 500, now: () => clock });
  const [a, b] = await Promise.all([reader.get(), reader.get()]);
  assert.equal(calls, 1, "并发两次 get 应共享同一次读取");
  assert.equal(a, b);
  clock = 1200;
  await reader.get();
  assert.equal(calls, 1, "TTL 内不再读宿主");
  clock = 1600;
  await reader.get();
  assert.equal(calls, 2, "过 TTL 后重新读");
  await reader.get(true);
  assert.equal(calls, 3, "force 绕过缓存");
});

test("readModelCatalog：没有 llm 服务或没有目录方法时 available=false、models 为空", async () => {
  for (const llm of [undefined, {}, { listProviders: () => [] }]) {
    const result = await readModelCatalog(makeCtx(llm));
    assert.equal(result.available, false);
    assert.deepEqual(result.models, []);
  }
});

test("readModelCatalog：某个 provider 的 listModels 抛错或某模型 resolveModelInfo 抛错不拖垮整份目录", async () => {
  const flaky = {
    listProviders: () => [{ id: "p1" }, { id: "p2" }],
    async listModels(provider) {
      if (provider === "p1") return [{ id: "a" }, { id: "b" }];
      throw new Error("provider p2 unavailable");
    },
    async resolveModelInfo(provider, model) {
      if (model === "a") throw new Error("resolve failed");
      return { reasoning: { efforts: [{ id: "medium" }] } };
    },
  };
  const result = await readModelCatalog(makeCtx(flaky));
  assert.equal(result.available, true);
  assert.deepEqual(result.models.map((m) => m.route), ["p1/a", "p1/b"]);
  assert.deepEqual(result.models[0].efforts, []);
  assert.deepEqual(result.models[1].efforts, ["medium"]);
});

test("formatCatalogRoute：provider/model；模型 id 含 / 时保留", () => {
  assert.equal(formatCatalogRoute("openrouter", "openai/gpt-4o"), "openrouter/openai/gpt-4o");
});

test("createModelCatalogReader：TTL 内复用缓存、force 重新读、并发共享一次读取", async () => {
  let calls = 0;
  let clock = 1000;
  const llm = {
    listProviders: () => { calls += 1; return [{ id: "p" }]; },
    async listModels() { return [{ id: "m" }]; },
  };
  const reader = createModelCatalogReader(makeCtx(llm), { ttlMs: 500, now: () => clock });
  const [a, b] = await Promise.all([reader.get(), reader.get()]);
  assert.equal(calls, 1, "并发两次 get 应共享同一次读取");
  assert.equal(a, b);
  clock = 1200;
  await reader.get();
  assert.equal(calls, 1, "TTL 内不再读宿主");
  clock = 1600;
  await reader.get();
  assert.equal(calls, 2, "过 TTL 后重新读");
  await reader.get(true);
  assert.equal(calls, 3, "force 绕过缓存");
});

test("readModelCatalog：按可见性给每个模型打 hidden 标记（不影响目录本身）", async () => {
  const hidden = new Set(["p1/m2"]);
  const visibility = {
    isHidden: (provider, model) => hidden.has(`${provider}/${model}`) || hidden.has(provider),
  };
  const result = await readModelCatalog(makeCtx(LLM), { visibility });
  assert.deepEqual(result.models.map((m) => [m.route, m.hidden]), [
    ["p1/m1", false],
    ["p1/m2", true],
    ["p2/mm", false],
  ]);
  assert.equal(result.models.length, 3, "隐藏模型仍在目录里，只是被标记");
});

test("readModelCatalog：没有可见性读取器时默认按 flatmap 配置判断（缺失即全部可见）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-catalog-visibility-"));
  try {
    const previous = process.env.DSH_HOME;
    process.env.DSH_HOME = dir;
    const result = await readModelCatalog(makeCtx(LLM));
    assert.deepEqual(result.models.map((m) => m.hidden), [false, false, false]);
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


test("readModelCatalog：带出宿主声明的 defaultEffort 与强度状态（DEC-128）", async () => {
  const llm = {
    listProviders: () => [{ id: "p" }],
    async listModels() { return [{ id: "pub", name: "Pub" }, { id: "quiet", name: "Quiet" }]; },
    async resolveModelInfo(provider, model) {
      if (model === "pub") return { reasoning: { efforts: [{ id: "low" }, { id: "max" }], defaultEffort: "max" } };
      return {};
    },
    listConfigurableProviders: () => [],
  };
  const dir = mkdtempSync(join(tmpdir(), "dsh-catalog-effort-"));
  try {
    const vocabulary = createVocabularyStore({ dir });
    const result = await readModelCatalog(makeCtx(llm), { vocabulary });
    const pub = result.models.find((m) => m.model === "pub");
    const quiet = result.models.find((m) => m.model === "quiet");
    assert.equal(pub.defaultEffort, "max");
    assert.equal(pub.effortStatus, "published");
    assert.equal(quiet.defaultEffort, undefined);
    // quiet 无强度、provider 不可声明不可探测 → 不适用
    assert.equal(quiet.effortStatus, "inapplicable");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readModelCatalog：有词汇表正向证据时状态为 pending，探测完成但全被拒时为 none", async () => {
  const llm = {
    listProviders: () => [{ id: "p" }],
    async listModels() { return [{ id: "a" }, { id: "b" }, { id: "c" }]; },
    async resolveModelInfo() { return {}; },
    listConfigurableProviders: () => [{ provider: "p", settingsNs: "ns", defaultBaseURL: "https://x/v1", nativeAuth: { env: [] } }],
  };
  const dir = mkdtempSync(join(tmpdir(), "dsh-catalog-effort2-"));
  try {
    const vocabulary = createVocabularyStore({ dir, now: () => 5000 });
    vocabulary.record("p", "a", { effort: "max", grade: "confirmed", at: 5000 });
    vocabulary.recordProbeResult("p", "b", { probed: [{ effort: "max", grade: "rejected" }] });
    const result = await readModelCatalog(makeCtx(llm), { vocabulary });
    assert.equal(result.models.find((m) => m.model === "a").effortStatus, "pending");
    assert.equal(result.models.find((m) => m.model === "b").effortStatus, "none");
    // c 没探测过 → unprobed
    assert.equal(result.models.find((m) => m.model === "c").effortStatus, "unprobed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
