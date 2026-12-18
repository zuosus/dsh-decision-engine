/**
 * 设置页分段控件统一外观 + 高亮滑动指示器（DEC-142）。
 *
 * 用户反馈设置页的 segmented control 有三种长相：未选中透明、未选中灰底、
 * guard behavior 按 data-tone 给不同选中色。本文件钉住：
 *   1. 所有分段控件用同一套 DOM（容器 + 单个滑块 + aria-pressed 段）；
 *   2. 未选中段透明、无灰底，选中高亮统一走 --de-accent，不再有按模式变色的规则；
 *   3. 滑块位置由 --de-seg-index / --de-seg-count 驱动，CSS transform 过渡负责移动动画；
 *   4. 旧的通用按钮选中背景规则不再命中分段控件。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const CSS = readFileSync(new URL("../lib/client.config.css", import.meta.url), "utf8");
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

function statusWith(over = {}) {
  return {
    enabled: true,
    mode: "shadow",
    provider: "systemone",
    providerValid: true,
    providerCatalog: [],
    baseUrl: "https://example.test",
    rawBaseUrl: "https://example.test",
    customBaseUrl: "",
    customEndpointStyle: "auto",
    customModel: "",
    customHeaders: "",
    customApiKeyEnv: "",
    customKeyConfigured: false,
    model: "自动",
    rawModel: "",
    rawModels: {},
    thinkMode: "never",
    timeoutMs: 8000,
    keyConfigured: true,
    keyStorage: "credentials",
    keyStatus: {},
    stats: { requests: 0, cached: 0 },
    serverProvider: { enabled: false, status: "idle" },
    decisionsTabEnabled: true,
    approvalDetailReadable: true,
    taskTierTiming: "turn",
    taskTierTimings: ["turn", "step", "turn-tool"],
    taskTierCriticalModels: [],
    taskTierRegularModels: [],
    taskTierToolModels: [],
    taskTierInfo: { effortPlan: {}, invalidRoutes: {} },
    modelCatalog: { available: true, providers: [], models: [], effortOrder: ["off", "low", "medium", "high", "max"] },
    delegatePreference: "default",
    delegatePreferences: ["inline", "default", "delegate"],
    delegateConfidenceFloor: 0.5,
    delegateParallelFloor: 0.5,
    backupModel: { enabled: false, ready: false, blocked: "off", uses: 0 },
    ...over,
  };
}

function decisionsWith(over = {}) {
  return {
    points: [
      { id: "taskTier", label: "任务档位", mode: "off", available: true, mounted: true, summary: "任务档位说明" },
      { id: "authorize", label: "工具授权", mode: "enforce", available: true, mounted: true, summary: "授权说明" },
      { id: "retrieval", label: "检索", mode: "observe", available: true, mounted: true, summary: "检索说明" },
    ],
    modes: ["off", "observe", "enforce"],
    tolerance: { ...tolerance },
    cache: { size: 0 },
    ...over,
  };
}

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

async function render({ status = statusWith(), decisions = decisionsWith() } = {}) {
  const source = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
  const states = { 0: status, 11: decisions, 16: "guard" };
  const components = [];
  globalThis.window = {
    __ModuleLoader__: {
      load({ factory }) {
        const bundle = factory((name) => {
          if (name === "react") return stubReact(states);
          throw new Error(`unexpected require: ${name}`);
        });
        bundle.apply({
          logger: { info() {}, warn() {} },
          locale: {
            register: () => () => {},
            getSnapshot: () => ({ active: "zh", locales: [], revision: 1 }),
            subscribe: () => () => {},
          },
          slots: {
            inject(_slot, callback) { callback(); return () => {}; },
            register(_meta, comp) { components.push(comp); return () => {}; },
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
  await import(`data:text/javascript;base64,${
    Buffer.from(source + `\n// segmented-control-${++loadSeq}\n`, "utf8").toString("base64")
  }`);
  return components[0]({ view: "config" });
}

function findAll(node, predicate = () => true, out = []) {
  if (node === null || node === undefined || typeof node !== "object") return out;
  if (Array.isArray(node)) { node.forEach((child) => findAll(child, predicate, out)); return out; }
  if (predicate(node)) out.push(node);
  findAll(node.children, predicate, out);
  return out;
}
const hasClass = (node, name) => (node.props?.className ?? "").split(/\s+/).includes(name);
const isSeg = (node) => node.type === "div" && hasClass(node, "de-cfg__seg");
const buttonsOf = (node) => (node.children ?? []).filter((child) => child?.type === "button");
const textOf = (node, out = []) => {
  if (node === null || node === undefined || node === false) return out;
  if (typeof node === "string" || typeof node === "number") { out.push(String(node)); return out; }
  if (Array.isArray(node)) { node.forEach((child) => textOf(child, out)); return out; }
  if (typeof node === "object") textOf(node.children, out);
  return out;
};
const cssRule = (selector) => {
  const marker = "\n" + selector + " {";
  const hit = CSS.indexOf(marker);
  assert.ok(hit >= 0, "CSS 缺少规则 " + selector);
  const open = CSS.indexOf("{", hit);
  const close = CSS.indexOf("}", open);
  return CSS.slice(open + 1, close);
};

test("所有分段控件渲染同一个滑块：透明段 + 单个 aria-hidden 指示器", async () => {
  const root = await render();
  const segs = findAll(root, isSeg);
  assert.ok(segs.length >= 6, `应覆盖设置页全部 6+ 组分段控件，实际 ${segs.length}`);
  for (const seg of segs) {
    const children = seg.children ?? [];
    const thumbs = children.filter((child) => hasClass(child, "de-cfg__seg-thumb"));
    assert.equal(thumbs.length, 1, "每组分段控件必须有且只有一个高亮滑块");
    assert.equal(thumbs[0].type, "span");
    assert.equal(thumbs[0].props["aria-hidden"], "true");
    const buttons = buttonsOf(seg);
    assert.ok(buttons.length >= 2, "分段控件至少两段");
    assert.equal(buttons.filter((b) => b.props["aria-pressed"] === true).length, 1, "恰好一段选中");
    const activeIndex = buttons.findIndex((b) => b.props["aria-pressed"] === true);
    assert.equal(seg.props["data-seg-count"], String(buttons.length), "容器记录总段数供滑块算宽度");
    assert.equal(seg.props.style["--de-seg-count"], String(buttons.length));
    assert.equal(seg.props.style["--de-seg-index"], String(activeIndex), "滑块索引必须等于选中段位置");
    for (const button of buttons) {
      assert.ok(hasClass(button, "de-cfg__seg-item"));
      assert.equal(Object.hasOwn(button.props, "data-tone"), false, "分段控件不再按模式给不同选中色");
    }
  }
  const tierSeg = segs.find((seg) => seg.props["data-tier-segmented"] === "true");
  assert.ok(tierSeg, "任务档位三档分页也应走共享 segmentedControl（DEC-142 / DEC-143）");
  const tierButtons = buttonsOf(tierSeg);
  assert.equal(tierButtons.length, 3);
  assert.equal(tierSeg.props.style["--de-seg-index"], "0", "默认关键/攻坚档在第一位");
  assert.equal(tierButtons[0].props["aria-controls"], "de-task-tier-panel-critical");
  assert.equal(tierButtons[0].props["aria-labelledby"], "de-task-tier-tab-label-critical");
});

test("切换选中项只改 --de-seg-index：滑块位置随选中段移动", async () => {
  const root = await render({
    status: statusWith({ keyStorage: "config", taskTierTiming: "step" }),
    decisions: decisionsWith({ tolerance: { ...tolerance, level: "cautious" } }),
  });
  const segs = findAll(root, isSeg);
  const storage = segs.find((seg) => seg.props["aria-label"] === "密钥保存位置");
  assert.equal(storage.props.style["--de-seg-index"], "1", "第二档选中时滑块索引为 1");
  const tol = segs.find((seg) => seg.props["aria-label"] === "人工审核比例");
  assert.equal(tol.props.style["--de-seg-index"], "3", "第四档选中时滑块索引为 3");
  assert.equal(tol.props.style["--de-seg-count"], "4");
  const timing = segs.find((seg) => buttonsOf(seg).some((b) => (b.children ?? []).join("").includes("每步一次")));
  assert.ok(timing, "应找到判定时机分段控件");
  assert.equal(timing.props.style["--de-seg-index"], "1", "判定时机第二档选中");
  const delegate = segs.find((seg) => seg.props["data-field"] === "delegatePreference");
  assert.equal(delegate.props.style["--de-seg-index"], "1", "分派偏好默认档在中间");
});

test("顶层五个大 tab 用 segmented control 代替 tab bar（DEC-145）", async () => {
  const root = await render();
  const top = findAll(root, (node) => isSeg(node) && hasClass(node, "de-settings__tabs"))[0];
  assert.ok(top, "顶层导航必须是带 de-settings__tabs 标记的 de-cfg__seg 分段控件");
  assert.ok(hasClass(top, "de-cfg__seg--block"), "五个大 tab 占满正文列");
  assert.equal(top.props["data-seg-sliding"], "true");
  assert.equal(top.props["data-seg-count"], "5");
  assert.equal(top.props.style["--de-seg-index"], "1", "注入的当前 tab 是 guard（第 2 项）");
  assert.equal(top.props.role, "group");
  assert.equal(top.props["aria-label"], "决策引擎");
  assert.equal((top.children ?? []).filter((child) => hasClass(child, "de-cfg__seg-thumb")).length, 1, "顶层导航也只有一个滑块");
  const buttons = buttonsOf(top);
  assert.equal(buttons.length, 5);
  assert.deepEqual(buttons.map((button) => textOf(button).join("")), ["连接方式", "守卫行为", "任务档位", "记录与展示", "统计与对比"]);
  assert.deepEqual(buttons.map((button) => button.props.key), ["connection", "guard", "taskTier", "record", "stats"]);
  assert.deepEqual(buttons.map((button) => button.props["aria-pressed"]), [false, true, false, false, false]);
  assert.deepEqual(buttons.map((button) => button.props["aria-current"]), [undefined, "page", undefined, undefined, undefined]);
  for (const button of buttons) {
    assert.ok(hasClass(button, "de-cfg__seg-item"), "顶层 tab 复用 de-cfg__seg-item 外观与换行规则");
    assert.equal(typeof button.props.onClick, "function");
  }
});

test("顶层导航的旧 tab bar 下划线样式已移除，只保留分段控件的间距（DEC-145）", () => {
  const bar = cssRule(".de-settings__tabs");
  assert.match(bar, /margin-bottom:\s*var\(--de-space-3\)/);
  assert.doesNotMatch(bar, /border-bottom:/, "不再画整条 tab bar 下划线");
  assert.doesNotMatch(CSS, /\.de-settings__tabs button\s*\{/, "旧的独立 tab 按钮样式已移除");
  assert.doesNotMatch(CSS, /\.de-settings__tabs button\[aria-current="page"\]/, "旧的下划线选中态已移除");
  assert.match(CSS, /\.de-settings__tabs \.de-tab__warn\s*\{[^}]*color:/, "统计 tab 的报警图标仍是可读的警示色");
});

test("CSS 统一：未选中透明、选中统一 accent、滑块 transform 过渡", () => {
  const seg = cssRule(".de-cfg__seg");
  assert.match(seg, /display:\s*inline-grid/, "等宽列用 grid，不再按内容宽度各占一段");
  assert.match(seg, /grid-auto-columns:\s*1fr/);
  assert.match(seg, /gap:\s*2px/);
  assert.match(seg, /padding:\s*2px/);
  assert.match(seg, /border:\s*1px\s+solid\s+var\(--de-border\)/);
  assert.doesNotMatch(seg, /background:(?!\s*transparent)/, "容器自身不铺底色");

  const item = cssRule(".de-cfg__seg-item");
  assert.match(item, /background:\s*transparent/, "未选中段没有背景色");
  const hover = cssRule(".de-cfg__seg-item:hover");
  assert.match(hover, /background:\s*transparent/, "悬停也不铺灰底");
  assert.match(hover, /color:\s*var\(--de-text\)/);

  const active = cssRule('.de-cfg__seg-item[aria-pressed="true"]');
  assert.match(active, /background:\s*var\(--de-accent\)\s*!important/, "无滑块时回退到统一的 accent 色块");
  assert.match(active, /var\(--dsw-alias-state-business-contrast/, "选中文字用宿主对比色");

  const slidingActive = cssRule('.de-cfg__seg[data-seg-sliding="true"] .de-cfg__seg-item[aria-pressed="true"]');
  assert.match(slidingActive, /background:\s*transparent\s*!important/, "有滑块时选中段自身透明，颜色由滑块提供");

  const thumb = cssRule(".de-cfg__seg-thumb");
  assert.match(thumb, /background:\s*var\(--de-accent\)/, "滑块统一使用 accent 高亮");
  assert.match(thumb, /transition:\s*transform\s+\d+ms/, "滑块移动必须是 transform 过渡动画");
  assert.match(thumb, /transform:\s*translateX\(calc\(var\(--de-seg-index\)/);
  assert.match(thumb, /width:\s*calc\([^;]*var\(--de-seg-count\)/);

  assert.doesNotMatch(CSS, /\.de-cfg__seg-item[^{}]*data-tone/, "不再有按 enforce/observe 变色的分段规则");
  assert.match(
    CSS,
    /\.de-settings \.de-cfg__control button\[aria-pressed\]:not\(\.de-cfg__seg-item\)/,
    "通用按钮的灰底规则必须排除分段控件",
  );
  assert.match(
    CSS,
    /@media \(prefers-reduced-motion: reduce\)\s*\{[\s\S]*?\.de-cfg__seg-thumb\s*\{[^}]*transition:\s*none/,
    "减少动态偏好下关闭滑块过渡",
  );
});

test("标签超过 tab 宽度时多行显示：不 nowrap、不裁切、不撑破等宽轨道", () => {
  const base = cssRule(".de-cfg__seg-item");
  assert.match(base, /white-space:\s*normal/, "允许在段宽内换行");
  assert.match(base, /overflow-wrap:\s*anywhere/, "长单词或连续字符可断行");
  assert.match(base, /text-align:\s*center/, "多行文字水平居中");
  assert.match(base, /display:\s*flex/, "段按钮用 flex 垂直居中多行文字");
  assert.match(base, /align-items:\s*center/);
  assert.match(base, /justify-content:\s*center/);
  assert.match(base, /min-width:\s*0/, "grid 项可收缩到列宽，不被长标签撑开");
  const blockItem = cssRule(".de-cfg__seg--block .de-cfg__seg-item");
  assert.doesNotMatch(blockItem, /white-space:\s*nowrap/, "块级分段不再强制单行");
  assert.doesNotMatch(blockItem, /overflow:\s*hidden/, "不裁切换行后的标签");
  const seg = cssRule(".de-cfg__seg");
  assert.match(seg, /align-items:\s*stretch/, "多行时各段仍等高，滑块覆盖整段高度");
});

