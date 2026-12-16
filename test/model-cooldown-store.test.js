/**
 * 额度耗尽冷却的**持久化**层测试。
 *
 * 这一层只有一条不可违反的承诺：**坏数据不能让功能变坏**。
 *
 *   - 文件缺失 / 损坏 / 字段畸形 → 按空表处理（fail-open），绝不让任务档位
 *     因为一个坏 JSON 整体失效；
 *   - 写入原子（tmp + rename），进程被杀不会留下半个文件；
 *   - 读盘顺手清理过期条目，文件不会无界增长；
 *   - 落盘内容过 maskSecrets，错误原文里的 key 不能进磁盘。
 *
 * 全部用注入的临时目录，零出网。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { COOLDOWN_MS } from "../lib/model-cooldown.js";
import {
  COOLDOWN_FILE_NAME,
  cooldownFilePath,
  createModelCooldownStore,
} from "../lib/model-cooldown-store.js";

const AT = 1_700_000_000_000;

function withDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "dsh-cooldown-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("cooldownFilePath：落在插件数据目录下的 model-cooldown.json", () => {
  const path = cooldownFilePath({ env: { DSH_HOME: "/tmp/fake-home" } });
  assert.equal(path, join("/tmp/fake-home", "plugins", "dsh-decision-engine", COOLDOWN_FILE_NAME));
});

test("空目录起步：没有文件时冷却表为空，不抛错", () => {
  withDir((dir) => {
    const store = createModelCooldownStore({ dir, now: () => AT });
    assert.deepEqual(store.all(), []);
    assert.equal(store.isCoolingDown("acme", "m1"), false);
    assert.equal(store.remaining("acme", "m1"), 0);
  });
});

test("record：命中后写入，isCoolingDown / remaining 立刻生效", () => {
  withDir((dir) => {
    const store = createModelCooldownStore({ dir, now: () => AT });
    const entry = store.record({ provider: "acme", model: "m1", failure: { status: 419, message: "insufficient balance" } });
    assert.equal(entry.until, AT + COOLDOWN_MS);
    assert.equal(store.isCoolingDown("acme", "m1"), true);
    assert.equal(store.remaining("acme", "m1"), COOLDOWN_MS);
    assert.equal(store.isCoolingDown("acme", "other"), false, "不得牵连同 provider 的其它模型");
    // 真的落盘了：重新构造一个实例（模拟进程重启）也能读到。
    const reopened = createModelCooldownStore({ dir, now: () => AT });
    assert.equal(reopened.isCoolingDown("acme", "m1"), true);
  });
});

test("record：24 小时内再次命中滚动续期，hits 累加", () => {
  withDir((dir) => {
    let now = AT;
    const store = createModelCooldownStore({ dir, now: () => now });
    store.record({ provider: "acme", model: "m1", failure: { status: 419 } });
    now = AT + 6 * 60 * 60 * 1000;
    const second = store.record({ provider: "acme", model: "m1", failure: { status: 419 } });
    assert.equal(second.hits, 2);
    assert.equal(second.until, now + COOLDOWN_MS);
  });
});

test("到期即恢复：过了 24 小时不再冷却，且读盘时清掉过期条目", () => {
  withDir((dir) => {
    let now = AT;
    const store = createModelCooldownStore({ dir, now: () => now });
    store.record({ provider: "acme", model: "m1", failure: { status: 419 } });
    now = AT + COOLDOWN_MS;
    assert.equal(store.isCoolingDown("acme", "m1"), false);
    assert.deepEqual(store.all(), [], "过期条目应从内存与文件中清掉");
    const reopened = createModelCooldownStore({ dir, now: () => now });
    assert.deepEqual(reopened.all(), []);
  });
});

test("clear：手动解除单条路由，返回是否真的删掉了", () => {
  withDir((dir) => {
    const store = createModelCooldownStore({ dir, now: () => AT });
    store.record({ provider: "acme", model: "m1", failure: { status: 419 } });
    store.record({ provider: "acme", model: "m2", failure: { status: 419 } });
    assert.equal(store.clear("acme", "m1"), true);
    assert.equal(store.isCoolingDown("acme", "m1"), false);
    assert.equal(store.isCoolingDown("acme", "m2"), true, "只解一条，不牵连其它");
    assert.equal(store.clear("acme", "m1"), false, "重复解除返回 false");
    const reopened = createModelCooldownStore({ dir, now: () => AT });
    assert.equal(reopened.isCoolingDown("acme", "m1"), false);
  });
});

test("clearAll：一次清空（界面上的「全部解除」）", () => {
  withDir((dir) => {
    const store = createModelCooldownStore({ dir, now: () => AT });
    store.record({ provider: "acme", model: "m1", failure: { status: 419 } });
    store.record({ provider: "acme", model: "m2", failure: { status: 419 } });
    assert.equal(store.clearAll(), 2);
    assert.deepEqual(store.all(), []);
  });
});

test("坏文件 fail-open：截断的 JSON / 非数组 / 空文件都按空表处理", () => {
  withDir((dir) => {
    const path = join(dir, COOLDOWN_FILE_NAME);
    for (const content of ['{"entries": [', "", "null", '{"entries": "nope"}', "not json at all"]) {
      writeFileSync(path, content);
      const store = createModelCooldownStore({ dir, now: () => AT });
      assert.deepEqual(store.all(), [], `坏内容应按空表处理：${JSON.stringify(content)}`);
      assert.equal(store.isCoolingDown("acme", "m1"), false);
      // 坏文件之后仍然可以正常写入（自愈，不是永久只读）。
      store.record({ provider: "acme", model: "m1", failure: { status: 419 } });
      assert.equal(store.isCoolingDown("acme", "m1"), true);
    }
  });
});

test("畸形条目被丢弃：缺 provider/model、until 非数字都不进冷却表", () => {
  withDir((dir) => {
    writeFileSync(
      join(dir, COOLDOWN_FILE_NAME),
      JSON.stringify({
        version: 1,
        entries: [
          { provider: "acme", model: "ok", at: AT, until: AT + COOLDOWN_MS, hits: 1 },
          { provider: "acme", until: AT + COOLDOWN_MS },
          { model: "no-provider", until: AT + COOLDOWN_MS },
          { provider: "acme", model: "bad-until", until: "soon" },
          "not-an-object",
        ],
      }),
    );
    const store = createModelCooldownStore({ dir, now: () => AT });
    assert.deepEqual(store.all().map((entry) => entry.model), ["ok"]);
  });
});

test("落盘内容过 maskSecrets：错误原文里的 key 不进磁盘", () => {
  withDir((dir) => {
    const store = createModelCooldownStore({ dir, now: () => AT });
    store.record({
      provider: "acme",
      model: "m1",
      failure: { status: 419, message: "insufficient balance for key sk-abcdefghijklmnopqrstuvwxyz" },
    });
    const raw = readFileSync(join(dir, COOLDOWN_FILE_NAME), "utf8");
    assert.equal(raw.includes("sk-abcdefghijklmnopqrstuvwxyz"), false, `磁盘上不得有明文 key：${raw}`);
    assert.ok(raw.includes("insufficient balance"), "其余诊断信息应保留");
  });
});

test("写入原子：目录里只留正式文件，不残留 tmp", () => {
  withDir((dir) => {
    const store = createModelCooldownStore({ dir, now: () => AT });
    store.record({ provider: "acme", model: "m1", failure: { status: 419 } });
    store.clear("acme", "m1");
    assert.ok(existsSync(join(dir, COOLDOWN_FILE_NAME)), "正式文件应存在（clear 后是空表，不是删文件）");
    const leftovers = readdirSync(dir).filter((name) => name.includes(".tmp-"));
    assert.deepEqual(leftovers, [], `rename 之后不得残留 tmp 文件：${leftovers.join(", ")}`);
  });
});

test("now 可注入：同一份数据在不同时钟下结论不同", () => {
  withDir((dir) => {
    const store = createModelCooldownStore({ dir, now: () => AT });
    store.record({ provider: "acme", model: "m1", failure: { status: 419 } });
    const later = createModelCooldownStore({ dir, now: () => AT + COOLDOWN_MS + 1 });
    assert.equal(later.isCoolingDown("acme", "m1"), false);
  });
});
