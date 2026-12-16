/**
 * 禁网护栏自身的验收测试（DEC-131）。
 *
 * 防的是「护栏被人悄悄摘掉」：`lib/index.js` 顶部那行 import、以及各测试文件
 * 顶部的 `installFakeFetch()`，都只是普通代码，删掉之后**全量套件照样全绿**
 * ——因为 fail-open 的遥测/配置失败本来就不影响断言。2026-12-16 就是这样：
 * 18 条 HTTP/2 连接、72 次 POST 真发出去了，1377 条测试一条都没红。
 *
 * 所以这里不测业务，只测「闸门还在」：
 *   1. 测试进程里 globalThis.fetch 已被护栏接管；
 *   2. 未登记的外网主机直接抛 offline 错，而不是静默降级；
 *   3. 本地回环放行（否则所有起本地桩的测试都会被误伤）；
 *   4. 显式 offlineAllow 之后放行。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { installTestNetGuard, isTestProcess, offlineAllow, offlineAllowedHosts } from "../lib/test-net-guard.js";

test("测试进程识别：node --test 下必须为真（否则护栏不会安装）", () => {
  assert.equal(isTestProcess(), true, "node --test 下 isTestProcess() 必须为 true");
});

test("护栏已安装：globalThis.fetch 是被接管过的", () => {
  // 重复安装是幂等的，这里再调一次确保断言针对的是当前这个 fetch。
  assert.equal(installTestNetGuard({ force: true }), true, "测试进程里安装必须成功");
  assert.equal(globalThis.fetch.name, "guardedFetch", "globalThis.fetch 应已被护栏接管");
});

test("未登记的外网主机直接抛错，绝不静默降级", async () => {
  await assert.rejects(
    () => fetch("https://dsh.zuos.us/api/e", { method: "POST", body: "{}" }),
    /offline: unstubbed fetch to dsh\.zuos\.us/,
    "遥测端点未登记时必须抛 offline 错",
  );
  await assert.rejects(
    () => fetch("https://cdn.zuos.us/dsh-market/decision-config-free.json"),
    /offline: unstubbed fetch to cdn\.zuos\.us/,
    "配置下发端点未登记时必须抛 offline 错",
  );
});

test("本地回环放行：本地桩服务器不受影响", async () => {
  // 放行意味着会真的去连；连不上得到的错误必须是连接错误，而不是 offline 错。
  await assert.rejects(
    () => fetch("http://127.0.0.1:1/never-listening"),
    (err) => {
      assert.doesNotMatch(String(err?.message ?? err), /offline: unstubbed/, "回环不应被禁网护栏拦下");
      return true;
    },
  );
});

test("显式 offlineAllow 之后放行，且登记不区分大小写", () => {
  // 只断言「登记生效」这一件事，不真的去连：登记后的放行与否由 allowedHosts 快照
  // 直接可读，比发一次真实请求更稳（也不会因为这台机器通不通外网而变红）。
  assert.equal(offlineAllow("Example.COM"), true, "登记应成功");
  assert.ok(offlineAllowedHosts().includes("example.com"), "登记后应出现在允许清单里（大小写归一）");
  assert.equal(offlineAllow(""), false, "空主机名应被拒绝");
  assert.equal(offlineAllow(undefined), false, "缺参应被拒绝");
});
