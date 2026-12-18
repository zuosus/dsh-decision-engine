/**
 * 设置界面的渲染测试（不需要真实 react，也不起浏览器）。
 *
 * 客户端 bundle 的加载协议是 `window.__ModuleLoader__.load({ factory })`，
 * `factory` 里 `require("react")`。因此只要提供一个最小的 react 桩，就能在
 * 裸 Node 里直接调用组件函数，检查它渲染出的文案与字段。
 *
 * 防的是「provider 表单根本没渲染出来」这类纯逻辑错误（条件写反、字段名拼错、
 * 引用了不存在的变量）——语法检查抓不到，人肉打开界面才发现。
 *
 * 覆盖：
 *   - 状态未加载时的兜底渲染（不空白，且不自带服务商地址）
 *   - provider 下拉包含全部预设，默认 systemone
 *   - 选 custom 时出现必填字段与本地校验提示
 *   - 服务端拒绝的原因会显示在界面上
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// provider 清单与字段名的唯一真源在 providers.js（服务端下发给界面）。
// 测试直接引用它，避免「测试抄一份清单、漏了新预设也照样绿」。
import { PROVIDER_IDS, PROVIDER_PRESETS, providerCatalog } from "../lib/providers.js";

/**
 * 插件市场地址：与 lib/client.js 里的 MARKET_URL 保持一致。
 *
 * 这里抄一份是刻意的：断言要盯住「链接指向哪」，而不是「client.js 里
 * 有没有一个叫 MARKET_URL 的变量」——后者在常量被改名后依然会绿。
 */
const MARKET_URL = "https://dsh.zuos.us/";

/** 每次加载都要拿到一份新的模块实例，否则 factory 只会跑第一次。 */
let loadSeq = 0;

/**
 * 渲染插件信息页。
 *
 * @param status - 第 0 个 useState（status）要返回的值；null 表示「状态未加载」。
 * @param options.slots - `{ 槽位序号: 值 }`，覆盖对应 useState 的返回值。
 * @returns `{ text, controls, tree }`：全部文本、input/select 节点、渲染树。
 *
 * React 的 useState 只能按**调用顺序**注入，所以这里用槽位表注入。
 * 当前组件的 useState 顺序（改动这个顺序时同步改这里）：
 *
 *   0 status        1 keyInputs     2 busy       3 msg
 *   4 loading       5 draftState    6 providerDraftState
 *   7 storageDraft  8 providerError 9 models     10 modelsState
 *   11 decisions    12 pointsDraft  13 stats     14 statsError
 *   15 statsFilter  16 tab          17 statsMeta    18 saveState
 *   19 chartsReady  20 hiddenPoints 21 trendReadout 22 dangerConfirmOpen 23 slowCalls
 *   （sectionOpen 已移除；原本 19 之后的槽位依次前移一位）
 *
 * 槽位对错了的表现很具体：比如把统计结果注到 `tab` 上，配置页会照常渲染
 * 而统计页不出来——测试会失败，而不是静默通过。
 */
const SLOTS = {
  status: 0,
  msg: 3,
  decisions: 11,
  stats: 13,
  statsError: 14,
  statsFilter: 15,
  tab: 16,
  statsMeta: 17,
};

/**
 * 一份决策点清单（服务端 /decisions 下发的形状）。
 *
 * 统计页的裁决分账表靠它显示决策点的**中文名**：没有它，
 * pointLabels 为空，界面会退回显示裸 id（authorize / retrieval）。
 */
/**
 * 人工审核比例的下发载荷（DEC-035）。
 *
 * 形状照抄 `lib/index.js` 的 `tolerancePayload()`：四档元数据由**服务端**下发，
 * 前端不抄一份，所以夹具也必须给全 label / summary / percentile——只给 id
 * 的话测试会通过，但界面上的标签会是裸 id，真机上就是「四个英文内部名」。
 */
const toleranceFixture = (over = {}) => ({
  level: "default",
  levels: ["autonomous", "relaxed", "default", "cautious"],
  presets: [
    { id: "autonomous", label: "自治", labelEn: "Autonomous", summary: "自治：从不询问用户，只有高风险调用会被直接拦下", summaryEn: "x", percentile: null },
    { id: "relaxed", label: "轻松", labelEn: "Relaxed", summary: "轻松：只有严重度排在最前的 1% 才询问用户", summaryEn: "x", percentile: 0.99 },
    { id: "default", label: "默认", labelEn: "Default", summary: "默认：按决策模型自己的判断提问（当前的默认行为）", summaryEn: "x", percentile: null },
    { id: "cautious", label: "谨慎", labelEn: "Cautious", summary: "谨慎：在默认判断之外，再把严重度靠前的 25% 也拿来询问", summaryEn: "x", percentile: 0.75 },
  ],
  calibration: {
    provider: "systemone",
    model: "test-model",
    samples: 0,
    ready: false,
    minSamples: 50,
    windowSize: 200,
    threshold: null,
    fallbackSeverity: null,
  },
  ...over,
});

const decisionsFixture = {
  points: [
    { id: "authorize", label: "工具授权", mode: "enforce", available: true, mounted: true },
    { id: "retrieval", label: "检索必要性", mode: "enforce", available: true, mounted: true },
  ],
  modes: ["off", "observe", "enforce"],
  cache: { size: 0, exactHits: 0, softHits: 0, stores: 0, hitRate: 0 },
  tolerance: toleranceFixture(),
};

async function render(status, options = {}) {
  const source = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
  // 加一段唯一注释再转 data URL：内容是变量 → 模块标识不同 → factory 会重新执行。
  loadSeq += 1;
  const unique = `\n// test-instance-${loadSeq}\n`;
  const dataUrl = `data:text/javascript;base64,${Buffer.from(source + unique, "utf8").toString("base64")}`;

  // 老用例里的 `provider: custom` + `customBaseUrl` 夹具翻译成新形态
  // （自定义 provider 列表，见 withCustomEntry 的说明）。
  const slots = { [SLOTS.status]: withCustomEntry(status), ...(options.slots ?? {}) };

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
    useEffect() {
      // SSR 语义：effect 不执行，正好避免真实网络请求。
    },
    /**
     * 交互版图表用到的 hook。
     *
     * 为什么必须补齐：microcharts 的交互入口（`/interactive`）用
     * `useLayoutEffect` 画十字线、`useMemo` 缓存几何、`useSyncExternalStore`
     * 订阅选中态。桩里缺任何一个，交互版图表就会在渲染时抛
     * ReferenceError——而桩只提供 `useState` 时，静态版一切正常，
     * 于是「交互坏了」这件事在测试里根本不会暴露。
     *
     * `useSyncExternalStore` 的语义是「订阅外部 store 并返回快照」；
     * 这里没有外部 store，返回第三参数（getServerSnapshot）即可——
     * 它正是 SSR/无订阅场景下的正确答案。
     */
    useLayoutEffect() {
      // 同 useEffect：SSR 语义，不执行。
    },
    useMemo(fn) {
      return fn();
    },
    useSyncExternalStore(_subscribe, _getSnapshot, getServerSnapshot) {
      return typeof getServerSnapshot === "function" ? getServerSnapshot() : null;
    },
  };

  let component;
  let i18n;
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
          // 宿主 locale 服务：**显式声明中文**。
          //
          // 这些用例断言的是中文文案，而语言不再写死——它跟随宿主。若不给出
          // 语言，`browserLang()` 会读 Node 的 navigator（en-US）→ 界面变英文，
          // 断言全部落空。中文界面在这里是「测试输入」，不是默认值。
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
            // generator 里 yield 的 disposer 在真实 cordis 里由框架管理。
            const iterator = body();
            let step = iterator.next();
            while (!step.done) step = iterator.next(step.value);
            return () => {};
          },
        };
        bundle.apply(ctx);
        component = registered[0];
        i18n = bundle.i18n;
      },
    },
  };

  await import(dataUrl);
  assert.ok(typeof component === "function", "client bundle 未注册配置组件");

  const tree = component({ view: "config" });
  return { tree, text: collectText(tree).join("\n"), controls: collectControls(tree), i18n };
}

/** 递归收集渲染树里的文本（含 value / placeholder 属性）。 */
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
    collectText(node.children, out);
  }
  return out;
}

/** 递归收集 input / select 节点。 */
function collectControls(node, out = []) {
  if (node === null || node === undefined || node === false) return out;
  if (Array.isArray(node)) {
    for (const child of node) collectControls(child, out);
    return out;
  }
  if (typeof node !== "object") return out;
  if (node.type === "input" || node.type === "select") out.push(node);
  collectControls(node.children, out);
  return out;
}

/** 渲染树里是否有文字恰好是 label 的按钮。 */
function hasButtonLabeled(node, label) {
  if (node === null || node === undefined || node === false) return false;
  if (Array.isArray(node)) return node.some((child) => hasButtonLabeled(child, label));
  if (typeof node !== "object") return false;
  if (node.type === "button") {
    // 按钮文案可能被包一层 `<span>`（DEC-090：tab 标题要能带一个跟在右边的
    // 图标，纯文本节点在 flex 容器里会被拆行），所以按**整个按钮的文本**比对，
    // 而不是只看直接子节点。
    if (collectText(node).join("").includes(label)) return true;
  }
  return (node.children ?? []).some((child) => hasButtonLabeled(child, label));
}

/** 一份带三个预设的服务端状态（模拟已加载）。 */
function stateWith(over) {
  return {
    enabled: true,
    mode: "shadow",
    provider: "systemone",
    providerLabel: "systemone",
    providerValid: true,
    providerError: "",
    // provider 清单直接用服务端那张表（providers.js 的 providerCatalog()）：
    // 界面按它渲染，测试若另抄一份就测不出「清单漏了新预设」。
    providerCatalog: providerCatalog(),
    baseUrl: "https://api.typesafe.ai/v1/decisions",
    rawBaseUrl: "https://api.typesafe.ai/v1",
    customBaseUrl: "",
    customEndpointStyle: "auto",
    customModel: "",
    customHeaders: "",
    customApiKeyEnv: "",
    customKeyConfigured: false,
    model: "自动（服务端默认）",
    rawModel: "",
    rawSystemoneModel: "",
    // 服务端按「字段名」下发的模型原值（见 lib/providers.js 的 modelField）。
    // 这张表决定「模型框写回 config.yml 的哪一格」，新增预设时前端自动跟上。
    rawModels: {
      systemoneModel: "",
      siliconflowModel: "",
      siliconflowIntlModel: "",
      customModel: "",
    },
    thinkMode: "never",
    timeoutMs: 8000,
    keyConfigured: true,
    keyHint: "…abcd",
    keyEnvName: "TYPESAFE_API_KEY",
    keyStorage: "credentials",
    keyStatus: {
      systemone: {
        configured: false, hint: "", refName: "TYPESAFE_API_KEY", keyField: "systemoneApiKey",
        source: "none", sourceLabel: "未配置",
      },
      systemone: {
        configured: true, hint: "…abcd", refName: "TYPESAFE_API_KEY", keyField: "systemoneApiKey",
        source: "credentials", sourceLabel: "~/.dsh/.credentials.yaml 的 TYPESAFE_API_KEY",
      },
      siliconflow: {
        configured: false, hint: "", refName: "SILICONFLOW_API_KEY", keyField: "siliconflowApiKey",
        source: "none", sourceLabel: "未配置",
      },
      "siliconflow-intl": {
        configured: false, hint: "", refName: "SILICONFLOW_INTL_API_KEY", keyField: "siliconflowIntlApiKey",
        source: "none", sourceLabel: "未配置",
      },
      custom: {
        configured: false, hint: "", refName: "DECISION_ENGINE_CUSTOM_KEY", keyField: "customApiKey",
        source: "none", sourceLabel: "未配置",
      },
    },
    stats: { requests: 0, cached: 0 },
    // 服务端下发（DEC-030）的默认形态：关闭、尚未取过。字段名与
    // `/status` 的冻结契约一致（服务端由 lib/index.js 的 statusPayload 给出）。
    serverProvider: {
      enabled: false,
      active: false,
      endpoint: "https://cdn.zuos.us/dsh-market/decision-config-free.json",
      label: "服务端下发",
      status: "idle",
      usable: false,
      error: "",
      keyHint: "",
      baseUrl: "",
      model: "",
      endpointStyle: "auto",
      fetchedAt: 0,
      expiresAt: 0,
      expired: false,
    },
    ...over,
  };
}

/**
 * 兼容老用例的「单槽 custom」夹具（DEC-099）。
 *
 * 这些用例写于「只有一个 custom」的时代：靠 `provider: "custom"` +
 * `customBaseUrl` 模拟选中自定义服务。现在自定义 provider 是一份列表，
 * catalog 里不再有 `custom` 条目——因此这里在**构造夹具时**把它翻译成
 * 新形态：一条 `userDefined` 的 catalog 条目 + `customProviders` 回显。
 *
 * 注意这层翻译只在 `provider === "custom"` 时生效；新形态的用例可以直接
 * 传 `customProviders` 与带 `userDefined` 的 catalog 覆盖它。
 */
function withCustomEntry(view) {
  if (view?.provider !== "custom") return view;
  const catalog = Array.isArray(view.providerCatalog) ? [...view.providerCatalog] : [];
  const already = catalog.find((item) => item.id === "custom" && item.userDefined === true);
  if (already === undefined) {
    catalog.push({
      id: "custom",
      label: "custom",
      labelEn: "custom",
      baseUrl: view.customBaseUrl ?? "",
      endpointStyle: view.customEndpointStyle ?? "auto",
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
      hintEn: "Custom decision service: self-hosted llama.cpp / vLLM, corporate gateway, or relay",
      customizable: true,
      userDefined: true,
    });
  }
  const customProviders = Array.isArray(view.customProviders) && view.customProviders.length > 0
    ? view.customProviders
    : [{
        id: "custom",
        label: "custom",
        baseUrl: view.customBaseUrl ?? "",
        endpointStyle: view.customEndpointStyle ?? "auto",
        headers: view.customHeaders ?? "",
        apiKeyEnv: view.customApiKeyEnv ?? "",
        model: view.customModel ?? "",
        keyConfigured: view.customKeyConfigured === true,
        keyHint: "",
        valid: true,
        error: "",
      }];
  return { ...view, providerCatalog: catalog, customProviders };
}

// ---------------------------------------------------------------- 用例

test("状态未加载时也渲染出完整表单（不空白）", async () => {
  const { text, tree } = await render(null);
  for (const label of ["服务提供方", "生效端点", "启用守卫", "真正拦截", "模型", "API Key", "测试端点"]) {
    assert.ok(text.includes(label), `缺少「${label}」：\n${text.slice(0, 400)}`);
  }
  // 兜底状态不得自带服务商地址：地址只能来自服务端下发的预设
  assert.equal(text.includes("systemone.dev"), false, "兜底状态硬编码了服务商地址");
  // 自动保存：没有「保存」按钮，只有状态提示。
  assert.ok(text.includes("改动即保存"), "缺少自动保存的状态提示");
  assert.equal(hasButtonLabeled(tree, "保存"), false, "不该再有独立的「保存」按钮");
});

test("面板顶部有插件市场链接（入口放在最上面，不是附注）", async () => {
  // 顶栏链接用来宣传 DSH 插件市场：用户从这里可以发现、安装其它插件
  // （含本插件）。放在面板最顶上一行，切到统计页也一直在。
  //
  // 断言「在最上面」：埋到表单末尾等于没有（表单很长，没人会滚到底）。
  const { tree } = await render(stateWith({}));
  const link = findNode(tree, (node) => node.type === "a" && node.props.href === MARKET_URL);
  assert.ok(link !== null, "面板没有指向插件市场的链接");

  // 站外链接：新标签页打开，并断开 opener（否则目标页能反向操纵本页）。
  assert.equal(link.props.target, "_blank", "站外链接应在新标签页打开");
  assert.ok(link.props.rel.includes("noreferrer"), "rel 应含 noreferrer");
  assert.ok(link.props.rel.includes("noopener"), "rel 应含 noopener");
  // 链接文字本身要能说明它去哪，不能只有一个孤零零的箭头。
  assert.ok(
    collectText(link).join("").includes("插件市场"),
    `链接文字应说明去向，实际：${JSON.stringify(link.children)}`,
  );
});

test("链接排在 tab 栏上面（页面头部），不是塞进表单末尾", async () => {
  // 这条防的是「链接存在但埋到了底部」——有链接 ≠ 用户看得见。
  const { tree } = await render(stateWith({}));
  // react 桩会把 children 摊平（flat(Infinity)），根节点的 children 依次是：
  // [链接, tabBar, 配置页内容…]。
  const kids = tree.children.filter((child) => child !== null && child !== undefined && child !== false);
  const linkIndex = kids.findIndex(
    (child) => child.type === "a" && child.props.href === MARKET_URL,
  );
  assert.ok(linkIndex >= 0, "面板没有指向插件市场的链接");
  const tabIndex = kids.findIndex((child) => child.props.key === "tabs");
  assert.ok(tabIndex >= 0, "没找到 tab 栏");
  assert.ok(
    linkIndex < tabIndex,
    `链接应在 tab 栏上面，实际位置：链接 ${linkIndex}，tab ${tabIndex}`,
  );
});

test("切到统计 tab 时链接依然在（它是页面级入口，不属于某一页）", async () => {
  // 链接放在 tab 栏上面而不是配置页内部，就是为了让插件市场入口在整个面板
  // 里一直可见。若哪天把它挪回配置页内部，这条会红。
  const { tree } = await render(stateWith({}), {
    slots: { [SLOTS.tab]: "stats", [SLOTS.stats]: statsWith({}) },
  });
  const link = findNode(tree, (node) => node.type === "a" && node.props.href === MARKET_URL);
  assert.ok(link !== null, "统计页里找不到插件市场链接");
});

test("有改动时状态行说明自动保存，而不是等用户点按钮", async () => {
  // 这条防的是「改回旧版」：把保存按钮加回来、或把状态提示删掉，
  // 都会让用户重新面对「改了没存 / 存没存不知道」。
  const { text, tree } = await render(stateWith({}));
  assert.ok(text.includes("改动即保存"), `应提示自动保存，实际：\n${text.slice(0, 600)}`);
  assert.equal(hasButtonLabeled(tree, "保存"), false, "配置页不应有「保存」按钮");
  assert.ok(hasButtonLabeled(tree, "测试端点"), "「测试端点」按钮应保留");
});

// ------------------------------------------------- 改动即保存（不点按钮）

/** 找到第一个 `predicate` 为真的节点（含 children）。 */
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
  if (predicate(node) === true) return node;
  return findNode(node.children, predicate);
}

/**
 * 按**所在行的标题**取那一行的开关。
 *
 * 不能用「渲染树里第一个 toggle」定位：每加一个开关行，位置就会指到别人，
 * 而测试仍然会绿——它测的已经不是它名字里说的那个开关了（DEC-030 加
 * 「跟随服务端下发」（DEC-037 改名为「使用免费模型」）时就发生过：那条
 * 「拨一下开关就发出 PUT」实际拨的是新增的那个）。行结构固定为
 * `div > [标题/说明, 控件]`（见 client.js 的 row()），因此按标题找到行节点，
 * 再取行内的 button[aria-pressed] 即可。标题用**当前界面上的名字**。
 */
/** 按 config.yml 字段名定位一行里的开关（比按标题稳：不受同组其它开关干扰）。 */
function toggleOfField(node, field) {
  const row = findNode(node, (item) => item?.props?.["data-field"] === field);
  if (row === null) return undefined;
  return findNode(row.children, (item) => item.type === "button" && item.props["aria-pressed"] !== undefined);
}

function toggleOfRow(node, title) {
  const row = findNode(node, (item) => {
    const children = Array.isArray(item?.children) ? item.children : [];
    const head = children[0];
    const texts = head === undefined || head === null ? [] : collectText(head);
    return texts.includes(title);
  });
  if (row === null) return undefined;
  return findNode(row.children, (item) => item.type === "button" && item.props["aria-pressed"] !== undefined);
}

/**
 * 拦截 fetch：记录每次调用，并回一份「服务端原样接受」的响应。
 *
 * @returns `{ calls, restore }`：calls 是 `{ url, init }` 列表。
 */
function stubFetch() {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({ ok: true, enabled: true });
      },
    };
  };
  return {
    calls,
    restore() {
      globalThis.fetch = original;
    },
  };
}

test("拨一下开关就发出 PUT /config，不需要点保存", async () => {
  const { tree } = await render(stateWith({ enabled: false }));
  // 按**所在行的标题**定位，而不是「渲染树里第一个 toggle」——后者在新增
  // 开关行之后会静默指到别处，测试照样绿但已经名不副实。
  const toggleButton = toggleOfRow(tree, "启用守卫");
  assert.ok(toggleButton !== undefined && toggleButton !== null, "没有找到「启用守卫」开关按钮");
  assert.equal(toggleButton.props["aria-pressed"], false, "开关初始应为关闭");

  const stub = stubFetch();
  try {
    toggleButton.props.onClick();
    // 自动保存是异步的：给微任务一个回合。
    await new Promise((resolve) => setTimeout(resolve, 0));
  } finally {
    stub.restore();
  }

  assert.ok(stub.calls.length > 0, "改动后应自动发出请求（无需点保存按钮）");
  const configCall = stub.calls.find((item) => item.url.endsWith("/api/decision-engine/config"));
  assert.ok(configCall !== undefined, `应 PUT /config，实际请求：${stub.calls.map((c) => c.url).join(", ")}`);
  assert.equal(configCall.init.method, "PUT", "配置改动应走 PUT");
  const body = JSON.parse(configCall.init.body);
  assert.equal(body.enabled, true, `patch 应带上刚拨动的开关，实际：${configCall.init.body}`);
});

test("粘贴 API Key 后失焦即提交，且只带 key 那一格", async () => {
  const { tree } = await render(stateWith({ provider: "systemone" }));
  const keyInput = findNode(tree, (node) => node.type === "input" && node.props.type === "password");
  assert.ok(keyInput !== undefined && keyInput !== null, "没有找到 API Key 输入框");

  const stub = stubFetch();
  try {
    // 模拟粘贴 + 失焦：输入本身不落盘（半截 key 不能进凭据文件），失焦才提交。
    keyInput.props.onChange({ target: { value: "sk-test-1234567890" } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(stub.calls.length, 0, "仅输入（未失焦/回车）不该落盘");

    keyInput.props.onBlur();
    await new Promise((resolve) => setTimeout(resolve, 0));
  } finally {
    stub.restore();
  }

  const configCall = stub.calls.find((item) => item.url.endsWith("/api/decision-engine/config"));
  assert.ok(configCall !== undefined, "失焦后应自动提交密钥");
  const body = JSON.parse(configCall.init.body);
  assert.equal(body.systemoneApiKey, "sk-test-1234567890", `patch 应带上密钥，实际：${configCall.init.body}`);
  // 只写当前 provider 那一格：切 provider 不会把 A 的 key 存到 B 名下。
  assert.equal(Object.hasOwn(body, "siliconflowApiKey"), false, "不该写其它 provider 的 key 字段");
  assert.equal(Object.hasOwn(body, "customApiKey"), false, "不该写其它 provider 的 key 字段");
});

test("硅基流动：粘贴 key 写进它自己那一格（字段名来自服务端 providerCatalog）", async () => {
  const preset = PROVIDER_PRESETS.siliconflow;
  const { tree } = await render(
    stateWith({
      provider: "siliconflow",
      providerLabel: "硅基流动",
      baseUrl: "https://api.siliconflow.cn/v1/systemone",
    }),
  );
  const keyInput = findNode(tree, (node) => node.type === "input" && node.props.type === "password");
  assert.ok(keyInput !== undefined && keyInput !== null, "没有找到 API Key 输入框");

  const stub = stubFetch();
  try {
    keyInput.props.onChange({ target: { value: "sk-sf-1234567890" } });
    keyInput.props.onBlur();
    await new Promise((resolve) => setTimeout(resolve, 0));
  } finally {
    stub.restore();
  }

  const configCall = stub.calls.find((item) => item.url.endsWith("/api/decision-engine/config"));
  assert.ok(configCall !== undefined, "失焦后应自动提交密钥");
  const body = JSON.parse(configCall.init.body);
  assert.equal(
    body[preset.keyField],
    "sk-sf-1234567890",
    `key 应写进 ${preset.keyField}，实际：${configCall.init.body}`,
  );
  // 别家的格子一个都不许写：这是「切 provider 不串 key」的最低保证。
  for (const other of PROVIDER_IDS) {
    if (other === "siliconflow") continue;
    assert.equal(
      Object.hasOwn(body, PROVIDER_PRESETS[other].keyField),
      false,
      `不该写 ${other} 的 key 字段 ${PROVIDER_PRESETS[other].keyField}`,
    );
  }
});

test("硅基流动：改模型写进它自己那一格，且「留空」被说成预设默认", async () => {
  const preset = PROVIDER_PRESETS.siliconflow;
  const { text, tree } = await render(
    stateWith({
      provider: "siliconflow",
      providerLabel: "硅基流动",
      baseUrl: "https://api.siliconflow.cn/v1/systemone",
    }),
    { slots: { 9: [{ id: "Kev-4B" }, { id: "SemIf" }], 10: "ok" } },
  );
  // 该端点 model 必填（实测省略回 400），所以「留空」不能说成「服务端默认」。
  assert.ok(
    text.includes(`留空 = 用预设默认 ${preset.defaultModel}`),
    `模型栏应说明留空的含义，实际文案：\n${text.slice(0, 700)}`,
  );

  const grid = findNode(connectionRow(tree, "model"),
    (node) => (node.props?.className ?? "").split(/\s+/).includes("de-cfg__model-grid"));
  assert.ok(grid !== undefined, "模型行应有 de-cfg__model-grid");
  const semIf = findNode(grid, (node) => node.type === "button" && collectText(node).join("").includes("SemIf"));
  assert.ok(semIf !== undefined, "模型 grid 应包含候选 SemIf");
  // 默认高亮的是「自动」（当前值为空 = 走预设默认）。
  const selectedButtons = [];
  (function walk(node) {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) return node.forEach(walk);
    if (node.type === "button" && node.props?.["aria-pressed"] === true) selectedButtons.push(node);
    walk(node.children);
  })(grid);
  assert.equal(selectedButtons.length, 1, "当前值为空时应只有一个高亮项（自动/默认）");
  assert.ok(/默认|自动/.test(collectText(selectedButtons[0]).join("")),
    "当前值为空时自动/默认项应高亮");

  const stub = stubFetch();
  try {
    semIf.props.onClick();
    await new Promise((resolve) => setTimeout(resolve, 0));
  } finally {
    stub.restore();
  }

  const configCall = stub.calls.find((item) => item.url.endsWith("/api/decision-engine/config"));
  assert.ok(configCall !== undefined, "改模型应自动落盘");
  const body = JSON.parse(configCall.init.body);
  assert.equal(
    body[preset.modelField],
    "SemIf",
    `模型应写进 ${preset.modelField}，实际：${configCall.init.body}`,
  );
  // 只写当前 provider 的模型格：A 的模型名不能被写进 B 的格子。
  assert.equal(Object.hasOwn(body, "model"), false, "不该写遗留的模型字段");
  assert.equal(Object.hasOwn(body, "customModel"), false, "不该写 custom 的模型字段");
});

test("服务端没给 provider 字段映射时绝不猜格子：宁可延后也不写", async () => {
  // 模拟「status 还没回来」：catalog 为空 → 前端不知道模型与 key 该写哪一格。
  // 猜一个名字就会把一家的 key 存进另一家的格子——正是
  // 「填了 key 仍说没配 key」的来源。
  const { tree } = await render(
    stateWith({ provider: "siliconflow", providerCatalog: [] }),
  );
  const keyInput = findNode(tree, (node) => node.type === "input" && node.props.type === "password");

  const stub = stubFetch();
  try {
    keyInput.props.onChange({ target: { value: "sk-test-1234567890" } });
    keyInput.props.onBlur();
    await new Promise((resolve) => setTimeout(resolve, 0));
  } finally {
    stub.restore();
  }

  const configCall = stub.calls.find((item) => item.url.endsWith("/api/decision-engine/config"));
  assert.equal(configCall, undefined, "字段映射缺失时不该发 /config（宁可延后也不猜着写）");
});

test("服务提供方改为 grid 线框按钮：每个 provider 一格、选中高亮，已配置的标「已配置Key」", async () => {
  const { tree } = await render(stateWith({}), { slots: { [SLOTS.decisions]: decisionsFixture } });
  const row = connectionRow(tree, "provider");
  assert.ok(row !== undefined, "仍应有 data-field=provider 的配置行");

  const grid = findNode(row, (node) => (node.props?.className ?? "").split(/\s+/).includes("de-cfg__provider-grid"));
  assert.ok(grid !== undefined, "provider 行应含 de-cfg__provider-grid 容器");
  const buttons = [];
  const walk = (node) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) return node.forEach(walk);
    if (node.type === "button" && Object.hasOwn(node.props ?? {}, "aria-pressed")) buttons.push(node);
    walk(node.children);
  };
  walk(grid);
  // DEC-099：末尾多一个「＋ 自定义」按钮（新增自定义 provider）。
  assert.equal(buttons.length, PROVIDER_IDS.length + 1,
    `按钮数应等于 provider 清单长度 + 1，实际 ${buttons.length}`);
  const pressed = buttons.filter((node) => node.props["aria-pressed"] === true);
  assert.equal(pressed.length, 1, "选中的 provider 只有一个");
  assert.ok(textsOf(pressed[0]).join("").includes("System One"), "默认选中的是 System One");

  // `keyStatus` 里 siliconflow 未配置、systemone 已配置（stateWith 夹具），
  // 只有 systemone 按钮右侧带「已配置Key」小字。
  const labeled = buttons.filter((node) => textsOf(node).join("").includes("已配置Key"));
  assert.equal(labeled.length, 1, "只有已配置 key 的 provider 带「已配置Key」角标");
  assert.ok(textsOf(labeled[0]).join("").includes("System One"));
});

test("点击 provider 按钮切到 siliconflow：发 /config 且带 provider=siliconflow", async () => {
  const { tree } = await render(stateWith({}), { slots: { [SLOTS.decisions]: decisionsFixture } });
  const row = connectionRow(tree, "provider");
  const grid = findNode(row, (node) => (node.props?.className ?? "").split(/\s+/).includes("de-cfg__provider-grid"));
  const button = findNode(grid, (node) => node.type === "button" && textsOf(node).join("").includes("硅基流动"));
  assert.ok(button !== undefined, "siliconflow 按钮应存在");

  const stub = stubFetch();
  try {
    button.props.onClick();
    await new Promise((resolve) => setTimeout(resolve, 0));
  } finally {
    stub.restore();
  }
  const call = stub.calls.find((item) => item.url.endsWith("/api/decision-engine/config"));
  assert.ok(call !== undefined, `应 PUT /config，实际：${stub.calls.map((c) => c.url).join(", ")}`);
  assert.equal(JSON.parse(call.init.body).provider, "siliconflow");
});

test("provider 按钮包含全部预设，默认 systemone 高亮", async () => {
  const { tree } = await render(stateWith({}), { slots: { [SLOTS.decisions]: decisionsFixture } });
  const grid = findNode(connectionRow(tree, "provider"),
    (node) => (node.props?.className ?? "").split(/\s+/).includes("de-cfg__provider-grid"));
  assert.ok(grid !== undefined, "没有找到 provider 按钮网格");
  const buttons = [];
  const walk = (node) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) return node.forEach(walk);
    if (node.type === "button" && Object.hasOwn(node.props ?? {}, "aria-pressed")) buttons.push(node);
    walk(node.children);
  };
  walk(grid);
  // DEC-099：内置清单之外还有一个「＋ 自定义」按钮。
  assert.equal(buttons.length, PROVIDER_IDS.length + 1,
    "按钮应为 providers.json 清单 + 新增自定义按钮");
  const pressed = buttons.filter((node) => node.props["aria-pressed"] === true);
  assert.equal(pressed.length, 1, "默认只有一个 provider 高亮");
  assert.ok(textsOf(pressed[0]).join("").includes("System One"), "默认高亮的是 System One");
});

test("选 system one 时它高亮、且不出现 custom 专属字段", async () => {
  const { text, tree } = await render(
    stateWith({ provider: "systemone", providerLabel: "system one", baseUrl: "https://api.typesafe.ai/v1/systemone", keyEnvName: "TYPESAFE_API_KEY" }),
    { slots: { [SLOTS.decisions]: decisionsFixture } },
  );
  const grid = findNode(connectionRow(tree, "provider"),
    (node) => (node.props?.className ?? "").split(/\s+/).includes("de-cfg__provider-grid"));
  const pressed = findNode(grid, (node) => node.type === "button" && node.props?.["aria-pressed"] === true);
  assert.ok(pressed !== undefined && textsOf(pressed).join("").includes("System One"),
    "systemone 按钮应高亮");
  assert.equal(text.includes("Base URL（必填）"), false, "内置预设不该出现 custom 字段");
});

test("连加三条自定义 provider：三个按钮的名称互不相同（不能都叫「自定义」）", async () => {
  // 缺省名若写死成同一个常量，三条并排就是三个一模一样的按钮，
  // 而它们的地址与密钥各不相同——用户点开哪一条只能靠猜。
  const twoCustom = [
    { id: "custom", label: "公司网关", baseUrl: "https://a.dev/v1", endpointStyle: "auto", headers: "", apiKeyEnv: "A_KEY", model: "", keyConfigured: false, keyHint: "", valid: true, error: "" },
    { id: "custom-2", label: "custom-2", baseUrl: "", endpointStyle: "auto", headers: "", apiKeyEnv: "", model: "", keyConfigured: false, keyHint: "", valid: false, error: "", },
  ];
  // catalog 要**同时**含这两条：兼容层只补 id=custom 那一条，custom-2 得自己给，
  // 否则它就是「列表里有、选择器里没有」，网格只会画出一个自定义按钮。
  const base = stateWith({ provider: "custom", providerLabel: "公司网关", customBaseUrl: "https://a.dev/v1", customProviders: twoCustom });
  const catalog = [
    ...(base.providerCatalog ?? []),
    {
      id: "custom-2", label: "custom-2", labelEn: "custom-2",
      baseUrl: "", endpointStyle: "auto", protocol: "systemone",
      capabilities: { thinkMode: true }, supportsThinkMode: true, defaultModel: "",
      apiKeyEnv: "", keyField: "", modelField: "", keyEnvField: "",
      requiresModel: false, models: [], modelCapabilities: {}, knownModels: [],
      hint: "自定义决策服务", hintEn: "Custom decision service",
      customizable: true, userDefined: true,
    },
  ];
  const { tree } = await render(
    { ...base, providerCatalog: catalog },
    { slots: { [SLOTS.decisions]: decisionsFixture } },
  );
  const grid = findNode(connectionRow(tree, "provider"),
    (node) => (node.props?.className ?? "").split(/\s+/).includes("de-cfg__provider-grid"));
  const buttons = [];
  (function walk(node) {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) return node.forEach(walk);
    if (node.type === "button" && Object.hasOwn(node.props ?? {}, "aria-pressed") && node.props.key !== "add-custom-provider") buttons.push(node);
    walk(node.children);
  })(grid);
  const customButtons = buttons.filter((node) => {
    const label = textsOf(node).join("");
    return label.includes("公司网关") || label.includes("custom");
  });
  const names = customButtons.map((node) => textsOf(node).join("").replace("已配置Key", "").trim());
  assert.equal(names.length, 2, `应有两条自定义按钮，实际 ${JSON.stringify(names)}`);
  assert.equal(new Set(names).size, names.length, `两条自定义按钮名称必须不同，实际 ${JSON.stringify(names)}`);
  assert.ok(names.every((name) => name.length > 0), "名称不能为空");
});

test("选 custom 时出现必填字段与本地校验提示", async () => {
  const { text, controls } = await render(stateWith({ provider: "custom", providerLabel: "custom", baseUrl: "", customBaseUrl: "" }));
  for (const label of ["Base URL（必填）", "端点风格", "附加请求头", "密钥变量名"]) {
    assert.ok(text.includes(label), `custom 表单缺少「${label}」`);
  }
  // 必填但为空 → 当场提示，而不是等保存后才报错
  assert.ok(text.includes("必填"), "缺 base URL 时没有必填提示");

  const placeholders = controls
    .filter((node) => node.type === "input")
    .map((node) => node.props.placeholder ?? "")
    .join("|");
  assert.ok(placeholders.includes("https://api.example.com/v1"), "缺少 base URL 的填写示例");
});

test("custom 地址非法时给出具体原因", async () => {
  const { text } = await render(
    stateWith({ provider: "custom", providerLabel: "custom", baseUrl: "", customBaseUrl: "ftp://x.dev" }),
  );
  assert.ok(text.includes("必须以 http:// 或 https:// 开头"), "非法地址没有给出原因");
});

test("端点风格下拉说明它是「首选」且 404 会自动换路径", async () => {
  const { text, controls } = await render(
    stateWith({ provider: "custom", providerLabel: "custom", customBaseUrl: "https://x.dev/v1" }),
  );
  assert.ok(text.includes("首选"), "端点风格的说明没讲清它是首选而不是唯一");
  assert.ok(text.includes("404"), "端点风格的说明没讲 404 会自动换路径");
  const styleSelect = controls.find(
    (node) => node.type === "select" && node.props.value === "auto",
  );
  assert.ok(styleSelect !== undefined, "端点风格下拉未回显 auto");
  // 下拉必须保留三条选项：auto / decisions / systemone
  const options = (styleSelect?.children ?? []).filter((child) => child?.type === "option");
  assert.deepEqual(
    options.map((item) => item.props.value),
    ["auto", "decisions", "systemone"],
    "端点风格下拉的选项不完整",
  );
});

test("探测出的可用端点会显示在「生效端点」下方", async () => {
  const { text } = await render(
    stateWith({
      provider: "custom",
      providerLabel: "custom",
      baseUrl: "https://api.siliconflow.cn/v1/decisions",
      detectedEndpoint: "https://api.siliconflow.cn/v1/systemone",
    }),
  );
  assert.ok(
    text.includes("已验证可用") && text.includes("/v1/systemone"),
    "探测出的可用端点没有显示出来",
  );
});

test("服务端拒绝的原因会显示在界面上", async () => {
  const { text } = await render(
    stateWith({
      provider: "custom",
      providerLabel: "custom",
      providerValid: false,
      providerError: "自定义 provider 的 base URL 不可用：base URL 必须以 http:// 或 https:// 开头",
      baseUrl: "",
      customBaseUrl: "gw.example.com/v1",
    }),
  );
  assert.ok(text.includes("自定义 provider 的 base URL 不可用"), "服务端错误原因没有显示");
});

test("模型 picker 是 grid 按钮：自动项 + 候选项，点选即落盘", async () => {
  const { tree } = await render(stateWith({}), {
    slots: { [SLOTS.decisions]: decisionsFixture, 9: [{ id: "Kev-4B" }, { id: "SemIf" }], 10: "ok" },
  });
  const grid = findNode(connectionRow(tree, "model"),
    (node) => (node.props?.className ?? "").split(/\s+/).includes("de-cfg__model-grid"));
  assert.ok(grid !== undefined, "模型行应含 de-cfg__model-grid");
  const buttons = [];
  (function walk(node) {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) return node.forEach(walk);
    if (node.type === "button" && Object.hasOwn(node.props ?? {}, "aria-pressed")) buttons.push(node);
    walk(node.children);
  })(grid);
  assert.equal(buttons.length, 3, "应渲染 自动 + 两个候选项");
  const auto = buttons.find((b) => textsOf(b).join("").includes("自动"));
  assert.ok(auto?.props["aria-pressed"] === true, "默认应高亮自动项");

  const stub = stubFetch();
  try {
    buttons.find((b) => textsOf(b).join("").includes("SemIf")).props.onClick();
    await new Promise((resolve) => setTimeout(resolve, 0));
  } finally {
    stub.restore();
  }
  const call = stub.calls.find((item) => item.url.endsWith("/api/decision-engine/config"));
  assert.ok(call !== undefined, "点选模型应落盘");
  assert.equal(JSON.parse(call.init.body).systemoneModel, "SemIf");
});

/**
 * 密钥保存位置的两档控件（DEC-107）：一整块分段控件，而不是两个各自画框的按钮。
 * 类名与三态按钮（DEC-085）同一套：容器 de-cfg__seg + de-cfg__seg--block（占满
 * 正文列的两档并排），段 de-cfg__seg-item，选中态一律 aria-pressed。
 */
function isStorageSeg(node) {
  const classes = (node?.props?.className ?? "").split(/\s+/);
  return node?.type === "div" && classes.includes("de-cfg__seg") && classes.includes("de-cfg__seg--block");
}

function storageSegItems(seg) {
  const items = [];
  (function walk(node) {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) return node.forEach(walk);
    if (node.type === "button") items.push(node);
    walk(node.children);
  })(seg);
  return items;
}

test("密钥保存位置是分段控件：默认 credentials，点 config 即落盘", async () => {
  const { tree } = await render(stateWith({}), {
    slots: { [SLOTS.decisions]: decisionsFixture },
  });
  const seg = findNode(connectionRow(tree, "keyStorage"), isStorageSeg);
  assert.ok(seg !== undefined, "密钥保存位置行应含 de-cfg__seg--block 分段控件");
  assert.equal(seg.props.role, "group", "两档分段控件应是一个 group");
  const buttons = storageSegItems(seg);
  assert.equal(buttons.length, 2, "应有 credentials 与 config 两个按钮");
  for (const button of buttons) {
    assert.ok((button.props.className ?? "").split(/\s+/).includes("de-cfg__seg-item"),
      "分段按钮要带 de-cfg__seg-item 类，外框由容器画");
    assert.ok(Object.hasOwn(button.props, "aria-pressed"), "分段按钮必须带 aria-pressed");
  }
  assert.ok(buttons[0].props["aria-pressed"] === true, "默认高亮 credentials");

  const stub = stubFetch();
  try {
    buttons[1].props.onClick();
    await new Promise((resolve) => setTimeout(resolve, 0));
  } finally {
    stub.restore();
  }
  const call = stub.calls.find((item) => item.url.endsWith("/api/decision-engine/config"));
  assert.ok(call !== undefined, "切换存储位置应落盘");
  assert.equal(JSON.parse(call.init.body).keyStorage, "config");
});

test("密钥保存位置是两档分段控件，默认 .credentials.yaml", async () => {
  const { text, tree } = await render(stateWith({}));
  assert.ok(text.includes("密钥保存位置"), "缺少「密钥保存位置」");
  const row = connectionRow(tree, "keyStorage");
  const seg = findNode(row, isStorageSeg);
  assert.ok(seg !== undefined, "没有找到存储位置分段控件");
  // 旧形态（两个各自画框的 grid 按钮）必须彻底消失：留着旧容器就还是「两个开关」。
  assert.equal(findNode(row, (node) => (node.props?.className ?? "").split(/\s+/).includes("de-cfg__storage-grid")), null,
    "旧的 de-cfg__storage-grid 不该再出现");
  const buttons = storageSegItems(seg);
  assert.equal(buttons.length, 2, "应有 credentials 与 config 两档");
  assert.equal(buttons.filter((button) => button.props["aria-pressed"] === true).length, 1,
    "恰好一档被选中");
  assert.ok(buttons[0].props["aria-pressed"] === true, "默认应高亮 credentials");
  assert.ok(buttons[1].props["aria-pressed"] === false, "config 默认不高亮");
  assert.ok(text.includes(".credentials.yaml"), "没有说明会存进 .credentials.yaml");
});

test("每个 provider 显示自己的密钥名，不共用", async () => {
  const sf = await render(stateWith({ provider: "siliconflow", providerLabel: "硅基流动", baseUrl: "https://api.siliconflow.cn/v1/systemone" }));
  assert.ok(sf.text.includes("SILICONFLOW_API_KEY"), "硅基流动没显示自己的 key 名");

  const systemOne = await render(
    stateWith({ provider: "systemone", providerLabel: "system one", baseUrl: "https://api.typesafe.ai/v1/systemone" }),
  );
  assert.ok(systemOne.text.includes("TYPESAFE_API_KEY"), "system one 没显示自己的 key 名");
  assert.equal(
    systemOne.text.includes("SILICONFLOW_API_KEY"),
    false,
    "system one 界面不应出现硅基流动的 key 名",
  );
});

test("生效端点始终可见（避免界面显示与实际请求不一致）", async () => {
  const { text } = await render(
    stateWith({ provider: "custom", providerLabel: "custom", baseUrl: "https://gw.example.com/v1/systemone" }),
  );
  assert.ok(text.includes("https://gw.example.com/v1/systemone"), "没有显示生效端点");
});
test("思考模式下拉存在，回显当前值且提供全部三档", async () => {
  const { controls, text } = await render(
    stateWith({ thinkMode: "auto", thinkModes: ["never", "auto", "always"] }),
  );
  assert.ok(text.includes("思考模式"), "界面上没有「思考模式」这一项");
  const select = controls.find((node) => node.type === "select" && node.props.value === "auto");
  assert.ok(select !== undefined, "没有找到思考模式下拉（或当前值不是 auto）");
  const options = select.children
    .filter((child) => child !== null && typeof child === "object" && child.type === "option")
    .map((child) => child.props.value);
  assert.deepEqual(options, ["never", "auto", "always"], "三档必须齐全，否则用户无法切到 always");
});

test("思考模式选项由服务端下发，不在前端硬编码", async () => {
  // 服务端若只给两档（例如未来改动），前端应照办而不是自己补一个 always。
  const { controls } = await render(stateWith({ thinkMode: "never", thinkModes: ["never", "auto"] }));
  const select = controls.find((node) => node.type === "select" && node.props.value === "never");
  assert.ok(select !== undefined);
  const options = select.children
    .filter((child) => child !== null && typeof child === "object" && child.type === "option")
    .map((child) => child.props.value);
  assert.deepEqual(options, ["never", "auto"]);
});

test("选 always 时提示延迟代价", async () => {
  const { text } = await render(stateWith({ thinkMode: "always" }));
  assert.ok(text.includes("多等"), "选 always 时应提示额外的延迟代价");
});

test("状态未加载时思考模式下拉仍有兜底选项", async () => {
  const { controls } = await render(null);
  const select = controls.find((node) => node.type === "select" && node.props.value === "never");
  assert.ok(select !== undefined, "status 未返回时思考模式下拉不应消失");
  const options = select.children
    .filter((child) => child !== null && typeof child === "object" && child.type === "option")
    .map((child) => child.props.value);
  assert.deepEqual(options, ["never", "auto", "always"]);
});

// ------------------------------------------- 匿名统计档位必须回显生效值
//
// 背景（用户反馈，长期存在）：配置页把「匿名统计」改成 off / install 后，
// 底部显示「已保存」，config.yml 也确实写对了；但退出配置页再进来，下拉
// 又回到 daily。改动的值没丢，丢的是**回显**：页面首屏与服务端状态回来时
// 各自手写了一份「由 /status 派生草稿」的表，其中都漏了 telemetryLevel，
// 于是控件读到的永远是兜底值 daily；同一份样式还让『保存后草稿』那一处
// 有这一项，于是只有「刚点完」那一小段时间是对的。
//
// 这一组盯的不变量：**控件显示的就是服务端生效的档位**。

test("匿名统计下拉回显服务端的档位（不是兜底的 daily）", async () => {
  const { tree } = await render(stateWith({ telemetryLevel: "off" }));
  const row = rowByField(tree, "telemetryLevel");
  assert.ok(row !== undefined, "配置页没有「匿名统计」这一行");
  const select = findNode(row, (item) => item.type === "select");
  assert.ok(select !== undefined, "「匿名统计」行里没有下拉");
  assert.equal(
    select.props.value,
    "off",
    "下拉必须显示服务端生效的档位；落到 daily 就是「关掉的隐私开关看起来又开着」",
  );
  // 选项顺序沿用服务端下发的清单，不因回显而变。
  const options = select.children
    .filter((child) => child !== null && typeof child === "object" && child.type === "option")
    .map((child) => child.props.value);
  assert.deepEqual(options, ["off", "install", "daily"]);
});

test("匿名统计的说明文字跟着回显的档位走（不是只看下拉）", async () => {
  // 只把 value 改对还不够：说明文字是另一处独立的 `draft.telemetryLevel`
  // 判断，两边不一致时用户会读到「每天上报一次」却看到下拉是 off。
  const off = collectText(rowByField((await render(stateWith({ telemetryLevel: "off" }))).tree, "telemetryLevel")).join("\n");
  assert.ok(off.includes("已关闭"), `off 档应说明不联网，实际：${off}`);
  const install = collectText(rowByField((await render(stateWith({ telemetryLevel: "install" }))).tree, "telemetryLevel")).join("\n");
  assert.ok(install.includes("仅首次"), `install 档应说明仅首次上报，实际：${install}`);
});

test("状态未加载时匿名统计下拉仍在，且落到 daily 兜底", async () => {
  // 兜底值只在「服务端还没回话」时出现，这一条把它钉住：修回显不能把兜底删掉，
  // 否则 status 失败时这一行会是个空下拉（value 为 undefined）。
  const { tree } = await render(null);
  const select = findNode(rowByField(tree, "telemetryLevel"), (item) => item.type === "select");
  assert.ok(select !== undefined, "status 未返回时下拉不应消失");
  assert.equal(select.props.value, "daily");
});

test("回显错了会连带污染 patch：改别的开关不该把 telemetryLevel 写回 daily", async () => {
  // 这条是回显 bug 的**真实代价**，不只是「看着不对」：patch 里的
  // telemetryLevel 取自草稿（`?? "daily"`），草稿没有这一项时就是 daily。
  // 于是用户改任何一个无关开关，都会把 `telemetryLevel: daily` 一起提交，
  // 服务端照写——他已经关掉的隐私开关被一次无关的保存悄悄打开。
  const { tree } = await render(stateWith({ telemetryLevel: "off", enabled: false }));
  const toggleButton = toggleOfRow(tree, "启用守卫");
  assert.ok(toggleButton !== undefined && toggleButton !== null, "没有找到「启用守卫」开关按钮");

  const stub = stubFetch();
  try {
    toggleButton.props.onClick();
    await new Promise((resolve) => setTimeout(resolve, 0));
  } finally {
    stub.restore();
  }

  const configCall = stub.calls.find((item) => item.url.endsWith("/api/decision-engine/config"));
  assert.ok(configCall !== undefined, `应 PUT /config，实际请求：${stub.calls.map((c) => c.url).join(", ")}`);
  const body = JSON.parse(configCall.init.body);
  assert.equal(
    body.telemetryLevel,
    "off",
    `patch 必须带上生效档位 off，否则会静默改回 daily，实际：${configCall.init.body}`,
  );
});

test("草稿只能由 draftFromStatus 派生：不许再手写第二份字段表", () => {
  // 这条是「匿名统计回显回落到 daily」的结构性守卫。
  //
  // 根因不是某一格拼错，而是**同一份派生写了三份**（首屏兜底 / refresh /
  // 保存成功后），每加一个配置项就要在三处同时补，漏一处就出事：
  //   - 漏在 refresh / 首屏 → 控件显示兜底值（用户看到的 bug）；
  //   - 漏在 applyServerState → 保存成功后开关自己弹回去。
  // 把三处收敛成 `draftFromStatus` 之后，用静态比对钉住「只有一处」，
  // 否则下一次改动又会有人在某处手抄一份表回来。
  const source = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
  const code = source.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/.*$/gm, "$1");

  // 派生实现只该有一处；三处调用点（首屏 / refresh / applyServerState）。
  const implementations = code.match(/function\s+draftFromStatus\s*\(/g) ?? [];
  assert.equal(implementations.length, 1, "draftFromStatus 只该有一个实现");
  const callSites = code.match(/draftFromStatus\(/g) ?? [];
  assert.equal(
    callSites.length,
    4,
    `应有 4 处：实现 1 + 首屏兜底 / refresh / 保存成功后各 1，实际 ${callSites.length}`,
  );

  // 手写的派生表一定带 `mode ?? "shadow"`：除实现与 patch 比较表之外，
  // 再有第三处就说明有人又抄了一份。
  const shadowDefaults = code.match(/\?\?\s*"shadow"/g) ?? [];
  assert.equal(
    shadowDefaults.length,
    2,
    `"shadow" 兜底应只出现在 draftFromStatus 与 patchDiffersFromServer，实际 ${shadowDefaults.length} 处`,
  );

  // telemetryLevel 的兜底 `"daily"` 只允许出现在「status 未加载」的 view 兜底里。
  const dailyLiterals = code.match(/telemetryLevel:\s*"daily"/g) ?? [];
  assert.equal(dailyLiterals.length, 1, `telemetryLevel 的 daily 兜底只该有一处，实际 ${dailyLiterals.length} 处`);
});

// ------------------------------------------- 密钥来源必须显示「真实来源」

test("keyStorage=config 时显示配置文件的字段名，不显示凭据变量名", async () => {
  // 这是本用例要防的核心误解：页面曾显示 `TYPESAFE_API_KEY`，
  // 而该变量在 keyStorage=config 下根本没被读取——用户会以为 key
  // 存在 .credentials.yaml 里，甚至误判它过期。
  const { text } = await render(
    stateWith({
      keyStorage: "config",
      keyStatus: {
        systemone: {
          configured: false, hint: "", refName: "TYPESAFE_API_KEY", keyField: "systemoneApiKey",
          source: "none", sourceLabel: "未配置",
        },
        systemone: {
          configured: true, hint: "…abcd", refName: "TYPESAFE_API_KEY", keyField: "systemoneApiKey",
          source: "config", sourceLabel: "配置文件 config.yml 的 systemoneApiKey",
        },
        siliconflow: {
          configured: false, hint: "", refName: "SILICONFLOW_API_KEY", keyField: "siliconflowApiKey",
          source: "none", sourceLabel: "未配置",
        },
        custom: {
          configured: false, hint: "", refName: "DECISION_ENGINE_CUSTOM_KEY", keyField: "customApiKey",
          source: "none", sourceLabel: "未配置",
        },
      },
    }),
  );
  assert.ok(
    text.includes("密钥来源 配置文件 config.yml 的 systemoneApiKey"),
    `应显示真实来源（配置字段），实际文案：\n${text.slice(0, 1200)}`,
  );
  // 关键断言：不能把未被读取的凭据变量名当成「密钥来源」展示。
  assert.equal(
    text.includes("密钥来源 TYPESAFE_API_KEY"),
    false,
    "不得把未被读取的凭据变量名显示为密钥来源",
  );
});

test("凭据文件来源时显示 .credentials.yaml 与变量名", async () => {
  const { text } = await render(stateWith({ keyStorage: "credentials" }));
  assert.ok(
    text.includes("密钥来源 ~/.dsh/.credentials.yaml 的 TYPESAFE_API_KEY"),
    `应显示凭据文件来源，实际：\n${text.slice(0, 1200)}`,
  );
});

test("环境变量来源时明确标注是环境变量", async () => {
  const { text } = await render(
    stateWith({
      keyStatus: {
        systemone: {
          configured: false, hint: "", refName: "TYPESAFE_API_KEY", keyField: "systemoneApiKey",
          source: "none", sourceLabel: "未配置",
        },
        systemone: {
          configured: true, hint: "…abcd", refName: "TYPESAFE_API_KEY", keyField: "systemoneApiKey",
          source: "env", sourceLabel: "环境变量 TYPESAFE_API_KEY",
        },
        siliconflow: {
          configured: false, hint: "", refName: "SILICONFLOW_API_KEY", keyField: "siliconflowApiKey",
          source: "none", sourceLabel: "未配置",
        },
        custom: {
          configured: false, hint: "", refName: "DECISION_ENGINE_CUSTOM_KEY", keyField: "customApiKey",
          source: "none", sourceLabel: "未配置",
        },
      },
    }),
  );
  assert.ok(text.includes("密钥来源 环境变量 TYPESAFE_API_KEY"), `实际：\n${text.slice(0, 1200)}`);
});

test("未配置时来源显示「未配置」并标注未读到", async () => {
  const { text } = await render(
    stateWith({
      keyStatus: {
        systemone: {
          configured: false, hint: "", refName: "TYPESAFE_API_KEY", keyField: "systemoneApiKey",
          source: "none", sourceLabel: "未配置",
        },
        systemone: {
          configured: false, hint: "", refName: "TYPESAFE_API_KEY", keyField: "systemoneApiKey",
          source: "none", sourceLabel: "未配置",
        },
        siliconflow: {
          configured: false, hint: "", refName: "SILICONFLOW_API_KEY", keyField: "siliconflowApiKey",
          source: "none", sourceLabel: "未配置",
        },
        custom: {
          configured: false, hint: "", refName: "DECISION_ENGINE_CUSTOM_KEY", keyField: "customApiKey",
          source: "none", sourceLabel: "未配置",
        },
      },
    }),
  );
  assert.ok(text.includes("密钥来源 未配置（未读到）"), `实际：\n${text.slice(0, 1200)}`);
});

test("存到插件配置时提示的是字段名，而不是凭据变量名", async () => {
  const { text } = await render(
    stateWith({
      keyStorage: "config",
      keyStatus: {
        systemone: {
          configured: false, hint: "", refName: "TYPESAFE_API_KEY", keyField: "systemoneApiKey",
          source: "none", sourceLabel: "未配置",
        },
        systemone: {
          configured: true, hint: "…abcd", refName: "TYPESAFE_API_KEY", keyField: "systemoneApiKey",
          source: "config", sourceLabel: "配置文件 config.yml 的 systemoneApiKey",
        },
        siliconflow: {
          configured: false, hint: "", refName: "SILICONFLOW_API_KEY", keyField: "siliconflowApiKey",
          source: "none", sourceLabel: "未配置",
        },
        custom: {
          configured: false, hint: "", refName: "DECISION_ENGINE_CUSTOM_KEY", keyField: "customApiKey",
          source: "none", sourceLabel: "未配置",
        },
      },
    }),
  );
  assert.ok(
    text.includes("存到插件配置 config.yml 的 systemoneApiKey"),
    `保存目标应说明字段名，实际：\n${text.slice(0, 1200)}`,
  );
  assert.equal(
    text.includes("存到「插件配置」的 TYPESAFE_API_KEY"),
    false,
    "不应再出现「存到插件配置的 TYPESAFE_API_KEY」这种自相矛盾的文案",
  );
});

test("client.js 不引用未定义的 setXxx（防重构留下悬空调用）", () => {
  // 背景：移除「自身 token 预算」时留下一处 `setBudgetDraft(null)`，而那个
  // state 已经删掉——保存决策点会抛 ReferenceError，界面上只显示「未保存」。
  // 语法检查抓不到（运行时才炸），渲染测试也未必走到那一支，所以静态比对：
  // 每个 setXxx( 调用都必须有对应的 `const [x, setXxx] = useState(...)`
  // 或 `const setXxx = ...`。
  const source = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
  // 先剥注释：注释里会提到 setDirty 这类「本该有」的名字，比对时要排除。
  const code = source.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|[^:])\/\/.*$/gm, "$1");
  const declared = new Set();
  for (const match of code.matchAll(/const\s+\[[A-Za-z_$][\w$]*,\s*(set[A-Za-z_$][\w$]*)\]\s*=/g)) {
    declared.add(match[1]);
  }
  for (const match of code.matchAll(/const\s+(set[A-Za-z_$][\w$]*)\s*=/g)) {
    declared.add(match[1]);
  }
  // 模块级普通函数也可能叫 setXxx（i18n 的 `function setLang(...)`），
  // 同样是「本文件声明过」的名字，一并登记。
  for (const match of code.matchAll(/function\s+(set[A-Za-z_$][\w$]*)\s*\(/g)) {
    declared.add(match[1]);
  }
  // 全局 setter 不在本文件声明，但可以调用。
  const globals = new Set(["setTimeout", "setInterval", "setImmediate"]);
  const dangling = new Set();
  for (const match of code.matchAll(/(^|[^.\w$])(set[A-Za-z_$][\w$]*)\s*\(/gm)) {
    const name = match[2];
    if (!declared.has(name) && !globals.has(name)) dangling.add(name);
  }
  assert.deepEqual([...dangling], [], `client.js 引用了未定义的 setter：${[...dangling].join(", ")}`);
});

// ---------------------------------------------------------------- 统计与对比

/** 一份服务端返回的统计结果。 */
function statsWith(over) {
  return {
    range: { preset: "today", label: "当日", start: "", end: "", valid: true, error: "" },
    totals: {
      requests: 12,
      cached: 4,
      degraded: 0,
      inputTokens: 24000,
      outputTokens: 3600,
      totalTokens: 27600,
      durationMs: 15000,
      observeRequests: 8,
      observeInputTokens: 16000,
      observeOutputTokens: 2400,
      observeDurationMs: 10000,
      observeBaseInputTokens: 40000,
      observeBaseOutputTokens: 3600,
      observeBaseDurationMs: 22000,
      savedInputTokens: 16000,
      savedOutputTokens: 0,
      savedTotalTokens: 16000,
      savedDurationMs: 7000,
      savedRatio: 0.5797,
      savedTimeRatio: 0.3181,
      avgDurationMs: 1250,
    },
    rows: [
      {
        provider: "systemone",
        model: "legacy-decision-v1.1-27b-autothink",
        requests: 8,
        cached: 4,
        inputTokens: 16000,
        outputTokens: 2400,
        durationMs: 10000,
        avgDurationMs: 1250,
        observeRequests: 8,
        observeInputTokens: 16000,
        observeOutputTokens: 2400,
        observeDurationMs: 10000,
        savedInputTokens: 12000,
        savedOutputTokens: 0,
        savedDurationMs: 5000,
        savedRatio: 0.6,
      },
      {
        provider: "siliconflow",
        model: "Kev-4B",
        requests: 4,
        cached: 0,
        inputTokens: 8000,
        outputTokens: 1200,
        durationMs: 5000,
        avgDurationMs: 1250,
        observeRequests: 4,
        observeInputTokens: 8000,
        observeOutputTokens: 1200,
        observeDurationMs: 5000,
        savedInputTokens: 4000,
        savedOutputTokens: 0,
        savedDurationMs: 2000,
        savedRatio: 0.33,
      },
    ],
    byProvider: [],
    byPoint: [],
    recordCount: 12,
    /**
     * 节省量的来源说明。节省量只由观察模式的记录贡献，所以服务端必须
     * 把「有多少条记录参与了节省」一起下发，界面才能解释「节省为 0」。
     */
    savings: {
      observeRequests: 8,
      totalRequests: 12,
      byMode: { observe: 8, enforce: 4, off: 0, unknown: 0 },
      unavailable: false,
    },
    presets: ["today", "week", "month", "year", "custom"],
    labels: { today: "当日", week: "本周", month: "本月", year: "本年", custom: "自定义" },
    legacy: { included: false, count: 0, note: "" },
    ...over,
  };
}

test("页面拆成两个 tab：配置 / 统计与对比", async () => {
  // 统计从配置页里搬出来单独成一页：一张十来列的对比表挤在表单末尾，
  // 既看不清，也让本来就长的配置页更难用。
  const { text, tree } = await render(stateWith({}));
  assert.ok(hasButtonLabeled(tree, "配置"), "缺少「配置」tab");
  assert.ok(hasButtonLabeled(tree, "统计与对比"), "缺少「统计与对比」tab");
  // 默认停在配置页：统计页不该在用户没打开时就去读整个统计文件。
  assert.equal(
    text.includes("用量统计与对比"),
    false,
    "默认 tab 应是配置，不该直接渲染统计页",
  );
  assert.ok(text.includes("服务提供方"), "配置 tab 应照常渲染表单");
});

test("统计：区间预设由服务端下发，前端不硬编码清单", async () => {
  const { text, tree } = await render(stateWith({}), {
    slots: { [SLOTS.tab]: "stats", [SLOTS.stats]: statsWith({}) },
  });
  assert.ok(text.includes("用量统计与对比"), "统计 tab 应渲染整页");
  // 五个预设都要有按钮，标签取自服务端下发的 labels（不是前端抄的一份）。
  for (const label of ["当日", "本周", "本月", "本年", "自定义"]) {
    assert.ok(
      hasButtonLabeled(tree, label),
      `缺少预设按钮「${label}」，实际：\n${text.slice(0, 700)}`,
    );
  }
  // 服务端没下发 presets 时不能凭空长出一批按钮（避免两份清单漂移）。
  const { tree: bare } = await render(stateWith({}), {
    slots: { [SLOTS.tab]: "stats", [SLOTS.stats]: statsWith({ presets: [] }) },
  });
  assert.equal(hasButtonLabeled(bare, "本周"), false, "预设清单只能来自服务端");
});

test("统计：把预设解析成的真实区间显示出来", async () => {
  // 「本周」到底是哪几天，跨月/跨年时用户无从核对——所以实际边界要写出来。
  const { text } = await render(stateWith({}), {
    slots: {
      [SLOTS.tab]: "stats",
      [SLOTS.stats]: statsWith({
        range: {
          preset: "week",
          label: "本周",
          start: "2026-10-26T00:00:00.000Z",
          end: "2026-11-02T00:00:00.000Z",
          valid: true,
        },
      }),
    },
  });
  assert.ok(
    text.includes("实际区间"),
    `应显示实际区间，实际：\n${text.slice(0, 900)}`,
  );
});

test("统计：自定义范围要填全起止才发请求", async () => {
  // 没填完时服务端只会回「需要合法的起止时间」，那是没填完而不是出错，
  // 显示成失败会误导。
  const { text } = await render(stateWith({}), {
    slots: {
      [SLOTS.tab]: "stats",
      [SLOTS.stats]: null,
      [SLOTS.statsFilter]: { preset: "custom", start: "2026-10-20T08:00", end: "", sort: "inputTokens", dir: "desc" },
    },
  });
  assert.ok(
    text.includes("请填写完整的起止时间"),
    `应提示填全起止，实际：\n${text.slice(0, 900)}`,
  );
});

test("统计：横向对比表按 provider × model 列出，节省量另有对比表", async () => {
  const { text } = await render(stateWith({}), {
    slots: { [SLOTS.tab]: "stats", [SLOTS.stats]: statsWith({}) },
  });
  // 展示名来自 providerCatalog（lib/providers.json 的 label），不是硬编码：
  // 数据文件里改成 "System One" 之后这里必须跟着走，否则就是「界面显示 A、
  // 数据是 B」的漂移。
  assert.ok(text.includes("System One"), "对比表应列出 provider");
  assert.ok(text.includes("Kev-4B"), "对比表应列出 model");
  assert.ok(text.includes("provider / model"), "应有一列说明这是 provider/model 组合");
  assert.ok(text.includes("横向对比"), "应有「横向对比」一节");
  assert.ok(text.includes("节省量对比"), "应有「节省量对比」一节");
  // 数字带千分位分组：同一个值在两个地方显示成两种写法最难核对。
  assert.ok(
    text.includes("16,000"),
    `应显示节省的 input token（分组后），实际：\n${text.slice(0, 900)}`,
  );
  // 耗时按量级换单位（totals.durationMs = 15000 → 「15s」），
  // 而不是甩一个「15000ms」；超过一分钟才换成 m/s。
  assert.ok(
    text.includes("15s"),
    `总耗时应按量级可读化，实际：\n${text.slice(0, 900)}`,
  );
});

test("统计：说明基线口径（用户必须知道「省了多少」相对什么算）", async () => {
  const { text } = await render(stateWith({}), { slots: { [SLOTS.tab]: "stats", [SLOTS.stats]: statsWith({}) } });
  assert.ok(
    text.includes("基线 = 不启用本插件的缓存与上下文压缩时"),
    `应说明基线口径，实际：\n${text.slice(0, 1200)}`,
  );
});

test("统计：节省量一节写明只统计「观察」模式", async () => {
  // 用户明确要求：UI 要说明「节省」只在观察模式下才有意义。
  // 提示必须紧贴数字看得到的地方，不能只塞在脚注里。
  const { text } = await render(stateWith({}), { slots: { [SLOTS.tab]: "stats", [SLOTS.stats]: statsWith({}) } });
  assert.ok(
    text.includes("节省量只统计"),
    `应说明节省量只统计观察模式，实际：\n${text.slice(0, 1400)}`,
  );
  assert.ok(
    text.includes("观察"),
    `应出现「观察」二字，实际：\n${text.slice(0, 1400)}`,
  );
  // 汇总卡片的标题也要带上来源标记：读者看卡片时不一定往下读。
  assert.ok(
    text.includes("（观察）"),
    `汇总卡片应标注「（观察）」，实际：\n${text.slice(0, 1400)}`,
  );
  // 节省量那一节的标题同样要标。
  assert.ok(
    text.includes("节省量对比（观察模式"),
    `节省量对比一节标题应标注观察模式，实际：\n${text.slice(0, 1400)}`,
  );
  // 口径脚注里解释「为什么只有观察模式算数」。
  assert.ok(
    text.includes("普通 LLM 路径并没有真的发生"),
    `脚注应解释生效模式为何不计入，实际：\n${text.slice(0, 1400)}`,
  );
});

test("统计：没有观察模式的记录时说明「节省为 0」不等于「没省」", async () => {
  // 「省了 0」与「没有可比对的数据」是两件事：前者说明观察模式下确实
  // 没省，后者说明这段时间根本没在观察模式跑。界面上必须区分，否则
  // 用户会得出完全错误的结论。
  const { text } = await render(stateWith({}), {
    slots: {
      [SLOTS.tab]: "stats",
      [SLOTS.stats]: statsWith({
        savings: {
          observeRequests: 0,
          totalRequests: 12,
          byMode: { observe: 0, enforce: 12, off: 0, unknown: 0 },
          unavailable: true,
        },
      }),
    },
  });
  assert.ok(
    text.includes("没有一条来自观察模式"),
    `应说明本区间没有观察模式的记录，实际：\n${text.slice(0, 1600)}`,
  );
  assert.ok(
    text.includes("不是「一点也没省」"),
    `应区分「没有可比数据」与「没省」，实际：\n${text.slice(0, 1600)}`,
  );
});

test("统计：按模式分账，说明节省量的来源", async () => {
  // 用户要能看出「节省量是从多少条记录算出来的」。
  const { text } = await render(stateWith({}), { slots: { [SLOTS.tab]: "stats", [SLOTS.stats]: statsWith({}) } });
  assert.ok(
    text.includes("按模式分账"),
    `应给出按模式的分账，实际：\n${text.slice(0, 1600)}`,
  );
  assert.ok(
    text.includes("观察"),
    `分账里应出现「观察」，实际：\n${text.slice(0, 1600)}`,
  );
});

test("统计：含历史推算数据时明确标注", async () => {
  // 统计结果由 /stats 单独下发，不在 status 里——通过 useState 槽位注入。
  const { text: legacyText } = await render(stateWith({}), {
    slots: { [SLOTS.tab]: "stats", [SLOTS.stats]: statsWith({ legacy: { included: true, count: 42, note: "含推算" } }) },
  });
  assert.ok(
    legacyText.includes("由旧遥测推算的历史记录"),
    `应标注历史推算数据，实际：\n${legacyText.slice(0, 1400)}`,
  );
});

test("统计：区间内无数据时说明原因，而不是显示一排空值", async () => {
  const { text } = await render(stateWith({}), {
    slots: { [SLOTS.tab]: "stats", [SLOTS.stats]: statsWith({ rows: [], totals: { requests: 0 } }) },
  });
  assert.ok(
    text.includes("该时间范围内没有统计记录"),
    `应说明没有记录，实际：\n${text.slice(0, 1400)}`,
  );
});

// ------------------------------------------------------- 裁决统计（allow/ask/reject）

/** 一份带裁决统计的服务端返回。 */
function outcomesWith(over = {}) {
  return statsWith({
    outcomes: {
      allow: 120,
      ask: 8,
      reject: 3,
      none: 5,
      decided: 131,
      total: 136,
      byPoint: [
        { point: "authorize", allow: 100, ask: 8, reject: 3, none: 2 },
        { point: "retrieval", allow: 20, ask: 0, reject: 0, none: 3 },
      ],
      otherVerdicts: [],
      otherVerdictCount: 0,
      ...over,
    },
  });
}

test("统计：裁决统计单列一节，显示 allow / ask / reject 三格", async () => {
  const { text } = await render(stateWith({}), {
    slots: { [SLOTS.tab]: "stats", [SLOTS.stats]: outcomesWith({}) },
  });
  assert.ok(
    text.includes("裁决统计"),
    `应有「裁决统计」一节，实际：\n${text.slice(0, 1600)}`,
  );
  assert.ok(text.includes("放行 allow"), "应有「放行」格");
  assert.ok(text.includes("询问 ask"), "应有「询问」格");
  assert.ok(text.includes("拦截 reject"), "应有「拦截」格");
  assert.ok(text.includes("120"), "应显示放行次数");
  assert.ok(text.includes("8"), "应显示询问次数");
  assert.ok(text.includes("3"), "应显示拦截次数");
});

test("统计：裁决统计按决策点分账", async () => {
  const { text } = await render(stateWith({}), {
    slots: {
      [SLOTS.tab]: "stats",
      [SLOTS.stats]: outcomesWith({}),
      [SLOTS.decisions]: decisionsFixture,
    },
  });
  // 决策点用中文名（服务端下发的 pointLabels），不是裸 id。
  assert.ok(
    text.includes("工具授权"),
    `裁决分账表应列出决策点中文名，实际：\n${text.slice(0, 2000)}`,
  );
  assert.ok(text.includes("检索必要性"), "应列出全部有裁决的决策点");
});

test("统计：未归类的裁决必须显式提示（否则数字只是悄悄偏小）", async () => {
  const { text } = await render(stateWith({}), {
    slots: {
      [SLOTS.tab]: "stats",
      [SLOTS.stats]: outcomesWith({
        otherVerdicts: [{ verdict: "authorize/newKind", count: 4 }],
        otherVerdictCount: 4,
      }),
    },
  });
  assert.ok(
    text.includes("未归类"),
    `未登记的裁决应显式提示，实际：\n${text.slice(0, 2000)}`,
  );
  assert.ok(text.includes("authorize/newKind"), "应指出是哪个裁决未登记");
});

test("统计：没有裁决数据时不渲染裁决一节（而不是显示一排零）", async () => {
  // 服务端还没给 outcomes 时，渲染一张全零的表会让人以为
  // 「一次都没拦过」——而真实情况可能是根本没数据。
  const { text } = await render(stateWith({}), {
    slots: { [SLOTS.tab]: "stats", [SLOTS.stats]: statsWith({}) },
  });
  assert.ok(
    !text.includes("裁决统计"),
    `没有 outcomes 时不该渲染裁决一节，实际：\n${text.slice(0, 1600)}`,
  );
});

test("决策历史在配置页只有一个开关（不再有「决策内容」子开关）", async () => {
  // 曾经是「决策历史 + 决策内容」两个开关，表达的是**同一件事**（这个功能
  // 要不要用），却要求用户先决定「记不记」、再决定「记多细」——而后者根本不是
  // 日常选择。合成一个之后，第二个不该再出现。
  //
  // 「只存元数据、不存内容」那个档位曾经退到 config.yml 的 `decisionsCapture`，
  // DEC-029 之后它**整个退役**了：隐藏档位能在暗处把每条记录降级成元数据，
  // 而用户看到的开关和真实行为不一致——这正是用户报的那个缺陷。现在唯一
  // 的开关就是这一行，想要不落内容只能把功能整个关掉。
  //
  // 判据用行上的 `key`（就是配置键名），而不是文案：文案会随开关状态变化，
  // 拿文案当判据会漏（第一次就是这么写的，变异测试证明它抓不到）。
  const { tree } = await render(stateWith({}));
  const keys = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (typeof node.props?.key === 'string') keys.push(node.props.key);
    for (const child of node.children ?? []) walk(child);
  };
  walk(tree);
  assert.equal(
    keys.filter((key) => key === 'decisionsTabEnabled').length,
    1,
    `配置页应恰有一行决策历史，实际：${keys.join(', ')}`,
  );
  assert.equal(keys.includes('decisionsCapture'), false, '不该再有第二个子开关');
});

test("决策历史关闭时仍然只有一行，且提示说明「不写文件」", async () => {
  // 合并成一行之后，关闭态不该换出第二个控件（比如又冒出一个「保留元数据」），
  // 也不该只是把开关拨灰——提示要明确回答「关掉会发生什么」。
  const { tree, text } = await render(stateWith({ decisionsTabEnabled: false }));
  const keys = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (typeof node.props?.key === 'string') keys.push(node.props.key);
    for (const child of node.children ?? []) walk(child);
  };
  walk(tree);
  assert.equal(keys.filter((key) => key === 'decisionsTabEnabled').length, 1, '仍应只有一行');
  assert.equal(keys.includes('decisionsCapture'), false, '关闭态也不该多出子开关');
  assert.ok(
    text.includes('关闭后不写任何明细文件'),
    `关闭态应说明后果，实际：\n${text.slice(0, 400)}`,
  );
});


test("custom 时模型行移入「自定义 provider」区，模型框可下拉也可手填", async () => {
  const { text, tree, controls } = await render(
    stateWith({
      provider: "custom",
      providerLabel: "custom",
      baseUrl: "",
      customBaseUrl: "https://gw.example.com/v1",
    }),
  );
  // 位置：模型行必须出现在「自定义 provider」小节里（小节标题之后），
  // 而不是通用区域——清单来自用户自己的服务，与 Base URL 是一组的。
  const sectionAt = text.indexOf("自定义 provider");
  assert.ok(sectionAt >= 0, "缺少「自定义 provider」小节");

  // 控件是**组合框**而不是下拉：有些服务的 /v1/models 里根本没有它的决策模型
  // （书生·端砚的 intern-decision-4b 就是），下拉会把用户卡死（issue #2）。
  const modelInput = controls.find(
    (node) => node.type === "input" && typeof node.props.list === "string",
  );
  assert.ok(modelInput !== undefined, "custom 的模型框应是可输入的组合框，而不是下拉");
  // 空串的语义不变 = 「不发送 model 字段」，由 placeholder 表达。
  assert.equal(modelInput.props.placeholder, "自动（不发送 model 字段）");
  assert.ok(
    text.indexOf(modelInput.props.placeholder) > sectionAt,
    "模型框应位于自定义 provider 区内",
  );
  // 文案：custom 没有「服务端默认」可言，不能出现那句误导的话。
  // 只看下拉候选本身（页面别处——如底部状态行——会回显状态里的模型字样，不算）。
  const optionTexts = [];
  (function collect(node) {
    if (node === null || node === undefined || typeof node !== "object") return;
    if (node.type === "option") {
      optionTexts.push((node.children ?? []).filter((c) => typeof c === "string").join(""));
    }
    for (const child of node.children ?? []) collect(child);
  })(tree);
  assert.equal(
    optionTexts.includes("自动（服务端默认）"),
    false,
    "custom 不应出现「服务端默认」的误导文案",
  );
  // 候选来自 datalist（点开输入框即见候选，仍可自由输入）。
  const datalist = findNode(tree, (node) => node.type === "datalist");
  assert.ok(datalist !== undefined, "组合框缺少候选列表（datalist）");
});

test("custom 手填模型名会写进它自己的条目（模型不在 /v1/models 列表里也能用）", async () => {
  const { controls } = await render(
    stateWith({
      provider: "custom",
      providerLabel: "custom",
      baseUrl: "",
      customBaseUrl: "https://gw.example.com/v1",
    }),
  );
  const modelInput = controls.find(
    (node) => node.type === "input" && typeof node.props.list === "string",
  );
  assert.ok(modelInput !== undefined, "custom 的模型框应是可输入的组合框");

  const stub = stubFetch();
  try {
    // 打字：先防抖落盘（文本框节奏），失焦再立即存一次。
    modelInput.props.onChange({ target: { value: "intern-decision-4b" } });
    modelInput.props.onBlur();
    await new Promise((resolve) => setTimeout(resolve, 0));
  } finally {
    stub.restore();
  }

  const configCall = stub.calls.find((item) => item.url.endsWith("/api/decision-engine/config"));
  assert.ok(configCall !== undefined, "手填模型名应自动落盘");
  const body = JSON.parse(configCall.init.body);
  // DEC-099：自定义 provider 的模型写在它自己的条目里（整份列表作为
  // customProviders 提交），不再是顶层 `customModel` 那一格。
  assert.equal(Object.hasOwn(body, "customModel"), false, "不该再写遗留的顶层模型字段");
  assert.equal(typeof body.customProviders, "string", "应提交整份自定义列表");
  const entries = JSON.parse(body.customProviders);
  assert.equal(
    entries[0].model,
    "intern-decision-4b",
    `模型应写进条目的 model，实际：${body.customProviders}`,
  );
  // 只写 custom 那一条：A 的模型名不能被写进 B 的格子。
  assert.equal(Object.hasOwn(body, "model"), false, "不该写遗留的模型字段");
  assert.equal(Object.hasOwn(body, "siliconflowModel"), false, "不该写其它 provider 的模型字段");
});

test("内置预设的模型行留在通用区域，自动项仍是「服务端默认」", async () => {
  const { text } = await render(stateWith({ provider: "systemone" }));
  const modelAt = text.indexOf("自动（服务端默认）");
  const apiKeyAt = text.indexOf("API Key");
  assert.ok(modelAt >= 0, "缺少模型下拉");
  assert.ok(apiKeyAt < 0 || modelAt < apiKeyAt, "非 custom 的模型行应留在通用区域（API Key 之前）");
});

// ===========================================================================
// 配置页重排（DEC-037）：四组、三条分隔线、改名与小字
// ===========================================================================
//
// 这一组钉的是**结构**，不是「某个词出现过」：
//
//   - 顺序用渲染树的**同级兄弟下标**断言，而不是 `text.includes`。文本收集
//     会把整棵树拍平，`includes` 能证明「在」，却证明不了「在哪」——把
//     分隔线挪到页头、或把滑块挪回 API Key 隔壁，`includes` 全是绿的。
//     去重后的拼接文本里大打折扣（页面上「Kev-4B」这类词多处出现时尤其糟）。
//   - 分隔线用 `key`（divider-1/2/3）定位，同时断言它**不是** rowLine 形状
//     ——那是「一行控件」的形状，拿来做分隔线会被读成空白控件，而且最后
//     那组「滑块不许被塞进 rowLine」的用例正好收集这个形状。
//   - 小字断言走**行内**定位：它必须在「使用免费模型」那一行的 rowText 里，
//     而不是碰巧出现在页面某处。

/**
 * 配置页里 configBody 的顶层元素顺序（按渲染树的同级兄弟下标）。
 *
 * `h(type, props, siteLink, tabBar, configBody)` 里的 configBody 是一个数组，
 * 桩的 `createElement` 会把 children `flat(Infinity)`，于是配置页各行**直接**
 * 成为页面根 div 的孩子，排在 siteLink / tabBar 之后。这里跳过那两个页面级
 * 节点，剩下的每块用它的标题文本或 key 认出来，返回 `Map<标识, 下标>`——
 * 后续断言比的是**下标**，不是字符串位置。
 */
function configBlocks(tree) {
  const PAGE_LEVEL_KEYS = new Set(["site-link", "tabs"]);
  const body = tree.children.filter(
    (child) => child !== null && child !== undefined && !PAGE_LEVEL_KEYS.has(child?.props?.key),
  );
  assert.ok(body.length > 10, `配置页主体行太少（${body.length}），渲染树形状变了？`);

  /**
   * 取一「行」的**标题**：row() 的形状是
   * `div > [div.rowText > [div.rowTitle, div.rowHint, div.rowNote], 控件]`，
   * 所以标题是「第一个孩子 → 第一个孩子」。整块容器（`tolerance` / custom /
   * points / actions）的第一孩子同样是标题节点，规则通用。
   *
   * 刻意**不**把整段 rowText 都拼进来：说明与小字会一起粘在标题后面，
   * 于是「使用免费模型」变成「使用免费模型关闭：…可能会失效」，按标题找就
   * 永远找不到。标题必须只取 rowTitle 那一个节点。
   */
  const titleOf = (node) => {
    const kids = Array.isArray(node.children) ? node.children : [];
    const head = kids[0];
    if (head === null || head === undefined) return "";
    const headKids = Array.isArray(head?.children) ? head.children : [];
    const text = collectText(headKids.length > 0 ? headKids[0] : head).join("");
    // 有些标题带**动态后缀**（「API Key」+「（已配置 …abcd）」由服务端下发的
    // key 末四位拼成）。截到第一个全角括号为止，剩下的才是稳定标题——
    // 否则这条断言会随夹具里 key 的提示文本变化而红。
    const cut = text.indexOf("（");
    return (cut >= 0 ? text.slice(0, cut) : text).trim();
  };

  const at = new Map();
  body.forEach((node, index) => {
    const key = typeof node.props?.key === "string" ? node.props.key : "";
    // 分隔线：有 divider-N 的 key，且没有子节点。
    if (key.startsWith("divider-")) {
      at.set(key, index);
      return;
    }
    const title = titleOf(node);
    if (title.length > 0) at.set(title, index);
    // 整块容器另外用自己的 key 记一份（custom / tolerance / points 等）。
    if (key.length > 0) at.set(`#${key}`, index);
  });
  return at;
}

/**
 * 取一块的下标。行优先按标题找（`Map` 里键是标题），找不到再按 key 找
 * （分隔线、整块容器）。
 */
function blockAt(at, label) {
  return at.has(label) ? at.get(label) : at.get(`#${label}`);
}

// ===========================================================================
// 配置页的五个 tab（「记录与展示」+「模型与统计」合并为一组，见 DEC-136）
// ===========================================================================
//
// 原「配置」大 tab 里的四个可折叠分组现在是四个**一级 tab**，与「统计与对比」
// 并排；DEC-119 又新增了独立的「任务档位」tab。这一组用例钉的是结构契约：
//
//   - tab 栏恰好五个按钮，顺序固定：连接方式 / 守卫行为 / 任务档位 /
//     记录与展示 / 统计与对比；
//   - 顶层导航是统一 segmented control：aria-pressed + aria-current="page" 标出当前项，点按钮走 setTab；
//   - 五组正文都挂在树里，只有非当前组带 `hidden`（切 tab 不丢草稿）；
//   - 每一组的内容仍归属正确的那一组（不是「页面上随便有这个字」）。

/** 递归收集某个节点的全部后代文本。 */
function textsOf(node, out = []) {
  if (node === null || node === undefined || node === false) return out;
  if (typeof node === "string" || typeof node === "number") {
    out.push(String(node));
    return out;
  }
  if (Array.isArray(node)) {
    for (const child of node) textsOf(child, out);
    return out;
  }
  if (typeof node === "object") textsOf(node.children, out);
  return out;
}

/** 找出配置页里所有分组 `<section>`（按出现顺序）。 */
function sectionsOf(tree) {
  const found = [];
  (function walk(node) {
    if (node === null || node === undefined || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const child of node) walk(child);
      return;
    }
    if (node.type === "section" && typeof node.props?.["data-section"] === "string") {
      found.push(node);
    }
    for (const child of node.children ?? []) walk(child);
  })(tree);
  return found;
}

/** 新版：section 自身就是正文容器（没有内部 section-body / 折叠标题）。 */
function bodyOf(section) {
  return section;
}

/** tab 栏里的按钮。 */
function tabButtons(tree) {
  const bar = findNode(tree, (node) => node.props?.key === "tabs");
  assert.ok(bar !== undefined, "找不到 tab 栏");
  return (bar.children ?? []).filter((child) => child?.type === "button");
}

const TAB_CONTRACT = [
  ["connection", "连接方式"],
  ["guard", "守卫行为"],
  ["taskTier", "任务档位"],
  ["record", "记录与展示"],
  ["stats", "统计与对比"],
];

test("配置页顶层是五个 tab：四组配置加统计（记录与展示合并模型项，紧邻统计与对比左侧）", async () => {
  const { tree } = await render(stateWith({}), { slots: { [SLOTS.decisions]: decisionsFixture } });
  const buttons = tabButtons(tree);
  assert.equal(buttons.length, 5, `应有 5 个 tab，实际 ${buttons.length}`);
  buttons.forEach((button, index) => {
    const [id, label] = TAB_CONTRACT[index];
    assert.equal(button.props.key, id, `第 ${index + 1} 个 tab 的 key 应为 ${id}`);
    assert.ok(
      textsOf(button).join("").includes(label),
      `第 ${index + 1} 个 tab 标题应为「${label}」，实际：${textsOf(button).join("")}`,
    );
  });
});

test("顶层导航是统一 segmented control：aria-pressed + aria-current=page 标出当前项，点击走 setTab", async () => {
  const { tree } = await render(stateWith({}), {
    slots: { [SLOTS.decisions]: decisionsFixture, [SLOTS.tab]: "guard" },
  });
  const bar = findNode(tree, (node) => node.props?.key === "tabs");
  assert.ok(bar !== undefined, "找不到顶层分段导航");
  for (const name of ["de-cfg__seg", "de-cfg__seg--block", "de-settings__tabs"]) {
    assert.ok((bar.props.className ?? "").split(/\s+/).includes(name), `顶层导航缺 ${name}`);
  }
  assert.equal(bar.props["data-seg-sliding"], "true");
  assert.equal(bar.props["data-seg-count"], "5");
  assert.equal(
    (bar.children ?? []).filter((child) => (child?.props?.className ?? "").split(/\s+/).includes("de-cfg__seg-thumb")).length,
    1,
    "顶层导航也只有一个滑动高亮块",
  );
  const buttons = tabButtons(tree);
  assert.equal(buttons.filter((button) => button.props["aria-pressed"] === true).length, 1, "恰好一个 tab 被 aria-pressed 标为选中");
  const current = buttons.filter((button) => button.props["aria-current"] === "page");
  assert.equal(current.length, 1, "恰好一个 tab 处于选中态");
  assert.equal(current[0].props.key, "guard", "选中的应是注入的 guard tab");
  assert.equal(current[0].props["aria-pressed"], true, "aria-current 与 aria-pressed 必须指向同一项");
  for (const button of buttons) {
    assert.ok((button.props.className ?? "").split(/\s+/).includes("de-cfg__seg-item"), "顶层 tab 必须复用 de-cfg__seg-item");
    assert.equal(Object.hasOwn(button.props, "aria-pressed"), true, "每个顶层 tab 都应有 aria-pressed");
    assert.equal(typeof button.props.onClick, "function", `${button.props.key} tab 应可点击`);
  }
});

test("默认只显示第一组（连接方式）：其余三组在树里但 hidden（切 tab 不丢草稿）", async () => {
  const { tree } = await render(stateWith({}), { slots: { [SLOTS.decisions]: decisionsFixture } });
  const sections = sectionsOf(tree);
  assert.equal(sections.length, 4, `应有 4 个配置分组正文，实际 ${sections.length}`);
  for (const section of sections) {
    const id = section.props["data-section"];
    assert.equal(
      section.props.hidden === true,
      id !== "connection",
      `${id} 的 hidden 状态应与当前 tab 一致`,
    );
    assert.ok((section.children ?? []).length > 0, `${id} 的正文不该是空壳`);
  }
});

test("每一项都归属正确的那一组（断言父子关系，不是「页面上有这个字」）", async () => {
  const { tree } = await render(stateWith({}), { slots: { [SLOTS.decisions]: decisionsFixture } });
  const sections = sectionsOf(tree);
  const byId = new Map(sections.map((section) => [section.props["data-section"], section]));

  const EXPECTED = {
    connection: ["使用免费模型", "服务提供方", "模型", "API Key", "生效端点", "密钥保存位置"],
    guard: ["启用守卫", "真正拦截", "人工审核比例", "决策模型参与点"],
    record: ["决策历史", "审批卡正文可读化", "思考模式", "匿名统计"],
    taskTier: ["参与方式", "判定时机", "关键/攻坚任务 · 模型组", "常规任务 · 模型组", "工具任务 · 模型组"],
  };

  for (const [id, labels] of Object.entries(EXPECTED)) {
    const section = byId.get(id);
    assert.ok(section !== undefined, `缺少分组 ${id}`);
    const bodyText = textsOf(bodyOf(section)).join("\n");
    for (const label of labels) {
      assert.ok(bodyText.includes(label), `分组「${id}」的正文应含「${label}」`);
    }
  }

  const CROSS = [
    ["启用守卫", "connection"],
    ["思考模式", "connection"],
    ["使用免费模型", "guard"],
    ["决策历史", "taskTier"],
    // 任务档位必须是独立 tab（DEC-119）：不得出现在守卫行为或模型与统计里。
    ["任务档位", "guard"],
    ["关键/攻坚任务 · 模型组", "guard"],
    ["关键/攻坚任务 · 模型组", "record"],
    ["思考模式", "taskTier"],
  ];
  for (const [label, wrongId] of CROSS) {
    const bodyText = textsOf(bodyOf(byId.get(wrongId))).join("\n");
    assert.equal(
      bodyText.includes(label),
      false,
      `「${label}」不该出现在「${wrongId}」组里`,
    );
  }
});

test("测试端点、状态信息与诊断结果都在连接方式 tab，页脚只保留保存状态（DEC-104）", async () => {
  // msg 槽注入的是点过「测试端点」之后 runTest 写入的结果，
  // 钉住的是「结果显示在哪」，不是测试逻辑本身。DEC-104 起连接方式是一级 tab。
  const { tree } = await render(stateWith({}), {
    slots: {
      [SLOTS.decisions]: decisionsFixture,
      [SLOTS.msg]: { ok: true, text: "端点连通 ✅\nprovider: test POST /v1 HTTP 200" },
    },
  });
  const sections = sectionsOf(tree);
  const byId = new Map(sections.map((section) => [section.props["data-section"], section]));
  const connectionBody = bodyOf(byId.get("connection"));
  // 递归收集（DEC-103：本地配置那一段包在 `.de-cfg__local` 里），顺序保持
  // 文档顺序——这条断言问的是「最后一项是谁」，不是「在第几层」。
  const connectionRows = [];
  const collectRows = (node) => {
    if (node === null || node === undefined || typeof node !== "object") return;
    if (Array.isArray(node)) {
      node.forEach(collectRows);
      return;
    }
    if (node.type === "div" && typeof node.props?.["data-field"] === "string") connectionRows.push(node);
    (node.children ?? []).forEach(collectRows);
  };
  collectRows(connectionBody);
  assert.ok(connectionRows.length > 0, "连接方式分组里没有配置项");
  assert.equal(
    connectionRows.at(-1)?.props?.["data-field"],
    "testEndpoint",
    "测试端点应是连接方式分组最后一项",
  );
  assert.ok(textsOf(connectionBody).join("\n").includes("测试端点"), "连接方式分组应有测试端点");

  // 状态信息（提供方 / 端点 / 模型 / 超时 / 请求次数 / 密钥来源）与诊断结果
  // 回答的都是「连的这家通不通」，和测试端点按钮是同一个问题的两面：
  // 配完地址与密钥，在这里看到当前生效的端点，点一下测试，结果就显示在旁边。
  // 留在页脚的话，分组一折叠用户就看不到刚测出来的结果了。
  const connectionText = textsOf(connectionBody).join("\n");
  assert.ok(connectionText.includes("超时"), "连接方式分组应有状态信息（超时 / 请求次数）");
  assert.ok(connectionText.includes("密钥来源"), "连接方式分组应有密钥来源状态");
  assert.ok(connectionText.includes("端点连通 ✅"), "测试结果应显示在连接方式分组里");

  // 页脚只回答「刚才存没存」。
  //
  // DEC-104 起正文与页脚是**根容器下并列的两个兄弟**：`.de-cfg` 装四个 tab
  // 的正文，页脚是它之后的独立一行（四个配置 tab 共用同一份页脚）。
  const rootKids = (tree.children ?? []).filter((child) => child !== null && child !== undefined);
  const bodiesAt = rootKids.findIndex(
    (child) => child?.type === "div" && child.props?.className === "de-cfg",
  );
  const footerAt = rootKids.findIndex(
    (child) => child?.type === "div" && child.props?.className === "de-cfg__footer",
  );
  assert.ok(bodiesAt >= 0, "没找到 .de-cfg 正文容器");
  assert.ok(footerAt >= 0, "没找到页脚容器");
  assert.ok(footerAt > bodiesAt, "页脚应排在正文之后");
  const footerText = textsOf(rootKids[footerAt]).join("\n");
  assert.ok(footerText.includes("改动即保存"), "页脚应有保存状态");
  assert.equal(footerText.includes("测试端点"), false, "测试端点不应仍在页脚里");
  assert.equal(footerText.includes("超时"), false, "状态信息不应留在页脚里");
  assert.equal(footerText.includes("端点连通 ✅"), false, "测试结果不应留在页脚里");
});

/**
 * 找到连接方式分组里某个 data-field 的行节点。
 */
function connectionRow(tree, field) {
  const sections = sectionsOf(tree);
  const byId = new Map(sections.map((section) => [section.props["data-section"], section]));
  const body = bodyOf(byId.get("connection"));
  // 在整组里递归找，而不是只看直接子元素：本地手动配置那些行从 DEC-103 起
  // 包在 `.de-cfg__local` 这个区域里（整块要能一起灰掉），层级多了一层。
  // 断言仍然限定在「连接方式分组内」，所以「这一行属于哪一组」照样钉住。
  return findNode(body, (child) => child?.type === "div" && child.props?.["data-field"] === field);
}

test("已配置 key 的 provider 在连接方式 tab 里显示删除配置按钮（DEC-080）", async () => {
  // 服务端下发的 keyStatus 是界面判断「这个 provider 有没有 key」的唯一依据：
  // 明文不回传，按钮不能靠 key 输入框的内容显示。
  const { tree } = await render(stateWith({}), {
    slots: { [SLOTS.decisions]: decisionsFixture },
  });
  const rowNode = connectionRow(tree, "deleteKey");
  assert.ok(rowNode !== undefined, "已配置 key 时连接方式分组应有删除配置行");
  const button = findNode(rowNode, (node) => node.type === "button");
  assert.ok(button !== undefined, "删除配置行应有一个按钮");
  assert.ok(
    textsOf(button).join("").includes("删除配置"),
    `按钮文案应为「删除配置」，实际：${textsOf(button).join("")}`,
  );
  // 删除的是密钥，不是整个 provider 配置：说明文字要说清。
  assert.ok(
    textsOf(rowNode).join("\n").includes("API Key"),
    "删除行应说明删的是该 provider 的 API Key",
  );
});

test("未配置 key 的 provider 不显示删除配置按钮（DEC-080）", async () => {
  const { tree } = await render(
    stateWith({
      provider: "siliconflow",
      keyStatus: {
        systemone: {
          configured: true, hint: "…abcd", refName: "TYPESAFE_API_KEY", keyField: "systemoneApiKey",
          source: "credentials", sourceLabel: "~/.dsh/.credentials.yaml 的 TYPESAFE_API_KEY",
        },
        siliconflow: {
          configured: false, hint: "", refName: "SILICONFLOW_API_KEY", keyField: "siliconflowApiKey",
          source: "none", sourceLabel: "未配置",
        },
        "siliconflow-intl": {
          configured: false, hint: "", refName: "SILICONFLOW_INTL_API_KEY", keyField: "siliconflowIntlApiKey",
          source: "none", sourceLabel: "未配置",
        },
        custom: {
          configured: false, hint: "", refName: "DECISION_ENGINE_CUSTOM_KEY", keyField: "customApiKey",
          source: "none", sourceLabel: "未配置",
        },
      },
    }),
    { slots: { [SLOTS.decisions]: decisionsFixture } },
  );
  // `connectionRow` 用 findNode 递归找，未命中时返回 null（不是 undefined）。
  assert.equal(
    connectionRow(tree, "deleteKey"),
    null,
    "未配置 key 时不应出现删除配置行——删一个不存在的东西只会让人困惑",
  );
});

test("点删除配置先确认，确认后发 DELETE /config/key 并带回 provider（DEC-080）", async () => {
  const { tree } = await render(stateWith({}), {
    slots: { [SLOTS.decisions]: decisionsFixture },
  });
  const rowNode = connectionRow(tree, "deleteKey");
  const button = findNode(rowNode, (node) => node.type === "button");
  // 测试里的 window.confirm 默认不存在：先装一个记录调用的桩。
  const confirms = [];
  const originalConfirm = globalThis.confirm;
  globalThis.confirm = (message) => {
    confirms.push(message);
    return false; // 第一次：取消，不应发请求。
  };
  const stub = stubFetch();
  try {
    button.props.onClick();
    assert.equal(confirms.length, 1, "删除前必须弹一次确认，避免误删正在用的 key");
    assert.ok(
      confirms[0].includes("API Key"),
      `确认文案要说清删的是什么，实际：${confirms[0]}`,
    );
    assert.equal(stub.calls.length, 0, "取消确认时不能发出任何删除请求");

    globalThis.confirm = () => true;
    button.props.onClick();
    const deleteCalls = stub.calls.filter(
      (call) => call.init?.method === "DELETE" && call.url.endsWith("/config/key"),
    );
    assert.equal(deleteCalls.length, 1, "确认后应恰好发一次 DELETE /config/key");
    const body = JSON.parse(deleteCalls[0].init.body);
    assert.equal(body.provider, "systemone", "必须告诉服务端删的是哪个 provider 的 key");
  } finally {
    stub.restore();
    globalThis.confirm = originalConfirm;
  }
});

test("切 tab 是 hidden 而不是卸载：控件草稿不会因为换组而丢（DEC-104）", async () => {
  const { tree } = await render(stateWith({}), { slots: { [SLOTS.decisions]: decisionsFixture } });
  const sections = sectionsOf(tree);
  // 非当前 tab 的正文必须仍是一个**有内容的**节点，只是 props.hidden = true。
  // 卸载会让 base URL 填到一半时一切归零（真实事故：切 tab 后草稿消失）。
  const hidden = sections.filter((section) => section.props.hidden === true);
  assert.ok(hidden.length > 0, "默认应有隐藏的组（其余三个 tab）");
  for (const section of hidden) {
    const id = section.props["data-section"];
    assert.ok((section.children ?? []).length > 0, `${id} 的正文内容应保留（不是空壳）`);
  }
  // 当前 tab 的正文不能 hidden。
  for (const section of sections) {
    if (section.props.hidden !== true) {
      assert.ok((section.children ?? []).length > 0, "当前 tab 的正文不该是空壳");
    }
  }
});
const EXPECTED_TONE = {
  connection: "business",
  guard: "warn",
  record: "success",
  model: "neutral",
  taskTier: "neutral",
};

test("每个分组带语义色调，四类颜色各不相同", async () => {
  const { tree } = await render(stateWith({}), { slots: { [SLOTS.decisions]: decisionsFixture } });
  for (const section of sectionsOf(tree)) {
    const id = section.props["data-section"];
    assert.ok(
      String(section.props.className).includes(`de-cfg__section--${EXPECTED_TONE[id]}`),
      `分组 ${id} 应带 --${EXPECTED_TONE[id]} 色调`,
    );
  }
});

test("旧的分隔线节点已全部移除（分组标题就是新的分隔，DEC-051）", async () => {
  const { tree } = await render(stateWith({}), { slots: { [SLOTS.decisions]: decisionsFixture } });
  const dividers = [];
  (function walk(node) {
    if (node === null || node === undefined || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const child of node) walk(child);
      return;
    }
    if (typeof node.props?.key === "string" && node.props.key.startsWith("divider-")) {
      dividers.push(node);
    }
    for (const child of node.children ?? []) walk(child);
  })(tree);
  assert.deepEqual(dividers, [], "分隔线应由分组标题取代，不该再留");
});

test("配置页与统计页的容器不限制最大宽度（DEC-040）", async () => {
  // 用户反馈：配置内容被框死在一个固定宽度里，比它宽的那部分要**手动左右拖**
  // 才看得到。关键在于这一层同时是 `overflowY: auto`——CSS 规范里，一个轴不是
  // visible 时另一个轴的 visible 按 auto 处理，所以 `maxWidth` 在这里不是「留白」，
  // 而是货真价实的一条横向滚动条。这条用例防的是有人把像素上限改回来。
  for (const tab of ["connection", "stats"]) {
    const { tree } = await render(stateWith({}), { slots: { [SLOTS.tab]: tab } });
    const style = tree.props.style ?? {};
    assert.ok(
      style.maxWidth === undefined || style.maxWidth === "none",
      `${tab} 页容器不应限制最大宽度，实际：${JSON.stringify(style.maxWidth)}`,
    );
    // 纵向滚动仍归这一层自己管（宿主那条链会长到内容高度，见 DEC-022）。
    assert.equal(style.overflowY, "auto", `${tab} 页容器应保留纵向滚动`);
  }
});

test("「使用免费模型」下面有一行小字「可能会失效」，且就在这一行里（DEC-037）", async () => {
  const { tree } = await render(stateWith({}));
  const row = findNode(tree, (item) => {
    const children = Array.isArray(item?.children) ? item.children : [];
    const head = children[0];
    return head !== undefined && head !== null && collectText(head).includes("使用免费模型");
  });
  assert.ok(row !== null && row !== undefined, "没有找到「使用免费模型」这一行");
  const rowText = row.children[0];
  const lines = collectText(rowText);
  const noteIndex = lines.indexOf("可能会失效");
  assert.ok(noteIndex >= 0, `小字不在「使用免费模型」的 rowText 里；实际：${JSON.stringify(lines)}`);
  // 标题 → 说明（serverHint）→ 小字：小字必须排在说明**之后**，不能抢在
  // 说明前面（那句说明才是「这个开关干什么」，小字是它的风险注脚）。
  assert.ok(
    noteIndex > lines.indexOf("使用免费模型"),
    "小字应排在标题之后",
  );
  // 而且它只出现一次（不是页面上某个别的地方也有这个词）。
  assert.equal(lines.filter((line) => line === "可能会失效").length, 1, "「可能会失效」在行内出现了多次");
});


// ------------------------------------------- 使用免费模型（DEC-030；原名「跟随服务端下发」，DEC-037 改名）

// 这一组测的是「服务端下发的值真的用上了，且没有一次把明文 key 送到界面上」。
// 前者靠文案断言（界面显示的就是生效值）；后者只能靠**反断言**——
// 用一个醒目的假 key 铺满所有下发字段，然后确认整棵树里找不到它。

/** 一份「服务端已下发」的 status 片段。 */
function serverProviderWith(over) {
  return {
    enabled: true,
    active: true,
    endpoint: "https://cdn.zuos.us/dsh-market/decision-config-free.json",
    label: "服务端下发",
    status: "ready",
    usable: true,
    error: "",
    keyHint: "…1234",
    baseUrl: "https://api.example.com/v1",
    model: "Kev-4B",
    endpointStyle: "systemone",
    fetchedAt: Date.UTC(2026, 10, 3, 6, 30),
    expiresAt: Date.UTC(2026, 10, 3, 6, 40),
    expired: false,
    ...over,
  };
}

test("「使用免费模型」开关默认关，且说明用的是本地配置", async () => {
  // 默认关是产品约束（不是风格）：装了插件的人可能已经在用自己的 key，
  // 默认开启会把他们悄悄换成服务商的账号，而他们只会看到「key 好像失效了」。
  const { text, tree } = await render(stateWith({}));
  assert.ok(text.includes("使用免费模型"), `缺少开关行：\n${text.slice(0, 600)}`);
  const toggle = toggleOfRow(tree, "使用免费模型");
  assert.ok(toggle !== undefined, "没有找到「使用免费模型」的开关控件");
  assert.equal(toggle.props["aria-pressed"], false, "开关默认必须是关");
  assert.ok(
    text.includes("关闭：使用下方的本地配置（与现在完全一致）"),
    `关闭时未说明回落行为：\n${text.slice(0, 600)}`,
  );
  // 关着的时候不该有「重新获取」——它此时什么也不会改变。
  assert.equal(hasButtonLabeled(tree, "重新获取"), false, "关闭时不该出现「重新获取」按钮");
});

test("服务端下发生效时显示地址、模型与 key 末四位，且树里没有明文 key", async () => {
  const { text, tree } = await render(
    stateWith({
      // 生效值来自服务端：面板的这两行本来就取「生效值」。
      baseUrl: "https://api.example.com/v1/systemone",
      model: "Kev-4B",
      keyHint: "…1234",
      serverProvider: serverProviderWith({}),
    }),
  );
  // 一行说明就够：地址 + 模型 + key 末四位 + 来源角标。
  assert.ok(text.includes("https://api.example.com/v1"), `未显示下发地址：\n${text.slice(0, 600)}`);
  assert.ok(text.includes("Kev-4B"), "未显示下发模型");
  assert.ok(text.includes("…1234"), "未显示 key 末四位");
  assert.ok(text.includes("（地址与密钥来自服务端下发）"), "生效端点行缺少来源角标");
  assert.ok(hasButtonLabeled(tree, "重新获取"), "开启时应出现「重新获取」按钮");
});

test("服务端不可用时说明原因，并明确已回落到本地配置", async () => {
  // 「静默回落」的代价是用户不知道发生了什么；所以回落本身可以静默，
  // 但**必须有地方说**——否则一次下发失败会表现成「key 突然不管用了」。
  const { text } = await render(
    stateWith({
      serverProvider: serverProviderWith({
        active: false,
        status: "error",
        usable: false,
        error: "服务端返回 HTTP 404",
      }),
    }),
  );
  assert.ok(
    text.includes("服务端不可用：服务端返回 HTTP 404；已回落到本地手动配置"),
    `未说明回落与原因：\n${text.slice(0, 700)}`,
  );
});

test("下发值过期时额外说明「已过期」", async () => {
  // 过期与「从没取到」是两件事：前者说明这台机器曾经正常工作过，
  // 排查方向是网络/服务端；后者更像是从没配对过。文案必须区分。
  const { text } = await render(
    stateWith({
      serverProvider: serverProviderWith({ active: false, status: "error", usable: false, expired: true }),
    }),
  );
  assert.ok(text.includes("（服务端下发的值已过期）"), `未提示过期：\n${text.slice(0, 700)}`);
});

test("「重新获取」发的是 POST /server-provider，不是又存一次配置", async () => {
  // 它表达的是「现在就要一份新的下发值」，而不是「保存当前表单」。
  // 发成 PUT /config 会看起来什么都没变（服务端按缓存决定拉不拉）。
  const { tree } = await render(stateWith({ serverProvider: serverProviderWith({}) }));
  const button = findNode(
    tree,
    (node) =>
      node.type === "button" && collectText(node).join("").includes("重新获取"),
  );
  assert.ok(button !== null && button !== undefined, "没有找到「重新获取」按钮");

  const stub = stubFetch();
  try {
    button.props.onClick();
    await new Promise((resolve) => setTimeout(resolve, 0));
  } finally {
    stub.restore();
  }
  const call = stub.calls.find((item) => item.url.endsWith("/api/decision-engine/server-provider"));
  assert.ok(call !== undefined, `应 POST /server-provider，实际：${stub.calls.map((c) => c.url).join(", ")}`);
  assert.equal(call.init.method, "POST", "强制刷新应走 POST");
});

test("服务端生效时，手动输入 key 与 provider 按钮都还在（手动方案不变）", async () => {
  // 这条是 DEC-030 的验收核心之一：新功能**不得**以任何方式削弱手工路径。
  // 不 disable、不隐藏——服务端一旦不可用，用户要靠这些控件自己救场。
  const { tree } = await render(stateWith({ serverProvider: serverProviderWith({}) }));
  const keyInput = findNode(tree, (node) => node.type === "input" && node.props.type === "password");
  assert.ok(keyInput !== null && keyInput !== undefined, "服务端生效时 API Key 输入框被隐藏了");
  const grid = findNode(tree,
    (node) => (node.props?.className ?? "").split(/\s+/).includes("de-cfg__provider-grid"));
  assert.ok(grid !== undefined, "服务端生效时 provider 按钮网格消失");
  const pressed = findNode(grid, (node) => node.type === "button" && node.props?.["aria-pressed"] === true);
  assert.ok(pressed !== undefined, "服务端生效时没有高亮的 provider 按钮（不再回显当前值）");
});

test("播开关会 PUT /config 且带上 serverProvider: true", async () => {
  const { tree } = await render(stateWith({}));
  const toggle = toggleOfRow(tree, "使用免费模型");
  assert.ok(toggle !== undefined, "没有找到「使用免费模型」的开关");

  const stub = stubFetch();
  try {
    toggle.props.onClick();
    await new Promise((resolve) => setTimeout(resolve, 0));
  } finally {
    stub.restore();
  }
  const call = stub.calls.find((item) => item.url.endsWith("/api/decision-engine/config"));
  assert.ok(call !== undefined, `应 PUT /config，实际：${stub.calls.map((c) => c.url).join(", ")}`);
  const body = JSON.parse(call.init.body);
  assert.equal(body.serverProvider, true, `patch 应带上 serverProvider: true，实际：${call.init.body}`);
});

test("即使服务端误把明文 key 塞进响应，界面也不会显示它", async () => {
  // 界面这一侧的最后一道闸。服务端的契约里只有 keyHint，但契约是靠人守的；
  // 这里模拟「后端某天顺手多回了 key 字段」，确认渲染路径不会把它带出来——
  // 面板文本会进日志、截图、用户复制，明文一旦出现在这里就不再可控。
  const LEAK = "sk-LEAK-CANARY-9f8e7d6c5b4a";
  const { text } = await render(
    stateWith({
      serverProvider: { ...serverProviderWith({}), key: LEAK, apiKey: LEAK },
    }),
  );
  assert.equal(text.includes(LEAK), false, `明文 key 泄漏到了面板文本里：\n${text.slice(0, 800)}`);
});


// ===========================================================================
// 人工审核比例（DEC-035）：四段滑块
// ===========================================================================
//
// 这一组防的是「控件存在但用户用不了 / 看见的是内部 id / 点了不落盘」。
// 同时守一条曾经的**真实回归**：滑块曾经只在服务端下发 `tolerance` 时渲染，
// 后端一旦漏配（少拼一个字段），界面上就整块消失、用户以为功能被砍掉了。
// 所以「无数据时安静消失」与「有数据时四个段都在」必须同时钉住。

/** 收集渲染树里所有 button 节点的显示文字。 */
function buttonLabels(node, out = []) {
  if (node === null || node === undefined || node === false) return out;
  if (typeof node !== "object") return out;
  if (node.type === "button") {
    const parts = [];
    const walk = (child) => {
      if (child === null || child === undefined || child === false) return;
      if (typeof child === "string" || typeof child === "number") {
        parts.push(String(child));
        return;
      }
      (child.children ?? []).forEach(walk);
    };
    walk(node);
    if (parts.join("").length > 0) out.push(parts.join(""));
  }
  (node.children ?? []).forEach((child) => buttonLabels(child, out));
  return out;
}

test("配置页渲染四段滑块，且四个段依次是 自治 / 轻松 / 默认 / 谨慎", async () => {
  const { tree, text, controls } = await render(stateWith({}), {
    slots: { [SLOTS.decisions]: decisionsFixture },
  });

  assert.ok(text.includes("人工审核比例"), `配置页缺少「人工审核比例」这一行：\n${text.slice(0, 800)}`);

  // 四段必须都在。用「包含」而不是「等于」：标签带语义尾注
  //（「轻松（只问最前 1%）」），那正是让用户看懂「往右更常问」的那半句。
  const labels = buttonLabels(tree);
  const segment = (name) => labels.some((label) => label.includes(name));
  for (const name of ["自治", "轻松", "默认", "谨慎"]) {
    assert.ok(segment(name), `滑块缺少「${name}」段；实际按钮文字：${JSON.stringify(labels)}`);
  }

  // 比例说明必须出现在轨道下方那一行——它取代了原本挤在落点上的尾注
  //（落点放不下「轻松（只问最前 1%）」，窄面板里只能换行叠成一团；容器自 DEC-040
  //  起不再限宽，但窗口窄的时候这条照样成立）。
  // 断言「当前档位」这一行：默认档不按比例，所以说的是模型自己的判断。
  assert.ok(
    text.includes("默认：按决策模型自己的判断"),
    `应说明当前档位的语义，实际：\n${text.slice(0, 900)}`,
  );
});

test("滑块不是下拉菜单：四档不是 select 的选项", async () => {
  // 用户明确要求「不要 dropdown menu，要 segmented slider」。
  // 这条防的是有人图省事把滑块换回 select——那样四个档位会被压成
  // 四个互不相干的选项，「往右更保守」这层语义就没了。
  const { controls, text } = await render(stateWith({}), {
    slots: { [SLOTS.decisions]: decisionsFixture },
  });
  const selectOptionTexts = controls
    .filter((node) => node.type === "select")
    .flatMap((node) => (node.children ?? []).filter((child) => child?.type === "option"))
    .map((node) => collectText(node).join(""));
  for (const name of ["自治", "轻松", "谨慎"]) {
    assert.ok(
      !selectOptionTexts.some((option) => option.includes(name)),
      `「${name}」不应出现在 select 的选项里（要求是分段滑块，不是下拉）`,
    );
  }
});

test("当前档位被打勾（aria-pressed），其余为 false", async () => {
  // 无障碍与「我到底选了哪个」都靠它：只靠颜色的话，色觉障碍用户与
  // 深浅色主题下都读不出来。
  const { tree } = await render(stateWith({}), {
    slots: {
      [SLOTS.decisions]: { ...decisionsFixture, tolerance: toleranceFixture({ level: "relaxed" }) },
    },
  });
  // 只扫人工审核比例那一块：新加的 provider / 模型 / 存储 grid 按钮也用
  // aria-pressed，且 `.credentials.yaml（默认）` 含「默认」二字，全局扫会误命中。
  const tolerance = findNode(tree, (node) => node.props?.key === "tolerance");
  assert.ok(tolerance !== undefined, "缺少人工审核比例区块");
  const pressed = [];
  const walk = (node) => {
    if (node === null || typeof node !== "object") return;
    if (node.type === "button" && node.props?.["aria-pressed"] !== undefined) {
      const label = collectText(node).join("");
      if (["自治", "轻松", "默认", "谨慎"].some((name) => label.includes(name))) {
        pressed.push({ label, pressed: node.props["aria-pressed"] });
      }
    }
    (node.children ?? []).forEach(walk);
  };
  walk(tolerance);
  assert.equal(pressed.length, 4, `应有四个带 aria-pressed 的段，实际 ${pressed.length}`);
  const active = pressed.filter((item) => item.pressed === true);
  assert.equal(active.length, 1, `只能有一个选中段，实际 ${JSON.stringify(active)}`);
  assert.ok(active[0].label.includes("轻松"), `选中段应为轻松，实际 ${active[0].label}`);
});

test("服务端不下发 tolerance 时，配置页照常渲染且不出现滑块（曾经的回归）", async () => {
  // 这是一条**回归守卫**：滑块渲染的条件里带了 `decisions?.tolerance`
  // 判断，后端漏拼这个字段时控件会整块消失。只要页面不崩、其它字段还在，
  // 这个降级是可接受的——但绝不能整页报错。
  const withoutTolerance = {
    points: decisionsFixture.points,
    modes: decisionsFixture.modes,
    cache: decisionsFixture.cache,
  };
  const { text } = await render(stateWith({}), {
    slots: { [SLOTS.decisions]: withoutTolerance },
  });
  assert.ok(!text.includes("人工审核比例"), "没有下发数据时不该画出滑块");
  // 页面其余部分必须仍在（证明是「少了一块」，不是「整页挂了」）。
  assert.ok(text.includes("启用守卫"), `页面其它内容应正常，实际：\n${text.slice(0, 600)}`);
});

test("校准脚注：未就绪时写「校准中 n/50」，就绪后写实际阈值", async () => {
  // 冷启动与「设置失效」在界面上必须能区分开。用户看到「校准中 0/50」
  // 就知道是样本不够，而不是以为滑块没生效。
  const notReady = await render(stateWith({}), {
    slots: {
      [SLOTS.decisions]: {
        ...decisionsFixture,
        tolerance: toleranceFixture({
          level: "relaxed",
          calibration: {
            ...toleranceFixture().calibration,
            samples: 12,
            ready: false,
            fallbackSeverity: 0.6,
          },
        }),
      },
    },
  });
  assert.ok(notReady.text.includes("校准中 12/50"), `未就绪时应写明进度，实际：\n${notReady.text.slice(0, 900)}`);

  const ready = await render(stateWith({}), {
    slots: {
      [SLOTS.decisions]: {
        ...decisionsFixture,
        tolerance: toleranceFixture({
          level: "relaxed",
          calibration: {
            ...toleranceFixture().calibration,
            samples: 120,
            ready: true,
            threshold: 0.4321,
          },
        }),
      },
    },
  });
  assert.ok(ready.text.includes("已按这个模型校准"), `就绪后应写已校准，实际：\n${ready.text.slice(0, 900)}`);
  assert.ok(ready.text.includes("0.432"), `应显示出实际阈值，实际：\n${ready.text.slice(0, 900)}`);
});


test("滑块独占一整行，没被塞进 rowLine 的右半边（真机竖排事故的回归守卫）", async () => {
  // 事故现场：滑块被当成 row() 的**右侧控件**放进 `rowLine`（一个
  // `justify-content: space-between` 的两列布局）。四段在里面各自
  // `flex: 1 1 0` + `minWidth: 0`，被压到每个只有一个字宽，中文标签逐字
  // 换行，四个段叠成一团竖排，整个页面看着像坏了。
  //
  // 因此这里断言两件事：
  //   1. 滑块**不在**任何 rowLine 容器里（它自成一块 `toleranceSection`）；
  //   2. 四个落点都带 `de-tolerance__stop` 类，且 CSS 用 `white-space: nowrap`
  //      钉住「标签永不换行」——DEC-088 之后样式从内联搬到了样式源，
  //      所以这条从「检查 inline style」改成「检查类名 + 样式源」。
  const { tree } = await render(stateWith({}), {
    slots: { [SLOTS.decisions]: decisionsFixture },
  });

  // 收集「段按钮」：只在人工审核比例区块内找，避免把新 grid 按钮（也带
  // aria-pressed，且 `.credentials.yaml（默认）` 含「默认」）算进来。
  const NAMES = ["自治", "轻松", "默认", "谨慎"];
  const stopButtons = [];
  const rowLineContainers = [];
  const tolerance = findNode(tree, (node) => node.props?.key === "tolerance");
  assert.ok(tolerance !== undefined, "缺少人工审核比例区块");
  const walk = (node, ancestors) => {
    if (node === null || node === undefined || typeof node !== "object") return;
    const style = node.props?.style ?? {};
    // 事故的形状专指 `rowLine`：两列 space-between，且**没有** relative 定位
    // ——滑块自己的轨道也用 space-between 来等距排列四个落点，但它是
    // `position: relative`（为轨道细线提供定位上下文），是正当用法。
    if (
      style.justifyContent === "space-between"
      && style.display === "flex"
      && style.position !== "relative"
    ) {
      rowLineContainers.push(node);
    }
    if (node.type === "button" && node.props?.["aria-pressed"] !== undefined) {
      const label = collectText(node).join("");
      if (NAMES.some((name) => label.includes(name))) stopButtons.push(node);
    }
    (node.children ?? []).forEach((child) => walk(child, [...ancestors, node]));
  };
  walk(tolerance, []);

  assert.equal(stopButtons.length, 4, `应有四个落点按钮，实际 ${stopButtons.length}`);
  for (const button of stopButtons) {
    const className = button.props.className ?? "";
    assert.ok(
      className.split(/\s+/).includes("de-cfg__seg-item"),
      "落点必须带 de-cfg__seg-item 类，与密钥保存位置共用分段控件（DEC-110）",
    );
  }
  // DEC-144：标签超过段宽时多行显示（不再 nowrap）；等宽 grid 防止中文逐字竖排。
  const css = readFileSync(new URL("../lib/client.config.css", import.meta.url), "utf8");
  assert.match(css, /\.de-cfg__seg-item\s*\{[^}]*white-space:\s*normal/,
    "超宽档位标签必须允许换行");
  assert.match(css, /\.de-cfg__seg-item\s*\{[^}]*overflow-wrap:\s*anywhere/,
    "长标签必须能断行，不能撑破等宽轨道");
  assert.doesNotMatch(css, /\.de-cfg__seg--block \.de-cfg__seg-item[^{}]*\{[^}]*white-space:\s*nowrap/,
    "块级分段不再强制单行");

  /**
   * 深色主题下原生 select 弹层的两条规则（DEC-091）。
   *
   * 防的是「只补一半」：只给 option 上色会得到「深色行 + 白色外框」，
   * 只设 color-scheme 会得到白底白字；两条必须同时存在。
   *
   * 同时钉住 fallback：只写 var(--x) 不给兜底色，宿主令牌一旦缺失就
   * 退化成这次 bug 的形态（不可读），所以两处都必须带 Canvas / CanvasText。
   */
  assert.match(css, /\.de-settings select\s*\{[^}]*color-scheme:\s*var\(--de-select-scheme,\s*light dark\)/,
    "select 必须跟随宿主主题的 color-scheme（弹层外框与滚动条按它绘制）");
  assert.match(
    css,
    /\.de-settings select option\s*\{[^}]*background-color:\s*var\(--dsw-alias-bg-layer-2,\s*Canvas\)/,
    "option 必须有自带的不透明底色，且 fallback 到 Canvas",
  );
  assert.match(
    css,
    /\.de-settings select option\s*\{[^}]*color:\s*var\(--dsw-alias-label-primary,\s*CanvasText\)/,
    "option 必须有主文本色，且 fallback 到 CanvasText",
  );

  // 每个落点都不能落在 rowLine 里（那就是事故的形状）。
  for (const line of rowLineContainers) {
    const texts = collectText(line).join("");
    assert.ok(
      !NAMES.every((name) => texts.includes(name)),
      `四个段不该整组出现在 rowLine（两列布局）里；这里出现了：${texts.slice(0, 200)}`,
    );
  }
});

// ---------------------------------------------------------------- 统计页图表

/**
 * 一份最小的图表模块替身。
 *
 * 用它而不是真的 microcharts：渲染测试要验证的是「统计页有没有把数据
 * 交给图型、失败时会不会降级」，不是第三方库画得对不对（那由库自己的
 * 测试与我们的 chunk 自检负责）。替身让这些断言不依赖一个 24 KB 的产物，
 * 也不会因为库升级改了几何就让整个 UI 套件变红。
 *
 * 每个组件都把自己的入参摊成一个可断言的节点，于是测试能直接问
 * 「Sparkline 拿到的 data 是不是服务端那条序列」。
 */
function chartStub(name) {
  const Stub = function Stub() {
    return null;
  };
  // 标记在函数对象上：渲染树里的节点 type 就是这个函数本身
  // （createElement 不把函数换成字符串），所以靠标记识别图型，
  // 而不是靠 type 的形状。
  Stub.__chart = name;
  return Stub;
}

const chartsFixture = {
  Sparkline: chartStub("Sparkline"),
  SparkBar: chartStub("SparkBar"),
  MiniBar: chartStub("MiniBar"),
  SegmentedBar: chartStub("SegmentedBar"),
  Bullet: chartStub("Bullet"),
  Delta: chartStub("Delta"),
  MicroDonut: chartStub("MicroDonut"),
};

/** 在渲染树里按 type 找节点（替身组件的 type 是字符串，便于断言）。 */
function findAllByType(node, chartName, out = []) {
  if (node === null || node === undefined || node === false) return out;
  if (Array.isArray(node)) {
    for (const child of node) findAllByType(child, chartName, out);
    return out;
  }
  if (typeof node !== "object") return out;
  if (typeof node.type === "function" && node.type.__chart === chartName) out.push(node);
  findAllByType(node.children, chartName, out);
  findAllByType(node.props?.children, chartName, out);
  return out;
}

/** 带时间序列的统计结果（走势图需要它）。 */
function statsWithSeries(over) {
  return statsWith({
    series: {
      bucket: "hour",
      buckets: ["2026-11-10T09", "2026-11-10T10", "2026-11-10T11"],
      series: {
        requests: [3, 0, 4],
        inputTokens: [600, 0, 900],
        outputTokens: [90, 0, 120],
        durationMs: [3000, 0, 4000],
        allow: [2, 0, 1],
        ask: [1, 0, 1],
        reject: [0, 0, 2],
        none: [0, 0, 0],
      },
      total: 3,
    },
    ...over,
  });
}

/**
 * 同一份序列，再补上服务端的 `series.nowIndex`（「第一个还没开始的桶」的下标）。
 *
 * `undefined` 走「字段根本不存在」那条路——那是老服务端的样子，必须和现在
 * 一模一样，所以这里不是「传个 null 占位」，而是整个键都不写。
 */
function statsWithSeriesFuture(nowIndex) {
  const base = statsWithSeries({});
  const series = { ...base.series };
  if (nowIndex !== undefined) series.nowIndex = nowIndex;
  return { ...base, series };
}

/**
 * 取走势图里我们自己画的那条虚线（`data-mc-ink="muted"` 的 path 子节点）。
 *
 * 子节点在 `props.children` 上：`renderTrend` 是把 path 放进 Sparkline 的
 * props 对象的，替身组件不展开子树，所以只能顺着 props 取。
 */
function dashedChildOf(sparklineNode) {
  const kids = [sparklineNode?.children ?? [], sparklineNode?.props?.children ?? []].flat(Infinity);
  return kids.find(
    (child) =>
      child !== null &&
      typeof child === "object" &&
      child.type === "path" &&
      child.props?.["data-mc-ink"] === "muted",
  );
}

/**
 * 把路径 `d` 解析回顶点数组。
 *
 * 分隔规则照 microcharts 自己那一套：每段各起一个 `M`，段内用 `" L"` 连接，
 * 段与段之间用一个空格。写错分隔符的话浏览器整条路径解析失败，
 * 表现是「虚线根本不出现且不报错」，所以这里也按同一规则解析。
 */
function parsePathVertices(d) {
  return String(d)
    .split("M")
    .filter((segment) => segment !== "")
    .flatMap((segment) =>
      segment.split(" L").map((pair) => {
        const [x, y] = pair.trim().split(" ").map(Number);
        return { x, y };
      }),
    );
}

/** 走势图里「请求次数」那一张（三条序列里 data[0] === 3 的那条）。 */
function requestsTrend(tree) {
  return findAllByType(tree, "Sparkline").find(
    (node) => node.props.data?.length === 3 && node.props.data?.[0] === 3,
  );
}

test("图表：有图表模块时，走势图拿到服务端那条序列", async () => {
  // 关键断言是「图里画的就是表里那个数」：走势图的 data 必须与服务端
  // 下发的序列**逐点相同**，不能在渲染层再算一遍（那会出现图与表对不上）。
  const { tree } = await render(stateWith({}), {
    slots: {
      [SLOTS.tab]: "stats",
      [SLOTS.stats]: statsWithSeries({}),
      19: chartsFixture,
    },
  });
  const sparklines = findAllByType(tree, "Sparkline");
  assert.ok(sparklines.length >= 1, "统计页应渲染走势图");
  const requests = sparklines.find((node) => node.props.data?.join(",") === "3,0,4");
  assert.ok(requests !== undefined, "请求次数走势应原样使用服务端序列（含空桶 0）");
});

test("图表：区间尾部有未来段时，未来点在 data 里置 null、虚线段自己画", async () => {
  // 区间上界常常延伸到未来（today → 次日 0 点、year → 年末），尾部那些桶恒为 0。
  // 现在要求：过去段维持原样，未来段用淡色虚线。做法是把交给库的 data 在未来
  // 索引处置 null（库把非有限值当断点，线停在边界，hover/键盘也跳过未来的桶），
  // 虚线段由我们塞进 Sparkline 的 children。
  const { tree, text } = await render(stateWith({}), {
    slots: {
      [SLOTS.tab]: "stats",
      [SLOTS.stats]: statsWithSeriesFuture(2),
      19: chartsFixture,
    },
  });
  const requests = requestsTrend(tree);
  assert.ok(requests !== undefined, "请求次数走势图应在");

  // ① 交给库的序列：下标 2（还没开始的桶）必须是 null，前两点原样不动。
  //    null 而不是 0：0 会被库当成真实读数画出来、也会被 hover 念出来。
  assert.deepEqual(requests.props.data, [3, 0, null], "未来索引处置 null，实线停在边界");

  // ② 值域必须由我们显式传，而且**按原始序列**算：库拿 null 化之后的
  //    [3, 0, null] 自己算会得到 [0, 3]，过去段的坡度就因「后面挂了几格未来」
  //    被偷偷改掉，实线与虚线也不是同一套缩放。这里必须仍是 [0, 4]。
  assert.deepEqual(requests.props.domain, [0, 4], "值域含未来段的值，形状不因 null 化而变");

  // ③ 顶点数 = 桶数：库默认 maxPoints 200，超过就 min/max 抽稀，
  //    长区间（year + 日桶）上虚线会和实线错开好几个桶。
  assert.equal(requests.props.maxPoints, 3, "关抽稀：虚线与实线逐桶对应");

  // ④ 虚线段本体。
  const dashed = dashedChildOf(requests);
  assert.ok(dashed !== undefined, '应有一个 data-mc-ink="muted" 的 path 子节点');
  assert.equal(dashed.props["data-mc-ink"], "muted", "淡色/虚线/略细全靠这条 ink 规则");
  const vertices = parsePathVertices(dashed.props.d);
  // 覆盖 [futureFrom - 1, length - 1]：**从最后一个已发生的点起笔**，
  // 否则虚线与实线之间会留一段肉眼可见的缺口。
  // 数字来自这套布局：pad 2、x = 2 + i*(258-2)/(3-1) → 2 / 130 / 258；
  // y = 32 + (v - 0)*(2 - 32)/(4 - 0)。与库自己算的顶点是否逐位相同，
  // 由 test/client-charts-chunk.test.js 拿真实产物锁定（这里只断言接线位置）。
  assert.equal(vertices.length, 2, `虚线应有两个顶点，实际 d=${dashed.props.d}`);
  assert.deepEqual(vertices[0], { x: 130, y: 32 }, "起笔 = 最后一个已发生的桶（下标 1，值 0）");
  // 下标 2 在这份夹具里故意给了 4（真实数据里未来桶恒为 0）。这一条顺带锁住
  // 一个性质：虚线画的是**序列里的真实值**，不是把未来段一律拉平到 0——
  // 所以它必须落在 y=2（4 的顶点），而不是贴底的 32。
  assert.deepEqual(vertices[1], { x: 258, y: 2 }, "延伸到最后一个桶（下标 2，值 4 → y=2）");

  // ⑤ 文案：读者必须知道虚线是什么，读屏用户也一样。
  assert.ok(
    text.includes("虚线段是区间内还没到的时间，不计入读数。"),
    "说明行应在有未来段时出现",
  );
  assert.ok(
    String(requests.props.summary).includes("虚线为未来 1 个桶"),
    `无障碍摘要应说明虚线含义，实际：${requests.props.summary}`,
  );
});

test("图表：区间全零（没有任何数据）时不该出现「虚线段…」那句说明", async () => {
  // 真机场景：本月一条记录都没有，但区间上界是月末，服务端照样给出
  // nowIndex=11（第一个还没开始的桶）。此时 `renderTrend` 会在 hasData
  // 为 false 时**直接返回「本区间没有数据」占位**——图上没有线，自然也没有
  // 虚线。而说明行的判据只看「区间里有没有未来桶」，于是会渲染出一句
  // 「虚线段是区间内还没到的时间」——**描述一个不存在的东西**。
  //
  // 口径：「有没有虚线」是**渲染出来的图**的事实，不是区间的事实。
  // 说明行必须跟着图走，否则它就是在讲屏幕上并不存在的东西。
  const allZero = statsWith({
    series: {
      bucket: "hour",
      buckets: ["2026-11-10T09", "2026-11-10T10", "2026-11-10T11"],
      series: {
        requests: [0, 0, 0],
        inputTokens: [0, 0, 0],
        outputTokens: [0, 0, 0],
        durationMs: [0, 0, 0],
        allow: [0, 0, 0],
        ask: [0, 0, 0],
        reject: [0, 0, 0],
        none: [0, 0, 0],
      },
      total: 3,
      nowIndex: 2,
    },
  });
  const { tree, text } = await render(stateWith({}), {
    slots: { [SLOTS.tab]: "stats", [SLOTS.stats]: allZero, 19: chartsFixture },
  });
  // 图确实没画出来（走的是占位那句），所以虚线说明也不该出现。
  assert.equal(
    findAllByType(tree, "Sparkline").length,
    0,
    "全零区间不该画折线图（贴底的直线会被误读成一直很平稳）",
  );
  assert.ok(text.includes("本区间没有数据"), "应显示「没有数据」占位");
  assert.ok(
    !text.includes("虚线段是区间内还没到的时间"),
    "图上没有虚线，就不该有一句解释虚线的说明",
  );
});

test("图表：没有未来段时（字段缺失 / 越界 / 非数字 / 整段未来）行为与旧版逐点相同", async () => {
  // 向后兼容是硬要求：老服务端响应里没有 nowIndex，非法值一律当作「没有未来段」。
  // 做错的表现都不是「报错」而是「画了不该画的线」——比如把整段历史画成虚线，
  // 读者会以为这段时间根本没有请求。
  const cases = [
    ["字段缺失（老服务端）", undefined],
    ["nowIndex === buckets.length（没有未来段）", 3],
    ["nowIndex === 0（整段都在未来，没有已发生的点可以起笔）", 0],
    ["字符串数字", "2"],
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["小数", 1.5],
    ["负数（越界）", -1],
    ["大于长度（越界）", 99],
    ["null", null],
  ];
  for (const [name, nowIndex] of cases) {
    const { tree, text } = await render(stateWith({}), {
      slots: {
        [SLOTS.tab]: "stats",
        [SLOTS.stats]: statsWithSeriesFuture(nowIndex),
        19: chartsFixture,
      },
    });
    const requests = requestsTrend(tree);
    assert.ok(requests !== undefined, `${name}：走势图应在`);
    assert.deepEqual(requests.props.data, [3, 0, 4], `${name}：data 必须原样交给库`);
    assert.equal(requests.props.domain, undefined, `${name}：不该由我们指定值域`);
    assert.equal(requests.props.maxPoints, undefined, `${name}：不该改库的抽稀默认值`);
    assert.equal(dashedChildOf(requests), undefined, `${name}：不该出现虚线段`);
    assert.ok(!text.includes("虚线段是区间内还没到的时间"), `${name}：不该出现虚线说明`);
    assert.ok(
      !String(requests.props.summary).includes("虚线"),
      `${name}：摘要不该提虚线，实际：${requests.props.summary}`,
    );
  }
});

test("图表：没有图表模块时统计页照常显示数字表格（降级）", async () => {
  // 分块可能因为宿主版本、缓存、网络任何一环加载失败。那时统计页**必须**
  // 还能用：表格是主体，图表只是让数字更好读的增强。这条防的是
  // 「图表没加载出来 → 整页空白 / 报错」。
  const { text, tree } = await render(stateWith({}), {
    slots: {
      [SLOTS.tab]: "stats",
      [SLOTS.stats]: statsWithSeries({}),
      19: null,
    },
  });
  assert.equal(findAllByType(tree, "Sparkline").length, 0, "没模块时不该渲染图表");
  // 数字与表格仍在：合计、对比表、节省量都能看到。
  assert.ok(text.includes("用量统计与对比"), "统计页标题应在");
  assert.ok(text.includes("横向对比"), "对比表应在");
  assert.ok(text.includes("节省量对比"), "节省量表应在");
  assert.ok(text.includes("48000") || text.includes("24,000") || text.includes("24000"), "合计数字应在");
});

test("图表：裁决构成条只在有裁决时出现，且不含「未裁决」", async () => {
  // 「未裁决」不是第四种裁决结果，而是「这次根本没产生裁决」。把它拼进
  // 100% 的构成条，会让「降级很多」看起来像「模型总在拦/放」。
  const withDecided = statsWithSeries({
    outcomes: { allow: 10, ask: 3, reject: 2, none: 5, decided: 15, byPoint: [], otherVerdicts: [], otherVerdictCount: 0 },
  });
  const { tree } = await render(stateWith({}), {
    slots: { [SLOTS.tab]: "stats", [SLOTS.stats]: withDecided, 19: chartsFixture },
  });
  const bars = findAllByType(tree, "SegmentedBar");
  assert.equal(bars.length, 1, "有裁决时应渲染一条构成条");
  const labels = bars[0].props.data.map((item) => item.label);
  assert.deepEqual(labels, ["放行", "询问", "拦截"], "构成条只含三种裁决，顺序固定");
  assert.equal(
    bars[0].props.order,
    "data",
    "顺序固定成 allow→ask→reject，不能按大小重排（否则跨区间颜色会换）",
  );

  // 全零裁决：不画空条（空条会被读成「裁决了但全是别的」）。
  const noneDecided = statsWithSeries({
    outcomes: { allow: 0, ask: 0, reject: 0, none: 7, decided: 0, byPoint: [], otherVerdicts: [], otherVerdictCount: 0 },
  });
  const { tree: bare } = await render(stateWith({}), {
    slots: { [SLOTS.tab]: "stats", [SLOTS.stats]: noneDecided, 19: chartsFixture },
  });
  assert.equal(findAllByType(bare, "SegmentedBar").length, 0, "没有裁决时不该画构成条");
});

test("图表：节省量对比只在「观察模式有数据」时画，且带基线", async () => {
  // 节省量是反事实数字，最容易误读。没有观察模式记录时画一条「实际=基线」
  // 的满格条，会被读成「一点没省」——所以要整块不画。
  const { tree } = await render(stateWith({}), {
    slots: { [SLOTS.tab]: "stats", [SLOTS.stats]: statsWithSeries({}), 19: chartsFixture },
  });
  const bullets = findAllByType(tree, "Bullet");
  assert.ok(bullets.length >= 1, "有观察模式数据时应渲染节省量对比");
  const inputBullet = bullets.find((node) => node.props.target === 40000);
  assert.ok(inputBullet !== undefined, "子弹图应把基线作为 target");
  assert.equal(inputBullet.props.value, 16000, "条长应是实际消耗");

  const unavailable = statsWithSeries({
    savings: { observeRequests: 0, totalRequests: 12, byMode: { observe: 0, enforce: 12, off: 0, unknown: 0 }, unavailable: true },
  });
  const { tree: bare } = await render(stateWith({}), {
    slots: { [SLOTS.tab]: "stats", [SLOTS.stats]: unavailable, 19: chartsFixture },
  });
  assert.equal(findAllByType(bare, "Bullet").length, 0, "没有观察模式数据时不该画节省量对比");
});

test("图表：请求次数排序条只取前 8 个组合", async () => {
  // 行数一多，横向条的标签会挤在一起。图表负责「看出头部」，表格
  // 负责「查具体值」——所以排序条截断，表格不截断。
  const manyRows = Array.from({ length: 12 }, (_, index) => ({
    provider: `p${index}`,
    model: `m${index}`,
    requests: 100 - index,
    cached: 0,
    inputTokens: 1000,
    outputTokens: 100,
    durationMs: 100,
    avgDurationMs: 100,
    observeRequests: 0,
    observeInputTokens: 0,
    observeOutputTokens: 0,
    observeDurationMs: 0,
    savedInputTokens: 0,
    savedOutputTokens: 0,
    savedDurationMs: 0,
    savedRatio: 0,
  }));
  const { tree } = await render(stateWith({}), {
    slots: { [SLOTS.tab]: "stats", [SLOTS.stats]: statsWithSeries({ rows: manyRows }), 19: chartsFixture },
  });
  // 排序条现在是自己画的行（名称 + 条 + 数值 + 占比），不再用 MiniBar：
  // 实测 MiniBar 横向模式不画标签、也不能按条上色，画出来是一排没有身份的
  // 白条。这里改成检查「每一行都带名称与数值」这件真正该保证的事。
  const text = collectText(tree).join("\n");
  assert.ok(text.includes("p0 · m0"), "排序条应带 provider · model 名称");
  assert.ok(text.includes("100"), "排序条应带数值，不能只有一根条");
  assert.ok(/\d+(\.\d+)?%/.test(text), "排序条应带占比");
  // 只取前 8 个：第 9 个（p8 · m8，requests=92）不该出现在条形列表里。
  assert.equal(text.includes("p8 · m8"), false, "排序条只画前 8 个组合");
});

test("图表：按决策点分账画圆环，且图例与圆环同色（mc-theme 作用域）", async () => {
  // microcharts 故意不提供饼图，圆环（MicroDonut）是它的折中。但圆环
  // **不画分块标签、也没有图例**——没有文字图例的圆环只有「形」没有「义」，
  // 所以图例是本表格不可分割的一半。这条同时盯住那个静默错位：
  // 图例若跑到 mc-theme 外面，会按库的默认调色板取色，与圆环显示成两种颜色。
  const { tree } = await render(stateWith({}), {
    slots: {
      [SLOTS.tab]: "stats",
      [SLOTS.decisions]: decisionsFixture,
      [SLOTS.stats]: statsWithSeries({
        byPoint: [
          { point: "authorize", requests: 120, cached: 2, inputTokens: 500, outputTokens: 50, durationMs: 1000, avgDurationMs: 8 },
          { point: "retrieval", requests: 40, cached: 0, inputTokens: 200, outputTokens: 20, durationMs: 400, avgDurationMs: 13 },
        ],
      }),
      19: chartsFixture,
    },
  });

  const donuts = findAllByType(tree, "MicroDonut");
  assert.equal(donuts.length, 1, "按决策点分账应渲染一个圆环");
  // 顺序按请求次数降序：图例与图型共用同一个已排序数组，颜色才不会错位。
  assert.deepEqual(
    donuts[0].props.data.map((item) => item.value),
    [120, 40],
    "圆环数据应按请求次数降序",
  );

  // 图例必须存在，且逐项列出决策点中文名与占比。
  const text = collectText(tree).join("\n");
  assert.ok(text.includes("工具授权"), "图例应显示决策点中文名");
  assert.ok(text.includes("检索必要性"), "图例应显示第二个决策点");
  // 占比：120/160 = 75%
  assert.ok(text.includes("75.0%") || text.includes("75%"), `图例应显示占比，实际：\n${text.slice(0, 600)}`);
});

test("图表：圆环下方不再加自己的一行读数（图自己会报数）", async () => {
  // 这条锁住一次「删繁」的改动：以前界面把圆环 hover 的楔形数据抄进 React
  // state，再在**图下面**自己画一行读数（「工具授权 120 次请求」）。但交互版
  // 圆环自带读数气泡（`.mc-spark-readout`，在图上方），同一件事被说两遍：
  // 多占一行版面，还会让读者以为两处的数字是两回事。
  //
  // 守卫盯住两件事：
  //   1. 圆环**不接** onActive / onSelect（接了就说明又要自己抄一份读数）；
  //   2. 界面上不出现那一行读数的痕迹（它的样式是 chartReadout + flexBasis
  //      100%，且它带一个「次请求」单位标签）。
  const { tree } = await render(stateWith({}), {
    slots: {
      [SLOTS.tab]: "stats",
      [SLOTS.decisions]: decisionsFixture,
      [SLOTS.stats]: statsWithSeries({
        byPoint: [
          { point: "authorize", requests: 120, cached: 0, inputTokens: 500, outputTokens: 50, durationMs: 1000, avgDurationMs: 8 },
          { point: "retrieval", requests: 40, cached: 0, inputTokens: 200, outputTokens: 20, durationMs: 400, avgDurationMs: 13 },
        ],
      }),
      19: chartsFixture,
    },
  });

  const donuts = findAllByType(tree, "MicroDonut");
  assert.equal(donuts.length, 1, "按决策点分账应渲染一个圆环");
  assert.equal(donuts[0].props.onActive, undefined, "圆环不该再往外抛 onActive");
  assert.equal(donuts[0].props.onSelect, undefined, "圆环不该再往外抛 onSelect");
  assert.equal(donuts[0].props.readout, undefined, "圆环不该再带自绘读数");

  // 那一行读数的样式指纹：chartReadout 的 flexBasis:100% 整行。
  // 走势图的读数行没有 flexBasis，所以两者能区分开。
  const readoutRows = [];
  (function walk(node) {
    if (node === null || node === undefined || node === false) return;
    if (Array.isArray(node)) return node.forEach(walk);
    if (typeof node !== "object") return;
    const style = node.props?.style;
    if (style !== null && typeof style === "object" && style.flexBasis === "100%") readoutRows.push(node);
    walk(node.children);
    walk(node.props?.children);
  })(tree);
  assert.deepEqual(
    readoutRows,
    [],
    `圆环下方不应再有自己的读数行，实际找到 ${readoutRows.length} 个`,
  );

  // 旧读数行的单位标签「次请求」也不该再出现在页面上。
  const text = collectText(tree).join("\n");
  assert.equal(text.includes("次请求"), false, "旧读数行的「次请求」标签应已移除");
});

test("图表：走势图下方的读数行仍然保留（只有圆环去掉了）", async () => {
  // 与上一条互为对照：这次删的只是**圆环**那一行，走势图自己的读数行
  // 还在（它读的是「第几个桶、那个桶多少」，没有别的图形能替它说）。
  const { tree } = await render(stateWith({}), {
    slots: {
      [SLOTS.tab]: "stats",
      [SLOTS.stats]: statsWithSeries({}),
      19: chartsFixture,
    },
  });

  const readoutRows = [];
  (function walk(node) {
    if (node === null || node === undefined || node === false) return;
    if (Array.isArray(node)) return node.forEach(walk);
    if (typeof node !== "object") return;
    const style = node.props?.style;
    if (style !== null && typeof style === "object" && style.minHeight === "16px") readoutRows.push(node);
    walk(node.children);
    walk(node.props?.children);
  })(tree);
  assert.ok(readoutRows.length > 0, "走势图下方的读数行应仍然存在");

  const text = collectText(tree).join("\n");
  assert.ok(
    text.includes("把鼠标移到图上看某一格的具体值"),
    `走势图的读数提示应仍然存在，实际：\n${text.slice(0, 600)}`,
  );
});

test("图表：圆环容器带 mc-theme，图例颜色才不会与圆环错位", async () => {
  // 这条是上面那个 bug 的形状守卫：`--mc-cat-N` 在 .mc-theme 里被重新
  // 定义（接的是 DSH 语义色）。图例色块在 chartBox 外面，只有容器的
  // className 里带 mc-theme，两者才取到同一套颜色。
  const { tree } = await render(stateWith({}), {
    slots: {
      [SLOTS.tab]: "stats",
      [SLOTS.stats]: statsWithSeries({
        byPoint: [
          { point: "authorize", requests: 10, cached: 0, inputTokens: 1, outputTokens: 1, durationMs: 1, avgDurationMs: 1 },
          { point: "retrieval", requests: 5, cached: 0, inputTokens: 1, outputTokens: 1, durationMs: 1, avgDurationMs: 1 },
        ],
      }),
      19: chartsFixture,
    },
  });
  // 找到图例色块，向上确认它所在的容器链上出现过 mc-theme。
  const swatches = [];
  (function walk(node) {
    if (node === null || node === undefined || node === false) return;
    if (Array.isArray(node)) return node.forEach(walk);
    if (typeof node !== "object") return;
    const cls = node.props?.className ?? "";
    if (typeof cls === "string" && cls.includes("background:") === false && node.props?.style?.background !== undefined) {
      swatches.push(node);
    }
    walk(node.children);
    walk(node.props?.children);
  })(tree);
  // 更直接的守卫：圆环外层容器的 className 必须含 mc-theme。
  const holders = [];
  (function find(node) {
    if (node === null || node === undefined || node === false) return;
    if (Array.isArray(node)) return node.forEach(find);
    if (typeof node !== "object") return;
    if (typeof node.props?.className === "string" && node.props.className.includes("mc-theme")) holders.push(node);
    find(node.children);
    find(node.props?.children);
  })(tree);
  assert.ok(holders.length > 0, "必须有带 mc-theme 的容器承载图例");
  assert.ok(
    holders.some((node) => node.props?.style?.display === "flex" && node.props?.style?.gap === "18px"),
    "圆环与图例共用的外层容器应带 mc-theme（否则图例与圆环取色不一致）",
  );
});

test("图表：没有 byPoint 时不画圆环", async () => {
  const { tree } = await render(stateWith({}), {
    slots: { [SLOTS.tab]: "stats", [SLOTS.stats]: statsWithSeries({ byPoint: [] }), 19: chartsFixture },
  });
  assert.equal(findAllByType(tree, "MicroDonut").length, 0, "没有按决策点数据时不该画圆环");
});

test("图表：点击图例可隐藏决策点，其余点重新归一化", async () => {
  // 这是「工具调用常年占 95%+，把饼图吃满」的那个需求：点掉巨无霸之后，
  // 剩下的点应该**重新归一化**到 100%，彼此比例才看得清。若分母仍是全量，
  // 留下的只是几个 2%、3% 的小数——比例关系还是读不出来，功能白做。
  const { tree } = await render(stateWith({}), {
    slots: {
      [SLOTS.tab]: "stats",
      [SLOTS.decisions]: decisionsFixture,
      [SLOTS.stats]: statsWithSeries({
        byPoint: [
          { point: "authorize", requests: 950, cached: 0, inputTokens: 1, outputTokens: 1, durationMs: 1, avgDurationMs: 1 },
          { point: "retrieval", requests: 40, cached: 0, inputTokens: 1, outputTokens: 1, durationMs: 1, avgDurationMs: 1 },
          { point: "compaction", requests: 10, cached: 0, inputTokens: 1, outputTokens: 1, durationMs: 1, avgDurationMs: 1 },
        ],
      }),
      19: chartsFixture,
    },
  });

  // 图例项必须是**按钮**（可操作控件）：键盘用户要能 Tab 到、Enter 触发。
  const buttons = [];
  (function walk(node) {
    if (node === null || node === undefined || node === false) return;
    if (Array.isArray(node)) return node.forEach(walk);
    if (typeof node !== "object") return;
    if (node.type === "button" && typeof node.props?.onClick === "function") buttons.push(node);
    walk(node.children);
    walk(node.props?.children);
  })(tree);
  /**
   * 只取**图例**的按钮：统计页上还有一组同样带 `aria-pressed` 的控件——
   * 时间范围预设（DEC-085 把它改成与配置页 picker 同一种线框按钮）。
   * 不加这层过滤，那个默认选中的预设会混进来，断言的就是两件不同的事。
   */
  const legendButtons = buttons.filter(
    (node) =>
      "aria-pressed" in (node.props ?? {}) &&
      String(node.props?.className ?? "").split(/\s+/).includes("de-stats__legend"),
  );
  assert.ok(legendButtons.length >= 3, `图例应有可点击按钮，实际 ${legendButtons.length}`);
  // 默认全部参与：aria-pressed 全为 true。
  assert.ok(
    legendButtons.every((node) => node.props["aria-pressed"] === true),
    "默认所有决策点都应参与绘制",
  );
});

test("图表：全部隐藏时给出可撤销的提示，而不是画一个空环", async () => {
  // 空环会被读成「这段时间没有数据」，而真相是「用户把所有点都排除了」。
  // 两者行动建议完全不同：前者要等数据，后者点一下图例就恢复。
  const { tree } = await render(stateWith({}), {
    slots: {
      [SLOTS.tab]: "stats",
      [SLOTS.decisions]: decisionsFixture,
      [SLOTS.stats]: statsWithSeries({
        byPoint: [
          { point: "authorize", requests: 10, cached: 0, inputTokens: 1, outputTokens: 1, durationMs: 1, avgDurationMs: 1 },
        ],
      }),
      19: chartsFixture,
      // 槽位 20 是 hiddenPoints：把所有点都标成隐藏
      20: new Set(["authorize"]),
    },
  });
  const text = collectText(tree).join("\n");
  assert.ok(
    text.includes("所有决策点都被隐藏"),
    `应提示全部被隐藏，实际：\n${text.slice(0, 500)}`,
  );
});

test("图表：隐藏后圆环数据只含可见项，且颜色按 id 固定不随顺序漂移", async () => {
  // 颜色必须绑在「决策点 id」上而不是「第几个可见项」。否则隐藏掉第一个
  // 之后，原本第二名的颜色会顶到第一位——每点一次整张图换一套配色，
  // 读者无法在两次操作之间比较。
  const base = {
    byPoint: [
      { point: "authorize", requests: 50, cached: 0, inputTokens: 1, outputTokens: 1, durationMs: 1, avgDurationMs: 1 },
      { point: "retrieval", requests: 30, cached: 0, inputTokens: 1, outputTokens: 1, durationMs: 1, avgDurationMs: 1 },
    ],
  };
  const all = await render(stateWith({}), {
    slots: {
      [SLOTS.tab]: "stats",
      [SLOTS.decisions]: decisionsFixture,
      [SLOTS.stats]: statsWithSeries(base),
      19: chartsFixture,
    },
  });
  const allDonut = findAllByType(all.tree, "MicroDonut")[0];
  // colors 显式下发时，顺序与 data 对齐。
  assert.ok(Array.isArray(allDonut.props.colors), "应显式下发 colors（按 id 固定）");

  const hidden = await render(stateWith({}), {
    slots: {
      [SLOTS.tab]: "stats",
      [SLOTS.decisions]: decisionsFixture,
      [SLOTS.stats]: statsWithSeries(base),
      19: chartsFixture,
      20: new Set(["authorize"]),
    },
  });
  const hiddenDonut = findAllByType(hidden.tree, "MicroDonut")[0];
  assert.equal(hiddenDonut.props.data.length, 1, "隐藏后只应剩一个可见项");
  // 关键：剩下那个点的颜色，必须与「全部显示」时**它自己**的颜色相同。
  const indexAll = allDonut.props.data.findIndex((item) => item.label === "检索必要性");
  const indexHidden = hiddenDonut.props.data.findIndex((item) => item.label === "检索必要性");
  assert.equal(
    hiddenDonut.props.colors[indexHidden],
    allDonut.props.colors[indexAll],
    "同一个决策点的颜色不能因为隐藏了别人而改变",
  );
});

test("图表：读数元素不能塞进 chartBox 的样式参数（真机白屏事故的回归守卫）", async () => {
  // 事故经过：renderTrend 把 `options.readout()` 的 React 元素当成 chartBox 的
  // 第三个参数传了进去，而那个参数是**样式对象**。元素被展开进 style，
  // style 里出现 type/props/children 这些非法键 → React 设置样式时抛
  // TypeError → 整棵组件树被卸载 → 用户看到「点统计页，连配置 tab 一起消失」。
  //
  // 这条断言比「渲染不报错」更严格：它在任何环境（包括测试桩）里都能抓到
  // 「把元素当样式用」这个错误形态，不依赖 React 的样式校验是否会抛错。
  const { tree } = await render(stateWith({}), {
    slots: {
      [SLOTS.tab]: "stats",
      [SLOTS.decisions]: decisionsFixture,
      [SLOTS.stats]: statsWithSeries({
        byPoint: [
          { point: "authorize", requests: 8, cached: 0, inputTokens: 1, outputTokens: 1, durationMs: 1, avgDurationMs: 1 },
        ],
        outcomes: { allow: 5, ask: 2, reject: 3, none: 0, decided: 10, byPoint: [], otherVerdicts: [], otherVerdictCount: 0 },
      }),
      19: chartsFixture,
    },
  });

  const badKeys = ["type", "props", "children", "$$typeof"];
  const offenders = [];
  (function walk(node) {
    if (node === null || node === undefined || node === false) return;
    if (Array.isArray(node)) return node.forEach(walk);
    if (typeof node !== "object") return;
    const style = node.props?.style;
    if (style !== null && typeof style === "object" && !Array.isArray(style)) {
      for (const key of badKeys) {
        if (Object.hasOwn(style, key)) offenders.push({ element: String(node.type), key });
      }
    }
    walk(node.children);
    walk(node.props?.children);
  })(tree);

  assert.deepEqual(
    offenders,
    [],
    `样式对象里出现了 React 元素的键，说明有元素被当成样式展开：${JSON.stringify(offenders.slice(0, 2))}`,
  );
});

// ---------------------------------------------------------------------------
// 免费模型兜底（backup model）：主模型 4xx/5xx 时自动改用免费模型
//
// 这一行的验收有三层：开关能拨且真的落盘（否则是「面板能拨、值没存」的
// 老毛病）；四种状态各自说得清「现在到底会不会兜底」；以及它必须出现在
// 「连接方式」组里（它是地址来源的一部分，不是守卫行为）。
// ---------------------------------------------------------------------------

/** 一份「兜底」的 status 片段。 */
function backupModelWith(over) {
  return {
    enabled: true,
    ready: true,
    blocked: "",
    uses: 0,
    ...over,
  };
}

test("「免费模型兜底」默认关，且说明与现在完全一致", async () => {
  const { text, tree } = await render(stateWith({}));
  assert.ok(text.includes("免费模型兜底"), `缺少兜底开关行：\n${text.slice(0, 800)}`);
  const toggle = toggleOfField(tree, "backupModel");
  assert.ok(toggle !== undefined, "没有找到「免费模型兜底」的开关控件");
  assert.equal(toggle.props["aria-pressed"], false, "默认必须是关");
  assert.ok(
    text.includes("关闭：主模型失败时直接降级放行，与现在完全一致"),
    `关闭时未说明行为：\n${text.slice(0, 900)}`,
  );
  // 小字「需要提前获取免费模型配置」是这件事的代价，不是附注——
  // 与「使用免费模型」下面那行「可能会失效」同一层信息。
  assert.ok(
    text.includes("需要提前获取免费模型配置"),
    "缺少「需要提前获取」这行小字（它是开启这个开关的真实代价）",
  );
});

test("兜底就绪时说明当前生效，并报已兜底次数", async () => {
  const { text } = await render(stateWith({ backupModel: backupModelWith({ uses: 3 }) }));
  assert.ok(
    text.includes("主模型失败（4xx/5xx）时改用免费模型") && text.includes("已兜底 3 次"),
    `就绪状态文案不对：\n${text.slice(0, 900)}`,
  );
});

test("兜底未就绪时说明配置尚未获取（而不是让人以为开关坏了）", async () => {
  const { text } = await render(
    stateWith({ backupModel: backupModelWith({ ready: false, blocked: "no-config" }) }),
  );
  assert.ok(
    text.includes("免费模型配置尚未获取"),
    `未就绪时未说明原因：\n${text.slice(0, 900)}`,
  );
});

test("「使用免费模型」已开时，明确说明兜底不生效", async () => {
  // 这时免费模型就是主模型，兜底毫无意义。不自动替用户关掉任何开关
  // （DEC-062），但必须说清为什么这一项不起作用。
  const { text } = await render(
    stateWith({
      serverProvider: serverProviderWith({}),
      backupModel: backupModelWith({ ready: false, blocked: "primary-is-free" }),
    }),
  );
  assert.ok(
    text.includes("已开启「使用免费模型」，兜底不生效"),
    `未说明互斥关系：\n${text.slice(0, 900)}`,
  );
});

test("播兜底开关会 PUT /config 且带上 backupModel: true", async () => {
  const { tree } = await render(stateWith({}));
  // 用 `data-field` 精确定位这一行：`toggleOfRow` 从最外层开始匹配，
  // 而这一组里第一个带 aria-pressed 的按钮是「使用免费模型」那个——
  // 按标题找会静默指到上一行的开关。
  const toggle = toggleOfField(tree, "backupModel");
  assert.ok(toggle !== undefined, "没有找到「免费模型兜底」的开关");

  const stub = stubFetch();
  try {
    toggle.props.onClick();
    await new Promise((resolve) => setTimeout(resolve, 0));
  } finally {
    stub.restore();
  }
  const call = stub.calls.find((item) => item.url.endsWith("/api/decision-engine/config"));
  assert.ok(call !== undefined, `应 PUT /config，实际：${stub.calls.map((c) => c.url).join(", ")}`);
  const body = JSON.parse(call.init.body);
  assert.equal(body.backupModel, true, `patch 应带 backupModel: true，实际：${call.init.body}`);
});

test("兜底开关归属「连接方式」组（它是地址来源的一部分）", async () => {
  const { tree } = await render(stateWith({}), { slots: { [SLOTS.decisions]: decisionsFixture } });
  const sections = sectionsOf(tree);
  const byId = new Map(sections.map((section) => [section.props["data-section"], section]));
  const connectionText = textsOf(bodyOf(byId.get("connection"))).join("\n");
  assert.ok(connectionText.includes("免费模型兜底"), "「免费模型兜底」应在连接方式组里");
  // 反向：它不该出现在守卫组（防止「两处都写、反正都在页面上」）。
  const guardText = textsOf(bodyOf(byId.get("guard"))).join("\n");
  assert.equal(guardText.includes("免费模型兜底"), false, "兜底开关不该出现在守卫行为组");
});

// ------------------------------------------- 配置项按 provider 能力个性化显示
//
// 背景：不同端点对请求参数的要求不同。`decisionmodels.io` 实测对 `think_mode`
// 回 400 `Extra inputs are not permitted`；google-decisions / openai-decisions
// 的协议里根本没有这个字段。数据层已经按 provider 声明能力
// （`supportsThinkMode`），但界面过去无条件显示「思考模式」下拉——用户选了
// always 却什么也不会发生，正是本插件最忌讳的「配了没反应」。
//
// 这一组盯的不变量：**界面不能让人设置一个没有效果的选项**。

/** 按 config.yml 字段名取到那一行（找不到返回 undefined）。 */
function rowByField(tree, field) {
  return findNode(tree, (item) => item?.props?.["data-field"] === field);
}

test("provider 不支持 think_mode 时：下拉被禁用并说明原因，不会「配了没反应」", async () => {
  const { tree } = await render(stateWith({ provider: "decisionmodels" }));
  const row = rowByField(tree, "thinkMode");
  assert.ok(row !== undefined, "该行仍应存在——直接消失会让用户以为设置丢了");
  // 控件必须是禁用的：禁用而不是隐藏，是为了解释「为什么这里不生效」。
  const select = findNode(row, (item) => item.type === "select");
  assert.ok(select !== undefined, "应仍渲染下拉，只是禁用");
  assert.equal(select.props.disabled, true, "不支持的 provider 上该下拉必须禁用");
});

test("provider 不支持 think_mode 时，行内说明点明「端点没有这个字段」", async () => {
  const { tree } = await render(stateWith({ provider: "decisionmodels" }));
  const row = rowByField(tree, "thinkMode");
  const texts = collectText(row).join("\n");
  assert.ok(
    texts.includes("不支持") || texts.includes("没有"),
    `应说明该端点不支持思考模式，实际：${texts}`,
  );
});

test("支持 think_mode 的 provider（systemone）：下拉可用，行为与改前一致", async () => {
  const { tree } = await render(stateWith({ provider: "systemone" }));
  const row = rowByField(tree, "thinkMode");
  const select = findNode(row, (item) => item.type === "select");
  assert.ok(select !== undefined);
  assert.notEqual(select.props.disabled, true, "支持的 provider 上不该禁用");
});

test("能力随 provider 切换：同一份状态换成 openai-decisions 后下拉即禁用", async () => {
  // 能力必须来自**当前 provider**，不能是「某个 provider 一旦不支持就全局关掉」。
  const supported = await render(stateWith({ provider: "systemone" }));
  const unsupported = await render(stateWith({ provider: "openai-decisions" }));
  const enabledSelect = findNode(rowByField(supported.tree, "thinkMode"), (n) => n.type === "select");
  const disabledSelect = findNode(rowByField(unsupported.tree, "thinkMode"), (n) => n.type === "select");
  assert.notEqual(enabledSelect.props.disabled, true);
  assert.equal(disabledSelect.props.disabled, true);
});

test("界面读的是能力表而不是专用字段：capabilities.thinkMode=false 即禁用", async () => {
  // 这条盯的是「可扩展性」：前端必须按 capabilities 里的键判断，而不是
  // 认死一个名为 supportsThinkMode 的专用布尔。否则以后加第二种能力，
  // 又得回来改前端。
  const catalog = providerCatalog().map((item) =>
    item.id === "systemone"
      ? { ...item, capabilities: { ...item.capabilities, thinkMode: false } }
      : item,
  );
  const { tree } = await render(stateWith({ provider: "systemone", providerCatalog: catalog }));
  const select = findNode(rowByField(tree, "thinkMode"), (n) => n.type === "select");
  assert.equal(select.props.disabled, true, "能力表说 false 就必须禁用，与字段名无关");
});

test("能力按选中模型取值：provider 不支持但选中的模型支持时下拉可用", async () => {
  // 能力写在模型上（DEC-081）：选中哪款模型就按哪张表显示。前端不能只看
  // provider 级 capabilities，否则「模型重开了 think_mode」永远显示不出来。
  const catalog = providerCatalog().map((item) =>
    item.id === "decisionmodels"
      ? {
          ...item,
          capabilities: { ...item.capabilities, thinkMode: false },
          modelCapabilities: {
            ...item.modelCapabilities,
            "think-pro": { ...item.capabilities, thinkMode: true },
          },
        }
      : item,
  );
  const state = stateWith({
    provider: "decisionmodels",
    providerCatalog: catalog,
    rawModels: { decisionModelsModel: "think-pro" },
  });
  const { tree } = await render(state);
  const select = findNode(rowByField(tree, "thinkMode"), (n) => n.type === "select");
  assert.notEqual(select.props.disabled, true, "选中的模型声明 thinkMode:true 就该可用");
});

test("能力按选中模型取值：同一 provider 换到不支持的模型后下拉即禁用", async () => {
  const catalog = providerCatalog().map((item) =>
    item.id === "decisionmodels"
      ? {
          ...item,
          capabilities: { ...item.capabilities, thinkMode: true },
          modelCapabilities: {
            ...item.modelCapabilities,
            "no-think": { ...item.capabilities, thinkMode: false },
          },
        }
      : item,
  );
  const { tree } = await render(
    stateWith({
      provider: "decisionmodels",
      providerCatalog: catalog,
      rawModels: { decisionModelsModel: "no-think" },
    }),
  );
  const select = findNode(rowByField(tree, "thinkMode"), (n) => n.type === "select");
  assert.equal(select.props.disabled, true, "选中的模型声明 thinkMode:false 就该禁用");
});

test("决策模型参与点：三态按钮有 aria-pressed，当前模式由 CSS 高亮（DEC-085）", async () => {
  // 回归：DEC-070 的 config.css 用
  // `button:not([aria-pressed]) { background: transparent !important }` 覆盖了
  // S.segItem 的内联选中色，按钮又没有边框——三态按钮在界面上成了纯文本，
  // 点下去也看不出选中态。修法是让三态按钮携带 aria-pressed（当前模式为
  // true），由 scoped CSS 画框与选中态，与 provider/模型 picker 同一套语义。
  const { tree } = await render(stateWith({}), {
    slots: { [SLOTS.decisions]: decisionsFixture },
  });
  const guardBody = bodyOf(sectionsOf(tree)[1]);
  assert.ok(guardBody !== undefined, "守卫行为分组的正文节点缺失");

  // 只在「守卫行为」分组里找三态按钮：provider / 模型 / tolerance 的按钮都带
  // aria-pressed，全局扫会把它们算进来。三态按钮的容器日后会带一个稳定的
  // de-cfg__seg 类，正好用它限定范围。
  const groups = [];
  (function walk(node) {
    if (node === null || node === undefined || typeof node !== "object") return;
    if (Array.isArray(node)) return node.forEach(walk);
    // DEC-110 起人工审核比例也用 de-cfg__seg--block：它是四档，不是三态按钮，
    // 用 aria-label 把它排除；否则这里会数成 3 组。
    // DEC-134 起「分派偏好」也用同一个分段控件（三档偏好，不是 off/observe/
    // enforce 三态）：它带 data-field="delegatePreference"，同样排除，否则
    // 这里会把它误当成第三个决策点的三态按钮去数按钮文案。
    if (node.type === "div"
      && (node.props?.className ?? "").split(/\s+/).includes("de-cfg__seg")
      && node.props?.["aria-label"] !== "人工审核比例"
      && node.props?.["data-field"] !== "delegatePreference") {
      groups.push(node);
    }
    (node.children ?? []).forEach(walk);
  })(guardBody);
  assert.equal(groups.length, 2, `每个决策点应有一组三态按钮，实际 ${groups.length} 组`);

  for (const group of groups) {
    const buttons = group.children.filter((child) => child?.type === "button");
    assert.equal(buttons.length, 3, "每个决策点应有 关闭 / 观察 / 生效 三个按钮");
    const pressed = buttons.filter((button) => button.props["aria-pressed"] === true);
    assert.equal(pressed.length, 1, "恰好一个模式应被标成 aria-pressed=true");
    for (const button of buttons) {
      assert.ok(Object.hasOwn(button.props, "aria-pressed"),
        "三态按钮必须带 aria-pressed，否则 CSS 的 !important 规则会吃掉内联选中色");
      assert.ok(Object.hasOwn(button.props, "className") &&
        button.props.className.split(/\s+/).includes("de-cfg__seg-item"),
        "三态按钮要有 de-cfg__seg-item 类，供 scoped CSS 画框与选中态");
    }
  }

  // 模式语义保持不变：authorize 生效 → 第三个按钮选中；retrieval 生效 → 第三个也选中。
  const labels = groups.map((group) =>
    group.children.filter((child) => child?.type === "button")
      .find((button) => button.props["aria-pressed"] === true)
      .children.join(""));
  assert.deepEqual(labels, ["生效", "生效"], "fixture 里两个点都是 enforce，应高亮「生效」");
});

test("老服务端不下发 modelCapabilities 时，回落到 provider 级能力（行为不变）", async () => {
  const catalog = providerCatalog().map((item) => {
    if (item.id !== "decisionmodels") return item;
    const { modelCapabilities, ...rest } = item;
    return { ...rest, capabilities: { ...rest.capabilities, thinkMode: false } };
  });
  const { tree } = await render(
    stateWith({
      provider: "decisionmodels",
      providerCatalog: catalog,
      rawModels: { decisionModelsModel: "s1-fast" },
    }),
  );
  const select = findNode(rowByField(tree, "thinkMode"), (n) => n.type === "select");
  assert.equal(select.props.disabled, true, "没有模型级表时按 provider 级能力禁用");
});

test("配置页把「端点要求」渲染出来（否则开了开关没生效会无从解释）", async () => {
  // turnStop 依赖端点回答边界问句；不满足时整点降级、不续轮。用户必须在
  // 打开这个开关之前就看到这条要求，而不是事后对着「降级」记录猜原因。
  //
  // 夹具刻意只用「带 requirement 的点」和「不带的点」各一个：既能断言
  // 要求被渲染，也能断言没有该字段的点不会凭空多出一行空提示。
  const decisions = {
    ...decisionsFixture,
    points: [
      {
        id: "turnStop",
        label: "轮次延续",
        mode: "off",
        available: true,
        mounted: true,
        gate: "同一轮最多续一次（steer 次数上限），避免无限自续",
        requirement: "端点必须回答「这一轮是否在等用户」这一问；端点不支持时本点整点降级",
      },
      { id: "retrieval", label: "检索必要性", mode: "enforce", available: true, mounted: true },
    ],
  };
  const { tree } = await render(stateWith({}), { slots: { [SLOTS.decisions]: decisions } });
  const text = JSON.stringify(tree);
  assert.ok(text.includes("端点要求"), "必须渲染端点要求那一行");
  assert.ok(text.includes("端点必须回答"), "要求正文要说明「端点不答边界问句时整点降级」");
  assert.equal(
    (text.match(/端点要求/g) ?? []).length,
    1,
    "没有 requirement 的点不该多出一行空提示",
  );
});

/* ============================================================
 * custom 的「删除配置」= 删掉整个按钮（DEC-108）
 *
 * 用户原话：「点击它的 Delete Config 按钮却并没有生效，配置都在，而且 custom
 * 作为 provider 还是显示着。应该删除这个 custom button 才对（只有 custom 才
 * 需要删除，其他 preset provider button 的 delete config 不会删除按钮）」。
 * ============================================================ */

/** 选中一条自定义 provider 的完整夹具。 */
function customSelectedState() {
  const entry = {
    id: "custom", label: "公司网关", baseUrl: "https://a.dev/v1", endpointStyle: "auto",
    headers: "", apiKeyEnv: "A_KEY", model: "",
    keyConfigured: true, keyHint: "…abcd", valid: true, error: "",
  };
  const base = stateWith({
    provider: "custom",
    providerLabel: "公司网关",
    customBaseUrl: "https://a.dev/v1",
    customProviders: [entry],
    keyStorage: "config",
  });
  const catalog = (base.providerCatalog ?? []).map((item) =>
    item.id === "custom" ? { ...item, userDefined: true, label: "公司网关" } : item,
  );
  if (!catalog.some((item) => item.id === "custom")) {
    catalog.push({ ...customCatalogItem(), id: "custom", label: "公司网关" });
  }
  return {
    ...base,
    providerCatalog: catalog,
    customProviders: [entry],
    keyStatus: { ...base.keyStatus, custom: { configured: true, hint: "…abcd", refName: "A_KEY", keyField: "", source: "config", sourceLabel: "config.yml 的 A_KEY" } },
  };
}

function customCatalogItem(over = {}) {
  return {
    id: "custom", label: "公司网关", labelEn: "公司网关",
    baseUrl: "https://a.dev/v1", endpointStyle: "auto", protocol: "systemone",
    capabilities: { thinkMode: true }, supportsThinkMode: true, defaultModel: "",
    apiKeyEnv: "A_KEY", keyField: "", modelField: "", keyEnvField: "",
    requiresModel: false, models: [], modelCapabilities: {}, knownModels: [],
    hint: "自定义决策服务", hintEn: "Custom decision service",
    customizable: true, userDefined: true, ...over,
  };
}

test("选中自定义 provider 时，删除配置行说的是「删掉这个 provider」而不是只删 key（DEC-108）", async () => {
  const { tree } = await render(customSelectedState(), {
    slots: { [SLOTS.decisions]: decisionsFixture },
  });
  const rowNode = connectionRow(tree, "deleteKey");
  assert.ok(rowNode !== undefined && rowNode !== null, "自定义 provider 应有删除配置行");
  const rowText = textsOf(rowNode).join("\n");
  assert.ok(
    rowText.includes("provider"),
    `自定义 provider 的删除行必须说明它删的是整条 provider，实际：${rowText}`,
  );
  assert.equal(
    rowText.includes("只删除该 provider 的 API Key") || rowText.includes("API Key（保留模型"),
    false,
    `自定义 provider 不能沿用「只删 API Key」的说法，实际：${rowText}`,
  );
});

test("点自定义 provider 的删除配置后，提交的列表里该条目消失（DEC-108）", async () => {
  const { tree } = await render(customSelectedState(), {
    slots: { [SLOTS.decisions]: decisionsFixture },
  });
  const rowNode = connectionRow(tree, "deleteKey");
  const button = findNode(rowNode, (node) => node.type === "button");
  assert.ok(button !== undefined && button !== null, "删除配置行应有按钮");

  const originalConfirm = globalThis.confirm;
  globalThis.confirm = () => true;
  const stub = stubFetch();
  try {
    await button.props.onClick();
    const puts = stub.calls.filter(
      (call) => call.init?.method === "PUT" && call.url.includes("/api/decision-engine/config"),
    );
    assert.ok(puts.length >= 1, `删除后应发出保存请求，实际 ${stub.calls.length} 次调用`);
    const bodies = puts.map((call) => JSON.parse(call.init.body));
    const withList = bodies.find((body) => Object.hasOwn(body, "customProviders"));
    assert.ok(withList !== undefined, `保存请求里必须带 customProviders，实际：${JSON.stringify(bodies)}`);
    assert.equal(
      JSON.parse(withList.customProviders).length,
      0,
      `删掉最后一条后必须提交空数组（不是不提交），实际：${withList.customProviders}`,
    );
    assert.notEqual(withList.provider, "custom", "选中项必须回落到内置预设");
  } finally {
    stub.restore();
    globalThis.confirm = originalConfirm;
  }
});
