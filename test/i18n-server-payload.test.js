/**
 * **服务端下发文案**的语言审计（DEC-135）。
 *
 * 用户反馈：DSH 切成英文后，「人工审核比例」的自治档说明仍是
 * 「从不询问用户；只有高风险调用会被直接拦下」。根因不在词典漏一行，而在
 * **取词的位置**：配置页的中文数据（档位名 / 决策点名 / 说明 / 触发闸）由服务端
 * 运行期下发，而 `tr()` 只认「整段中文命中词典」。加一档预设或一个决策点只改
 * 服务端那个文件，客户端词典永远追不上，英文界面就夹出中文。
 *
 * 本文件不用夹具，而是**真的跑一遍插件**拿 `/decisions` 载荷，再用它渲染英文界面：
 *
 *   1. 载荷层：每个中文字段必须带着非中文的 `*En` 对照一起下发；
 *   2. 渲染层：英文界面（配置页 + 决策历史页）拿真实载荷渲染后**零中文**；
 *   3. 回落层：老载荷只有中文时，仍走词典（`tr()`），行为与改前一致。
 *
 * 与 `test/client-i18n.test.js` 的分工：那边守住**代码里的字面量**（夹具是手写的），
 * 这边守住**数据里的文案**——只有真实载荷能暴露「服务端下发漏了某个 En 字段」。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { apply } from "../lib/index.js";
import { installFakeFetch } from "./support/fake-fetch.js";

// 本文件会走到真实 apply()：遥测与服务端配置 fail-open，不注入假 fetch 就真出网。
installFakeFetch();

/** 中文字符（含全角标点）——英文界面里出现任何一个都算漏翻。 */
const CJK = /[\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]/;

/** 每个测试文件只启一次插件：载荷是静态元数据，与临时目录里的记录无关。 */
let payloads = null;

/** 真的启动插件，取 `/decisions` 与 `/status` 的**真实**载荷。 */
async function bootPayloads() {
  if (payloads !== null) return payloads;
  const home = mkdtempSync(join(tmpdir(), "dsh-i18n-payload-"));
  process.env.DSH_HOME = home;
  const routes = {};
  try {
    apply({
      logger: { info() {}, warn() {}, debug() {} },
      on() {},
      get(name) {
        return name === "connection"
          ? { fetch: { register: (entry) => { routes[entry.path] = entry; } } }
          : undefined;
      },
      inject(_names, fn) { fn(); return () => {}; },
      plugin() {},
      effect(body) {
        const iterator = body();
        let step = iterator.next();
        while (!step.done) step = iterator.next(step.value);
        return () => {};
      },
    }, {});
    const get = async (path) => {
      const res = await routes[path.split("?")[0]].fetch({
        method: "GET",
        url: `http://localhost${path}`,
      });
      return res.json();
    };
    payloads = {
      status: await get("/api/decision-engine/status"),
      decisions: await get("/api/decision-engine/decisions"),
      session: await get("/api/decision-engine/session-decisions?sessionId=session-a"),
    };
  } finally {
    // 插件的后台写者可能在本用例删目录之后才落盘：只吞「目录非空 / 已消失」。
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try {
        rmSync(home, { recursive: true, force: true });
        break;
      } catch (error) {
        if (error?.code === "ENOENT") break;
        if (error?.code !== "ENOTEMPTY" && error?.code !== "EBUSY") throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }
    }
  }
  return payloads;
}

/**
 * 用真实载荷渲染客户端。
 *
 * @param options.lang - 宿主 locale（`"en"` / `"zh"`）。
 * @param options.tab - 配置页的 tab（默认 `guard`，决策点与审核比例都在那儿）。
 * @param options.view - `"config"`（配置页）或 `"decisions"`（决策历史页）。
 * @param options.decisions - 覆盖 `/decisions` 载荷（测老服务端只下发中文的情况）。
 */
async function render(options) {
  const { status, decisions, session } = await bootPayloads();
  const lang = options.lang ?? "en";
  const decisionsPayload = options.decisions ?? decisions;
  const states = options.view === "decisions"
    // DecisionsView 的 useState 顺序：0 page / 1 error / 2 loading / 3 expanded
    // / 4 labels / 5 sort / 6 toleranceDraft / 7 toleranceSaving / 8 toleranceError
    ? { 0: { ...session, tolerance: decisionsPayload.tolerance }, 3: {}, 6: null }
    // DecisionEnginePage：0 status / 11 decisions / 12 pointsDraft / 16 tab
    : { 0: status, 4: false, 11: decisionsPayload, 12: {}, 16: options.tab ?? "guard" };

  const source = (await import("node:fs")).readFileSync(
    new URL("../lib/client.js", import.meta.url), "utf8",
  );
  let index = 0;
  const react = {
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children: children.flat(Infinity) };
    },
    useState(initial) {
      const at = index++;
      return [Object.hasOwn(states, at) ? states[at]
        : typeof initial === "function" ? initial() : initial, () => {}];
    },
    useCallback: (fn) => fn,
    useRef: (value) => ({ current: value }),
    useEffect() {},
    useLayoutEffect() {},
    useMemo: (fn) => fn(),
    useSyncExternalStore: (_s, _g, server) => (typeof server === "function" ? server() : null),
  };
  const registered = [];
  globalThis.window = {
    __ModuleLoader__: {
      load({ factory }) {
        factory((name) => {
          if (name === "react") return react;
          throw new Error(`unexpected require: ${name}`);
        }).apply({
          logger: { info() {}, warn() {} },
          locale: {
            register: () => () => {},
            getSnapshot: () => ({ active: lang, locales: [], revision: 1 }),
            subscribe: () => () => {},
          },
          slots: {
            inject(_slot, callback) { callback(); return () => {}; },
            register(meta, comp) { registered.push({ meta, component: comp }); return () => {}; },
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
  // `conversation.view` 只有在宿主状态里「决策历史」开着时才会注册，而那次读取
  // 走的是 `globalThis.fetch`（相对路径 → 本地路由）。桩必须一起给，否则拿不到
  // 组件，测的其实是「没渲染」而不是「渲染干净」。
  const answers = {
    "/session-decisions": session,
    "/decisions": decisionsPayload,
    "/stats": { range: { valid: true }, rows: [], totals: {}, labels: {} },
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const text = String(url);
    const body = Object.entries(answers).find(([path]) => text.includes(path))?.[1] ?? status;
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  const seq = (render.seq = (render.seq ?? 0) + 1);
  try {
    await import(`data:text/javascript;base64,${
      Buffer.from(`${source}\n// i18n-payload-${seq}\n`, "utf8").toString("base64")}`);
    // reconcile 是异步的（要等 /status 回来），给它一拍。
    await new Promise((resolve) => setTimeout(resolve, 30));
  } finally {
    globalThis.fetch = originalFetch;
  }
  const component = options.view === "decisions"
    ? registered.find((item) => item.meta?.name === "conversation.view")?.component
    : registered.find((item) => item.meta?.name === "settings.section")?.component ?? registered[0]?.component;
  assert.ok(typeof component === "function", `没有注册${options.view ?? "config"}组件`);
  const tree = options.view === "decisions"
    ? component({ sessionId: "session-a" })
    : component({ view: "config" });
  return { text: collectText(tree).join("\n"), tree };
}

/** 收集渲染树里**会被用户读到**的文本（含 title / aria-label）。 */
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
    for (const key of ["title", "placeholder", "aria-label", "value"]) {
      if (typeof props[key] === "string") out.push(props[key]);
    }
    collectText(node.children, out);
  }
  return out;
}

const cjkLines = (text) => text.split("\n").map((line) => line.trim())
  .filter((line) => line !== "" && CJK.test(line));

// ---------------------------------------------------------------- 载荷层

test("载荷：每个中文字段都带非中文的 *En 对照下发", async () => {
  const { decisions } = await bootPayloads();
  const missing = [];
  const check = (row, id, keys) => {
    for (const key of keys) {
      const zh = row[key];
      if (typeof zh !== "string" || zh === "" || !CJK.test(zh)) continue;
      const en = row[`${key}En`];
      if (typeof en !== "string" || en === "") missing.push(`${id}.${key} 没有英文对照`);
      else if (CJK.test(en)) missing.push(`${id}.${key}En 残留中文：${en}`);
    }
  };
  for (const point of decisions.points) {
    check(point, point.id, ["label", "summary", "trigger", "gate", "saving", "requirement"]);
  }
  for (const preset of decisions.tolerance.presets) {
    check(preset, `tolerance.${preset.id}`, ["label", "summary"]);
  }
  assert.deepEqual(missing, [], `英文界面只能读这些字段，缺一个就是中文残留：\n${missing.join("\n")}`);
});

// ---------------------------------------------------------------- 渲染层

test("英文：配置页用真实载荷渲染后零中文（自治档说明不再漏）", async () => {
  const { text } = await render({ lang: "en" });
  assert.deepEqual(cjkLines(text), [], `英文配置页仍有中文：\n${cjkLines(text).join("\n")}`);
});

test("英文：审核比例读的是 summaryEn，决策点读的是 labelEn / triggerEn", async () => {
  const { text } = await render({ lang: "en" });
  for (const needle of [
    "Never asks; only high-risk calls are blocked outright",
    "Only the top 1% by severity asks the user",
    "Subagent model",
    "every tool call",
  ]) {
    assert.ok(text.includes(needle), `应出现「${needle}」，实际：\n${text.slice(0, 1500)}`);
  }
  assert.ok(!text.includes("每次工具调用"), "trigger 的中文不该漏进英文界面");
});

test("英文：档位按钮的 title 也是英文（tooltip 是最常见的漏翻处）", async () => {
  const { tree } = await render({ lang: "en" });
  const titles = [];
  const walk = (node) => {
    if (node === null || node === undefined || typeof node !== "object") return;
    if (typeof node.props?.title === "string") titles.push(node.props.title);
    (Array.isArray(node.children) ? node.children : []).forEach(walk);
  };
  walk(tree);
  const buttonTitles = titles.filter((title) => /ask|blocked|severity|judgement/i.test(title));
  assert.ok(buttonTitles.length >= 2, `应有至少两条英文档位 tooltip，实际：${titles.join(" | ")}`);
  for (const title of buttonTitles) {
    assert.equal(CJK.test(title), false, `tooltip 残留中文：${title}`);
  }
});

test("英文：决策历史页的审核比例区块零中文（同一个组件、另一条取数路径）", async () => {
  const { text } = await render({ lang: "en", view: "decisions" });
  assert.ok(text.includes("Never asks"), `决策历史页应读到 summaryEn，实际：\n${text.slice(0, 900)}`);
  assert.deepEqual(cjkLines(text).filter((line) => /询问|严重度|自治|谨慎/.test(line)), [],
    `审核比例区块漏出中文：\n${cjkLines(text).join("\n")}`);
});

test("中文：真实载荷在中文界面保持原样", async () => {
  const { text } = await render({ lang: "zh" });
  assert.ok(text.includes("从不询问用户"), "中文界面应仍是中文说明");
  assert.ok(text.includes("子代理模型"), "中文界面应仍是中文决策点名");
});

test("老载荷只有中文时回落到词典（不是空白、不是报错）", async () => {
  const { decisions } = await bootPayloads();
  const stripped = {
    ...decisions,
    points: decisions.points.map((point) => Object.fromEntries(
      Object.entries(point).filter(([key]) => !key.endsWith("En")),
    )),
    tolerance: {
      ...decisions.tolerance,
      presets: decisions.tolerance.presets.map((preset) => Object.fromEntries(
        Object.entries(preset).filter(([key]) => !key.endsWith("En")),
      )),
    },
  };
  const { text } = await render({ lang: "en", decisions: stripped });
  // 档位名在词典里有（EN_MISC / EN_LABELS），所以老载荷仍能翻成英文。
  assert.ok(text.includes("Autonomous"), `词典兜底应给出 Autonomous，实际：\n${text.slice(0, 900)}`);
});
