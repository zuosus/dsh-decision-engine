/**
 * 配置入口的位置：**DSH 设置里的一节**（`settings.section`），而不是插件详情页。
 *
 * 用户要求：「将插件的设置从插件配置页面搬到 DSH 设置里，为他创建一个单独的
 * setting item」。所以这里断言的是**注册行为**，不是渲染细节：
 *
 *   - 必须注册 `settings.section`，id 固定（导航栏与插件页都按 id 认领）；
 *   - 必须注册同名 `settings.section.icon`，否则导航栏画成齿轮，和别的项分不开；
 *   - 必须**不再**注册 `plugins.bundle.config`——留着它等于两处入口，页面在
 *     插件详情页和设置里各出现一次，改一处另一处看着没变；
 *   - 注册的组件就是配置页本身（同一个 `DecisionEnginePage`），不是另写一份。
 *
 * 为什么不测渲染：配置页的渲染已有 client-ui / config-design 等用例覆盖，
 * 这里只钉「挂在哪个槽位上」，那正是这次改动的全部内容。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { providerCatalog } from "../lib/providers.js";

let loadSeq = 0;

/** 与 config-design.test.js 同一份 `/status` 夹具：足够让配置页渲染出 tab 栏。 */
const status = {
  enabled: true, mode: "shadow", provider: "systemone", providerValid: true,
  providerLabel: "systemone", providerError: "", providerCatalog: providerCatalog(),
  baseUrl: "https://api.typesafe.ai/v1/decisions", rawBaseUrl: "https://api.typesafe.ai/v1",
  customBaseUrl: "", customEndpointStyle: "auto", customModel: "", customHeaders: "",
  customApiKeyEnv: "", customKeyConfigured: false, model: "自动（服务端默认）",
  rawModel: "", rawModels: {}, thinkMode: "never", timeoutMs: 8000,
  keyConfigured: true, keyStorage: "credentials", keyStatus: {},
  stats: { requests: 0, cached: 0 }, serverProvider: { enabled: false, status: "idle" },
};

/**
 * 加载 client bundle，记录每一次槽位注册的元数据与组件。
 *
 * @returns `{ entries, bundle }`：注册记录（name / id / order / label / comp）
 *   与 bundle 导出的模块（`i18n` 等）。
 */
async function load() {
  const source = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
  loadSeq += 1;
  const dataUrl = `data:text/javascript;base64,${Buffer.from(
    `${source}\n// settings-section-test-${loadSeq}\n`,
    "utf8",
  ).toString("base64")}`;

  const states = { 0: status, 4: false };
  let stateIndex = 0;
  const reactStub = {
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children: children.flat(Infinity) };
    },
    useState(initial) {
      const index = stateIndex++;
      return [Object.hasOwn(states, index) ? states[index]
        : typeof initial === "function" ? initial() : initial, () => {}];
    },
    useCallback: (fn) => fn,
    useRef: (value) => ({ current: value }),
    useEffect() {},
    useLayoutEffect() {},
    useMemo: (fn) => fn(),
    useSyncExternalStore: (_subscribe, _getSnapshot, getServerSnapshot) =>
      typeof getServerSnapshot === "function" ? getServerSnapshot() : null,
  };

  const entries = [];
  let bundle = null;
  globalThis.window = {
    __ModuleLoader__: {
      load({ factory }) {
        const loaded = factory((name) => {
          if (name === "react") return reactStub;
          throw new Error(`unexpected require: ${name}`);
        });
        bundle = loaded;
        loaded.apply({
          logger: { info() {}, warn() {} },
          locale: {
            register: () => () => {},
            getSnapshot: () => ({ active: "zh", locales: [], revision: 1 }),
            subscribe: () => () => {},
          },
          slots: {
            inject(_slot, callback) { callback(); return () => {}; },
            register(meta, comp) { entries.push({ ...meta, comp }); return () => {}; },
          },
          effect(body) {
            const iterator = body();
            let step = iterator.next();
            while (!step.done) step = iterator.next(step.value);
            return () => {};
          },
        });
      },
    },
  };
  // `/status` 由 apply() 里的 reconcile 读取：替换全局 fetch。
  globalThis.fetch = async () => ({ ok: true, text: async () => JSON.stringify(status) });

  await import(dataUrl);
  // reconcile 是 async 的，等它落定（含 chain 上的微任务）。
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
  return { entries, bundle };
}

/** 槽位名 → 该槽位上的全部注册。 */
function bySlot(entries, name) {
  return entries.filter((entry) => entry.name === name);
}

test("配置页挂在 DSH 设置的 settings.section 上，id 固定为 decision-engine", async () => {
  const { entries } = await load();
  const sections = bySlot(entries, "settings.section");
  assert.equal(sections.length, 1, `settings.section 应当只注册一次，实际 ${sections.length} 次`);
  const [section] = sections;
  assert.equal(section.id, "decision-engine", "id 是导航栏与插件页认领这一节的唯一依据");
  assert.equal(typeof section.comp, "function", "注册的必须是组件（配置页本身）");
  // label 是 thunk：宿主每次投影都重新读它，切语言不必重新注册。
  assert.equal(typeof section.label, "function", "label 要用 thunk，语言切换才跟着变");
  assert.equal(section.label(), "决策引擎", "中文界面下导航栏文案");
});

test("导航图标与 section 同 id：否则设置里显示成默认齿轮", async () => {
  const { entries } = await load();
  const icons = bySlot(entries, "settings.section.icon");
  assert.equal(icons.length, 1, `settings.section.icon 应当只注册一次，实际 ${icons.length} 次`);
  assert.equal(icons[0].id, "decision-engine", "图标必须与 section 同 id，不匹配的 id 永不渲染");
});

test("不再注册 plugins.bundle.config：入口只留设置里那一处", async () => {
  const { entries } = await load();
  assert.deepEqual(
    bySlot(entries, "plugins.bundle.config").length,
    0,
    "留着 plugins.bundle.config 会让同一张配置页在插件详情页和设置里各出现一次",
  );
});

test("注册的组件就是配置页：能渲染出六个一级 tab", async () => {
  const { entries } = await load();
  const [section] = bySlot(entries, "settings.section");
  const tree = section.comp({ view: "config", close: () => {} });
  const text = collectText(tree).join("\n");
  for (const label of ["连接方式", "守卫行为", "记录与展示", "任务档位", "模型与统计", "统计与对比"]) {
    assert.ok(text.includes(label), `配置页应当渲染出「${label}」这一 tab`);
  }
});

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

test("设置面板里不再自建滚动容器：宿主那一列已经在滚（否则出现双滚动条）", async () => {
  // 设置面板的正文列（ui-settings-general 的 .options）是 `overflow-y: auto`
  // 的网格区。我们的根容器原来是 `height: 100%` + `overflowY: auto`——搬进来
  // 之后它量到的是那一列的**可视高度**，于是变成列里再套一个滚动条：外层永远
  // 滚不动、内层被压成一小条，鼠标滚轮还得先滚过内层。
  //
  // 判据：宿主通过 `close`（settings.section 的 owner props）告诉我们「你在
  // 一个会滚的宿主里」；给了它就不许再自建滚动，不给（老的直接渲染路径）保持原样。
  const { entries } = await load();
  const [section] = bySlot(entries, "settings.section");

  const embedded = section.comp({ view: "config", close: () => {} });
  const embeddedStyle = embedded.props.style ?? {};
  assert.notEqual(embeddedStyle.height, "100%", "设置面板里不该再要 100% 高度");
  assert.ok(
    embeddedStyle.overflowY === undefined || embeddedStyle.overflowY === "visible",
    `设置面板里不该再自建纵向滚动，实际：${JSON.stringify(embeddedStyle.overflowY)}`,
  );
  // 面板正文列自己带 24px 侧边距，这里再垫一层就是 48px 的悬空。
  assert.equal(embeddedStyle.padding, 0, "设置面板里不该再叠一层内边距");

  // 直接渲染（没有 close）保持原样：这条路径给的是「自己滚」的宿主。
  const standalone = section.comp({ view: "config" });
  const standaloneStyle = standalone.props.style ?? {};
  assert.equal(standaloneStyle.overflowY, "auto", "无宿主管滚动时仍要自己滚");
});
