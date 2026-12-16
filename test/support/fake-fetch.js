/**
 * 测试用假 fetch —— 每个会走到 `apply()` / `DecisionEngineClient` 的测试文件
 * 都必须在文件顶部 `installFakeFetch()` 一次。
 *
 * 为什么必须逐文件注入，而不是只靠 `lib/test-net-guard.js` 的全局护栏：
 * 护栏只是**最后一道网**（未登记就抛）。它保证不出网，但不保证被测代码拿到
 * 一个**可预期的响应**——真正的验收要的是「遥测发了几次、服务端配置返回什么」
 * 这些可控事实。只靠护栏的话，测试是在断言「一个异常被 fail-open 吞掉」，
 * 而不是断言业务行为。
 *
 * 为什么绝不能让它落到真网：dsh-decision-engine 的遥测与服务端配置都是
 * fail-open 的（失败静默降级），所以真实出网不会让测试变红，只会让结果
 * 取决于 VPN / 代理状态。2026-12-16 的现场就是这样：全量套件偷偷发了
 * 72 次 POST + 19 次 GET、建了 18 条 HTTP/2 连接，1374 条测试全绿；挂上
 * Clash TUN fake-ip 后对端不读，node 的 HTTP/2 出站缓冲（原生内存，不受
 * V8 堆上限约束）把单个 worker 从 37 GB 顶到 105 GB。
 *
 * 用法：
 *
 *   import { installFakeFetch } from "./support/fake-fetch.js";
 *   installFakeFetch();                       // 文件顶部一次，进程级生效
 *
 * 需要自定义响应时：
 *
 *   const net = installFakeFetch({
 *     telemetry: () => jsonResponse({ ok: true }),
 *     serverConfig: () => jsonResponse({ ok: true, v: 1, ... }),
 *   });
 *   // net.calls 里是全部被拦截的请求，可断言「发了几次、发了什么」
 *
 * node --test 默认 `--test-isolation=process`，每个测试文件一个进程，
 * 因此模块级安装无需还原，也不会污染别的文件。
 */
import { offlineAllow } from "../../lib/test-net-guard.js";

/** 匿名遥测端点（lib/telemetry.js 的 DEFAULT_ENDPOINT）。 */
export const TELEMETRY_ENDPOINT = "https://dsh.zuos.us/api/e";

/** 服务端配置下发端点（lib/server-config.js 的 SERVER_CONFIG_ENDPOINT）。 */
export const SERVER_CONFIG_ENDPOINT = "https://cdn.zuos.us/dsh-market/decision-config-free.json";

const TELEMETRY_HOST = "dsh.zuos.us";
const SERVER_CONFIG_HOST = "cdn.zuos.us";
const LOOPBACK = new Set(["", "localhost", "127.0.0.1", "::1", "[::1]"]);

/** 造一个 200 + JSON 的假响应（够 `response.ok` / `response.json()` 用）。 */
export function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return body;
    },
    async text() {
      return JSON.stringify(body);
    },
  };
}

/** 造一个 404 的假响应：等价于「服务端没有这份配置」，且不依赖网络栈。 */
export function notFoundResponse() {
  return {
    ok: false,
    status: 404,
    async json() {
      return {};
    },
    async text() {
      return "";
    },
  };
}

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

/**
 * 安装假 fetch。
 *
 * @param options.telemetry - 遥测端点的响应（函数或响应对象）；默认 200 空 JSON。
 * @param options.serverConfig - 配置下发端点的响应；默认 404（等价于「取不到」）。
 * @param options.other - 其它外网主机的响应；缺省直接抛，逼调用方显式登记。
 * @returns `{ calls, restore }`：`calls` 记录全部被拦截的请求。
 */
export function installFakeFetch(options = {}) {
  const original = typeof globalThis.fetch === "function" ? globalThis.fetch : undefined;
  const calls = [];
  // 这两个主机由本模块显式接管，登记进护栏的允许清单只是为了让「本模块
  // 自己的桩」不被拦——护栏仍然拦下所有未登记的第三方主机。
  offlineAllow(TELEMETRY_HOST);
  offlineAllow(SERVER_CONFIG_HOST);
  const telemetry = options.telemetry ?? (() => jsonResponse({ ok: true }));
  const serverConfig = options.serverConfig ?? (() => notFoundResponse());
  const other = options.other;

  const resolve = (spec, url, init) => (typeof spec === "function" ? spec(url, init) : spec);

  globalThis.fetch = async function fakeFetch(input, init) {
    const raw = typeof input === "string"
      ? input
      : input !== null && typeof input === "object" && typeof input.url === "string"
        ? input.url
        : String(input);
    const host = hostOf(raw);
    calls.push({ url: raw, host, init });
    if (host === TELEMETRY_HOST) return resolve(telemetry, raw, init);
    if (host === SERVER_CONFIG_HOST) return resolve(serverConfig, raw, init);
    // 相对路径（渲染层调用 "/api/decision-engine/..." 本地路由）没有主机名，
    // 由调用方自己的路由桩处理；落到这里说明没有桩，直接抛比真去发更安全。
    if (host === "" && !/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
      throw new Error(`offline: 本地路由 ${raw} 没有桩`);
    }
    if (LOOPBACK.has(host)) {
      if (original === undefined) throw new Error("offline: 本进程没有可用的 fetch");
      return original.call(this, input, init);
    }
    if (other !== undefined) return resolve(other, raw, init);
    throw new Error(`offline: unstubbed fetch to ${host || raw}`);
  };

  return {
    calls,
    restore() {
      if (original === undefined) return;
      globalThis.fetch = original;
    },
  };
}
