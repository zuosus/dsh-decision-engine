/**
 * 「启动时就把免费配置取回来」的接线测试（DEC-113）。
 *
 * DEC-075 给「免费模型兜底」写了三个预取触发点：启动、热路径、进配置页。
 * 其中**启动那一次一直没接上**——`prefetchBackupConfig()` 只在 `classify()`
 * 与 `GET /status` 里被调用。于是「装了插件、开着兜底、又一直没打开过设置页」
 * 的用户，在主模型第一次报错时会看到「免费模型配置尚未获取」，而那正是兜底
 * 最该有用的时刻。
 *
 * 这一组钉住的就是那条缺失的接线，以及它的四条边界：
 *
 *   1. **开着兜底、不开免费模型 → 启动就取一次**（需求本身）；
 *   2. **两个开关都关 → 零请求**（默认行为不许变）；
 *   3. **免费模型已当主模型 → 零请求**（互斥：兜底此时无意义）；
 *   4. **取失败不重试风暴**（失败重试下限仍在，启动不该变成循环）。
 *
 * 另加一条时序断言：**`apply()` 不等网络**——取配置是旁路，插件启动不能被
 * 一个卡住的下发端点拖住。
 *
 * 做法与 test/backup-model-route.test.js 一致：`DSH_HOME` 指到临时目录，
 * 用最小假 ctx 走真实 `apply()`，下发端点用桩，不打网络。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { apply } from "../lib/index.js";
import { SERVER_CONFIG_ENDPOINT } from "../lib/server-config.js";

const FREE_ORIGIN = "https://free.example.com";

/**
 * 本文件造出来的临时目录：进程退出时（含断言失败导致的非零退出）兜底删除。
 *
 * 单测里的 `restore()` 已经删过一次，这里只是「万一没走到 finally」的保险——
 * 漏删会在用户机器上留下 `dsh-backup-startup-*` 目录。
 */
const tempDirs = new Set();
process.on("exit", () => {
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 退出路径上不再抛 */
    }
  }
});

/** 一份「兜底开着、免费模型没开」的配置。 */
const BACKUP_ONLY = [
  "enabled: true",
  "provider: custom",
  "customBaseUrl: https://local.example.com/v1",
  "customEndpointStyle: decisions",
  "customApiKey: sk-local-test-key-0123456789",
  "customModel: local-model",
  "serverProvider: false",
  "backupModel: true",
  "",
].join("\n");

/** 下发端点的成功响应。 */
function configResponse() {
  return {
    ok: true,
    status: 200,
    async json() {
      return {
        ok: true,
        v: 1,
        baseUrl: `${FREE_ORIGIN}/v1`,
        model: "Kev-4B",
        endpointStyle: "systemone",
        key: "sk-STARTUP-CANARY-0123456789abcdef",
        ttlSeconds: 600,
      };
    },
    async text() {
      return "";
    },
  };
}

/** 其它端点（遥测 / 决策）的成功响应：本组不关心内容，只要求不炸。 */
function okJson() {
  return {
    ok: true,
    status: 200,
    async json() {
      return { answers: {}, model: "stub" };
    },
    async text() {
      return "{}";
    },
  };
}

/** 造一套隔离环境并跑真实 `apply()`。`apply()` 返回后立即把控制权交回来。 */
function setup(options = {}) {
  const home = mkdtempSync(join(tmpdir(), "dsh-backup-startup-"));
  tempDirs.add(home);
  process.env.DSH_HOME = home;

  if (options.seedConfig !== undefined) {
    const dir = join(home, "plugins", "dsh-decision-engine");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "config.yml"), options.seedConfig, { encoding: "utf8", mode: 0o600 });
  }

  /** 打到下发端点的请求（只记地址，不记 init——本组不看请求头）。 */
  const serverCalls = [];
  const originalFetch = globalThis.fetch;

  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target === SERVER_CONFIG_ENDPOINT) {
      serverCalls.push(target);
      return options.responder === undefined ? configResponse() : options.responder(target);
    }
    return okJson();
  };

  const routes = {};
  const connection = {
    fetch: {
      register(entry) {
        routes[entry.path] = entry;
      },
    },
  };
  const ctx = {
    logger: { info() {}, warn() {}, debug() {} },
    on() {},
    get(name) {
      return name === "connection" ? connection : undefined;
    },
    inject(_names, fn) {
      fn();
    },
    plugin() {},
    effect() {},
  };

  apply(ctx, {});

  return {
    home,
    routes,
    serverCalls,
    restore() {
      globalThis.fetch = originalFetch;
      rmSync(home, { recursive: true, force: true });
      // **刻意不从 tempDirs 里摘掉**：插件启动链上的异步写盘（遥测 / 统计）
      // 可能在本函数返回之后才落，把目录又建回来——`apply()` 不等网络，
      // 也就没有「所有异步都结束了」这个时刻可等。留一份登记，让退出钩子
      // 再删一次（rmSync 幂等），失败退出同样覆盖。
    },
  };
}

/** 轮询等待某个条件成立（启动预取是异步旁路，没有可 await 的句柄）。 */
async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return predicate();
}

// ------------------------------------------------- 1. 需求本身：启动就取

test("开着兜底、不开免费模型：插件启动后自动取一次免费配置（不等打开配置页）", async () => {
  // 这是 DEC-075 写下的第一个触发点，也是此前唯一没接上的那个。
  const env = setup({ seedConfig: BACKUP_ONLY });
  try {
    // 时序：apply() 已经返回，而下发请求还没发生——启动路径不等网络。
    assert.equal(env.serverCalls.length, 0, "apply() 不该在启动路径上同步等网络");

    const arrived = await waitFor(() => env.serverCalls.length > 0);
    assert.equal(arrived, true, "启动后应自动请求一次下发端点，实际一次都没有");
    assert.equal(env.serverCalls.length, 1, "只该取一次（并发去重 + 启动只喊一发）");
  } finally {
    env.restore();
  }
});

// ------------------------------------------------- 2. 默认行为不变

test("两个开关都关：启动时零请求（默认行为逐字不变）", async () => {
  const env = setup({
    seedConfig: [
      "enabled: true",
      "provider: custom",
      "customBaseUrl: https://local.example.com/v1",
      "customEndpointStyle: decisions",
      "customApiKey: sk-local-test-key-0123456789",
      "customModel: local-model",
      "serverProvider: false",
      "",
    ].join("\n"),
  });
  try {
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(env.serverCalls.length, 0, "兜底没开时启动不该有任何下发请求");
  } finally {
    env.restore();
  }
});

// ------------------------------------------------- 3. 互斥闸仍然成立

test("免费模型已当主模型（两个都开）：启动时零请求", async () => {
  // 与 /status 那一处同一套闸：免费模型已是主模型时兜底不生效，
  // 启动也没必要为它取一份配置。
  const env = setup({ seedConfig: "enabled: true\nserverProvider: true\nbackupModel: true\n" });
  try {
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(env.serverCalls.length, 0, "免费模型当主模型时，兜底的启动预取不该发请求");
  } finally {
    env.restore();
  }
});

// ------------------------------------------------- 4. 失败不变成重试风暴

test("启动预取失败只试一次：30 秒重试下限仍然管用", async () => {
  const env = setup({
    seedConfig: BACKUP_ONLY,
    responder: () => ({
      ok: false,
      status: 503,
      async json() {
        return { error: "cdn down" };
      },
      async text() {
        return "cdn down";
      },
    }),
  });
  try {
    assert.equal(await waitFor(() => env.serverCalls.length > 0), true, "启动应至少试一次");
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(env.serverCalls.length, 1, "失败后不该立刻重试（启动不能变成循环）");
  } finally {
    env.restore();
  }
});
