/** Configuration design acceptance: same module-loader/React SSR stub as client-ui. */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { providerCatalog } from "../lib/providers.js";

const cssPath = new URL("../lib/client.config.css", import.meta.url);
const css = existsSync(cssPath) ? readFileSync(cssPath, "utf8") : "";
let loadSeq = 0;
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

async function render(slots = {}) {
  const source = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
  const states = { 0: status, 4: false, ...slots };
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
  const unique = `${source}\n// config-design-${++loadSeq}\n`;
  await import(`data:text/javascript;base64,${Buffer.from(unique).toString("base64")}`);
  assert.equal(typeof component, "function", "loader must register the config component");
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
function text(node) {
  if (Array.isArray(node)) return node.map(text).join(" ");
  if (node && typeof node === "object") return text(node.children);
  return typeof node === "string" || typeof node === "number" ? String(node) : "";
}
function associatedLabel(root, control) {
  const ids = String(control.props["aria-labelledby"] ?? "").trim().split(/\s+/).filter(Boolean);
  assert.ok(ids.length, "control must have aria-labelledby");
  const labels = ids.map((id) => nodes(root, (node) => node.props.id === id));
  labels.forEach((matches) => assert.equal(matches.length, 1, "label ID must resolve uniquely"));
  assert.ok(labels.some(([label]) => text(label).trim()), "associated label must be readable");
  return labels.flat();
}

// Extract balanced at-rule bodies rather than depending on formatting or breakpoint spelling.
function atRuleBodies(source, pattern) {
  const bodies = [];
  for (const match of source.matchAll(pattern)) {
    const start = source.indexOf("{", match.index);
    let depth = 1;
    let end = start + 1;
    for (; end < source.length && depth; end++) {
      if (source[end] === "{") depth++;
      if (source[end] === "}") depth--;
    }
    bodies.push(source.slice(start + 1, end - 1));
  }
  return bodies;
}

test("default config root exposes de-settings scope", async () => {
  const root = await render();
  assert.ok(hasClass(root, "de-settings"), "config root is missing className de-settings");
});

test("provider row owns its grid of labelled buttons", async () => {
  const root = await render();
  const row = nodes(root, (node) => hasClass(node, "de-cfg__row") && node.props["data-field"] === "provider")[0];
  assert.ok(row, "provider row missing de-cfg__row / data-field=provider");
  const grid = nodes(row, (node) => hasClass(node, "de-cfg__provider-grid"))[0];
  assert.ok(grid, "provider row missing de-cfg__provider-grid");
  const buttons = nodes(grid, (node) => node.type === "button" && Object.hasOwn(node.props, "aria-pressed"));
  assert.ok(buttons.length > 1, "provider grid must render one button per provider");
  // DEC-099：内置 `custom` 预设已移除，自定义 provider 由列表提供；
  // grid 末尾保留一个「＋ 自定义」按钮来新增它们。
  assert.ok(buttons.some((button) => text(button).includes("自定义")),
    "provider grid must keep the add-custom-provider button");
  const selected = buttons.find((button) => button.props["aria-pressed"] === true);
  assert.ok(selected && text(selected).includes("System One"), "default selected provider must be System One");
  for (const button of buttons) {
    const labels = associatedLabel(root, button);
    assert.ok(labels.some((label) => nodes(row).includes(label)), "provider button label must belong to its row");
    assert.ok(labels.some((label) => text(label).includes("服务提供方")), "button must name its row title");
  }
});

test("config toggles have readable, unique aria-labelledby targets", async () => {
  const root = await render();
  // DEC-145：顶层分区导航改用 segmented control 后也带 aria-pressed；它是
  // 页面级导航（按钮文字即名称、容器有 aria-label），不属于配置行内的开关，
  // 不要求挂到某个 de-cfg-field-* 标签上。
  const topNav = nodes(root, (node) => hasClass(node, "de-settings__tabs"))[0];
  assert.ok(topNav, "top-level segmented navigation missing");
  const topNavButtons = new Set(nodes(topNav, (node) => node.type === "button"));
  const toggles = nodes(root, (node) => (Object.hasOwn(node.props, "aria-pressed") || node.props.role === "switch") && !topNavButtons.has(node));
  assert.ok(toggles.length, "default configuration must render toggles");
  for (const toggle of toggles) associatedLabel(root, toggle);
});

test("static configuration stylesheet uses scoped semantic spacing tokens", () => {
  assert.match(css, /\.de-settings\b/, "static CSS must have a de-settings scope");
  assert.match(css, /--de-space-2\s*:/, "static CSS must define semantic spacing token --de-space-2");
});

test("配置分区正文不再画左侧竖线，也不留左缩进（DEC-146）", () => {
  const match = /^\.de-settings \.de-cfg__section\s*\{([\s\S]*?)\}/m.exec(css);
  assert.ok(match, "CSS 缺少 .de-settings .de-cfg__section 规则");
  assert.match(match[1], /border-left:\s*(?:0|none)/, "非 stats 的四个 tab 正文左侧不再有竖线");
  assert.match(match[1], /padding:\s*var\(--de-space-1\)\s+0\s+0\s+0/, "去掉左侧内边距，正文与导航、统计页左对齐");
});

test("single-file loader embeds the static stylesheet without drift", () => {
  const source = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
  const embedded = source.match(/const CFG_SECTION_CSS\s*=\s*`([\s\S]*?)`;/);
  assert.ok(embedded, "single-file client must retain its static CSS injection source");
  assert.equal(embedded[1].trim(), css.trim(), "embedded configuration CSS must match client.config.css");
});

test("narrow container stacks config rows and collapsed bodies remain hidden", () => {
  const narrow = atRuleBodies(css, /@container\b[^{}]*(?:max-width|width\s*<)[^{}]*\{/g);
  assert.ok(narrow.length, "configuration needs a narrow container query");
  assert.ok(narrow.some((body) =>
    /\.de-cfg__row\b[^{}]*\{[^{}]*flex-direction\s*:\s*column\b/.test(body)
    || /\.de-cfg__text[^{}]*\.de-cfg__control[^{}]*\{[^{}]*grid-column\s*:\s*1\s*\/\s*-1/.test(body)),
    "narrow container must stack config rows vertically (flex column or full-width grid children)");
  assert.match(css, /\.de-settings[^{}]*\[hidden\][^{}]*\{[^{}]*display\s*:\s*none\b/,
    "scoped hidden bodies must keep display:none despite flex layout");
});

test("configuration CSS includes visible keyboard focus and reduced motion", () => {
  assert.match(css, /\.de-settings[^{}]*:focus-visible\s*\{[^{}]*(?:outline|box-shadow)\s*:/,
    "scoped focus-visible must provide a visible focus indicator");
  const reduced = atRuleBodies(css, /@media\b[^{}]*prefers-reduced-motion\s*:\s*reduce[^{}]*\{/g);
  assert.ok(reduced.some((body) => /(?:transition|animation)(?:-duration)?\s*:\s*(?:none|0(?:s|ms)?)/.test(body)),
    "reduced-motion query must disable or reduce movement");
});

test("configuration stylesheet removes old multicolour icon tone backgrounds", () => {
  assert.ok(css.trim(), "configuration stylesheet must exist before testing absence");
  assert.doesNotMatch(css, /\.de-cfg__section-ic--(?:business|success|warn|neutral)[^{}]*\{[^{}]*background\s*:/,
    "old per-tone icon backgrounds must not survive the redesign");
  assert.doesNotMatch(css, /--de-cfg-tone\s*:\s*color-mix/,
    "old multicolour section tone variables must not survive the redesign");
});

test("锁定的本地配置块：灰化 + 只读说明不被灰化（DEC-103）", () => {
  assert.ok(css.trim(), "configuration stylesheet must exist before asserting lock styles");
  // 整块灰化：条子本身（除说明行外）降透明度并去色。
  assert.match(css, /\.de-settings \.de-cfg__local--locked > \*:not\(\.de-cfg__local-lock\)\s*\{[^}]*filter:\s*grayscale\(1\)/,
    "locked block must desaturate its rows");
  // 鼠标层也挡住：只在渲染时给 disabled 会漏掉指针悬停反馈（行看着还能点）。
  assert.match(css, /\.de-settings \.de-cfg__local--locked\s*\{[^}]*pointer-events:\s*none/,
    "locked block must not react to the pointer");
  // 说明行必须**不**被灰掉，否则它和灰字一起沉下去就等于没写；
  // 而且父级关掉 pointer-events 后它要能重新接收指针（可选中、可读）。
  assert.match(css, /\.de-settings \.de-cfg__local--locked \.de-cfg__local-lock\s*\{[^}]*pointer-events:\s*auto/,
    "the lock notice must stay interactive/readable inside a locked block");
});

test("服务提供方用 grid 线框 buttons 渲染在标题与说明之间，选中高亮反色", async () => {
  const root = await render();
  const row = nodes(root, (node) => hasClass(node, "de-cfg__row") && node.props["data-field"] === "provider")[0];
  assert.ok(row, "provider row missing de-cfg__row / data-field=provider");

  // grid 容器是标题与 hint 之间的兄弟节点（不是塞进右侧 control）。
  const textCol = nodes(row, (node) => hasClass(node, "de-cfg__text"))[0];
  assert.ok(textCol, "provider row missing de-cfg__text");
  const children = (textCol.children ?? []).filter((node) => node !== null && typeof node === "object");
  const label = children.find((node) => hasClass(node, "de-cfg__label"));
  const hint = children.find((node) => hasClass(node, "de-cfg__hint"));
  const grid = children.find((node) => hasClass(node, "de-cfg__provider-grid"));
  assert.ok(grid, "provider grid must live between the title and the desc");
  assert.ok(children.indexOf(grid) > children.indexOf(label) && children.indexOf(grid) < children.indexOf(hint),
    "provider grid must be placed between the title and the desc");

  // 每个 provider 一个 button，选中态用 aria-pressed 表达；选中项高亮反色由 CSS 承担。
  const buttons = nodes(grid, (node) => node.type === "button" && Object.hasOwn(node.props, "aria-pressed"));
  // DEC-099：末尾多一个「＋ 自定义」按钮（新增自定义 provider）。
  assert.equal(buttons.length, status.providerCatalog.length + 1,
    `按钮数应等于 provider 清单长度 + 1（新增按钮），实际 ${buttons.length}`);
  const pressed = buttons.filter((node) => node.props["aria-pressed"] === true);
  assert.equal(pressed.length, 1, "exactly one provider button must be selected");
  assert.ok(text(pressed[0]).includes("System One"), "default selected provider must be System One");
  for (const button of buttons) assert.equal(typeof button.props.onClick, "function", "provider button must be clickable");
  assert.match(css, /\.de-cfg__provider-grid\b[^{}]*\{[^{}]*grid-template-columns\s*:/,
    "provider grid must use CSS grid for its wireframe buttons");
  assert.match(css, /\[aria-pressed="true"\]/,
    "selected provider button must be styled via aria-pressed=true");
});

test("provider 已在别处配好 key 的按钮右侧显示小字「已配置Key」", async () => {
  const root = await render({ 0: { ...status, keyStatus: { ...status.keyStatus, siliconflow: { configured: true } } } });
  const buttons = nodes(root, (node) => node.type === "button" && Object.hasOwn(node.props, "aria-pressed") && text(node).includes("硅基流动"));
  assert.ok(buttons.length >= 1, "should render a 硅基流动 provider button");
  assert.ok(text(buttons[0]).includes("已配置Key"), "configured provider button should show 已配置Key badge");
  const systemone = nodes(root, (node) => node.type === "button" && Object.hasOwn(node.props, "aria-pressed") && text(node).includes("System One"))[0];
  assert.ok(systemone && !text(systemone).includes("已配置Key"), "unconfigured provider button must not show the badge");
});

test("provider 按钮按 key 状态分三色：未配 key / 配了未选中 / 选中（DEC-106）", async () => {
  const root = await render({ 0: { ...status, keyStatus: { ...status.keyStatus, siliconflow: { configured: true } } } });
  const grid = nodes(root, (node) => hasClass(node, "de-cfg__provider-grid"))[0];
  const buttons = nodes(grid, (node) => node.type === "button" && Object.hasOwn(node.props, "aria-pressed"));
  const configured = buttons.find((button) => text(button).includes("硅基流动"));
  const unconfigured = buttons.find((button) => text(button).includes("System One"));
  assert.ok(configured && unconfigured, "fixture must render both a configured and an unconfigured provider");
  // 状态必须落到 DOM 上：只靠「已配置Key」小字，配色无法和选中态拉开。
  assert.equal(configured.props["data-key-configured"], "true", "配了 key 的按钮要带 data-key-configured");
  assert.notEqual(unconfigured.props["data-key-configured"], "true", "没配 key 的按钮不能带 data-key-configured");

  // 三档配色：中性（未配 key）→ accent 浅色调（配了但没选中）→ 实心 accent（选中）。
  assert.match(css, /\.de-cfg__provider-grid button,[^{}]*\{[^}]*background:\s*transparent/,
    "未配 key 的按钮保持中性底色");
  assert.match(css, /button\[data-key-configured="true"\]:not\(\[aria-pressed="true"\]\)[^{}]*\{[^}]*background:[^;]*color-mix\(in srgb, var\(--de-accent\)/,
    "配了 key 但没选中的按钮要用 accent 的浅色调");
  assert.match(css, /button\[data-key-configured="true"\]:not\(\[aria-pressed="true"\]\)[^{}]*\{[^}]*border-color:[^;]*color-mix\(in srgb, var\(--de-accent\)/,
    "配了 key 但没选中的按钮边框也要带 accent");
  assert.match(css, /button\[aria-pressed="true"\][^{}]*\{[^}]*background:\s*var\(--de-accent\)\s*!important/,
    "选中按钮保持实心 accent 高亮（最强的一档）");
});

test("模型 picker 改成标题与说明之间的 grid 按钮，含自动项与候选项", async () => {
  const root = await render({ 9: [{ id: "Kev-4B" }, { id: "SemIf" }], 10: "ok" });
  const row = nodes(root, (node) => hasClass(node, "de-cfg__row") && node.props["data-field"] === "model")[0];
  assert.ok(row, "model row missing");
  const textCol = nodes(row, (node) => hasClass(node, "de-cfg__text"))[0];
  const children = (textCol.children ?? []).filter((node) => node !== null && typeof node === "object");
  const label = children.find((node) => hasClass(node, "de-cfg__label"));
  const hint = children.find((node) => hasClass(node, "de-cfg__hint"));
  const grid = children.find((node) => hasClass(node, "de-cfg__model-grid"));
  assert.ok(grid, "model grid must live between title and desc");
  assert.ok(children.indexOf(grid) > children.indexOf(label) && children.indexOf(grid) < children.indexOf(hint),
    "model grid must be placed between title and desc");
  const buttons = nodes(grid, (node) => node.type === "button" && Object.hasOwn(node.props, "aria-pressed"));
  // 自动 + 两个候选项（无 custom 输入框时）
  assert.equal(buttons.length, 3, `应有 自动+Kev-4B+SemIf 三个按钮，实际 ${buttons.length}`);
  assert.ok(text(buttons[0]).includes("自动"), "第一个按钮应为自动项");
  assert.equal(buttons.filter((b) => b.props["aria-pressed"] === true).length, 1, "only one model selected");
});

test("密钥保存位置两档合并为一块分段控件（DEC-107）", async () => {
  const root = await render();
  const row = nodes(root, (node) => hasClass(node, "de-cfg__row") && node.props["data-field"] === "keyStorage")[0];
  assert.ok(row, "keyStorage row missing");
  const textCol = nodes(row, (node) => hasClass(node, "de-cfg__text"))[0];
  const children = (textCol.children ?? []).filter((node) => node !== null && typeof node === "object");
  const label = children.find((node) => hasClass(node, "de-cfg__label"));
  const hint = children.find((node) => hasClass(node, "de-cfg__hint"));
  const seg = children.find((node) => hasClass(node, "de-cfg__seg") && hasClass(node, "de-cfg__seg--block"));
  assert.ok(seg, "storage segmented control must live between title and desc");
  assert.ok(children.indexOf(seg) > children.indexOf(label) && children.indexOf(seg) < children.indexOf(hint),
    "storage segmented control must be placed between title and desc");
  // 一整块控件：一个 group、两个段；不能退回「两个各自画框的按钮」。
  assert.equal(seg.props.role, "group", "两档分段控件应是一个 group");
  assert.equal(seg.props["aria-label"], "密钥保存位置", "分段控件要有可读的名字");
  const buttons = nodes(seg, (node) => node.type === "button");
  assert.equal(buttons.length, 2, "应有 credentials 与 config 两个按钮");
  assert.equal(buttons.filter((b) => b.props["aria-pressed"] === true).length, 1, "only one storage selected");
  assert.ok(text(buttons[0]).includes(".credentials.yaml"), "默认应高亮 .credentials.yaml");
  assert.equal(children.some((node) => hasClass(node, "de-cfg__storage-grid")), false,
    "旧的 de-cfg__storage-grid 不该再出现");
});

test("分段控件等宽并排，外框只画一次（DEC-107 / DEC-142）", () => {
  // 外形就是语义：两档是同一条选择轴的相邻取值，应读成「一个控件、两个刻度」。
  // DEC-142：统一改成等宽 grid，滑块才能按索引等比移动；块级修饰占满正文列。
  assert.match(css, /\.de-cfg__seg\b[^{}]*\{[^{}]*display\s*:\s*inline-grid\b/,
    "分段控件用等宽 grid 排列，各段共用同一条滑块轨道");
  assert.match(css, /\.de-cfg__seg\b[^{}]*\{[^{}]*grid-auto-columns\s*:\s*1fr/,
    "各段等宽，选中滑块才能按 --de-seg-index 精确落位");
  assert.match(css, /\.de-cfg__seg--block\b[^{}]*\{[^{}]*display\s*:\s*grid\b/,
    "块级分段控件横排占满正文列");
  assert.match(css, /\.de-cfg__seg--block\b[^{}]*\{[^{}]*width\s*:\s*100%/,
    "块级分段控件要占满正文列的宽度");
  assert.doesNotMatch(css, /de-cfg__storage-grid/,
    "旧的两档 grid 类与规则要一并删除，不留死样式");
});

test("决策模型参与点三态按钮有 CSS 框线与选中态（DEC-085 / DEC-110）", () => {
  // 回归：DEC-070 的通用 `button:not([aria-pressed]) { background: transparent !important }`
  // 覆盖了三态按钮的内联选中色，按钮本身又没有真正的边框——三态成了一排纯文本。
  // 现在三态按钮带 de-cfg__seg / de-cfg__seg-item 类与 aria-pressed，样式交给 CSS。
  // DEC-110 起这套规则不再限定 .de-settings（决策历史页也用同一套控件）。
  assert.match(css, /\.de-cfg__seg\b[^{}]*\{[^{}]*display\s*:\s*inline-grid\b/,
    "三态按钮容器要有 inline-grid 等宽布局规则");
  assert.match(css, /\.de-cfg__seg-item\b[^{}]*\{[^{}]*border\s*:\s*1px\s+solid\s+transparent\b/,
    "三态按钮外框透明，选中高亮由统一滑块承担");
  assert.match(css, /\.de-cfg__seg-item\[aria-pressed="true"\]/,
    "选中态必须由 aria-pressed=true 在 scoped CSS 里画出来");
  assert.doesNotMatch(css, /\.de-cfg__seg-item\[aria-pressed="true"\]\[data-tone=/,
    "分段控件不再按模式使用不同的选中强调色");
  assert.match(css, /\.de-cfg__seg-item\[aria-pressed="true"\]\s*\{[^}]*background\s*:\s*var\(--de-accent\)/,
    "选中态统一走 --de-accent 高亮");
});

test("failed autosave is readable inside config root, retryable, and announced", async () => {
  const failure = "未保存：磁盘写入失败";
  const root = await render({ 18: { error: failure } });
  assert.ok(text(root).includes(failure), "save failure must remain readable inside config root");
  const retry = nodes(root, (node) => node.type === "button" && text(node).includes("重试"))[0];
  assert.ok(retry, "save failure must offer a retry button");
  assert.equal(typeof retry.props.onClick, "function", "retry must retain its action");
  assert.notEqual(retry.props.disabled, true, "retry must be enabled when idle");
  const live = nodes(root, (node) => ["status", "alert"].includes(node.props.role));
  assert.ok(live.some((node) => text(node).includes(failure)), "save failure needs role=status or role=alert");
});

test("任务档位三段页：单列页面、hidden 页面真正隐藏，不再三列平铺（DEC-142）", () => {
  assert.match(css, /\.de-settings \.de-task-tier__seg\b/, "分档 segmented control 应有自己的间距规则");
  assert.match(css, /\.de-settings \.de-task-tier__pages\b/, "三档页面应有统一容器样式");
  assert.match(
    css,
    /\.de-settings \.de-task-tier__card\[hidden\]\s*\{[^{}]*display:\s*none/,
    "卡片自带 display:flex 会盖过浏览器对 hidden 的默认隐藏，必须显式 display:none",
  );
  assert.doesNotMatch(
    css,
    /\.de-settings \.de-task-tier__cards\s*\{[^{}]*grid-template-columns:/,
    "三档不再用三列/自适应网格平铺",
  );
});

test("任务档位模型名只靠文字颜色区分：CSS 覆盖通用按钮的选中背景（DEC-123）", () => {
  assert.ok(css.trim(), "configuration stylesheet must exist");
  assert.match(css, /\.de-settings \.de-cfg__control button\.de-task-tier__model[^{}]*\{[^{}]*background:\s*transparent\s*!important/,
    "模型名按钮必须用专用类覆盖 .de-cfg__control button[aria-pressed] 的背景，否则选中/未选会出现背景色块");
  // 覆盖规则必须晚于通用规则，或选择器更具体，否则同优先级下会被通用规则压过。
  const generic = css.indexOf(".de-settings .de-cfg__control button[aria-pressed]");
  const specific = css.search(/\.de-settings \.de-cfg__control button\.de-task-tier__model/);
  assert.ok(generic >= 0 && specific > generic, "模型名的文字色规则必须排在通用 aria-pressed 背景规则之后");
});

test("胶囊标签有统一的圆角与语义色规则（DEC-138）", () => {
  assert.ok(css.trim(), "configuration stylesheet must exist");
  assert.match(css, /\.de-settings \.de-pill\b[^{}]*\{[^{}]*border-radius:\s*999px/, "胶囊必须有全圆角");
  for (const tone of ["neutral", "info", "success", "warn", "danger", "violet"]) {
    assert.match(css, new RegExp(`\\.de-settings \\.de-pill--${tone}\\b`), `缺少色调类 de-pill--${tone}`);
  }
  for (const effort of ["off", "low", "medium", "high", "max", "default"]) {
    assert.match(css, new RegExp(`\\.de-pill--effort\\[data-effort="${effort}"\\]`), `缺少强度色 ${effort}`);
  }
});

test("配置页必须自己注入样式表：真实宿主里没有别处会注（DEC-104 回归）", () => {
  // 回归事故：DEC-104 把四个折叠分组改成五个一级 tab 时，注入样式的那个
  // `useEffect` 是和折叠状态绑在一起的，删折叠逻辑时被一起删掉了。结果在
  // 真实宿主里整页退化成**无样式的裸按钮**——灰底、直角、徽标粘连，用户
  // 截图报「tab 和按钮的样式都太丑了」。
  //
  // 为什么单元测试没抓到：测试桩的 `useEffect` 是 SSR 语义（不执行），而
  // 复现脚本当时自己塞了一份 CSS，两条路径都绕开了真实注入点。所以这条
  // 断言直接钉**源码**：配置页的状态分片里必须调用 ensureCfgSectionCss()。
  const stateSlice = readFileSync(
    new URL("../lib/client-src/31-config-page-state.js", import.meta.url),
    "utf8",
  );
  assert.match(
    stateSlice,
    /ensureCfgSectionCss\s*\(\s*\)/,
    "配置页状态分片必须调用 ensureCfgSectionCss()，否则真实宿主里整页无样式",
  );

  // 注入函数与样式常量必须真的存在且带上样式内容（构建期由 client.config.css 覆盖）。
  const styleSlice = readFileSync(
    new URL("../lib/client-src/08-style-injection.js", import.meta.url),
    "utf8",
  );
  assert.match(styleSlice, /function\s+ensureCfgSectionCss\s*\(/, "ensureCfgSectionCss 必须存在");
  assert.match(styleSlice, /CFG_SECTION_STYLE_ID\s*=\s*"dsh-decision-engine-cfg-section-css"/,
    "样式标签 id 是幂等判定的唯一依据，不能改名");

  // 构建产物里 CSS 必须已经内联进去：空的样式表注了等于没注。
  const bundle = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
  assert.ok(
    bundle.includes(".de-settings__tabs button"),
    "构建产物里应含 tab 栏样式（构建期把 client.config.css 覆盖进 CFG_SECTION_CSS）",
  );
  assert.ok(
    bundle.includes(".de-cfg__provider-grid button"),
    "构建产物里应含 provider 网格按钮样式",
  );
});
