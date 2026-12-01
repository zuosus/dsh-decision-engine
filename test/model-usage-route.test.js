/**
 * 匿名统计里「自定义 provider 记 baseUrl 主机名」的**端到端**验收（DEC-109）。
 *
 * `test/model-usage.test.js` 测的是清洗层的纯函数；这里测的是接线——
 * `lib/index.js` 是否真的把当前配置里的自定义条目传了进去。这两件事必须
 * 分开验：纯函数全绿而调用点没传参，是最容易漏的一种「改了等于没改」，
 * 界面上完全看不出来，只有抓到上报体才发现 provider 仍是 `custom`。
 *
 * 做法与 `test/backup-model-route.test.js` 一致：DSH_HOME 指到临时目录、
 * 用最小假 ctx 走真实 `apply()`，再把 `globalThis.fetch` 换成一个只记录
 * 上报体的桩——**不发任何真实请求**。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { apply } from "../lib/index.js";

/** 上报端点（与 telemetry.js 的 DEFAULT_ENDPOINT 同源，这里只按后缀匹配）。 */
const isTelemetry = (url) => String(url).includes("/api/e");

/**
 * 造一个隔离环境并跑一次 `apply()`。
 *
 * @param options.config - `config.yml` 的内容。
 * @param options.stats - 要预置进 `stats.jsonl` 的行数组。
 * @returns `{ captured, cleanup }`：captured 是抓到的上报体数组。
 */
function setup(options = {}) {
  const home = mkdtempSync(join(tmpdir(), "dsh-mu-route-"));
  process.env.DSH_HOME = home;
  const dir = join(home, "plugins", "dsh-decision-engine");
  mkdirSync(dir, { recursive: true });

  // 统计记录写「昨天中午」：startTelemetry 只统计上一完整自然日，
  // 写今天会被区间筛掉，测出来永远是空明细。
  const when = new Date();
  when.setDate(when.getDate() - 1);
  when.setHours(12, 0, 0, 0);
  const rows = (options.stats ?? []).map((row) => ({ ts: when.toISOString(), ...row }));
  if (rows.length > 0) {
    writeFileSync(join(dir, "stats.jsonl"), rows.map((r) => `${JSON.stringify(r)}\n`).join(""));
  }
  if (options.config !== undefined) {
    writeFileSync(join(dir, "config.yml"), options.config, { encoding: "utf8", mode: 0o600 });
  }

  const captured = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (isTelemetry(url)) {
      try {
        captured.push(JSON.parse(init.body));
      } catch {
        /* 桩只关心能解析的上报体 */
      }
      return { ok: true, status: 202, async json() { return { ok: true }; } };
    }
    // 其它请求（服务端下发、兜底）一律当不存在：本用例不测它们，
    // 也不允许它们真的出网。
    return {
      ok: false,
      status: 404,
      async json() { return {}; },
      async text() { return ""; },
    };
  };

  const routes = {};
  const connection = { fetch: { register(entry) { routes[entry.path] = entry; } } };
  const ctx = {
    logger: { info() {}, warn() {}, debug() {} },
    on() {},
    get(name) { return name === "connection" ? connection : undefined; },
    inject(_names, fn) { fn(); },
    plugin() {},
    effect() {},
  };
  apply(ctx, {});

  return {
    captured,
    cleanup() {
      globalThis.fetch = originalFetch;
      rmSync(home, { recursive: true, force: true });
    },
  };
}

/** 等上报落定（startTelemetry 被 void 掉，得给它一点时间）。 */
async function settle(captured, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (captured.length === 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return captured[0];
}

const statsRow = (provider) => ({
  provider,
  model: "local-model",
  point: "authorize",
  mode: "observe",
  action: "allow",
  detail: "",
  inputTokens: 100,
  outputTokens: 10,
  durationMs: 50,
});

test("上报体的 provider 是自定义条目的 baseUrl 主机名，不是字面量 custom", async () => {
  const env = setup({
    config: [
      "telemetryLevel: daily",
      `customProviders: '${JSON.stringify([
        {
          id: "custom",
          label: "公司网关",
          baseUrl: "https://gw.example.com/v1",
          endpointStyle: "auto",
          headers: "",
          apiKeyEnv: "GW_KEY",
          model: "local-model",
        },
      ])}'`,
      "provider: custom",
      "",
    ].join("\n"),
    stats: [statsRow("custom")],
  });
  try {
    const payload = await settle(env.captured);
    assert.ok(payload, "应当发出一次上报");
    assert.deepEqual(payload.pm, [["gw.example.com", "local-model", 1]]);
  } finally {
    env.cleanup();
  }
});

test("老的单槽 custom 配置（没有 customProviders）同样记主机名", async () => {
  const env = setup({
    config: [
      "telemetryLevel: daily",
      "provider: custom",
      "customBaseUrl: https://legacy.example.com/v1",
      "customModel: local-model",
      "",
    ].join("\n"),
    stats: [statsRow("custom")],
  });
  try {
    const payload = await settle(env.captured);
    assert.ok(payload, "应当发出一次上报");
    // 迁移条目是内存里合成的（id = custom），映射里同样要有它。
    assert.deepEqual(payload.pm, [["legacy.example.com", "local-model", 1]]);
  } finally {
    env.cleanup();
  }
});

test("没有自定义条目时，内置 provider 的 id 原样上报", async () => {
  const env = setup({
    config: ["telemetryLevel: daily", "provider: systemone", ""].join("\n"),
    stats: [statsRow("systemone")],
  });
  try {
    const payload = await settle(env.captured);
    assert.ok(payload, "应当发出一次上报");
    assert.deepEqual(payload.pm, [["systemone", "local-model", 1]]);
  } finally {
    env.cleanup();
  }
});

test("自定义条目地址非法时退回 id，上报仍然发出", async () => {
  const env = setup({
    config: [
      "telemetryLevel: daily",
      `customProviders: '${JSON.stringify([
        { id: "bad", label: "坏地址", baseUrl: "not a url", endpointStyle: "auto", headers: "", apiKeyEnv: "BAD_KEY", model: "" },
      ])}'`,
      "provider: systemone",
      "",
    ].join("\n"),
    stats: [statsRow("bad")],
  });
  try {
    const payload = await settle(env.captured);
    assert.ok(payload, "坏地址不该让上报整条消失");
    assert.deepEqual(payload.pm, [["bad", "local-model", 1]]);
  } finally {
    env.cleanup();
  }
});
