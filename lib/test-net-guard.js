/**
 * 测试进程禁网护栏：只在 `node --test`（含 `--import` 预载钩子）里生效。
 *
 * 为什么需要它：dsh-decision-engine 的匿名遥测与服务端配置都是 fail-open 的，
 * 失败被静默吞掉。测试里若没有注入假 fetch，就会真的去连 dsh.zuos.us /
 * cdn.zuos.us——全量套件实测 72 次 POST + 19 次 GET、18 条 HTTP/2 连接，
 * 却仍然 1374/1374 全绿。
 *
 * 为什么危险：挂 Clash TUN fake-ip 后，连接握完手对端不读，node 把数据复制
 * 进 HTTP/2 session 级出站缓冲（原生内存，绕过 V8 堆上限）。2026-12-16 实测
 * 单个 node --test worker 从 37GB 涨到 105GB，主线程 100% 卡在
 * Http2Session::SendPendingData → CopyDataIntoOutgoing → memmove。
 *
 * 做法：测试进程里把 globalThis.fetch 换成 fail-closed 护栏：
 *   - 本地回环（localhost / 127.0.0.1 / ::1）放行，本地桩服务器照常工作；
 *   - 外网地址直接抛 `offline: unstubbed fetch to <host>`；
 *   - 确实需要外网主机的测试显式 `offlineAllow(host)` 登记（返回固定假响应）。
 * 这样即便有人直接跑 `node --test test/`（不经 npm test），也不会出网。
 */

const LOOPBACK = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const GUARD_FLAG = "__dshDecisionEngineTestNetGuardInstalled";

function hostOf(input) {
  const raw = typeof input === "string"
    ? input
    : input !== null && typeof input === "object" && typeof input.url === "string"
      ? input.url
      : String(input);
  // 相对路径（渲染层里的 "/api/..." 本地路由）不可能离开本机，按本地处理：
  // 用占位 base 解析会得到 "placeholder.invalid" 这种假主机，把本地路由误判成出网。
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) return "";
  try {
    return new URL(raw).hostname.toLowerCase();
  } catch {
    return "";
  }
}

/** 当前进程是否是 node 测试进程。 */
export function isTestProcess() {
  return Boolean(process.env.NODE_TEST_CONTEXT)
    || process.argv.includes("--test")
    || process.execArgv.includes("--test");
}

/** 当前已登记的主机（只读快照，供自测断言用）。 */
export function offlineAllowedHosts() {
  const set = globalThis.__dshOfflineAllow;
  return set instanceof Set ? [...set].sort() : [];
}

/** 显式登记一个允许真实访问的外网主机（仅测试用；请配合固定假响应）。 */
export function offlineAllow(host) {
  const key = String(host ?? "").trim().toLowerCase();
  if (key.length === 0) return false;
  if (!(globalThis.__dshOfflineAllow instanceof Set)) globalThis.__dshOfflineAllow = new Set();
  globalThis.__dshOfflineAllow.add(key);
  return true;
}

/**
 * 安装护栏；非测试进程（force=false 时）什么都不做。
 * @returns {boolean} 本进程是否处于受保护状态。
 */
export function installTestNetGuard({ force = false } = {}) {
  if (!force && !isTestProcess()) return false;
  const g = globalThis;
  if (g[GUARD_FLAG] === true) return true;
  const originalFetch = g.fetch;
  if (typeof originalFetch !== "function") return false;
  g[GUARD_FLAG] = true;
  const allow = g.__dshOfflineAllow instanceof Set ? g.__dshOfflineAllow : new Set();
  g.__dshOfflineAllow = allow;
  g.offlineAllow = offlineAllow;
  g.fetch = async function guardedFetch(input, init) {
    const host = hostOf(input);
    if (LOOPBACK.has(host) || allow.has(host)) return originalFetch.call(this, input, init);
    throw new Error(`offline: unstubbed fetch to ${host || String(input)}`);
  };
  return true;
}

// 作为模块被业务代码首行 import 时自动判断；测试预载钩子会 force 安装。
installTestNetGuard();
