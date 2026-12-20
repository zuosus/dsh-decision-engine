/**
 * 任务档位 tab 的界面与落盘链路测试（DEC-119 / DEC-120 / DEC-122）。
 *
 * 覆盖：
 *   - 任务档位是独立的一级 tab（不在守卫行为里），三档模型组 / 思考强度 /
 *     判定时机 / 参与模式全部渲染；
 *   - 模型组是「点模型名」的选择器（DEC-122）：没有 checkbox，每个模型一个
 *     button，选中用高亮文字色、未选用暗淡文字色表示；点一下真的发出带对应
 *     字段的 PUT（模型组走 /config、参与模式走 /decisions），没有静默不落盘；
 *   - 服务端自检出的不可用路由与思考强度说明按档显示。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { providerCatalog } from "../lib/providers.js";

let loadSeq = 0;

const SLOTS = { status: 0, draftState: 5, tab: 16, decisions: 11, pointsDraft: 12, activeTaskTier: 25, modelInfoStatus: 26 };

function stateWith(over = {}) {
  return {
    enabled: true,
    mode: "shadow",
    provider: "systemone",
    providerLabel: "systemone",
    providerValid: true,
    providerCatalog: providerCatalog(),
    baseUrl: "https://api.typesafe.ai/v1/decisions",
    rawBaseUrl: "https://api.typesafe.ai/v1",
    model: "自动（服务端默认）",
    rawModel: "",
    rawSystemoneModel: "",
    rawModels: { systemoneModel: "", siliconflowModel: "", siliconflowIntlModel: "", customModel: "" },
    thinkMode: "never",
    thinkModes: ["never", "auto", "always"],
    timeoutMs: 8000,
    keyConfigured: true,
    keyHint: "…abcd",
    keyEnvName: "TYPESAFE_API_KEY",
    keyStorage: "credentials",
    decisionsTabEnabled: true,
    approvalDetailReadable: true,
    serverProvider: { enabled: false, active: false, usable: false, endpoint: "", label: "", status: "idle" },
    backupModel: { enabled: false, ready: false, blocked: "off", uses: 0 },
    taskTierTiming: "turn",
    taskTierTimings: ["turn", "step", "turn-tool"],
    taskTierCriticalModels: ["strong/pro"],
    taskTierRegularModels: ["mid/std"],
    taskTierToolModels: [],
    taskTierInfo: { effortPlan: {}, invalidRoutes: {} },
    modelCatalog: {
      available: true,
      providers: [{ id: "strong", name: "Strong" }, { id: "mid", name: "Mid" }, { id: "cheap", name: "Cheap" }],
      models: [
        { provider: "strong", model: "pro", name: "Pro", route: "strong/pro", label: "Strong · Pro", efforts: ["high", "max"] },
        { provider: "mid", model: "std", name: "Std", route: "mid/std", label: "Mid · Std", efforts: ["low", "medium"] },
        { provider: "mid", model: "fast", name: "Fast", route: "mid/fast", label: "Mid · Fast", efforts: ["low"] },
        { provider: "cheap", model: "flash", name: "Flash", route: "cheap/flash", label: "Cheap · Flash", efforts: ["off", "low"] },
      ],
      effortOrder: ["off", "low", "medium", "high", "max"],
    },
    ...over,
  };
}

function decisionsWith(over = {}) {
  return {
    points: [
      {
        id: "taskTier",
        label: "任务档位",
        mode: "off",
        available: true,
        mounted: true,
        hotPath: true,
        gate: "每轮第 1 步判一次",
        summary: "任务档位说明",
      },
      { id: "authorize", label: "工具授权", mode: "enforce", available: true, mounted: true },
    ],
    modes: ["off", "observe", "enforce"],
    ...over,
  };
}

function findAll(node, predicate, out = []) {
  if (node === null || node === undefined || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, predicate, out);
    return out;
  }
  if (predicate(node) === true) out.push(node);
  findAll(node.children, predicate, out);
  return out;
}

function textOf(node, out = []) {
  if (node === null || node === undefined || node === false) return out;
  if (typeof node === "string" || typeof node === "number") {
    out.push(String(node));
    return out;
  }
  if (Array.isArray(node)) {
    for (const child of node) textOf(child, out);
    return out;
  }
  if (typeof node === "object") textOf(node.children, out);
  return out;
}

function sectionOf(tree, id) {
  return findAll(tree, (node) => node.type === "section" && node.props?.["data-section"] === id)[0];
}

function fieldRow(tree, field) {
  return findAll(tree, (node) => node.props?.["data-field"] === field)[0];
}

async function render({ status = stateWith(), decisions = decisionsWith(), slots = {}, locale = "zh" } = {}) {
  const source = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
  loadSeq += 1;
  const dataUrl = `data:text/javascript;base64,${Buffer.from(`${source}\n// task-tier-ui-${loadSeq}\n`, "utf8").toString("base64")}`;
  const allSlots = { [SLOTS.status]: status, [SLOTS.decisions]: decisions, [SLOTS.tab]: "taskTier", [SLOTS.pointsDraft]: {}, ...slots };

  let stateIndex = 0;
  const setters = [];
  const reactStub = {
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children: children.flat(Infinity) };
    },
    useState(initial) {
      const index = stateIndex;
      stateIndex += 1;
      const value = Object.hasOwn(allSlots, index)
        ? allSlots[index]
        : typeof initial === "function" ? initial() : initial;
      return [
        value,
        (next) => setters.push({ index, value: typeof next === "function" ? next(value) : next }),
      ];
    },
    useCallback: (fn) => fn,
    useRef: (value) => ({ current: value }),
    useEffect() {},
    useMemo: (fn) => fn(),
    useSyncExternalStore(_subscribe, snapshot) {
      return snapshot();
    },
    useLayoutEffect() {},
  };

  const registered = [];
  const calls = [];
  const originalFetch = globalThis.fetch;
  const originalWindow = globalThis.window;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), method: init?.method ?? "GET", body: init?.body });
    const payload = JSON.stringify(status);
    return { ok: true, status: 200, text: async () => payload, json: async () => JSON.parse(payload) };
  };
  globalThis.window = {
    __ModuleLoader__: {
      load({ factory }) {
        const bundle = factory((name) => {
          if (name === "react") return reactStub;
          throw new Error(`unexpected require: ${name}`);
        });
        const ctx = {
          logger: { info() {}, warn() {} },
          locale: {
            register: () => () => {},
            getSnapshot: () => ({ active: locale, locales: [], revision: 1 }),
            subscribe: () => () => {},
          },
          slots: {
            inject(_slot, callback) {
              callback();
              return () => {};
            },
            register(_meta, component) {
              registered.push(component);
              return () => {};
            },
          },
          effect(body) {
            const iterator = body();
            let step = iterator.next();
            while (!step.done) step = iterator.next(step.value);
            return () => {};
          },
          on() {},
        };
        bundle.apply(ctx);
      },
    },
  };

  try {
    await import(dataUrl);
  } finally {
    // factory 已执行完，window 可以在渲染后还原；fetch 桩留到用例结束。
    globalThis.window = originalWindow;
  }
  const tree = registered[0]({ view: "config" });
  return {
    tree,
    calls,
    setters,
    restore() {
      globalThis.fetch = originalFetch;
    },
  };
}

async function settle(ms = 120) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

test("任务档位是独立的一级 tab：三档模型组与强度、判定时机、参与方式都在这一页", async () => {
  const page = await render();
  try {
    const section = sectionOf(page.tree, "taskTier");
    assert.ok(section !== undefined, "应有 data-section=taskTier 的分组");
    assert.equal(section.props.hidden, undefined, "任务档位为当前 tab 时不隐藏");
    for (const field of [
      "pointTaskTier",
      "taskTierTiming",
      "taskTierCriticalModels",
      "taskTierRegularModels",
      "taskTierToolModels",
    ]) {
      assert.ok(fieldRow(section, field) !== undefined, `任务档位页缺少字段 ${field}`);
    }
    for (const field of ["taskTierCriticalEffort", "taskTierRegularEffort", "taskTierToolEffort"]) {
      assert.equal(fieldRow(section, field), undefined, `思考强度不应再作为独立行出现（${field}）`);
    }
    const bodyText = textOf(section).join("\n");
    assert.ok(bodyText.includes("关键/攻坚任务 · 模型组"));
    assert.equal(bodyText.includes("· 思考强度"), false, "不应再有独立的思考强度分组");
    assert.ok(bodyText.includes("工具任务 · 模型组"));
    // 独立 tab：守卫行为里不再有 taskTier 的参与模式卡片。
    const guard = sectionOf(page.tree, "guard");
    assert.ok(guard !== undefined);
    assert.equal(findAll(guard, (node) => node.props?.["data-field"] === "pointTaskTier").length, 0);
    assert.equal(textOf(guard).join("\n").includes("任务档位说明"), false, "守卫行为里不应再出现任务档位卡片");
  } finally {
    page.restore();
  }
});

test("模型组是点名字的选择器：没有 checkbox，每个模型一个 button，选中高亮/未选暗淡文字色", async () => {
  const page = await render();
  try {
    const section = sectionOf(page.tree, "taskTier");
    assert.equal(findAll(section, (node) => node.type === "textarea").length, 0, "模型组不应是手填文本域");
    const row = fieldRow(section, "taskTierCriticalModels");
    assert.equal(findAll(row, (node) => node.type === "input" && node.props.type === "checkbox").length, 0, "不应再出现 checkbox");
    const buttons = findAll(row, (node) => node.type === "button" && node.props["data-route"] !== undefined);
    assert.equal(buttons.length, 4, "应列出宿主目录里的全部 4 个模型");
    assert.deepEqual(
      buttons.map((node) => node.props["data-route"]),
      ["strong/pro", "mid/std", "mid/fast", "cheap/flash"],
    );
    const selected = buttons.filter((node) => node.props["aria-pressed"] === true).map((node) => node.props["data-route"]);
    assert.deepEqual(selected, ["strong/pro"], "已保存的模型组应回显为已选中");
    // 选中/未选的文字色由 CSS 令牌绘制（DEC-122/123/130），
    // 分片只表达 aria-pressed 语义，不再内联写死颜色，避免主题漂移。
    const picked = buttons.find((node) => node.props["data-route"] === "strong/pro");
    const unpicked = buttons.find((node) => node.props["data-route"] === "mid/fast");
    assert.equal(picked.props["aria-pressed"], true);
    assert.equal(unpicked.props["aria-pressed"], false);
    // DEC-123 追加：只靠文字颜色区分，不靠背景色、边框或字重。
    for (const node of buttons) {
      const style = node.props.style ?? {};
      assert.equal(style.background ?? style.backgroundColor ?? "transparent", "transparent", "模型名按钮不应有背景色");
      assert.ok((node.props.className ?? "").split(/\s+/).includes("de-task-tier__model"), "模型名按钮需带专用类供 CSS 覆盖通用按钮背景");
    }
    assert.equal((picked.props.style ?? {}).fontWeight, (unpicked.props.style ?? {}).fontWeight, "选中与未选的字重必须相同（只靠文字颜色区分）");
    assert.equal((picked.props.style ?? {}).backgroundColor, undefined, "选中态不应设置背景色");
    assert.equal((unpicked.props.style ?? {}).backgroundColor, undefined, "未选态不应设置背景色");
    // 每个按钮有自己的可访问名（不能都叫「关键/攻坚任务 · 模型组」）。
    const labels = buttons.map((node) => node.props["aria-label"]);
    assert.equal(new Set(labels).size, 4, `每个模型名按钮的名字应各不相同：${JSON.stringify(labels)}`);
    assert.equal(labels[0], "Strong · Pro");
    const rowText = textOf(row).join(" ");
    assert.ok(rowText.includes("已选 1 个模型"), `应显示已选数量，实际：${rowText}`);
  } finally {
    page.restore();
  }
});

test("点一个模型名：点 button 后发出带新模型组的 PUT（选中一份）", async () => {
  const page = await render();
  try {
    const row = fieldRow(sectionOf(page.tree, "taskTier"), "taskTierCriticalModels");
    const buttons = findAll(row, (node) => node.type === "button" && node.props["data-route"] !== undefined);
    const fast = buttons.find((node) => node.props["data-route"] === "mid/fast");
    assert.ok(fast !== undefined);
    assert.equal(fast.props["aria-pressed"], false);
    fast.props.onClick();
    await settle();
    const put = page.calls.find((call) => call.method === "PUT" && call.url.endsWith("/config"));
    assert.ok(put !== undefined, "应发出 /config 的 PUT");
    const body = JSON.parse(put.body);
    assert.deepEqual(body.taskTierCriticalModels, ["strong/pro", "mid/fast"]);
  } finally {
    page.restore();
  }
});

test("再点一次已选模型名：取消选中并提交空数组（真的清空）", async () => {
  const page = await render();
  try {
    const row = fieldRow(sectionOf(page.tree, "taskTier"), "taskTierCriticalModels");
    const buttons = findAll(row, (node) => node.type === "button" && node.props["data-route"] !== undefined);
    const pro = buttons.find((node) => node.props["data-route"] === "strong/pro");
    pro.props.onClick();
    await settle();
    const put = page.calls.find((call) => call.method === "PUT" && call.url.endsWith("/config"));
    assert.ok(put !== undefined, "应发出 /config 的 PUT");
    assert.deepEqual(JSON.parse(put.body).taskTierCriticalModels, []);
  } finally {
    page.restore();
  }
});

test("三档各自独立选择：同一模型可在多档同时选中，互不影响", async () => {
  const page = await render({
    status: stateWith({ taskTierCriticalModels: ["strong/pro"], taskTierRegularModels: [], taskTierToolModels: [] }),
  });
  try {
    const regularRow = fieldRow(sectionOf(page.tree, "taskTier"), "taskTierRegularModels");
    const buttons = findAll(regularRow, (node) => node.type === "button" && node.props["data-route"] !== undefined);
    const pro = buttons.find((node) => node.props["data-route"] === "strong/pro");
    assert.ok(pro !== undefined);
    assert.equal(pro.props["aria-pressed"], false, "攻坚档已选的模型不应在常规档自动选中");
    pro.props.onClick();
    await settle();
    const put = page.calls.find((call) => call.method === "PUT" && call.url.endsWith("/config"));
    const body = JSON.parse(put.body);
    assert.deepEqual(body.taskTierRegularModels, ["strong/pro"]);
    assert.deepEqual(body.taskTierCriticalModels, ["strong/pro"], "选常规档不应改动攻坚档");
  } finally {
    page.restore();
  }
});

test("已保存但不在目录里的路由：仍列在警告里并保持已选，用户可取消", async () => {
  const page = await render({
    status: stateWith({
      taskTierCriticalModels: ["strong/pro", "legacy/old"],
      taskTierInfo: {
        invalidRoutes: { critical: [{ route: "legacy/old", reason: "unknown-model" }], regular: [], tool: [] },
      },
    }),
  });
  try {
    const row = fieldRow(sectionOf(page.tree, "taskTier"), "taskTierCriticalModels");
    const rowText = textOf(row).join(" ");
    assert.ok(rowText.includes("legacy/old"), `目录外路由应被保留并提示：${rowText}`);
    assert.ok(rowText.includes("已选 2 个模型"), "计数应包含目录外但已保存的路由");
    // 取消目录内的模型：目录外那条仍在
    const buttons = findAll(row, (node) => node.type === "button" && node.props["data-route"] !== undefined);
    const pro = buttons.find((node) => node.props["data-route"] === "strong/pro");
    pro.props.onClick();
    await settle();
    const put = page.calls.find((call) => call.method === "PUT" && call.url.endsWith("/config"));
    assert.deepEqual(JSON.parse(put.body).taskTierCriticalModels, ["legacy/old"]);
  } finally {
    page.restore();
  }
});

test("宿主没有模型目录服务时：不显示模型按钮，给出明确说明", async () => {
  const page = await render({
    status: stateWith({ modelCatalog: { available: false, providers: [], models: [], effortOrder: [] } }),
  });
  try {
    const row = fieldRow(sectionOf(page.tree, "taskTier"), "taskTierCriticalModels");
    assert.equal(findAll(row, (node) => node.type === "button" && node.props["data-route"] !== undefined).length, 0);
    assert.ok(textOf(row).join(" ").includes("宿主没有可用的模型目录服务"));
  } finally {
    page.restore();
  }
});

test("思考强度内联在已选模型里：没有独立的强度行，选中显示解析结果、未选不显示", async () => {
  const page = await render({
    status: stateWith({
      taskTierInfo: {
        effortPlan: {
          critical: { mode: "highest", offered: ["high", "max"], routes: [{ route: "strong/pro", effort: "max" }, { route: "mid/fast", effort: "high" }] },
          regular: { mode: "default", offered: ["low", "medium"], routes: [{ route: "mid/std", effort: null }] },
          tool: { mode: "low", offered: [], routes: [] },
        },
        invalidRoutes: {},
      },
    }),
  });
  try {
    const section = sectionOf(page.tree, "taskTier");
    assert.equal(findAll(section, (node) => node.type === "select").length, 0, "整页不应再有思考强度下拉");
    assert.equal(textOf(section).join("\n").includes("· 思考强度"), false, "不应再有独立的思考强度行");
    const criticalRow = fieldRow(section, "taskTierCriticalModels");
    const criticalButtons = findAll(criticalRow, (node) => node.type === "button" && node.props["data-route"] !== undefined);
    const pro = criticalButtons.find((node) => node.props["data-route"] === "strong/pro");
    const fast = criticalButtons.find((node) => node.props["data-route"] === "mid/fast");
    assert.ok(pro !== undefined && fast !== undefined);
    assert.equal(pro.props["aria-pressed"], true);
    const proText = textOf(pro).join(" ");
    assert.ok(proText.includes("max"), `已选模型应内联显示解析后的强度：${proText}`);
    assert.equal(proText.includes("high / max"), false, `已选模型不再重复显示公布的强度清单：${proText}`);
    const fastText = textOf(fast).join(" ");
    assert.equal(fastText.includes("high"), false, `未选模型不应显示强度：${fastText}`);
    const regularRow = fieldRow(section, "taskTierRegularModels");
    const std = findAll(regularRow, (node) => node.type === "button" && node.props["data-route"] === "mid/std")[0];
    assert.ok(std !== undefined);
    assert.ok(textOf(std).join(" ").includes("default"), `effort=null 应显示 default：${textOf(std).join(" ")}`);
    // 内联强度不是独立控件：行里仍然只有模型名按钮，没有 select/input。
    assert.equal(findAll(criticalRow, (node) => node.type === "select" || node.type === "input").length, 0);
  } finally {
    page.restore();
  }
});

test("判定时机：选 turn-tool 后发出带 taskTierTiming 的 PUT", async () => {
  const page = await render();
  try {
    const row = fieldRow(sectionOf(page.tree, "taskTier"), "taskTierTiming");
    const buttons = findAll(row, (node) => node.type === "button");
    const toolOption = buttons.find((node) => textOf(node).join("") === "工具结果后可降档");
    assert.ok(toolOption !== undefined);
    toolOption.props.onClick();
    await settle();
    const put = page.calls.find((call) => call.method === "PUT" && call.url.endsWith("/config"));
    assert.ok(put !== undefined);
    assert.equal(JSON.parse(put.body).taskTierTiming, "turn-tool");
  } finally {
    page.restore();
  }
});

test("参与方式：点「观察」发出 /decisions 的 PUT（points.taskTier=observe）", async () => {
  const page = await render();
  try {
    const row = fieldRow(sectionOf(page.tree, "taskTier"), "pointTaskTier");
    const buttons = findAll(row, (node) => node.type === "button");
    const observe = buttons.find((node) => textOf(node).join("") === "观察");
    assert.ok(observe !== undefined);
    observe.props.onClick();
    await settle();
    const put = page.calls.find((call) => call.method === "PUT" && call.url.endsWith("/decisions"));
    assert.ok(put !== undefined, "应发出 /decisions 的 PUT");
    assert.deepEqual(JSON.parse(put.body), { points: { taskTier: "observe" } });
  } finally {
    page.restore();
  }
});

test("服务端自检：不可用路由与原因按档显示在对应行的 note 里", async () => {
  const page = await render({
    status: stateWith({
      taskTierInfo: {
        effortPlan: {},
        invalidRoutes: {
          critical: [
            { route: "ghost/model", reason: "unknown-provider" },
            { route: "strong/missing", reason: "unknown-model" },
          ],
          regular: [],
          tool: [],
        },
      },
    }),
  });
  try {
    const row = fieldRow(sectionOf(page.tree, "taskTier"), "taskTierCriticalModels");
    const rowText = textOf(row).join(" ");
    assert.ok(rowText.includes("ghost/model（unregistered）"), `实际：${rowText}`);
    assert.ok(rowText.includes("strong/missing（unavailable）"), `实际：${rowText}`);
    assert.equal(rowText.includes("思考强度"), false, "不应再出现「不提供这个思考强度」的跳过提示");
    const regularRow = fieldRow(sectionOf(page.tree, "taskTier"), "taskTierRegularModels");
    assert.equal(textOf(regularRow).join(" ").includes("已跳过"), false, "没有无效路由的行不应显示警告");
  } finally {
    page.restore();
  }
});

test("隐藏模型：只标 hidden，未选的禁用，已选的仍可点取消并提示会被跳过", async () => {
  const page = await render({
    status: stateWith({
      modelCatalog: {
        ...stateWith().modelCatalog,
        models: [
          { provider: "strong", model: "pro", name: "Pro", route: "strong/pro", label: "Strong · Pro", efforts: ["high", "max"], hidden: true },
          { provider: "mid", model: "std", name: "Std", route: "mid/std", label: "Mid · Std", efforts: ["low", "medium"] },
          { provider: "mid", model: "fast", name: "Fast", route: "mid/fast", label: "Mid · Fast", efforts: ["low"], hidden: true },
        ],
      },
      taskTierRegularModels: ["mid/fast", "mid/std"],
    }),
  });
  try {
    const section = sectionOf(page.tree, "taskTier");
    const criticalRow = fieldRow(section, "taskTierCriticalModels");
    const pro = findAll(criticalRow, (node) => node.type === "button" && node.props["data-route"] === "strong/pro")[0];
    assert.ok(pro !== undefined);
    assert.equal(pro.props["data-hidden"], "true");
    const proHidden = pillsOf(pro).find((node) => textOf(node).join("") === "hidden");
    assert.ok(proHidden !== undefined, `已选隐藏模型应标出 hidden：${textOf(pro).join(" ")}`);
    assert.ok(String(proHidden.props.title).includes("已在模型选择器中被隐藏"), `完整说明放 title：${proHidden.props.title}`);
    assert.equal(pro.props.disabled, false, "已选隐藏模型仍可点它取消");
    assert.ok(textOf(criticalRow).join(" ").includes("strong/pro"), "已选隐藏模型应给出跳过提示");

    const fast = findAll(criticalRow, (node) => node.type === "button" && node.props["data-route"] === "mid/fast")[0];
    assert.equal(fast.props["data-hidden"], "true");
    assert.equal(fast.props.disabled, true, "未选的隐藏模型不可新选");
  } finally {
    page.restore();
  }
});

test("判定时机：选 turn-tool 后显示「什么是工具结果后可降档」的说明", async () => {
  const page = await render({
    status: stateWith({ taskTierTiming: "turn-tool" }),
  });
  try {
    const section = sectionOf(page.tree, "taskTier");
    const explain = findAll(section, (node) => node.props?.["data-timing-explain"] === "turn-tool")[0];
    assert.ok(explain !== undefined, "选中 turn-tool 应有解释块");
    const text = textOf(explain).join(" ");
    assert.ok(text.includes("工具结果后可降档"), `解释应点名该选项：${text}`);
    assert.ok(text.includes("只允许") || text.includes("不能升"), `解释应说明只降不升：${text}`);
    // 未选中时不应显示
    const other = await render({ status: stateWith({ taskTierTiming: "turn" }) });
    try {
      assert.equal(findAll(sectionOf(other.tree, "taskTier"), (node) => node.props?.["data-timing-explain"] === "turn-tool").length, 0);
    } finally {
      other.restore();
    }
  } finally {
    page.restore();
  }
});

test("切换置信门槛：数字输入可编辑，修改后发出带 taskTierConfidenceFloor 的 PUT", async () => {
  const page = await render();
  try {
    const row = fieldRow(sectionOf(page.tree, "taskTier"), "taskTierConfidenceFloor");
    const input = findAll(row, (node) => node.type === "input")[0];
    assert.ok(input !== undefined);
    assert.equal(input.props.type, "number");
    assert.equal(input.props.value, "0.35");
    input.props.onChange({ target: { value: "0.5" } });
    await settle();
    const put = page.calls.find((call) => call.method === "PUT" && call.url.endsWith("/config"));
    assert.ok(put !== undefined);
    assert.equal(JSON.parse(put.body).taskTierConfidenceFloor, 0.5);
  } finally {
    page.restore();
  }
});

test("英文界面：不可用路由的整句与每个原因都翻成英文，不留中文", async () => {
  const page = await render({
    status: stateWith({
      taskTierInfo: {
        effortPlan: {},
        invalidRoutes: {
          critical: [
            { route: "sensenova-pool/glm-5.3", reason: "hidden" },
            { route: "modelscopeai/deepseek-ai/DeepSeek-V4.1-Flash-1214", reason: "unknown-provider" },
          ],
          regular: [],
          tool: [],
        },
      },
    }),
    locale: "en",
  });
  try {
    const row = fieldRow(sectionOf(page.tree, "taskTier"), "taskTierCriticalModels");
    const text = textOf(row).join(" ");
    assert.ok(text.includes("These routes are currently unavailable and were skipped"), `整句应翻译：${text}`);
    assert.ok(text.includes("(hidden)"), `hidden 原因应显示为短词：${text}`);
    assert.ok(text.includes("(unregistered)"), `unknown-provider 原因应显示为短词：${text}`);
    assert.equal(/[\u4e00-\u9fff]/.test(text), false, `英文界面不应残留中文：${text}`);
  } finally {
    page.restore();
  }
});


test("强度状态徽标：未公布强度的模型显示状态，已公布的不重复标（DEC-128）", async () => {
  const page = await render({
    status: stateWith({
      taskTierCriticalModels: ["strong/pro", "quiet/model"],
      modelCatalog: {
        ...stateWith().modelCatalog,
        models: [
          { provider: "strong", model: "pro", name: "Pro", route: "strong/pro", label: "Strong · Pro", efforts: ["high", "max"], effortStatus: "published" },
          { provider: "quiet", model: "model", name: "Model", route: "quiet/model", label: "Quiet · Model", efforts: [], effortStatus: "unprobed", probeable: true },
        ],
      },
      taskTierInfo: {
        effortPlan: { critical: { mode: "highest", offered: [], routes: [{ route: "quiet/model", effort: null, defaultEffort: null, published: false }] }, regular: { mode: "default", offered: [], routes: [] }, tool: { mode: "low", offered: [], routes: [] } },
        invalidRoutes: { critical: [], regular: [], tool: [] },
      },
    }),
  });
  try {
    const row = fieldRow(sectionOf(page.tree, "taskTier"), "taskTierCriticalModels");
    const badges = findAll(row, (node) => node.props?.["data-effort-status"] !== undefined);
    assert.equal(badges.length, 1, "只有未公布强度的模型需要状态徽标");
    assert.equal(badges[0].props["data-effort-status"], "unprobed");
    assert.equal(textOf(badges[0]).join(""), "unknown", "状态胶囊只写短词 unknown");
    assert.ok(String(badges[0].props.title).includes("强度未探测"), `完整说明放 title：${badges[0].props.title}`);
    // 「跟随默认」要区分宿主有没有声明 defaultEffort
    const effortSpan = findAll(row, (node) => node.props?.["key"] === "task-tier-model-effort")[0];
    const defaultPill = pillsOf(effortSpan)[0];
    assert.equal(textOf(defaultPill).join(""), "default", "未声明默认时胶囊只写 default");
    assert.ok(String(defaultPill.props.title).includes("未声明"), `完整说明放 title：${defaultPill.props.title}`);
  } finally {
    page.restore();
  }
});

test("跟随默认：宿主声明了 defaultEffort 时显示具体档位（DEC-128）", async () => {
  const page = await render({
    status: stateWith({
      taskTierRegularModels: ["mid/std"],
      taskTierInfo: {
        effortPlan: {
          critical: { mode: "highest", offered: [], routes: [] },
          regular: { mode: "default", offered: ["low", "medium"], routes: [{ route: "mid/std", effort: null, defaultEffort: "medium", published: true }] },
          tool: { mode: "low", offered: [], routes: [] },
        },
        invalidRoutes: { critical: [], regular: [], tool: [] },
      },
    }),
  });
  try {
    const row = fieldRow(sectionOf(page.tree, "taskTier"), "taskTierRegularModels");
    const effortSpan = findAll(row, (node) => node.props?.["key"] === "task-tier-model-effort")[0];
    const text = textOf(effortSpan).join(" ");
    assert.ok(text.includes("default: medium"), `应显示宿主声明的默认档：${text}`);
    assert.ok(!text.includes("未声明"), `不应说未声明：${text}`);
    assert.ok(String(pillsOf(effortSpan)[0].props.title).includes("宿主声明 medium"), `完整说明放 title：${pillsOf(effortSpan)[0].props.title}`);
  } finally {
    page.restore();
  }
});

// ---------------------------------------------------------------- 胶囊标签（DEC-138）

/** 胶囊标签查找：class 里带 de-pill 的节点。 */
function pillsOf(node) {
  return findAll(node, (item) => String(item.props?.className ?? "").split(/\s+/).includes("de-pill"));
}

test("思考强度值渲染成胶囊标签：显式强度按档位带色，跟随默认单独一档（DEC-138）", async () => {
  const page = await render({
    status: stateWith({
      taskTierCriticalModels: ["strong/pro"],
      taskTierRegularModels: ["mid/std"],
      taskTierInfo: {
        effortPlan: {
          critical: { mode: "highest", offered: ["high", "max"], routes: [{ route: "strong/pro", effort: "max", defaultEffort: null, published: true }] },
          regular: { mode: "default", offered: ["low", "medium"], routes: [{ route: "mid/std", effort: null, defaultEffort: "medium", published: true }] },
          tool: { mode: "low", offered: [], routes: [] },
        },
        invalidRoutes: { critical: [], regular: [], tool: [] },
      },
    }),
  });
  try {
    const section = sectionOf(page.tree, "taskTier");
    // 显式强度：胶囊写强度 id，并带 data-effort 供 CSS 上色。
    const critical = fieldRow(section, "taskTierCriticalModels");
    const effortWrap = findAll(critical, (node) => node.props?.["key"] === "task-tier-model-effort")[0];
    assert.ok(effortWrap !== undefined, "已选模型要显示思考强度");
    const effortPill = pillsOf(effortWrap)[0];
    assert.ok(effortPill !== undefined, "思考强度必须是胶囊标签，而不是纯文本");
    assert.ok(String(effortPill.props.className).includes("de-pill--effort"), `强度胶囊要有专用类：${effortPill.props.className}`);
    assert.equal(effortPill.props["data-effort"], "max", "胶囊要带强度 id 供 CSS 按档位上色");
    assert.ok(textOf(effortPill).join(" ").includes("max"));
    // 跟随默认：data-effort=default，并且宿主声明的那一档写在胶囊里。
    const regular = fieldRow(section, "taskTierRegularModels");
    const defaultPill = pillsOf(findAll(regular, (node) => node.props?.["key"] === "task-tier-model-effort")[0])[0];
    assert.ok(defaultPill !== undefined, "跟随默认也必须是胶囊标签");
    assert.equal(defaultPill.props["data-effort"], "default");
    const defaultText = textOf(defaultPill).join(" ");
    assert.equal(defaultText, "default: medium", `默认胶囊要短写并带宿主声明的档位：${defaultText}`);
    assert.ok(String(defaultPill.props.title).includes("跟随默认"), `完整说明放 title：${defaultPill.props.title}`);
    assert.ok(!defaultText.includes("未声明"), `宿主声明了 defaultEffort 时不应说未声明：${defaultText}`);
  } finally {
    page.restore();
  }
});

test("跟随默认（未声明）也是胶囊，且不写死颜色（DEC-138）", async () => {
  const page = await render({
    status: stateWith({
      taskTierCriticalModels: ["quiet/model"],
      modelCatalog: {
        ...stateWith().modelCatalog,
        models: [{ provider: "quiet", model: "model", name: "Model", route: "quiet/model", label: "Quiet · Model", efforts: [] }],
      },
      taskTierInfo: {
        effortPlan: {
          critical: { mode: "highest", offered: [], routes: [{ route: "quiet/model", effort: null, defaultEffort: null, published: false }] },
          regular: { mode: "default", offered: [], routes: [] },
          tool: { mode: "low", offered: [], routes: [] },
        },
        invalidRoutes: { critical: [], regular: [], tool: [] },
      },
    }),
  });
  try {
    const row = fieldRow(sectionOf(page.tree, "taskTier"), "taskTierCriticalModels");
    const pill = pillsOf(findAll(row, (node) => node.props?.["key"] === "task-tier-model-effort")[0])[0];
    assert.ok(pill !== undefined);
    assert.equal(textOf(pill).join(""), "default", "未声明时胶囊只写 default");
    assert.ok(String(pill.props.title).includes("未声明"), `完整说明放 title：${pill.props.title}`);
    assert.equal(pill.props.style, undefined, "颜色一律走 CSS 语义类，不在行内写死");
  } finally {
    page.restore();
  }
});

test("强度状态徽标是带语义色的胶囊：状态不同、色调不同（DEC-138）", async () => {
  const cases = [
    ["pending", "info", "pending"],
    ["unverified", "warn", "unverified"],
    ["none", "danger", "unavailable"],
    ["unprobed", "neutral", "unknown"],
    ["stale", "warn", "stale"],
    ["inapplicable", "neutral", "default-only"],
  ];
  for (const [effortStatus, tone, label] of cases) {
    const page = await render({
      status: stateWith({
        taskTierCriticalModels: ["quiet/model"],
        modelCatalog: {
          ...stateWith().modelCatalog,
          models: [{ provider: "quiet", model: "model", name: "Model", route: "quiet/model", label: "Quiet · Model", efforts: [], effortStatus, probeable: true, declarable: true }],
        },
      }),
    });
    try {
      const badge = findAll(sectionOf(page.tree, "taskTier"), (node) => node.props?.["data-effort-status"] === effortStatus)[0];
      assert.ok(badge !== undefined, `${effortStatus} 应渲染状态徽标`);
      const classes = String(badge.props.className).split(/\s+/);
      assert.ok(classes.includes("de-pill"), `${effortStatus} 状态徽标应是胶囊：${badge.props.className}`);
      assert.equal(badge.props["data-tone"], tone, `${effortStatus} 应有自己的色调`);
      assert.equal(badge.props.style, undefined, `${effortStatus} 不应回落到行内颜色`);
      assert.equal(textOf(badge).join(""), label, `${effortStatus} 的胶囊只写短词 ${label}`);
      assert.ok(String(badge.props.title ?? "").length > 0, `${effortStatus} 的完整说明放 title`);
      assert.notEqual(badge.props.title, label, `${effortStatus} 的 title 是完整说明而不是短词`);
    } finally {
      page.restore();
    }
  }
});

test("隐藏 / 冷却 / 可写入声明层三类标记统一是胶囊（DEC-138）", async () => {
  const page = await render({
    status: stateWith({
      taskTierCriticalModels: ["hidden/model"],
      taskTierRegularModels: ["mid/fast"],
      modelCatalog: {
        ...stateWith().modelCatalog,
        models: [
          { provider: "hidden", model: "model", name: "Hidden", route: "hidden/model", label: "Hidden · Model", efforts: [], hidden: true, effortStatus: "pending", declarable: true },
          { provider: "mid", model: "fast", name: "Fast", route: "mid/fast", label: "Mid · Fast", efforts: ["low"] },
        ],
      },
      modelCooldown: [{ provider: "mid", model: "fast", route: "mid/fast", remainingMs: 3 * 60 * 60 * 1000, hits: 2, status: 419, message: "insufficient balance" }],
    }),
  });
  try {
    const rows = findAll(sectionOf(page.tree, "taskTier"), (node) => node.type === "button" && node.props["data-route"] !== undefined);
    const hidden = rows.find((node) => node.props["data-route"] === "hidden/model");
    const hiddenPill = pillsOf(hidden).find((node) => textOf(node).join("") === "hidden");
    assert.ok(hiddenPill !== undefined, "隐藏标记应是短词胶囊 hidden");
    assert.equal(hiddenPill.props["data-tone"], "neutral");
    assert.ok(String(hiddenPill.props.title).includes("已在模型选择器中被隐藏"), `完整说明放 title：${hiddenPill.props.title}`);
    const declarable = pillsOf(hidden).find((node) => textOf(node).join("") === "declarable");
    assert.ok(declarable !== undefined, "可写入声明层应是短词胶囊 declarable");
    assert.equal(declarable.props["data-tone"], "info");
    assert.ok(String(declarable.props.title).includes("可写入声明层"), `完整说明放 title：${declarable.props.title}`);
    // 冷却胶囊只挂在真正选中它的那一组（regular）的按钮上；critical 组里它未选中，不显示任何 tag。
    const fast = rows.find((node) => node.props["data-route"] === "mid/fast" && node.props["aria-pressed"] === true);
    assert.ok(fast !== undefined, "regular 组的 mid/fast 应为选中态");
    const cooling = pillsOf(fast).find((node) => textOf(node).join("") === "cooling");
    assert.ok(cooling !== undefined, "冷却标记应是短词胶囊 cooling");
    assert.equal(cooling.props["data-tone"], "warn");
    assert.ok(String(cooling.props.title).includes("额度耗尽"), `完整说明放 title：${cooling.props.title}`);
  } finally {
    page.restore();
  }
});

test("未选中的模型不显示任何 tag：即使它在别的档位组被选中（DEC-140）", async () => {
  const page = await render({
    status: stateWith({
      taskTierCriticalModels: [],
      taskTierRegularModels: ["mid/hidden"],
      modelCatalog: {
        ...stateWith().modelCatalog,
        models: [
          { provider: "strong", model: "pro", name: "Pro", route: "strong/pro", label: "Strong · Pro", efforts: ["high", "max"] },
          { provider: "mid", model: "hidden", name: "Hidden", route: "mid/hidden", label: "Mid · Hidden", efforts: [], hidden: true, effortStatus: "pending", declarable: true },
          { provider: "mid", model: "fast", name: "Fast", route: "mid/fast", label: "Mid · Fast", efforts: ["low"] },
        ],
      },
      taskTierInfo: {
        effortPlan: {
          critical: { mode: "highest", offered: [], routes: [] },
          regular: { mode: "default", offered: [], routes: [{ route: "mid/hidden", effort: null, defaultEffort: null, published: false }] },
          tool: { mode: "low", offered: [], routes: [] },
        },
        invalidRoutes: { critical: [], regular: [], tool: [] },
      },
      modelCooldown: [{ provider: "mid", model: "hidden", route: "mid/hidden", remainingMs: 2 * 60 * 60 * 1000, hits: 1, status: 419, message: "insufficient balance" }],
    }),
  });
  try {
    const section = sectionOf(page.tree, "taskTier");
    const rowsIn = (field) => findAll(fieldRow(section, field), (node) => node.type === "button" && node.props["data-route"] !== undefined);
    // 未选中 mid/hidden 的组（critical）：即使它带着 hidden / cooling / pending / declarable 四个标记，也一个胶囊都不显示。
    const critical = rowsIn("taskTierCriticalModels");
    for (const button of critical) {
      assert.equal(pillsOf(button).length, 0, `未选中的模型不应显示任何 tag：${button.props["data-route"]}`);
    }
    const hiddenInCritical = critical.find((node) => node.props["data-route"] === "mid/hidden");
    assert.ok(hiddenInCritical !== undefined);
    assert.equal(hiddenInCritical.props.disabled, true, "隐藏 + 冷却且未选中的模型不可新选");
    assert.equal(textOf(hiddenInCritical).join(" ").replace(/\s+/g, " ").trim(), "Hidden", "未选中时只显示模型名，没有任何 tag 文本");

    // 选中它的那一组（regular）才显示短词胶囊。
    const regular = rowsIn("taskTierRegularModels");
    const hiddenInRegular = regular.find((node) => node.props["data-route"] === "mid/hidden");
    assert.equal(hiddenInRegular.props["aria-pressed"], true);
    assert.deepEqual(
      pillsOf(hiddenInRegular).map((node) => textOf(node).join("")),
      ["hidden", "cooling", "default", "pending", "declarable"],
      "选中组里才按顺序显示全部胶囊",
    );
  } finally {
    page.restore();
  }
});

test("档位头部的强度策略徽标也是胶囊，并按档位着色（DEC-138）", async () => {
  const page = await render();
  try {
    const section = sectionOf(page.tree, "taskTier");
    for (const [tierId, effort] of [["critical", "max"], ["regular", "default"], ["tool", "low"]]) {
      const card = findAll(section, (node) => node.props?.["data-tier-group"] === tierId)[0];
      const badge = findAll(card, (node) => String(node.props?.className ?? "").includes("de-task-tier__effort-badge"))[0];
      assert.ok(badge !== undefined, `${tierId} 应有强度策略徽标`);
      assert.ok(String(badge.props.className).split(/\s+/).includes("de-pill"), `${tierId} 徽标应是胶囊`);
      assert.equal(badge.props["data-effort"], effort, `${tierId} 徽标应带自己的强度色`);
    }
  } finally {
    page.restore();
  }
});

test("不可用路由逐条渲染成胶囊，整句说明保留（DEC-138）", async () => {
  const page = await render({
    status: stateWith({
      taskTierInfo: {
        effortPlan: {},
        invalidRoutes: { critical: [{ route: "sensenova-pool/glm-5.3", reason: "hidden" }, { route: "modelscopeai/x", reason: "unknown-provider" }], regular: [], tool: [] },
      },
    }),
  });
  try {
    const row = fieldRow(sectionOf(page.tree, "taskTier"), "taskTierCriticalModels");
    const text = textOf(row).join(" ");
    assert.ok(text.includes("以下路由当前不可用，已跳过："), text);
    const skipPills = pillsOf(row).filter((node) => String(node.props.className).includes("de-pill--danger") && node.props["data-skip-route"] !== undefined);
    assert.equal(skipPills.length, 2, "两条不可用路由各一个胶囊");
    assert.ok(textOf(skipPills[0]).join(" ").includes("sensenova-pool/glm-5.3"));
    assert.ok(textOf(skipPills[0]).join(" ").includes("（hidden）"), `hidden 原因应是短词：${textOf(skipPills[0]).join(" ")}`);
    assert.ok(textOf(skipPills[1]).join(" ").includes("（unregistered）"), `unknown-provider 原因应是短词：${textOf(skipPills[1]).join(" ")}`);
  } finally {
    page.restore();
  }
});

test("冷却徽标：未选中的组里只禁用不显示 tag；选中它的组才显示 cooling 胶囊与剩余时间（DEC-140）", async () => {
  const page = await render({
    status: stateWith({
      taskTierCriticalModels: ["strong/pro"],
      taskTierRegularModels: ["mid/fast"],
      modelCooldown: [
        { provider: "mid", model: "fast", route: "mid/fast", remainingMs: 3 * 60 * 60 * 1000, hits: 2, status: 419, message: "insufficient balance" },
      ],
    }),
  });
  try {
    const section = sectionOf(page.tree, "taskTier");
    // 未选中它的组：模型仍列出来（看得见为什么不能选），但零 tag、只禁用。
    const critical = findAll(fieldRow(section, "taskTierCriticalModels"), (node) => node.type === "button" && node.props["data-route"] !== undefined);
    const unselectedFast = critical.find((node) => node.props["data-route"] === "mid/fast");
    assert.ok(unselectedFast !== undefined, "冷却中的模型仍要列出来（用户得看见它为什么没生效）");
    assert.equal(unselectedFast.props["data-cooling"], "true");
    assert.equal(unselectedFast.props.disabled, true, "冷却且未选中的模型不可新选");
    assert.equal(pillsOf(unselectedFast).length, 0, "未选中的冷却模型不显示任何 tag");
    assert.equal(textOf(unselectedFast).join(" ").replace(/\s+/g, " ").trim(), "Fast", "未选中时只显示模型名，没有任何 tag 文本");
    // 选中它的组（regular）：显示 cooling 胶囊，剩余时间与完整说明在 title。
    const regular = findAll(fieldRow(section, "taskTierRegularModels"), (node) => node.type === "button" && node.props["data-route"] !== undefined);
    const selectedFast = regular.find((node) => node.props["data-route"] === "mid/fast");
    assert.equal(selectedFast.props["aria-pressed"], true);
    assert.notEqual(selectedFast.props.disabled, true);
    const coolingPill = pillsOf(selectedFast).find((node) => textOf(node).join("") === "cooling");
    assert.ok(coolingPill !== undefined, `冷却徽标只写短词 cooling：${textOf(selectedFast).join(" ")}`);
    assert.ok(String(coolingPill.props.title).includes("额度耗尽"), `完整说明放 title：${coolingPill.props.title}`);
    assert.ok(String(coolingPill.props.title).includes("3 小时"), `剩余时间放 title：${coolingPill.props.title}`);
    // 未冷却的模型不受影响。
    const pro = critical.find((node) => node.props["data-route"] === "strong/pro");
    assert.equal(pro.props["data-cooling"], undefined);
    assert.notEqual(pro.props.disabled, true);
  } finally {
    page.restore();
  }
});

test("冷却区块：列出冷却路由、显示诊断信息、点「解除冷却」发出 POST", async () => {
  const page = await render({
    status: stateWith({
      modelCooldown: [
        { provider: "mid", model: "fast", route: "mid/fast", remainingMs: 45 * 60 * 1000, hits: 1, status: 419, message: "insufficient balance" },
      ],
    }),
  });
  try {
    const section = sectionOf(page.tree, "taskTier");
    const block = findAll(section, (node) => node.props?.["data-cooldown-block"] === "true")[0];
    assert.ok(block !== undefined, "应有冷却区块");
    const blockText = textOf(block).join(" ");
    assert.ok(blockText.includes("mid/fast"));
    assert.ok(blockText.includes("45 分钟"), `剩余时间应可读：${blockText}`);
    assert.ok(blockText.includes("insufficient balance"), "应显示诊断文案");
    const clear = findAll(block, (node) => node.type === "button" && node.props["data-clear-cooldown"] === "mid/fast")[0];
    assert.ok(clear !== undefined, "应有解除按钮");
    clear.props.onClick();
    await settle();
    const post = page.calls.find((call) => call.method === "POST" && call.url.endsWith("/model-cooldown-clear"));
    assert.ok(post !== undefined, "应发出解除请求");
    assert.deepEqual(JSON.parse(post.body), { provider: "mid", model: "fast" });
  } finally {
    page.restore();
  }
});

test("冷却区块：多条时给出「全部解除」，空 body 发 POST", async () => {
  const page = await render({
    status: stateWith({
      modelCooldown: [
        { provider: "mid", model: "fast", route: "mid/fast", remainingMs: 60_000, hits: 1 },
        { provider: "cheap", model: "flash", route: "cheap/flash", remainingMs: 120_000, hits: 1 },
      ],
    }),
  });
  try {
    const section = sectionOf(page.tree, "taskTier");
    const all = findAll(section, (node) => node.type === "button" && node.props["data-clear-cooldown"] === "all")[0];
    assert.ok(all !== undefined, "多条冷却时应有全部解除");
    all.props.onClick();
    await settle();
    const post = page.calls.find((call) => call.method === "POST" && call.url.endsWith("/model-cooldown-clear"));
    assert.deepEqual(JSON.parse(post.body), {}, "全部解除发空 body");
  } finally {
    page.restore();
  }
});

test("没有冷却路由时不渲染冷却区块（不留空壳标题）", async () => {
  const page = await render({ status: stateWith({ modelCooldown: [] }) });
  try {
    const section = sectionOf(page.tree, "taskTier");
    assert.equal(findAll(section, (node) => node.props?.["data-cooldown-block"] === "true").length, 0);
  } finally {
    page.restore();
  }
});

test("英文界面：冷却徽标与区块零中文（DEC-127 的教训）", async () => {
  const page = await render({
    locale: "en",
    status: stateWith({
      taskTierCriticalModels: ["strong/pro", "mid/fast"],
      modelCooldown: [
        { provider: "mid", model: "fast", route: "mid/fast", remainingMs: 2 * 60 * 60 * 1000, hits: 1, status: 419, message: "insufficient balance" },
      ],
    }),
  });
  try {
    const section = sectionOf(page.tree, "taskTier");
    const row = fieldRow(section, "taskTierCriticalModels");
    const fast = findAll(row, (node) => node.type === "button" && node.props["data-route"] === "mid/fast")[0];
    const fastText = textOf(fast).join(" ");
    const coolingPill = pillsOf(fast).find((node) => textOf(node).join("") === "cooling");
    assert.ok(coolingPill !== undefined, `冷却徽标只写短词 cooling：${fastText}`);
    assert.ok(String(coolingPill.props.title).includes("Out of credit"), `title 应翻成英文：${coolingPill.props.title}`);
    assert.ok(String(coolingPill.props.title).includes("2 h"), `剩余时间应翻成英文：${coolingPill.props.title}`);
    const block = findAll(section, (node) => node.props?.["data-cooldown-block"] === "true")[0];
    const blockText = textOf(block).join(" ");
    assert.equal(/[\u4e00-\u9fff]/.test(blockText), false, `冷却区块不应残留中文：${blockText}`);
    const clear = findAll(block, (node) => node.type === "button" && node.props["data-clear-cooldown"] === "mid/fast")[0];
    assert.equal(/[\u4e00-\u9fff]/.test(textOf(clear).join(" ")), false, "解除按钮不应残留中文");
  } finally {
    page.restore();
  }
});
test("任务档位布局：设置区与三档模型区有清晰分区，卡片带语义类名", async () => {
  const page = await render();
  try {
    const section = sectionOf(page.tree, "taskTier");
    const settings = findAll(section, (node) => node.props?.["data-tier-settings"] === "true");
    const tiers = findAll(section, (node) => node.props?.["data-tier-group"] !== undefined);
    assert.equal(settings.length, 1, "应有一个统一的设置区块容纳参与方式/时机/门槛");
    assert.equal(tiers.length, 3, "应有三档模型卡片分区");
    assert.deepEqual(tiers.map((node) => node.props["data-tier-group"]), ["critical", "regular", "tool"]);
    for (const card of tiers) {
      assert.ok((card.props.className ?? "").split(/\s+/).includes("de-task-tier__card"), `档位 ${card.props["data-tier-group"]} 应有卡片类`);
    }
    // 设置区块在模型卡片之前：先看怎么判，再看每档选谁。
    const all = textOf(section).join("\n");
    assert.ok(all.indexOf("判定时机") < all.indexOf("关键/攻坚任务"), "设置区应排在模型卡片之前");
  } finally {
    page.restore();
  }
});

test("任务档位布局：每档卡片有统一的头部与说明，模型列表按 provider 分组", async () => {
  const page = await render();
  try {
    const section = sectionOf(page.tree, "taskTier");
    const critical = findAll(section, (node) => node.props?.["data-tier-group"] === "critical")[0];
    assert.ok(critical !== undefined);
    assert.ok((critical.props.className ?? "").split(/\s+/).includes("de-task-tier__card"));
    assert.ok(findAll(critical, (node) => node.props?.["data-tier-card-head"] === "true").length === 1, "卡片应有统一头部");
    const groups = findAll(critical, (node) => node.props?.role === "group");
    assert.equal(groups.length, 3, "模型应按三个 provider 分组");
    assert.deepEqual(groups.map((node) => node.props["aria-label"]), ["Strong", "Mid", "Cheap"]);
    const buttons = findAll(critical, (node) => node.type === "button" && node.props["data-route"] !== undefined);
    assert.equal(buttons.length, 4);
  } finally {
    page.restore();
  }
});

test("任务档位布局：卡片不靠内联颜色硬编码选中态，交给 CSS 令牌", async () => {
  const page = await render();
  try {
    const section = sectionOf(page.tree, "taskTier");
    const buttons = findAll(section, (node) => node.type === "button" && node.props["data-route"] !== undefined);
    for (const button of buttons) {
      const style = button.props.style ?? {};
      assert.equal(style.border, undefined, "模型按钮边框交给 CSS，不在内联写死");
      assert.equal(style.padding, undefined, "模型按钮内边距交给 CSS");
      assert.equal(style.background, undefined, "模型按钮背景交给 CSS");
      assert.equal(style.borderRadius, undefined, "模型按钮圆角交给 CSS");
    }
  } finally {
    page.restore();
  }
});

test("子代理模型复用任务档位：开关行存在、默认关闭、点击发出带 spawnModelUseTaskTiers 的 PUT", async () => {
  const page = await render();
  try {
    const section = sectionOf(page.tree, "taskTier");
    const row = fieldRow(section, "spawnModelUseTaskTiers");
    assert.ok(row !== undefined, "任务档位页应有 spawnModelUseTaskTiers 行");
    const toggle = findAll(row, (node) => node.type === "button" && node.props["aria-pressed"] !== undefined)[0];
    assert.ok(toggle !== undefined, "应有一个开关按钮");
    assert.equal(toggle.props["aria-pressed"], false, "默认关闭");
    toggle.props.onClick();
    await settle();
    const put = page.calls.find((call) => call.method === "PUT" && call.url.endsWith("/config"));
    assert.ok(put !== undefined, "拨动开关应发出 PUT");
    assert.equal(JSON.parse(put.body).spawnModelUseTaskTiers, true);
  } finally {
    page.restore();
  }
});

test("子代理模型复用任务档位：服务端回显 true 时开关为按下态", async () => {
  const page = await render({ status: stateWith({ spawnModelUseTaskTiers: true }) });
  try {
    const row = fieldRow(sectionOf(page.tree, "taskTier"), "spawnModelUseTaskTiers");
    const toggle = findAll(row, (node) => node.type === "button" && node.props["aria-pressed"] !== undefined)[0];
    assert.equal(toggle.props["aria-pressed"], true);
  } finally {
    page.restore();
  }
});

test("三档模型组收在一个 segmented control 下：默认只显示关键/攻坚页，其余页 hidden", async () => {
  const page = await render();
  try {
    const section = sectionOf(page.tree, "taskTier");
    const segmented = findAll(section, (node) => node.props?.["data-tier-segmented"] === "true")[0];
    assert.ok(segmented !== undefined, "应有一个统一的分档 segmented control");
    assert.ok((segmented.props.className ?? "").split(/\s+/).includes("de-cfg__seg"), "应复用配置页分段控件样式");
    assert.equal(segmented.props.role, "group");
    const segments = findAll(segmented, (node) => node.type === "button" && node.props["data-tier-tab"] !== undefined);
    assert.deepEqual(segments.map((node) => node.props["data-tier-tab"]), ["critical", "regular", "tool"]);
    assert.deepEqual(segments.map((node) => textOf(node).join("")), ["关键/攻坚", "常规", "工具"]);
    assert.deepEqual(segments.map((node) => node.props["aria-pressed"]), [true, false, false]);
    assert.equal(segments.filter((node) => node.props["aria-pressed"] === true).length, 1, "恰好一个 segment 处于选中态");
    assert.deepEqual(segments.map((node) => node.props["aria-controls"]), [
      "de-task-tier-panel-critical",
      "de-task-tier-panel-regular",
      "de-task-tier-panel-tool",
    ]);
    const pages = findAll(section, (node) => (node.props?.className ?? "").split(/\s+/).includes("de-task-tier__pages"))[0];
    assert.ok(pages !== undefined, "三档应各自装在一个页面里，由同一个容器承载");
    const panels = findAll(pages, (node) => node.props?.["data-tier-group"] !== undefined);
    assert.deepEqual(panels.map((node) => node.props["data-tier-group"]), ["critical", "regular", "tool"]);
    assert.deepEqual(panels.map((node) => node.props.id), segments.map((node) => node.props["aria-controls"]));
    assert.deepEqual(panels.map((node) => node.props.hidden === true), [false, true, true], "默认仅关键/攻坚页可见，其余页 hidden");
    for (const panel of panels) {
      assert.equal(panel.props.role, "region");
      const tabId = `de-task-tier-tab-${panel.props["data-tier-group"]}`;
      assert.equal(panel.props["aria-labelledby"], tabId);
      assert.equal(segments.find((node) => node.props["data-tier-tab"] === panel.props["data-tier-group"]).props.id, tabId);
    }
  } finally {
    page.restore();
  }
});

test("切 segment：常规/工具页变为可见，其余页 hidden（由 activeTaskTier 驱动）", async () => {
  for (const activeTier of ["regular", "tool"]) {
    const page = await render({ slots: { [SLOTS.activeTaskTier]: activeTier } });
    try {
      const section = sectionOf(page.tree, "taskTier");
      const segmented = findAll(section, (node) => node.props?.["data-tier-segmented"] === "true")[0];
      const segments = findAll(segmented, (node) => node.type === "button" && node.props["data-tier-tab"] !== undefined);
      assert.deepEqual(
        segments.map((node) => node.props["aria-pressed"]),
        ["critical", "regular", "tool"].map((id) => id === activeTier),
        `${activeTier} 档的 segment 应处于选中态`,
      );
      const panels = findAll(section, (node) => node.props?.["data-tier-group"] !== undefined);
      assert.deepEqual(
        panels.map((node) => node.props.hidden === true),
        ["critical", "regular", "tool"].map((id) => id !== activeTier),
        `只显示 ${activeTier} 页`,
      );
      const visible = panels.filter((node) => node.props.hidden !== true);
      assert.equal(visible.length, 1);
      assert.equal(visible[0].props["data-tier-group"], activeTier);
    } finally {
      page.restore();
    }
  }
});

test("点 segment：调用 setActiveTaskTier 切页，不触发保存或网络请求", async () => {
  const page = await render();
  try {
    const segments = findAll(
      sectionOf(page.tree, "taskTier"),
      (node) => node.type === "button" && node.props["data-tier-tab"] !== undefined,
    );
    const requestCount = page.calls.length;
    segments.find((node) => node.props["data-tier-tab"] === "regular").props.onClick();
    segments.find((node) => node.props["data-tier-tab"] === "tool").props.onClick();
    const calls = page.setters.filter((entry) => entry.index === SLOTS.activeTaskTier);
    assert.deepEqual(calls.map((entry) => entry.value), ["regular", "tool"]);
    assert.equal(page.calls.length, requestCount, "切换展示页只是界面状态，不应发出保存或网络请求");
  } finally {
    page.restore();
  }
});

test("模型信息异步加载中：显示读取中占位，不误报没有模型目录，设置区照常可用（DEC-150）", async () => {
  const page = await render({
    status: stateWith({
      modelCatalog: null,
      taskTierInfo: null,
      modelInfo: { loading: true, ready: false, generation: 1, error: null },
    }),
    slots: { [SLOTS.modelInfoStatus]: { phase: "loading", generation: -1, error: "" } },
  });
  try {
    const section = sectionOf(page.tree, "taskTier");
    const text = textOf(section).join(" ");
    assert.ok(text.includes("正在读取模型目录…"), `应显示读取中占位：${text.slice(0, 200)}`);
    assert.equal(text.includes("宿主没有可用的模型目录服务"), false, "没读到不等于宿主没有目录服务");
    assert.equal(text.includes("宿主没有登记任何可用模型"), false);
    assert.equal(findAll(section, (node) => node.props?.["data-route"] !== undefined).length, 0, "读取中不渲染模型按钮");
    // 其余配置项不等模型目录：判定设置与分档控件已经可用。
    assert.ok(text.includes("判定设置") || text.includes("参与方式"), "判定设置应已渲染");
    assert.ok(findAll(section, (node) => node.props?.["data-tier-tab"] !== undefined).length >= 3, "三档切换控件应已渲染");
    // 已选路由的数量仍来自 /status 的轻量配置字段，不依赖模型目录。
    assert.ok(text.includes("已选 1 个模型"));
  } finally {
    page.restore();
  }
});

test("模型信息读取失败：显示原因与重试，点击重试重新请求 /model-info（DEC-150）", async () => {
  const page = await render({
    status: stateWith({
      modelCatalog: null,
      taskTierInfo: null,
      modelInfo: { loading: true, ready: false, generation: 1, error: null },
    }),
    slots: { [SLOTS.modelInfoStatus]: { phase: "error", generation: -1, error: "宿主 llm 服务超时" } },
  });
  try {
    const section = sectionOf(page.tree, "taskTier");
    const state = findAll(section, (node) => node.props?.["data-state"] === "error")[0];
    assert.ok(state !== undefined, "应渲染失败占位");
    assert.ok(textOf(state).join(" ").includes("读取模型目录失败"));
    assert.ok(textOf(state).join(" ").includes("宿主 llm 服务超时"), "应显示失败原因");
    const retry = findAll(state, (node) => node.type === "button")[0];
    assert.ok(retry !== undefined, "应有重试按钮");
    const before = page.calls.filter((call) => call.url.endsWith("/model-info")).length;
    retry.props.onClick();
    await settle();
    const after = page.calls.filter((call) => call.url.endsWith("/model-info")).length;
    assert.equal(after, before + 1, "点重试应重新请求 /model-info");
  } finally {
    page.restore();
  }
});

test("英文界面：模型目录读取中与失败文案也翻译（DEC-150）", async () => {
  const loading = await render({
    status: stateWith({
      modelCatalog: null,
      taskTierInfo: null,
      modelInfo: { loading: true, ready: false, generation: 1, error: null },
    }),
    slots: { [SLOTS.modelInfoStatus]: { phase: "loading", generation: -1, error: "" } },
    locale: "en",
  });
  try {
    const text = textOf(sectionOf(loading.tree, "taskTier")).join(" ");
    assert.ok(text.includes("Loading the model catalogue…"), `应显示英文读取中：${text.slice(0, 200)}`);
  } finally {
    loading.restore();
  }
  const failed = await render({
    status: stateWith({
      modelCatalog: null,
      taskTierInfo: null,
      modelInfo: { loading: true, ready: false, generation: 1, error: null },
    }),
    slots: { [SLOTS.modelInfoStatus]: { phase: "error", generation: -1, error: "host llm timed out" } },
    locale: "en",
  });
  try {
    const section = sectionOf(failed.tree, "taskTier");
    const state = findAll(section, (node) => node.props?.["data-state"] === "error")[0];
    const text = textOf(state).join(" ");
    assert.ok(text.includes("Failed to load the model catalogue"));
    assert.equal(/[一-鿿]/.test(text), false, `英文失败占位不应残留中文：${text}`);
  } finally {
    failed.restore();
  }
});

test("英文界面：分档 segmented control 的短标签也翻译", async () => {
  const page = await render({ locale: "en" });
  try {
    const segmented = findAll(
      sectionOf(page.tree, "taskTier"),
      (node) => node.props?.["data-tier-segmented"] === "true",
    )[0];
    const segments = findAll(segmented, (node) => node.type === "button" && node.props["data-tier-tab"] !== undefined);
    assert.deepEqual(segments.map((node) => textOf(node).join("")), ["Critical", "Routine", "Tool"]);
    assert.equal(segmented.props["aria-label"], "Task tier model groups");
    assert.equal(/[\u4e00-\u9fff]/.test(segmented.props["aria-label"]), false);
  } finally {
    page.restore();
  }
});