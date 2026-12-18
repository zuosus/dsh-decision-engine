/**
 * 「人工审核比例」与「密钥保存位置」统一为同一套分段控件（DEC-110）。
 *
 * 用户原话——「Review tolerance 的选择控件目前并不是 segmented control，
 * 而是 buttons 挨到一起。请修改为 API key storage 里的那种 segmented control」。
 * DEC-095 给 tolerance 做的是「共一条外框 + 段间分隔线」的样式，与
 * DEC-107 给 API key storage 做的「2px 内衬 + 缝隙 + 选中色块」不是同一套。
 * 本文件钉住两处现在用同一组类名与同一套 CSS 规则。
 *
 * 硬要求：
 *   1. 配置页与决策历史页的 ToleranceSlider 容器都带
 *      `de-cfg__seg de-cfg__seg--block`，段带 `de-cfg__seg-item`；
 *      旧的 `de-tolerance__*` 类与 CSS 规则清零；
 *   2. CSS 的 `.de-cfg__seg--block` 规则不再限定在 `.de-settings` 下——
 *      决策历史页不在该外壳里，仍须拿到同一套外形；
 *   3. 容器承担唯一外框与 2px 内衬，段间用 gap 而不是分隔线，
 *      选中段走 --de-accent 反色。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const CSS = readFileSync(new URL("../lib/client.config.css", import.meta.url), "utf8");
const BUNDLE = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
let loadSeq = 0;

const tolerance = {
  level: "default",
  levels: ["autonomous", "relaxed", "default", "cautious"],
  presets: [
    { id: "autonomous", label: "自治", summary: "自治：从不询问用户", percentile: null },
    { id: "relaxed", label: "轻松", summary: "轻松：只问最前 1%", percentile: 0.99 },
    { id: "default", label: "默认", summary: "默认：沿用模型判断", percentile: null },
    { id: "cautious", label: "谨慎", summary: "谨慎：再多问 25%", percentile: 0.75 },
  ],
  calibration: { samples: 0, ready: false, minSamples: 50, fallbackSeverity: null },
};
const decisions = {
  points: [],
  modes: ["off", "observe", "enforce"],
  cache: { size: 0 },
  tolerance,
};
const status = {
  enabled: true, mode: "shadow", provider: "systemone", providerValid: true,
  providerCatalog: [], baseUrl: "https://example.test", rawBaseUrl: "https://example.test",
  customBaseUrl: "", customEndpointStyle: "auto", customModel: "", customHeaders: "",
  customApiKeyEnv: "", customKeyConfigured: false, model: "自动", rawModel: "",
  rawModels: {}, thinkMode: "never", timeoutMs: 8000,
  keyConfigured: true, keyStorage: "credentials", keyStatus: {},
  stats: { requests: 0, cached: 0 }, serverProvider: { enabled: false, status: "idle" },
};

function stubReact(states) {
  let stateIndex = 0;
  return {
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
    useSyncExternalStore: (_s, _g, getServerSnapshot) =>
      typeof getServerSnapshot === "function" ? getServerSnapshot() : null,
  };
}

async function loadComponent(states) {
  const source = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
  let component;
  globalThis.window = {
    __ModuleLoader__: {
      load({ factory }) {
        const bundle = factory((name) => {
          if (name === "react") return stubReact(states);
          throw new Error(`unexpected require: ${name}`);
        });
        const registered = [];
        bundle.apply({
          logger: { info() {}, warn() {} },
          locale: {
            register: () => () => {},
            getSnapshot: () => ({ active: "zh", locales: [], revision: 1 }),
            subscribe: () => () => {},
          },
          slots: {
            inject(_slot, callback) { callback(); return () => {}; },
            register(_meta, comp) { registered.push(comp); return () => {}; },
          },
          effect(body) {
            const iterator = body();
            let step = iterator.next();
            while (!step.done) step = iterator.next(step.value);
            return () => {};
          },
        });
        component = registered[0];
      },
    },
  };
  await import(`data:text/javascript;base64,${
    Buffer.from(source + `\n// tolerance-segmented-${++loadSeq}\n`, "utf8").toString("base64")
  }`);
  return component;
}

function nodes(node, predicate = () => true, out = []) {
  if (Array.isArray(node)) node.forEach((child) => nodes(child, predicate, out));
  else if (node && typeof node === "object") {
    if (predicate(node)) out.push(node);
    nodes(node.children, predicate, out);
  }
  return out;
}
const hasClass = (node, name) => (node.props?.className ?? "").split(/\s+/).includes(name);

test("配置页的 tolerance 用 de-cfg__seg--block 分段控件", async () => {
  const component = await loadComponent({ 0: status, 11: decisions });
  const root = component({ view: "config" });
  const stop = nodes(root, (n) => n.type === "button" && hasClass(n, "de-tolerance__stop"));
  assert.equal(stop.length, 0, "旧 de-tolerance__stop 类应清零");
  const segs = nodes(root, (n) => n.props?.className === "de-cfg__seg de-cfg__seg--block"
    && n.props?.["aria-label"] === "人工审核比例");
  assert.equal(segs.length, 1, "应渲染 de-cfg__seg--block 的 tolerance 容器");
  const items = nodes(segs[0], (n) => n.type === "button" && hasClass(n, "de-cfg__seg-item"));
  assert.equal(items.length, 4, "四档都应是 de-cfg__seg-item");
  assert.equal(items.filter((n) => n.props["aria-pressed"] === true).length, 1,
    "只能有一档选中");
});

test("源码与 CSS 里旧的 de-tolerance__ 选择器清零（注释不算）", () => {
  // 注释里提到旧类名无妨：真正要清零的是 DOM 类名与 CSS 规则。
  const code = BUNDLE.replace(/\/\*[\s\S]*?\*\//g, "");
  assert.equal(/de-tolerance__/.test(code), false, "bundle 代码里仍残留 de-tolerance__* 类名");
  const css = CSS.replace(/\/\*[\s\S]*?\*\//g, "");
  assert.equal(/de-tolerance__/.test(css), false, "CSS 规则里仍残留 de-tolerance__*");
});

test("分段控件 CSS 在 .de-settings 内外都生效：外框在容器、段间用 gap、选中反色", () => {
  // 以行首锚定选择器，避免命中注释里提到的同名类。
  const rule = (selectorLiteral) => {
    const re = new RegExp(`^${selectorLiteral.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\{`, "m");
    const match = re.exec(CSS);
    assert.ok(match, `CSS 缺少规则 ${selectorLiteral}`);
    const open = CSS.indexOf("{", match.index);
    const close = CSS.indexOf("}", open);
    return CSS.slice(open + 1, close);
  };

  // 外框与内衬在基础 .de-cfg__seg 上；不再限定 .de-settings，决策历史页
  // （不在该外壳里）也要拿到同一套外形。
  const seg = rule(".de-cfg__seg");
  assert.match(seg, /display:\s*inline-grid/, "容器用等宽 grid 横排各段（DEC-142）");
  assert.match(seg, /grid-auto-columns:\s*1fr/, "各段等宽，匹配滑块按索引移动的轨道");
  assert.match(seg, /gap:\s*2px/, "段间用 2px 内衬缝隙，而不是分隔线");
  assert.match(seg, /padding:\s*2px/, "容器承担 2px 内衬");
  assert.match(seg, /border:\s*1px\s+solid\s+var\(--de-border\)/, "容器承担唯一外框");
  assert.match(seg, /border-radius/, "容器承担圆角");
  // 块级修饰：占满整行、等宽。
  const block = rule(".de-cfg__seg--block");
  assert.match(block, /display:\s*grid/, "块级容器横排四档");
  assert.match(block, /width:\s*100%/, "容器占满正文列");
  // 段：透明外框（基础规则），块级只补尺寸。DEC-144：超宽标签换行。
  const item = rule(".de-cfg__seg--block .de-cfg__seg-item");
  assert.doesNotMatch(item, /white-space:\s*nowrap/, "块级分段不再强制单行");
  const baseItem = rule(".de-cfg__seg-item");
  assert.match(baseItem, /border:\s*1px\s+solid\s+transparent/, "段自身不画可见外框");
  assert.match(baseItem, /background:\s*transparent/, "未选中段没有背景色");
  assert.match(baseItem, /white-space:\s*normal/, "段标签超宽时换成多行");
  assert.match(baseItem, /overflow-wrap:\s*anywhere/, "长标签可断行，不撑破等宽轨道");
  assert.match(baseItem, /display:\s*flex/, "段按钮用 flex 让多行文字垂直居中");
  assert.match(baseItem, /text-align:\s*center/, "多行文字水平居中");
  // DEC-142 起高亮统一由单个滑块承担：选中段自身透明、文字反色。
  const thumb = rule(".de-cfg__seg-thumb");
  assert.match(thumb, /background:\s*var\(--de-accent\)/, "滑块用 --de-accent 统一高亮");
  assert.match(thumb, /transition:\s*transform/, "切换选中项时滑块移动有动画");
  const active = rule('.de-cfg__seg-item[aria-pressed="true"]');
  assert.match(active, /var\(--dsw-alias-state-business-contrast/, "选中段文字用宿主对比色");
});

test("决策历史页能拿到分段控件所需的语义令牌", () => {
  // .de-tolerance 曾把令牌挂在控件自身，因为决策历史页不在 .de-settings 里。
  // 换成共用 de-cfg__seg 后，令牌仍需在那处可用——或定义在 .de-cfg__seg 自身。
  const hasTokens = (selector) => {
    const index = CSS.indexOf(selector);
    if (index < 0) return false;
    const open = CSS.indexOf("{", index);
    const close = CSS.indexOf("}", open);
    const body = CSS.slice(open + 1, close);
    return ["--de-border", "--de-accent", "--de-text", "--de-muted", "--de-surface"]
      .every((t) => new RegExp(`${t}:\\s*var\\(--dsw-alias-`).test(body));
  };
  assert.ok(hasTokens(".de-cfg__seg {") || hasTokens(".de-cfg__seg--block {"),
    "分段控件需在自身定义语义令牌，决策历史页（无 .de-settings 外壳）才能拿到");
});
