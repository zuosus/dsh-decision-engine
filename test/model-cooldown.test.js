/**
 * 额度耗尽冷却的纯函数层测试。
 *
 * 覆盖三件事，每一件都对应一条会真出事的口径：
 *
 *   1. **判定**：419 / 402 / QUOTA 算额度耗尽；限流、鉴权、取消、5xx 一律不算。
 *      判宽了会把可用模型锁一整天，判窄了等于功能不存在。
 *   2. **窗口**：until = 最近一次命中 + 24h（滚动续期），不是「首次命中后满 24h」。
 *   3. **展示**：剩余时间要能变成一句人话，四舍五入不能把 10 分钟说成 0 小时。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  COOLDOWN_MS,
  classifyFailure,
  cooldownEntryOf,
  formatRemaining,
  isBalanceExhaustion,
  isCoolingDown,
  remainingMs,
  routeKey,
  pruneEntries,
} from "../lib/model-cooldown.js";

const failure = (over = {}) => ({ message: "boom", code: "UNKNOWN", ...over });

test("419 与 402：无论文案如何都判额度耗尽", () => {
  assert.equal(isBalanceExhaustion(failure({ status: 419, code: "HTTP_419" })), true);
  assert.equal(isBalanceExhaustion(failure({ status: 419 })), true);
  assert.equal(isBalanceExhaustion(failure({ status: 402, code: "HTTP_402" })), true);
  // 状态码优先：即使文案看不出余额，402/419 的语义就是「要钱」。
  assert.equal(isBalanceExhaustion(failure({ status: 419, message: "nope" })), true);
});

test("code 是 QUOTA / ACCOUNT_QUOTA 时判额度耗尽（OpenAI 的 429 走这条）", () => {
  assert.equal(isBalanceExhaustion(failure({ status: 429, code: "QUOTA" })), true);
  assert.equal(isBalanceExhaustion(failure({ status: 429, code: "ACCOUNT_QUOTA" })), true);
  assert.equal(isBalanceExhaustion(failure({ code: "QUOTA" })), true);
});

test("文案命中余额耗尽措辞时判额度耗尽（没有结构化 code 的兜底）", () => {
  for (const message of [
    "Error 419: insufficient balance",
    "insufficient_balance",
    "Insufficient Balance: top up your account",
    "insufficient quota",
    "you are out of credits",
    "credit balance exhausted",
    "account balance depleted",
  ]) {
    assert.equal(isBalanceExhaustion(failure({ message })), true, `应判额度耗尽：${message}`);
  }
});

test("限流、鉴权、取消、5xx、超时、网络错误一律不算额度耗尽", () => {
  assert.equal(isBalanceExhaustion(failure({ status: 429, code: "RATE_LIMIT", message: "rate limit exceeded" })), false);
  assert.equal(isBalanceExhaustion(failure({ status: 429, message: "Too many requests" })), false);
  assert.equal(isBalanceExhaustion(failure({ status: 401, code: "AUTH", message: "invalid api key" })), false);
  assert.equal(isBalanceExhaustion(failure({ status: 403, code: "AUTH" })), false);
  assert.equal(isBalanceExhaustion(failure({ code: "ABORTED", message: "aborted by user" })), false);
  assert.equal(isBalanceExhaustion(failure({ status: 500, code: "SERVER", message: "internal error" })), false);
  assert.equal(isBalanceExhaustion(failure({ status: 503 })), false);
  assert.equal(isBalanceExhaustion(failure({ code: "TIMEOUT" })), false);
  assert.equal(isBalanceExhaustion(failure({ code: "TRANSPORT", message: "fetch failed" })), false);
  assert.equal(isBalanceExhaustion(failure({ code: "EMPTY_RESPONSE" })), false);
});

test("否决项压过文案：限流措辞里带 balance 也不许锁 24 小时", () => {
  // 真实世界里网关会把两件事写进同一句；按文案就会把可用模型锁一整天。
  assert.equal(
    isBalanceExhaustion(failure({ status: 429, code: "RATE_LIMIT", message: "rate limit hit, check your balance" })),
    false,
  );
  assert.equal(
    isBalanceExhaustion(failure({ status: 401, code: "AUTH", message: "invalid key; insufficient balance not the issue" })),
    false,
  );
  assert.equal(isBalanceExhaustion(failure({ code: "ABORTED", message: "insufficient balance" })), false);
});

test("畸形输入不抛、一律判「不是额度耗尽」", () => {
  for (const bad of [undefined, null, 42, "insufficient balance", [], { status: "419" }]) {
    assert.equal(isBalanceExhaustion(bad), false, `应安全返回 false：${JSON.stringify(bad)}`);
  }
});

test("classifyFailure：给出可落盘的诊断字段，且只保留有用信息", () => {
  const out = classifyFailure({ status: 419, code: "HTTP_419", message: "insufficient balance" });
  assert.equal(out.balanceExhaustion, true);
  assert.equal(out.status, 419);
  assert.equal(out.code, "HTTP_419");
  assert.equal(out.message, "insufficient balance");

  const plain = classifyFailure({ message: "x".repeat(500) });
  assert.equal(plain.balanceExhaustion, false);
  assert.equal(plain.status, undefined);
  assert.ok(plain.message.length <= 200, `诊断文案应截断，实际 ${plain.message.length}`);
});

test("routeKey：provider 与 model 用 NUL 分隔，模型 id 里的 / 不会被拆错", () => {
  assert.equal(routeKey("openrouter", "openai/gpt-4o"), "openrouter\u0000openai/gpt-4o");
  assert.notEqual(routeKey("a", "b/c"), routeKey("a/b", "c"));
  assert.equal(routeKey("", "x"), "");
  assert.equal(routeKey("x", undefined), "");
});

test("cooldownEntryOf：until = 命中时间 + 24h，hits 从 1 起", () => {
  const at = 1_700_000_000_000;
  const entry = cooldownEntryOf({
    provider: "acme",
    model: "m1",
    at,
    failure: { status: 419, code: "HTTP_419", message: "insufficient balance" },
  });
  assert.equal(entry.provider, "acme");
  assert.equal(entry.model, "m1");
  assert.equal(entry.at, at);
  assert.equal(entry.until, at + COOLDOWN_MS);
  assert.equal(entry.hits, 1);
  assert.equal(entry.status, 419);
  assert.equal(entry.code, "HTTP_419");
});

test("cooldownEntryOf：24 小时内再次命中滚动续期，而不是沿用首次的 until", () => {
  const first = 1_700_000_000_000;
  const firstEntry = cooldownEntryOf({ provider: "acme", model: "m1", at: first, failure: { status: 419 } });
  const second = first + 6 * 60 * 60 * 1000;
  const secondEntry = cooldownEntryOf({
    provider: "acme",
    model: "m1",
    at: second,
    previous: firstEntry,
    failure: { status: 419 },
  });
  assert.equal(secondEntry.hits, 2);
  assert.equal(secondEntry.until, second + COOLDOWN_MS, "until 必须从最近一次命中重算");
  assert.ok(secondEntry.until > firstEntry.until);
});

test("isCoolingDown / remainingMs：到期即恢复，边界取严格大于", () => {
  const at = 1_700_000_000_000;
  const entry = cooldownEntryOf({ provider: "acme", model: "m1", at, failure: { status: 419 } });
  assert.equal(isCoolingDown(entry, at), true);
  assert.equal(isCoolingDown(entry, at + COOLDOWN_MS - 1), true);
  assert.equal(isCoolingDown(entry, at + COOLDOWN_MS), false, "满 24 小时即放行");
  assert.equal(isCoolingDown(entry, at + COOLDOWN_MS + 1), false);
  assert.equal(remainingMs(entry, at + COOLDOWN_MS), 0);
  assert.equal(remainingMs(entry, at + COOLDOWN_MS + 1000), 0, "过期不给负数");
  assert.equal(remainingMs(entry, at), COOLDOWN_MS);
  // 畸形输入：不冷却（宁可放行，也不因坏数据永远锁死一条路由）。
  for (const bad of [undefined, null, {}, { until: "soon" }]) {
    assert.equal(isCoolingDown(bad, at), false);
  }
});

test("pruneEntries：只留下未到期的，且不修改入参", () => {
  const at = 1_700_000_000_000;
  const live = cooldownEntryOf({ provider: "a", model: "live", at, failure: { status: 419 } });
  const dead = cooldownEntryOf({ provider: "a", model: "dead", at: at - COOLDOWN_MS - 1, failure: { status: 419 } });
  const input = [live, dead];
  const out = pruneEntries(input, at);
  assert.deepEqual(out.map((entry) => entry.model), ["live"]);
  assert.equal(input.length, 2, "不得修改入参");
});

test("formatRemaining：分钟级取整，不把 10 分钟说成 0 小时", () => {
  assert.equal(formatRemaining(COOLDOWN_MS), "24 小时");
  assert.equal(formatRemaining(10 * 60 * 1000), "10 分钟");
  assert.equal(formatRemaining(59 * 60 * 1000), "59 分钟");
  assert.equal(formatRemaining(60 * 60 * 1000), "1 小时");
  assert.equal(formatRemaining(90 * 60 * 1000), "1.5 小时");
  assert.equal(formatRemaining(0), "即将恢复");
  assert.equal(formatRemaining(-5), "即将恢复");
  assert.equal(formatRemaining(undefined), "即将恢复");
});
