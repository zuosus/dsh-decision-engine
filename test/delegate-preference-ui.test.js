/**
 * 分派偏好（DEC-134）的界面与落盘链路测试。
 *
 * 用户偏好是**软偏置**：它只平移判定门槛，不改模型答案。但「软」不等于
 * 「看不出来」——这条测试盯三件事：
 *
 *   1. 控件真的在「守卫行为」分组里，三档都在，当前档位用 aria-pressed 标出；
 *   2. 点一下真的发出带 delegatePreference 的 PUT（不是「显示已保存、一个
 *      PUT 都不发」——那是本仓库最常见的一类静默失效）；
 *   3. 页脚把**当前有效门槛**写出来，用户改完能看到后果，而不是只看到档位名。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { providerCatalog } from "../lib/providers.js";

let loadSeq = 0;

const SLOTS = { status: 0, draftState: 5, tab: 16, decisions: 11, pointsDraft: 12 };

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
    rawModels: { systemoneModel: "", siliconflowModel: "", siliconflowIntlModel: "", customModel: "" },
    thinkMode: "never",
    thinkModes: ["never", "auto", "always"],
    timeoutMs: 8000,
    keyConfigured: true,
    keyStorage: "credentials",
    decisionsTabEnabled: true,
    approvalDetailReadable: true,
    dangerFullAccessDecider: false,
    delegatePreference: "default",
    delegatePreferences: ["inline", "default", "delegate"],
    delegateConfidenceFloor: 0.5,
    delegateParallelFloor: 0.5,
    serverProvider: { enabled: false, active: false, usable: false, endpoint: "", label: "", status: "idle" },
    backupModel: { enabled: false, ready: false, blocked: "off", uses: 0 },
    taskTierTiming: "turn",
    taskTierTimings: ["turn", "step", "turn-tool"],
    taskTierCriticalModels: [],
    taskTierRegularModels: [],
    taskTierToolModels: [],
    taskTierInfo: { effortPlan: {}, invalidRoutes: {} },
    modelCatalog: { available: true, providers: [], models: [], effortOrder: [] },
    tolerance: { level: "default", levels: ["autonomous", "relaxed", "default", "cautious"], presets: [] },
    ...over,
  };
}

function decisionsWith(over = {}) {
  return {
    points: [
      { id: "authorize", label: "工具授权", mode: "enforce", available: true, mounted: true },
      { id: "delegate", label: "子任务分派", mode: "off", available: true, mounted: true },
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

async function render({ status = stateWith(), decisions = decisionsWith(), slots = {} } = {}) {
  const source = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
  loadSeq += 1;
  const dataUrl = `data:text/javascript;base64,${Buffer.from(`${source}\n// delegate-preference-ui-${loadSeq}\n`, "utf8").toString("base64")}`;
  const allSlots = {
    [SLOTS.status]: status,
    [SLOTS.decisions]: decisions,
    [SLOTS.tab]: "guard",
    [SLOTS.pointsDraft]: {},
    ...slots,
  };

  let stateIndex = 0;
  const reactStub = {
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children: children.flat(Infinity) };
    },
    useState(initial) {
      const index = stateIndex;
      stateIndex += 1;
      if (Object.hasOwn(allSlots, index)) return [allSlots[index], () => {}];
      return [typeof initial === "function" ? initial() : initial, () => {}];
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
            getSnapshot: () => ({ active: "zh", locales: [], revision: 1 }),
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
    globalThis.window = originalWindow;
  }
  const tree = registered[0]({ view: "config" });
  return {
    tree,
    calls,
    restore() {
      globalThis.fetch = originalFetch;
    },
  };
}

async function settle(ms = 120) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

test("分派偏好：控件在「守卫行为」里，三档齐全且当前档位被标出", async () => {
  const page = await render();
  try {
    const guard = sectionOf(page.tree, "guard");
    assert.ok(guard !== undefined, "应有 data-section=guard 的分组");
    const row = fieldRow(guard, "delegatePreference");
    assert.ok(row !== undefined, "守卫行为分组里应有分派偏好这一行");

    const buttons = findAll(row, (node) => node.type === "button");
    assert.equal(buttons.length, 3, "三档偏好应有三个按钮");
    assert.deepEqual(buttons.map((node) => textOf(node).join("")), ["偏内联", "不偏置", "偏分派"]);

    const pressed = buttons.filter((button) => button.props["aria-pressed"] === true);
    assert.equal(pressed.length, 1, "恰好一个档位应被标成 aria-pressed=true");
    assert.equal(textOf(pressed[0]).join(""), "不偏置", "默认档应显示为不偏置");

    const bodyText = textOf(row).join("\n");
    assert.ok(bodyText.includes("当前有效门槛"), "页脚应写出当前有效门槛");
    assert.ok(bodyText.includes("0.50"), "不偏置时有效门槛等于基准 0.50");
  } finally {
    page.restore();
  }
});

test("分派偏好：选「偏分派」后发出带 delegatePreference 的 PUT", async () => {
  const page = await render();
  try {
    const row = fieldRow(sectionOf(page.tree, "guard"), "delegatePreference");
    const buttons = findAll(row, (node) => node.type === "button");
    const target = buttons.find((node) => textOf(node).join("") === "偏分派");
    assert.ok(target !== undefined, "应有「偏分派」按钮");
    target.props.onClick();
    await settle();
    const put = page.calls.find((call) => call.method === "PUT" && call.url.endsWith("/config"));
    assert.ok(put !== undefined, "点选后必须发出 PUT（不能只显示已保存）");
    assert.equal(JSON.parse(put.body).delegatePreference, "delegate");
  } finally {
    page.restore();
  }
});

test("分派偏好：选「偏内联」后页脚显示抬高后的有效门槛", async () => {
  const page = await render({ status: stateWith({ delegatePreference: "inline" }) });
  try {
    const row = fieldRow(sectionOf(page.tree, "guard"), "delegatePreference");
    const bodyText = textOf(row).join("\n");
    assert.ok(bodyText.includes("抬高 0.15"), "偏内联应说明门槛被抬高");
    assert.ok(bodyText.includes("0.65"), "基准 0.50 + 0.15 = 0.65");
  } finally {
    page.restore();
  }
});

test("分派偏好：服务端没下发档位表时退回三档默认表", async () => {
  const page = await render({
    status: stateWith({ delegatePreferences: undefined, delegatePreference: undefined }),
  });
  try {
    const row = fieldRow(sectionOf(page.tree, "guard"), "delegatePreference");
    assert.ok(row !== undefined, "没有档位表时仍应画出控件");
    const buttons = findAll(row, (node) => node.type === "button");
    assert.equal(buttons.length, 3);
  } finally {
    page.restore();
  }
});