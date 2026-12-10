/**
 * 「免费模型通道」（DEC-099）在配置页上的渲染与交互。
 *
 * 这一组防的是**看得见但用不了**这一类问题：
 *
 *   - 通道列出来了，但按钮点了不发 PUT（DEC-093 那个坑的同款）；
 *   - 测速结论没画出来，用户看不到「哪条快」；
 *   - 只有一条通道时也摆出一排按钮（老载荷不该出现新 UI）；
 *   - 明文 key 顺着候选摘要漏到面板文本里。
 *
 * 渲染走与 test/client-ui.test.js 同一套最小 react 桩。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// provider 清单用服务端真正下发的那一份：配置页按它解析「模型 / key 写进
// config.yml 的哪一格」，清单为空时 flush 会整笔延后（那是另一个状态）。
import { providerCatalog } from "../lib/providers.js";

/** 每次加载都要拿到一份新的模块实例。 */
let loadSeq = 0;

/** 与 client-ui.test.js 一致的槽位表（改 useState 顺序时同步）。 */
const SLOTS = { status: 0, msg: 3, decisions: 11, stats: 13, statsError: 14, statsFilter: 15, tab: 16, statsMeta: 17 };

/** 渲染一次配置页。 */
async function render(status, options = {}) {
  const source = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
  loadSeq += 1;
  const dataUrl = `data:text/javascript;base64,${Buffer.from(
    `${source}\n// instance-${loadSeq}\n`,
    "utf8",
  ).toString("base64")}`;
  const slots = { [SLOTS.status]: status, ...(options.slots ?? {}) };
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

/** 找带某个 data-field 的行。 */
function rowOf(tree, field) {
  return findNode(tree, (node) => node.props?.["data-field"] === field);
}

/** 行里全部 `aria-pressed` 按钮（= 通道按钮）。 */
function pressedButtons(row) {
  const out = [];
  const walk = (node) => {
    if (node === null || node === undefined || node === false) return;
    if (Array.isArray(node)) {
      for (const child of node) walk(child);
      return;
    }
    if (typeof node !== "object") return;
    if (node.type === "button" && node.props?.["aria-pressed"] !== undefined) out.push(node);
    walk(node.children);
  };
  walk(row);
  return out;
}

/** 一条通道摘要（与 lib/index.js 的 candidateSummary 同形）。 */
function item(over = {}) {
  return {
    id: "primary",
    label: "",
    baseUrl: "https://slow.example.com/v1",
    model: "m-slow",
    endpointStyle: "systemone",
    keyHint: "…0001",
    tier: "trial",
    latencyMs: 820,
    chosen: false,
    fastest: false,
    source: "legacy",
    ...over,
  };
}

/** 一份已打开免费模型、且下发了多条通道的状态。 */
function stateWithCandidates(over = {}) {
  const { candidates, ...rest } = over;
  return {
    enabled: true,
    mode: "shadow",
    provider: "systemone",
    providerLabel: "systemone",
    providerValid: true,
    providerError: "",
    providerCatalog: providerCatalog(),
    baseUrl: "https://fast.example.com/v1",
    rawBaseUrl: "",
    customBaseUrl: "",
    customEndpointStyle: "auto",
    customModel: "",
    customHeaders: "",
    customApiKeyEnv: "",
    model: "m-fast",
    rawModel: "",
    rawModels: {},
    thinkMode: "never",
    timeoutMs: 8000,
    keyConfigured: true,
    keyHint: "…0002",
    keyEnvName: "TYPESAFE_API_KEY",
    keyStorage: "credentials",
    keyStatus: {},
    stats: { requests: 0, cached: 0 },
    serverProvider: {
      enabled: true,
      active: true,
      endpoint: "https://cdn.zuos.us/dsh-market/decision-config-free.json",
      label: "服务端下发",
      status: "ready",
      usable: true,
      error: "",
      keyHint: "…0002",
      baseUrl: "https://fast.example.com/v1",
      model: "m-fast",
      endpointStyle: "systemone",
      fetchedAt: Date.UTC(2026, 10, 3, 6, 30),
      expiresAt: Date.UTC(2026, 10, 3, 6, 40),
      expired: false,
      candidates: candidates ?? {
        chosenId: "",
        activeId: "fast",
        chosenMissing: false,
        chosen: false,
        probedAt: Date.UTC(2026, 10, 3, 6, 30),
        probing: false,
        items: [
          item({ id: "fast", baseUrl: "https://fast.example.com/v1", latencyMs: 120, fastest: true }),
          item({ id: "slow", baseUrl: "https://slow.example.com/v1", latencyMs: 820 }),
        ],
      },
    },
    ...rest,
  };
}

// ---------------------------------------------------------------- 渲染

test("多条通道时列出全部通道及其测速结论", async () => {
  const { tree, text } = await render(stateWithCandidates({}));
  assert.ok(text.includes("免费模型通道"), `缺少通道行：\n${text.slice(0, 600)}`);
  const row = rowOf(tree, "freeModelCandidate");
  assert.ok(row !== null, "缺少 freeModelCandidate 这一行（data-field 对不上）");
  // 每条通道一个按钮 + 一个「自动」。
  const buttons = pressedButtons(row);
  assert.equal(buttons.length, 3, `应为「自动」+ 2 条通道，实际 ${buttons.length}`);
  // 测速结论要画出来（毫秒数）：「哪条快」正是用户要看的。
  assert.ok(/120ms/.test(text), `应显示最快那条的延迟：\n${text.slice(0, 900)}`);
  assert.ok(/820ms/.test(text), `应显示慢那条的延迟：\n${text.slice(0, 900)}`);
  // 最快的那条要有 ★ 标记，否则用户得自己比数字。
  assert.ok(text.includes("★"), "最快的那条应有标记");
});

test("只有一条通道时不显示这一行（老载荷行为不变）", async () => {
  const { tree } = await render(
    stateWithCandidates({
      candidates: {
        chosenId: "",
        activeId: "primary",
        chosenMissing: false,
        chosen: false,
        probedAt: 0,
        probing: false,
        items: [item({ fastest: true })],
      },
    }),
  );
  assert.equal(rowOf(tree, "freeModelCandidate"), null, "只有一条通道时不该出现「选哪条」这一行");
});

test("关闭「使用免费模型」时不显示通道行", async () => {
  const state = stateWithCandidates({});
  state.serverProvider = { ...state.serverProvider, enabled: false };
  const { tree } = await render(state);
  assert.equal(rowOf(tree, "freeModelCandidate"), null, "免费模型关着时通道行没有意义");
});

test("「自动」是默认选中项，且排在最前", async () => {
  const { tree } = await render(stateWithCandidates({}));
  const buttons = pressedButtons(rowOf(tree, "freeModelCandidate"));
  assert.equal(buttons[0].props["aria-pressed"], true, "没手动选时「自动」应为选中态");
  assert.ok(collectText(buttons[0]).join("").includes("自动"), "第一个按钮应是「自动」");
});

test("手动选中的通道是选中态，「自动」不再是", async () => {
  const { tree } = await render(
    stateWithCandidates({
      candidates: {
        chosenId: "slow",
        activeId: "slow",
        chosenMissing: false,
        chosen: true,
        probedAt: Date.UTC(2026, 10, 3, 6, 30),
        probing: false,
        items: [
          item({ id: "fast", baseUrl: "https://fast.example.com/v1", latencyMs: 120, fastest: true }),
          item({ id: "slow", baseUrl: "https://slow.example.com/v1", latencyMs: 820, chosen: true }),
        ],
      },
    }),
  );
  const buttons = pressedButtons(rowOf(tree, "freeModelCandidate"));
  const pressed = buttons.filter((btn) => btn.props["aria-pressed"] === true);
  assert.equal(pressed.length, 1, "只应有一条被选中");
  assert.ok(
    collectText(pressed[0]).join("").includes("slow.example.com"),
    `选中的应是 slow，实际：${collectText(pressed[0]).join("")}`,
  );
});

test("用户选的通道已下线：说明里讲清「已改用最快的那条」", async () => {
  const { text } = await render(
    stateWithCandidates({
      candidates: {
        chosenId: "gone",
        activeId: "fast",
        chosenMissing: true,
        chosen: false,
        probedAt: Date.UTC(2026, 10, 3, 6, 30),
        probing: false,
        items: [
          item({ id: "fast", baseUrl: "https://fast.example.com/v1", latencyMs: 120, fastest: true }),
          item({ id: "slow", baseUrl: "https://slow.example.com/v1", latencyMs: 820 }),
        ],
      },
    }),
  );
  // 静默回落是最糟的：用户以为自己选的那条在用。
  assert.ok(
    /已不在下发列表中/.test(text),
    `应说明选择已失效：\n${text.slice(0, 1200)}`,
  );
});

test("探测失败的通道显示为失败，但仍可点选（用户可能想手动试）", async () => {
  const { tree, text } = await render(
    stateWithCandidates({
      candidates: {
        chosenId: "",
        activeId: "fast",
        chosenMissing: false,
        chosen: false,
        probedAt: Date.UTC(2026, 10, 3, 6, 30),
        probing: false,
        items: [
          item({ id: "fast", baseUrl: "https://fast.example.com/v1", latencyMs: 120, fastest: true }),
          item({ id: "dead", baseUrl: "https://dead.example.com/v1", tier: "failed", latencyMs: undefined }),
        ],
      },
    }),
  );
  const buttons = pressedButtons(rowOf(tree, "freeModelCandidate"));
  const dead = buttons.find((btn) => collectText(btn).join("").includes("dead.example.com"));
  assert.ok(dead !== undefined, "失败的通道也应列出来");
  assert.equal(dead.props.disabled, false, "不该禁用：探测失败不等于用户不能用");
  // 「测过且失败」绝不能显示成「未测速」——那等于告诉用户它只是还没轮到，
  // 而实际插件已经明确判它不可用。也不能显示成 0ms（会被读成「极快」）。
  const deadText = collectText(dead).join("");
  assert.ok(deadText.includes("失败"), `失败通道应显示「失败」，实际：${deadText}`);
  assert.equal(deadText.includes("未测速"), false, `失败通道不该显示「未测速」：${deadText}`);
});

test("尚未测速时说明里说清楚「先下发列表第一条」", async () => {
  const { text } = await render(
    stateWithCandidates({
      candidates: {
        chosenId: "",
        activeId: "fast",
        chosenMissing: false,
        chosen: false,
        probedAt: 0,
        probing: false,
        items: [
          item({ id: "fast", baseUrl: "https://fast.example.com/v1", tier: "unknown", latencyMs: undefined }),
          item({ id: "slow", baseUrl: "https://slow.example.com/v1", tier: "unknown", latencyMs: undefined }),
        ],
      },
    }),
  );
  assert.ok(/尚未测速/.test(text), `应说明还没测速：\n${text.slice(0, 900)}`);
});

test("通道摘要里的明文 key 不会漏到面板文本", async () => {
  const LEAK = "sk-LEAK-CANDIDATE-9876";
  const { text } = await render(
    stateWithCandidates({
      candidates: {
        chosenId: "",
        activeId: "fast",
        chosenMissing: false,
        chosen: false,
        probedAt: Date.UTC(2026, 10, 3, 6, 30),
        probing: false,
        // 服务端**不该**下发明文，但万一它下发了，前端也不能画出来。
        items: [
          item({ id: "fast", baseUrl: "https://fast.example.com/v1", latencyMs: 120, fastest: true, key: LEAK }),
          item({ id: "slow", baseUrl: "https://slow.example.com/v1", latencyMs: 820, key: LEAK }),
        ],
      },
    }),
  );
  assert.equal(text.includes(LEAK), false, "明文 key 泄漏到了面板文本里");
});

// ---------------------------------------------------------------- 交互

test("点某条通道会发 PUT 并带上 freeModelCandidate（DEC-093 那个坑）", async () => {
  // 这一条是**必须**的：`patchDiffersFromServer` 漏登记时，界面显示「已保存」
  // 而一个 PUT 都不发，下次 /status 回显又画回原来那条。
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify(stateWithCandidates({}));
      },
      async json() {
        return stateWithCandidates({});
      },
    };
  };
  try {
    const { tree } = await render(stateWithCandidates({}));
    const buttons = pressedButtons(rowOf(tree, "freeModelCandidate"));
    // 按**可见文案**（host）定位，不要用裸子串：title 里也有「模型 m-slow」，
    // 拿 "slow" 去比会命中 fast 那个按钮。
    const visibleText = (node) => {
      const out = [];
      const walk = (n) => {
        if (n === null || n === undefined || n === false) return;
        if (typeof n === "string" || typeof n === "number") {
          out.push(String(n));
          return;
        }
        if (Array.isArray(n)) {
          for (const child of n) walk(child);
          return;
        }
        if (typeof n === "object") walk(n.children);
      };
      walk(node);
      return out.join("|");
    };
    const slow = buttons.find((btn) => visibleText(btn).includes("slow.example.com"));
    assert.ok(slow !== undefined, `没找到 slow 那条通道的按钮：${buttons.map(visibleText).join(" / ")}`);
    // 直接调 onClick（渲染桩不跑 react 事件系统）。
    slow.props.onClick();
    // 自动保存是同步排队的（immediate=true 的那一支），给它一个 tick。
    // 自动保存走 `flush()` 的那一轮异步；给足时间（与 danger-approval-save 同款）。
    await new Promise((resolve) => setTimeout(resolve, 150));
    const puts = calls.filter((call) => String(call.init?.method ?? "").toUpperCase() === "PUT");
    assert.ok(puts.length > 0, `点通道后应发 PUT，实际请求：${calls.map((c) => c.url).join(",")}`);
    const body = puts.map((call) => String(call.init.body ?? "")).join("\n");
    assert.ok(body.includes("freeModelCandidate"), `PUT 请求体应带 freeModelCandidate：${body.slice(0, 400)}`);
    assert.ok(/"freeModelCandidate":"slow"/.test(body), `应提交 slow：${body.slice(0, 400)}`);
  } finally {
    globalThis.fetch = original;
  }
});

// -------------------------------------- trial 答案要看得见（DEC-117 的前端那一半）

/** 取某条通道的按钮（按 host 末段的可见文本认领）。 */
function channelButton(row, host) {
  return pressedButtons(row).find((node) => collectText(node).join("").includes(host)) ?? null;
}

test("trial 答案出现在通道的悬浮说明里：证明它不只是有状态码", async () => {
  const { tree } = await render(
    stateWithCandidates({
      candidates: {
        chosenId: "",
        activeId: "fast",
        chosenMissing: false,
        chosen: false,
        probedAt: Date.UTC(2026, 10, 3, 6, 30),
        probing: false,
        items: [
          item({ id: "fast", baseUrl: "https://fast.example.com/v1", latencyMs: 120, answer: 0.91, fastest: true }),
          item({ id: "slow", baseUrl: "https://slow.example.com/v1", latencyMs: 820 }),
        ],
      },
    }),
  );
  const button = channelButton(rowOf(tree, "freeModelCandidate"), "fast.example.com");
  assert.ok(button !== null, "找不到 fast 那条通道的按钮");
  assert.match(String(button.props.title), /试答答案 0\.91/, `说明里应带答案：${button.props.title}`);
  // 没有答案的通道不能凭空编一个数字出来。
  const other = channelButton(rowOf(tree, "freeModelCandidate"), "slow.example.com");
  assert.equal(/试答答案/.test(String(other.props.title)), false, "没有答案时不得显示答案行");
});

test("答案偏低时给出可见提醒（不能只藏在悬浮说明里）", async () => {
  const { tree, text } = await render(
    stateWithCandidates({
      candidates: {
        chosenId: "",
        activeId: "fast",
        chosenMissing: false,
        chosen: false,
        probedAt: Date.UTC(2026, 10, 3, 6, 30),
        probing: false,
        items: [
          item({ id: "fast", baseUrl: "https://fast.example.com/v1", latencyMs: 120, answer: 0.12, fastest: true }),
          item({ id: "slow", baseUrl: "https://slow.example.com/v1", latencyMs: 820, answer: 0.93 }),
        ],
      },
    }),
  );
  const row = rowOf(tree, "freeModelCandidate");
  const low = channelButton(row, "fast.example.com");
  assert.ok(String(low.props.title).includes("试答答案偏低"), `说明里应指出偏低：${low.props.title}`);
  assert.ok(collectText(low).join("").includes("⚠"), "偏低的通道按钮上应有可见标记");
  // 摘要也要说一句：当前用的就是这条，用户不悬浮也该知道。
  assert.ok(text.includes("试答答案偏低"), `摘要应提示偏低：\n${text.slice(0, 900)}`);
  // 答案正常的通道不加标记。
  const good = channelButton(row, "slow.example.com");
  assert.equal(collectText(good).join("").includes("⚠"), false, "答案正常时不应出现警告标记");
});
