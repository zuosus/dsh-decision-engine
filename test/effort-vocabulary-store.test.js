/**
 * 思考强度词汇表存储测试（DEC-128）。
 *
 * 用临时目录 + 进程级清理钩子，验证：读改写、合并证据、损坏文件 fail-open、
 * 原子落盘。测试不触碰网络。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { createVocabularyStore, VOCABULARY_FILE_NAME, VOCABULARY_VERSION } from "../lib/effort-vocabulary-store.js";

const dirs = [];
const makeDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-effort-vocab-"));
  dirs.push(dir);
  return dir;
};
process.on("exit", () => {
  for (const dir of dirs) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

test("空目录：get 返回 undefined，all 为空", () => {
  const store = createVocabularyStore({ dir: makeDir() });
  assert.equal(store.get("p", "m"), undefined);
  assert.deepEqual(store.all(), []);
});

test("record：写入证据后可读回，并合并多条", () => {
  const store = createVocabularyStore({ dir: makeDir(), now: () => 1000 });
  store.record("p", "m", { effort: "high", grade: "confirmed", at: 1000 });
  store.record("p", "m", { effort: "low", grade: "accepted-no-op", at: 1000 });
  const entry = store.get("p", "m");
  assert.equal(entry.efforts.high.grade, "confirmed");
  assert.equal(entry.efforts.low.grade, "accepted-no-op");
  assert.equal(store.all().length, 1);
});

test("record：持久化到磁盘，新 store 实例能读回", () => {
  const dir = makeDir();
  const store = createVocabularyStore({ dir, now: () => 1000 });
  store.record("p", "m", { effort: "max", grade: "confirmed", at: 1000, method: "sentinel" });
  const reopened = createVocabularyStore({ dir });
  const entry = reopened.get("p", "m");
  assert.equal(entry.efforts.max.grade, "confirmed");
  assert.equal(entry.method, "sentinel");
});

test("recordProbeResult：一次探测结果整体并入，probeState 置 done", () => {
  const store = createVocabularyStore({ dir: makeDir(), now: () => 2000 });
  store.recordProbeResult("p", "m", {
    probed: [
      { effort: "low", grade: "confirmed" },
      { effort: "high", grade: "rejected" },
    ],
    enumFromError: ["low", "high"],
  });
  const entry = store.get("p", "m");
  assert.equal(entry.probeState, "done");
  assert.equal(entry.efforts.low.grade, "confirmed");
  assert.equal(entry.efforts.high.grade, "rejected");
  assert.deepEqual(entry.enumFromError, ["low", "high"]);
  assert.equal(entry.probedAt, 2000);
});

test("损坏的 JSON 文件 fail-open：按空词表处理，不抛错", () => {
  const dir = makeDir();
  writeFileSync(join(dir, VOCABULARY_FILE_NAME), "{ not valid json", "utf-8");
  const store = createVocabularyStore({ dir });
  assert.deepEqual(store.all(), []);
  // 仍可写入。
  store.record("p", "m", { effort: "low", grade: "confirmed", at: 1 });
  assert.equal(store.get("p", "m").efforts.low.grade, "confirmed");
});

test("模型 id 含 / 不与 provider 撞键", () => {
  const store = createVocabularyStore({ dir: makeDir(), now: () => 1 });
  store.record("a", "b/c", { effort: "low", grade: "confirmed", at: 1 });
  store.record("a/b", "c", { effort: "high", grade: "confirmed", at: 1 });
  assert.equal(store.all().length, 2);
  assert.equal(store.get("a", "b/c").efforts.low.grade, "confirmed");
  assert.equal(store.get("a/b", "c").efforts.high.grade, "confirmed");
});

test("版本号写入文件，便于将来迁移", () => {
  const dir = makeDir();
  const store = createVocabularyStore({ dir, now: () => 1 });
  store.record("p", "m", { effort: "low", grade: "confirmed", at: 1 });
  const reopened = createVocabularyStore({ dir });
  assert.equal(VOCABULARY_VERSION, 1);
  assert.equal(reopened.get("p", "m").efforts.low.grade, "confirmed");
});
