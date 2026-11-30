/**
 * 「使用免费模型」生效时，本地手动配置整块锁上（DEC-103）。
 *
 * 这一组防的是**误解**这一类问题：开着免费模型时，下半页仍是一整套可点的
 * provider / 模型 / API Key / 密钥位置控件，用户点一下、界面也接受，但那些值
 * 根本没被用于任何请求（真正打的是服务端下发的那条）。界面必须让「现在到底
 * 在用谁」只有一个答案。
 *
 * 三个状态都要各自成立：
 *
 *   - 免费模型**生效**（enabled + active）→ 整块禁用 + 变灰 + 一句说明；
 *   - 开关开着但**回落到本地**（enabled 但服务端不可用）→ 必须仍可编辑，
 *     因为此刻真正在用的是本地配置，锁上就等于让人没法修正在用的那一份；
 *   - 开关关着 → 与改动前逐字一致，不应出现任何锁定痕迹。
 *
 * 渲染走与 test/client-ui.test.js 同一套最小 react 桩。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// provider 清单用服务端真正下发的那一份：配置页按它解析字段映射。
import { providerCatalog } from "../lib/providers.js";

/** 每次加载都要拿到一份新的模块实例。 */
let loadSeq = 0;

/** 与 client-ui.test.js 一致的槽位表（改 useState 顺序时同步）。 */
const SLOTS = {
  status: 0,
  msg: 3,
  decisions: 11,
  stats: 13,
  statsError: 14,
  statsFilter: 15,
  tab: 16,
  statsMeta: 17,
  sectionOpen: 19,
};

/** 四个分组全展开。 */
const ALL_SECTIONS_OPEN = { connection: true, guard: true, record: true, model: true };

/** 锁定容器的类名（CSS 里的灰化规则挂在它上面）。 */
const LOCK_CLASS = "de-cfg__local--locked";
/** 锁定容器本身的类名。 */
const BLOCK_CLASS = "de-cfg__local";
/** 锁定时必须出现的那句说明（前缀，整句含标点可能随文案微调）。 */
const NOTICE = "使用免费模型时，下面的本地配置不生效";

/** 渲染一次配置页。 */
async function render(status) {
  const source = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
  loadSeq += 1;
  const dataUrl = `data:text/javascript;base64,${Buffer.from(
    `${source}\n// instance-${loadSeq}\n`,
    "utf8",
  ).toString("base64")}`;
  const slots = { [SLOTS.status]: status, [SLOTS.sectionOpen]: ALL_SECTIONS_OPEN };
  let stateIndex = 0;
  const reactStub = {
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children: children.flat(Infinity) };
    },
    useState(initial) {
      const index = stateIndex;
      stateIndex += 1;
      if (Object.hasOwn(slots, index)) return [slots[index], () => {}];
      return [typeof initial === "function" ? initial() : initial, () => {}];
    },
    useCallback(fn) {
      return fn;
    },
    useRef(value) {
      return { current: value };
    },
    useEffect() {},
    useLayoutEffect() {},
    useMemo(fn) {
      return fn();
    },
    useSyncExternalStore(_subscribe, _getSnapshot, getServerSnapshot) {
      return typeof getServerSnapshot === "function" ? getServerSnapshot() : null;
    },
  };
  let component;
  globalThis.window = {
    __ModuleLoader__: {
      load({ factory }) {
        const bundle = factory((name) => {
          if (name === "react") return reactStub;
          throw new Error(`unexpected require: ${name}`);
        });
        const registered = [];
        const ctx = {
          logger: { info() {}, warn() {} },
          locale: {
            register: () => () => {},
            getSnapshot: () => ({ active: "zh", locales: [], revision: 1 }),
            subscribe: () => () => {},
          },
          slots: {
            inject(_slot, callback) {
              callback();
              return () => {};
            },
            register(_meta, comp) {
              registered.push(comp);
              return () => {};
            },
          },
          effect(body) {
            const iterator = body();
            let step = iterator.next();
            while (!step.done) step = iterator.next(step.value);
            return () => {};
          },
        };
        bundle.apply(ctx);
        component = registered[0];
      },
    },
  };
  await import(dataUrl);
  assert.ok(typeof component === "function", "client bundle 未注册配置组件");
  const tree = component({ view: "config" });
  return { tree, text: collectText(tree).join("\n") };
}

function collectText(node, out = []) {
  if (node === null || node === undefined || node === false) return out;
  if (typeof node === "string" || typeof node === "number") {
    out.push(String(node));
    return out;
  }
  if (Array.isArray(node)) {
    for (const child of node) collectText(child, out);
    return out;
  }
  if (typeof node === "object") {
    const props = node.props ?? {};
    if (typeof props.value === "string") out.push(props.value);
    if (typeof props.placeholder === "string") out.push(props.placeholder);
    if (typeof props.title === "string") out.push(props.title);
    collectText(node.children, out);
  }
  return out;
}

function findNode(node, predicate) {
  if (node === null || node === undefined || node === false) return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findNode(child, predicate);
      if (hit !== null) return hit;
    }
    return null;
  }
  if (typeof node !== "object") return null;
  if (predicate(node)) return node;
  return findNode(node.children, predicate);
}

/** 找带某个 `data-field` 的行。 */
function rowOf(tree, field) {
  return findNode(tree, (node) => node.props?.["data-field"] === field);
}

/** 遍历子树收集满足条件的节点。 */
function collect(node, predicate, out = []) {
  if (node === null || node === undefined || node === false) return out;
  if (Array.isArray(node)) {
    for (const child of node) collect(child, predicate, out);
    return out;
  }
  if (typeof node !== "object") return out;
  if (predicate(node)) out.push(node);
  collect(node.children, predicate, out);
  return out;
}

const isControl = (node) => ["input", "select", "textarea", "button"].includes(node.type);

/** 本地配置那一整块（锁定与否都是同一个容器）。 */
function localBlock(tree) {
  return findNode(
    tree,
    (node) => typeof node.props?.className === "string" && node.props.className.split(/\s+/).includes(BLOCK_CLASS),
  );
}

/** 块里所有可交互控件。 */
function controlsIn(node) {
  return collect(node, isControl);
}

/** 一条通道摘要（与 lib/index.js 的 candidateSummary 同形）。 */
function channel(over = {}) {
  return {
    id: "primary",
    label: "",
    baseUrl: "https://fast.example.com/v1",
    model: "m-fast",
    endpointStyle: "systemone",
    keyHint: "…0001",
    tier: "trial",
    latencyMs: 120,
    chosen: false,
    fastest: true,
    source: "legacy",
    ...over,
  };
}

/**
 * 一份配置页状态。
 *
 * `free` 三态是这一组的主角：
 *   - "active"   开关开着且下发值可用（免费模型**就是**主模型）；
 *   - "fallback" 开关开着但服务端不可用（已回落到本地手动配置）；
 *   - "off"      开关关着。
 */
function statusWith(free, options = {}) {
  const enabled = free !== "off";
  const active = free === "active";
  const provider = options.provider ?? "systemone";
  const customProvider = {
    id: "custom",
    label: "公司网关",
    baseUrl: "https://gw.example.com/v1",
    endpointStyle: "auto",
    headers: "",
    apiKeyEnv: "",
    model: "gw-model",
    keyConfigured: true,
    keyHint: "…0003",
    valid: true,
    error: "",
  };
  return {
    enabled: true,
    mode: "shadow",
    provider,
    providerLabel: "systemone",
    providerValid: true,
    providerError: "",
    // 选中自定义条目时，catalog 末尾追加一条 userDefined 条目（DEC-101 的形状）。
    providerCatalog:
      provider === "custom"
        ? [
            ...providerCatalog(),
            {
              id: "custom",
              label: "公司网关",
              labelEn: "Company gateway",
              baseUrl: customProvider.baseUrl,
              endpointStyle: "auto",
              protocol: "systemone",
              capabilities: { thinkMode: true },
              supportsThinkMode: true,
              defaultModel: "",
              apiKeyEnv: "DECISION_ENGINE_CUSTOM_KEY",
              keyField: "",
              modelField: "",
              keyEnvField: "",
              requiresModel: false,
              models: [],
              modelCapabilities: {},
              knownModels: [],
              hint: "自定义决策服务：自建 llama.cpp / vLLM、企业网关或第三方中转",
              hintEn: "Custom decision service",
              customizable: true,
              userDefined: true,
            },
          ]
        : providerCatalog(),
    customProviders: provider === "custom" ? [customProvider] : [],
    baseUrl: active ? "https://fast.example.com/v1" : "https://api.typesafe.ai/v1/decisions",
    rawBaseUrl: "https://api.typesafe.ai/v1",
    customBaseUrl: "",
    customEndpointStyle: "auto",
    customModel: "",
    customHeaders: "",
    customApiKeyEnv: "",
    customKeyConfigured: false,
    rawModel: "",
    rawModels: {},
    model: active ? "m-fast" : "",
    thinkMode: "never",
    timeoutMs: 8000,
    keyConfigured: true,
    keyHint: "…0002",
    keyEnvName: "TYPESAFE_API_KEY",
    keyStorage: "credentials",
    keyStatus: {},
    stats: { requests: 0, cached: 0 },
    serverProvider: {
      enabled,
      active,
      endpoint: "https://cdn.zuos.us/dsh-market/decision-config-free.json",
      label: "服务端下发",
      status: active ? "ready" : enabled ? "error" : "idle",
      usable: active,
      error: active || !enabled ? "" : "网络不可达",
      keyHint: "…0002",
      baseUrl: active ? "https://fast.example.com/v1" : "",
      model: active ? "m-fast" : "",
      endpointStyle: "systemone",
      fetchedAt: active ? Date.UTC(2026, 10, 3, 6, 30) : 0,
      expiresAt: active ? Date.UTC(2026, 10, 3, 6, 40) : 0,
      expired: false,
      candidates: {
        chosenId: "",
        activeId: active ? "fast" : "",
        chosenMissing: false,
        chosen: false,
        probedAt: active ? Date.UTC(2026, 10, 3, 6, 30) : 0,
        probing: false,
        items: active
          ? [channel({ id: "fast" }), channel({ id: "slow", baseUrl: "https://slow.example.com/v1", latencyMs: 820, fastest: false })]
          : [],
      },
    },
  };
}

// ---------------------------------------------------------------- 免费模型生效

test("免费模型生效时：本地配置整块锁上，全部控件不可交互", async () => {
  const { tree } = await render(statusWith("active"));
  const block = localBlock(tree);
  assert.ok(block !== null, "找不到本地配置块（de-cfg__local）");
  assert.ok(
    block.props.className.split(/\s+/).includes(LOCK_CLASS),
    `块上没有锁定类：${block.props.className}`,
  );
  assert.equal(block.props["aria-disabled"], "true", "块应标记 aria-disabled=true");

  const controls = controlsIn(block);
  assert.ok(controls.length > 0, "本地配置块里应有控件");
  for (const control of controls) {
    assert.equal(
      control.props.disabled,
      true,
      `${control.type} 未被禁用（point-events 挡不住键盘，disabled 才能真拦住）`,
    );
  }
});

test("免费模型生效时：说明里讲清「本地配置不生效、怎么改」", async () => {
  const { tree, text } = await render(statusWith("active"));
  assert.ok(text.includes(NOTICE), `缺少锁定说明：\n${text.slice(0, 900)}`);
  // 必须给出解除路径，否则用户会以为这是 bug。
  assert.ok(/关掉上面的开关/.test(text), "说明里应指出关掉开关即可编辑");
});

test("免费模型生效时：provider / 模型 / API Key / 密钥位置 / 测试端点 都在锁定块内", async () => {
  const { tree } = await render(statusWith("active"));
  const block = localBlock(tree);
  for (const field of ["provider", "model", "key", "keyStorage", "testEndpoint", "endpoint"]) {
    const row = findNode(block, (node) => node.props?.["data-field"] === field);
    assert.ok(row !== null, `${field} 这一行不在锁定块里（用户仍能点它）`);
  }
});

test("免费模型生效时：免费模型自己的控件保持可用（锁只针对本地配置）", async () => {
  const { tree } = await render(statusWith("active"));
  const toggleRow = rowOf(tree, "serverProvider");
  assert.ok(toggleRow !== null, "找不到「使用免费模型」这一行");
  for (const control of controlsIn(toggleRow)) {
    assert.notEqual(control.props.disabled, true, "总开关自己不能被锁");
  }
  // 兜底开关也是免费模型的一部分，不该被锁。
  const backupRow = rowOf(tree, "backupModel");
  assert.ok(backupRow !== null, "找不到「免费模型兜底」这一行");
  for (const control of controlsIn(backupRow)) {
    assert.notEqual(control.props.disabled, true, "免费模型兜底不该被锁");
  }
  // 通道按钮同样可用。
  const channelRow = rowOf(tree, "freeModelCandidate");
  assert.ok(channelRow !== null, "免费模型生效时通道行应出现");
  for (const control of controlsIn(channelRow)) {
    assert.notEqual(control.props.disabled, true, "通道选择不该被锁");
  }
});

test("守卫行为分组不受影响：锁定块只含连接方式里的本地配置", async () => {
  const { tree } = await render(statusWith("active"));
  const block = localBlock(tree);
  assert.equal(
    findNode(block, (node) => node.props?.["data-field"] === "enabled"),
    null,
    "「启用守卫」不在连接方式里，不该被锁",
  );
  const guardRow = rowOf(tree, "enabled");
  assert.ok(guardRow !== null, "找不到「启用守卫」这一行");
  for (const control of controlsIn(guardRow)) {
    assert.notEqual(control.props.disabled, true, "守卫开关与用哪个模型无关，不该被锁");
  }
});

test("免费模型生效时：自定义 provider 编辑区的输入框也一起锁上", async () => {
  // DEC-101 之后，自定义 provider 的字段仍然属于本地配置（地址、key、模型、
  // 请求头全在用户那边）。它和内置预设一样不进任何请求，所以也得锁。
  const { tree } = await render(statusWith("active", { provider: "custom" }));
  const block = localBlock(tree);
  assert.ok(block !== null, "找不到本地配置块");
  assert.ok(
    block.props.className.split(/\s+/).includes(LOCK_CLASS),
    `块上没有锁定类：${block.props.className}`,
  );
  for (const field of ["custom-custom-label", "custom-custom-url", "custom-custom-model"]) {
    const row = findNode(block, (node) => node.props?.["data-field"] === field);
    assert.ok(row !== null, `${field} 这一行不在锁定块里`);
    for (const control of controlsIn(row)) {
      assert.equal(control.props.disabled, true, `${field} 的 ${control.type} 未被禁用`);
    }
  }
});

// ---------------------------------------------------------------- 回落 / 关闭

test("开关开着但服务端不可用（已回落到本地）：不锁，仍可编辑", async () => {
  const { tree, text } = await render(statusWith("fallback"));
  const block = localBlock(tree);
  assert.ok(block !== null, "找不到本地配置块");
  assert.equal(
    block.props.className.split(/\s+/).includes(LOCK_CLASS),
    false,
    "回落时真正在用的是本地配置，锁上等于让人没法修正在用的那一份",
  );
  assert.equal(block.props["aria-disabled"], undefined, "回落时不该标记 aria-disabled");
  for (const control of controlsIn(block)) {
    assert.notEqual(control.props.disabled, true, "回落时本地配置必须可编辑");
  }
  assert.equal(text.includes(NOTICE), false, `回落时不该出现锁定说明：\n${text.slice(0, 900)}`);
  // 「已回落到本地手动配置」这句必须还在：它就是「为什么这里能点」的答案。
  assert.ok(/已回落到本地手动配置/.test(text), "缺少回落说明");
});

test("关闭「使用免费模型」时：本地配置与改动前一致（可编辑、无锁定痕迹）", async () => {
  const { tree, text } = await render(statusWith("off"));
  const block = localBlock(tree);
  assert.ok(block !== null, "找不到本地配置块");
  assert.equal(block.props.className.split(/\s+/).includes(LOCK_CLASS), false, "关着时不该锁");
  for (const control of controlsIn(block)) {
    assert.notEqual(control.props.disabled, true, "关着时本地配置必须可编辑");
  }
  assert.equal(text.includes(NOTICE), false, "关着时不该出现锁定说明");
  // custom 区的控件也必须在块里（换 provider 后它们才是主角）。
  assert.ok(findNode(block, (node) => node.props?.["data-field"] === "provider") !== null);
});
