/**
 * 「人工审核比例」控件的**设计验收**。
 *
 * DEC-088 去掉贯穿圆点的横线，DEC-095 合并为 iOS 式分段控件，
 * DEC-110 起与「密钥保存位置」统一为同一套 de-cfg__seg--block 分段控件。
 * 本文件守住仍然有效的约束：四档一整块、选中走 aria-pressed、标签不换行、
 * 颜色全走宿主语义令牌、不再有旧轨道横线与硬编码配色。
 * 与 API key storage 共用控件的外形细节由 tolerance-segmented-unified.test.js 守。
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

async function renderConfig() {
  const source = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
  const states = { 0: status, 11: decisions };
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
    useSyncExternalStore: (_s, _g, getServerSnapshot) =>
      typeof getServerSnapshot === "function" ? getServerSnapshot() : null,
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
    Buffer.from(source + `\n// tolerance-design-${++loadSeq}\n`, "utf8").toString("base64")
  }`);
  return component({ view: "config" });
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

test("配置页四档渲染为共用分段控件，且只有一档选中", async () => {
  const root = await renderConfig();
  const seg = nodes(root, (n) => n.props?.className === "de-cfg__seg de-cfg__seg--block"
    && n.props?.["aria-label"] === "人工审核比例");
  assert.equal(seg.length, 1, "应有一个 tolerance 分段控件容器");
  const stops = nodes(seg[0], (n) => n.type === "button" && hasClass(n, "de-cfg__seg-item"));
  assert.equal(stops.length, 4, `应有四个分段按钮，实际 ${stops.length}`);
  const active = stops.filter((node) => node.props["aria-pressed"] === true);
  assert.equal(active.length, 1, "只能有一个选中档位");
  assert.equal(nodes(root, (node) => node.props?.className === "de-tolerance__rail").length, 0,
    "不应再渲染贯穿圆点的轨道横线");
});

test("轨道横线与内联硬编码颜色已从源码移除", () => {
  for (const key of ["toleranceRail", "toleranceDot", "toleranceLabel", "toleranceStop"]) {
    assert.equal(new RegExp(`\\b${key}\\b`, "m").test(BUNDLE), false,
      `bundle 里仍残留旧的 ${key} 内联样式`);
  }
  assert.equal(/toleranceRail/.test(CSS), false, "CSS 里不该有轨道横线");
  const sliderSource = BUNDLE.slice(
    BUNDLE.indexOf("function ToleranceSlider"),
    BUNDLE.indexOf("function providerText"),
  );
  for (const color of ["#818cf8", "#6366f1", "rgba(128,128,128"]) {
    assert.equal(sliderSource.includes(color), false, `滑块组件里仍有硬编码配色 ${color}`);
  }
});

test("CSS 用宿主语义令牌画分段控件：令牌在控件自身、超宽标签换行、选中反色", () => {
  // 令牌定义在 .de-cfg__seg 自己身上：决策历史页不在 .de-settings 里也需要。
  const containerMatch = /^\.de-cfg__seg\s*\{([\s\S]*?)\}/m.exec(CSS);
  assert.ok(containerMatch, "CSS 缺少 .de-cfg__seg 规则");
  for (const token of ["--de-border", "--de-accent", "--de-muted", "--de-surface", "--de-text"]) {
    assert.match(containerMatch[1], new RegExp(`${token}:\\s*var\\(--dsw-alias-`),
      `${token} 必须映射到宿主语义变量`);
  }
  // DEC-144：标签超过段宽时换成多行，不再用 nowrap 把文字撑出轨道或裁掉。
  assert.match(CSS, /\.de-cfg__seg-item\s*\{[^}]*white-space:\s*normal/,
    "分段标签允许在段宽内换行");
  assert.match(CSS, /\.de-cfg__seg-item\s*\{[^}]*overflow-wrap:\s*anywhere/,
    "长单词或连续字符也要能断行");
  assert.doesNotMatch(CSS, /\.de-cfg__seg--block \.de-cfg__seg-item[^{}]*\{[^}]*white-space:\s*nowrap/,
    "块级分段不再强制单行");
  // 选中态文字仍是宿主 contrast 变量；DEC-142 起统一高亮由滑块用 --de-accent 承担。
  const activeMatch = /^\.de-cfg__seg-item\[aria-pressed="true"\]\s*\{([\s\S]*?)\}/m.exec(CSS);
  assert.ok(activeMatch, "CSS 缺少选中态规则");
  assert.match(activeMatch[1], /var\(--dsw-alias-state-business-contrast/, "选中态文字用宿主 contrast 变量");
  const thumbMatch = /^\.de-cfg__seg-thumb\s*\{([\s\S]*?)\}/m.exec(CSS);
  assert.ok(thumbMatch, "CSS 缺少高亮滑块规则");
  assert.match(thumbMatch[1], /var\(--de-accent\)/, "滑块用 --de-accent 统一高亮");
});
