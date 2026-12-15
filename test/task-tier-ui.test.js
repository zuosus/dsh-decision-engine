/**
 * 任务档位 tab 的界面与落盘链路测试（DEC-119）。
 *
 * 覆盖：
 *   - 任务档位是独立的一级 tab（不在守卫行为里），三档模型组 / 思考强度 /
 *     判定时机 / 参与模式全部渲染；
 *   - 修改文本域、思考强度、判定时机、参与模式后，**真的**发出带对应字段的
 *     PUT（模型组走 /config、参与模式走 /decisions），没有静默不落盘；
 *   - 服务端自检出的不可用路由与思考强度选项按档显示。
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
    taskTierCriticalEffort: "high",
    taskTierRegularModels: ["mid/std"],
    taskTierRegularEffort: "",
    taskTierToolModels: [],
    taskTierToolEffort: "",
    taskTierInfo: { effortOptions: {}, invalidRoutes: {} },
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

async function render({ status = stateWith(), decisions = decisionsWith(), slots = {} } = {}) {
  const source = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
  loadSeq += 1;
  const dataUrl = `data:text/javascript;base64,${Buffer.from(`${source}\n// task-tier-ui-${loadSeq}\n`, "utf8").toString("base64")}`;
  const allSlots = { [SLOTS.status]: status, [SLOTS.decisions]: decisions, [SLOTS.tab]: "taskTier", [SLOTS.pointsDraft]: {}, ...slots };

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
    // factory 已执行完，window 可以在渲染后还原；fetch 桩留到用例结束。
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
      "taskTierCriticalEffort",
      "taskTierRegularModels",
      "taskTierRegularEffort",
      "taskTierToolModels",
      "taskTierToolEffort",
    ]) {
      assert.ok(fieldRow(section, field) !== undefined, `任务档位页缺少字段 ${field}`);
    }
    const bodyText = textOf(section).join("\n");
    assert.ok(bodyText.includes("关键/攻坚任务 · 模型组"));
    assert.ok(bodyText.includes("常规任务 · 思考强度"));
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

test("模型组文本域：改一行后发出 PUT，模型组按行提交（去空行）", async () => {
  const page = await render();
  try {
    const row = fieldRow(sectionOf(page.tree, "taskTier"), "taskTierRegularModels");
    const textarea = findAll(row, (node) => node.type === "textarea")[0];
    assert.ok(textarea !== undefined);
    assert.equal(textarea.props.value, "mid/std");
    textarea.props.onChange({ target: { value: "mid/std\nmid/fast\n\n" } });
    textarea.props.onBlur();
    await settle();
    const put = page.calls.find((call) => call.method === "PUT" && call.url.endsWith("/config"));
    assert.ok(put !== undefined, "应发出 /config 的 PUT");
    const body = JSON.parse(put.body);
    assert.deepEqual(body.taskTierRegularModels, ["mid/std", "mid/fast"]);
  } finally {
    page.restore();
  }
});

test("思考强度下拉：包含服务端下发的可选值 + 当前值 + 跟随默认，改后发出 PUT", async () => {
  const page = await render({
    status: stateWith({
      taskTierInfo: {
        effortOptions: { critical: ["high", "max"], regular: ["low", "medium"], tool: ["off", "low"] },
        invalidRoutes: {},
      },
    }),
  });
  try {
    const row = fieldRow(sectionOf(page.tree, "taskTier"), "taskTierCriticalEffort");
    const select = findAll(row, (node) => node.type === "select")[0];
    assert.ok(select !== undefined);
    const values = findAll(select, (node) => node.type === "option").map((node) => node.props.value);
    assert.deepEqual(values, ["", "high", "max"]);
    select.props.onChange({ target: { value: "max" } });
    await settle();
    const put = page.calls.find((call) => call.method === "PUT" && call.url.endsWith("/config"));
    assert.ok(put !== undefined);
    assert.equal(JSON.parse(put.body).taskTierCriticalEffort, "max");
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
        effortOptions: { critical: ["high"], regular: [], tool: [] },
        invalidRoutes: {
          critical: [
            { route: "ghost/model", reason: "unknown-provider" },
            { route: "strong/pro", reason: "effort-unsupported" },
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
    assert.ok(rowText.includes("ghost/model（provider 未注册）"), `实际：${rowText}`);
    assert.ok(rowText.includes("strong/pro（该模型不提供这个思考强度）"), `实际：${rowText}`);
    const regularRow = fieldRow(sectionOf(page.tree, "taskTier"), "taskTierRegularModels");
    assert.equal(textOf(regularRow).join(" ").includes("已跳过"), false, "没有无效路由的行不应显示警告");
  } finally {
    page.restore();
  }
});
