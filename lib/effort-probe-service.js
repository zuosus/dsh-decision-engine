/**
 * 思考强度探测编排（DEC-128）。
 *
 * 把三层拼成用户可触发的两个动作，并守住全部安全边界：
 *
 *   probe(provider, model)   哨兵优先的最小探测 → 证据落盘。只在用户点按钮时
 *                            调用；published 路由直接跳过（宿主已公布，扩张探测
 *                            只会白花额度）；不可探测的路由标 inapplicable。
 *   declare(provider, model) 把「已确认」的词表提案回流到声明层：
 *                            `settings.mutate(settingsNs, ops, expectedRevision)`
 *                            在 pi-ai 路由的 `providers.<id>.modelOverrides.<model>
 *                            .reasoningEfforts` 下逐档 set。写前先 `describe()`
 *                            拿 revision 做 CAS；冲突**原样报错、绝不重试**——
 *                            重试意味着拿旧证据覆盖别人（可能是用户手改的）新值。
 *
 * ## 为什么回写走 settings.mutate 而不是直接改 cordis.patch.yml
 *
 * 宿主规定 patch 文件的所有者是用户/安装器，插件不写它；而 `settings.mutate` 是
 * 宿主提供给「配置面」的同一条落盘路径（自带 schema 校验与 revision）。写成功
 * 后适配器重新解析目录，`resolveModelInfo` 就会公布这些强度——任务档位的按档
 * 推导（DEC-121）随即自然生效，推导层一行都不用改。
 *
 * ## 网络边界
 *
 * `fetchImpl` 必须注入；缺省时 probe 直接抛错，绝不回落到 `globalThis.fetch`
 * （测试禁网硬约束）。探测请求是合成 prompt + `max_tokens: 1`，不带任何会话内容。
 *
 * @module dsh-decision-engine/effort-probe-service
 */

import { classifyProviderCapabilities, classifyRouteCapabilities, probeRoute } from "./effort-probe.js";
import { pendingEffortsOf } from "./effort-vocabulary.js";

/** 探测候选档位：宿主认得的拼写，从弱到强（off 在部分上游写作 none）。 */
export const PROBE_LADDER = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** 单条路由一次探测的调用上限（1 次哨兵 + 7 档 + 1 冗余）。 */
export const DEFAULT_PROBE_MAX_CALLS = 9;

/** 从 llm 服务取「可配置 provider」条目（假 ctx 缺方法时返回 undefined）。 */
async function configurableEntry(ctx, provider) {
  const llm = ctx?.get?.("llm");
  if (typeof llm?.listConfigurableProviders !== "function") return undefined;
  try {
    const list = llm.listConfigurableProviders() ?? [];
    return Array.isArray(list) ? list.find((item) => item?.provider === provider) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 创建探测编排服务。
 * @param deps - `{ ctx, store, fetchImpl?, logger?, now? }`。
 * @returns `{ probe, plan, declare }`。
 */
export function createEffortProbeService(deps) {
  const { ctx, store } = deps;
  const fetchImpl = deps.fetchImpl;
  const log = (message) => ctx?.logger?.warn?.(`dsh-decision-engine: ${message}`);

  /**
   * 探测一条路由并把证据写进存储。
   * @param provider - provider id。
   * @param model - 模型 id。
   * @param options - `{ maxCalls?, timeoutMs? }`。
   * @returns `{ skipped }`（published / inapplicable / no-base-url）或
   *   `{ enumFromError?, grades, calls }`。
   */
  async function probe(provider, model, options = {}) {
    const caps = await classifyRouteCapabilities(ctx, provider, model);
    if (caps.published) return { skipped: "published" };
    if (!caps.probeable) return { skipped: "inapplicable" };
    const baseURL = caps.baseURL;
    if (typeof baseURL !== "string" || baseURL.length === 0) return { skipped: "no-base-url" };

    let apiKey;
    if (typeof caps.credentialEnv === "string" && caps.credentialEnv.length > 0) {
      const credentials = ctx?.get?.("credentials");
      if (typeof credentials?.resolve === "function") {
        try {
          const resolved = await credentials.resolve(caps.credentialEnv);
          apiKey = typeof resolved?.value === "string" ? resolved.value : undefined;
        } catch (error) {
          log(`探测取凭据失败 ${provider}/${model}: ${error?.message ?? error}`);
        }
      }
      if (apiKey === undefined) return { skipped: "no-credential" };
    }

    const result = await probeRoute({
      fetchImpl,
      baseURL,
      apiKey,
      model,
      effortIds: PROBE_LADDER,
      sentinel: true,
      maxCalls: Number.isFinite(options.maxCalls) && options.maxCalls > 0
        ? Math.floor(options.maxCalls)
        : DEFAULT_PROBE_MAX_CALLS,
      timeoutMs: options.timeoutMs,
    });
    store.recordProbeResult(provider, model, result);
    const grades = {};
    for (const item of result.probed) grades[item.effort] = item.grade;
    return {
      ...(result.enumFromError !== undefined ? { enumFromError: result.enumFromError } : {}),
      grades,
      calls: result.calls,
    };
  }

  /**
   * 生成回写提案（不落盘）。
   * @returns `{ ok, ns, provider, model, efforts, ops, revision }` 或 `{ ok: false, error }`。
   */
  async function plan(provider, model) {
    const entry = store?.get(provider, model);
    const efforts = pendingEffortsOf(entry);
    if (efforts.length === 0) return { ok: false, error: "no-evidence" };
    const caps = await classifyProviderCapabilities(ctx, provider);
    const entryInfo = await configurableEntry(ctx, provider);
    const ns = typeof entryInfo?.settingsNs === "string" && entryInfo.settingsNs.length > 0
      ? entryInfo.settingsNs
      : undefined;
    if (ns === undefined || !caps.declarable) return { ok: false, error: "not-declarable" };
    const settings = ctx?.get?.("settings");
    if (typeof settings?.mutate !== "function" || typeof settings?.describe !== "function") {
      return { ok: false, error: "no-settings-service" };
    }
    let revision;
    try {
      const descriptor = (settings.describe() ?? []).find((item) => item?.ns === ns);
      revision = Number.isFinite(descriptor?.revision) ? descriptor.revision : undefined;
    } catch (error) {
      return { ok: false, error: `describe: ${error?.message ?? error}` };
    }
    const ops = efforts.map((level) => ({
      op: "set",
      path: ["providers", provider, "modelOverrides", model, "reasoningEfforts", level],
      value: level,
    }));
    return { ok: true, ns, provider, model, efforts, ops, revision };
  }

  /**
   * 按提案写回声明层（CAS，冲突不重试）。
   * @returns `{ ok, efforts }` 或 `{ ok: false, error }`。
   */
  async function declare(provider, model) {
    const proposal = await plan(provider, model);
    if (proposal.ok !== true) return proposal;
    const settings = ctx.get("settings");
    try {
      await settings.mutate(proposal.ns, proposal.ops, proposal.revision);
    } catch (error) {
      // CAS 冲突或 schema 拒绝：原样报告，让用户决定——重试会用旧证据盖掉新值。
      return { ok: false, error: `${error?.message ?? error}` };
    }
    return { ok: true, efforts: proposal.efforts, ns: proposal.ns };
  }

  return { probe, plan, declare };
}
