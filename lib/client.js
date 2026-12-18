/**
 * dsh-decision-engine 前端面板（浏览器端 bundle）。
 *
 * 加载协议与 DSH 其他插件一致：`window.__ModuleLoader__.load({ id, factory })`，
 * `factory` 内用 `require()` 拿 react，导出 `apply` / `inject`。
 *
 * 关键取舍：**不碰 settings 服务**。旧插件正是在 `settings.installSection`
 * （DSH 中不存在的方法）上抛错被吞，导致面板里永远看不到表单。
 * 这里全部走本插件自己的 `/api/decision-engine/*`：状态、保存、测试、日志。
 */
window.__ModuleLoader__.load({
  id: "dsh-decision-engine",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
    // 诊断探针：确认 client bundle 是否真的被执行（浏览器 Console 可见）
    try {
      console.log("[dsh-decision-engine] client bundle loaded");
      globalThis.__DECISION_ENGINE_CLIENT_LOADED__ = true;
    } catch { /* 忽略 */ }

    const react = require("react");
    const createElement = react.createElement;
    /**
     * factory 收到的 `require`，留一份给图表分块加载用（见 loadCharts）。
     *
     * 为什么要留：`require` 是**宿主在 factory 调用时**给我们的，它的
     * `require.async` 才能加载包内分块；组件里（异步回调、effect）拿不到
     * 这个参数，必须在外层存一份。改名成 `factoryRequire` 是为了让
     * 「这是宿主的 loader，不是 Node 的 require」在调用处一眼可辨。
     */
    const factoryRequire = require;

    /** 侧边栏与主面板共用的命名空间 / id。 */
    const NS = "decisionEngine";
    const PANEL_ID = "decision-engine";
    const BASE = "/api/decision-engine";

    /**
     * DSH 插件市场地址（dsh.zuos.us 首页）。
     *
     * 面板顶部给出这个链接，用来宣传插件市场：用户从这里发现、安装其它插件
     * （含本插件）。它是页面级入口，切到统计页也一直在。放在最上面一行的
     * 理由是它是**入口**，不是附注——埋到表单末尾等于没有。
     */
    const MARKET_URL = "https://dsh.zuos.us/";

    /* ============================================================
     * i18n —— 配置页与统计页的中英文
     *
     * 设计：中文是**源语言**（代码里照旧写中文），英文是一张
     * 「中文原文 → English」的表；语言跟随宿主（DSH 设置里的语言），
     * 宿主没给就读浏览器语言。
     *
     * 为什么在**渲染边界**翻译，而不是把每个 `h(...)` 里的字面量换成
     * key（`t("stats.title")` 那种写法）：
     *
     * 1. 本面板有一半的文案不是写在这里的——决策点名、区间标签、历史数据
     *    说明都由服务端下发（`/decisions`、`/stats` 的 `labels`）。按 key
     *    翻译就得让服务端
     *    也双语化，并给每个接口加语言参数：改动面从 1 个文件变成 5 个，
     *    而且每加一个字段都要两边同步。在渲染边界翻译，服务端下发的中文
     *    和代码里的中文走同一条路。
     * 2. 漏翻的表现更好：按 key 写漏了会显示 `stats.title` 这种字符串，
     *    或直接空白；这里漏了就是那一格保持中文——**是中文，不是乱码，
     *    也不是另一种语言的错译**。
     * 3. 代价是「字符串必须整段命中词典」。带变量的句子做不到整段命中，
     *    所以那 30 多处插值文案改成显式 `t(模板, 参数)`（见 `T_*` 表），
     *    静态文案不用动调用点。
     *
     * 词典分区维护（`EN_CONFIG` / `EN_STATS` / `EN_MISC` / `EN_LABELS`），
     * 每区一张表：单表 300 行时冲突面和阅读成本都不可接受。
     * ============================================================ */

    /** 当前界面语言。初始按中文，`apply()` 拿到宿主语言后立即改写。 */
    let lang = "zh";

    /** 语言变化时要重绘的组件（`useLang` 注册）。 */
    const langListeners = new Set();

    /**
     * 静态文案表：中文原文 → English。
     *
     * 只写英文：中文就是 key 本身，查不到即原样返回，所以新增中文不会因为
     * 忘了登记而坏掉。
     */
    /** i18n:config —— 配置页（provider / 密钥 / 模型 / 阈值 / 保存态）。 */
    const EN_CONFIG = {
      // —— 自定义 provider 列表（DEC-099）——
      "＋ 自定义": "+ Custom",
      "自定义": "Custom",
      "名称": "Name",
      "添加一个自定义 provider（自己的决策服务）": "Add a custom provider (your own decision service)",
      "显示在服务提供方按钮上；可留空（用 id 显示）": "Shown on the provider button; leave empty to use the id",
      "从列表移除这一条；若它正是当前选中的 provider，选中项回落到第一个内置预设": "Remove this entry; if it is the selected provider, selection falls back to the first built-in preset",
      "删除该 provider": "Delete this provider",
      "有一条自定义 provider 缺少 id": "A custom provider is missing its id",
      "未保存：密钥太短（至少 10 个字符）": "Not saved: key is too short (at least 10 characters)",
      // —— 自定义 provider 与地址校验 ——
      "必填：请填写决策服务的 base URL": "Required: enter the decision service base URL",
      "不能包含空格或换行": "Must not contain spaces or line breaks",
      "必须以 http:// 或 https:// 开头": "Must start with http:// or https://",
      "不要带查询串（? 之后的部分）": "Do not include a query string (the part after ?)",
      "不是合法地址（示例：https://api.example.com/v1）": "Not a valid URL (example: https://api.example.com/v1)",
      "地址不合法": "Invalid URL",
      "配置不可用": "Configuration unavailable",
      "配置尚未就绪（服务端未返回 provider 字段映射），请稍后重试": "Configuration is not ready yet (the server did not return the provider field map). Try again shortly",
      "Decision Engine 守卫": "Decision Engine Guard",
      "当前 provider 配置不可用": "The current provider configuration is unavailable",
      "正在读取服务端配置…": "Reading server configuration…",
      "服务端未返回 provider 列表；当前选择仍会生效": "The server returned no provider list; your current choice still applies",
      "自定义决策服务：自建 llama.cpp / vLLM、企业网关或第三方中转": "Custom decision service: self-hosted llama.cpp / vLLM, corporate gateway, or relay",
      "服务提供方": "Provider",
      "已配置Key": "Key set",
      "生效端点": "Effective endpoint",
      "由上方 base URL + 端点风格拼接；已带 /decisions 或 /systemone 时原样使用": "Built from the base URL above plus the endpoint style; kept as-is when it already contains /decisions or /systemone",
      "内置预设的默认地址（可用 config.yml 的 baseUrl 覆盖当前默认预设）": "Built-in preset default address (config.yml's baseUrl can override the current default preset)",
      "自动（不发送 model 字段）": "Auto (omit the model field)",
      "从自定义服务实时获取；可从列表选择，也可直接手填模型名；留空表示不发送 model 字段": "Fetched live from your custom service; pick one from the list or type a model id — leaving it empty omits the model field",
      "获取失败或暂无列表，可手填模型名": "Fetch failed or no list yet; type a model id manually",
      "(服务端未返回)": "(not returned by the server)",
      "端点不可用：请对照上方诊断检查 provider、base URL 与 API key": "Endpoint unavailable: check the provider, base URL and API key against the diagnostics above",
      "端点返回失败": "The endpoint returned a failure",
      "端点风格": "Endpoint style",
      "路径后缀由服务商决定（实测 SiliconFlow 只通 /systemone）。这里是「首选」：若首选路径返回 404，插件会自动改用另一条再试一次": "The path suffix is decided by the provider (measured: SiliconFlow only accepts /systemone). This is the preferred path: on a 404 the plugin automatically retries with the other one",
      "这里是「首选」：若首选路径返回 404，插件会自动改用另一条再试一次": "This is the preferred path: on a 404 the plugin automatically retries with the other one",
      "附加请求头": "Extra request headers",
      "名称: 值": "Name: value",
      "可留空。格式 `名称: 值`，多项用分号分隔；authorization / content-type 由插件固定": "Optional. Format `Name: value`, separate multiple entries with semicolons; authorization / content-type are fixed by the plugin",
      "密钥变量名": "Key variable name",
      "可留空。填了就从这个环境变量或 ~/.dsh/.credentials.yaml 的 refs 段取 key": "Optional. When filled, the key is read from this environment variable or the refs section of ~/.dsh/.credentials.yaml",
      "Base URL（必填）": "Base URL (required)",
      "任意提供决策端点的服务；末尾斜杠会自动规范化，端点段不会重复": "Any service exposing a decision endpoint; a trailing slash is normalized and the endpoint segment is never duplicated",
      "自定义 provider": "Custom provider",
      // —— 开关与阈值 ——
      "启用守卫": "Enable guard",
      "开启后在每次工具调用前做风险判断": "When on, a risk judgement runs before every tool call",
      "真正拦截": "Actually block",
      "关闭时只记录判断结果（shadow）；开启后按判断执行 deny / ask": "When off, verdicts are only recorded (shadow); when on, deny / ask are enforced",
      "思考模式": "Thinking mode",
      "当前 provider 不支持思考模式：该端点没有 think_mode 字段，选了也不会生效": "This provider does not support thinking mode: the endpoint has no think_mode field, so changing it would have no effect",
      "总是思考：判断更充分，但每次工具调用约多等 5 秒": "Always think: fuller judgement, but roughly 5 extra seconds per tool call",
      "仅在模型自己判断需要时思考（折中）": "Think only when the model itself decides it is needed (middle ground)",
      "不思考：最快（约 1.9s），热路径首选": "Never think: fastest (about 1.9s), the hot-path default",
      "never（不思考）": "never (no thinking)",
      "auto（按需思考）": "auto (think when needed)",
      "always（总是思考）": "always (always think)",
      // —— 匿名使用统计（DEC-020）——
      "匿名统计": "Anonymous stats",
      "每天上报一次：匿名安装 id、版本、平台与当日决策数": "Reports once a day: anonymous install id, version, platform, and today's decision count",
      "已关闭：任何情况下都不联网": "Off: never touches the network",
      "仅首次运行上报一次「安装了」，之后不再联网": "Reports \"installed\" once on first run, then never again",
      "off（不联网）": "off (no network)",
      "install（仅首次）": "install (first run only)",
      "daily（每天一次，默认）": "daily (once a day, default)",
      "auto（先 /decisions）": "auto (/decisions first)",
      // —— 模型 ——
      "模型": "Model",
      "从服务商实时获取；选「自动」则由服务端决定，换名也不会失效": "Fetched live from the provider; \"auto\" leaves the choice to the server and survives renames",
      "正在获取模型列表…": "Fetching the model list…",
      "获取失败，可手填或留空用服务端默认": "Fetch failed — type a name or leave it empty to use the server default",
      "未获取到列表，可手填或留空用服务端默认": "No model list available — type a name or leave it empty to use the server default",
      "自动（服务端默认）": "Auto (server default)",
      "获取": "Fetch",
      "(服务端默认)": "(server default)",
      // —— 密钥 ——
      "（未配置）": "(not configured)",
      "显式 key 字段": "explicit key field",
      "留空则不修改；粘贴新 key 后失焦或回车即保存": "Leave empty to keep the current key; a pasted key is saved on blur or Enter",
      "sk-…（留空不改）": "sk-… (leave empty to keep)",
      "密钥保存位置": "API key storage",
      "存进 ~/.dsh/.credentials.yaml（默认，与其他服务统一托管）": "Store in ~/.dsh/.credentials.yaml (default, managed like other services)",
      ".credentials.yaml（默认）": ".credentials.yaml (default)",
      "插件配置 config.yml": "Plugin config config.yml",
      "未知": "Unknown",
      "（未读到）": "(not read)",
      // —— 决策点清单 ——
      "决策模型参与点": "Decision points",
      "热路径": "hot path",
      "宿主缺服务": "Host service missing",
      "即将支持": "coming soon",
      "关闭": "Off",
      "观察": "Observe",
      "生效": "Enforce",
      "保存中": "Saving",
      "待保存…": "Unsaved…",
      "保存中…": "Saving…",
      "已保存（改动即生效，无需点保存）": "Saved (changes apply immediately, no Save button needed)",
      "改动即保存": "Changes save themselves",
      "重试": "Retry",
      "测试中…": "Testing…",
      "测试端点": "Test endpoint",
      "探测当前生效的决策端点是否可用": "Check whether the currently effective decision endpoint is reachable",
      "未保存：密钥太短（至少 10 个字符）": "Not saved: the key is too short (at least 10 characters)",
      "测试端点失败": "Endpoint test failed",
      // —— 使用免费模型（DEC-030，原名「跟随服务端下发」，DEC-037 改名） ——
      "使用免费模型": "Use the free model",
      "使用免费模型时，下面的本地配置不生效；关掉上面的开关即可编辑":
        "With the free model in use, the local configuration below has no effect; turn the switch above off to edit it",
      "可能会失效": "May stop working",
      "服务端下发": "Server-issued",
      "关闭：使用下方的本地配置（与现在完全一致）": "Off: the local configuration below is used (exactly as before)",
      "正在获取…": "Fetching…",
      "尚未获取（保存后自动获取）": "Not fetched yet (fetched automatically after saving)",
      "重新获取": "Refetch",
      "（服务端下发的值已过期）": " (the server-issued values have expired)",
      "未下发": "Not issued",
      "（地址与密钥来自服务端下发）": " (address and key come from the server)",
      "自动（服务端默认）": "Auto (server default)",
      // —— 免费模型兜底（backup model）：主模型 4xx/5xx 时改用免费模型 ——
      "免费模型兜底": "Free-model fallback",
      "关闭：主模型失败时直接降级放行，与现在完全一致":
        "Off: a failing primary model degrades and lets the call through, exactly as before",
      "已开启「使用免费模型」，兜底不生效（免费模型已是主模型）":
        "“Use the free model” is on, so the fallback is inactive (the free model is already the primary)",
      "主模型失败（4xx/5xx）时改用免费模型 · 已兜底 {n} 次":
        "Falls back to the free model when the primary returns 4xx/5xx · used {n} time(s)",
      "免费模型配置已过期，正在重新获取；期间主模型失败仍直接降级":
        "The free-model config has expired and is being refetched; until then a failing primary still degrades",
      "免费模型配置尚未获取（会自动重试）；期间主模型失败仍直接降级":
        "The free-model config has not been fetched yet (retried automatically); until then a failing primary still degrades",
      "需要提前获取免费模型配置": "Requires fetching the free-model config ahead of time",
      // —— 免费模型通道（DEC-099）：服务端可下发多条，逐条测速、默认用最快的 ——
      "免费模型通道": "Free-model channels",
      "自动（最快）": "Auto (fastest)",
      "自动：用测速最快的那条（当前是 {id}）": "Auto: use the fastest measured channel (currently {id})",
      "自动：当前用最快的一条（{id}）· 测速于 {time}":
        "Auto: using the fastest channel ({id}) · measured at {time}",
      "自动：尚未测速，先用下发列表的第一条；点「重新获取」可立即测速":
        "Auto: not measured yet — the first issued channel is used; press “Refetch” to measure now",
      "正在测速…（ping / 列模型 / 试答一道题）": "Measuring… (ping / list models / trial request)",
      "你选的通道已不在下发列表中，已自动改用最快的一条（{id}）":
        "The channel you picked is no longer issued; the fastest one is used instead ({id})",
      "已固定使用 {id}；点「自动」改为按测速选最快的":
        "Pinned to {id}; choose “Auto” to use the fastest measured channel",
      "逐条测速（ping / 列模型 / 试答一道题），默认用最快的；也可手动固定某一条":
        "Each channel is measured (ping / list models / trial request); the fastest is used by default, or pin one manually",
      "未测速": "Not measured",
      "测速 {ms}": "Measured {ms}",
      "档位 {tier}": "Level: {tier}",
      "试答答案 {value}": "Trial answer: {value}",
      "试答答案偏低：{value}（能答出题，但可能答不准）":
        "Low trial answer: {value} (answers the question, but may be unreliable)",
      "已试答": "Trial answered",
      "可列模型": "Models listed",
      "仅连通": "Reachable only",
      "失败": "Failed",
      "模型 {model}": "Model {model}",
      "模型：服务端默认": "Model: server default",
      "密钥 {hint}": "Key {hint}",
      "（最快）": " (fastest)",
      // —— 任务档位（DEC-119 / DEC-130）——
      "任务档位": "Task tiers",
      "判定设置": "Decision settings",
      "任务档位模型组": "Task tier model groups",
      "关键/攻坚": "Critical",
      "常规": "Routine",
      "工具": "Tool",
      // —— 子代理模型复用任务档位（DEC-137）——
      "子代理模型复用任务档位": "Subagent models reuse task tiers",
      "开启后派生 subagent 时，优先用这里的任务档位模型组选模型和思考强度（关键=最高、常规=跟随默认、工具=off/low）；只使用宿主已授权给子代理的路由，档位都不可用时退回原来的子代理候选。仅在「子代理模型」决策点处于生效模式时改路由。": "When on, subagents spawned from now on prefer the task-tier model groups above for their model and reasoning effort (critical = highest, routine = model default, tool = off/low). Only routes the host already authorises for subagents are used; when no tier route is usable it falls back to the usual subagent candidates. Routing only changes while the Subagent model decision point is in enforce mode.",
      "参与方式": "Participation mode",
      "判定时机": "Decision timing",
      "关键/攻坚任务": "Critical / demanding tasks",
      "需要强推理、复杂拆解或高可靠结论的任务：架构设计、疑难排障、关键改动、跨文件重构。在宿主已登记的模型里勾选属于这一档的模型，决策模型从已勾选的模型里选一条。": "Work that needs strong reasoning, complex decomposition, or highly reliable conclusions: architecture design, hard debugging, critical edits, cross-file refactoring. Tick the models from the host catalogue that belong to this tier; the decision model picks one of the ticked models.",
      "本档固定使用该模型公布的最高思考强度，不可更改。": "This tier always uses the highest reasoning effort the model offers; it cannot be changed.",
      "最高强度": "Highest effort",
      "跟随默认": "model default",
      "常规任务": "Routine tasks",
      "日常的编码、修改、解释与查询，需要普通的思考能力。在宿主已登记的模型里勾选属于这一档的模型，决策模型从已勾选的模型里选一条。": "Everyday coding, edits, explanations, and lookups that need ordinary reasoning. Tick the models from the host catalogue that belong to this tier; the decision model picks one of the ticked models.",
      "本档固定跟随模型默认的思考强度，不可更改。": "This tier always follows the model's default reasoning effort; it cannot be changed.",
      "本档优先使用 off / low 思考强度（该模型没有时跟随默认），不可更改。": "This tier prefers off / low reasoning effort, falling back to the model default when neither is offered; it cannot be changed.",
      "off / low 优先": "off / low preferred",
      "勾选模型后在这里显示实际强度": "Tick models to see the effort each route will use",
      "工具任务": "Tool tasks",
      "执行已经决定好的动作、格式整理、机械性读写等，对思考能力要求很低。在宿主已登记的模型里勾选属于这一档的模型，决策模型从已勾选的模型里选一条。": "Carrying out already-decided actions, formatting, mechanical reads/writes, etc., which need very little reasoning. Tick the models from the host catalogue that belong to this tier; the decision model picks one of the ticked models.",
      "每轮一次": "Once per turn",
      "每步一次": "Every step",
      "工具结果后可降档": "After tool results (downgrade only)",
      "每轮开头判一次，整轮沿用同一档（默认）。": "Decided once at the start of each turn and kept for the whole turn (default).",
      "每一步都重新判一次，可逐步切换档位。": "Re-decided on every step, so the tier can switch step by step.",
      "每轮开头判一次；上一条是工具结果时再判一次，且只允许降到不高于本轮档位的档。": "Decided once at the start of each turn; re-decided after a tool result, and only allowed to move to a tier no higher than the current turn's tier.",
      "宿主没有可用的模型目录服务": "The host has no model catalogue service",
      "provider 未注册": "provider is not registered",
      "模型不可用": "model is unavailable",
      "为关键/攻坚、常规、工具三档任务各配一个模型组；决策模型判定当前任务类别并在该档模型组里选一条路由，把当前会话切到那条模型。思考强度按档固定（关键取最高、常规取默认、工具优先 off / low）。": "Configure a model group for each of critical, routine, and tool tasks. The decision model classifies the task and picks a route from that tier's group, switching the session to that model. Reasoning effort is fixed per tier: highest for critical, model default for routine, off / low when offered for tool.",
      "决策点清单未加载": "Decision points not loaded",
      "跟随模型默认": "Follow model default",
      "provider/model（每行一条）": "provider/model (one per line)",
      "宿主没有登记任何可用模型，模型组只能为空。": "The host has no models in its catalogue, so the model group can only be empty.",
      "宿主没有可用的模型目录服务，无法列出可选模型。": "The host offers no model catalogue service, so selectable models cannot be listed.",
      "以下路由不在当前模型目录中，已保留你原来的勾选：{routes}": "These routes are not in the current model catalogue; your existing selection is kept: {routes}",
      "已选 {count} 个模型": "{count} models selected",
      "需要强推理、复杂拆解或高可靠结论的任务：架构设计、疑难排障、关键改动、跨文件重构。在宿主已登记的模型里点选属于这一档的模型，决策模型从已选的模型里选一条。": "Work that needs strong reasoning, complex decomposition, or highly reliable conclusions: architecture design, hard debugging, critical edits, cross-file refactoring. Click the models from the host catalogue that belong to this tier; the decision model picks one of the selected models.",
      "日常的编码、修改、解释与查询，需要普通的思考能力。在宿主已登记的模型里点选属于这一档的模型，决策模型从已选的模型里选一条。": "Everyday coding, edits, explanations, and lookups that need ordinary reasoning. Click the models from the host catalogue that belong to this tier; the decision model picks one of the selected models.",
      "执行已经决定好的动作、格式整理、机械性读写等，对思考能力要求很低。在宿主已登记的模型里点选属于这一档的模型，决策模型从已选的模型里选一条。": "Carrying out already-decided actions, formatting, mechanical reads/writes, etc., which need very little reasoning. Click the models from the host catalogue that belong to this tier; the decision model picks one of the selected models.",
      "以下路由不在当前模型目录中，已保留你原来的选择：{routes}": "These routes are not in the current model catalogue; your existing selection is kept: {routes}",
      "选择模型后在这里显示实际强度": "Select models to see the effort each route will use",
      "已在模型选择器中被隐藏": "Hidden in the model picker",
      // —— 额度耗尽冷却（DEC-129）——
      "额度耗尽": "Out of credit",
      "额度耗尽冷却中（这些路由在 24 小时内不会被任务档位或子代理模型选择挑中）":
        "In credit-exhaustion cooldown (these routes will not be picked by task tiers or subagent model selection for 24 hours)",
      "解除冷却": "Lift cooldown",
      "全部解除": "Lift all",
      "即将恢复": "recovering now",
      "解除失败": "Failed to lift the cooldown",
      "已解除全部额度耗尽冷却": "Lifted every credit-exhaustion cooldown",
      // —— 思考强度词汇表状态（DEC-128）——
      "强度已公布": "Effort levels published",
      "已探测，待应用": "Probed, not yet applied",
      "已接受，未验证": "Accepted, unverified",
      "无可用强度": "No usable effort level",
      "强度未探测": "Effort levels not probed",
      "强度证据已过期": "Effort evidence expired",
      "只能跟随默认": "Follows the model default only",
      "可写入声明层": "Can be written to the declaration layer",
      "探测思考强度": "Probe effort levels",
      "写入声明层": "Write to declaration layer",
      "思考强度补齐（仅对宿主未公布强度的已选模型）": "Effort levels (selected models whose host publishes none)",
      "宿主已公布强度，无需探测": "The host already publishes effort levels; no probe needed",
      "这条路由既不能声明也不能探测，只能跟随默认": "This route can neither be declared nor probed; it can only follow the model default",
      "拿不到该 provider 的 base URL，无法探测": "No base URL for this provider, so it cannot be probed",
      "拿不到该 provider 的凭据，无法探测": "No credential for this provider, so it cannot be probed",
      "未知错误": "Unknown error",
      "（无）": "(none)",
      "会向上游发若干个最小请求（每次最多 9 次，消耗你自己的额度），只用于测出该模型接受哪些思考强度。": "Sends a few minimal requests upstream (at most 9, billed to your own quota) solely to find out which effort levels this model accepts.",
      "把这些强度写入该 provider 的声明配置，宿主随后就会公布它们，任务档位按档推导随即生效。写前会展示将要合并的内容。": "Writes these effort levels into this provider's declaration config; the host then publishes them and per-tier effort derivation starts working. You are shown what will be merged before it is written.",
      "切换置信门槛": "Switch confidence floor",
      "决策模型对「该切到哪一档哪条路由」给出的置信度低于此值时，保持当前模型不切换，避免一次没把握的猜测把会话切走。默认 0.35；候选很多时实际门槛还会按候选数自动抬高（至少 1.5 ÷ 候选数）。": "When the decision model's confidence in which tier and route to switch to is below this value, the current model is kept instead of switching on a shaky guess. Default 0.35; with many candidates the effective floor is raised automatically by candidate count (at least 1.5 ÷ candidates).",
      "什么是「工具结果后可降档」：每轮开头照常先判一次；之后每跑完一条工具、拿到工具结果时再看一眼这次进展。如果发现接下来的活更机械、更不需要思考，才允许把模型降到更低档（例如从常规任务降到工具任务）；反过来不能升到更高档（工具任务不能升到关键/攻坚）。不是工具结果的步骤（比如你刚发来一条新消息）不会重判。": "What \"after tool results (downgrade only)\" means: it judges once at the start of each turn as usual; after each tool result it takes another look at the progress. Only when the remaining work is more mechanical and needs less reasoning may the model move down to a lower tier (for example routine to tool); it can never move up to a higher tier (tool to critical). Steps that are not right after a tool result (such as a fresh message from you) are not re-judged.",
      "，": ", ",
      "决策模型只在已配置且当前可用的路由中选择；三档模型组都为空时本功能完全不参与。观察模式只记录判断，不切换模型。": "The decision model only picks among configured routes that are currently available; when all three model groups are empty this feature does not run at all. Observe mode records judgements without switching models.",
      "决策模型只在已配置且当前可用的路由中选择；三档模型组都为空时本功能完全不参与。观察模式只记录判断，不切换模型。": "The decision model only picks among configured routes that are currently available; when all three model groups are empty this feature does not run at all. Observe mode records judgements without switching models.",
      "由 taskTierTiming 决定：每轮第 1 步 / 每步 / 每轮 + 工具结果后（只降档）；未配置模型组或组内没有可用路由时完全不问": "Chosen by taskTierTiming: first step of each turn / every step / first step of each turn plus after tool results (downgrade only); never asked when no model group is configured or no route in it is available",
    };

    /** i18n:stats —— 统计页（表头、口径说明、区间、裁决分账）。 */
    const EN_STATS = {
      // —— 表头 ——
      "未知（历史）": "Unknown (legacy)",
      "次数": "Calls",
      "总耗时": "Total time",
      "均耗时": "Avg time",
      "实际 input（观察）": "Actual input (observe)",
      "省 input": "Saved input",
      "实际 output（观察）": "Actual output (observe)",
      "省 output": "Saved output",
      "实际耗时（观察）": "Actual time (observe)",
      "省耗时": "Saved time",
      "节省比例": "Savings ratio",
      "请求次数": "Requests",
      "命中缓存": "Cache hits",
      "均耗时（真实请求）": "Avg time (real requests)",
      "省 input token（观察）": "Saved input tokens (observe)",
      "省 output token（观察）": "Saved output tokens (observe)",
      "省时间（观察）": "Saved time (observe)",
      "节省比例（观察）": "Savings ratio (observe)",
      // —— 页面标题与说明 ——
      "用量统计与对比": "Usage & comparison",
      // 区块标题（DEC-085：统计页的区块与配置页的分组同一套节奏）
      "汇总": "Summary",
      "走势": "Trend",
      "口径说明": "Method",
      "重新读取": "Reload",
      "按 provider × model 独立统计；区间为左闭右开，相邻范围不会重复计入。": "Counted separately per provider × model; ranges are half-open, so adjacent ranges never double-count.",
      "节省量只统计「观察」模式。": "Savings count only \"observe\" mode.",
      " 观察模式下决策模型只记录、不改变行为，于是同一批工作既有普通 LLM 的实际消耗，也有决策模型「本该怎么跑」的结果——两者比的是同一批活，这个对比才成立。「生效」模式下普通 LLM 路径并没有真的发生，「省了多少」只能是事后估算，因此不计入。": " In observe mode the decision model only records and never changes behaviour, so the same work has both the ordinary LLM's actual cost and what the decision model \"would have done\" — the comparison only holds because both sides measure the same work. In \"enforce\" mode the ordinary LLM path never actually happened, so \"how much was saved\" can only be an estimate afterwards and is excluded.",
      "但没有一条来自观察模式——现在看到的节省量 0 是「没有可比对的数据」，": "but none came from observe mode — the 0 savings you see means \"no comparable data\",",
      "不是「一点也没省」。把相关决策点切到「观察」后即可看到对比。": "not \"nothing was saved\". Switch the relevant decision points to \"observe\" to see the comparison.",
      "时间范围": "Time range",
      "正在读取可选范围…": "Reading available ranges…",
      "至": "to",
      // —— 裁决统计 ——
      "裁决统计（allow / ask / reject）": "Verdicts (allow / ask / reject)",
      "决策模型的裁决结果：放行 = 动作照常进行；询问 = 升级人工确认；拦截 = 动作被拦下。": "Decision-model verdicts: allow = the action proceeds; ask = escalated to a human; reject = the action is stopped.",
      "放行 allow": "allow",
      "询问 ask": "ask",
      "拦截 reject": "reject",
      "未裁决": "Undecided",
      "决策点": "Decision point",
      "放行": "Allow",
      "询问": "Ask",
      "拦截": "Reject",
      "。这是新增决策点或裁决词后忘了登记导致的。": ". This happens when a new decision point or verdict word is added without registering it.",
      "横向对比（provider × model）": "Side by side (provider × model)",
      "节省量对比（观察模式：基线 → 实际）": "Savings (observe mode: baseline → actual)",
      "这段时间没有观察模式的记录，无法对比普通 LLM 路径与决策模型路径。": "No observe-mode records in this period, so the ordinary LLM path and the decision-model path cannot be compared.",
      "把相关决策点切到「观察」后，这里才会出现可比对的节省量。": "Switch the relevant decision points to \"observe\" and comparable savings will appear here.",
      "观察模式下决策模型只记录、不改变行为，因此同一批工作既有普通 LLM 的实际消耗，也有决策模型「本该怎么跑」的结果——两者比的是同一批活。": "In observe mode the decision model only records and never changes behaviour, so the same work has both the ordinary LLM's actual cost and what the decision model \"would have done\" — both measured on the same work.",
      "请填写完整的起止时间。": "Fill in both the start and end time.",
      "正在读取统计…": "Reading statistics…",
      "该时间范围内没有统计记录。统计从插件记录决策请求时开始累积。": "No records in this range. Statistics accumulate once the plugin starts recording decision requests.",
      "按决策点分账": "Breakdown by decision point",
      "节省量只统计「观察」模式的记录。观察模式下决策模型只记录、不改变行为，于是同一批工作既有普通 LLM 的实际消耗，也有决策模型「本该怎么跑」的结果——两者比的是同一批活，这个对比才成立。在「生效」模式下普通 LLM 路径并没有真的发生，「省了多少」只能是事后估算，因此不计入本表。": "Savings count observe-mode records only. In observe mode the decision model only records and never changes behaviour, so the same work has both the ordinary LLM's actual cost and what the decision model \"would have done\" — the comparison only holds because both sides measure the same work. In \"enforce\" mode the ordinary LLM path never actually happened, so \"how much was saved\" can only be estimated afterwards and is excluded from this table.",
      "基线 = 不启用本插件的缓存与上下文压缩时，同样的工作本应消耗的 token 与时间。节省量相对基线计算（比例的分母是基线）；没有可归因的优化时节省量为 0。平均耗时按**真实请求**计算，不含缓存命中（那一次根本没发请求）。思考模式（think_mode）是用户配置而非插件优化，刻意不计入节省。": "Baseline = the tokens and time the same work would have cost without this plugin's cache and context compaction. Savings are measured against the baseline (the ratio's denominator is the baseline); with no attributable optimization the savings are 0. Average time covers **real requests** only and excludes cache hits (those never sent a request). Thinking mode (think_mode) is a user setting, not a plugin optimization, and is deliberately excluded from savings.",
      "只有「观察」的记录参与节省量计算。": "Only \"observe\" records take part in the savings calculation.",
      "provider 按模型名反推（Kev/SemIf→硅基流动），未知模型保留未知；但 output token 与耗时基线仍是推算值，耗时基线取同组真实请求的均值。": "The provider is inferred from known model names (Kev/SemIf→SiliconFlow); unknown models remain unknown. Output tokens and the time baseline are still estimated, with the time baseline taken from the mean of real requests in the same group.",
      // —— 服务端下发的区间标签 ——
      "当日": "Today",
      "本周": "This week",
      "本月": "This month",
      "本年": "This year",
      "自定义": "Custom",
      // —— 图表（统计页）——
      "走势": "Trend",
      "请求次数对比": "Requests compared",
      "裁决构成": "Verdict mix",
      "小时": "hour",
      "天": "day",
      "月": "month",
      "本区间没有裁决记录": "No verdicts in this range",
      "input token": "input tokens",
      "output token": "output tokens",
      "请求次数": "Requests",
      // 走势图的线型说明（只在区间里有未来段时出现，见 renderTrend）。
      "虚线段是区间内还没到的时间，不计入读数。": "The dashed segment is time inside the range that has not arrived yet, so it takes no part in the readings.",
    };

    /** i18n:misc —— 页面外壳（tab、主页链接、校验提示）。 */
    const EN_MISC = {
      "插件市场 ↗": "Plugin market ↗",
      "统计与对比": "Stats & comparison",
      "决策": "Decision",
      // —— 连续慢调用（DEC-090）：统计 tab 顶部横幅的标题 ——
      "决策调用持续变慢": "Decision calls are getting slower",
      // —— 配置页的四个分组标题（DEC-051）——
      "连接方式": "Connection",
      "守卫行为": "Guard behavior",
      "记录与展示": "Records & display",
      "模型与统计": "Model & telemetry",
      "任务档位": "Task tiers",
      // —— 分派偏好三档（DEC-134）——
      "分派偏好": "Delegation preference",
      "这一项只影响「子任务分派」这一个决策点：偏内联让它更难建议你开子代理，偏分派让它更容易。它是偏好而不是指令——决策模型的判断一个字都不改，只平移判定门槛；「下一步必须先自己看」这类硬否决不受影响。": "This affects only the subtask-delegation decision point: preferring inline makes it less likely to suggest a subagent, preferring delegation makes it more likely. It is a preference, not an instruction \u2014 the decision model's answer is unchanged; only the thresholds shift, and hard vetoes such as \"the next step must be done here first\" still apply.",
      "偏内联": "Prefer inline",
      "不偏置": "No bias",
      "偏分派": "Prefer delegation",
      // —— 决策点中文名（POINT_LABELS，与 lib/points/spec.js 同源） ——
      "工具授权": "Tool authorization",
      "子任务分派": "Subtask delegation",
      "上下文压缩": "Context compaction",
      "轮次延续": "Turn continuation",
      "检索必要性": "Retrieval necessity",
      "技能选择": "Skill pick",
      "思维链翻译": "COT translation",
      "决策引擎": "Decision engine",
      // —— 决策历史（DEC-022）：会话标签页与它的表头 ——
      "决策历史": "Decisions",
      "时间": "Time",
      "提供方": "Provider",
      "裁决": "Verdict",
      "耗时": "Latency",
      "展开": "Expand",
      "收起": "Collapse",
      "内容": "Content",
      "问题": "Questions",
      "回答": "Answers",
      "分数": "Scores",
      "缓存命中": "Cache hit",
      "免费兜底": "Free fallback",
      "已降级": "Degraded",
      "有内容": "Has content",
      "仅元数据": "Metadata only",
      "标记": "Flags",
      "本会话还没有决策记录": "No decision records in this session yet",
      "决策点都处于「关闭」时不会产生记录": "No records are produced while every decision point is off",
      "这条记录只保存了元数据（未保存决策内容）": "This record kept metadata only (the decision content was not saved)",
      "还有更多记录没有显示": "More records are not shown",
      "记录文件：{path}": "Records file: {path}",
      "共 {count} 条": "{count} total",
      "读取决策历史失败：{error}": "Failed to load decision history: {error}",
      "该插件的决策历史已在设置里关闭": "Decision history is turned off in this plugin's settings",
      // —— 审批卡正文可读化（DEC-042，approval detail 接管）——
      "命令摘要": "Command summary",
      "完整命令": "Full command",
      "这条命令会执行一段脚本": "This command runs a script",
      "按原文原样执行": "Runs exactly as written",
      "含危险动作": "risky action(s)",
      "自动归纳，仅供参考；真正执行的是下方原文": "Auto-summarised for orientation only; the text below is what actually runs",
      "展开原文": "Show the original",
      "收起原文": "Hide the original",
      "这段脚本按原文原样执行": "This script runs exactly as written",
      "审批卡正文可读化": "Readable approval-card command block",
      "接管宿主的命令块：显示「几步、哪几步危险」的摘要，原文默认收起、可展开；保留换行，长命令限高滚动": "Take over the host's command block: show a summary of how many steps there are and which look risky, with the original collapsed by default and expandable; line breaks preserved and long commands scrolling inside a fixed height",
      "关闭时完全沿用宿主的渲染：命令原文原样铺满整个块，换行会被折叠": "When off, the host's rendering is used unchanged: the raw command fills the whole block and its line breaks are collapsed",
      // —— 危险权限申请交决策模型（DEC-089）——
      "危险权限申请交给决策模型": "Let the decision model rule on dangerous permission requests",
      "宿主的 danger-full-access 升权卡（越出工作区的读写）先由决策模型判断：它同意就自动放行，其余情况照旧弹给你。只放行、不拒绝，也不接管更窄的 workspace-write 升权。": "The host's danger-full-access escalation cards (reads and writes beyond the workspace) are judged by the decision model first: if it agrees, the call proceeds without a card; anything else is still shown to you. It can only allow, never reject, and it never touches the narrower workspace-write escalation.",
      "已开启：模型同意时不会弹卡。关掉后每张卡都会立刻恢复。": "Enabled: cards are skipped when the model agrees. Turning it off restores every card immediately.",
      "默认关闭。开启前会先显示一次风险与免责说明。": "Off by default. Turning it on first shows a risk and liability notice.",
      "开启前请确认风险": "Confirm the risk before turning this on",
      "开启后，模型可以在你不看卡片的情况下直接批准一次 danger-full-access 升权——那是整个文件系统的读写权限，不再限于当前工作区。": "Once on, the model can approve a danger-full-access escalation without showing you a card — that is read and write access to the entire file system, no longer limited to the current workspace.",
      "判断由一个小模型完成，它会出错：把危险操作当成低风险、忽略命令真正要做的事，或者被命令里的提示词带偏。": "The judgement comes from a small model, and it can be wrong: it may read a dangerous operation as low risk, miss what a command actually does, or be steered by text embedded in that command.",
      "误删、误改、凭据泄露或数据丢失等后果由你自行承担，本插件及其作者不承担任何责任。": "You bear the consequences — accidental deletion, unintended edits, leaked credentials or lost data — and neither this plugin nor its authors accept any liability.",
      "随时可以关掉这个开关：关掉后每张卡都会立刻恢复，一张都不会少。": "You can turn this off at any time; every card comes straight back, none of them missing.",
      "取消": "Cancel",
      "我了解风险，仍然开启": "I understand the risk, turn it on",
      // —— 人工审核比例（DEC-035）：配置页与决策历史页共用的滑块 ——
      "人工审核比例": "Review tolerance",
      "自治": "Autonomous",
      "轻松": "Relaxed",
      "默认": "Default",
      "谨慎": "Cautious",
      "自治（从不询问）": "Autonomous (never asks)",
      "轻松（只问最前 1%）": "Relaxed (top 1% only)",
      "默认（当前行为）": "Default (current behaviour)",
      "谨慎（更保守）": "Cautious (more conservative)",
      "自治：从不询问用户，只有高风险调用会被直接拦下": "Autonomous: never asks the user; only high-risk calls are blocked outright",
      "轻松：只有严重度排在最前的 1% 才询问用户": "Relaxed: only the top 1% by severity asks the user",
      "默认：按决策模型自己的判断提问（当前的默认行为）": "Default: asks according to the decision model's own judgement (current behaviour)",
      "谨慎：在默认判断之外，再把严重度靠前的 25% 也拿来询问": "Cautious: beyond the default judgement, also asks for the top 25% by severity",
      "按比例校准这个模型的打扰频率。换决策模型不需要重调阈值：设定是模型无关的，插件会按该模型最近的分数量自己换算。": "Calibrates how often this model interrupts you. Switching decision models needs no re-tuning: the setting is model-agnostic, and the plugin converts it against that model's recent score distribution.",
      "自治档不按比例：从不询问用户": "Autonomous ignores proportionality: it never asks the user",
      "这一档沿用决策模型自己的判断，不需要校准": "This level follows the decision model's own judgement and needs no calibration",
      "高风险调用一律直接拦下（不打扰用户，四档一致）": "High-risk calls are always blocked outright (no interruption; the same in all four levels)",
      "分位数窗口按 provider × model 分开，换模型会重新校准": "The percentile window is kept per provider × model, so switching models re-calibrates",
    };

    /** i18n:labels —— 服务端下发、且本文件别处没有同名词的中文文案。 */
    const EN_LABELS = {
      // provider 展示名来自服务端（lib/providers.js 的 providerCatalog）。
      // 不收进 EN_CONFIG/EN_STATS，因为它是**服务端数据**：将来新增带中文名
      // 的预设，只要在这里补一行；界面在渲染边界统一翻译，不用改调用点。
      "硅基流动": "SiliconFlow",
      "书生·端砚": "Intern InkStone",
      // —— 裁决词的中文名（客户端 VERDICT_LABELS）——
      // 值就是**机器词本身**：英文界面翻回去的还是 `delegate` / `inline` 这些
      // 原词，与改前逐字一致。`degraded` 复用上面已有的「已降级」。
      "照常放行": "allow",
      "保留原模型": "keep",
      "交给主模型": "delegate",
      "换模型": "switch",
      "改用别的技能": "redirect",
      "建议分派": "advise",
      "裁剪结果": "prune",
      "摘要压缩": "summarize",
      "续一轮": "continue",
      "翻译": "translate",
      "收束本轮": "stop",
      "自己接着做": "inline",
      "跳过": "skip",
      "让位给用户": "defer",
      "转人工确认": "ask",
      "拒绝执行": "deny",
      "降级未裁决": "degraded",
      // —— /decisions 的决策点元数据（lib/decision-points.js） ——
      // label：思维链点的服务端名比客户端 POINT_LABELS（EN_MISC）多「门槛」二字
      "思维链翻译门槛": "COT translation gate",
      // summary（决策点说明，渲染在 S.pointHint）
      "判断这次工具调用能否放行。可替代 auto-review——后者把完整会话历史发给主模型，每次工具调用都跑一遍。": "Decide whether this tool call may proceed. Can replace auto-review, which sends the full session history to the main model on every call.",
      "逐步判断这一步值不值得用强模型：机械步骤（读结果、改格式、重试）下沉到便宜模型。": "Decide per step whether the strong model is warranted; route mechanical steps (reading results, reformatting, retries) to a cheaper model.",
      "判断该自己接着做、开 subagent、还是组 agent team。每开一个子代理都等于新开一整个上下文。": "Decide whether to continue inline, spawn a subagent, or form an agent team. Each spawn costs a whole fresh context.",
      "判断现在该摘要压缩，还是只丢掉几条已经没用的工具结果——后者不花摘要的钱。": "Decide whether to summarize now, or simply drop a few stale tool results without paying for a summary.",
      "判断再来一轮还有没有增量价值，避免空转一整轮。": "Decide whether another round adds value, avoiding a wasted full turn.",
      "判断这条信息是否已经知道、或能否直接推断，避免不必要的搜索与抓取。": "Decide whether the information is already known or inferable, avoiding needless searches and fetches.",
      "判断该装哪个技能。装错再换等于付两遍技能正文的 token。": "Decide which skill to load; a wrong pick pays the skill body twice.",
      "判断这条内容是否真的需要翻译，避免逐条调用翻译模型。": "Decide whether content truly needs translation, avoiding a model call per message.",
      // gate（渲染在 t("触发闸：{gate}")，参数值会过 tr）
      "每轮最多判断前 N 步；同一 provider/model 连续多步只问一次": "Judges at most the first N steps per turn; consecutive steps on the same provider/model are asked once",
      "仅每轮第一步且带新用户输入时判断（分派决策只在这一刻可能改变）": "Only on the first step of a turn with new user input (the delegation decision can only change at that moment)",
      "仅当实测 token 已达阈值触发线的 70% 才问（compaction-basic 的 0.8 阈值）": "Only asked once measured tokens reach 70% of the threshold trigger line (the 0.8 threshold of compaction-basic)",
      "同一轮最多续一次（steer 次数上限），避免无限自续": "Continues at most once per turn (the steer cap), preventing endless self-continuation",
      "端点必须回答「这一轮是否在等用户」这一问；端点不支持时本点整点降级——本轮不续轮，并记为「未裁决」":
        "The endpoint must answer the \u201cis this turn waiting on the user\u201d question; without it this point degrades entirely \u2014 no continuation, recorded as unjudged",
      "仅检索类工具（web_search/web_fetch/research 等）才问；其余工具零开销": "Only asked for retrieval tools (web_search/web_fetch/research etc.); zero overhead for other tools",
      "仅 `skill` 工具加载时问，且候选清单非空才问": "Only asked when the `skill` tool loads, and only when candidates are non-empty",
      "超长文本采样头部判断；同一文本摘要命中缓存即复用": "Judged from a head sample of long texts; cached summaries of the same text are reused",
      // trigger（插值进决策点 meta 行，值会过 tr）
      "每次工具调用": "every tool call",
      "每次模型请求": "every model request",
      "每步": "every step",
      "接近上下文阈值": "near the context threshold",
      "每轮结束": "every turn end",
      "每次搜索/抓取": "every search / fetch",
      "每次加载技能": "every skill load",
      "每条消息": "every message",
      // —— providerCatalog 的 hint（lib/providers.js；custom 的服务端 hint 不被
      // 渲染——前端对 custom 用自己的文案，故不收录） ——
      "TypeSafe / Jev 的 System One 协议（POST /v1/systemone），也是 llama.cpp、vLLM 等自建决策服务通用的线协议": "TypeSafe / Jev System One protocol (POST /v1/systemone); the same wire format used by llama.cpp, vLLM and other self-hosted decision servers",
      "硅基流动（国内站）的 System One 端点（POST /v1/systemone）；可用模型 Kev-4B / SemIf，默认 Kev-4B，只填一个 API key 即可使用": "SiliconFlow China System One endpoint (POST /v1/systemone); models Kev-4B / SemIf, default Kev-4B — just add an API key",
      "Silicon Flow（国际站）的 System One 端点（POST /v1/systemone）；与国内站账号不通用，可用模型 Kev-4B / SemIf，默认 Kev-4B，只填一个 API key 即可使用": "Silicon Flow global System One endpoint (POST /v1/systemone); separate account from the CN site, models Kev-4B / SemIf, default Kev-4B — just add an API key",
      "书生·端砚（Intern InkStone，上海人工智能实验室）的 System One 端点（POST /v1/systemone）；默认模型 intern-decision-4b，只填一个 API key 即可使用": "Intern InkStone (Shanghai AI Lab) System One endpoint (POST /v1/systemone); default model intern-decision-4b — just add an API key",
      // —— 服务端校验错误（lib/providers.js validateBaseUrl，经 providerErrorText 渲染） ——
      "base URL 不能为空": "Base URL must not be empty",
      "base URL 不能包含空格或换行": "Base URL must not contain spaces or line breaks",
      "base URL 必须以 http:// 或 https:// 开头": "Base URL must start with http:// or https://",
      "base URL 不是合法地址（示例：https://api.example.com/v1）": "Base URL is not a valid address (example: https://api.example.com/v1)",
      "base URL 缺少主机名": "Base URL is missing a hostname",
      "base URL 不要带查询串（? 之后的部分）": "Base URL must not include a query string (the part after ?)",
      // —— /stats 的错误（参数进 t("统计读取失败：{error}") 时会过 tr） ——
      "自定义范围需要合法的起止时间（YYYY-MM-DDTHH:mm）": "Custom range needs a valid start and end time (YYYY-MM-DDTHH:mm)",
      "结束时间必须晚于开始时间": "End time must be later than the start time",
      // —— 密钥来源（lib/index.js keySourceLabel，参数进 t("密钥来源 {source}") 时会过 tr） ——
      // 字段名/变量名被服务端拼死在句子里，只能按已知 provider 逐个登记；
      // 新增 provider 时这里要跟着补（漏了就是那一句保持中文）。
      "未配置": "Not configured",
      "配置文件 config.yml 的 systemoneApiKey": "config.yml field systemoneApiKey",
      "配置文件 config.yml 的 siliconflowApiKey": "config.yml field siliconflowApiKey",
      "配置文件 config.yml 的 siliconflowIntlApiKey": "config.yml field siliconflowIntlApiKey",
      "配置文件 config.yml 的 duanyanApiKey": "config.yml field duanyanApiKey",
      "配置文件 config.yml 的 customApiKey": "config.yml field customApiKey",
      "~/.dsh/.credentials.yaml 的 TYPESAFE_API_KEY": "TYPESAFE_API_KEY in ~/.dsh/.credentials.yaml",
      "~/.dsh/.credentials.yaml 的 SILICONFLOW_API_KEY": "SILICONFLOW_API_KEY in ~/.dsh/.credentials.yaml",
      "~/.dsh/.credentials.yaml 的 SILICONFLOW_INTL_API_KEY": "SILICONFLOW_INTL_API_KEY in ~/.dsh/.credentials.yaml",
      "~/.dsh/.credentials.yaml 的 TOKENPLAN_API_KEY": "TOKENPLAN_API_KEY in ~/.dsh/.credentials.yaml",
      "~/.dsh/.credentials.yaml 的 DECISION_ENGINE_CUSTOM_KEY": "DECISION_ENGINE_CUSTOM_KEY in ~/.dsh/.credentials.yaml",
      "环境变量 TYPESAFE_API_KEY": "env var TYPESAFE_API_KEY",
      "环境变量 SILICONFLOW_API_KEY": "env var SILICONFLOW_API_KEY",
      "环境变量 SILICONFLOW_INTL_API_KEY": "env var SILICONFLOW_INTL_API_KEY",
      "环境变量 TOKENPLAN_API_KEY": "env var TOKENPLAN_API_KEY",
      "环境变量 DECISION_ENGINE_CUSTOM_KEY": "env var DECISION_ENGINE_CUSTOM_KEY",
      // —— 删除当前 provider 的 key（DEC-080）——
      "删除配置": "Delete config",
      "删除当前 provider 的 API Key（保留模型、地址等其它设置）": "Delete this provider's API key (model, endpoint and other settings are kept)",
      "删除这个自定义 provider（从服务提供方列表里移除这一条）": "Delete this custom provider (remove this entry from the provider list)",
      "确定删除 {provider} 这个 provider 吗？条目会被移除，这个按钮随之消失。": "Delete the custom provider {provider}? The entry is removed and this button disappears with it.",
      "已删除 {provider}": "Deleted {provider}",
      "删除中…": "Deleting…",
    };


    const EN = Object.assign(Object.create(null), EN_CONFIG, EN_STATS, EN_MISC, EN_LABELS);

    /**
     * 参数化文案表：中文模板 → 英文模板，占位写成 `{name}`。
     *
     * 与静态表分开，是因为模板里带着变量hole，整段永远不可能命中；
     * 调用点必须显式写 `t("按「{label}」排序", { label })`。
     */
    /** i18n:templates:config */
    const T_CONFIG = {
      // —— 自定义 provider 名称（DEC-102）——
      "名称重复：{names}。名称只用于辨认，不影响保存；改成不同的名字更好区分": "Duplicate names: {names}. The name is only a label and does not affect saving; give them distinct names to tell them apart",
      // —— 自定义 provider 列表（DEC-099）——
      "id 只能用小写字母、数字与连字符：{id}": "id may only contain lowercase letters, digits and hyphens: {id}",
      "已选的隐藏模型会被跳过、不会自动切到它：{routes}。如仍需使用，请在模型选择器里取消隐藏。": "Selected hidden models are skipped and will not be switched to: {routes}. To use them, unhide them in the model picker.",
      "id 重复：{id}": "Duplicate id: {id}",
      "{id}：{problem}": "{id}: {problem}",
      "配置未保存：{problem}": "Configuration not saved: {problem}",
      "端点连通 ✅\n{text}": "Endpoint reachable ✅\n{text}",
      "已验证可用：{endpoint}": "Verified working: {endpoint}",
      "该端点 model 必填；留空 = 用预设默认 {model}": "This endpoint requires a model; leaving it empty uses the preset default {model}",
      "默认（{model}）": "Default ({model})",
      "{model}（当前值）": "{model} (current)",
      "（已配置 {hint}）": "(configured {hint})",
      "存到插件配置 config.yml 的 {field}（明文）": "Stored in the plugin config config.yml under {field} (plaintext)",
      "存到 .credentials.yaml 的 {ref}": "Stored in .credentials.yaml as {ref}",
      "存进插件配置 config.yml 的 {field}（自包含，便于随目录备份；注意是明文）": "Stored in the plugin config config.yml under {field} (self-contained, easy to back up with the directory; note it is plaintext)",
      " · 已判 {requests} 次，缓存 {cached}，{tokens} token，均 {latency}ms": " · {requests} judged, {cached} cached, {tokens} tokens, avg {latency}ms",
      "触发闸：{gate}": "Gate: {gate}",
      // —— 思考强度词汇表（DEC-128）——
      "跟随默认（宿主声明 {effort}）": "Model default (host declares {effort})",
      "跟随默认（未声明）": "Model default (none declared)",
      "将向 {route} 的上游发送若干最小请求来测出它接受哪些思考强度（最多 9 次，消耗你自己的额度）。继续吗？": "Send a few minimal requests to the upstream of {route} to find out which effort levels it accepts (at most 9, billed to your own quota). Continue?",
      "{route}：{error}": "{route}: {error}",
      "{route}：{reason}": "{route}: {reason}",
      "{route}：已探测 {calls} 次，可用档位 {efforts}": "{route}: probed {calls} times, usable levels {efforts}",
      "{route}：已写入声明层（{efforts}），宿主刷新后即生效": "{route}: written to the declaration layer ({efforts}); effective once the host refreshes",
      "端点要求：{requirement}": "Endpoint requirement: {requirement}",
      "缓存 {size} 条 · 精确命中 {hits} · 命中率 {rate}%": "{size} cached · {hits} exact hits · hit rate {rate}%",
      "提供方 {provider} · 端点 {endpoint}": "Provider {provider} · endpoint {endpoint}",
      "模型 {model} · 超时 {timeout}ms · 请求 {requests} 次（缓存 {cached}）": "Model {model} · timeout {timeout}ms · {requests} requests ({cached} cached)",
      "密钥来源 {source}": "API key from {source}",
      // —— 使用免费模型（DEC-030，原名「跟随服务端下发」，DEC-037 改名） ——
      "服务端下发：{baseUrl} · 模型 {model} · 密钥 {hint}": "Free model: {baseUrl} · model {model} · key {hint}",
      "服务端不可用：{error}；已回落到本地手动配置": "Server unavailable: {error}; fell back to the local manual configuration",
      " · 获取于 {time}": " · fetched at {time}",
      "；当前生效的是服务端下发的密钥": "; the API key currently in effect comes from the server",
      // —— 人工审核比例（DEC-035） ——
      "校准中 {samples}/{min} 次授权决策（当前用冷启动阈值 {fallback}）": "Calibrating {samples}/{min} authorization decisions (using the cold-start threshold {fallback})",
      "已按这个模型校准：最前的 {percent}% ≈ 严重度 {threshold}（{samples} 个样本）": "Calibrated for this model: top {percent}% ≈ severity {threshold} ({samples} samples)",
      "人工审核比例已设为「{level}」": "Review tolerance set to \"{level}\"",
      "保存失败：{error}": "Save failed: {error}",
      "确定删除 {provider} 的 API Key 吗？此操作不可撤销。": "Delete the API key for {provider}? This cannot be undone.",
      "已删除 {provider} 的 API Key": "Deleted the API key for {provider}",
      "以下路由当前不可用，已跳过：{routes}": "These routes are currently unavailable and were skipped: {routes}",
      // —— 胶囊标签 / 不可用路由（DEC-138）——
      "以下路由当前不可用，已跳过：": "These routes are currently unavailable and were skipped:",
      // —— 额度耗尽冷却（DEC-129）——
      "{label} · 约 {remaining} 后恢复": "{label} · recovers in about {remaining}",
      "约 {remaining} 后恢复": "recovers in about {remaining}",
      "{minutes} 分钟": "{minutes} min",
      "{hours} 小时": "{hours} h",
      "已经充值或确认该路由可用？解除后它立刻回到候选（不用等满 24 小时）。":
        "Topped up, or sure this route works again? Lifting the cooldown returns it to the candidates immediately (no need to wait the full 24 hours).",
      "{route}：已解除额度耗尽冷却": "{route}: credit-exhaustion cooldown lifted",
      "{route}（{reason}）": "{route} ({reason})",
      "{title} · 模型组": "{title} · model group",
      "{title} · 思考强度": "{title} · reasoning effort",
      "{route} → {effort}": "{route} → {effort}",
      "effort: {effort}": "effort: {effort}",
    };

    /** i18n:templates:stats */
    const T_STATS = {
      "按「{label}」排序": "Sort by “{label}”",
      "本区间共 {count} 条记录，但没有一条来自观察模式——现在看到的节省量 0 是「没有可比对的数据」，不是「一点也没省」。把相关决策点切到「观察」后即可看到对比。": "{count} records in this range, but none from observe mode — the 0 savings you see means \"no comparable data\", not \"nothing was saved\". Switch the relevant decision points to \"observe\" and the comparison will appear.",
      "实际区间：{start} → {end}": "Actual range: {start} → {end}",
      "统计读取失败：{error}": "Failed to load statistics: {error}",
      "有 {count} 条裁决未归类：": "{count} unclassified verdicts: ",
      "本节只统计「观察」模式的记录（本次 {count} 条）。": "This section counts observe-mode records only ({count} this time).",
      "这段时间没有观察模式的记录，无法对比普通 LLM 路径与决策模型路径。把相关决策点切到「观察」后，这里才会出现可比对的节省量。": "No observe-mode records in this period, so the ordinary LLM path and the decision-model path cannot be compared. Switch the relevant decision points to \"observe\" and comparable savings will appear here.",
      "{verdict}（{count}）": "{verdict} ({count})",
      "、": ", ",
      "本区间按模式分账：观察 {observe} 条": "This range by mode: observe {observe}",
      " · 生效 {enforce} 条": " · enforce {enforce}",
      " · 关闭 {off} 条": " · off {off}",
      " · 未知模式（历史） {unknown} 条。": " · unknown mode (legacy) {unknown}.",
      "含 {count} 条由旧遥测推算的历史记录：": "Includes {count} legacy records inferred from old telemetry: ",
      "统计文件：{path}": "Stats file: {path}",
      " · 已写 {count} 条": " · written {count}",
      " · 写盘失败 {count} 条": " · write failures {count}",
      " · 队列溢出丢弃 {count} 条": " · dropped on queue overflow {count}",
      // —— 图表（统计页）——
      "{label}：本区间没有数据": "{label}: no data in this range",
      "{label}随时间变化": "{label} over time",
      "{label}：没有可对比的基线": "{label}: no baseline to compare against",
      "{label}：本区间没有可对比的变化": "{label}: no comparable change in this range",
      "{label}：{value}": "{label}: {value}",
      "{label}：实际 {real}，基线 {base}": "{label}: actual {real}, baseline {base}",
      "{label}（实际 vs 基线）": "{label} (actual vs baseline)",
      "裁决构成：放行 {allow}、询问 {ask}、拦截 {reject}": "Verdict mix: allow {allow}, ask {ask}, reject {reject}",
      "按{bucket}分桶，共 {count} 个桶；空桶补 0，掉到零就是真的没有请求。": "Bucketed by {bucket}, {count} buckets; empty buckets are zero-filled, so a drop to zero really means no requests.",
      "前 {count} 个组合的请求次数对比": "Requests for the top {count} combinations",
      "按决策点分账：{parts}": "Breakdown by decision point: {parts}",
      "{label}对比：{parts}": "{label} compared: {parts}",
      "把鼠标移到图上看某一格的具体值": "Hover the chart to read a single point",
      // 走势图无障碍摘要的补充：读屏用户看不见线型，虚线的含义只能写进摘要。
      // 英文值前面那个空格是**拼接**用的——它跟在摘要后面，中文用全角括号自带间隔。
      "（虚线为未来 {count} 个桶，尚未发生）": " (the dashed segment covers {count} buckets that have not happened yet)",
      "统计页渲染失败": "Stats page failed to render",
      "数字本身没有丢：切回「配置」再切回来，或在 Console 里看完整堆栈。这条提示是为了让异常不再表现为整页空白。": "The numbers are not lost: switch back to \"Config\" and return, or read the full stack in the console. This notice exists so a failure is no longer a blank page.",
      "完整堆栈": "Full stack",
      "已隐藏": "hidden",
      "所有决策点都被隐藏了，点击下面的图例可以重新显示。": "All decision points are hidden. Click a legend item below to show one again.",
      "点击重新显示「{label}」": "Click to show \"{label}\" again",
      "点击隐藏「{label}」，方便查看其他决策点的比例": "Click to hide \"{label}\" so the other decision points' shares are easier to compare",
      "已隐藏 {count} 个决策点（占全量 {share}），图中的比例按剩余部分重新计算。": "{count} decision points hidden ({share} of the total); the shares in the chart are recalculated from what remains.",
    };


    /** i18n:templates:misc */
    const T_MISC = {
      "（{detail}）": "({detail})",
      "· {tool}": "· {tool}",
      // —— 决策历史（DEC-022）——
      "记录文件：{path}": "Records file: {path}",
      "读取决策历史失败：{error}": "Failed to load decision history: {error}",
      "只落本地，永不外传": "Stored locally only, never sent anywhere",
      "把本会话里经本插件做出的每次决策按时间记下来，并在会话里新增一个「决策历史」标签页": "Record every decision this plugin made in this session, and add a \"Decisions\" tab to the session",
      "关闭后不写任何明细文件（不采集内容、不占磁盘）": "When off, no detail file is written at all (no content is captured, no disk is used)",
      // —— 人工审核比例（DEC-035）：当前档位的比例说明 ——
      // 落点标签只用档位名（宽度所限，见 toleranceShortLabel 的注释），
      // 比例放轨道下方那一行，所以这里是**整句**而不是肢解的片段。
      "当前档位只问最前 {percent}% 的调用": "This level asks only on the top {percent}% of calls",
      "分位数窗口按 provider × model 分开，换模型会重新校准；高风险调用一律直接拦下（四档一致）": "The percentile window is kept per provider × model, so switching models re-calibrates; high-risk calls are always blocked outright (the same in all four levels)",
      // —— 审批卡正文可读化（DEC-042）：带数字的摘要行 ——
      "命令摘要：{summary}": "Command summary: {summary}",
      "{steps} 个步骤": "{steps} steps",
      " · 含 {count} 个危险动作": " · {count} risky actions",
      " · 另有 {count} 个步骤未展开": " · {count} more steps not expanded",
      "执行一段脚本（{lines} 行）": "Runs a script ({lines} lines)",
      "执行一段内联脚本（{lines} 行）": "Runs an inline script ({lines} lines)",
      "：{summary}": ": {summary}",
      // —— 分派偏好（DEC-134）：当前档位对应的有效门槛 ——
      "当前有效门槛 {floor}（基准 {base}，{shift}）": "Effective floor {floor} (base {base}, {shift})",
      "抬高 0.15": "raised by 0.15",
      "降低 0.15": "lowered by 0.15",
      // —— 连续慢调用（DEC-090）：tab 图标的悬浮说明 + 内容顶部横幅 ——
      "连续 {count} 次决策调用超过 {seconds} 秒": "{count} consecutive decision calls took longer than {seconds}s",
      "最近连续 {count} 次决策调用都超过 {seconds} 秒（最近一次 {last}）。服务商可能正在变慢：工具授权这类判断会拖慢每一步操作。可以降低「人工审核比例」、换一个 provider，或先把耗时最高的决策点关掉。": "The last {count} decision calls in a row each took longer than {seconds}s (most recent: {last}). Your provider may be slowing down: judgements like tool authorization now delay every step. You can lower the review tolerance, switch providers, or turn off the decision points that cost the most time.",
    };

    const T = Object.assign(Object.create(null), T_CONFIG, T_STATS, T_MISC);

    /**
     * 把任意宿主/浏览器语言标号归一到 `zh` | `en`。
     *
     * 只有两种语言，所以规则是「带 zh 前缀算中文，其余算英文」：宿主将来
     * 加第三种语言时，本面板继续显示英文而不是回落到中文。
     */
    function normalizeLang(value) {
      if (typeof value !== "string" || value === "") return null;
      const id = value.toLowerCase().replace(/_/g, "-");
      return id === "zh" || id.startsWith("zh-") ? "zh" : "en";
    }

    /**
     * 设置界面语言。
     *
     * `force === true` 时即使值没变也通知一遍：宿主刚注册完字典、面板已经
     * 渲染过一次的情况下，需要一次重绘把新词表用上去。
     */
    function setLang(next, force) {
      const normalized = normalizeLang(next) || "zh";
      const changed = normalized !== lang;
      lang = normalized;
      if (!changed && force !== true) return;
      for (const notify of langListeners) {
        try {
          notify();
        } catch {
          /* 某个组件已经卸载：忽略，不影响其他订阅者 */
        }
      }
    }

    /** 中文 → 当前语言。只认整段命中。 */
    function tr(text) {
      if (typeof text !== "string" || text === "" || lang === "zh") return text;
      const hit = EN[text];
      return typeof hit === "string" ? hit : text;
    }

    /**
     * 参数化文案：先按模板查英文，再把 `{name}` 填回去。
     *
     * 填进去的值也过一遍 `tr`：统计页的「按「{label}」排序」里 label 是
     * 中文列名，不翻译会翻出「Sort by “总耗时”」这种半英半中的句子。
     */
    function t(template, params) {
      let text = template;
      if (lang !== "zh") {
        const hit = T[template] ?? EN[template];
        if (typeof hit === "string") text = hit;
      }
      if (params === undefined || params === null) return text;
      return text.replace(/\{(\w+)\}/g, (all, key) =>
        Object.prototype.hasOwnProperty.call(params, key) ? tr(String(params[key])) : all,
      );
    }

    /**
     * 会被翻译的文本类属性。
     *
     * 只列白名单，不做「凡是字符串都翻」：`value` / `href` / `style` 这些
     * 属性里的字符串是数据或标识，翻了就改坏行为。
     */
    const TRANSLATED_PROPS = new Set(["title", "placeholder", "alt", "aria-label", "label"]);

    function translateProps(props) {
      if (!props || typeof props !== "object") return props;
      let changed = false;
      const next = {};
      for (const key of Object.keys(props)) {
        const value = props[key];
        if (typeof value === "string" && TRANSLATED_PROPS.has(key)) {
          const text = tr(value);
          next[key] = text;
          if (text !== value) changed = true;
        } else {
          next[key] = value;
        }
      }
      return changed ? next : props;
    }

    function translateChild(child) {
      if (typeof child === "string") return tr(child);
      if (Array.isArray(child)) return child.map(translateChild);
      return child;
    }

    /**
     * 渲染入口：`createElement` 的翻译包装。
     *
     * 组件里照旧写中文，文本一落到虚拟 DOM 就按当前语言换一次；`t()` 的
     * 结果也会经过这里，但英文串不在词典里，等于原样通过。
     */
    function h(type, props, ...children) {
      // 中文界面下 `tr()` 是恒等函数（开头 `lang === "zh"` 直接返回原文），
      // 因此 `translateProps` 必然原样返回 props、`translateChild` 必然原样
      // 返回每个 child——但两者仍会：`Object.keys(props)` 建一个键数组、
      // `props` 有文本属性时建一份副本、`children.map()` 建一个新数组。
      // 一次决策历史渲染是三千多个元素，这些全是纯垃圾。
      //
      // `lang` 是模块级可变状态（切语言会改它），所以这个判断必须**每次调用
      // 现读**，不能在加载时固化。
      if (lang === "zh") {
        return children.length === 0
          ? createElement(type, props)
          : createElement(type, props, ...children);
      }
      return createElement(type, translateProps(props), ...children.map(translateChild));
    }

    /**
     * 订阅语言变化的钩子。
     *
     * 返回值没有用于取值渲染（`tr` 读的是模块级 `lang`），它的**唯一作用是
     * 在宿主切语言时把这个组件重绘一次**。所以调用位置固定在所有
     * `useState` 之后——测试用「useState 第 n 个槽位」注入状态，多插一个
     * 槽位会把后面的槽位全部挪位。
     */
    function useLang() {
      const [value, setValue] = react.useState(lang);
      react.useEffect(() => {
        const notify = () => setValue(lang);
        langListeners.add(notify);
        notify();
        return () => {
          langListeners.delete(notify);
        };
      }, []);
      return value;
    }

    /**
     * 读宿主语言。
     *
     * 宿主的 `locale` 服务（dsh-client-locale）挂着 LocaleFace：
     * `getSnapshot()` 返回冻结的 `{ active, locales, revision }`，
     * active 就是生效中的 locale id（内置只有 `"zh"` 与 `"en"`）。
     * 读不到快照时退回试直接属性——宿主各版本未必都装好了 face。
     */
    function readHostLang(ctx) {
      const locale = ctx && ctx.locale;
      if (!locale) return null;
      const candidates = [];
      try {
        const snapshot = typeof locale.getSnapshot === "function" ? locale.getSnapshot() : null;
        if (snapshot) candidates.push(snapshot.active, snapshot.locale);
      } catch {
        /* 快照不可用：继续试直接属性 */
      }
      candidates.push(locale.active, locale.current, locale.language, locale.locale);
      for (const candidate of candidates) {
        const normalized = normalizeLang(typeof candidate === "function" ? candidate() : candidate);
        if (normalized) return normalized;
      }
      return null;
    }

    /**
     * 跟随宿主语言变化。
     *
     * `ctx.locale.subscribe(fn)` 在**每次快照变化**时回调（切语言与注册词典
     * 都会推进 revision），返回值就是退订函数——正是本函数要 yield 给
     * cordis 的 disposer。备用通道 `ctx.on("locale/change", fn)` 只在切换时
     * 发（词典注册不发），payload 是同一个快照；老宿主没有 subscribe 时靠它。
     *
     * 注意：回调里不用 force——setLang 只在语言真的变了才通知，宿主启动时
     * 注册词典引起的几次快照变化不值得整页重绘。
     *
     * @returns 撤销订阅的函数（没有订阅时是空函数）
     */
    function watchHostLang(ctx) {
      const apply = () => setLang(readHostLang(ctx) ?? browserLang());
      const locale = ctx && ctx.locale;
      if (!locale) return () => {};
      const disposers = [];
      try {
        if (typeof locale.subscribe === "function") {
          const result = locale.subscribe(apply);
          if (typeof result === "function") disposers.push(result);
        }
      } catch {
        /* 不支持 subscribe：继续试事件 */
      }
      try {
        if (typeof ctx.on === "function") {
          const result = ctx.on("locale/change", apply);
          if (typeof result === "function") disposers.push(result);
        }
      } catch {
        /* 不支持事件：到此为止 */
      }
      return () => {
        for (const dispose of disposers) {
          try {
            dispose();
          } catch {
            /* 撤销失败不影响其余订阅 */
          }
        }
      };
    }

    /** 浏览器语言：宿主没给语言时的依据（与宿主的 zh/en 二分口径一致）。 */
    function browserLang() {
      try {
        const list = navigator.languages && navigator.languages.length ? navigator.languages : [navigator.language];
        for (const item of list) {
          const normalized = normalizeLang(item);
          if (normalized) return normalized;
        }
      } catch {
        /* 没有 navigator（Node 里的渲染测试）：按中文 */
      }
      return "zh";
    }

    /* i18n 内部状态：给测试与浏览器控制台留的口。 */
    const i18n = { EN, T, tr, t, setLang, normalizeLang, readHostLang, browserLang, get lang() { return lang; } };
    /* ============================================================
     * 新增行的入场动效（DEC-044；DEC-057 把时长翻倍并加了背景色淡出）
     *
     * 三条约定，缺一条这个动画就是错的：
     *
     * 1. **`@keyframes` 只能落在样式表里**。本面板的样式全是内联对象
     *    （`S.xxx`），内联能写 `animation`，却写不出 `@keyframes`——于是
     *    必须往 `document.head` 注一个 `<style>`。
     * 2. **注不上也不能把行搞没**。用的是 `animation: <name> …`：浏览器里
     *    找不到同名 keyframes 时整条 animation 直接失效，行按平常样子出现。
     *    这是**故意**的失败方向——动画没了只是少了个提示，行不显示是这个
     *    页面的故障。所以既不用 `transition` + 挂载后置位的写法（那种做
     *    法是「先透明再变实」，effect 一没跑成就永久透明），也不用 `opacity`
     *    先置 0。
     * 3. **尊重系统的「减弱动态效果」**。动画只在系统没要求减弱时加；判定
     *    放在这里而不是写进样式表的 `@media`，因为内联样式的优先级高于
     *    样式表——`@media (prefers-reduced-motion)` 盖不住内联的 `animation`。
     * ============================================================ */

    /** keyframes 名；`S.decisionsRowEnter` 的 `animation` 引用它。 */
    const DECISION_ROW_ENTER_KEYFRAMES = "dsh-decision-row-enter";
    /** 注入的那个 `<style>` 的 id：用它做幂等判定。 */
    const DECISION_ROW_ENTER_STYLE_ID = "dsh-decision-row-enter-css";
    /**
     * 入场关键帧（DEC-044；DEC-057 加了背景色淡出）。
     *
     * 新增行起始带一层靛蓝高亮底色，随整段动画逐渐褪到同色相的 alpha=0
     * ——也就是行默认的「无背景色」。颜色只写在关键帧里、不写成行内联
     * `background`：样式表注不上时整条 `animation` 失效，高亮随之消失，
     * 行按默认背景出现，绝不会卡在一层底色上（见上面第 2 条约定）。
     * 收尾用 `rgba(...,0)` 而非 `transparent` 关键字，避免部分引擎把透明
     * 色按 `rgba(0,0,0,0)` 插值、中途透出灰调。
     */
    const DECISION_ROW_ENTER_CSS =
      `@keyframes ${DECISION_ROW_ENTER_KEYFRAMES}{` +
      "from{opacity:0;transform:translateY(-4px);background-color:rgba(99,102,241,.28)}" +
      "to{opacity:1;transform:translateY(0);background-color:rgba(99,102,241,0)}}";

    /**
     * 幂等地把 keyframes 注进 `document.head`。
     *
     * 全程包 try/catch 并返回布尔：没有 `document`（Node 里的渲染测试）、
     * 页面 CSP 挡了 `<style>`、head 还没挂上——任何一种都**不该**冒到渲染
     * 路径上。注不上就是不动画，行照常出现。
     */
    function ensureRowEnterCss() {
      try {
        if (typeof document === "undefined" || typeof document.createElement !== "function") return false;
        const parent = document.head ?? document.body;
        if (!parent) return false;
        if (typeof document.getElementById === "function" && document.getElementById(DECISION_ROW_ENTER_STYLE_ID)) return true;
        const tag = document.createElement("style");
        tag.id = DECISION_ROW_ENTER_STYLE_ID;
        // 与宿主自带的插件样式标签同一个识别口径（`data-plugin-css`），
        // 将来排查「这条样式是谁注的」时能一眼看到包名。
        tag.dataset.plugin = "dsh-decision-engine";
        tag.dataset.pluginCss = DECISION_ROW_ENTER_STYLE_ID;
        tag.textContent = DECISION_ROW_ENTER_CSS;
        parent.appendChild(tag);
        return true;
      } catch {
        return false;
      }
    }

    /** 系统是否要求「减弱动态效果」。读不到就按不减弱（照常动画）。 */
    function prefersReducedMotion() {
      try {
        if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
          return window.matchMedia("(prefers-reduced-motion: reduce)").matches === true;
        }
      } catch {
        /* 读不到就当没要求 */
      }
      return false;
    }

    /**
     * 把 `rgb(r, g, b)` / `rgba(r, g, b, a)` 解析成三个通道；读不懂返回 `null`。
     *
     * 只认**计算后**的颜色格式（样式表算完就是 rgb/rgba），别的一律当
     * 「没探到」：宁可退回浏览器默认，也不拿一个猜出来的深浅去上色。
     * alpha 太低的底（`transparent`、`rgba(0,0,0,0)`）同样返回 `null`——
     * 半透明的底看不出深浅，用它判主题只会判错。
     */
    function parseCssRgb(text) {
      if (typeof text !== "string") return null;
      const match = /^rgba?\(([^)]+)\)$/i.exec(text.trim());
      if (match === null) return null;
      const parts = match[1].split(/[\s,/]+/).filter((part) => part !== "");
      if (parts.length < 3) return null;
      const channels = parts.slice(0, 3).map((part) => Number.parseFloat(part));
      if (channels.some((value) => !Number.isFinite(value))) return null;
      const alpha = parts.length >= 4 ? Number.parseFloat(parts[3]) : 1;
      if (!Number.isFinite(alpha) || alpha < 0.5) return null;
      return channels;
    }

    /**
     * 宿主此刻是深色还是浅色主题：`"dark"` / `"light"`，探不到返回 `null`。
     *
     * 为什么必须真探一次：原生 `<select>` 的**弹层**是浏览器自己画的一层，
     * 它既不继承页面的透明底，也不吃 `color: inherit`——弹层底色只看
     * `color-scheme`（默认浅色 = 白），而选项文字继承的是页面文字色。
     * 深色主题下于是变成**白底白字**：几个选项一个都看不见，只剩一条
     * 蓝色高亮（DEC-091）。
     *
     * 为什么不用 `prefers-color-scheme`：那个只反映操作系统偏好。用户可以在
     * DSH 里单独切主题，两者不一致时它就会答错——而答错的后果正是这次
     * 要修的那个不可读状态。这里改问宿主自己：造一个 0 尺寸的探针挂上
     * 宿主的基色令牌（`--dsw-alias-bg-base`），读它的**计算值**再算亮度。
     *
     * 探不到就返回 `null`（Node 渲染测试没有 `document`、宿主没定义该令牌、
     * 探针被 CSP 拦下）：调用方退回 `color-scheme: light dark`，交回浏览器
     * 按系统偏好判——不比现状更糟，也绝不写死一个颜色。
     */
    function hostColorScheme() {
      try {
        if (typeof document === "undefined" || typeof getComputedStyle !== "function") return null;
        if (typeof document.createElement !== "function") return null;
        const host = document.body ?? document.documentElement;
        if (!host || typeof host.appendChild !== "function") return null;
        const probe = document.createElement("span");
        // 0 尺寸 + 固定定位：不参与布局、不出滚动条、不挡点击。
        probe.style.cssText =
          "position:fixed;left:-9999px;top:0;width:0;height:0;pointer-events:none;background:var(--dsw-alias-bg-base, transparent)";
        host.appendChild(probe);
        let raw = "";
        try {
          raw = getComputedStyle(probe).backgroundColor ?? "";
        } finally {
          // 探针必须收掉：留在 DOM 里会多一个节点（宿主的无障碍树也会看见它）。
          if (typeof probe.remove === "function") probe.remove();
          else if (typeof host.removeChild === "function") host.removeChild(probe);
        }
        const channels = parseCssRgb(raw);
        if (channels === null) return null;
        // 相对亮度的简化算法（WCAG 的 0.2126R + 0.7152G + 0.0722B，按 0–255 归一）。
        // 只需要分「深底 / 浅底」，不必做伽马校正。
        const luminance = (0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2]) / 255;
        return luminance > 0.5 ? "light" : "dark";
      } catch {
        /* 探针失败一律当「没探到」：调用方会走浏览器默认 */
        return null;
      }
    }

    /* ============================================================
     * 配置页的分组折叠（DEC-051）
     *
     * 样式参考 @xbzbing/dsh-git-panel 的插件配置页：分组标题是一行
     * 可点的按钮（chevron 指示开合），正文挂在标题下面；标题左侧有
     * 一个色块图标，色块与正文左侧的竖线用同一个语义色，一眼能看出
     * 「下面这些行属于这一组」。
     *
     * 为什么必须用样式表而不是内联对象：本面板的样式全是内联的
     * （`S.xxx`），内联能写 `display:flex`，却写不出
     * `border-left: 2px solid var(--tone)` 这种**依赖祖先变量**的规则
     * ——tone 定义在 section 元素上，正文是它的后代，内联样式给不了
     * 祖先到后代的关系。样式表里的 `.de-cfg__section-body` 才能用
     * `var(--de-cfg-tone)` 继承到分隔竖线上。
     *
     * 失败方向是安全的：样式表注不上（Node 测试环境 / CSP 挡住）时，
     * 分组照样渲染、照样能展开收起，只是没有那条语义竖线与 hover 底色。
     * ============================================================ */

    // BEGIN CONFIG CONTROLS
    // Editable source embedded in client.js by scripts/build-client.mjs.
    // Preserve native controls and their handlers; associate each field with its row.
    function associateConfigControl(node, labelId, hintId) {
      if (node === null || typeof node !== "object") return node;
      if (Array.isArray(node)) return node.map((child) => associateConfigControl(child, labelId, hintId));
      const props = node.props ?? {};
      const isInput = ["input", "select", "textarea"].includes(node.type);
      const isToggle = node.type === "button" && Object.hasOwn(props, "aria-pressed");
      // 控件自己带了可访问名（aria-label / aria-labelledby，例如勾选列表里每个
      // checkbox 各自的名字）时保留它；否则同一行里的多个控件会共享同一个
      // aria-labelledby —— 读屏器把每个 checkbox 都念成「关键/攻坚任务 · 模型组」，
      // 用户根本分不清自己在勾哪个模型。
      const ownName = Object.hasOwn(props, "aria-label") || Object.hasOwn(props, "aria-labelledby");
      const associated = (isInput || isToggle) && !ownName ? {
        "aria-labelledby": labelId,
        ...(hintId && !Object.hasOwn(props, "aria-describedby") ? { "aria-describedby": hintId } : {}),
      } : {};
      // React elements use props.children; the test renderer retains children separately.
      const rawChildren = props.children ?? node.children;
      const children = rawChildren === undefined ? [] : (Array.isArray(rawChildren) ? rawChildren : [rawChildren]);
      return h(node.type, { ...props, ...associated },
        ...children.map((child) => associateConfigControl(child, labelId, hintId)));
    }

    function configRow(title, hint, control, key, note, beforeHint) {
      const labelId = `de-cfg-field-${key}`;
      const hintId = hint == null ? undefined : `${labelId}-hint`;
      return h("div", { className: "de-cfg__row", "data-field": key, style: S.rowLine, key },
        h("div", { className: "de-cfg__text", style: S.rowText },
          h("div", { id: labelId, className: "de-cfg__label", style: S.rowTitle }, title),
          associateConfigControl(beforeHint, labelId, hintId),
          hintId ? h("div", { id: hintId, className: "de-cfg__hint", style: S.rowHint }, hint) : null,
          note == null ? null : h("div", { className: "de-cfg__note", style: S.rowNote }, note)),
        h("div", { className: "de-cfg__control" }, associateConfigControl(control, labelId, hintId)));
    }

    /**
     * 把一棵配置行子树整体锁上（DEC-103）：递归给每个可交互控件加 `disabled`。
     *
     * 为什么在渲染边界做一次遍历，而不是在每个控件的 props 里各写一遍：
     * 「使用免费模型」锁住的是**一整块**本地配置（provider / 模型 / key / 存储位置 /
     * custom 字段 / 测试端点），这些行散落在两个分片里。逐个手写
     * `disabled: locked || …` 时，以后往这块里加一个新控件就必然漏——漏掉的那个
     * 仍然可点，正是这次要消除的误导。与 `associateConfigControl` 同一套路：
     * 走一遍树，只认控件类型。
     *
     * 为什么不靠 `pointer-events: none`：那只是鼠标层。Tab 键仍会走到输入框，
     * 方向键仍能改 select 的值，读屏器也仍会把它读成可操作控件。禁用必须落在
     * `disabled` 属性上。
     *
     * 只加不免：已有的 `disabled`（例如 busy 中）保持原样；非控件节点原样返回。
     */
    function lockConfigControls(node) {
      if (node === null || node === undefined || node === false) return node;
      if (Array.isArray(node)) return node.map((child) => lockConfigControls(child));
      if (typeof node !== "object") return node;
      const props = node.props ?? {};
      const isControl = ["input", "select", "textarea", "button"].includes(node.type);
      const rawChildren = props.children ?? node.children;
      const children = rawChildren === undefined ? [] : Array.isArray(rawChildren) ? rawChildren : [rawChildren];
      return h(
        node.type,
        isControl ? { ...props, disabled: true } : { ...props },
        ...children.map((child) => lockConfigControls(child)),
      );
    }

    /**
     * 本地手动配置那一整块（DEC-103）：锁上时加一层说明 + 递归禁用 + 灰化。
     *
     * 为什么要有这一层容器，而不是逐个行加锁：
     *
     *   - **视觉上必须是一块**。灰化一个区域和灰化十二个互不相干的行是两种
     *     说法；用户要一眼看出「这十二行现在都不作数」，而不是逐个去试哪个
     *     还能点。
     *   - **说明要跟着这一块走**。只禁用不说话，用户会以为界面坏了；
     *     只有说明没有禁用，则是「说了但不拦」——本插件最忌讳的那一类偏差。
     *
     * 为什么说明是 `role="status"` 而不是纯文本：它是**状态**（因为某个开关，
     * 这一块现在不生效），状态变化时读屏器应该播报，而不是要用户自己扫过去。
     *
     * @param items - 这一块里的配置行（`configRow` 的产物）。
     * @param options - `{ locked }`：`locked === true` 时才禁用与灰化。
     */
    function localConfigBlock(items, options) {
      const locked = options?.locked === true;
      const body = locked ? items.map((item) => lockConfigControls(item)) : items;
      return h(
        "div",
        {
          className: locked ? "de-cfg__local de-cfg__local--locked" : "de-cfg__local",
          "data-locked": locked ? "true" : "false",
          // 容器自己不是控件，`aria-disabled` 只是给读屏/辅助技术的区域级提示；
          // 真正拦住键盘与鼠标的是每个控件上的 `disabled`（见 lockConfigControls）。
          ...(locked ? { "aria-disabled": "true" } : {}),
        },
        locked
          ? h(
              "div",
              {
                className: "de-cfg__local-lock",
                role: "status",
                // 文案说清「为什么不能改」与「怎么改」，缺一句都会变成死路。
                key: "lock",
              },
              t("使用免费模型时，下面的本地配置不生效；关掉上面的开关即可编辑"),
            )
          : null,
        ...body,
      );
    }
    // END CONFIG CONTROLS

    /** 分组折叠样式的 style 标签 id（幂等判定用）。 */
    const CFG_SECTION_STYLE_ID = "dsh-decision-engine-cfg-section-css";
    const CFG_SECTION_CSS = `
/* Configuration surface. Host theme aliases keep light/dark mode in sync.
 * !important only bridges the legacy inline styles; new layout uses classes. */
.de-settings {
  --de-space-1: 8px;
  --de-space-2: 16px;
  --de-space-3: 24px;
  --de-space-4: 32px;
  --de-text: var(--dsw-alias-label-primary, CanvasText);
  --de-muted: var(--dsw-alias-label-secondary, CanvasText);
  --de-border: var(--dsw-alias-border-l2, GrayText);
  --de-surface: var(--dsw-alias-interactive-bg-hover-solid, Canvas);
  --de-accent: var(--dsw-alias-state-business-primary, Highlight);
  --de-radius: 6px;
  --de-transition: 150ms ease;
  container: de-settings / inline-size;
  color: var(--de-text);
  line-height: 1.6;
  padding: var(--de-space-3) !important;
}
/* Embedded in a host surface that already scrolls and already pads (the DSH
 * Settings panel's content column, the plugin page's config section). The
 * container must stop doing both: a second scrollbar inside a scrolling column
 * is never reachable, and a second 24px inset doubles the host's. The class is
 * set from the page when the slot hands it a close action; direct renders
 * keep the self-scrolling form. (No backticks or dollar signs anywhere in this
 * file: the build embeds it into a JS template string.) */
.de-settings.de-settings--embedded { padding: 0 !important; }
.de-settings *, .de-settings *::before, .de-settings *::after { box-sizing: border-box; }
/* Flex/grid children ignore UA [hidden]; keep it effective inside this scope. */
.de-settings [hidden] { display: none !important; }
.de-settings a {
  color: var(--de-muted) !important;
  text-decoration-thickness: 1px;
  text-underline-offset: 4px !important;
}
.de-settings > a { margin-bottom: var(--de-space-2) !important; }
.de-settings a.de-settings__site-link {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
  line-height: 1.4;
}
/* Tab bar: five equal-weight labels on one baseline. The active tab is marked
 * by weight + a full-strength underline, not by a filled chip — a row of five
 * filled blocks reads as five buttons competing for attention, which is exactly
 * what makes a settings page look noisy. */
.de-settings__tabs {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 0 var(--de-space-3) !important;
  margin-bottom: var(--de-space-3) !important;
  border-bottom: 1px solid var(--de-border);
  border-color: var(--de-border) !important;
}
.de-settings__tabs button {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  /* 2px of bottom padding + the 2px underline keeps text off the rule. */
  margin: 0 0 -1px !important;
  padding: 0 0 6px !important;
  border: 0 !important;
  border-bottom: 2px solid transparent !important;
  border-radius: 0 !important;
  background: transparent !important;
  color: var(--de-muted) !important;
  font-size: 13px;
  line-height: 1.5;
  opacity: 1 !important;
  transition: color var(--de-transition), border-color var(--de-transition);
}
.de-settings__tabs button:hover {
  color: var(--de-text) !important;
  border-bottom-color: var(--de-border) !important;
}
.de-settings__tabs button[aria-current="page"] {
  border-bottom-color: var(--de-text) !important;
  color: var(--de-text) !important;
  font-weight: 600 !important;
}
/* Slow-call warning: the icon sits right of the tab title, never wraps away from it. */
.de-settings__tabs .de-tab__label { white-space: nowrap; }
.de-settings__tabs .de-tab__warn {
  display: inline-flex;
  align-items: center;
  color: var(--dsw-alias-state-warn-primary, #d9822b);
  font-size: 12px;
  line-height: 1;
  cursor: help;
}
/* The banner explains that icon, at the very top of the tab's own content. */
.de-settings .de-slow {
  margin-bottom: var(--de-space-2);
  padding: var(--de-space-1) 10px;
  border: 1px solid var(--dsw-alias-state-warn-primary, var(--de-border));
  border-left-width: 2px;
  border-radius: var(--de-radius);
  color: var(--de-text);
  font-size: 12px;
  line-height: 1.6;
}
.de-settings .de-slow__title {
  display: flex;
  align-items: center;
  gap: 6px;
  font-weight: 600;
}
.de-settings .de-slow__icon { color: var(--dsw-alias-state-warn-primary, #d9822b); }
.de-settings .de-slow__text { margin: 4px 0 0; color: var(--de-muted); }
.de-settings .de-cfg { display: flex; flex-direction: column; gap: 0; }
/* A tab's body is the whole section now; the tab bar above is the navigation.
 * Keep the tone line on the left so the four config tabs still read as one system. */
.de-settings .de-cfg__section {
  display: flex; flex-direction: column;
  padding: var(--de-space-1) 0 0 var(--de-space-2);
  border-left: 2px solid var(--de-border);
}
.de-settings .de-cfg__row {
  display: grid !important;
  grid-template-columns: repeat(12, minmax(0, 1fr));
  align-items: start !important; gap: var(--de-space-3) !important;
  padding: var(--de-space-2) 0 !important; border: 0 !important;
}
.de-settings .de-cfg__text { grid-column: span 7; gap: 4px !important; }
.de-settings .de-cfg__label { color: var(--de-text); font-size: 13px !important; line-height: 1.6 !important; }
.de-settings .de-cfg__hint, .de-settings .de-cfg__note {
  color: var(--de-muted); opacity: 1 !important; line-height: 1.6 !important;
}
.de-settings .de-cfg__note { font-size: 12px !important; }
/* Discrete pickers (provider / model): a grid of wireframe buttons under the
 * row title. Selected button gets a filled highlight with inverted text;
 * providers that already have a key carry a trailing badge. Key storage is no
 * longer one of these: two adjacent values of one axis became a single
 * segmented control in DEC-107. */
.de-settings .de-cfg__provider-grid,
.de-settings .de-cfg__model-grid {
  display: grid;
  /* 112px is the narrowest that keeps "Perplexity Decider" and
   * "Google AI Studio Decisions" from wrapping to three lines; below that the
   * grid collapses to fewer, wider columns rather than shredding the labels. */
  grid-template-columns: repeat(auto-fit, minmax(112px, 1fr));
  /* Equal-height rows: one two-line label must not leave its neighbours short,
   * otherwise the picker reads as a ragged pile of boxes. */
  grid-auto-rows: 1fr;
  gap: var(--de-space-1);
  width: 100%;
  margin: var(--de-space-1) 0;
}
.de-settings .de-cfg__provider-grid button,
.de-settings .de-cfg__model-grid button {
  display: flex; align-items: center; justify-content: center;
  /* Column direction + a fixed min-height: a two-line label ("Google AI /
   * Studio Decisions") and a one-line label must still end up the same height,
   * otherwise the row looks ragged. */
  flex-direction: column;
  gap: 1px; min-height: 40px; padding: 6px 10px; margin: 0;
  border: 1px solid var(--de-border) !important; border-radius: var(--de-radius);
  background: transparent !important; color: var(--de-text) !important;
  font: inherit; font-size: 12px; line-height: 1.35; text-align: center;
  overflow-wrap: anywhere;
  transition: background var(--de-transition), border-color var(--de-transition);
}
.de-settings :is(.de-cfg__provider-grid, .de-cfg__model-grid) button:hover {
  background: var(--de-surface) !important;
  border-color: var(--de-text) !important;
}
.de-settings :is(.de-cfg__provider-grid, .de-cfg__model-grid) button[aria-pressed="true"],
.de-settings :is(.de-cfg__provider-grid, .de-cfg__model-grid) button[aria-pressed="true"]:hover {
  background: var(--de-accent) !important;
  color: var(--dsw-alias-state-business-contrast, var(--de-surface, Canvas)) !important;
  border-color: var(--de-accent) !important;
}
/* Provider tiles carry key state as a third visual tier (DEC-106): no key =
 * neutral wireframe (the default above), key configured but not selected =
 * accent wash, selected = filled accent. Without the middle tier the picker
 * only says "selected or not", so users can't see which providers are already
 * usable before clicking through them one by one. The wash is a color-mix so
 * it follows the host accent in both light and dark instead of hard-coding a
 * tint that would look dirty in the other theme. */
.de-settings .de-cfg__provider-grid button[data-key-configured="true"]:not([aria-pressed="true"]) {
  background: color-mix(in srgb, var(--de-accent) 12%, transparent) !important;
  border-color: color-mix(in srgb, var(--de-accent) 45%, var(--de-border)) !important;
}
.de-settings .de-cfg__provider-grid button[data-key-configured="true"]:not([aria-pressed="true"]):hover {
  background: color-mix(in srgb, var(--de-accent) 20%, transparent) !important;
  border-color: color-mix(in srgb, var(--de-accent) 70%, var(--de-border)) !important;
}
/* The "已配置Key" badge is a second line inside the button, so it gets its own
 * smaller size and breathing room instead of running into the provider name. */
.de-settings .de-cfg__provider-grid-key {
  font-size: 10px; line-height: 1.3; opacity: .7; white-space: nowrap;
}
.de-settings .de-cfg__provider-grid button[aria-pressed="true"] .de-cfg__provider-grid-key { opacity: .9; }
/* 分段控件（DEC-085 三态 / DEC-107 密钥保存位置 / DEC-110 人工审核比例 /
 * DEC-142 统一外观与滑动高亮）。
 *
 * 所有分段控件共用同一套 DOM 与外观：容器画唯一外框、2px 内衬与 2px 段缝，
 * 未选中段完全透明（不再被 .de-cfg__control 的通用规则铺上灰底），选中高亮
 * 统一走 --de-accent。高亮块是单个绝对定位的 .de-cfg__seg-thumb：位置由容器
 * 变量 --de-seg-index / --de-seg-count 决定，切换 aria-pressed 时只改变量，
 * transform 过渡把高亮从旧段滑到新段，而不是瞬间换底或按模式改色。
 *
 * 没有滑块的旧/外部分段回退到 [aria-pressed="true"] 的 --de-accent 底色；
 * 带 data-seg-sliding="true" 的控件把段自身底色清空，由滑块承担高亮。
 *
 * 选中态必须走 aria-pressed：通用规则
 * button:not([aria-pressed]) { background: transparent !important }
 * 会吃掉任何没带该属性的按钮的内联背景（DEC-085）。
 * 令牌挂在控件自身，配置页与决策历史页（不在 .de-settings 外壳里）都能拿到。 */
.de-cfg__seg {
  --de-text: var(--dsw-alias-label-primary, CanvasText);
  --de-muted: var(--dsw-alias-label-secondary, CanvasText);
  --de-border: var(--dsw-alias-border-l2, GrayText);
  --de-surface: var(--dsw-alias-interactive-bg-hover-solid, Canvas);
  --de-accent: var(--dsw-alias-state-business-primary, Highlight);
  --de-transition: 150ms ease;
  --de-space-1: 8px;
  --de-seg-index: 0;
  --de-seg-count: 1;
  position: relative; isolation: isolate;
  display: inline-grid; grid-auto-flow: column; grid-auto-columns: 1fr;
  align-items: stretch; flex-shrink: 0;
  gap: 2px; padding: 2px;
  border: 1px solid var(--de-border); border-radius: 7px;
  background: transparent;
}
/* 单个滑动高亮块：宽为去掉 2px 内衬与段缝后的一列，位移一列 + 2px 段缝。 */
.de-cfg__seg-thumb {
  position: absolute; z-index: 0; top: 2px; bottom: 2px; left: 2px;
  width: calc((100% - 4px - 2px * (var(--de-seg-count) - 1)) / var(--de-seg-count));
  border-radius: 5px;
  background: var(--de-accent);
  transform: translateX(calc(var(--de-seg-index) * (100% + 2px)));
  transition: transform 220ms cubic-bezier(.2, .8, .2, 1);
  pointer-events: none;
}
.de-cfg__seg-item {
  position: relative; z-index: 1;
  display: flex; align-items: center; justify-content: center;
  min-width: 0;
  padding: 3px 8px;
  border: 1px solid transparent; border-radius: 5px;
  background: transparent; color: var(--de-muted);
  font: inherit; font-size: 11px; line-height: 1.3;
  /* DEC-144：标签超过段宽时换行（多行居中），不再 nowrap 撑破轨道或裁切。 */
  white-space: normal; overflow-wrap: anywhere; text-align: center;
  min-height: 26px; cursor: pointer;
  transition: color var(--de-transition);
}
.de-cfg__seg-item:hover { background: transparent; color: var(--de-text); }
.de-cfg__seg-item[aria-pressed="true"] {
  color: var(--dsw-alias-state-business-contrast, var(--de-surface, Canvas)) !important;
  border-color: transparent !important;
  background: var(--de-accent) !important;
}
.de-cfg__seg[data-seg-sliding="true"] .de-cfg__seg-item[aria-pressed="true"] {
  background: transparent !important;
}
.de-cfg__seg-item:disabled { opacity: .5; cursor: not-allowed; }
/* 块级修饰：横向占满正文列。密钥保存位置（DEC-107）两档、
 * 人工审核比例（DEC-110）四档都是一条轴上的多个取值，用同一种外形。 */
.de-cfg__seg--block {
  display: grid; width: 100%;
  margin: var(--de-space-1) 0;
}
.de-cfg__seg--block .de-cfg__seg-item {
  min-width: 0;
  min-height: 30px; padding: 4px 10px;
  font-size: 12px;
  line-height: 1.35;
}
@media (prefers-reduced-motion: reduce) {
  .de-cfg__seg-thumb { transition: none; }
  .de-cfg__seg-item { transition: none; }
}
.de-settings .de-cfg__control {
  grid-column: span 5; display: flex; align-items: center;
  justify-content: flex-end; min-width: 0; gap: var(--de-space-1);
}
.de-settings .de-cfg__control > * { min-width: 0 !important; max-width: 100%; }
.de-settings input:not([type="range"]), .de-settings select, .de-settings textarea {
  min-width: 0 !important; width: 100%; max-width: 100%;
  min-height: 36px; padding: var(--de-space-1) 10px !important;
  border: 1px solid var(--de-border) !important; border-radius: var(--de-radius) !important;
  background: transparent !important; color: var(--de-text) !important;
  font-family: inherit !important; font-size: 12px !important;
}
.de-settings input[type="password"], .de-settings input[type="url"] {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace !important;
}
/* 原生 <select> 的弹层配色（DEC-091）。
 *
 * 弹层由浏览器单独绘制：它不继承页面的透明背景，也不吃 color: inherit。
 * 上面那条规则只设了收起态的透明底 + 继承文字色，收起态贴合宿主主题、
 * 看起来完全正常——这正是 bug 藏得深的原因。但弹层里没有底色，文字又是
 * 继承来的主文本色，深色主题下就是**白底白字**，只剩浏览器自己上色的
 * 高亮行可见。
 *
 * 两半必须同时存在：
 * 1. option 自带不透明底色与主文本色。fallback 用 Canvas / CanvasText 这
 *    一对系统色——浏览器保证它们互相有对比度，令牌改名或缺失时最坏是
 *    「不贴合主题」，而不是「看不见」。只写 var() 不给 fallback 会退化成
 *    这次的 bug 形态。
 * 2. color-scheme 跟着宿主主题走：弹层的外框、圆角边缘与滚动条按它绘制，
 *    只补选项颜色会得到「深色行 + 白色外框」的半吊子效果。变量由渲染时
 *    写进 .de-settings 根节点（见 hostColorScheme）；探不到就退回
 *    light dark，交回浏览器按系统偏好判。 */
.de-settings select { color-scheme: var(--de-select-scheme, light dark); }
.de-settings select option {
  background-color: var(--dsw-alias-bg-layer-2, Canvas);
  color: var(--dsw-alias-label-primary, CanvasText);
}
.de-settings input[aria-invalid="true"] { border-color: var(--dsw-alias-state-error-primary, Mark) !important; }
.de-settings button { cursor: pointer; transition: color var(--de-transition), background-color var(--de-transition); }
.de-settings button:not([aria-pressed]):not(.de-settings__tabs button) {
  min-height: 32px; border-color: var(--de-border) !important;
  background: transparent !important; color: var(--de-text) !important;
}
.de-settings button:not([aria-pressed]):hover { background: var(--de-surface) !important; }
.de-settings button:disabled { opacity: .5; cursor: not-allowed; }
.de-settings :is(button, input, select, textarea, a):focus-visible {
  outline: 2px solid var(--de-accent); outline-offset: 3px;
}
.de-settings .de-cfg__control button[aria-pressed]:not(.de-cfg__seg-item) { background: var(--de-border) !important; }
.de-settings .de-cfg__control button[aria-pressed="true"]:not(.de-cfg__seg-item) { background: var(--de-accent) !important; }
/* 任务档位模型名（DEC-122 / DEC-123）：选中与未选只靠文字颜色区分，不要背景色块。
 * 专用类必须排在上一组通用 aria-pressed 规则之后（同优先级后者生效），否则
 * .de-cfg__control 的通用规则会给选中项铺上 --de-accent 背景、未选项铺上边框色背景。 */
.de-settings .de-cfg__control button.de-task-tier__model[aria-pressed],
.de-settings .de-cfg__control button.de-task-tier__model[aria-pressed="true"],
.de-settings .de-cfg__control button.de-task-tier__model:hover {
  background: transparent !important;
  border-color: transparent !important;
  box-shadow: none !important;
}
/* 人工审核比例（DEC-110）已与密钥保存位置统一为 .de-cfg__seg--block
 * 分段控件：四档共一条外框与 2px 内衬，选中段反色。旧的 .de-tolerance__*
 * 那套「分隔线 + 首末段贴合圆角」规则整体删除，避免两套外形并存。
 * .de-tolerance 只留作外层容器（标题、脚注、说明的排布），不再定义令牌。 */
.de-tolerance { display: block; }
.de-settings .de-cfg__footer {
  border-top: 1px solid var(--de-border); padding-top: var(--de-space-2);
  margin-top: var(--de-space-2);
}
.de-settings .de-cfg__actions { margin: 0 !important; flex-wrap: wrap; }
.de-settings .de-cfg__footer > div:not(.de-cfg__actions) {
  color: var(--de-muted); opacity: 1 !important; overflow-wrap: anywhere; word-break: normal !important;
}
/* Statistics surface (DEC-085). Same shell, same tokens and same section rhythm
 * as the configuration rows above: sections separated by one hairline, no card
 * boxes, hierarchy carried by type size, weight and whitespace. Every colour
 * comes from a host semantic alias so light/dark stay in sync. */
.de-settings .de-stats { display: flex; flex-direction: column; gap: 0; }
.de-settings .de-stats__section { display: flex; flex-direction: column; padding: var(--de-space-3) 0; }
.de-settings .de-stats__section:first-child { padding-top: 0; }
.de-settings .de-stats__section + .de-stats__section { border-top: 1px solid var(--de-border); }
.de-settings .de-stats__head {
  display: flex; align-items: baseline; justify-content: space-between;
  gap: var(--de-space-2); margin: 0;
}
.de-settings .de-stats__title {
  margin: 0; font-size: 15px; font-weight: 600; line-height: 1.5; color: var(--de-text);
}
.de-settings .de-stats__sub, .de-settings .de-stats__hint, .de-settings .de-stats__meta {
  margin: var(--de-space-1) 0 0; color: var(--de-muted); font-size: 12px; line-height: 1.6;
}
.de-settings .de-stats__hint { font-size: 11px; }
.de-settings .de-stats__meta { font-size: 10px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
.de-settings .de-stats__range { display: flex; flex-wrap: wrap; align-items: center; gap: var(--de-space-1); margin-top: var(--de-space-1); }
/* Discrete range presets: wireframe buttons, same language as the provider /
 * model pickers on the configuration tab (DEC-082 / DEC-084). */
.de-settings .de-stats__presets {
  display: grid; grid-template-columns: repeat(auto-fit, minmax(88px, 1fr));
  gap: var(--de-space-1); margin: var(--de-space-1) 0 0; width: 100%;
}
.de-settings .de-stats__presets button {
  display: flex; align-items: center; justify-content: center;
  min-height: 34px; padding: 4px 8px; margin: 0;
  border: 1px solid var(--de-border) !important; border-radius: var(--de-radius);
  background: transparent !important; color: var(--de-text) !important;
  font: inherit; font-size: 12px; line-height: 1.3;
}
.de-settings .de-stats__presets button:hover { background: var(--de-surface) !important; }
.de-settings .de-stats__presets button[aria-pressed="true"],
.de-settings .de-stats__presets button[aria-pressed="true"]:hover {
  background: var(--de-accent) !important;
  color: var(--dsw-alias-state-business-contrast, var(--de-surface, Canvas)) !important;
  border-color: var(--de-accent) !important;
}
/* Metric chips: one value per cell, label above, tabular figures below. */
.de-settings .de-stats__metrics {
  display: grid; grid-template-columns: repeat(auto-fit, minmax(128px, 1fr));
  gap: var(--de-space-1); margin-top: var(--de-space-2);
}
.de-settings .de-stats__metric {
  padding: var(--de-space-1) 10px;
  border: 1px solid var(--de-border); border-radius: var(--de-radius);
}
.de-settings .de-stats__metric-label { color: var(--de-muted); font-size: 11px; line-height: 1.6; }
.de-settings .de-stats__metric-value {
  font-size: 14px; line-height: 1.5; color: var(--de-text);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-variant-numeric: tabular-nums; white-space: nowrap;
}
.de-settings .de-stats__metric-value--saved,
.de-settings .de-stats__metric-value--allow { color: var(--dsw-alias-label-success, var(--de-text)); }
.de-settings .de-stats__metric-value--ask { color: var(--dsw-alias-label-warning, var(--de-text)); }
.de-settings .de-stats__metric-value--reject { color: var(--dsw-alias-label-error, var(--de-text)); }
/* Tables: hairline separators only, numbers right-aligned and monospaced. */
.de-settings .de-stats__table-wrap { margin-top: var(--de-space-2); overflow-x: auto; }
.de-settings .de-stats__table { width: 100%; border-collapse: collapse; font-size: 12px; }
.de-settings .de-stats__th {
  padding: var(--de-space-1) 6px; border-bottom: 1px solid var(--de-border);
  color: var(--de-muted); font-weight: 500; font-size: 11px;
  text-align: right; white-space: nowrap; cursor: pointer; user-select: none;
}
.de-settings .de-stats__th:hover, .de-settings .de-stats__th--active { color: var(--de-text); }
.de-settings .de-stats__th--name { text-align: left; }
.de-settings .de-stats__td {
  padding: 6px; border-bottom: 1px solid var(--de-border);
  text-align: right; white-space: nowrap;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-variant-numeric: tabular-nums;
}
.de-settings .de-stats__td--name { text-align: left; }
.de-settings .de-stats__td--sub { color: var(--de-muted); font-size: 10px; }
.de-settings .de-stats__td--saved { color: var(--dsw-alias-label-success, var(--de-text)); }
/* Notices: one neutral line block for caveats, one warning tone, one error tone. */
.de-settings .de-stats__notice {
  margin-top: var(--de-space-2); padding: var(--de-space-1) 10px;
  border: 1px solid var(--de-border); border-left-width: 2px; border-radius: var(--de-radius);
  color: var(--de-muted); font-size: 12px; line-height: 1.6;
}
.de-settings .de-stats__notice--warn { border-color: var(--dsw-alias-state-warn-primary, var(--de-border)); }
.de-settings .de-stats__notice--error { border-color: var(--dsw-alias-state-error-primary, var(--de-border)); color: var(--dsw-alias-label-error, var(--de-text)); }
.de-settings .de-stats__notice pre { margin: var(--de-space-1) 0 0; font-size: 10px; line-height: 1.5; max-height: 220px; overflow: auto; white-space: pre-wrap; word-break: break-all; }
/* Chart slots keep the same spacing rhythm as every other block. */
.de-settings .de-stats__chart {
  margin-top: var(--de-space-2); padding-top: var(--de-space-1);
  border-top: 1px dashed var(--de-border);
}
.de-settings .de-stats__chart-label {
  display: flex; align-items: baseline; justify-content: space-between; gap: var(--de-space-1);
  color: var(--de-muted); font-size: 11px; line-height: 1.6;
}
.de-settings .de-stats__charts { display: flex; flex-direction: column; gap: var(--de-space-1); margin-top: var(--de-space-1); }
/* 区块内的二级标题（例如「横向对比」里的节省量小节）。 */
.de-settings .de-stats__subtitle {
  margin: var(--de-space-2) 0 0; font-size: 13px; font-weight: 600; color: var(--de-text);
}
/* 页头右侧的重查按钮：与配置页的次级按钮同一形状，靠右不抢标题。 */
.de-settings .de-stats__reload { flex: none; margin-left: auto; }
/* 渲染失败时的信息区：消息本身可换行，堆栈折叠起来。 */
.de-settings .de-stats__message { white-space: pre-wrap; word-break: break-word; font-size: 12px; }
.de-settings .de-stats__details { margin-top: var(--de-space-1); }
.de-settings .de-stats__details summary { color: var(--de-muted); font-size: 11px; cursor: pointer; }
@container (max-width: 560px) {
  .de-settings .de-cfg__row { grid-template-columns: repeat(4, minmax(0, 1fr)); gap: var(--de-space-1) !important; }
  .de-settings .de-cfg__text, .de-settings .de-cfg__control { grid-column: 1 / -1; }
  .de-settings .de-cfg__control { justify-content: flex-start; }
  .de-settings .de-cfg__control > div { flex-wrap: wrap; }
  .de-settings .de-cfg__control input, .de-settings .de-cfg__control select { flex: 1; }
}
/* 危险权限申请的风险提示对话框（DEC-089）。
 *
 * 形状克制：一层压暗的遮罩 + 一张竖排卡片，标题、正文、两个按钮，没有任何
 * 装饰。这里的目的是被读，不是被赞。取消按钮在前（左边），默认动作是「不开」；
 * 确认按钮用宿主的错误语义色，因为它是这张卡里唯一不可逆的那一个选择。 */
.de-settings .de-danger {
  position: fixed; inset: 0; z-index: 60;
  display: grid; place-items: center;
  padding: var(--de-space-2);
  background: rgba(0, 0, 0, .45);
}
.de-settings .de-danger__card {
  width: min(560px, 100%); max-height: 80vh; overflow-y: auto;
  display: flex; flex-direction: column; gap: var(--de-space-2);
  padding: var(--de-space-3);
  background: var(--dsw-alias-bg-elevated, Canvas);
  border: 1px solid var(--de-border); border-radius: var(--de-radius);
  box-shadow: 0 12px 32px rgba(0, 0, 0, .28);
}
.de-settings .de-danger__title { font-size: 15px; font-weight: 600; line-height: 1.4; }
.de-settings .de-danger__body { display: flex; flex-direction: column; gap: var(--de-space-1); }
.de-settings .de-danger__para { margin: 0; font-size: 13px; line-height: 1.7; color: var(--de-muted); }
.de-settings .de-danger__para--warn {
  color: var(--dsw-alias-label-error, var(--de-text));
  font-weight: 500;
}
.de-settings .de-danger__actions { display: flex; justify-content: flex-end; gap: var(--de-space-1); flex-wrap: wrap; }
.de-settings .de-danger__btn {
  font: inherit; font-size: 12px; line-height: 1;
  padding: 9px 14px; border-radius: var(--de-radius);
  border: 1px solid var(--de-border) !important;
  background: transparent !important; color: var(--de-text) !important;
  cursor: pointer; transition: background var(--de-transition);
}
.de-settings .de-danger__btn:hover:not(:disabled) { background: var(--de-surface) !important; }
.de-settings .de-danger__btn--go {
  border-color: var(--dsw-alias-state-error-primary, Mark) !important;
  color: var(--dsw-alias-label-error, Mark) !important;
}
.de-settings .de-danger__btn:disabled { opacity: .55; cursor: default; }

@media (prefers-reduced-motion: reduce) {
  .de-settings *, .de-settings *::before, .de-settings *::after { transition: none !important; animation: none !important; }
}

/* 本地手动配置整块（DEC-103）
 *
 * 打开「使用免费模型」且下发值生效时，这一整块不参与任何请求：真正打的是
 * 服务端下发的那条通道。灰化 + 禁用同时在，是为了让「现在到底在用谁」
 * 只有一个答案：
 *   - pointer-events: none 只挡鼠标，键盘 Tab 仍会走进去、读屏器仍会把它
 *     读成可操作控件——所以交互拦截在渲染时给的是 disabled（见
 *     lockConfigControls），这里只是让「不可用」在视觉上成立；
 *   - 说明行**不**灰化（下方 :not() 排除），它是那一块里唯一需要被读的
 *     东西，跟灰字一起沉下去就等于没写。
 *
 * 用 grayscale(1) 而不是调透明度硬压：本面板的配色全部来自宿主语义令牌，
 * 灰度化能把「已选中/未选中」的色相差异一起收掉，而 opacity 单独用时
 * 选中态仍是彩色的，看起来像还能点。 */
.de-settings .de-cfg__local {
  display: flex; flex-direction: column;
  border-radius: var(--de-radius);
}
.de-settings .de-cfg__local--locked {
  pointer-events: none;
  cursor: default;
}
.de-settings .de-cfg__local--locked > *:not(.de-cfg__local-lock) {
  opacity: .45;
  filter: grayscale(1);
}
/* 锁定说明：贴在块首、带着左侧强调线，读起来是「这一块的注脚」而不是
 * 另一行正文。父级的 pointer-events 被关掉后要单独放回来：那句话是块里
 * 唯一还需要被读的东西，连文本都选不了就等于不让核实。 */
.de-settings .de-cfg__local--locked .de-cfg__local-lock { pointer-events: auto; }
.de-settings .de-cfg__local-lock {
  margin: 0 0 var(--de-space-1);
  padding: var(--de-space-1) var(--de-space-2);
  border-left: 2px solid var(--de-accent);
  border-radius: 0 var(--de-radius) var(--de-radius) 0;
  background: var(--de-surface);
  color: var(--de-muted);
  font-size: 12px; line-height: 1.6;
}

/* 任务档位 tab（DEC-130）：把「判定设置」与「三档模型卡片」分成两个层次。
 * 只使用宿主语义令牌，明暗主题自动跟随；边框/间距/圆角都集中在这里，
 * 分片自身只描述结构，避免内联样式与主题漂移。 */
.de-settings .de-task-tier__settings {
  display: flex;
  flex-direction: column;
  gap: var(--de-space-1);
  margin-bottom: var(--de-space-3);
  padding: var(--de-space-2);
  border: 1px solid var(--de-border);
  border-radius: var(--de-radius);
}
.de-settings .de-task-tier__settings-title {
  color: var(--de-text);
  font-size: 13px;
  font-weight: 600;
  line-height: 1.5;
  margin-bottom: var(--de-space-1);
}
/* 三档模型组由 segmented control 切页（DEC-142）：不再三列平铺；三段复用
 * .de-cfg__seg--block 的等宽外形，只收窄上下留白。非当前页常驻但带 hidden，
 * 卡片自身 display:flex 会盖过浏览器默认的 [hidden] 隐藏，必须显式 display:none。 */
.de-settings .de-task-tier__seg {
  margin: 0 0 var(--de-space-2);
}
.de-settings .de-task-tier__pages {
  display: flex;
  flex-direction: column;
  gap: var(--de-space-2);
}
.de-settings .de-task-tier__card {
  display: flex;
  flex-direction: column;
  min-width: 0;
  padding: var(--de-space-2);
  border: 1px solid var(--de-border);
  border-radius: var(--de-radius);
}
.de-settings .de-task-tier__card[hidden] {
  display: none;
}
.de-settings .de-task-tier__card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--de-space-1);
  margin-bottom: 6px;
}
.de-settings .de-task-tier__card-title {
  color: var(--de-text);
  font-size: 13px;
  font-weight: 600;
  line-height: 1.5;
}
/* 档位策略徽标的视觉由下方的 .de-pill 规则统一接管（DEC-138）。 */
.de-settings .de-task-tier__effort-badge { flex: none; }
.de-settings .de-task-tier__card-hint {
  margin: 0 0 var(--de-space-1);
  color: var(--de-muted);
  font-size: 12px;
  line-height: 1.6;
}
.de-settings .de-task-tier__models {
  display: flex;
  flex-direction: column;
  gap: var(--de-space-1);
}
.de-settings .de-task-tier__provider {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.de-settings .de-task-tier__provider-name {
  color: var(--de-muted);
  font-size: 11px;
  line-height: 1.6;
  opacity: .7;
}
/* 模型名按钮（DEC-122/123）：选中与未选只用文字颜色；外框、背景、内边距在此统一。 */
.de-settings button.de-task-tier__model {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 6px;
  width: 100%;
  margin: 0;
  padding: 4px 6px;
  border: 1px solid transparent;
  border-radius: 5px;
  background: transparent;
  font-size: 12px;
  line-height: 1.5;
  text-align: left;
  min-height: 0;
}
.de-settings button.de-task-tier__model:hover:not(:disabled) {
  background: var(--de-surface);
}
.de-settings button.de-task-tier__model[aria-pressed="true"] {
  color: var(--de-accent);
}
.de-settings button.de-task-tier__model[aria-pressed="false"] {
  color: var(--de-muted);
}
.de-settings .de-task-tier__model-name { font-weight: 500; }
.de-settings .de-task-tier__model-id { opacity: .5; font-size: 11px; }
.de-settings .de-task-tier__model-effort { display: inline-flex; align-items: center; gap: 4px; }
/* 未选中模型的胶囊稍淡，保持「已选 / 未选」的层级（选中态由文字色承担）。 */
.de-settings button.de-task-tier__model[aria-pressed="false"] .de-pill { opacity: .78; }
.de-settings .de-task-tier__tag,
.de-settings .de-task-tier__warning {
  color: var(--de-muted);
  font-size: 11px;
  line-height: 1.5;
}
.de-settings .de-task-tier__warning,
.de-settings .de-task-tier__empty {
  color: var(--dsw-alias-state-warn-primary, #d9822b);
  font-size: 11px;
  line-height: 1.6;
}
.de-settings .de-task-tier__tag--warn { color: var(--dsw-alias-state-warn-primary, #d9822b); }
.de-settings .de-task-tier__count {
  color: var(--de-muted);
  font-size: 11px;
  opacity: .7;
}
.de-settings .de-task-tier__footnote {
  color: var(--de-muted);
  font-size: 11px;
  line-height: 1.6;
  margin-top: var(--de-space-2);
}
/* 胶囊标签（DEC-138）：思考强度、状态、档位策略、不可用路由统一用带语义色的
 * 胶囊呈现，不再把元信息混在正文里当纯文本。
 * 颜色由 --de-pill-accent 驱动；支持 color-mix 时铺一层同色淡底与描边，
 * 不支持时退回中性表面色；深浅主题都跟随宿主令牌。 */
.de-settings .de-pill {
  --de-pill-accent: var(--de-muted);
  display: inline-flex;
  align-items: center;
  max-width: 100%;
  padding: 0 7px;
  border: 1px solid var(--de-border);
  border-radius: 999px;
  background: var(--de-surface);
  color: var(--de-pill-accent);
  font-size: 10.5px;
  font-weight: 500;
  line-height: 1.65;
  letter-spacing: .01em;
  white-space: nowrap;
  vertical-align: baseline;
}
@supports (background: color-mix(in srgb, Canvas 10%, transparent)) {
  .de-settings .de-pill {
    border-color: color-mix(in srgb, var(--de-pill-accent) 30%, transparent);
    background: color-mix(in srgb, var(--de-pill-accent) 12%, transparent);
  }
}
.de-settings .de-pill--neutral { --de-pill-accent: var(--de-muted); }
.de-settings .de-pill--info { --de-pill-accent: var(--dsw-alias-state-business-primary, #2563eb); }
.de-settings .de-pill--success { --de-pill-accent: var(--dsw-alias-state-success-primary, #0e7a5f); }
.de-settings .de-pill--warn { --de-pill-accent: var(--dsw-alias-state-warn-primary, #d9822b); }
.de-settings .de-pill--danger { --de-pill-accent: var(--dsw-alias-state-error-primary, #dc2626); }
/* 思考强度色阶：越强越紫——off 灰绿 → low 绿 → medium 青 → high 蓝 → max 紫。
 * 没有宿主令牌的固定色相先写纯色兜底，支持 color-mix 时再与正文色混合：
 * 浅色主题混一点深、深色主题混一点浅，两套主题下小字号都保持足够对比度。
 * default 是「跟随默认」而非某一档强度，用虚线描边的中性胶囊区分。 */
.de-settings .de-pill--violet { --de-pill-hue: #8b5cf6; --de-pill-accent: var(--de-pill-hue); }
.de-settings .de-pill--effort[data-effort="off"] { --de-pill-accent: var(--de-muted); }
.de-settings .de-pill--effort[data-effort="minimal"] { --de-pill-hue: #64748b; --de-pill-accent: var(--de-pill-hue); }
.de-settings .de-pill--effort[data-effort="low"] { --de-pill-accent: var(--dsw-alias-state-success-primary, #0e7a5f); }
.de-settings .de-pill--effort[data-effort="medium"] { --de-pill-hue: #0d9488; --de-pill-accent: var(--de-pill-hue); }
.de-settings .de-pill--effort[data-effort="high"] { --de-pill-hue: #2563eb; --de-pill-accent: var(--de-pill-hue); }
.de-settings .de-pill--effort[data-effort="max"] { --de-pill-hue: #7c3aed; --de-pill-accent: var(--de-pill-hue); }
.de-settings .de-pill--effort[data-effort="default"] { --de-pill-accent: var(--de-muted); }
@supports (color: color-mix(in srgb, Canvas 50%, black)) {
  .de-settings .de-pill--violet,
  .de-settings .de-pill--effort[data-effort="minimal"],
  .de-settings .de-pill--effort[data-effort="medium"],
  .de-settings .de-pill--effort[data-effort="high"],
  .de-settings .de-pill--effort[data-effort="max"] {
    --de-pill-accent: color-mix(in srgb, var(--de-pill-hue) 68%, var(--de-text));
  }
}
.de-settings .de-pill--default { border-style: dashed; }
.de-settings .de-task-tier__warning--pills {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 6px;
}

/* 跨档冷却区块（DEC-130）：放在三档页面之后，只出现一次，避免重复。 */
.de-settings [data-cooldown-block="true"] {
  margin-top: var(--de-space-2);
  padding: var(--de-space-2);
  border: 1px solid var(--de-border);
  border-left-width: 2px;
  border-left-color: var(--dsw-alias-state-warn-primary, #d9822b);
  border-radius: var(--de-radius);
}
`;

    /**
     * 幂等地把分组折叠样式注进 `document.head`。
     *
     * 与 `ensureRowEnterCss` 同一套路：注不上就**不注**（不抛错），
     * 分组照样渲染——只是少了竖线与 hover 底色，不影响功能。
     */
    function ensureCfgSectionCss() {
      try {
        if (typeof document === "undefined" || typeof document.createElement !== "function") return false;
        const parent = document.head ?? document.body;
        if (!parent) return false;
        // 已有同 id 的 <style> 时不能直接 return：插件热重载换掉了 JS bundle，
        // 但页面里旧的样式标签还在，只按 id 判重会让旧 CSS 永远不更新
        // （DEC-125：DEC-123 的模型名透明背景覆盖规则因此不生效）。
        // 这里就地刷新内容；内容相同则不动，保持幂等。
        if (typeof document.getElementById === "function") {
          const existing = document.getElementById(CFG_SECTION_STYLE_ID);
          if (existing !== null && existing !== undefined) {
            if (existing.textContent !== CFG_SECTION_CSS) existing.textContent = CFG_SECTION_CSS;
            return true;
          }
        }
        const tag = document.createElement("style");
        tag.id = CFG_SECTION_STYLE_ID;
        tag.dataset.plugin = "dsh-decision-engine";
        tag.dataset.pluginCss = CFG_SECTION_STYLE_ID;
        tag.textContent = CFG_SECTION_CSS;
        parent.appendChild(tag);
        return true;
      } catch {
        return false;
      }
    }

    /* ============================================================
     * 统计页图表（microcharts）——按需加载 + 降级
     *
     * 统计页原来全是表格。表格能回答「谁多谁少」，却很难一眼看出
     * 「构成是不是偏了」「走势有没有掉下去」——那两类问题本来就要看形状，
     * 而形状正是图表擅长、而数字不擅长的事。所以这一版给统计页补上图型，
     * **表格保留**（精确核对仍然要靠数字）。
     *
     * 三条硬约束决定了这里的实现形态：
     *
     * 1. **不能进首屏 bundle**。microcharts 是第三方库，只有统计页用得上；
     *    内联进 client.js 等于让每个打开设置页的人都为它付体积。因此走
     *    宿主的包内分块机制（`require.async("./client.charts.js")`），
     *    切到统计页才下载，下载完就缓存。
     *
     * 2. **加载失败不能让统计页坏掉**。分块可能因为宿主版本、缓存、
     *    网络任何一环失败。此时统计页必须**照常显示表格**——图表是增强，
     *    不是前提。`charts === null` 就是那条降级路径，不报错、不空白。
     *
     * 3. **测试环境没有分块加载器**。渲染测试里 `require` 只有 react，
     *    `require.async` 不存在。那时同样走降级（只渲染表格），
     *    于是「有没有图表」不会影响既有断言的稳定性。
     * ============================================================ */

    /**
     * 图表分块的加载状态。
     *
     * 三种状态，语义各不相同：
     *   `idle`    还没试过（首帧就是它）
     *   `loading` 正在下载
     *   `ready`   拿到了，`charts` 有值
     *   `failed`  试过了但失败——**不再重试**，避免每帧都发一次请求
     *
     * 为什么用模块级变量而不是 useState：图表是统计页的附属资源，
     * 加载完成后所有渲染都要立刻看到它。放在状态里会多一层协调
     * （加载完还要触发重渲染），而模块级 + 订阅回调已经够用，也不必
     * 让配置页的渲染路径为它承担一次多余的 re-render。
     */
    let chartsState = "idle";
    /** 加载完成后的图表模块（`{ Sparkline, SegmentedBar, ... }`）。 */
    let chartsModule = null;
    /** 等待图表就绪的订阅者（统计页挂载时注册）。 */
    const chartsWaiters = new Set();

    /**
     * 把图表样式注进 `document.head`（幂等）。
     *
     * 与 `ensureCfgSectionCss` 同一套路：注不上就不注，图表照样渲染，
     * 只是少了配色与描边（SVG 会退回成光秃秃的默认黑）。
     * 样式内容随分块一起下发（分块导出的 `styles` 字段），由
     * `scripts/build-microcharts.mjs` 从库里拷来并接上 DSH 主题变量。
     */
    const CHARTS_STYLE_ID = "dsh-decision-engine-microcharts-css";
    function ensureChartsCss(source) {
      try {
        if (typeof source !== "string" || source.length === 0) return false;
        if (typeof document === "undefined" || typeof document.createElement !== "function") return false;
        const parent = document.head ?? document.body;
        if (!parent) return false;
        if (typeof document.getElementById === "function" && document.getElementById(CHARTS_STYLE_ID)) return true;
        const tag = document.createElement("style");
        tag.id = CHARTS_STYLE_ID;
        tag.dataset.plugin = "dsh-decision-engine";
        tag.dataset.pluginCss = CHARTS_STYLE_ID;
        tag.textContent = source;
        parent.appendChild(tag);
        return true;
      } catch {
        return false;
      }
    }

    /** 通知所有等待者：图表状态变了（就绪或失败都算）。 */
    function notifyChartsWaiters() {
      for (const waiter of [...chartsWaiters]) {
        try {
          waiter(chartsModule);
        } catch {
          /* 单个订阅者出错不该影响其它订阅者 */
        }
      }
    }

    /**
     * 确保图表分块已加载（幂等，失败后不再重试）。
     *
     * `require` 由宿主在 factory 里给我们，`require.async` 是它提供的
     * 异步分块入口（宿主只认 `./client.<name>.js` 这种相对说明符）。
     * 拿不到 `require.async`（测试环境 / 老宿主）时直接进 `failed`，
     * 统计页退回只显示表格。
     *
     * @param req - factory 收到的 `require`。
     * @returns 图表模块或 null。
     */
    async function loadCharts(req) {
      if (chartsState === "ready") return chartsModule;
      if (chartsState === "failed" || chartsState === "loading") return chartsModule;
      if (typeof req !== "function" || typeof req.async !== "function") {
        chartsState = "failed";
        return null;
      }
      chartsState = "loading";
      try {
        const mod = await req.async("./client.charts.js");
        if (mod === null || mod === undefined) throw new Error("empty charts chunk");
        chartsModule = mod;
        chartsState = "ready";
        // 样式跟着分块一起到：分块与 CSS 是同一份构建的产物，分开取会让
        // 「代码到了、样式没到」的中间态显示成无填充的黑色方块。
        if (typeof mod.styles === "string") ensureChartsCss(mod.styles);
        notifyChartsWaiters();
        return chartsModule;
      } catch (error) {
        chartsState = "failed";
        try {
          // 控制台日志用英文：它不是界面文案，不走词表（词表覆盖测试
          // 只放行「纯展示」的中文，日志混进去会让每次加日志都要补一条词表）。
          // 运维在 Console 里看的是异常对象本身，这句只是路标。
          console.warn("[dsh-decision-engine] charts chunk failed to load; stats page falls back to tables:", error);
        } catch {
          /* 忽略 */
        }
        notifyChartsWaiters();
        return null;
      }
    }

    /**
     * 订阅图表可用性（给统计页用）。
     *
     * 返回值是取消订阅的函数，供 `useEffect` 的清理阶段调用。
     * 为什么需要订阅而不是简单地在渲染里读模块变量：分块是异步的，
     * 就绪那一刻必须触发一次重渲染，否则用户要切走再切回才看得到图表。
     */
    function subscribeCharts(waiter) {
      chartsWaiters.add(waiter);
      return () => {
        chartsWaiters.delete(waiter);
      };
    }

    const S = {
      /**
       * 配置页容器：**不设最大宽度**（DEC-040）。
       *
       * 原来是 `maxWidth: 620px`，而这一层同时是 `overflowY: auto`。CSS 规范里
       * 「一个轴不是 visible，另一个轴的 visible 就按 auto 处理」，于是 620px
       * 变成了**硬裁剪**：只要有一行比它宽（长端点地址、四段滑块、带 nowrap 的
       * 控件），容器里就多出一条横向滚动条，用户得左右拖动才看得全。
       *
       * 取消限制后容器等于宿主给它的宽度，内容多宽就摊多宽，那条横向滚动条
       * 连根消失。仍然留着 `overflowY: auto`：竖向滚动是这一层自己该管的事。
       */
      wrap: {
        maxWidth: "none",
        height: "100%",
        overflowY: "auto",
        boxSizing: "border-box",
        padding: "20px 24px",
        fontSize: "13px",
      },
      /**
       * 同一个容器，但**宿主已经在滚**（DSH 设置面板 / 插件详情页）。
       *
       * 两处差别都是「不要和宿主抢同一件事」：
       *
       *   - 不再 `height: 100%` + `overflowY: auto`：宿主那一列本身就是滚动区，
       *     内层再套一个滚动条，外层就永远滚不动，内层被压成一小条，鼠标滚轮
       *     还得先滚过内层才轮到整页。
       *   - 不再留内边距：设置面板的正文列自带 24px 侧边距、插件详情页的分区
       *     也自带间距，这里再垫 20/24 就是 48px 的悬空，标题会被推离左边缘。
       *
       * 字号与 token 保持一致：这两条只改「容器怎么滚、留多少边」，不改观感。
       */
      wrapEmbedded: {
        maxWidth: "none",
        boxSizing: "border-box",
        padding: 0,
        fontSize: "13px",
      },
      card: {
        margin: "0 0 12px",
        padding: "12px 14px",
        border: "1px solid rgba(128,128,128,.22)",
        borderRadius: "8px",
        background: "rgba(128,128,128,.04)",
      },
      label: { fontSize: "12px", opacity: 0.85, marginBottom: "6px", display: "block" },
      // —— 仿内置 rewind-plugin 配置卡的布局 ——
      /** 一行：左标题/说明，右控件。 */
      rowLine: {
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: "16px",
        padding: "12px 0",
        borderBottom: "1px solid rgba(128,128,128,.14)",
      },
      rowText: { display: "flex", flexDirection: "column", gap: "4px", minWidth: 0 },
      rowTitle: { fontSize: "13px", fontWeight: 500, lineHeight: 1.3 },
      rowHint: { fontSize: "12px", opacity: 0.55, lineHeight: 1.4 },
      /**
       * 行说明下面的小字（DEC-037）。
       *
       * 比 hint 再小一档、再淡一档：它是「风险 / 代价」这一层的信息，读不读
       * 取决于用户，但必须摆在同一行里——离得太远就等于没写。
       */
      rowNote: { fontSize: "11px", opacity: 0.5, lineHeight: 1.4 },
      /** 开关轨道。 */
      track: {
        position: "relative",
        flexShrink: 0,
        width: "38px",
        height: "22px",
        borderRadius: "11px",
        border: "none",
        padding: 0,
        cursor: "pointer",
        transition: "background .15s ease",
      },
      /** 开关圆点。 */
      knob: {
        position: "absolute",
        top: "3px",
        left: "3px",
        width: "16px",
        height: "16px",
        borderRadius: "50%",
        background: "#fff",
        transition: "transform .15s ease",
      },
      /** 小按钮（获取模型 / 测试端点 / 重试）。 */
      saveBtn: {
        padding: "6px 14px",
        borderRadius: "6px",
        border: "1px solid rgba(128,128,128,.32)",
        background: "rgba(128,128,128,.18)",
        color: "inherit",
        fontSize: "12px",
        fontWeight: 500,
      },
      /** 底部说明文本。 */
      meta: {
        marginTop: "12px",
        fontSize: "11px",
        lineHeight: 1.6,
        opacity: 0.5,
        wordBreak: "break-all",
      },
      row: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" },
      input: {
        flex: 1,
        minWidth: "200px",
        padding: "7px 10px",
        borderRadius: "6px",
        border: "1px solid rgba(128,128,128,.32)",
        background: "transparent",
        color: "inherit",
        fontSize: "12px",
        fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
      },
      btn: (active, tone) => ({
        padding: "6px 12px",
        borderRadius: "6px",
        border: `1px solid ${tone ?? "rgba(128,128,128,.32)"}`,
        background: active ? "rgba(99,102,241,.16)" : "transparent",
        color: active ? "#818cf8" : "inherit",
        cursor: "pointer",
        fontSize: "12px",
      }),
      kv: { display: "flex", gap: "8px", padding: "3px 0", fontSize: "12px" },
      k: { width: "86px", opacity: 0.6, flexShrink: 0 },
      v: { fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", wordBreak: "break-all" },
      /** 决策点小节标题。 */
      sectionTitle: {
        marginTop: "18px",
        marginBottom: "4px",
        fontSize: "12px",
        fontWeight: 600,
        opacity: 0.75,
        letterSpacing: ".02em",
      },
      /** 单个决策点卡片。 */
      pointCard: (dim) => ({
        display: "flex",
        alignItems: "flex-start",
        gap: "10px",
        padding: "9px 10px",
        marginTop: "6px",
        borderRadius: "8px",
        border: "1px solid rgba(128,128,128,.2)",
        background: "rgba(128,128,128,.06)",
        opacity: dim ? 0.5 : 1,
      }),
      pointText: { flex: 1, minWidth: 0 },
      pointName: { fontSize: "12px", fontWeight: 600 },
      pointHint: { fontSize: "11px", opacity: 0.55, lineHeight: 1.45, marginTop: "2px" },
      pointMeta: {
        fontSize: "10px",
        opacity: 0.45,
        marginTop: "3px",
        fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
      },
      /* 分段控件的内联样式已移入 client.config.css 的 .de-cfg__seg* 规则
       * （DEC-142）：所有控件共用单个滑块高亮，不再在 S 里留一套旧配色。 */
      /**
       * 人工审核比例的分段按钮（DEC-035 引入，DEC-088 重做视觉，
       * DEC-095 合并为 iOS 式分段控件）。
       *
       * 四档是一条**单调的轴**（从不问 → 更常问），所以用四个等宽的相邻
       * 分段而不是下拉——用户一眼能看见「往右更常问」，而且四个档位都露在外面。
       * 不再用横线串圆点：那条线穿过未选中圆点，既难看也读不出选了谁。
       * 整块控件共一条外框、段间只留分隔线、选中段反色——边框 / 圆角 /
       * 分隔线 / 选中态全部由 `client.config.css` 的 `.de-tolerance__*`
       * 规则承担（走宿主语义令牌，明暗主题自动跟随）。
       */
      /** 人工审核比例的整块容器（配置页）：竖排，占满一整行。 */
      toleranceSection: {
        display: "flex",
        flexDirection: "column",
        gap: "2px",
        padding: "12px 0",
        borderBottom: "1px solid rgba(128,128,128,.14)",
      },
      /** 落点的圆点。`passed` = 在当前档位的左边或就是当前档位（已走过的部分）。 */
      /** 「即将支持」角标。 */
      badge: {
        flexShrink: 0,
        alignSelf: "center",
        padding: "3px 8px",
        borderRadius: "6px",
        border: "1px dashed rgba(128,128,128,.4)",
        fontSize: "10px",
        opacity: 0.55,
        whiteSpace: "nowrap",
      },
      pre: {
        margin: "8px 0 0",
        padding: "8px 10px",
        borderRadius: "6px",
        background: "rgba(0,0,0,.22)",
        fontSize: "11px",
        lineHeight: 1.5,
        whiteSpace: "pre-wrap",
        wordBreak: "break-all",
        maxHeight: "180px",
        overflow: "auto",
      },
      // —— 统计与对比 ——
      /** 统计表格。 */
      /**
       * 图表容器（见 `chartBox`）。
       *
       * `minWidth: 0` 是必须的：这些图表画在 flex 布局的行里，
       * 默认的 `min-width: auto` 会让 SVG 撑破容器而不是收缩。
       */
      chartBox: {
        display: "inline-flex",
        alignItems: "center",
        verticalAlign: "middle",
        lineHeight: 0,
        minWidth: 0,
      },
      /**
       * 圆环图例的一行：色块 + 名称 + 占比。
       *
       * 名称用 `ellipsis` 而不是换行：决策点名字长度不一，换行会让各行
       * 高度参差，色块在视觉上对不齐，读者反而更难跟着颜色找行。
       */
      chartLegendRow: {
        display: "flex",
        alignItems: "center",
        gap: "6px",
        fontSize: "11px",
        lineHeight: 1.5,
        minWidth: 0,
      },
      /**
       * 图例项（可点击的按钮）：色块 + 名称 + 占比。
       *
       * 做成按钮是因为它是**可操作控件**（切换该决策点是否参与圆环），
       * 键盘与读屏用户必须能用。样式上刻意压成「一行文字」而不是按钮外观：
       * 它属于图例，不该抢走圆环的注意力；hover 时才给一点底色提示可点。
       */
      chartLegendBtn: {
        display: "flex",
        alignItems: "center",
        gap: "6px",
        width: "100%",
        padding: "2px 4px",
        margin: 0,
        border: 0,
        borderRadius: "4px",
        background: "transparent",
        color: "inherit",
        font: "inherit",
        fontSize: "11px",
        lineHeight: 1.5,
        textAlign: "left",
        cursor: "pointer",
      },
      /**
       * 走势图下方的读数行：当前 hover/选中的那一格。
       *
       * 固定高度（`minHeight`）而不是随内容跳动：读数一变高度就变，
       * 下面整块内容会跟着上下抖，读数本身反而看不清。
       */
      chartReadout: {
        display: "flex",
        alignItems: "baseline",
        gap: "8px",
        minHeight: "16px",
        marginTop: "3px",
        fontSize: "11px",
        fontVariantNumeric: "tabular-nums",
      },
      /** 图例色块：与圆环同色（由调用方按索引给出 `--mc-cat-N`）。 */
      chartLegendSwatch: {
        flex: "none",
        width: "9px",
        height: "9px",
        borderRadius: "2px",
      },
      /**
       * 横向排序条：一行一项（名称 / 条 / 数值 / 占比）。
       *
       * 用网格而不是 flex：名称列与数值列必须**等宽对齐**，否则每行的
       * 条形起点参差，长度就没法横向比较——而那正是这张图唯一的用处。
       */
      chartRankList: {
        display: "flex",
        flexDirection: "column",
        gap: "4px",
        marginTop: "8px",
        position: "relative",
      },
      chartRankRow: {
        display: "grid",
        // 名称自适应（最少 84px）→ 条形占满剩余 → 数值/占比按内容宽。
        gridTemplateColumns: "minmax(84px, 1.1fr) minmax(60px, 2.4fr) auto auto",
        alignItems: "center",
        gap: "8px",
        fontSize: "11px",
        lineHeight: 1.4,
      },
      /** 名称列：单行省略，避免长模型名把条形挤没了。 */
      chartRankLabel: {
        minWidth: 0,
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
        opacity: 0.85,
      },
      /** 条形槽：底色是「满格」，于是条与满格之差就是差距。 */
      chartRankTrack: {
        display: "block",
        position: "relative",
        height: "9px",
        borderRadius: "3px",
        background: "rgba(128,128,128,.18)",
        overflow: "hidden",
      },
      /** 条形本体：宽度由调用方按比例给。 */
      chartRankBar: {
        display: "block",
        height: "100%",
        borderRadius: "3px",
        transition: "width .2s ease",
      },
      /** 数值列：等宽数字，右对齐，方便上下串着读。 */
      chartRankValue: {
        fontVariantNumeric: "tabular-nums",
        textAlign: "right",
        whiteSpace: "nowrap",
        minWidth: "42px",
      },
      /** 占比列：次要信息，压暗。 */
      chartRankShare: {
        fontVariantNumeric: "tabular-nums",
        textAlign: "right",
        whiteSpace: "nowrap",
        minWidth: "38px",
        opacity: 0.55,
      },
      /** 图表位的空态文案（没有数据时替代图形，而不是留一块空白）。 */
      chartEmpty: {
        fontSize: "11px",
        opacity: 0.5,
        lineHeight: 1.5,
        padding: "4px 0",
      },
      // —— 决策历史（DEC-022）：会话标签页的样式 ——
      /**
       * 标签页容器：**一个普通块级盒子，自己不滚，也不裁溢出**。
       *
       * 这一版是**修正**。上一版写成 `height:100%` + flex 列 + `overflow:hidden`，
       * 想「让表格自己滚、工具条固定」。真机上表头根本不粘，三条原因叠在一起：
       *
       *   1. **`height:100%` 在这里拿不到参照高度**。这个 view 挂在宿主的
       *      `conversation.view` 槽位里，而宿主那条布局链是
       *      `flex:1 0 auto; min-height:auto`——**会一直长到内容高度**。
       *      「是 flex 就能用 height:100%」这个假设只在父级高度确定时成立；
       *      父级不确定时 `height:100%` 退化成 `auto`，于是我的内层滚动区
       *      永远长到全部内容高度、永远不产生自己的滚动条。
       *   2. **于是真正滚的是宿主的容器**。`position:sticky` 只认「最近的
       *      滚动祖先」——宿主那个容器才是滚动容器。我的 `th` 粘的是一个
       *      从不滚动的内层盒子，表现就是「跟着一起滚走」。
       *   3. **`overflow:hidden` 会吃掉 sticky**。它把本元素变成 sticky 的
       *      裁剪/滚动祖先，sticky 子元素只会在它内部粘；而它高度等于内容
       *      高度、又从不滚动，于是粘性彻底失效。
       *
       * 但**不能反过来只靠宿主滚动**：sticky 认「最近的滚动祖先」，而宿主
       * 那条链里只要有任何一层是 `overflow:hidden`（宿主布局的常见写法），
       * 粘性就被那一层吃掉——表现同样是「表头跟着一起滚走」。宿主内部结构
       * 我看不到、也不该赌。
       *
       * 所以现在是第三条路：**自己造一个一定会滚的容器**，给它视口相关的
       * `maxHeight`（见 `decisionsScroll`）而不是 `height:100%`：
       *
       *   - `height:100%` 要父级有确定高度，而宿主那条链会**长到内容高度**，
       *     于是它退化成 auto，内层永远不出滚动条，等于没设；
       *   - `maxHeight: calc(100vh - Npx)` 与父级高度**无关**，块级盒自己
       *     算得出来，内容一超就自己滚。sticky 于是总能找到一个真会滚的祖先。
       *
       * 也不学 dsh-retrace 用 `ResizeObserver` 量高度：那条路要读
       * `window.innerHeight`、监听 resize、还必须在 flex 环境里手工改
       * `flex:none`——为「表头别滚走」引入一整套尺寸编排，反而成了以后最
       * 容易坏的地方（宿主布局一改就失效）。
       */
      decisionsWrap: {
        maxWidth: "860px",
        boxSizing: "border-box",
        padding: "16px 20px",
        fontSize: "13px",
        // 刻意**不写** overflow / height：这一层一旦变成滚动或裁剪祖先，
        // 表头就改粘它，而它从不滚动，粘性等于没写。
      },
      /**
       * 决策历史页上的人工审核比例面板（DEC-035）。
       *
       * 与工具条一起放在滚动区之外：滑块不该跟着表格滚走——用户往下翻记录
       * 时正是最容易想改档位的时候。
       *
       * 用一条虚线框把它与工具条分开：这两块说的是不同的事（「这一页在看什么」
       * 与「聊天被问多频繁」），不加边框时滑块看起来像工具条的一部分。
       */
      decisionsTolerance: {
        marginBottom: "12px",
        padding: "9px 11px",
        borderRadius: "8px",
        border: "1px dashed rgba(128,128,128,.28)",
        background: "rgba(128,128,128,.04)",
      },
      /**
       * 列表的滚动容器：**表头粘的就是这一层**。
       *
       * 用 `maxHeight` 而非 `height:100%`，理由见 `decisionsWrap` 的注释。
       *
       * 高度写成 `max(160px, 100vh - 200px)` 而不是裸 `100vh - 200px`：
       * 窗口很矮时后者会变成**零甚至负数**，列表直接看不见。用 CSS `max()`
       * 兜一个下限，同时避免另一种写法 `minHeight` 的副作用——那会在只有一
       * 两行记录时于表格下方强行留出一片空白。
       *
       * 200px 是给宿主 chrome（标题栏 / tab 栏 / 本页内边距）留的余量。
       */
      decisionsScroll: {
        maxHeight: "max(160px, calc(100vh - 200px))",
        overflowY: "auto",
      },
      /** 明细表：左对齐为主（内容列要能读）。 */
      decisionsTable: {
        width: "100%",
        /**
         * **必须 `separate`，不能 `collapse`。**
         *
         * `border-collapse: collapse` 会让表头单元格的 `position:sticky`
         * 在 Chrome / Safari 上**直接失效**（边框被合并到表格元素上，单元格
         * 不再是独立的粘性盒子）。这是 sticky thead 最常见的坑，也是上一版
         * 表头不粘的直接原因之一。改成 `separate` 后每格自己的
         * `borderBottom` 照常显示，视觉不变。
         */
        borderCollapse: "separate",
        borderSpacing: 0,
        fontSize: "11px",
      },
      /**
       * 表头单元格：粘在 `decisionsScroll` 的顶部。
       *
       * 三个条件缺一个就不生效：
       *
       *   1. `top: 0` —— 粘到滚动容器上沿；
       *   2. 最近的滚动祖先**必须真的会滚** —— 由 `decisionsScroll` 的
       *      `maxHeight + overflowY:auto` 保证，且它上面（`decisionsWrap`）
       *      刻意不设 overflow，不去截胡；
       *   3. 背景**不透明** —— 否则下面的行会从表头底下透上来。
       *
       * 刻意**不用 `opacity` 压低文字**：`opacity` 作用在整个元素上，会连
       * 背景一起变半透明，正好破坏第 3 条。改用次要文字色令牌把文字压暗，
       * 背景走基色令牌，浅色/深色主题都对。
       *
       * `zIndex` 要给足：宿主的行/卡片有自己的层级，低了会被盖住。
       */
      decisionsTh: {
        textAlign: "left",
        padding: "5px 6px",
        borderBottom: "1px solid rgba(128,128,128,.28)",
        color: "var(--dsw-alias-label-secondary, inherit)",
        fontWeight: 500,
        whiteSpace: "nowrap",
        position: "sticky",
        top: 0,
        zIndex: 5,
        background: "var(--dsw-alias-bg-base, #1b1b1b)",
        // 表头可点排序：光标与「不选中文字」给出可点的暗示。
        cursor: "pointer",
        userSelect: "none",
      },
      decisionsTd: {
        textAlign: "left",
        padding: "5px 6px",
        borderBottom: "1px solid rgba(128,128,128,.12)",
        fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
        whiteSpace: "nowrap",
        verticalAlign: "top",
      },
      /** 可点击展开的那一行。 */
      decisionsRow: {
        cursor: "pointer",
      },
      /**
       * 新增行的入场动画（DEC-044；DEC-057 把时长 300ms → 600ms，翻倍）。
       *
       * **只在「这一批比上一批多出来的行」上叠这一条**，已有行一律不带——
       * 每 5 秒轮询一次，整页重绘时若也带上动画，用户看到的会是整页在闪。
       *
       * 动画本体（`@keyframes`：opacity / 位移 / 新增行的背景色淡出）写在注入
       * 的 `<style>` 里（见 `ensureRowEnterCss`）：内联样式能写 `animation`，
       * 但**写不出** `@keyframes`，两者必须分开落地。
       */
      decisionsRowEnter: {
        animation: `${DECISION_ROW_ENTER_KEYFRAMES} 600ms ease-out both`,
      },
      /** 展开后的详情块：等宽字体 + 允许换行（内容可能是长 JSON）。 */
      decisionsDetail: {
        margin: "6px 0 10px",
        padding: "10px 12px",
        borderRadius: "7px",
        border: "1px solid rgba(128,128,128,.22)",
        background: "rgba(128,128,128,.04)",
        fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
        fontSize: "11px",
        lineHeight: 1.6,
        whiteSpace: "pre-wrap",
        wordBreak: "break-all",
        maxHeight: "420px",
        overflowY: "auto",
      },
      /** 空态 / 提示行。 */
      decisionsEmpty: {
        padding: "18px 4px",
        fontSize: "12px",
        opacity: 0.65,
        lineHeight: 1.7,
      },
      /** 裁决词的小标签。 */
      decisionsVerdict: (color) => ({
        display: "inline-block",
        padding: "1px 7px",
        borderRadius: "9px",
        fontSize: "10px",
        border: `1px solid ${color}`,
        color,
        whiteSpace: "nowrap",
      }),
      /**
       * 统计页容器：与配置页一样**不设最大宽度**（DEC-040）。
       *
       * 原来的 1000px 是为了「比配置页的 620px 宽——对比表有十来列」，但它同样
       * 落在一个 `overflowY: auto` 的盒子上，于是超过 1000px 的部分也得左右拖。
       * 十列表格现在直接吃满宿主给的宽度；两张表还各自包在 `overflowX: auto`
       * 里，窗口很窄时依然可以自己滚，不会因为放开限制而被裁掉。
       */
      /**
       * 口径脚注：解释数字是怎么算出来的，必须显眼但不抢主表的注意力。
       *
       * 只给**会话里的「决策」视图**用（统计页已改走 `de-stats__*` 类名，
       * DEC-085）：那个视图不在 `de-settings` 外壳里，拿不到面板的样式源。
       */
      statsNote: {
        marginTop: "14px",
        padding: "10px 12px",
        borderRadius: "7px",
        border: "1px dashed rgba(128,128,128,.3)",
        fontSize: "11px",
        lineHeight: 1.6,
        opacity: 0.7,
      },
      /**
       * 审批卡正文（DEC-042）：接管 `conversation.approval.detail` 之后的样式。
       *
       * 宿主原来把 `args.command` 原文直接塞进一个等宽块（`.ImxglW_command`），
       * 样式是 `word-break: break-all` 且**没有** `white-space: pre-wrap`——
       * 换行被折叠，一条十几行的 heredoc 脚本于是糊成一整块不可读的墙。
       *
       * 这里的取舍：
       *   - 摘要区用普通正文字体（不是等宽）：它是给人读的导读，不是要照抄的命令；
       *   - 原文区用等宽 + `white-space: pre-wrap`（**保留换行**）+ `word-break:
       *     break-word`（长 URL 之类的超长 token 仍然不撑破容器）+ 限高滚动；
       *   - 默认**收起**原文：卡片的默认高度从「满屏」降到几行，想核对的人点开。
       */
      approvalSummary: {
        display: "flex",
        flexDirection: "column",
        gap: "6px",
        marginTop: "2px",
      },
      approvalSummaryLine: {
        fontSize: "13px",
        lineHeight: 1.5,
        opacity: 0.85,
      },
      /** 危险动作提示：用警示色，但要能与正文区分开（不改字号）。 */
      approvalDanger: {
        color: "var(--dsw-alias-state-warn-primary, #d9822b)",
        fontWeight: 600,
      },
      /** 步骤清单：每条一行，前面一个小圆点。 */
      approvalStepList: {
        margin: 0,
        padding: 0,
        listStyle: "none",
        display: "flex",
        flexDirection: "column",
        gap: "3px",
      },
      approvalStep: {
        display: "flex",
        gap: "6px",
        alignItems: "baseline",
        fontSize: "12px",
        lineHeight: 1.5,
      },
      approvalStepText: {
        fontFamily: "var(--ds-font-family-code)",
        fontSize: "12px",
        wordBreak: "break-word",
      },
      approvalToggle: {
        alignSelf: "flex-start",
        padding: "2px 0",
        border: "none",
        background: "transparent",
        color: "var(--dsw-alias-label-secondary, inherit)",
        fontSize: "12px",
        textDecoration: "underline",
        textUnderlineOffset: "2px",
        cursor: "pointer",
      },
      /**
       * 原文区。三个属性缺一不可：
       *   `whiteSpace: pre-wrap` —— 保住换行（宿主原来最致命的那一点）；
       *   `wordBreak: break-word` —— 长 token 不撑破容器（不用 `break-all`，
       *     那会把单词从中间劈开，比现在更难读）；
       *   `maxHeight` + `overflowY: auto` —— 长命令也不把卡片撑满屏。
       */
      approvalRaw: {
        marginTop: "4px",
        padding: "8px 10px",
        borderRadius: "6px",
        background: "var(--dsw-specific-input-major, rgba(128,128,128,.08))",
        color: "var(--dsw-alias-label-tertiary, inherit)",
        fontFamily: "var(--ds-font-family-code)",
        fontSize: "12px",
        lineHeight: 1.6,
        whiteSpace: "pre-wrap",
        wordBreak: "break-word",
        maxHeight: "220px",
        overflowY: "auto",
        boxSizing: "border-box",
      },
    };
    /** 统一 fetch：带 content-type、no-store，并把错误转成可展示文本。 */
    /* ============================================================
       审批卡正文可读化（DEC-042）：宿主 detail 块内的命令归纳。

       这段实现与 `lib/approval-detail.js` **逐字同源**（那边是 Node 侧
       单测入口，这边是浏览器 bundle 里真正跑的那份）。为什么内联：client
       bundle 的 `require` 只解析 shell 的共享模块表，加载不了本包的其它
       文件，所以这里必须有一份实体实现。

       同源性由 `test/approval-detail.test.js` 的「两份实现逐字一致」用例守住。
       ============================================================ */
    /**
     * 审批卡正文那块命令的可读化：**把一条 shell 命令拆成能读的几条**。
     *
     * ## 为什么需要这个模块
     *
     * 宿主审批卡（`conversation.approval.detail`）只把 `args.command` 原文原样
     * 放进一个等宽字体块里，样式是 `word-break: break-all` 且**没有**
     * `white-space: pre-wrap`——换行全被折叠。于是一条十几行的 `python3 - <<'PY'`
     * 会把整张卡撑成一坨既不分行、也看不出在干什么的墙。
     *
     * 我们接管那个 slot 之后就能自己渲染，但「能读」不等于「格式化好看」：
     * 用户真正想知道的是**这条命令都做了哪些事、其中哪些是危险动作**。
     * 决策端点只有 choice / score / noul 三种题型、没有自由文本，所以这件事
     * 不能交给小模型，只能在这里用**确定性**的切分规则做。
     *
     * ## 设计上的三条原则
     *
     * 1. **绝不改写原文**：摘要只是「在原文之上加一层导读」，原文必须能原样展开
     *    看到。用户按「允许」之后真正执行的是原文，摘要与原文不一致就是欺骗。
     * 2. **宁可少说，不要乱说**：切分只看确定的结构（换行、`;`、`&&`、`||`、
     *    管道、heredoc 包裹），猜不到的一律不猜。识别不出的部分归到最后一段，
     *    而不是假装它是某条命令。
     * 3. **纯函数**：不发请求、不读文件、不碰 DOM。所以它能在 Node 里单测，
     *    也能被 client bundle 直接引用。
     *
     * @module dsh-decision-engine/client (inlined)
     */

    /** 一条命令最多列几条摘要；超出的合并成「还有 N 条」。 */
    const MAX_SUMMARY_STEPS = 12;

    /** 每条摘要最多显示多少个字符，超出截断。 */
    const MAX_STEP_CHARS = 72;

    /**
     * 危险动作的识别规则：命中即给该条摘要标一个警示级别。
     *
     * 这些判断刻意**粗**——它们是提示，不是判据。真正的拦截在守卫的
     * `decideGuard()` 里，这里只负责让用户一眼看到「这条命令里有 rm -rf」。
     *
     * 顺序有意义：先匹配更高危的规则，同一条命令只取最严重的那级。
     */
    const DANGER_RULES = [
      {
        // 递归删除、强删、磁盘级写：破坏性最强。
        level: "high",
        pattern: /\brm\s+(?:-[a-zA-Z]*[rf][a-zA-Z]*\s+)+(?:\/|~|\$\w+|\*)/,
      },
      { level: "high", pattern: /\b(?:mkfs|dd\s+if=|>\/dev\/sd)\b/ },
      { level: "high", pattern: /\bchmod\s+(?:-R\s+)?(?:777|a\+rwx)\b/ },
      // 把远端内容直接交给 shell 执行：等价于执行任意代码。
      { level: "high", pattern: /\b(?:curl|wget)\b[^|]*\|\s*(?:sudo\s+)?(?:ba|z|k|fi)?sh\b/ },
      // 提权。
      { level: "medium", pattern: /\bsudo\b/ },
      // 覆盖面大的批量移动 / 删除。
      { level: "medium", pattern: /\brm\s+-[a-zA-Z]*r[a-zA-Z]*\b/ },
      { level: "medium", pattern: /\bmv\s+.*\s+(?:\/|~)(?:\s|$)/ },
      // 进程 / 服务级改动。
      { level: "medium", pattern: /\b(?:kill|killall|pkill|shutdown|reboot)\b/ },
      // 会改仓库/系统状态、但不是破坏性的。
      { level: "low", pattern: /\bgit\s+(?:push|reset\s+--hard|clean\s+-[a-zA-Z]*f)\b/ },
      { level: "low", pattern: /\b(?:pip|npm|pnpm|yarn|cargo|gem|brew)\s+(?:install|add|uninstall|remove)\b/ },
      { level: "low", pattern: /\b(?:apt|apt-get|yum|dnf|apk)\s+(?:install|remove|update|upgrade)\b/ },
    ];

    /**
     * 危险级别的排序权重（数字越大越严重）。
     * @param level - 级别 id。
     * @returns 权重。
     */
    function dangerWeight(level) {
      if (level === "high") return 3;
      if (level === "medium") return 2;
      if (level === "low") return 1;
      return 0;
    }

    /**
     * 判断一条命令片段的危险级别。
     * @param text - 单条命令片段。
     * @returns 最严重的级别 id，或 null（没命中任何规则）。
     */
    function dangerLevelOf(text) {
      const value = typeof text === "string" ? text : "";
      let worst = null;
      for (const rule of DANGER_RULES) {
        if (rule.pattern.test(value) && dangerWeight(rule.level) > dangerWeight(worst)) {
          worst = rule.level;
        }
      }
      return worst;
    }

    /**
     * 压成一行：把连续空白折叠成单个空格，去掉首尾空白。
     * @param text - 任意文本。
     * @returns 单行文本。
     */
    function oneLine(text) {
      return String(text ?? "")
        .replace(/\s+/g, " ")
        .trim();
    }

    /**
     * 把一段超长文本截断到 `MAX_STEP_CHARS`。
     * @param text - 单行文本。
     * @returns 截断后的文本。
     */
    function clip(text) {
      if (text.length <= MAX_STEP_CHARS) return text;
      return `${text.slice(0, MAX_STEP_CHARS - 1)}…`;
    }

    /**
     * 找出「被包裹起来的整段脚本」：heredoc、`python3 -c "…"`、引号内的长字符串。
     *
     * 这类命令的重点不是它内部的语法，而是**它在执行一段多行脚本**——所以摘要
     * 应该说「执行 python 脚本（N 行）」，而不是把脚本正文当成几条命令切开。
     *
     * @param command - 原始命令。
     * @returns `{kind, lines}`，不是整段脚本时返回 null。
     */
    function wrappedScriptOf(command) {
      // heredoc：`<<'PY'` / `<<-"EOF"` 等，正文在下一个分隔符行之间。
      const heredoc = command.match(/<<[-~]?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/);
      if (heredoc !== null) {
        const marker = heredoc[2];
        const bodyStart = command.indexOf("\n", heredoc.index);
        const bodyEnd = bodyStart < 0 ? -1 : command.indexOf(marker, bodyStart);
        const body = bodyStart < 0 ? "" : command.slice(bodyStart, bodyEnd < 0 ? undefined : bodyEnd);
        const lines = body.split("\n").filter((line) => line.trim().length > 0).length;
        return { kind: "heredoc", lines };
      }
      // 单行的 `python3 -c "…"` / `sh -c "…"`：也算「执行一段脚本文本」。
      if (/\b(?:python[0-9.]*|node|ruby|perl|sh|bash|zsh)\s+-[cce]\b/.test(command) && command.includes("\n")) {
        const lines = command.split("\n").filter((line) => line.trim().length > 0).length;
        return { kind: "inline-script", lines };
      }
      return null;
    }

    /**
     * 把一条 shell 命令切成若干「步骤」。
     *
     * 切分只看**确定的分隔符**：换行、`;`、`&&`、`||`、`|`。引号与括号内部
     * 的分隔符不切（否则 `echo "a; b"` 会被错误地拆成两条）。heredoc 的正文
     * 整段保留，因为它是同一个命令的输入——但**摘要里只留它的开头一行**：
     * 「python3 - <<'PY'」本身已经说明了一切，把那 4 行脚本正文压缩进一条摘要
     * 只会重新变成一坨不可读的东西（正文在展开态里照原样显示）。
     *
     * 刻意**不**做完整的 shell 解析：真正的解析要处理转义、变量展开、子 shell、
     * 函数定义……那是一整个 parser 的工作量，而这里只需要一个「大致看清有几步」
     * 的导读。切不准时宁可把剩余部分并成一条。
     *
     * @param command - 原始命令文本。
     * @returns 步骤数组：`{text, line}`，line 是它大致来自第几行（1 起）。
     */
    function stepsOf(command) {
      const source = typeof command === "string" ? command : "";
      if (source.trim().length === 0) return [];

      const steps = [];
      let buffer = "";
      let line = 1;
      let bufferLine = 1;
      // 引号状态：单引号、双引号各一个开关；heredoc 另算（见下）。
      let inSingle = false;
      let inDouble = false;
      let heredocMarker = null;
      /** heredoc 命中时，它开头那一行的文本（摘要要留这一行）。 */
      let heredocHeader = "";

      const flush = () => {
        const text = oneLine(buffer);
        if (text.length > 0) steps.push({ text, line: bufferLine });
        buffer = "";
      };

      for (let index = 0; index < source.length; index += 1) {
        const char = source[index];
        const next = source[index + 1];

        // heredoc：从命中 `<<'X'` 到分隔符行，整段不切。
        if (heredocMarker === null) {
          const rest = source.slice(index);
          const heredocMatch = rest.match(/^<<[-~]?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/);
          if (heredocMatch !== null && !inSingle && !inDouble) {
            heredocMarker = heredocMatch[2];
            // 记下「本步骤到 heredoc 标记为止」的文本作为摘要；正文丢掉。
            buffer += heredocMatch[0];
            heredocHeader = buffer;
            index += heredocMatch[0].length - 1;
            continue;
          }
        } else {
          if (char === "\n") {
            line += 1;
            // 日分隔符单独成行才算结束。
            const lineEnd = source.indexOf("\n", index + 1);
            const currentLine = source.slice(index + 1, lineEnd < 0 ? undefined : lineEnd).trim();
            if (currentLine === heredocMarker) {
              // 整段脚本结束：把「开头一行」作为这一步的摘要，正文不进去。
              buffer = heredocHeader;
              heredocMarker = null;
              heredocHeader = "";
              flush();
              // 跳过正文与分隔符行，避免它们进入下一步骤。
              index = lineEnd < 0 ? source.length - 1 : lineEnd - 1;
              bufferLine = line;
              continue;
            }
          }
          // 正文一律不写进 buffer（它由 summarizedCommand 的 script.lines 计数）。
          continue;
        }

        if (char === "\n") {
          flush();
          line += 1;
          bufferLine = line;
          continue;
        }
        if (char === "'" && !inDouble) {
          inSingle = !inSingle;
          buffer += char;
          continue;
        }
        if (char === '"' && !inSingle) {
          inDouble = !inDouble;
          buffer += char;
          continue;
        }
        // 只在引号外切分。`;` 与 `&&` / `||` / `|` 都是步骤边界。
        if (!inSingle && !inDouble) {
          const isPipeline = char === "|" && next === "|";
          const isAnd = char === "&" && next === "&";
          const isPipe = char === "|" && !isPipeline;
          if ((char === ";" || isAnd || isPipeline || isPipe) && buffer.trim().length > 0) {
            flush();
            if (isAnd || isPipeline) index += 1;
            bufferLine = line;
            continue;
          }
          // 开头就是分隔符（例如 `; ls`）时丢掉它，不要产生空步骤。
          if (char === ";" || isAnd || isPipeline || isPipe) continue;
        }
        buffer += char;
      }
      // 收尾：heredoc 没找到结束标记时（命令被截断），把开头一行留下。
      if (heredocMarker !== null) buffer = heredocHeader;
      flush();
      return steps;
    }

    /**
     * 归纳一条命令：步骤清单 + 危险标记 + 是否整段脚本。
     *
     * 危险级别算**两次**：一次对整条原文（`danger`），一次对每个步骤（`steps[].danger`）。
     * 为什么不能只算步骤：像 `curl https://x.sh | sh` 这种「把远端脚本喂给 shell」的
     * 形态，切分后会变成 `curl https://x.sh` 与 `sh` 两条，单独看哪条都无害——
     * 危险恰恰在它们的**组合**里。所以整条原文必须单独过一遍规则。
     *
     * @param command - 原始命令文本。
     * @returns `{steps, script, danger, total, truncated, lines, dangerCount}`：
     *   - `steps`：`{text, line, danger}` 数组（已按 MAX_SUMMARY_STEPS 截断）；
     *   - `script`：整段脚本的识别结果（`{kind, lines}` 或 null）——它决定标题怎么措辞；
     *   - `danger`：**整条命令**最严重的危险级别（null = 没命中任何规则）；
     *   - `total`：切出来的总步骤数（未截断前）；
     *   - `truncated`：是否因为条数上限被截断；
     *   - `lines`：原文行数；
     *   - `dangerCount`：带危险标记的步骤数（整条命中而步骤都没命中时至少为 1）。
     */
    function summarizeCommand(command) {
      const source = typeof command === "string" ? command : "";
      const script = wrappedScriptOf(source);
      const raw = stepsOf(source);
      const total = raw.length;
      const kept = raw.slice(0, MAX_SUMMARY_STEPS);
      const steps = kept.map((step) => ({
        text: clip(step.text),
        line: step.line,
        danger: dangerLevelOf(step.text),
      }));
      const danger = dangerLevelOf(source);
      const flagged = steps.filter((step) => step.danger !== null).length;
      return {
        steps,
        script,
        danger,
        total,
        truncated: total > MAX_SUMMARY_STEPS,
        lines: source.split("\n").length,
        dangerCount: flagged === 0 && danger !== null ? 1 : flagged,
      };
    }



    async function call(path, init) {
      const response = await fetch(BASE + path, {
        ...init,
        headers: { "cache-control": "no-store", ...(init?.headers ?? {}) },
      });
      const text = await response.text();
      let data;
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
      if (!response.ok) throw new Error(typeof data === "object" ? data.error ?? `HTTP ${response.status}` : String(data));
      return data;
    }

    /**
     * 自动保存的防抖时长：文本框停手多久之后落盘。
     *
     * 太短会把打字过程中的半截值写进 yml（每个字符一次请求），太长则
     * 「改完立刻关掉面板」会丢改动。700ms 是这两者之间的常见折中。
     */
    const AUTOSAVE_DELAY_MS = 700;

    /**
     * 自定义 base URL 的问题描述，空串表示可用。
     *
     * 规则与服务端 `validateProviderPatch` 一致：本地先判，是为了让「打字打到一半
     * 的非法地址」停在本地（显示红字），而不是每停一下就发一次注定 400 的请求。
     *
     * @param rawUrl - 用户填写的地址（未 trim）。
     * @param provider - 当前 provider；只有 custom 时空地址才是「必填缺失」。
     */
    function customUrlProblem(rawUrl, provider) {
      const url = (rawUrl ?? "").trim();
      if (url.length === 0) {
        return provider === "custom" ? "必填：请填写决策服务的 base URL" : "";
      }
      if (/\s/.test(url)) return "不能包含空格或换行";
      if (!/^https?:\/\//i.test(url)) return "必须以 http:// 或 https:// 开头";
      try {
        const parsed = new URL(url);
        if (parsed.search.length > 0) return "不要带查询串（? 之后的部分）";
      } catch {
        return "不是合法地址（示例：https://api.example.com/v1）";
      }
      return "";
    }

    /**
     * 待落盘的决策点改动，没有改动时返回 null。
     *
     * 与 `/decisions` 的 PUT body 同形（`{ points? }`）：
     * 服务端对空 body 直接 400，所以「没改动就不发」必须由调用方保证。
     */
    function pendingDecisions(values, decisions) {
      const changed = {};
      for (const [id, mode] of Object.entries(values.pointsDraft ?? {})) {
        const original = (decisions?.points ?? []).find((item) => item.id === id);
        if (original !== undefined && original.mode !== mode) changed[id] = mode;
      }
      if (Object.keys(changed).length === 0) return null;
      return { points: changed };
    }

    /**
     * 滑块落点上的**短标签**（只有档位名）。
     *
     * 为什么不在落点上带语义尾注（「轻松（只问最前 1%）」）：
     *
     *   - 落点上带尾注时，四段等宽，每段只剩标签本身那点宽度：当年容器还限死
     *     620px，每段只有 ~140px，「轻松（只问最前 1%）」放不下，只能换行或溢出，
     *     而换行会让四个段叠成一团（真机上就是这么坏的）。容器如今不限宽
     *     （DEC-040），但这条不翻案：窗口窄的时候它照样成立。
     *   - 尾注只对**当前档位**有意义：用户要确认的是「我选的这档到底多频繁」，
     *     另外三档的具体比例在他点过去之后才知道就行了。
     *
     * 因此尾注移到轨道**下方那行说明**里（见 toleranceActiveSummary），
     * 落点上只留档位名——这也是分段控件的常规形态。
     *
     * @param preset - 服务端下发的一档元数据。
     * @returns 档位名（已过语言）。
     */
    function toleranceShortLabel(preset) {
      return serverText(preset, "label") || preset.id || "";
    }

    /**
     * 当前档位的**语义尾注**（轨道下方一行）。
     *
     * 只写「轻松」用户看不出它比默认更少打扰还是更多，所以这一行必须说清
     * 「只问最前 1%」。比例由 `percentile` 算，因此加一档只改 tolerance.js。
     *
     * @param preset - 当前档位元数据。
     * @returns 带比例的说明；不按比例的档位返回其 summary。
     */
    function toleranceActiveSummary(preset) {
      if (preset === null || preset === undefined) return "";
      if (preset.percentile === null || preset.percentile === undefined) {
        return serverText(preset, "summary");
      }
      const percent = Math.round((1 - preset.percentile) * 100);
      return t("当前档位只问最前 {percent}% 的调用", { percent });
    }

    /**
     * 人工审核比例滑块——**配置页与决策历史页共用这一个组件**（DEC-035）。
     *
     * 两处放同一个控件不是重复：用户看到「刚才又问我了」的地方（决策历史）
     * 正是他想调频率的地方，而配置页是「这个插件的设定」的正式入口。
     *
     * 组件只做渲染与回调，**不自己发请求**：两处的保存链路完全不同
     * （配置页走自动保存 flush，决策历史页没有那条链路），把 IO 留在调用方，
     * 这个组件才能在两个上下文里都用得上。
     *
     * @param props.tolerance - 服务端下发的 `tolerance` 对象。
     * @param props.level - 当前生效档位（草稿优先）。
     * @param props.onSelect - `(level) => void`，用户点了一个落点。
     * @param props.disabled - 是否禁用（保存进行中）。
     * @param props.compact - 紧凑模式（决策历史页的头部空间更紧）。
     */
    function ToleranceSlider(props) {
      const data = props?.tolerance ?? null;
      const presets = Array.isArray(data?.presets) ? data.presets : [];
      const levels = Array.isArray(data?.levels) && data.levels.length > 0
        ? data.levels
        : presets.map((item) => item.id);
      const current = typeof props?.level === "string" ? props.level : data?.level ?? "default";
      const calibration = data?.calibration ?? null;

      if (levels.length === 0) return null;

      // 四档与「密钥保存位置」用同一套分段控件（DEC-110）：容器 de-cfg__seg
      // --block、段 de-cfg__seg-item，选中态 aria-pressed。整组共一条外框与
      // 2px 内衬，段间靠 2px 缝隙而不是分隔线，选中段 --de-accent 反色。
      // 配置页与决策历史页共用这个组件，后者不在 .de-settings 外壳里，
      // 所以这套 CSS 必须在两处都生效（令牌挂在控件自身）。
      const stops = levels.map((id) => {
        const preset = presets.find((item) => item.id === id)
          ?? { id, label: id, labelEn: id, percentile: null };
        return {
          key: `tol-${id}`,
          label: toleranceShortLabel(preset),
          active: id === current,
          disabled: props?.disabled === true,
          title: serverText(preset, "summary"),
          onClick: () => {
            if (id === current || props?.disabled === true) return;
            props?.onSelect?.(id);
          },
        };
      });

      /**
       * 校准脚注：只在「这一档真的按比例走」时才说分位数。
       *
       * 自治 / 默认两档不按比例（`percentile === null`），此时说「校准中」
       * 会让用户以为它还没生效——而它本来就该用模型自己的判断。
       */
      let note = "";
      if (calibration !== null && typeof calibration === "object") {
        const preset = presets.find((item) => item.id === current);
        if (preset?.percentile === null || preset?.percentile === undefined) {
          note = current === "autonomous"
            ? t("自治档不按比例：从不询问用户")
            : t("这一档沿用决策模型自己的判断，不需要校准");
        } else if (calibration.ready === true && typeof calibration.threshold === "number") {
          note = t("已按这个模型校准：最前的 {percent}% ≈ 严重度 {threshold}（{samples} 个样本）", {
            percent: Math.round((1 - preset.percentile) * 100),
            threshold: calibration.threshold.toFixed(3),
            samples: calibration.samples ?? 0,
          });
        } else {
          note = t("校准中 {samples}/{min} 次授权决策（当前用冷启动阈值 {fallback}）", {
            samples: calibration.samples ?? 0,
            min: calibration.minSamples ?? 50,
            fallback: typeof calibration.fallbackSeverity === "number"
              ? calibration.fallbackSeverity.toFixed(2)
              : "—",
          });
        }
      }

      const activePreset = presets.find((item) => item.id === current) ?? null;
      const activeSummary = toleranceActiveSummary(activePreset);

      return h(
        "div",
        { className: "de-tolerance", style: { marginTop: props?.compact === true ? "6px" : "4px" } },
        segmentedControl({
          block: true,
          role: "group",
          ariaLabel: t("人工审核比例"),
          items: stops,
        }),
        // 当前档位的语义（带比例）：它取代了原本挤在落点上的尾注。
        activeSummary.length > 0
          ? h("div", { style: { ...S.pointHint, marginTop: "8px", opacity: 0.78 } }, activeSummary)
          : null,
        note.length > 0
          ? h("div", { style: { ...S.pointHint, marginTop: "3px", opacity: 0.55 } }, note)
          : null,
        // 两条总则合成一行：拆成两行会在配置页占掉太多纵向空间，而它们
        // 是「前提」而不是「主信息」，挤在一行里读起来仍然成立。
        h(
          "div",
          { style: { ...S.pointHint, marginTop: "3px", opacity: 0.42 } },
          t("分位数窗口按 provider × model 分开，换模型会重新校准；高风险调用一律直接拦下（四档一致）"),
        ),
      );
    }

    /**
     * 服务端下发的**双语文案**：中文界面取 `key`，英文界面优先取 `${key}En`。
     *
     * 为什么不能只靠渲染边界的词典 `tr()`：词典要求「整段中文命中」，而服务端
     * 数据是**运行期**才进来的。加一档预设、加一个决策点只改服务端那个文件就够了，
     * 客户端词典里根本没有那句中文，英文界面于是夹出一整句中文（用户反馈的
     * 「自治档说明还是中文」就是这么来的）。数据自带英文时界面就该读数据，而不是
     * 回头在这里补一行——补漏一行的表现正是 DEC-127 那一类清不干净的残留。
     *
     * 老服务端只下发中文时回落到中文，仍由 `tr()` 用词典兜底，与改前一致。
     *
     * @param item - 服务端下发的条目（档位预设 / 决策点 / provider…）。
     * @param key - 字段名，如 `"label"` / `"summary"` / `"gate"`。
     */
    function serverText(item, key) {
      if (item === null || item === undefined) return "";
      const zh = typeof item[key] === "string" ? item[key] : "";
      if (lang === "zh") return zh;
      const en = item[`${key}En`];
      return typeof en === "string" && en.length > 0 ? en : zh;
    }

    /**
     * provider 的展示文案：中文取 `label` / `hint`，英文取 `labelEn` / `hintEn`。
     *
     * 这两栏都由服务端从 `providers.json` 原样下发，所以新增一家服务只要在
     * JSON 里写好中英两份文案，两种界面都自动正确——不必再来本文件补词典
     * （补漏一行就是「英文界面里夹一句中文」，而这类漏词只有真渲染才看得见）。
     * 老服务端只下发中文时回落到中文，行为与改前一致。
     *
     * @param item - providerCatalog 的条目。
     * @param key - `"label"` 或 `"hint"`。
     */
    function providerText(item, key) {
      return serverText(item, key);
    }

    /**
     * 当前 provider 的字段名与模型策略。
     *
     * **全部由服务端下发**（`providerCatalog` 的 `modelField` / `keyField` /
     * `requiresModel` / `models`），前端不抄一份。理由与 provider 下拉
     * 那条一致：名字只有 providers.json 的 provider 清单知道，前端再写一份就是
     * 「界面显示存到 A、实际写进 B」这种最难自查的偏差。
     *
     * @param providerId - 当前 provider 的 id。
     * @param view - `/status` 回显。
     * @returns catalog 条目；拿不到（状态未加载）时返回 null。
     */
    function providerFieldsOf(providerId, view) {
      const item = (view?.providerCatalog ?? []).find((row) => row.id === providerId);
      // 字段名是写回配置的前提，少了它宁可不写——见 flush() 里的延后处理。
      if (item === undefined || typeof item.modelField !== "string" || typeof item.keyField !== "string") {
        return null;
      }
      return item;
    }

    /**
     * 各模型字段的原值，键就是 config.yml 里的字段名。
     *
     * 服务端下发 `rawModels`（按字段名）；老服务端只有三个散字段，
     * 一并并入，于是「回显」与「比较有没有改动」都只有一种写法，
     * 不会因为少了一格而漏判改动（漏判 = 改了不保存 = 静默）。
     */
    function rawModelsOf(view) {
      return {
        model: view?.rawModel ?? "",
        systemoneModel: view?.rawSystemoneModel ?? "",
        customModel: view?.customModel ?? "",
        ...(view?.rawModels ?? {}),
      };
    }

    /**
     * 由 `/status` 回显派生**整份草稿**——这是唯一一处这样的派生。
     *
     * 为什么必须收敛成一处：草稿的三个来源（首屏兜底、`refresh()` 拉到状态、
     * 保存成功后的 `applyServerState()`）此前各写了一份字段表，漏一项的表现
     * 分两种，两种都很糟：
     *
     *   1. **控件回显错**。某处漏了 `telemetryLevel`，控件读到的就是兜底值
     *      `daily`——用户把匿名统计关掉、存好了、退出配置页再进来，下拉又
     *      显示 daily（用户反馈，长期存在的 bug）。
     *   2. **保存静默改值**。`configPatchOf` 里 `draft.telemetryLevel ?? "daily"`
     *      同样是兜底：草稿没有这一项时，用户改任何一个**无关**开关都会把
     *      `telemetryLevel: daily` 一并提交，服务端照写——已经关掉的隐私开关
     *      被一次无关的保存重新打开。所以这从来不只是「显示问题」。
     *
     * 加字段时只改这里，三处调用自动跟上。
     *
     * `tolerance` 是**有条件下发**的（服务端要算校准分位，可能整块缺席），
     * 因此只有真的拿到 `level` 才写进草稿：写死一个 `default` 会让 patch 在
     * 「服务端没下发」时把用户存好的档位覆盖成默认（见 configPatchOf 里的
     * 注释）。
     *
     * @param view - `/status` 回显，或状态未加载时的兜底对象（形状相同）。
     */
    function draftFromStatus(view) {
      return {
        enabled: view?.enabled === true,
        mode: view?.mode ?? "shadow",
        thinkMode: view?.thinkMode ?? "never",
        // 匿名统计档位（DEC-020）：必须回显生效值，否则下拉永远停在 daily。
        telemetryLevel: view?.telemetryLevel ?? "daily",
        // 决策历史（DEC-022）：服务端缺省 = 开。
        decisionsTabEnabled: view?.decisionsTabEnabled !== false,
        // 审批卡正文可读化（DEC-042 / DEC-043）：服务端缺省 = 开。
        approvalDetailReadable: view?.approvalDetailReadable !== false,
        // 子代理模型复用任务档位（DEC-137）：默认关。回显生效值。
        spawnModelUseTaskTiers: view?.spawnModelUseTaskTiers === true,
        // 危险权限申请交决策模型（DEC-089）：服务端缺省 = 关。
        // 用 `=== true` 而不是 `!== false`：这一项默认关，把 undefined
        // 折算成「开」会让首次进来就把界面画成已开启（而服务端其实没开）。
        dangerFullAccessDecider: view?.dangerFullAccessDecider === true,
        // 跟随服务端下发（DEC-030）：缺省 = 关。
        serverProvider: view?.serverProvider?.enabled === true,
        // 免费模型兜底：缺省 = 关。
        backupModel: view?.backupModel?.enabled === true,
        // 手动选中的免费通道 id（DEC-099）：缺省 = 空串 = 自动选最快的。
        // 用 `typeof === "string"` 而不是 `?? ""`：服务端没下发这个字段时
        // 写死空串会把用户存好的选择在第一次保存时清掉（与 tolerance 同款）。
        ...(typeof view?.serverProvider?.candidates?.chosenId === "string"
          ? { freeModelCandidate: view.serverProvider.candidates.chosenId }
          : {}),
        ...(typeof view?.tolerance?.level === "string" ? { tolerance: view.tolerance.level } : {}),
        // 任务档位（DEC-119）：服务端没下发整块时**不写进草稿**，否则在
        // status 尚未返回时改任何无关开关都会把已保存的模型组覆盖成空数组。
        ...(typeof view?.taskTierTiming === "string" ? { taskTierTiming: view.taskTierTiming } : {}),
        // 分派偏好（DEC-134）：与上面每一项同款——服务端没下发时**不写进草稿**，
        // 否则 status 尚未返回时改任何无关开关都会把已保存的偏好覆盖成默认档。
        ...(typeof view?.delegatePreference === "string"
          ? { delegatePreference: view.delegatePreference }
          : {}),
        ...(typeof view?.taskTierConfidenceFloor === "number" && Number.isFinite(view.taskTierConfidenceFloor)
          ? { taskTierConfidenceFloor: view.taskTierConfidenceFloor }
          : {}),
        ...(Array.isArray(view?.taskTierCriticalModels)
          ? { taskTierCriticalModels: [...view.taskTierCriticalModels] }
          : {}),

        ...(Array.isArray(view?.taskTierRegularModels)
          ? { taskTierRegularModels: [...view.taskTierRegularModels] }
          : {}),

        ...(Array.isArray(view?.taskTierToolModels)
          ? { taskTierToolModels: [...view.taskTierToolModels] }
          : {}),

        // 模型各 provider 一格：键就是 config.yml 里的字段名。
        ...rawModelsOf(view),
      };
    }

    /**
     * 由 `/status` 回显派生 provider 草稿。
     *
     * 与 `draftFromStatus` 同一个理由：这五个字段也在三处各写了一份，漏一项
     * 就是「保存后再打开，自定义地址 / 请求头自己变空」。模型**不在这里**——
     * 它跟模型行走（见 rawModelsOf）。
     */
    function providerDraftFromStatus(view) {
      return {
        provider: view?.provider ?? "systemone",
        customBaseUrl: view?.customBaseUrl ?? "",
        customEndpointStyle: view?.customEndpointStyle ?? "auto",
        customHeaders: view?.customHeaders ?? "",
        customApiKeyEnv: view?.customApiKeyEnv ?? "",
      };
    }

    /**
     * 由「当前值」拼出 `/config` 的 PUT patch。
     *
     * 与旧版「点保存」时提交的内容逐字一致，只是取值来源从渲染闭包换成了
     * `valuesRef`（setState 是异步的，自动保存必须读到刚改完的值）。
     *
     * @param values - `{ draft, providerDraft, keyInputs, storageDraft }`。
     * @param keyCommit - 用户明确提交密钥的 provider（失焦/回车），否则 null。
     * @param modelFields - 当前 provider 的字段（providerFieldsOf 结果，非 null）。
     * @param keyFields - 提交密钥的那个 provider 的字段；本次没提交时为 null。
     */
    function configPatchOf(values, keyCommit, modelFields, keyFields, customCommit) {
      const draft = values.draft;
      const provider = values.providerDraft;
      const patch = {
        enabled: draft.enabled === true,
        mode: draft.mode,
        // 思考模式总是提交：它是全局项（与 provider 无关），服务端还会再校验一次。
        thinkMode: draft.thinkMode ?? "never",
        // 匿名统计档位也总是提交——**但只在草稿里真的有这一项时**。
        //
        // 这一项此前同时漏在这里和服务端 PUT 白名单里，于是下拉能点、显示
        // 「已保存」，值却从来没落盘（用户以为关掉了统计，实际每天照发）。
        // 白名单补上了，但「无条件回填 daily」还有第二个坑：草稿一旦缺这一项
        // （历史上三处手写派生表时就漏过），改任何一个无关开关都会把
        // `telemetryLevel: daily` 一起写下去——**已关掉的隐私开关被一次无关
        // 保存重新打开**。所以这里与 tolerance 同款：拿不到字符串就不提交，
        // 宁可少写一次也不能替用户把开关打开。
        ...(typeof draft.telemetryLevel === "string" ? { telemetryLevel: draft.telemetryLevel } : {}),
        // 模型只写当前 provider 自己那一格（字段名叫什么由 fields 给）。
        // 混写会让「切过去再切回来」丢掉原值，也会把当前 provider 的模型名
        // 发给别的服务。
        [modelFields.modelField]: (draft[modelFields.modelField] ?? "").trim(),
        provider: provider.provider,
        customEndpointStyle: provider.customEndpointStyle ?? "auto",
        // 决策历史（DEC-022）：这个开关**总是**提交（不是「只在改过时提交」）。
        //
        // 为什么总是提交：它是「关掉就不再记录」的性质，服务端读到
        // 什么就按什么执行。若只在改动时提交，那么「服务端是关、界面显示关」
        // 之后用户碰别的字段触发一次保存，patch 里没有这个键，服务端仍
        // 保持关——这是对的；反过来「服务端是开、界面显示开」也没问题。
        // 真正需要小心的是**默认值**：服务端 DEFAULTS 是 true，配置文件里
        // 可能根本没有这一项。因此提交**生效值**（而不是 undefined），
        // 保证「界面上看到的状态」与「落盘的状态」永远一致。
        decisionsTabEnabled: draft.decisionsTabEnabled !== false,
        // 审批卡正文可读化（DEC-042 / DEC-043）：与决策历史同款——**总是**提交
        // 生效值。服务端 DEFAULTS 现在是 true，配置文件里可能没写这一项，
        // 「没写」等于「开」，所以这里必须按 `!== false` 折算：否则拨了开关也会
        // 因为 patch 里是这个键的 undefined 而被服务端当成没提交。
        approvalDetailReadable: draft.approvalDetailReadable !== false,
        // 危险权限申请交决策模型（DEC-089）：与上面同款——**总是**提交生效值。
        //
        // 这一项尤其不能静默失效：界面已经弹过风险提示、用户已经确认过，
        // 若 patch 里没有这个键，服务端什么都没写，用户会以为模型在替他把关。
        dangerFullAccessDecider: draft.dangerFullAccessDecider === true,
        // 子代理模型复用任务档位（DEC-137）：总是提交生效值（默认关）。
        // 与 dangerFullAccessDecider 同款：这是用户单独拨的开关，少了这一项
        // 就是「点了、界面显示已保存、一个 PUT 都不发」。
        spawnModelUseTaskTiers: draft.spawnModelUseTaskTiers === true,
        // 跟随服务端下发（DEC-030）：与上面的决策历史同款——**总是**提交
        // 生效值，而不是「只在改过时提交」。
        //
        // 为什么总是提交：服务端读到什么就按什么执行（开着就取下发值、关着
        // 就用本地手动配置）。若只在改动时提交，那么「服务端是关、界面显示关」
        // 之后用户碰别的字段触发一次保存，patch 里没有这个键，服务端仍保持关
        // ——这是对的；但配置文件里可能根本没有这一项（服务端默认关），
        // 提交 undefined 会让「界面显示的状态」与「落盘的状态」在一段时间内
        // 不一致。提交 `=== true` 得到的是确定的布尔值，两种状态都对得上。
        serverProvider: draft.serverProvider === true,
        // 免费模型兜底：与上面同款——**总是**提交生效值。它同样是「开着就
        // 会多网络行为」的选择，界面上看到什么就该落盘什么。
        backupModel: draft.backupModel === true,
        // 手动选中的免费通道（DEC-099）：**只在草稿里真的有这一项时**提交。
        //
        // 与 tolerance 同款理由：服务端没下发候选清单时草稿里就没有这一项，
        // 硬塞空串会把用户已经存好的「固定用某条」静默改回「自动」——而
        // 用户看不出任何变化（他以为自己只是改了个无关开关）。
        ...(typeof draft.freeModelCandidate === "string"
          ? { freeModelCandidate: draft.freeModelCandidate }
          : {}),
        // 人工审核比例（DEC-035）：与上面两个开关同款——**总是**提交生效值。
        //
        // 为什么总是提交：配置文件里可能根本没有这一项（服务端默认 `default`），
        // 提交 undefined 会让「界面显示的档位」与「落盘的档位」在一段时间内
        // 不一致。档位是离散字符串，回填一个确定的取值，两种状态都对得上。
        //
        // 没拿到服务端下发的档位元数据时（首帧、接口失败）**不提交**：
        // 此时 `draft.tolerance` 也是 undefined，硬塞一个 `default` 会把用户
        // 已经存好的「自治」覆盖掉——那正是「保存后档位回弹」的来源。
        ...(typeof draft.tolerance === "string" ? { tolerance: draft.tolerance } : {}),
        // 任务档位（DEC-119）：与 tolerance 同款——草稿里没有这一项就不提交，
        // 避免 status 未返回时把已保存的模型组/思考强度覆盖成空。模型组按行
        // 提交：去掉首尾空白与空行，剩下的交给服务端逐条校验（坏路由 400）。
        ...(typeof draft.taskTierTiming === "string" ? { taskTierTiming: draft.taskTierTiming } : {}),
        // 分派偏好（DEC-134）：与 tolerance 同款——草稿里没有这一项就不提交，
        // 避免 status 未返回时把已保存的偏好覆盖成默认档。
        ...(typeof draft.delegatePreference === "string"
          ? { delegatePreference: draft.delegatePreference }
          : {}),
        ...(typeof draft.taskTierConfidenceFloor === "number" && Number.isFinite(draft.taskTierConfidenceFloor)
          ? { taskTierConfidenceFloor: draft.taskTierConfidenceFloor }
          : {}),
        ...(Array.isArray(draft.taskTierCriticalModels)
          ? {
              taskTierCriticalModels: draft.taskTierCriticalModels
                .map((item) => String(item ?? "").trim())
                .filter((item) => item.length > 0),
            }
          : {}),

        ...(Array.isArray(draft.taskTierRegularModels)
          ? {
              taskTierRegularModels: draft.taskTierRegularModels
                .map((item) => String(item ?? "").trim())
                .filter((item) => item.length > 0),
            }
          : {}),

        ...(Array.isArray(draft.taskTierToolModels)
          ? {
              taskTierToolModels: draft.taskTierToolModels
                .map((item) => String(item ?? "").trim())
                .filter((item) => item.length > 0),
            }
          : {}),

      };
      /**
       * 自定义 provider 列表（DEC-101 / DEC-108）：**只有用户动过列表才提交**。
       *
       * 早先的条件是 `length > 0`，本意是「草稿没有这一项就不提交」——硬塞一个
       * 空列表会把用户已经配好的条目整个清掉（「一次无关的保存毁掉全部自定义
       * provider」，比漏发严重得多）。但那个条件把两件事混成了一件：
       *
       *   - 草稿为空 **且** 用户没动过 → 服务端也没有条目，什么都不用发；
       *   - 草稿为空 **且** 用户刚把最后一条删了 → 必须发 `[]`，否则删除是
       *     静默无效的：界面上按钮消失，落盘的 `customProviders` 一个字节没变，
       *     下次打开又全回来（DEC-108 的真机症状）。
       *
       * 因此判据换成「列表与首次派生的那份是否不同」（`customDraftTouched`）：
       * 它由调用方算好传进来，因为「首次派生」那份只有持有 state 的分片知道。
       * 不传时保持旧行为（`length > 0`），老调用点逐字不变。
       *
       * 提交的是**规范化投影**的 JSON：服务端回显会补默认值（label / apiKeyEnv
       * / endpointStyle）并附运行时字段（valid / keyConfigured），直接序列化
       * 原始草稿会把那些噪声一并写回 yml。
       */
      const customList = values.customDraft;
      const customTouched = values.customDraftTouched === true;
      if (Array.isArray(customList) && (customList.length > 0 || customTouched)) {
        patch.customProviders = serializeCustomList(customList);
      }
      /**
       * 自定义条目的密钥：只有用户明确提交（失焦 / 回车）时才带上。
       *
       * 与内置 provider 的 keyCommit 同一条规则：密钥不随防抖走，否则打字
       * 途中每停一下都会把半截 key 写进凭据文件。走 `customProviderKeys`
       * 通道（entryId → 明文），服务端按条目自己的 apiKeyEnv 落盘。
       */
      if (customCommit !== null && customCommit !== undefined) {
        const raw = (values.keyInputs[customCommit] ?? "").trim();
        if (raw.length >= 10) patch.customProviderKeys = { [customCommit]: raw };
      }
      // 保存位置：只在用户改过时才提交，避免每次保存都覆盖。
      if (values.storageDraft !== null && values.storageDraft !== undefined) {
        patch.keyStorage = values.storageDraft;
      }
      // 密钥：只有用户明确提交（失焦 / 回车）且长度够时才带上。
      // 否则打字过程中每停一下都会把半截 key 写进凭据文件。
      //
      // 写到哪一格按**提交时的 provider**（keyCommit）而不是当前选中的 provider：
      // 提交与落盘之间可能隔了几百毫秒（防抖、上一次保存还在飞），期间用户
      // 完全可以切走。按当前选中项写，就会把硅基流动的 key 存进 systemone 的
      // 格子——正是「存了 key 却说没配 key」的来源。
      if (keyCommit !== null && keyCommit !== undefined && keyFields !== null) {
        const raw = (values.keyInputs[keyCommit] ?? "").trim();
        if (raw.length >= 10) patch[keyFields.keyField] = raw;
      }
      return patch;
    }

    /**
     * patch 是否真的与服务端当前状态不同。
     *
     * 自动保存会频繁调用：不做这个比较，用户改一个决策点也会重写一次
     * config.yml（白改 mtime、白触发一次热加载）。比较对象是 status 回显，
     * 也就是「服务端认为的值」——与旧版「保存按钮的可用条件」同一语义。
     *
     * @param patch - `configPatchOf` 拼出的 patch。
     * @param view - `/status` 回显（缺字段时用安全默认）。
     */
    function patchDiffersFromServer(patch, view, fields) {
      const pairs = [
        ["enabled", view.enabled === true],
        ["mode", view.mode ?? "shadow"],
        ["thinkMode", view.thinkMode ?? "never"],
        // 匿名统计档位：与生效值比，否则改档位不会触发保存。
        ["telemetryLevel", view.telemetryLevel ?? "daily"],
        ["provider", view.provider ?? "systemone"],
        ["customBaseUrl", view.customBaseUrl ?? ""],
        ["customEndpointStyle", view.customEndpointStyle ?? "auto"],
        ["customHeaders", view.customHeaders ?? ""],
        ["customApiKeyEnv", view.customApiKeyEnv ?? ""],
        ["keyStorage", view.keyStorage ?? "credentials"],
        // 决策历史（DEC-022）：与服务端的生效值比。服务端回传的是
        // `cfg.decisionsTabEnabled !== false` 这种**生效值**（不是原值），
        // 因此这里与它比是对的。
        ["decisionsTabEnabled", view.decisionsTabEnabled !== false],
        // 审批卡正文可读化（DEC-042 / DEC-043）：同样是生效值比较（缺省 = 开），
        // 否则拨了开关不触发保存。
        ["approvalDetailReadable", view.approvalDetailReadable !== false],
        // 跟随服务端下发（DEC-030）：与服务端回传的**生效值**比（服务端回
        // `enabled === true` 归一化后的布尔值），否则拨开关不会触发保存。
        ["serverProvider", view.serverProvider?.enabled === true],
        // 免费模型兜底：与服务端回传的生效值比，否则拨开关不触发保存。
        ["backupModel", view.backupModel?.enabled === true],
        // 手动选中的免费通道（DEC-099）：与上面同款——漏了这一行的后果是
        // 「点了按钮、界面显示已保存、一个 PUT 都不发」，下次 /status 回显
        // 又画回原来那条。选完就失效是这一类问题里最难自查的一种。
        ["freeModelCandidate", view.serverProvider?.candidates?.chosenId ?? ""],
        // 人工审核比例（DEC-035）：与服务端的生效值比，否则点滑块不触发保存。
        ["tolerance", view.tolerance?.level ?? "default"],
        // 危险权限申请交决策模型（DEC-089；比较项本身由 DEC-093 补）：与服务端生效值比（缺省 = 关）。
        //
        // 这一行漏掉的后果与上面每一行同款，而且更彻底：这个字段是用户**单独**
        // 拨的一个开关，拨它时别的字段一个都没变——少了这一项，
        // `patchDiffersFromServer()` 会判定「没有变化」，于是**一个 PUT 都不发**，
        // 状态行还显示「已保存」；下次从 /status 回显就又画成关。
        // 真机症状就是「打开后去别的页面再回来，发现又是关闭的」。
        ["dangerFullAccessDecider", view.dangerFullAccessDecider === true],
        // 子代理模型复用任务档位（DEC-137）：与服务端生效值比，否则拨了开关
        // 也不触发保存。
        ["spawnModelUseTaskTiers", view.spawnModelUseTaskTiers === true],
        // 任务档位（DEC-119）：三个字符串项与下方三个数组项都登记，漏一项
        // 就是「改了控件、界面显示已保存、一个 PUT 都不发」。
        ["taskTierTiming", view.taskTierTiming ?? "turn"],
        // 分派偏好（DEC-134）：漏了这一行的后果与 dangerFullAccessDecider 同款——
        // 用户只拨了这一个控件，`patchDiffersFromServer()` 会判定「没有变化」，
        // 于是**一个 PUT 都不发**，状态行却显示「已保存」。
        ["delegatePreference", view.delegatePreference ?? "default"],
        ["taskTierConfidenceFloor", view.taskTierConfidenceFloor ?? 0.35],

        // 模型字段逐格比较：键就是 config.yml 里的字段名（rawModels 下发）。
        // 用一张表而不是逐个 provider 写死，新增预设才不用改这里——漏一格
        // 的后果是「改了模型却不触发保存」。
        ...Object.entries(rawModelsOf(view)),
      ];
      for (const [key, server] of pairs) {
        if (Object.hasOwn(patch, key) && String(patch[key] ?? "") !== String(server ?? "")) return true;
      }
      // 任务档位的三个模型组是数组：逐个元素比较（String(array) 用逗号拼接，
      // 路由文本本身不含逗号但这样比较更直接，也不受数组长度变化影响）。
      for (const key of ["taskTierCriticalModels", "taskTierRegularModels", "taskTierToolModels"]) {
        if (!Object.hasOwn(patch, key)) continue;
        const serverList = Array.isArray(view[key])
          ? view[key].map((item) => String(item ?? "").trim()).filter((item) => item.length > 0)
          : [];
        const patchList = Array.isArray(patch[key]) ? patch[key] : [];
        if (
          patchList.length !== serverList.length
          || patchList.some((item, index) => item !== serverList[index])
        ) {
          return true;
        }
      }
      /**
       * 自定义 provider 列表：与服务端回显的**规范化投影**比较。
       *
       * 直接比 JSON 字符串会永远不相等——服务端回显带 `valid` / `error` /
       * `keyConfigured` 这些算出来的字段，而 patch 里只有落盘字段；
       * 补默认 `label` / `apiKeyEnv` 之后比，才能让「没改动」真的不发包。
       * 少这一条的表现是自动保存无限循环（每帧都判定「有变化」）。
       */
      if (Object.hasOwn(patch, "customProviders")) {
        const serverList = Array.isArray(view.customProviders) ? view.customProviders : [];
        if (patch.customProviders !== serializeCustomList(serverList)) return true;
      }
      // 密钥字段一出现就代表「有新 key 要写」：服务端只回传掩码，没法比较，
      // 而且重复写同一个 key 是无害的（幂等覆盖）。字段名由服务端下发。
      // 自定义条目的 key 走 customProviderKeys 通道，同样「一出现就要写」。
      if (
        patch.customProviderKeys !== undefined
        && Object.keys(patch.customProviderKeys).length > 0
      ) return true;
      return typeof fields.keyField === "string" && fields.keyField.length > 0
        && Object.hasOwn(patch, fields.keyField);
    }

    /**
     * 千分位分组。
     *
     * 不用 `toLocaleString()`：它的分组与分隔符随运行环境的 locale 变
     * （Node 与 Electron 的默认 locale 未必一致），同一份数据在两个地方
     * 显示成两种数字，正是最难核对的那类问题。
     */
    function groupDigits(value) {
      const n = Number(value ?? 0);
      if (!Number.isFinite(n)) return "0";
      return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
    }

    /**
     * 毫秒的可读化。
     *
     * 「1067032ms」没法读，而统计里时间跨度正好横跨毫秒到分钟量级，
     * 所以按量级切换单位；小于 1 秒保留 ms（那正是本插件关心的粒度）。
     */
    function formatMs(value) {
      const n = Number(value ?? 0);
      if (!Number.isFinite(n) || n <= 0) return "0ms";
      if (n < 1000) return `${Math.round(n)}ms`;
      if (n < 60000) return `${Math.round(n / 100) / 10}s`;
      return `${Math.floor(n / 60000)}m ${Math.round((n % 60000) / 1000)}s`;
    }

    /**
     * trial 答案（noul，0–1）显示成两位小数。
     *
     * 刻意**不用百分数**：noul 是端点给的分数，不是校准过的概率；写成 91%
     * 会让用户以为它有概率含义。两位小数只是把 API 里那个数原样摊开。
     */
    function formatScore(value) {
      const n = Number(value);
      if (!Number.isFinite(n)) return "";
      return n.toFixed(2);
    }

    /** 比例（0–1）显示成百分数；一位小数足够，再多就是假精确。 */
    function formatRatio(value) {
      const n = Number(value ?? 0);
      if (!Number.isFinite(n) || n <= 0) return "0%";
      return `${Math.round(n * 1000) / 10}%`;
    }

    /** ISO 串显示成本地「MM-DD HH:mm」，让用户看见预设解析成的真实边界。 */
    function formatLocalTime(iso) {
      const ms = Date.parse(String(iso ?? ""));
      if (Number.isNaN(ms)) return "";
      const d = new Date(ms);
      const pad = (v) => String(v).padStart(2, "0");
      return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    }

    /**
     * ISO 串显示成本地「YYYY-MM-DD HH:mm:ss」，给决策历史的「时间」列用。
     *
     * 与上面的 `formatLocalTime` 是两个用途：那个渲染统计页的区间边界（分钟
     * 粒度足够），这个渲染逐条决策的流水——**必须带秒**，因为同一次工具调用
     * 链里的几条决策可能落在同一分钟，省掉秒会让它们看起来同时发生。
     *
     * 为什么要专门写一个：这里原来只是把 ISO 串切一刀
     * （`ts.replace("T"," ").replace(/\.\d+Z$/,"")`），看着像本地时间，其实
     * 显示的是 **UTC 挂钟**——用户看到的时间与自己差 8 小时（2026-11-03 反馈
     * 「时间是 UTC，切换为运行环境本地时间」）。ISO 串必须经 `Date` 解析后
     * 用本地取值器渲染，才真的是本地时间。
     */
    function formatLocalDateTime(iso) {
      const ms = Date.parse(String(iso ?? ""));
      if (Number.isNaN(ms)) return "";
      const d = new Date(ms);
      const pad = (v) => String(v).padStart(2, "0");
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} `
        + `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    }

    /**
     * 毫秒时间戳显示成本地「MM-DD HH:mm」。
     *
     * 与 `formatLocalTime` 同一显示习惯，区别只在入参：那个收 ISO 串
     * （统计区间的服务端值），这个收毫秒数（服务端下发值的 `fetchedAt`）。
     * 不引任何日期库：两个 `pad` 就够了。
     */
    function formatLocalMs(ms) {
      const n = Number(ms);
      if (!Number.isFinite(n) || n <= 0) return "";
      const d = new Date(n);
      const pad = (v) => String(v).padStart(2, "0");
      return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    }

    /**
     * 免费通道测速档位的中文名（DEC-099）。
     *
     * 三档的含义差别是**证据强度**，不是「三种测速方式」，所以标签写成
     * 「测到什么程度」而不是「用什么测的」：
     *   trial  真的答出了一道决策题（最可信）
     *   models 能列出模型（端点活着、鉴权也对）
     *   ping   只有 HTTP 层面的连通（可能是 401/404）
     *   failed 探测失败
     *   unknown 还没测过
     *
     * 无法识别的档位原样回显而不是猜一个：猜错会让用户以为测通了。
     */
    function tierLabelOf(tier) {
      const key = String(tier ?? "");
      if (key === "trial") return t("已试答");
      if (key === "models") return t("可列模型");
      if (key === "ping") return t("仅连通");
      if (key === "failed") return t("失败");
      if (key === "unknown") return t("未测速");
      return key.length > 0 ? key : t("未测速");
    }

    /** 可排序表头：点击切到该字段，再点切换升降序。 */
    function sortableTh(column, filter, setFilter) {
      const active = filter.sort === column.key;
      return h(
        "th",
        {
          key: column.key,
          // 排序表头只给出语义与类名，颜色/字号/内边距一律在样式源里：
          // 统计页的表格与配置页同属 `de-settings` 作用域（DEC-085）。
          className: active ? "de-stats__th de-stats__th--active" : "de-stats__th",
          title: t("按「{label}」排序", { label: column.label }),
          onClick: () => {
            setFilter({
              ...filter,
              sort: column.key,
              dir: active && filter.dir === "desc" ? "asc" : "desc",
            });
          },
        },
        column.label + (active ? (filter.dir === "desc" ? " ↓" : " ↑") : ""),
      );
    }

    /**
    * 裁决词 → 颜色。
    *
    * 颜色只是辅助：**不能只靠颜色区分**（色觉障碍用户看不到）。因此每个裁决词
    * 本身也写在标签里，颜色只是让它一眼可辨。
    *
    * 配色规则（用户要求「区分大一些」，2026-11-03）：
    *
    *   1. **一个裁决词一个色相**，不再让 delegate / allow / keep 共用绿色、
    *      stop / inline / skip 共用灰色——共用色相时「扫一眼」读不出区别，
    *      而这个页面的全部用途就是扫一眼看出哪几次被拦了。
    *   2. **语义上靠近的放同族色**：放行类（allow / keep / delegate）落在
    *      绿—青—蓝这一段，改写行为类（switch / redirect / advise / prune /
    *      summarize / continue）落在紫—粉段，中性不动作（stop / inline /
    *      skip / translate）落在灰—棕段，`ask` / `deny` / `degraded` 三个
    *      「要人看一眼」的独占橙 / 红 / 主文本色。
    *   3. **全部取 400–500 明度的浅色**：面板常年跑在深色主题上，深色在这个
    *      底上等于看不见。
    *
    * `degraded` 特例：用户要的是「黑色」，但纯黑在深色主题下不可读。这里用
    * 主题的**主文本色令牌**——浅色主题下它就是黑，深色主题下自动翻成浅色，
    * 语义（最中性、不带任何色相的一种状态）保住，可见性也保住。
    */
    const VERDICT_COLORS = {
      // —— 放行族 ——
      allow: "#22c55e",            // 绿：通过
      keep: "#2dd4bf",             // 青绿：保留原模型
      delegate: "#3b82f6",         // 蓝：交给主模型
      // —— 改写行为族 ——
      switch: "#0ea5e9",           // 天蓝：换模型
      redirect: "#8b5cf6",         // 紫：改用别的技能
      advise: "#d946ef",           // 品红：建议分派
      prune: "#a3e635",            // 黄绿：只裁剪工具结果
      summarize: "#fb923c",        // 浅橙：走摘要压缩
      continue: "#c084fc",         // 淡紫：续一轮
      translate: "#f472b6",        // 粉：需要翻译
      // —— 中性：什么都不改 ——
      stop: "#94a3b8",             // 灰蓝：收束本轮
      inline: "#9ca3af",           // 灰：自己接着做
      skip: "#eab308",             // 黄：跳过（不检索 / 不翻译）
      // —— 要人看一眼的三种 ——
      ask: "#f59e0b",              // 橙：升级人工确认
      deny: "#ef4444",             // 红：拦截
      degraded: "var(--dsw-alias-label-primary, #111111)", // 主文本色（浅色主题=黑）
    };

    /** 裁决词的兜底颜色：未登记的词用它，不至于看起来像出了错。 */
    const DEFAULT_VERDICT_COLOR = "#64748b";

    /**
     * 裁决词 → 中文名。
     *
     * 裁决词是**机器词**：`action` 字段写进明细文件、上报遥测、出现在
     * `detail` 的原因串里，全都是这个英文词。界面此前把它**原样**摆在
     * 「裁决」列，于是中文界面里这一列整片是英文（`delegate` / `inline` /
     * `advise` …），而它左右两列都是中文——中文用户读这张表时，最需要
     * 一眼读懂的恰恰就是这一格。
     *
     * 做法：**只在渲染边界换成中文**，数据一个字节都不动。
     *
     *   - 中文名同时登记进 `EN_LABELS`（值 = 机器词本身），所以英文界面
     *     经 `tr()` 翻回的正是原来那个词——英文界面与改前逐字一致，
     *     「英文零中文」那条断言不受影响。
     *   - 原始机器词仍然挂在 `title` 上：要对照明细文件、日志或
     *     `/session-decisions` 响应时，鼠标停上去就是那个词。
     *   - 词表与 `VERDICT_COLORS` 一一对应（同 16 个词），
     *     `test/client-decisions-view.test.js` 断言两表键集相同——
     *     新增裁决词时漏了哪一张表都会立刻变红，而不是悄悄掉回英文。
     *
     * 中文名沿用 `VERDICT_COLORS` 注释里那套说法（「交给主模型」「自己接着做」
     * 「改用别的技能」…），不另发明一套术语：那张注释已经是这套词的口径。
     */
    const VERDICT_LABELS = {
      // —— 放行族 ——
      allow: "照常放行",
      keep: "保留原模型",
      delegate: "交给主模型",
      // —— 改写行为族 ——
      switch: "换模型",
      redirect: "改用别的技能",
      advise: "建议分派",
      prune: "裁剪结果",
      summarize: "摘要压缩",
      continue: "续一轮",
      translate: "翻译",
      // —— 中性：什么都不改 ——
      stop: "收束本轮",
      inline: "自己接着做",
      skip: "跳过",
      // 让位（DEC-045）：这一轮在等用户决定，插件主动退出，不代替用户选。
      defer: "让位给用户",
      // —— 要人看一眼的三种 ——
      ask: "转人工确认",
      deny: "拒绝执行",
      // 与「标记」列的「已降级」刻意不同词：那一列说的是**这次请求**降级了，
      // 这一格说的是**这次根本没有裁决**（统计里它进「未裁决」那一格）。
      degraded: "降级未裁决",
    };

    /**
     * 一条明细记录的稳定标识。
     *
     * 服务端（`DecisionStore.readForSession`）一定会补齐 `id`，这里再兜一层，
     * 防止夹具或老服务端没带。
     *
     * **不能用 `seq` 当标识**：它只是服务端的**进程内**计数器，DSH 每重启一次
     * 就从 1 重数——实测用户的明细文件里 307 条记录只有 119 个不同的 `seq`。
     * 拿它当 React `key` 会造成重复 key，事件处理器被对到错的行上：真机现象
     * 就是「点第二个，展开的是第三个」（2026-11-03）。
     */
    function entryIdOf(entry, index) {
      if (typeof entry?.id === "string" && entry.id.length > 0) return entry.id;
      return `${entry?.ts ?? ""}#${entry?.seq ?? index}`;
    }

    /**
     * 决策历史表格的列定义。
     *
     * `key` 同时是**排序键**与 React key 的一部分，`label` 走 `t()`。
     * 每一列都可点：用户要的是「表头每一个都能排序」。
     */
    const DECISION_COLUMNS = [
      { key: "ts", label: "时间" },
      { key: "point", label: "决策点" },
      { key: "provider", label: "提供方" },
      { key: "model", label: "模型" },
      { key: "action", label: "裁决" },
      { key: "latencyMs", label: "耗时" },
      // 「内容」列回答的是**这次到底存没存内容**：有内容(1) → 只有元数据(0)。
      //
      // 它此前渲染的是「缓存命中 / 已降级」标记——表头叫「内容」，排的却又是
      // 有没有内容，名与实与排序键三样对不上（DEC-028 也把这两件事混写了）。
      // 缓存/降级标记是**另一件事**，单独给一列「标记」（DEC-029）。
      { key: "capture", label: "内容" },
      // 「标记」列：缓存命中 / 已降级。排序值按状态分组（无 → 已降级 → 缓存），
      // 让「哪几次花了钱、哪几次是降级放行」各自聚在一起。
      { key: "flags", label: "标记" },
    ];

    /** 取一条记录在某一列上的排序值。 */
    function decisionSortValue(entry, key, pointLabels) {
      switch (key) {
        case "ts":
          return String(entry?.ts ?? "");
        case "point": {
          const id = String(entry?.point ?? "");
          // 按**显示名**排，不按内部 id：用户看到的是中文名，
          // 按 id 排会出现「工具授权 / 检索必要性 / 轮次延续」乱序。
          return String(pointLabels[id] ?? id);
        }
        case "provider":
          return String(entry?.provider ?? "");
        case "model":
          return String(entry?.model ?? "");
        case "action": {
          const word = String(entry?.action ?? "");
          // 按**显示名**排，不按机器词：这一列现在写的是中文，按英文词排
          // 会出现「放行类被 adv/allow/deny 的字母序打散」。与「决策点」列同
          // 一口径；机器词未登记时退回原词，不会排成空串。
          return String(VERDICT_LABELS[word] ?? word);
        }
        case "latencyMs":
          return Number(entry?.latencyMs) || 0;
        case "capture":
          return entry?.capture === "meta" ? 0 : 1;
        case "flags":
          // 无 = 0 / 已降级 = 1 / 缓存命中 = 2：升序把同一状态聚在一起。
          if (entry?.cached === true) return 3;
          if (entry?.backup === true) return 2;
          if (entry?.degraded === true) return 1;
          return 0;
        default:
          return "";
      }
    }

    /**
     * 按列排序记录。
     *
     * 同值时**退回时间升序、再退回原始顺序**：列表每 5 秒会被轮询刷新，
     * 如果同值行每次渲染都在彼此之间跳，用户读到一半就会串行。稳定的
     * 次级键比「看起来更随机」重要。
     *
     * 一个例外（DEC-044）：主键本身就是「时间」时，原始顺序这一档**跟着主键
     * 方向走**。`ts` 只到毫秒，同一毫秒里可以有好几条记录（存储层正是为此
     * 才留了进程内 `seq`）；默认降序时若把它们排成写入顺序升序，一批同时
     * 发生的记录就会与整列的方向反着。
     */
    function sortDecisionEntries(entries, sort, pointLabels) {
      const key = DECISION_COLUMNS.some((column) => column.key === sort?.key) ? sort.key : "ts";
      const direction = sort?.dir === "desc" ? -1 : 1;
      return entries
        .map((entry, index) => ({ entry, index }))
        .sort((left, right) => {
          const a = decisionSortValue(left.entry, key, pointLabels);
          const b = decisionSortValue(right.entry, key, pointLabels);
          const primary = typeof a === "number" && typeof b === "number"
            ? a - b
            : String(a).localeCompare(String(b));
          if (primary !== 0) return primary * direction;
          const byTime = String(left.entry?.ts ?? "").localeCompare(String(right.entry?.ts ?? ""));
          if (byTime !== 0) return byTime;
          return (left.index - right.index) * (key === "ts" ? direction : 1);
        })
        .map((item) => item.entry);
    }

    /**
     * 把任意值序列化成可读文本。
     *
     * 循环引用之类的问题不该让整页崩掉——序列化失败时给一句话说明。
     */
    function safeJson(value) {
      try {
        return JSON.stringify(value, null, 2);
      } catch {
        return String(value);
      }
    }

    /**
     * 审批卡正文：接管宿主的 `conversation.approval.detail` 槽位（DEC-042）。
     *
     * ## 宿主原来给了什么
     *
     * 审批卡上，标题下面是宿主的 `ApprovalCommand` 渲染的一块等宽文本：它按
     * `callId` 从 chat 快照里找到那次工具调用，取出 `args.command` **原样**
     * 显示。样式是 `word-break: break-all` 且**没有** `white-space: pre-wrap`，
     * 于是换行被折叠——一条十几行的 `python3 - <<'PY'` 会糊成一整块既不分行、
     * 也看不出在做什么的墙。截图里真实出现过。
     *
     * ## 我们接管后要做到的三件事
     *
     * 1. **摘要**：用 `summarizeCommand()` 把命令切成步骤，列出「这条命令有
     *    几步、其中几步是危险动作」。决策端点只有 choice / score / noul 三种
     *    题型、没有自由文本，所以这件事只能确定性做，不能问小模型。
     * 2. **原文保真**：展开态里显示的仍是 `args.command` 的**原文**，只是
     *    换行不再被折叠（`pre-wrap`）、长 token 不撑破容器（`break-word`）、
     *    并且限高滚动。摘要与原文不一致就是欺骗——用户按「允许」后真正执行
     *    的是原文。
     * 3. **默认收起**：卡片的默认高度从「满屏」降到几行，需要核对的人再展开。
     *
     * ## 为什么命令原文要自己从 chat 快照里捞
     *
     * 宿主是这么做的（`ApprovalCommand`：按 `callId` 找 `tool-call` 节点、
     * 取 `argsRaw` 再 `JSON.parse` 出 `command`）。我们注册在同一个 session
     * 作用域，`ctx.uiSession.provide({ hooks: ["chat"] })` 把 `useChat` 合成到
     * 每个 session-scope entry 上（`standardHookPropName("chat") === "useChat"`），
     * 所以这里拿得到**同一个**快照源。
     *
     * `useChat` 拿不到（宿主改版、或别的组合没有 chat）：不抛，退化成只显示
     * 摘要那一行占位——卡片照常能用，最坏情况等于原来什么都没做。
     *
     * @param props.callId - 本次审批关联的工具调用 id（宿主给的）。
     * @param props.useChat - session 作用域合成的 chat 快照选择器钩子。
     */
    function ApprovalDetailView(props) {
      const callId = typeof props?.callId === "string" ? props.callId : "";
      const useChat = props?.useChat;
      /**
       * 从 chat 快照里捞这条调用的命令原文。
       *
       * 与宿主 `commandOf()` 同一条路：遍历节点找 `callId` 匹配、`phase ===
       * "start"` 的 tool-call，解析 `argsRaw` 取 `command`。任何一步失败都返回
       * undefined——这是展示层，不能因为拿不到原文就把审批卡搞崩。
       */
      const readCommand = () => {
        if (callId.length === 0 || typeof useChat !== "function") return undefined;
        try {
          // 没有 useChat 的合成上下文时（例如 Node 渲染测试），宿主会直接
          // 把值传进来，这里统一次调用形态。
          const snapshot = useChat((value) => value);
          const nodes = snapshot?.nodes;
          if (nodes === null || typeof nodes !== "object" || typeof nodes.values !== "function") return undefined;
          for (const node of nodes.values()) {
            const root = node?.kind === "tool-call" ? node.data?.root : undefined;
            if (root === undefined || root.callId !== callId || "kind" in root || root.phase !== "start") continue;
            const args = JSON.parse(root.argsRaw);
            if (typeof args?.command === "string" && args.command.length > 0) return args.command;
          }
        } catch {
          return undefined;
        }
        return undefined;
      };
      const command = readCommand();
      /** 展开态：默认收起原文（DEC-042 的第三条）。 */
      const [open, setOpen] = react.useState(false);
      // 拿不到原文：什么都不改，把这一步交还给宿主的默认渲染。
      if (command === undefined) return null;

      const result = summarizeCommand(command);
      const parts = [];
      if (result.script === null) {
        parts.push(t("{steps} 个步骤", { steps: result.total }));
      } else if (result.script.kind === "heredoc") {
        parts.push(t("执行一段脚本（{lines} 行）", { lines: result.script.lines }));
      } else {
        parts.push(t("执行一段内联脚本（{lines} 行）", { lines: result.script.lines }));
      }
      if (result.danger !== null) {
        parts.push(t(" · 含 {count} 个危险动作", { count: result.dangerCount }));
      }
      if (result.truncated) {
        parts.push(t(" · 另有 {count} 个步骤未展开", { count: result.total - MAX_SUMMARY_STEPS }));
      }

      return h(
        "div",
        { style: S.approvalSummary },
        h(
          "div",
          { style: S.approvalSummaryLine },
          h("strong", null, t("命令摘要")),
          t("：{summary}", { summary: parts.join("") }),
        ),
        h(
          "div",
          { style: S.approvalSummaryLine },
          t("自动归纳，仅供参考；真正执行的是下方原文"),
        ),
        result.steps.length > 0 && !open
          ? h(
              "ul",
              { style: S.approvalStepList },
              result.steps.map((step, index) =>
                h(
                  "li",
                  { style: S.approvalStep, key: `step-${index}` },
                  h("span", { style: { opacity: 0.5 } }, `${index + 1}.`),
                  h("span", { style: S.approvalStepText }, step.text),
                  step.danger !== null
                    ? h("span", { style: S.approvalDanger }, t("含危险动作"))
                    : null,
                ),
              ),
            )
          : null,
        h(
          "button",
          {
            type: "button",
            style: S.approvalToggle,
            onClick: () => setOpen(!open),
          },
          open ? t("收起原文") : t("展开原文"),
        ),
        open ? h("div", { style: S.approvalRaw }, command) : null,
      );
    }

    /**
     * 决策历史视图（会话里的「决策历史」标签页）。
     *
     * 挂在 `conversation.view` 槽位上，与内置的「对话」「轨迹」并排。
     * 数据来自 `/api/decision-engine/session-decisions`——**按会话过滤**，
     * 因此这里只会看到本会话的记录。
     *
     * ## 为什么这个组件不引入类组件、也不依赖 error boundary
     *
     * 宿主把我们的组件渲染在**它自己的 React 树**里。一个抛异常的组件会
     * 把整个会话区搞挂——那比「决策历史显示不出来」严重得多。
     *
     * 因此这里不引入 `class extends React.Component`：本插件的测试桩只有
     * `createElement/useState/useCallback/useRef/useEffect/useMemo`，类组件
     * 会直接把 `test/client-ui.test.js` 与 `test/client-i18n.test.js` 打挂。
     * 改成「所有数据派生都包 try/catch + 渲染失败就退化成一张静态说明卡」，
     * 效果等价，且不破坏测试环境。
     *
     * @param props.sessionId - 当前会话 id（`conversation.view` 的标准 prop）。
     * @param props.pointLabels - 决策点 id → 中文名。
     */
    function DecisionsView(props) {
      const sessionId = typeof props?.sessionId === "string" ? props.sessionId : "";
      const [page, setPage] = react.useState(null);
      const [error, setError] = react.useState("");
      const [loading, setLoading] = react.useState(true);
      // 展开中的记录。值是该记录的 `id`（全局唯一），**不是 `seq`**——
      // seq 只是服务端的进程内计数器，跨重启会重复（见 `entryIdOf` 的注释）。
      const [expanded, setExpanded] = react.useState(null);
      /**
       * 决策点 id → 中文名，由**这个视图自己拉**（`/decisions` 已经在下发）。
       *
       * 为什么不从 props 拿：宿主并不给 `conversation.view` 传这个表，而我在
       * 注册时也没法带（注册发生在 `apply()`，那时还没有任何服务端数据）。
       * 曾经因此把 props 当来源、兜底成 `{}`，结果真机上芯片与「决策点」列
       * 显示的是 `turnStop` 这种**原始 id**，用户根本认不出是哪个决策点。
       * 视图自己拉一次即可，与页面其它部分用的是同一份服务端元数据。
       *
       * **序号即契约**：本文件的渲染测试按「第 n 个 useState」注入状态
       * （`SLOTS`），插在中间会把后面所有槽位挪位，测试会静默断言错对象。
       * 新增的状态一律**追加在末尾**（当前末位是 `newIds`，序号 9）。
       */
      const [labels, setLabels] = react.useState(props?.pointLabels ?? null);
      /**
       * 表格排序：`{ key, dir }`。**默认按时间降序**（最新一条在最上面）。
       *
       * `key` 是列标识（与表头的 `key` 一致），`dir` 是 `"asc"` / `"desc"`。
       *
       * 为什么默认降序（DEC-044，改掉原先的升序）：这个页面看的是「刚才发生了
       * 什么」——数据每 5 秒自己往上长，用户打开它的第一眼要的就是最近那次
       * 裁决。升序时最新记录在列表**底部**，而这里的滚动容器是 `maxHeight` +
       * 自己滚（见 `decisionsScroll`），首屏停在顶部：每次都得滚到底才看得到
       * 刚发生的事，而且新记录从视野下方冒出来，本身就看不见。降序 + 「新增行
       * 入场动画」才是同一个诉求的两半：新的东西出现在眼前，并且看得见它出现。
       *
       * 为什么排序放在**客户端**而不是让服务端排：这个页面读的是**单个会话**
       * 的最近几百条，数据早就在内存里了；再发一次请求去排同一批数据只会多
       * 一次延迟，而且排序方向一变就得重新取数（服务端那边是按时间取尾部的，
       * 排起来还要处理分页语义）。服务端只决定「取哪几百条」，怎么排是视图的事。
       *
       * **序号即契约**（与 `labels` 同理）：测试按 useState 序号注入，
       * 新的状态只能追加在末尾，不要插到它前面。
       */
      const [sort, setSort] = react.useState({ key: "ts", dir: "desc" });

      /**
       * 人工审核比例的本地草稿（DEC-035）。
       *
       * 与排序同一个理由受**序号即契约**约束：测试按 useState 序号注入，插在中间
       * 会把 `labels` / `sort` 之后的所有槽位挪位。
       *
       * 这里**没有**配置页那条自动保存链路（flush / 防抖 / 串行队列）：
       * 决策历史页只有一个控件需要落盘，为它搬一整套机制不值得。直接
       * PUT `/config`（那是对档位唯一的写入口），失败就把草稿退回服务端的值
       * 并显示原因——档位是「点一下就该马上生效」的东西，不能显示一个
       * 实际没落盘的状态。
       */
      const [toleranceDraft, setToleranceDraft] = react.useState(null);
      const [toleranceSaving, setToleranceSaving] = react.useState(false);
      const [toleranceError, setToleranceError] = react.useState("");
      /**
       * **这一批**里刚出现、需要播入场动画的记录 id（DEC-044）。
       *
       * 为什么是 state 而不是渲染时对着 `useRef` 现算：动画挂在**样式**上，样式
       * 活多久动画就播多久。渲染时现算等于「effect 登记完，下一次重绘就不再是新行」，
       * 而登记之后立刻会有一次重绘——整段入场动画被掐在头几帧里，用户看到的仍然
       * 是「行直接出现」。放在 state 上，这份标记**跟着这一批数据活到下一次取数
       * （5 秒后）**，中间无论宿主重绘多少次（切 tab、聊天区更新、翻排序、展开行）
       * 动画都不被打断；5 秒后动画早结束了，标记被下一批覆盖等于无事发生。
       *
       * **序号即契约**（与 `labels` / `sort` 同理）：测试按 useState 序号注入，
       * 这条目前是末位、序号 9——往后再加状态只能往它**后面**追加。
       */
      const [newIds, setNewIds] = react.useState(null);

      /**
       * 「已经取到过哪些记录」——新增判定的基线（DEC-044）。
       *
       * `null` = 还没建立基线，于是**首屏那一整批不动画**：动画说的是「这条是刚
       * 冒出来的」，而首屏的几十条没有一条是刚冒出来的，一起淡入只会变成一次整页
       * 闪动，谁也看不出哪条是新的。
       *
       * 用 `useRef` 而不是 `useState`：它只是取数之间的记忆，不该触发重渲染；
       * 而且**必须在 `load` 里同步更新**（不是在 effect 里事后补），否则同一次
       * 轮询里连着两次重绘会把同一批记录当成两次新增。
       */
      const seenIdsRef = react.useRef(null);

      const pointLabels = labels ?? props?.pointLabels ?? {};

      /**
       * 取一页记录，并**在这次取数里**算出哪些是新增的。
       *
       * 新增判定放在取数、而不是放在渲染里，是因为「新不新」是**这一批数据的属性**
       * （相对上一批多出来的那些），与这一帧怎么排、用户点没点都无关。
       */
      const load = react.useCallback(async () => {
        if (sessionId.length === 0) {
          setLoading(false);
          return;
        }
        try {
          const result = await call(`/session-decisions?sessionId=${encodeURIComponent(sessionId)}`);
          // 身份用 `entryIdOf`：与表格里 React key / 展开判定同一个口径，三处永远
          // 认同一个东西。兜底 id 带位置，所以「没有 id 也没有 seq」的手工记录可能
          // 偶发一次多余动画——只影响一行淡入，不影响任何正确性。
          const ids = (Array.isArray(result?.entries) ? result.entries : []).map(
            (item, index) => entryIdOf(item, index),
          );
          const baseline = seenIdsRef.current;
          const fresh = baseline === null ? [] : ids.filter((id) => !baseline.has(id));
          // 空批**不动**基线：还没取到数据（或这个会话本来就没记录）时把基线立成
          // 空集，等真数据到了就会把整批当成新增，首屏整页动画。
          if (ids.length > 0) seenIdsRef.current = new Set(ids);
          setNewIds(fresh.length > 0 && !prefersReducedMotion() ? fresh : null);
          setPage(result);
          setError("");
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : String(cause));
        } finally {
          setLoading(false);
        }
      }, [sessionId]);

      /**
       * 决策点名表拉一次即可（它是配置，不随会话变化）。
       *
       * 失败不报错：拿不到名表就退回显示原始 id——**功能仍然可用**，
       * 只是名字不好看。为一个「显示名」把整个页面判成错误是本末倒置。
       */
      react.useEffect(() => {
        if (props?.pointLabels !== undefined) return;
        let cancelled = false;
        void (async () => {
          try {
            const result = await call("/decisions");
            const map = {};
            for (const point of result?.points ?? []) {
              if (typeof point?.id === "string") map[point.id] = point.label ?? point.id;
            }
            if (!cancelled) setLabels(map);
          } catch {
            /* 拿不到名表就继续用原始 id */
          }
        })();
        return () => {
          cancelled = true;
        };
      }, [props?.pointLabels]);

      // 挂载即拉一次；之后按固定节奏补拉，让新产生的决策自己出现。
      //
      // 拉取失败**不重置**已有数据：一次网络抖动不该把用户正在看的记录清空。
      react.useEffect(() => {
        // 依赖键是 `load`，而 `load` 只在**换会话**时换身份（`useCallback` 的
        // 依赖就是 `sessionId`）——于是这里同时负另一件事：把新增判定的基线清空。
        // 不清的话，宿主复用同一个视图实例切到另一个会话时，那整页记录相对
        // 上一个会话全是「没见过的新行」，会一次全部淡入——正是首屏要避免的
        // 整页闪动。清空之后，新会话的第一批只登记、不动画，与刚打开时一致。
        seenIdsRef.current = null;
        void load();
        // 动态客户端 realm 里裸 setTimeout / setInterval 可能是会抛错的
        // 「教学陷阱」（见 dsh-retrace 的同类做法），因此定时器只走 window.*，
        // 没有 window 时退回 setTimeout。
        const schedule = typeof window !== "undefined" && typeof window.setInterval === "function"
          ? window.setInterval
          : setInterval;
        const timer = schedule(() => {
          void load();
        }, 5000);
        // 与 apply() 里那个兜底轮询同理：定时器不阻止进程退出，
        // 否则在 Node 测试环境里会挂着不退出。
        if (typeof timer?.unref === "function") timer.unref();
        return () => {
          // **从哪里借的定时器，就还给谁**：上面可能是 `window.setInterval`，
          // 这里却调全局 `clearInterval` 的话，两者在浏览器里恰好是同一个函数
          // 所以看不出问题，但在任何把 timer API 换成桩 / 沙箱对象的环境里
          // （测试、隔离 realm）就是「装得上、撤不掉」——旧回调一直活着，换会话
          // 之后新旧两个轮询同时在跑。
          const clear = typeof window !== "undefined" && typeof window.clearInterval === "function"
            ? window.clearInterval
            : clearInterval;
          if (typeof clear === "function") clear(timer);
        };
      }, [load]);

      /* ---------- 新增行的入场动画（DEC-044）：样式表与提前 return 之前的准备工作 ---------- */

      /** 本批记录（`page.entries` 原样，服务端按写入顺序给）。 */
      const entries = Array.isArray(page?.entries) ? page.entries : [];

      // keyframes 注进文档。放这里而不是渲染里：渲染是**纯函数**的位置，
      // 注样式表是副作用（且只在挂载时做一次）。
      react.useEffect(() => {
        ensureRowEnterCss();
        // 「人工审核比例」控件与配置页共用样式源（DEC-088）。本视图不在
        // .de-settings 外壳里，但 token 定义在 .de-tolerance 自己身上，
        // 注入同一份样式表就能拿到相同的线框按钮与选中反色。
        ensureCfgSectionCss();
      }, []);

      /**
       * 把一条记录渲染成行。
       *
       * **整体包 try/catch**：任何一条记录格式不对（老版本文件、手工改过）
       * 都不该让整页崩掉——跳过那一条即可。
       *
       * @param entry - 记录。
       * @param index - 在**当前顺序**里的位置（只用于 id 兜底）。
       * @param isNew - 这条是这一轮刚出现的（DEC-044）：叠一条入场动画。
       */
      const renderRow = (entry, index, isNew = false) => {
        try {
          // 行身份用 `id`（全局唯一），**不是 `seq`**（进程内计数器，重启后
          // 会与旧记录撞车）。重复 key 会让点击落到错的行上。
          const id = entryIdOf(entry, index);
          const action = typeof entry?.action === "string" ? entry.action : "";
          const color = VERDICT_COLORS[action] ?? DEFAULT_VERDICT_COLOR;
          const point = typeof entry?.point === "string" ? entry.point : "";
          const time = typeof entry?.ts === "string" ? entry.ts : "";
          // 本地时间（不是 UTC 挂钟）：见 formatLocalDateTime 的说明。
          const local = formatLocalDateTime(time);
          return h(
            "tr",
            {
              key: `row-${id}`,
              // 新增行叠一条入场动画；已有行**不带**这条样式，否则每 5 秒
              // 一次的整页重绘会变成整页闪动。
              style: isNew ? { ...S.decisionsRow, ...S.decisionsRowEnter } : S.decisionsRow,
              onClick: () => setExpanded(expanded === id ? null : id),
            },
            h("td", { style: S.decisionsTd }, local),
            h("td", { style: S.decisionsTd }, pointLabels[point] ?? point),
            h("td", { style: S.decisionsTd }, entry?.provider ?? ""),
            h("td", { style: S.decisionsTd }, entry?.model ?? ""),
            h(
              "td",
              { style: S.decisionsTd },
              action.length > 0
                ? h(
                    "span",
                    // `title` 留**原始机器词**：明细文件与遥测里就是它，
                    // 需要对照时停一下鼠标就能看到。
                    { style: S.decisionsVerdict(color), title: action },
                    VERDICT_LABELS[action] ?? action,
                  )
                : "",
            ),
            h("td", { style: S.decisionsTd }, `${Number(entry?.latencyMs) || 0}ms`),
            // 「内容」列：这次到底存没存内容。判据是 `capture` 字段——
            // `meta` 只可能来自超限裁剪（DEC-029 之后没有「只记元数据」的档位）。
            h(
              "td",
              { style: S.decisionsTd },
              entry?.capture === "meta" ? t("仅元数据") : t("有内容"),
            ),
            // 「标记」列：缓存命中 / 已降级（与「内容」是两件事，见 DECISION_COLUMNS）。
            //
            // 降级不能只写「已降级」：用户扫表时要能直接看出这次请求是 404 还是 401。
            // 这里把降级原因（detail，如 http-404 / auth-failed）与 HTTP 状态码一并写出；
            // 排序走 decisionSortValue 的 0/1/2 分组、不依赖本列文本，故不影响排序。
            // 失败原因也仍保留在展开后的详情里。
            h(
              "td",
              { style: S.decisionsTd },
              entry?.cached === true
                ? t("缓存命中")
                : entry?.backup === true
                  // 兜底：主模型失败后由免费模型答的。与「已降级」并列在同一列，
                  // 因为它回答的也是「这一行有什么特别」。
                  ? t("免费兜底")
                  : entry?.degraded === true
                  ? (() => { const dt = entry?.detail, st = entry?.status; const base = dt && String(dt).length > 0 ? t("已降级") + " · " + String(dt) : t("已降级"); return (typeof st === "number" && st > 0 && !(dt && String(dt).includes(String(st)))) ? base + " (HTTP " + st + ")" : base; })()
                  : "",
            ),
          );
        } catch {
          // 单条记录渲染失败：返回空行，不影响其余记录。
          return h("tr", { key: `bad-${index}` }, h("td", { style: S.decisionsTd }, "—"));
        }
      };

      /**
       * 展开后的详情：裁决原因、现场、问题、回答、分数。
       *
       * `entry.detail` 是**原始审计文本**（服务端写的中文原因），不是界面
       * 文案，因此**原样输出、不过 t()**——它是记录的一部分，翻译它等于
       * 篡改审计记录。这也是「英文界面零中文」断言里唯一允许残留中文的
       * 位置（它是数据，不是 UI）。
       */
      const renderDetail = (entry) => {
        try {
          const content = entry?.content ?? null;
          const scores = entry?.scores ?? null;
          const parts = [];
          if (entry?.detail !== undefined && String(entry.detail).length > 0) {
            parts.push(`${t("内容")}\n${String(entry.detail)}`);
          }
          if (content !== null && typeof content === "object") {
            if (content.state !== undefined) {
              parts.push(`${t("内容")}\n${safeJson(content.state)}`);
            }
            if (content.questions !== undefined) {
              parts.push(`${t("问题")}\n${safeJson(content.questions)}`);
            }
            if (content.answers !== undefined) {
              parts.push(`${t("回答")}\n${safeJson(content.answers)}`);
            }
          }
          if (scores !== null && typeof scores === "object") {
            parts.push(`${t("分数")}\n${safeJson(scores)}`);
          }
          // 只有**真的没有内容**时才说「只存了元数据」。判据是 `capture`
          // 字段与 content 是否存在——不能拿「parts 为空」当判据：一条只带
          // 裁决原因、没存 state 的记录不是「只有元数据」，直接说会误导。
          const metaOnly =
            entry?.capture === "meta" || (content === null || content === undefined);
          if (metaOnly) {
            parts.push(t("这条记录只保存了元数据（未保存决策内容）"));
          }
          return h("div", { style: S.decisionsDetail }, parts.join("\n\n"));
        } catch {
          return h("div", { style: S.decisionsDetail }, t("这条记录只保存了元数据（未保存决策内容）"));
        }
      };

      // `entries` 在上面「新增行的入场动画」那一节之前已备好（同一份 `page.entries`）。
      if (sessionId.length === 0) {
        return h(
          "div",
          { style: S.decisionsWrap },
          h("div", { style: S.decisionsEmpty }, t("该插件的决策历史已在设置里关闭")),
        );
      }

      /**
       * 人工审核比例（DEC-035）：**决策历史页也要有**。
       *
       * 为什么放在这个页面：用户是在这里看到「刚才又问我了」的，于是想调
       * 频率的那个瞬间就在这个页面。让他为此切到插件配置页，等于承认这两处
       * 说的是同一件事却要跳一次。
       *
       * 数据来自 `page.tolerance`（`/session-decisions` 下发，服务端与配置页
       * 用的是同一个 `tolerancePayload()`，因此两处永远一致）。
       *
       * 这里**直接 PUT `/config`**（档位唯一的写入口），不做防抖——点一下就是
       * 一次明确的决定，没有「打字打到一半」的中间态。
       */
      const currentTolerance = toleranceDraft ?? page?.tolerance ?? null;
      const toleranceBlock =
        currentTolerance === null || page?.tolerance === undefined || page?.tolerance === null
          ? null
          : h(
              "div",
              { style: { ...S.decisionsTolerance, key: "tolerance-panel" } },
              h(
                "div",
                { style: { display: "flex", alignItems: "baseline", gap: "8px" } },
                h(
                  "span",
                  { style: { fontSize: "12px", fontWeight: 600 } },
                  t("人工审核比例"),
                ),
                toleranceSaving
                  ? h("span", { style: { fontSize: "11px", opacity: 0.6 } }, t("保存中…"))
                  : null,
                toleranceError.length > 0
                  ? h(
                      "span",
                      { style: { fontSize: "11px", color: "#f87171" } },
                      toleranceError,
                    )
                  : null,
              ),
              ToleranceSlider({
                tolerance: page.tolerance,
                level: currentTolerance.level ?? page.tolerance.level,
                disabled: toleranceSaving,
                compact: true,
                onSelect: (level) => {
                  // 先落草稿（界面立刻跟手），再发请求；失败时退回服务端值。
                  setToleranceDraft({ ...page.tolerance, level });
                  setToleranceError("");
                  setToleranceSaving(true);
                  void (async () => {
                    try {
                      await call("/config", {
                        method: "PUT",
                        headers: { "content-type": "application/json" },
                        body: JSON.stringify({ tolerance: level }),
                      });
                      // 成功后重新取一页：档位可能与服务端归一化的结果不同，
                      // 且校准信息（阈值、样本数）在档位切换后会变。
                      await load();
                    } catch (cause) {
                      setToleranceError(
                        t("保存失败：{error}", {
                          error: cause instanceof Error ? cause.message : String(cause),
                        }),
                      );
                      // 退回服务端值：不能显示一个实际没落盘的档位。
                      setToleranceDraft(null);
                    } finally {
                      setToleranceSaving(false);
                    }
                  })();
                },
              }),
            );

      /**
       * 头部 = 人工审核比例面板（DEC-036 之后**只剩**这一块）。
       *
       * 原先这里还有一排「会话 xxx · 共 N 条决策 · 刷新」——用户明确要求删掉
       * 整排：会话名对一个「只显示本会话」的页面是废话，条数每 5 秒自己变、
       * 刷新也有轮询兜着。删掉后列表直接顶到页首，纵向空间全留给记录。
       *
       * 一次包成 `header`（而不是几条返回路径各写一遍）：这个组件有四个
       * 提前 return（关闭 / 错误 / 加载中 / 空态），漏掉任何一处都会让滑块
       * 在某些状态下凭空消失——而「空态」恰恰是用户最想调低档位的那一刻。
       * 没有 tolerance 下发时整块不渲染，不留一个空的包裹层。
       */
      const header = toleranceBlock === null
        ? null
        : h(
            "div",
            { key: "toolbar" },
            toleranceBlock,
          );

      if (error.length > 0) {
        return h(
          "div",
          { style: S.decisionsWrap },
          header,
          h("div", { style: S.decisionsEmpty }, t("读取决策历史失败：{error}", { error })),
        );
      }
      if (loading && entries.length === 0) {
        return h("div", { style: S.decisionsWrap }, header, h("div", { style: S.decisionsEmpty }, "…"));
      }
      if (entries.length === 0) {
        return h(
          "div",
          { style: S.decisionsWrap },
          header,
          h("div", { style: S.decisionsEmpty }, t("本会话还没有决策记录")),
          h("div", { style: { ...S.decisionsEmpty, opacity: 0.5 } }, t("决策点都处于「关闭」时不会产生记录")),
        );
      }

      const rows = [];
      // 表格主体按**当前排序列**排；默认是「时间降序」（最新在上，DEC-044）。
      // 计数与展开判定都基于同一份顺序，避免出现「看的是排好的、
      // 点下去展开的是另一行」。
      const ordered = sortDecisionEntries(entries, sort, pointLabels);
      // 这一批里要播入场动画的记录（由 `load` 在取数时算出，与排序无关）。
      const newIdSet = new Set(Array.isArray(newIds) ? newIds : []);
      for (let index = 0; index < ordered.length; index += 1) {
        const entry = ordered[index];
        const id = entryIdOf(entry, index);
        rows.push(renderRow(entry, index, newIdSet.has(id)));
        // 展开的详情插在这条记录之后——表格里不能直接放 div，因此用
        // colspan 的行承载。
        //
        // 判定用的身份必须与 `renderRow` 里的**完全一致**（同一个 `entryIdOf`）：
        // 两处各算一套（曾经一处用 seq、一处用 index）就会出现「点这行、展开
        // 那行」的错位。
        if (expanded === id) {
          rows.push(
            h(
              "tr",
              { key: `detail-${id}` },
              h(
                "td",
                { style: { ...S.decisionsTd, whiteSpace: "normal", padding: "0 6px 8px" }, colSpan: 7 },
                renderDetail(entry),
              ),
            ),
          );
        }
      }

      return h(
        "div",
        { style: S.decisionsWrap },
        // 头部（人工审核比例）在滚动区之外：它不该跟着表格一起滚走。
        header,
        // 表头粘的就是这一层。它**一定会滚**（maxHeight 与父级高度无关），
        // 所以 `th { position: sticky }` 总能找到一个真正会滚的祖先，
        // 不必赌宿主那条链里有没有 `overflow:hidden`。
        h(
          "div",
          { style: S.decisionsScroll, key: "scroll" },
          h(
            "table",
            { style: S.decisionsTable },
            h(
              "thead",
              { key: "head" },
              h(
                "tr",
                { key: "tr" },
                // 每一列都可点排序。箭头只画在当前列上——否则「哪一列在起作用」
                // 只能靠猜。首次点某一列一律从**降序**起（DEC-044 与整页默认排序
                // 对齐）：时间列 = 最新在上，耗时列 = 最慢在上，文字列 = 从后往前。
                // 想反向再点一次。
                ...DECISION_COLUMNS.map((column) => {
                  const active = sort.key === column.key;
                  const arrow = active ? (sort.dir === "desc" ? " ↓" : " ↑") : "";
                  return h(
                    "th",
                    {
                      key: `th-${column.key}`,
                      style: S.decisionsTh,
                      title: t("按「{label}」排序", { label: t(column.label) }),
                      onClick: () => setSort(
                        active
                          ? { key: column.key, dir: sort.dir === "desc" ? "asc" : "desc" }
                          : { key: column.key, dir: "desc" },
                      ),
                    },
                    t(column.label) + arrow,
                  );
                }),
              ),
            ),
            h("tbody", { key: "body" }, rows),
          ),
          // 截断提示与文件路径放在表格之后、滚动区内：它们是表格的附注，
          // 跟着表格滚才自然（钉在外面会挤掉最后几行）。
          page?.truncated === true
            ? h("div", { style: S.statsNote }, t("还有更多记录没有显示"))
            : null,
          typeof page?.file === "string" && page.file.length > 0
            ? h("div", { style: S.meta }, t("记录文件：{path}", { path: page.file }))
            : null,
        ),
      );
    }

    /* ============================================================
     * 统计页的图型封装
     *
     * 这一层只做三件事，刻意不含任何统计口径：
     *   1. 把服务端给的字段**原样**喂给图型（不在这里重算、不四舍五入后再算）；
     *   2. 给每个图型一个可读的中文无障碍摘要（库默认是英文，读者会莫名其妙）；
     *   3. 统一尺寸与容器（统计页里图与数字并排，尺寸不一致会看到参差的基线）。
     *
     * 为什么不在渲染里内联 `charts.Sparkline({...})`：同一张图在统计页出现
     * 三处（走势、对比、节省），尺寸和摘要文案必须一致；散在三个地方写，
     * 改一次尺寸要改三处，很快就会有两处忘记改。
     * ============================================================ */

    /**
     * 图型容器：把图表包成一个 inline-flex 的中性盒子。
     *
     * `aria-hidden` **不加**——图型自己带 `role="img"` 与摘要，
     * 那是给读屏用户的正式内容，藏起来等于把图里的信息只留给看得见的人。
     */
    function chartBox(key, children, extra) {
      /**
       * **第三个参数只能是样式对象，不能是 React 元素。**
       *
       * 真机事故：这里曾被传入 `options.readout()` 返回的元素，`{...extra}`
       * 把元素展开进了 style，style 里出现 `type`/`props`/`children` 这些
       * 非法键。React 设置样式时抛 TypeError → 整棵树被卸载 → 用户看到的是
       * 「点一下统计页，连配置 tab 一起消失」的白屏。
       *
       * 下面这层防御把「误传元素」变成**可读的警告 + 忽略**，而不是让整页崩掉。
       * 它防的是同一类错误再次发生：任何把非样式对象塞进第三个参数的调用，
       * 都不会再拖垮整个页面。
       */
      let styles = extra ?? null;
      if (styles !== null && typeof styles === "object") {
        const looksLikeElement =
          Object.hasOwn(styles, "type") ||
          Object.hasOwn(styles, "props") ||
          Object.hasOwn(styles, "$$typeof");
        if (looksLikeElement) {
          try {
            console.warn(
              "[dsh-decision-engine] chartBox: extra must be a style object, got a React element — ignored.",
            );
          } catch {
            /* 忽略 */
          }
          styles = null;
        }
      }
      return h(
        "span",
        { key, className: "de-chart mc-theme", style: { ...S.chartBox, ...(styles ?? {}) } },
        children,
      );
    }

    /* ============================================================
     * 走势图几何：与 vendored microcharts 的内部布局逐位对齐
     *
     * 为什么这里要自己算坐标：区间上界常常延伸到未来（today → 次日 0 点、
     * month → 月末、year → 年末），尾部那批「还没到的时间」的桶恒为 0。
     * 过去与未来画成同一条同色同粗的实线，读者分不清哪段是真发生过的。
     * 做法是**只把过去段交给库**：未来点在 `data` 里置 `null`，库把非有限
     * 值当断点（线停在边界），hover 与键盘漫游也自动跳过未来的桶——没发生
     * 的时间不该给出「0 次」的读数。未来段由我们自己往 Sparkline 的
     * `children` 里塞一条 `<path data-mc-ink="muted">`。
     *
     * 虚线必须与实线**接在同一个点上**，所以坐标公式只能照抄库的那一套
     * （`le()` 布局 / `Nt()` 值域 / `it()` 缩放 / `g()` 取整 / `ee()` 拼路径）。
     *
     * 做错会怎样：这里与库的布局只要差一点，虚线就会与实线错位或整体平移，
     * 而错位表现为「图看着挺正常，就是两头接不上」——肉眼很难确认，人只会
     * 以为数据有问题。所以下面这几个函数**为可测而导出**（见文件末尾
     * `exports.sparkTrend*`）：`test/client-charts-chunk.test.js` 用**同一份
     * vendored 产物**渲染 Sparkline，把库自己算出的顶点与这里算出的逐位比对。
     * 将来重跑 `scripts/build-microcharts.mjs` 升级 microcharts、库改了 pad
     * 或抽稀规则时，那条测试立刻红，而不是让用户先看到错位的线。
     * ============================================================ */

    /** 库的 `g()`：坐标保留 2 位小数（非有限值原样返回，与库一致）。 */
    function sparkRound(value) {
      const rounded = Math.round(value * 100) / 100;
      return Number.isFinite(rounded) ? rounded : value;
    }

    /** 库的 `L()`：只有有限数字才算「有值」；null / NaN / Infinity 都是断点。 */
    function sparkHasValue(value) {
      return typeof value === "number" && Number.isFinite(value);
    }

    /** 库的 `X(v, fallback)`：宽高必须是正有限数，否则退回默认视口尺寸。 */
    function sparkSize(value, fallback) {
      return Number.isFinite(value) && value > 0 ? value : fallback;
    }

    /**
     * 库的 `Nt(values, zero)`：值域（缩放的两端）。
     *
     * 关键：**必须对原始序列算**，不能对 null 化之后的序列算。库会自动忽略
     * 非有限值，于是「未来段有几格」会改变过去段的形状——同一份数据在有无
     * 未来段时画出两种坡度，那比虚线缺席严重得多（读者的比较基准被偷偷改了）。
     *
     * @param values - 原始数值序列（含未来段）。
     * @param zero - 对应库的 `fill`（面积图必须从 0 起算，否则填色形状不对）。
     * @returns `[min, max]`；一个有限值都没有时是 `[0, 1]`。
     */
    function sparkDomain(values, zero) {
      let low = Infinity;
      let high = -Infinity;
      for (const value of values) {
        if (!sparkHasValue(value)) continue;
        if (value < low) low = value;
        if (value > high) high = value;
      }
      if (low === Infinity) return [0, 1];
      if (zero === true) {
        if (low > 0) low = 0;
        if (high < 0) high = 0;
      }
      if (low === high) {
        // 一条水平线：库给 ±half 的量程把它撑开，全 0 且需要基线时退到 [0, 1]。
        const spread = low === 0 ? 1 : Math.abs(low) * 0.5;
        return zero === true && low === 0 ? [0, spread] : [low - spread, high + spread];
      }
      return [low, high];
    }

    /**
     * 库的 `le()`：在我们这一支配置下（`label:"none"`、无 `band`、没有 label
     * 气泡 → `gutterRight = gutterTop = gutterBottom = 0`）的绘图盒与顶点。
     *
     * @param values - 原始数值序列（**含未来段**）：x 按全长排布，
     *   `n` 必须等于桶数，否则虚线与实线的顶点下标对不上。
     * @param options.width / options.height - 视口尺寸（先过 `sparkSize`）。
     * @param options.domain - 显式值域；不传时按 `sparkDomain(values, zero)`。
     * @param options.zero - 面积模式，只影响自动值域。
     * @returns 与库同序的点数组：`{x, y, value, index}`，非有限值处为 `null`。
     */
    function sparkTrendGeometry(values, options = {}) {
      const width = sparkSize(options.width, 80);
      const height = sparkSize(options.height, 20);
      const domain =
        Array.isArray(options.domain) && options.domain.length === 2
          ? [Number(options.domain[0]), Number(options.domain[1])]
          : sparkDomain(values, options.zero === true);
      const pad = 2;
      const x0 = pad;
      const x1 = width - pad;
      const yTop = pad;
      const yBottom = height - pad;
      const span = domain[1] - domain[0];
      const slope = (yTop - yBottom) / span;
      // 库的 `it()` 在斜率 / 跨度 / 起点任一不持限时整条缩放退化成中线
      // （水平序列或退化值域就是这种情形），这里必须做同样的判断。
      const flat =
        !Number.isFinite(slope) || !Number.isFinite(span) || !Number.isFinite(domain[0]);
      const valueToY = flat
        ? () => (yTop + yBottom) / 2
        : (value) => yBottom + (value - domain[0]) * slope;
      const count = values.length;
      const points = new Array(count);
      for (let index = 0; index < count; index++) {
        const value = values[index];
        if (!sparkHasValue(value)) {
          points[index] = null;
          continue;
        }
        points[index] = {
          x: sparkRound(count > 1 ? x0 + (index * (x1 - x0)) / (count - 1) : (x0 + x1) / 2),
          y: sparkRound(valueToY(value)),
          value,
          index,
        };
      }
      return { points, domain, width, height };
    }

    /**
     * 库的 `ee()`（linear 曲线）：把点串成 `d` 字符串。
     *
     * 分段规则照抄库的 `Yt()`：遇 `null` 收尾一段，**每段各起一个 `M`**，段内
     * 用 `" L"` 连接（分隔符就是字母 L 前面那个空格，不是逗号）。自己拼一套
     * 分隔符，浏览器会整条路径解析失败——表现是虚线根本不出现，且不报错。
     */
    function sparkTrendPath(points) {
      const segments = [];
      let current = [];
      for (const point of points) {
        if (point === null || point === undefined) {
          if (current.length > 0) segments.push(current);
          current = [];
          continue;
        }
        current.push(`${sparkRound(point.x)} ${sparkRound(point.y)}`);
      }
      if (current.length > 0) segments.push(current);
      return segments.map((segment) => `M${segment.join(" L")}`).join(" ");
    }

    /**
     * 把服务端下发的 `series.nowIndex` 收敛成一定能用的下标。
     *
     * `nowIndex` 是「第一个还没开始的桶」的下标，由服务端算好下发（时间运算
     * 只在一处出现，见 lib/stats.js 的 `futureStartIndex`）。
     *
     * 缺失 / 不是整数（字符串、NaN、Infinity、小数）/ 越界 → 一律返回 `length`，
     * 即「没有未来段」。这是**向后兼容的硬要求**：老的服务端响应里根本没有这个
     * 字段，界面必须和以前一模一样——既不能凭空画一段假虚线，也不能抛异常
     * （渲染期一抛就是整页白屏，DEC-056 那种事故）。
     */
    function sparkFutureIndex(nowIndex, length) {
      if (!Number.isInteger(nowIndex)) return length;
      return Math.min(Math.max(nowIndex, 0), length);
    }

    /**
     * 走势图（单指标随时间）。
     *
     * 空数据 / 全零时**不画图**：一条贴底的直线会被读成「一直很平稳」，
     * 而事实是「这段时间没有请求」。两种情况必须分开——这正是本插件
     * 在统计口径上反复强调的那条原则（0 与「无数据」不是一回事）。
     *
     * 未来段（`options.nowIndex` 起）画成淡色虚线：过去段交库时置 null 断掉，
     * 虚线段自己画，详见上面「走势图几何」那段注释。
     *
     * @param charts - 图表模块。
     * @param values - 与 buckets 等长的数值序列。
     * @param options.label - 中文指标名（用于摘要与标题）。
     * @param options.width - 视口宽（默认 260，统计页卡片内的一整行）。
     * @param options.nowIndex - 服务端下发的「第一个还没开始的桶」下标；缺省时完全没有未来段。
     */
    function renderTrend(charts, values, options) {
      const series = Array.isArray(values) ? values : [];
      const hasData = series.some((value) => Number(value) > 0);
      if (hasData !== true) {
        return h(
          "div",
          { key: `trend-empty/${options.label}`, style: S.chartEmpty },
          t("{label}：本区间没有数据", { label: options.label }),
        );
      }
      /**
       * 每个点的**时间标签**。
       *
       * 交互版的图型支持 `labels`：把「第几个点」说成「几点几分」而不是
       * 「第 7 个点」。没有它，hover 读数只会念一个没有信息量的序号——
       * 而读者真正想知道的是「那个尖峰是几点的事」。
       *
       * 桶键形如 `2026-11-10T14`（小时）、`2026-11-10`（天）、`2026-11`（月），
       * 这里统一缩成「14时」「10日」「11月」这类短标签——viewBox 只有 260px
       * 宽，长时间戳放不进读数气泡。
       */
      const labels = (Array.isArray(options.buckets) ? options.buckets : []).map((key) =>
        shortBucketLabel(key),
      );
      const width = options.width ?? 260;
      const height = options.height ?? 34;
      // 库的 `fill` 同时是它的 `zero`：面积图的基线必须是 0，值域才会把 0 收进去。
      const zero = options.fill === true;
      const length = series.length;
      const futureFrom = sparkFutureIndex(options.nowIndex, length);
      /**
       * 只有 `1 <= futureFrom < length` 才切分过去 / 未来。
       *
       * - `futureFrom === length`（含字段缺失、非法值）：没有未来段，行为与
       *   以前**逐字节相同**，这是向后兼容的那条路。
       * - `futureFrom === 0`：整段都在未来，一个「已发生」的点都没有。虚线段
       *   的规矩是**从最后一个已发生的点起笔**，这里没有起笔点；退回旧行为
       *   而不是凭空造一个起点、也不把整张图画成虚线——区间都已经过去时读者
       *   要的是形状，「全是虚的」既不成立也没有信息量。
       * - `length <= 1`：单个点谈不上「段」，切了只是把一个点改画成两种线型。
       */
      const splitFuture = length > 1 && futureFrom >= 1 && futureFrom < length;
      const futureCount = splitFuture ? length - futureFrom : 0;
      /**
       * 交给库的序列：未来索引处置 `null`。
       *
       * 库把非有限值当断点，所以实线停在边界；同时 `onActive` 的候选点集合里
       * 只剩过去的桶，hover 与键盘漫游**自动跳过**未来的桶（没发生的时间不该
       * 给出「0 次」的读数）——这两条都是我们要的副作用。
       * 不复制、不 null 化时（`splitFuture === false`）连数组都不新建。
       */
      const data = splitFuture
        ? series.map((value, index) => (index >= futureFrom ? null : value))
        : series;
      /**
       * 值域与虚线段。
       *
       * `domain` 由我们**显式传给库**：不传的话库会拿 null 化之后的序列自己算，
       * 于是过去段的缩放随「后面挂了几格未来」漂移，实线与虚线也不是同一套缩放。
       * 值域始终按**原始** `series` 算，未来的 0 照样参与缩放（旧行为如此，
       * 形状不因这次改动而变）。
       */
      const domain = splitFuture ? sparkDomain(series, zero) : null;
      // 虚线段覆盖 [futureFrom - 1, length - 1]：多取前面那一个已发生的点，
      // 好让它与实线段严丝合缝地接上；未来的值本身不是有限数时照样断成子路径。
      const futurePathD = splitFuture
        ? sparkTrendPath(
            sparkTrendGeometry(series, { width, height, domain }).points.slice(futureFrom - 1),
          )
        : "";
      /**
       * 走势图 + 读数行。
       *
       * **读数必须是图表的兄弟节点，绝不能塞进 `chartBox` 的第三个参数。**
       * `chartBox(key, children, extra)` 的第三个参数是**样式对象**：
       * 曾经把 `options.readout()` 的 React 元素传进去，结果那个元素被展开进
       * `style`（`{...S.chartBox, ...element}`），style 里出现了 `type`/`props`/`children`
       * 这类非法键——React 设置样式时抛异常，整棵组件树被卸载，用户看到的
       * 就是「点统计页，连配置 tab 一起消失」。
       */
      return h(
        "div",
        { key: `trend/${options.label}`, style: { display: "flex", flexDirection: "column", minWidth: 0 } },
        chartBox(
          "trend-chart",
          h(charts.Sparkline, {
            data,
            width,
            height,
            fill: zero,
            dots: "auto",
            label: "none",
            // 见上面的注释：值域必须由我们给定，两边才共用同一套缩放。
            domain: domain ?? undefined,
            /**
             * 顶点数必须等于桶数：库默认 `maxPoints = 200`，超过就做 min/max
             * 抽稀，`linePoints` 的顶点就不再逐桶对应，我们画的虚线在长区间
             * （year + 日桶 = 365 格）上会和实线错开好几天。桶键上限是 400
             * （lib/stats.js 的 `bucketKeys` MAX_KEYS），400 个顶点完全画得动。
             *
             * 只在**有未来段**时才关抽稀：没有虚线要接的时候，库自己的抽稀是
             * 它一直以来的画法，这里不动它——「没有未来段 = 旧行为完全不变」是
             * 这次改动的向后兼容底线。
             */
            maxPoints: splitFuture ? length : undefined,
          // 中文摘要：库的默认摘要是英文（"Trending up 400%…"），
          // 在这个全中文的界面里会显得突兀，读屏用户也会困惑。
            summary:
              (options.summary ?? `${options.label}走势`) +
              // 读屏用户看不见线型，虚线的含义只能写进摘要里。
              (futureCount > 0
                ? t("（虚线为未来 {count} 个桶，尚未发生）", { count: groupDigits(futureCount) })
                : ""),
            title: options.label,
          /**
           * 交互能力：hover 出读数、点选钉住、键盘可漫游。
           *
           * `labels` 让读数念出时间而不是序号；`onActive` / `onSelect` 把
           * 当前点回传给调用方（用于在图下方显示「14时：128 次」）。
           * 传 `null`（而不是不传）会关掉回调——不传的话库会用内部默认值，
           * 我们拿不到当前点的信息。
           */
            labels: labels.length === series.length ? labels : undefined,
            onActive: typeof options.onActive === "function" ? options.onActive : undefined,
            onSelect: typeof options.onSelect === "function" ? options.onSelect : undefined,
            /**
             * 未来段那条虚线：一个 `<path>` 子节点，由库原样渲染进同一个 svg
             * （交互版把 `children` 转给静态图型，静态图型把它排在图形之后）。
             *
             * 为什么用 `data-mc-ink="muted"` 而不是自己写颜色：vendored 样式里
             * 已有 `:where(.mc-root [data-mc-ink=muted]){fill:none;stroke:var(--mc-neutral)}`
             * 与 `:where(.mc-spark-interactive [data-mc-ink=muted]){stroke-dasharray:1.5 2}`。
             * 而 `--mc-neutral` 在本插件的主题覆盖里接的是 DSH 的
             * `--dsw-alias-label-tertiary`（淡色）， muted 又**没有**设 stroke-width
             * （库只给 `[data-mc-ink=data]` 设 `--mc-sw`），于是线宽从 1.5 降到默认 1。
             * **淡色 + 虚线 + 略细**三条一次满足，深色 / 浅色 / 高对比
             * （forced-colors 下 muted → GrayText）全都自动成立。
             * 硬编码颜色会在深色主题或高对比模式下变成看不见的线，所以这里不写。
             *
             * 唯一显式写下的 `fill:none` 是给 forced-colors 兜底的：那一档里库把
             * muted 规则改成 `fill:GrayText`（那是给矩形/圆点这类标记准备的），
             * 一条敞口的折线被填充就会变成一块实心灰斑。内联样式压得过那条规则，
             * 普通模式下 muted 本来就是 fill:none，所以没有任何视觉变化。
             */
            children: splitFuture && futurePathD !== ""
              ? h("path", { "data-mc-ink": "muted", style: { fill: "none" }, d: futurePathD })
              : undefined,
          }),
        ),
        // 有回调时，图下方显示当前点的具体读数（hover 移动、点击钉住）。
        typeof options.readout === "function" ? options.readout() : null,
      );
    }

    /**
     * 把桶键缩成短标签：`2026-11-10T14` → `14时`。
     *
     * 为什么不用原始键：`2026-11-10T14` 有 13 个字符，viewBox 只有 260px，
     * 读数气泡放不下；而且读出来是机器格式，读者要自己在脑子里换算成
     * 「下午两点」。按桶粒度取最有意义的那一段：
     *   小时 → `14时`    天 → `10日`    月 → `11月`
     *
     * @param key - 桶键（见 lib/stats.js 的 bucketKey）。
     * @returns 短标签；格式不认识时原样返回。
     */
    function shortBucketLabel(key) {
      const text = String(key ?? "");
      if (/^\d{4}-\d{2}-\d{2}T\d{2}$/.test(text)) return `${text.slice(11, 13)}时`;
      if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return `${Number(text.slice(8, 10))}日`;
      if (/^\d{4}-\d{2}$/.test(text)) return `${Number(text.slice(5, 7))}月`;
      return text;
    }

    /**
     * 占比构成条（allow / ask / reject）。
     *
     * 这三个数天然构成一个整数：每次裁决必然落在其中一格。用分段条
     * 而不是饼图是刻意的——饼在这么窄的卡片里角度差读不出来，而
     * 并排的分段条能直接比长度。
     *
     * 全零时不画：一条纯背景色的空条会让读者以为「裁决了但全是别的东西」。
     */
    function renderOutcomeBar(charts, outcomes, options) {
      /**
       * `options` 可省略：调用方只想要「一张构成条」时不必传回调。
       *
       * 这里曾经漏掉这个形参，函数体里却引用 `options.onActive`——那是一个
       * **未声明变量**，在严格模式下直接抛 ReferenceError。React 渲染期
       * 一抛异常就会卸载整棵树，于是用户看到的是「点统计页，连配置 tab
       * 一起消失」。测试没抓到，是因为测试注入的是图表替身、且 `outcomes`
       * 多为空，这条分支没被走到。
       */
      const opts = options ?? {};
      const allow = Number(outcomes?.allow ?? 0);
      const ask = Number(outcomes?.ask ?? 0);
      const reject = Number(outcomes?.reject ?? 0);
      const total = allow + ask + reject;
      if (total <= 0) {
        return h(
          "div",
          { key: "outcome-bar/empty", style: S.chartEmpty },
          t("本区间没有裁决记录"),
        );
      }
      return chartBox(
        "outcome-bar",
        h(charts.SegmentedBar, {
          data: [
            { label: t("放行"), value: allow },
            { label: t("询问"), value: ask },
            { label: t("拦截"), value: reject },
          ],
          /**
           * 交互：hover/点选某一段时，那一段会高亮，并给出读数。
           * 静态图上三段并列，读者要靠长度猜「哪段是 ask」；交互后指针
           * 指到哪段就明确是哪段。
           */
          onActive: (datum) => {
            if (typeof opts.onActive === "function") opts.onActive(datum);
          },
          onSelect: (datum) => {
            if (typeof opts.onSelect === "function") opts.onSelect(datum);
          },
          // 顺序固定成 allow→ask→reject（从绿到红），不按大小重排：
          // 这三格是**固定语义**而不是「谁多谁少」，重排会让同一格
          // 在不同区间换颜色，读者没法跨区间对比。
          order: "data",
          width: 260,
          height: 20,
          label: "percent",
          summary: t("裁决构成：放行 {allow}、询问 {ask}、拦截 {reject}", {
            allow: groupDigits(allow),
            ask: groupDigits(ask),
            reject: groupDigits(reject),
          }),
          title: t("裁决构成"),
        }),
      );
    }

    /**
     * 横向比较条（一个指标在若干组合之间的大小）。
     *
     * 为什么用 MiniBar 而不是给每行画一根独立进度条：MiniBar 共用一条
     * 比例尺，于是「A 是 B 的两倍」在图上真的表现为两倍长；每行独立的
     * 进度条各自归一化，长度差异不再有意义。
     *
     * @param items - `[{ label, value }]`，调用方已排好序。
     */
    /**
     * 横向排序条：每一项一行，含**名称 + 比例条 + 数值**。
     *
     * 为什么不用 `charts.MiniBar`：实测它在横向模式下
     *   - 不画任何标签（`label` 只有纵向的 `"max"` 一种），于是那些柱子
     *     只有长度、没有身份——读者不知道哪根是哪个 provider；
     *   - 每一条共用**同一套**填充色，无法按条上色；
     *   - 给单条数据配 `domain` 也不能得到「按比例的长条」（实测三条不同
     *     数值画出来都是满宽），因此没法把多根柱拼成一张对齐的图。
     * 结果就是用户看到的「一排白条，没有文字、没有比例」。
     *
     * 所以这里自己画：一行一个 flex 容器，条形宽度 = value / max，
     * 名称与数值直接写在行内。形状是内联 div 而不是 SVG——这一处的信息
     * 是「文字 + 一根条」，用 DOM 排版比拼 SVG 更简单可靠，也天然支持
     * 文本溢出省略与深色主题继承。
     *
     * @param items - `[{ label, value }]`，调用方给的是**已排序**的数组。
     */
    function renderRanking(charts, items, options) {
      const data = Array.isArray(items) ? items.filter((item) => Number(item.value) > 0) : [];
      if (data.length === 0) {
        return h(
          "div",
          { key: `rank-empty/${options.label}`, style: S.chartEmpty },
          t("{label}：本区间没有数据", { label: options.label }),
        );
      }
      /**
       * 比例尺上限取**最大值**，不是总和：这里回答的是「谁最大、彼此差多少」，
       * 按总和归一化会让所有条都缩到左侧一小截，反而看不出差距。
       */
      const max = data.reduce((top, item) => Math.max(top, Number(item.value)), 0) || 1;
      const total = data.reduce((sum, item) => sum + Number(item.value), 0);
      return h(
        "div",
        { key: `rank/${options.label}`, style: S.chartRankList },
        ...data.map((item, index) =>
          h(
            "div",
            { key: `rank-row/${item.label}/${index}`, style: S.chartRankRow },
            // 名称：固定一列宽，保证所有条形的起点对齐（对齐才能比长度）。
            h(
              "span",
              {
                style: S.chartRankLabel,
                title: item.label,
              },
              item.label,
            ),
            // 条形槽：底色是满格，里面一条按比例着色，于是「差多少」看得见。
            h(
              "span",
              { style: S.chartRankTrack },
              h("span", {
                style: {
                  ...S.chartRankBar,
                  width: `${Math.max(1, (Number(item.value) / max) * 100)}%`,
                  /**
                   * 颜色按索引循环取 `--mc-cat-N`，与圆环用同一套色序：
                   * 同一个 provider/model 在两处看到的是同一种颜色语义。
                   */
                  background: `var(--mc-cat-${(index % 6) + 1})`,
                },
              }),
            ),
            // 数值 + 占比：光有长度读不出具体数，两列都给。
            h(
              "span",
              { style: S.chartRankValue },
              options.format === "ms" ? formatMs(item.value) : groupDigits(item.value),
            ),
            h(
              "span",
              { style: S.chartRankShare },
              formatRatio(total > 0 ? Number(item.value) / total : 0),
            ),
          ),
        ),
        // 屏幕阅读器需要一句汇总：上面是纯视觉的条，读屏软件读不到长度。
        h(
          "span",
          { style: { position: "absolute", width: "1px", height: "1px", overflow: "hidden", clip: "rect(0 0 0 0)" } },
          options.summary ?? t("{label}对比：{parts}", {
            label: options.label,
            parts: data
              .map((item) => `${item.label} ${formatRatio(total > 0 ? Number(item.value) / total : 0)}`)
              .join("、"),
          }),
        ),
      );
    }

    /**
     * 按决策点分账的圆环图（含**必需的**文字图例）。
     *
     * 为什么用圆环而不是饼图：microcharts **故意不提供饼图**。官方文档把
     * 饼图列为「词级尺寸下不可读」的一类并给了替代品。圆环（micro-donut）
     * 是库给的折中——保住「一个整体切成几份」的直觉，洞用来放总数。
     *
     * 为什么必须自己补图例：这个图型**不画分块标签、也不生成图例**，
     * 只看颜色根本分不出哪块是哪个决策点。没有图例的圆环等于一张装饰画
     * ——有「形」没有「义」。图例与颜色**按同一个索引取色**（`cat-N`
     * 循环），所以读者按顺序对得上。
     *
     * 为什么颜色不交给库自己分配：库按数据顺序取 `--mc-cat-N`；如果我在
     * 组件里再 sort 一次而图例没跟着 sort，颜色和名字就会错位——那种错位
     * 不报错，只会让人把「上下文压缩」读成「工具授权」。所以这里先排序、
     * 再用**同一个数组**同时喂给图例与图型。
     *
     * @param items - `[{ label, value }]`，调用方给的是**已排序**的数组。
     * @param options.totalLabel - 环心总数的标题（如「请求」）。
     */
    function renderPointDonut(charts, items, options) {
      const all = Array.isArray(items) ? items.filter((item) => Number(item.value) > 0) : [];
      const hidden = options.hidden instanceof Set ? options.hidden : new Set();
      const onToggle = typeof options.onToggle === "function" ? options.onToggle : null;

      if (all.length === 0) {
        return h(
          "div",
          { key: `donut-empty/${options.totalLabel}`, style: S.chartEmpty },
          t("{label}：本区间没有数据", { label: options.totalLabel }),
        );
      }

      /**
       * **颜色按「决策点 id」固定分配，不按当前显示顺序分配。**
       *
       * 这是本功能能不能用的关键：如果颜色跟着「第几个可见项」走，用户
       * 隐藏掉「工具授权」之后，原本第二名的「模型路由」会从橙色变成绿色，
       * 第三名跟着变——每一次点击整张图换一套颜色，读者就再也无法在两次
       * 操作之间比较。颜色必须绑定在**实体**上（决策点 id），而不是绑在
       * 位置序号上。
       *
       * 索引取的是 `all`（完整列表，已按次数降序）里的位置，隐藏项也占位，
       * 所以同一个决策点在显示/隐藏之间切换时颜色不变。
       */
      const colorById = new Map();
      all.forEach((item, index) => {
        colorById.set(item.id ?? item.label, `var(--mc-cat-${(index % 6) + 1})`);
      });

      const visible = all.filter((item) => hidden.has(item.id ?? item.label) !== true);
      /**
       * 隐藏项可能把可见项清空：此时不能画一个空环（那会被读成「没有数据」），
       * 而应明确提示「你把所有决策点都排除了」——那是一个可撤销的操作结果，
       * 与「这段时间没有数据」是两件事。
       */
      if (visible.length === 0) {
        return h(
          "div",
          { key: `donut-allhidden/${options.totalLabel}`, style: S.chartEmpty },
          t("所有决策点都被隐藏了，点击下面的图例可以重新显示。"),
        );
      }

      /**
       * 占比的**分母跟着可见项走**。
       *
       * 这是隐藏功能的意义所在：排除「工具授权」之后，剩下几个点的占比
       * 应该重新归一到 100%，读者才能看出「它们之间」谁大谁小。若分母
       * 始终用全量总和，隐藏后留下的会是一堆 2%、3% 的小数——比例关系
       * 依然读不出来，功能就白做了。
       *
       * 同时把「被隐藏的部分占全量多少」单独算出来，在环心与提示里说明，
       * 免得读者以为看到的就是全集。
       */
      const visibleTotal = visible.reduce((sum, item) => sum + Number(item.value), 0);
      const allTotal = all.reduce((sum, item) => sum + Number(item.value), 0);
      const hiddenTotal = allTotal - visibleTotal;
      const hiddenCount = all.length - visible.length;

      return h(
        "div",
        {
          key: `donut/${options.totalLabel}`,
          /**
           * `mc-theme` **必须挂在这一层**，不能只挂在里面的 `chartBox` 上。
           *
           * `--mc-cat-N` 在 `.mc-theme` 作用域里被重新定义（接的是 DSH 的
           * 语义色）；图例的色块在这个 div 的子节点里，却在 chartBox 的
           * **外面**——只有这一层带 mc-theme，色块才与圆环取到同一套颜色。
           * 否则图例按库的默认调色板画、圆环按主题色画，同一个决策点会显示
           * 成两种颜色，读者对不上号（而且是静默错位：图上好看，只是错的）。
           */
          className: "mc-theme",
          style: { display: "flex", alignItems: "center", gap: "18px", flexWrap: "wrap", marginTop: "8px" },
        },
        chartBox(
          "donut-chart",
          h(charts.MicroDonut, {
            data: visible.map((item) => ({ label: item.label, value: Number(item.value) })),
            /**
             * 颜色显式按 id 传进去（顺序与 `data` 对齐）。
             *
             * 不传 `colors` 时库按「第几个」取 `--mc-cat-N`，隐藏一个点之后
             * 后面所有点的颜色都会前移一位——那正是上面说的「每次点击整张
             * 图换一套颜色」。显式传就把颜色钉在实体上。
             */
            colors: visible.map((item) => colorById.get(item.id ?? item.label)),
            size: 132,
            label: "total",
            /**
             * **不接 `onActive` / `onSelect`。**
             *
             * 交互版圆环自带两件事：高亮当前楔形，以及在图上方弹出自己的读数
             * 气泡（`.mc-spark-readout`，内容是「工具授权 75%, 120」——名字、
             * 占比、次数都在里面）。它是图型内部的状态，不需要外部回调。
             *
             * 以前这里额外接了回调，把楔形数据抄到 React state 里，再在**图
             * 下面**自己画一行读数。那是重复：同一件事说两遍，还多占一行版面
             * （而且两处措辞不同时，读者会以为是两个不同的数）。图自己会说，
             * 界面就别抢着再说一遍。
             *
             * 不传 `weight`：实测这个参数只在**缺省**时取默认厚度（5），
             * 显式传任何值都会塌成 1px——环变成一根几乎看不见的细线。
             * 这是库的 bug，绕过方式是不传。
             */
            // 长尾不合并：决策点最多 8 个，全都该有自己的颜色与图例项。
            // 合并成 Other 会让「某个决策点到底花了多少」这个问题失去答案。
            maxWedges: 12,
            summary: t(
              "按决策点分账：{parts}",
              {
                parts: visible
                  .map((item) => `${item.label} ${formatRatio(visibleTotal > 0 ? Number(item.value) / visibleTotal : 0)}`)
                  .join("、"),
              },
            ),
            title: options.totalLabel,
          }),
        ),
        // ---- 图例：可点击切换，圆环没有它就等于没有信息 ----
        h(
          "div",
          { style: { display: "flex", flexDirection: "column", gap: "2px", minWidth: 0, flex: "1 1 170px" } },
          ...all.map((item) => {
            const id = item.id ?? item.label;
            const isHidden = hidden.has(id) === true;
            /**
             * 占比始终相对**可见总量**显示，与圆环一致；隐藏项显示它自己
             * 的绝对值（次数），并附「已隐藏」——让读者知道这块被排除了、
             * 原值是多少，而不是让它凭空消失。
             */
            const share = visibleTotal > 0 ? Number(item.value) / visibleTotal : 0;
            return h(
              "button",
              {
                type: "button",
                key: `donut-legend/${id}`,
                /**
                 * 用 `<button>` 而不是带 onClick 的 `<div>`：图例项是**可操作的
                 * 控件**，键盘用户必须能用 Tab 走到、用 Enter/Space 触发。
                 * 用 div 就只能用鼠标，而且读屏软件不会念成「按钮」。
                 */
                onClick: onToggle === null ? undefined : () => onToggle(id),
                disabled: onToggle === null,
                // 类名只用于**识别**：同一页里时间范围预设也是
                // `button[aria-pressed]`，测试与样式都要能把两者区分开。
                className: "de-stats__legend",
                title: isHidden
                  ? t("点击重新显示「{label}」", { label: item.label })
                  : t("点击隐藏「{label}」，方便查看其他决策点的比例", { label: item.label }),
                "aria-pressed": isHidden !== true,
                style: {
                  ...S.chartLegendBtn,
                  opacity: isHidden ? 0.4 : 1,
                },
              },
              h("span", {
                style: {
                  ...S.chartLegendSwatch,
                  background: colorById.get(id),
                  // 隐藏项留一个空心方块：颜色还在（提示「这是哪个点」），
                  // 但不再是实心（提示「它当前不在图里」）。
                  opacity: isHidden ? 0.35 : 1,
                },
                "aria-hidden": "true",
              }),
              h(
                "span",
                {
                  style: {
                    flex: "1 1 auto",
                    minWidth: 0,
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                    textDecoration: isHidden ? "line-through" : "none",
                  },
                },
                item.label,
              ),
              h(
                "span",
                { style: { opacity: 0.6, fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" } },
                isHidden ? t("已隐藏") : formatRatio(share),
              ),
            );
          }),
        ),
        /**
         * 有隐藏项时把「被排除掉的那部分」写出来。
         *
         * 不给这句的话，读者看到的是一张看起来完整的圆环（重新归一化后
         * 依然是 100%），却不知道它只覆盖了全量的一部分——那是这页最容易
         * 被误读成「这就是全部」的地方。
         *
         * 注意这里**不再有「当前 hover 的楔形」那一行**：交互版圆环自带
         * 读数气泡（见上面的 onActive 注释），图下方再挂一行是把同一件事
         * 说两遍，还会让人以为两处数字不一致。
         */
        hiddenCount > 0
          ? h(
              "div",
              { style: { flexBasis: "100%", fontSize: "11px", opacity: 0.6, marginTop: "2px" } },
              t("已隐藏 {count} 个决策点（占全量 {share}），图中的比例按剩余部分重新计算。", {
                count: hiddenCount,
                share: formatRatio(allTotal > 0 ? hiddenTotal / allTotal : 0),
              }),
            )
          : null,
      );
    }

    /**
     * 目标达成条（实际 vs 基线）。
     *
     * 节省量天然是这个形状：基线是「本该花多少」，实际是「真的花了多少」。
     * Bullet 把两个数画在同一条轴上，于是「省了多少」是**看得见的长度差**，
     * 而不是要心算的两个数字。
     */
    function renderSavingsBullet(charts, baseline, actual, label) {
      const base = Number(baseline ?? 0);
      const real = Number(actual ?? 0);
      if (base <= 0) {
        return h(
          "div",
          { key: `bullet-empty/${label}`, style: S.chartEmpty },
          t("{label}：没有可对比的基线", { label }),
        );
      }
      return chartBox(
        `bullet/${label}`,
        h(charts.Bullet, {
          value: real,
          target: base,
          domain: [0, Math.max(base, real)],
          width: 260,
          height: 20,
          label: "both",
          color: "currentColor",
          summary: t("{label}：实际 {real}，基线 {base}", {
            label,
            real: groupDigits(real),
            base: groupDigits(base),
          }),
          title: label,
        }),
      );
    }

    /**
     * 有符号变化（节省比例这类 +/- 数字）。
     *
     * `positive:"down"` 是刻意的：这里的 value 是「消耗相对基线的变化」，
     * 消耗下降才是好事，颜色语义必须跟着这个方向，否则「省了 30%」会
     * 被染成警示色。
     */
    function renderDelta(charts, value, label) {
      const number = Number(value ?? 0);
      if (!Number.isFinite(number) || number === 0) {
        return h(
          "div",
          { key: `delta-empty/${label}`, style: S.chartEmpty },
          t("{label}：本区间没有可对比的变化", { label }),
        );
      }
      return chartBox(
        `delta/${label}`,
        h(charts.Delta, {
          value: number,
          positive: "down",
          summary: t("{label}：{value}", {
            label,
            value: formatRatio(number),
          }),
        }),
      );
    }

    /**
     * 统计 tab 的整页内容。
     *
     * 为什么写成独立一节而不是配置页里的一小块：统计要回答的是「钱花在
     * 哪个 provider 的哪个模型上」「比不开插件省了多少」，这两件事都需要
     * 一整屏的横向空间（对比表十来列）。挤在表单末尾时既看不清，也让
     * 本来就长的配置页更难用。
     *
     * 这里是**纯渲染**：不碰任何状态、不发请求。聚合口径全部在服务端
     * （lib/stats.js），前端只负责把结果排出来——前端再算一遍必然出现
     * 「界面与导出数据对不上」。
     *
     * @param props.stats - `/stats` 的响应；null 表示还在读。
     * @param props.error - 读取失败的原因。
     * @param props.filter - 当前筛选（preset / start / end / sort / dir）。
     * @param props.setFilter - 替换筛选（新对象，触发重查）。
     * @param props.reload - 用当前筛选强制重查。
     * @param props.pointLabels - 决策点 id → 中文名。
     * @param props.providerLabels - provider id → 展示名。
     */
    /**
     * 统计页渲染的**保护壳**：任何异常都变成页面上的一段红字，而不是白屏。
     *
     * 为什么要这一层（这是真机上踩出来的）：
     * 统计页是一个纯渲染大函数，里面画了表格、走势图、圆环、排序条。只要
     * 其中**任何一处**抛出异常，React 就会卸载整棵组件树——用户看到的是
     * 「点一下『统计与对比』，连『配置』tab 一起消失了」，页面变成一片空白。
     *
     * 那种白屏对用户毫无信息，对我们更是**零线索**：Console 里往往只有一句
     * `The above error occurred in…`，看不出是哪一块、哪个字段。而统计页的
     * 数据全部来自服务端（`/stats` 的形状随版本变），一条缺字段的记录就能
     * 让某张图崩掉——这种情况会一直存在，所以必须让它**降级而不是炸掉**。
     *
     * 取舍：这里不试图「修复」异常，只做两件事——
     *   1. 把异常圈在统计页内，配置 tab 与页面外壳照常可用（用户至少能切回去）；
     *   2. 把错误信息**显示在页面上**（含出错组件名与消息），让问题可被看见、
     *      可被截图反馈，而不是逼人去翻 Console。
     *
     * @param props - 透传给 `renderStatsTab` 的全部参数。
     */
    function safeRenderStatsTab(props) {
      try {
        return renderStatsTab(props);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const stack = error instanceof Error && typeof error.stack === "string" ? error.stack : "";
        try {
          console.error("[dsh-decision-engine] stats page render failed:", error);
        } catch {
          /* 忽略 */
        }
        return h(
          "div",
          { key: "stats-render-failed", className: "de-stats" },
          h("h3", { className: "de-stats__title" }, t("统计页渲染失败")),
          statsNotice(
            "error",
            [
              h(
                "div",
                { className: "de-stats__message" },
                message,
              ),
              h(
                "p",
                { className: "de-stats__meta" },
                t("数字本身没有丢：切回「配置」再切回来，或在 Console 里看完整堆栈。这条提示是为了让异常不再表现为整页空白。"),
              ),
              stack.length > 0
                ? h(
                    "details",
                    { className: "de-stats__details" },
                    h("summary", null, t("完整堆栈")),
                    h("pre", null, stack),
                  )
                : null,
            ],
            "render-failed",
          ),
        );
      }
    }

    /* ============================================================
     * 统计页的共用构件（DEC-085）
     *
     * 统计页原来每个区块都是一张自带边框与 rgba 底色的「卡片」、表头与单元格
     * 各自内联硬编码一套灰——于是同一个面板里，配置 tab 是语义变量 + 12 列
     * 网格 + 分组细线的克制系统，统计 tab 是另一套视觉语言，来回切换像换了
     * 一个产品。
     *
     * 现在两侧共用 `de-settings` 外壳与 `client.config.css` 的令牌：
     * 区块用 `.de-stats__section`（兄弟之间一条细线，与 `.de-cfg__section`
     * 同一节奏），值用 `.de-stats__metric`，表用 `.de-stats__table`。
     * 颜色一律由 CSS 取宿主语义别名，渲染函数里不再出现 rgba / hex。
     *
     * 下面四个小函数只为**减少重复**，不承载任何统计口径：数字怎么算全部在
     * 服务端（lib/stats.js），这里只决定把它摆在哪。
     * ============================================================ */

    /** 一个统计区块：标题行 + 可选侧栏（重查按钮等）+ 若干块内容。 */
    function statsSection(key, title, children, options) {
      const opts = options ?? {};
      return h(
        "section",
        { className: "de-stats__section", key },
        h(
          "div",
          { className: "de-stats__head" },
          h("h3", { className: "de-stats__title" }, title),
          opts.aside ?? null,
        ),
        opts.hint !== undefined && opts.hint !== null
          ? h("p", { className: "de-stats__sub" }, opts.hint)
          : null,
        ...(Array.isArray(children) ? children : [children]),
      );
    }

    /**
     * 一个指标格。`tone` 只挑 CSS 修饰类（saved / allow / ask / reject），
     * 具体颜色留在样式源里——渲染函数里写 hex 的话，浅色主题一换就没法统一调。
     */
    function statsMetric(item) {
      const tone = item.tone === undefined ? "" : ` de-stats__metric-value--${item.tone}`;
      return h(
        "div",
        { className: "de-stats__metric", key: item.key ?? item.label },
        h("div", { className: "de-stats__metric-label" }, item.label),
        h("div", { className: `de-stats__metric-value${tone}` }, item.value),
      );
    }

    /**
     * 一条提示。三种语气对应三种含义，必须分开：`plain` 是口径说明
     * （中性，值得读但不紧急）、`warn` 是「这个数字可能被误读」、
     * `error` 是「这一块没读出来」。
     */
    function statsNotice(tone, children, key) {
      const modifier = tone === "warn" || tone === "error" ? ` de-stats__notice--${tone}` : "";
      return h("div", { className: `de-stats__notice${modifier}`, key }, ...(Array.isArray(children) ? children : [children]));
    }

    /** 表格外层的横向滚动容器（窄屏时表格自己滚，不撑破面板）。 */
    function statsTable(key, table) {
      return h("div", { className: "de-stats__table-wrap", key }, table);
    }

    function renderStatsTab(props) {
      const stats = props.stats;
      const error = props.error;
      const filter = props.filter;
      const setFilter = props.setFilter;
      const pointLabels = props.pointLabels ?? {};
      const providerLabels = props.providerLabels ?? {};
      const rows = Array.isArray(stats?.rows) ? stats.rows : [];
      const totals = stats?.totals ?? null;
      const range = stats?.range ?? null;
      /**
       * 图表模块。`null` 表示还没加载好 / 加载失败 / 测试环境没有分块加载器。
       *
       * 三种情况都走同一条**降级路径**：只渲染表格，不渲染图表。
       * 图表是让数字更好读的增强，不是统计页能不能用的前提——所以
       * 任何一环没就绪都不该让页面报错、空白或卡在加载态。
       */
      const charts = props.charts ?? null;
      /**
       * 时间序列（服务端算好的，见 lib/stats.js 的 buildSeries）。
       *
       * 与 `rows` 并列，不是从 `rows` 推出来的：`rows` 已经按
       * provider × model 聚合掉时间维度了，前端手上没有时间戳可用。
       */
      const series = stats?.series ?? null;
      const seriesBuckets = Array.isArray(series?.buckets) ? series.buckets : [];
      /**
       * 走势区间里「还没到的时间」有几个桶。
       *
       * 判定只认服务端下发的 `series.nowIndex`（见 lib/stats.js 的
       * `futureStartIndex`）与 `renderTrend` 用同一条 `sparkFutureIndex`，
       * 两处必须同一个口径，否则说明文字说「有虚线」而图上没有（或相反）。
       * 老响应没这个字段 → 0 → 下面那句补充说明整句不出现，页面与以前一致。
       */
      const seriesFutureFrom = sparkFutureIndex(series?.nowIndex, seriesBuckets.length);
      const seriesFutureCount =
        seriesBuckets.length > 1 &&
        seriesFutureFrom >= 1 &&
        seriesFutureFrom < seriesBuckets.length
          ? seriesBuckets.length - seriesFutureFrom
          : 0;
      /**
       * 走势区块里**是否至少有一张图真的画了出来**。
       *
       * 判据与 `renderTrend` 里那个 `hasData` 逐字相同（`some(v => v > 0)`），
       * 且只看它实际渲染的那三个指标（请求次数 / input token / 总耗时）。
       *
       * 为什么说明行需要这个前提：`seriesFutureCount` 说的是**区间**的事实
       * （区间尾部有几格还没到），而虚线是否存在是**图**的事实。区间全零时
       * （例如本月一条记录都没有）`renderTrend` 会直接返回「本区间没有数据」
       * 占位——图上根本没有线，自然也没有虚线；此时若只按区间判断，就会渲染
       * 出一句「虚线段是区间内还没到的时间」去解释一个屏幕上并不存在的东西。
       * 说明行必须跟着图走。
       */
      const trendHasData = ["requests", "inputTokens", "durationMs"].some((key) =>
        (series?.series?.[key] ?? []).some((value) => Number(value) > 0),
      );
      /**
       * 圆环的「隐藏了哪些决策点」与切换函数由调用方传入。
       *
       * 为什么不能在这里直接引用 `hiddenPoints`：本函数（`renderStatsTab`）
       * 在组件**外面**定义，是纯渲染函数；`hiddenPoints` 是 `DecisionEnginePage`
       * 里的 useState，跨作用域取不到（会抛 ReferenceError）。这类错误在
       * 渲染测试里表现为「整页崩掉」，而不是「圆环不显示」——所以必须走 props。
       */
      const hiddenPoints = props.hiddenPoints instanceof Set ? props.hiddenPoints : new Set();
      const togglePointHidden =
        typeof props.togglePointHidden === "function" ? props.togglePointHidden : null;
      /**
       * 走势图的「当前点读数」同样走 props。
       *
       * 它是组件里的 useState，而本函数在组件**外面**——直接引用会抛
       * ReferenceError，表现为整页崩掉。教训已经吃过一次（hiddenPoints），
       * 这里一次把读数都走 props，别再留跨作用域的引用。
       *
       * 圆环**没有**这一份：交互版圆环自带读数气泡，读数是图型内部的状态，
       * 不需要外传（见 renderPointDonut 里的说明）。
       */
      const trendReadout = props.trendReadout ?? null;
      const setTrendReadout =
        typeof props.setTrendReadout === "function" ? props.setTrendReadout : () => {};
      /**
       * 裁决统计（allow / ask / reject）。
       *
       * 单独一块，不与用量表合并：用量回答「钱花在哪」，裁决回答
       * 「模型拦下了多少、惊动了用户多少次」。两套口径互不换算。
       *
       * `outcomes` 可能是 undefined——服务端是旧版本或数据文件为空时。
       * 这时整块不渲染，而不是渲染一张全零的表（那看着像「一次都没拦过」，
       * 而真实情况可能是根本没数据）。
       */
      const outcomes = stats?.outcomes ?? null;
      const outcomePoints = Array.isArray(outcomes?.byPoint) ? outcomes.byPoint : [];
      // 预设清单与标签：优先用「拿到过一次就留着」的元数据，回退到本次响应。
      //
      // 标签不能用 `props.meta?.labels ?? stats?.labels`：元数据的初值是
      // `{}`（不是 null），`??` 永远不跳到右边，于是标签永远是空的，
      // 按钮显示成 `today` 而不是「当日」。所以要和 presets 一样按
      // 「非空才用」判断。
      const metaPresets = Array.isArray(props.meta?.presets) ? props.meta.presets : [];
      const metaLabels = props.meta?.labels ?? {};
      const presets = metaPresets.length > 0
        ? metaPresets
        : Array.isArray(stats?.presets)
          ? stats.presets
          : [];
      const labels = Object.keys(metaLabels).length > 0 ? metaLabels : (stats?.labels ?? {});
      /**
       * 自定义范围还没填完：这不是「没有数据」，也不该显示成读取失败。
       * 单独判一次，因为下面几个分支都只看 `stats === null`，而没填完时
       * 我们刻意不发请求、把 stats 留空——照 `stats === null` 走会显示
       * 「正在读取统计…」，可它根本没在读，用户会一直等。
       */
      const customIncomplete =
        filter.preset === "custom" && (filter.start.length === 0 || filter.end.length === 0);
      const change = (patch) => setFilter({ ...filter, ...patch });
      /** provider 展示名：没下发映射时退回 id，不显示空白。 */
      const providerName = (id) => providerLabels[id] ?? (id === "unknown" ? "未知（历史）" : id);
      /** 组合列的第一行：provider 展示名 + id，避免同名不同源看不出。 */
      const comboName = (row) => `${providerName(row.provider)}`;

      const compareColumns = [
        { key: "requests", label: "次数" },
        { key: "inputTokens", label: "input" },
        { key: "outputTokens", label: "output" },
        { key: "durationMs", label: "总耗时" },
        { key: "avgDurationMs", label: "均耗时" },
      ];
      /**
       * 节省量对比表的列。
       *
       * 「实际」三列显示的是**观察模式**那部分的实际消耗，与旁边的
       * 「省」列同源：两者必须来自同一批记录，否则读者会拿生效模式的
       * 消耗去减观察模式的节省，得出一个毫无意义的数。
       */
      const savedColumns = [
        { key: "observeInputTokens", label: "实际 input（观察）", actual: true },
        { key: "savedInputTokens", label: "省 input" },
        { key: "observeOutputTokens", label: "实际 output（观察）", actual: true },
        { key: "savedOutputTokens", label: "省 output" },
        { key: "observeDurationMs", label: "实际耗时（观察）", actual: true },
        { key: "savedDurationMs", label: "省耗时" },
        { key: "savedRatio", label: "节省比例" },
      ];

      /**
       * 节省量的元信息。
       *
       * 节省量只由**观察模式**的记录贡献（服务端口径，见 lib/stats.js）：
       * 只有那时「普通 LLM 路径」与「决策模型路径」跑在同一批工作上，
       * 两边比的是同一批活，反事实才成立。生效模式下普通 LLM 路径根本
       * 没发生，「省了多少」只能是事后估算。
       *
       * `unavailable` = 这段时间没有观察模式的记录。此时界面上**不能**显示
       * 一个 0 的节省量——那会被读成「一点也没省」，而真相是「没有可比
       * 的数据」。两者的行动建议完全不同，所以必须分开说。
       */
      const savingsMeta = stats?.savings ?? null;
      const savingsUnavailable = savingsMeta?.unavailable === true;
      const observeRequests = Number(savingsMeta?.observeRequests ?? totals?.observeRequests ?? 0);

      const summaryCards =
        totals === null
          ? []
          : [
              { label: "请求次数", value: groupDigits(totals.requests) },
              { label: "命中缓存", value: groupDigits(totals.cached) },
              { label: "input token", value: groupDigits(totals.inputTokens) },
              { label: "output token", value: groupDigits(totals.outputTokens) },
              { label: "总耗时", value: formatMs(totals.durationMs) },
              // 写清「真实请求」：缓存命中的耗时是 0，混进分母会让这个
              // 数字随命中率变好看，读的人以为请求变快了。
              { label: "均耗时（真实请求）", value: formatMs(totals.avgDurationMs) },
              // ---- 节省量（观察模式）----
              //
              // 卡片标题里写明「观察」：这几个数字的来源必须一眼可见，
              // 否则读者会把它们当成「插件整体省了多少」。
              {
                label: "省 input token（观察）",
                value: groupDigits(totals.savedInputTokens),
                tone: "saved",
              },
              {
                label: "省 output token（观察）",
                value: groupDigits(totals.savedOutputTokens),
                tone: "saved",
              },
              { label: "省时间（观察）", value: formatMs(totals.savedDurationMs), tone: "saved" },
              { label: "节省比例（观察）", value: formatRatio(totals.savedRatio), tone: "saved" },
            ];

      return h(
        "div",
        { key: "stats-page", className: "de-stats" },
        // 1) 标题 + 强制重查。统计是读文件算出来的，不跟着配置页的自动刷新，
        //    所以必须留一个手动入口——否则用户改完配置回来看，数字没动过。
        //
        // 标题不进区块：它与 tab 栏同属页面头部，和配置页的页头是同一层级。
        h(
          "div",
          { className: "de-stats__section", key: "stats-header" },
          h(
            "div",
            { className: "de-stats__head" },
            h("h3", { className: "de-stats__title" }, "用量统计与对比"),
            h(
              "button",
              {
                type: "button",
                onClick: props.reload,
                className: "de-stats__reload",
              },
              "重新读取",
            ),
          ),
          h(
            "p",
            { className: "de-stats__sub" },
            "按 provider × model 独立统计；区间为左闭右开，相邻范围不会重复计入。",
          ),
          /**
           * 节省量的口径提示条。
           *
           * 为什么放在页面最上面而不是只放在脚注：节省量是这页最容易误读的
           * 数字——它是**反事实**（普通 LLM vs 决策模型），而且**只在观察
           * 模式下有实测意义**。放在脚注里等于没说：看表的人先看表。
           *
           * 提示条的颜色随「本区间有没有观察模式的记录」变化：有数据时是
           * 中性的说明，没数据时是警告语气（读者需要知道为什么节省量是 0）。
           */
          stats !== null && savingsMeta !== null
            ? statsNotice(
                savingsUnavailable ? "warn" : "plain",
                [
                  h(
                    "div",
                    null,
                    h("strong", null, "节省量只统计「观察」模式。"),
                    " 观察模式下决策模型只记录、不改变行为，于是同一批工作既有普通 LLM 的实际消耗，也有决策模型「本该怎么跑」的结果——两者比的是同一批活，这个对比才成立。「生效」模式下普通 LLM 路径并没有真的发生，「省了多少」只能是事后估算，因此不计入。",
                  ),
                  savingsUnavailable
                    ? h(
                        "div",
                        { style: { marginTop: "4px" } },
                        t("本区间共 {count} 条记录，但没有一条来自观察模式——现在看到的节省量 0 是「没有可比对的数据」，不是「一点也没省」。把相关决策点切到「观察」后即可看到对比。", {
                          count: groupDigits(savingsMeta.totalRequests),
                        }),
                      )
                    : null,
                ],
                "savings-note",
              )
            : null,
        ),
        // 2) 时间范围。预设清单与标签都由服务端下发（stats.presets / labels），
        //    前端不抄一份——新增一个周期只改 lib/stats.js 一处。
        statsSection(
          "range",
          "时间范围",
          [
            presets.length === 0
              ? h("p", { className: "de-stats__hint" }, "正在读取可选范围…")
              : h(
                  "div",
                  { className: "de-stats__presets" },
                  ...presets.map((preset) =>
                    h(
                      "button",
                      {
                        type: "button",
                        key: preset,
                        onClick: () => change({ preset }),
                        "aria-pressed": filter.preset === preset,
                      },
                      labels[preset] ?? preset,
                    ),
                  ),
                ),
            // 自定义：精确到分钟的起止时刻。两个都要填全才发请求
            //（缺一个时服务端只会回「需要合法的起止时间」，而那是没填完，不是错）。
            filter.preset === "custom"
              ? h(
                  "div",
                  { className: "de-stats__range" },
                  h("input", {
                    type: "datetime-local",
                    value: filter.start,
                    onChange: (event) => change({ start: event.target.value }),
                  }),
                  h("span", { className: "de-stats__hint" }, "至"),
                  h("input", {
                    type: "datetime-local",
                    value: filter.end,
                    onChange: (event) => change({ end: event.target.value }),
                  }),
                )
              : null,
            // 把预设解析成的真实边界写出来：否则「本周」到底是哪几天，
            // 用户只能猜，跨时区或跨月时更是无从核对。
            range !== null && typeof range.start === "string" && range.start.length > 0
              ? h(
                  "p",
                  { className: "de-stats__meta" },
                  t("实际区间：{start} → {end}", {
                    start: formatLocalTime(range.start),
                    end: formatLocalTime(range.end),
                  }),
                )
              : null,
          ],
        ),
        // 3) 读取失败：给出原因，而不是留一排空值。
        error.length > 0
          ? statsNotice(
              "error",
              h("div", null, t("统计读取失败：{error}", { error })),
              "stats-error",
            )
          : null,
        // 4) 汇总。
        summaryCards.length > 0
          ? statsSection(
              "summary",
              "汇总",
              h("div", { className: "de-stats__metrics" }, ...summaryCards.map((item) => statsMetric(item))),
            )
          : null,
        // 4.4) 走势（图表）：区间内的节奏。
        //
        // 放在汇总卡片之后、裁决之前：卡片给的是**总量**，走势回答的是
        // 「这些量是怎么分布的」——是先忙后闲，还是中间掉过一段。
        // 总量与节奏是两个问题，顺序上也该照着这两个问题排。
        //
        // `charts === null` 时整块不渲染（降级成只有卡片与表格）：
        // 拿不到图表库不影响任何数字的呈现，只是少了一层形状。
        charts !== null && seriesBuckets.length > 1 && totals !== null
          ? statsSection(
              "trend",
              "走势",
              [
                h(
                  "p",
                  { className: "de-stats__sub" },
                  t("按{bucket}分桶，共 {count} 个桶；空桶补 0，掉到零就是真的没有请求。", {
                    bucket: series.bucket === "hour" ? t("小时") : series.bucket === "day" ? t("天") : t("月"),
                    count: groupDigits(seriesBuckets.length),
                  }),
                ),
              /**
               * 有未来段时才补这一句，没有就整行不出现。
               *
               * 为什么要单列一行而不是拼进上面那句：上面那句讲的是**口径**
               * （空桶补 0），这句讲的是**线型**（虚线 = 还没到）。两件事混在
               * 一句里，读者会把「掉到零就是真的没有请求」也用到大区间尾部那段
               * 平线上——而那段可能压根还没发生。
               * 反过来，没有未来段时这话是多余的，还会让人以为「图上有虚线」。
               *
               * `trendHasData` 这个前提**不能省**：区间全零时每张图都退成了
               * 「本区间没有数据」占位，屏幕上没有虚线可解释（见它上方注释）。
               */
                seriesFutureCount > 0 && trendHasData
                  ? h(
                      "p",
                      { className: "de-stats__hint" },
                      t("虚线段是区间内还没到的时间，不计入读数。"),
                    )
                  : null,
                // 三张图竖排：横排时每块只剩八十来像素宽，走势会被压成噪声。
                ...(
                  [
                    { key: "requests", label: "请求次数" },
                    { key: "inputTokens", label: "input token" },
                    { key: "durationMs", label: "总耗时" },
                  ]
                ).map((item) =>
                h(
                  "div",
                  { key: `trend-block/${item.key}`, className: "de-stats__chart" },
                  h(
                    "div",
                    { className: "de-stats__chart-label" },
                    h("span", null, t(item.label)),
                    h("span", { style: { fontFamily: "ui-monospace, Menlo, monospace" } },
                      item.key === "durationMs"
                        ? formatMs(totals.durationMs)
                        : groupDigits(totals[item.key])),
                  ),
                  renderTrend(charts, series.series?.[item.key] ?? [], {
                    label: t(item.label),
                    summary: t("{label}随时间变化", { label: t(item.label) }),
                    buckets: seriesBuckets,
                    /**
                     * 「第一个还没开始的桶」的下标，原样透传服务端那个字段。
                     *
                     * 不在这里做校验、也不在这里换算成「有没有未来段」：
                     * `renderTrend` 里的 `sparkFutureIndex` 是唯一口径，两处都判
                     * 就会出现「图切了、说明没切」这类对不上的情况。
                     */
                    nowIndex: series?.nowIndex,
                    /**
                     * hover / 点选时把当前点报上来。
                     *
                     * `onActive` 是「鼠标移过」——移动时读数跟着走；
                     * `onSelect` 是「点一下钉住」——钉住后移动鼠标也不再变，
                     * 再点一次取消。两者都要，因为读数气泡本身很小，
                     * 钉住才看得到准数。
                     */
                    onActive: (datum) => {
                      if (datum === null || datum === undefined) {
                        setTrendReadout(null);
                        return;
                      }
                      setTrendReadout({
                        label: shortBucketLabel(seriesBuckets[datum.index] ?? ""),
                        value: datum.value,
                        index: datum.index,
                        metric: item.label,
                      });
                    },
                    onSelect: (datum) => {
                      // 点空白处（datum 为 null）= 取消钉住。
                      if (datum === null || datum === undefined) {
                        setTrendReadout(null);
                        return;
                      }
                      setTrendReadout({
                        label: shortBucketLabel(seriesBuckets[datum.index] ?? ""),
                        value: datum.value,
                        index: datum.index,
                        metric: item.label,
                      });
                    },
                    /**
                     * 图下方的读数行：当前点的「时间 · 数值」。
                     *
                     * 没有当前点时显示一句提示，告诉读者「可以移上去看」——
                     * 空白会让读者以为图是死的。
                     */
                    readout: () =>
                      trendReadout !== null && trendReadout.metric === item.label
                        ? h(
                            "div",
                            { style: S.chartReadout },
                            h("span", { style: { opacity: 0.7 } }, trendReadout.label),
                            h(
                              "span",
                              { style: { fontVariantNumeric: "tabular-nums", fontWeight: 600 } },
                              item.key === "durationMs"
                                ? formatMs(trendReadout.value)
                                : groupDigits(trendReadout.value),
                            ),
                          )
                        : h(
                            "div",
                            { style: { ...S.chartReadout, opacity: 0.5 } },
                            t("把鼠标移到图上看某一格的具体值"),
                          ),
                  }),
                ),
                ),
              ],
            )
          : null,
        // 4.5) 裁决统计：allow / ask / reject。
        //
        // 与上面的用量统计是**两套口径**：用量回答「钱花在哪」，裁决回答
        // 「模型到底拦下了多少、惊动了用户多少次」。两者不能互相换算——
        // 一次降级没有裁决却花了时间，一次缓存命中的裁决照常计入却没花钱。
        outcomes !== null && (outcomes.decided > 0 || outcomes.none > 0)
          ? statsSection(
              "verdicts",
              "裁决统计（allow / ask / reject）",
              [
              h(
                "p",
                { className: "de-stats__sub" },
                "决策模型的裁决结果：放行 = 动作照常进行；询问 = 升级人工确认；拦截 = 动作被拦下。",
              ),
              /**
               * 裁决构成条：三格占比一眼可见。
               *
               * 放在卡片**之后**：卡片给的是三个绝对数（要核对具体数字时
               * 看它），这条给的是三者的**比例形状**（要判断「是不是被拦
               * 得太多」时看图）。先数字后形状，符合「先核对再判断」的顺序。
               *
               * 「未裁决」刻意不进这条：它不是第四种裁决结果，而是
               * 「这次根本没产生裁决」（降级、答案形状不符）。把它和
               * allow/ask/reject 拼成一条 100% 的条，会让「降级很多」
               * 看起来像「模型总是在拦/放」，那是两种完全不同的状况。
               */
              charts !== null && outcomes.decided > 0
                ? h(
                    "div",
                    { className: "de-stats__charts" },
                    renderOutcomeBar(charts, outcomes),
                  )
                : null,
              h(
                "div",
                { className: "de-stats__metrics" },
                ...[
                  { label: "放行 allow", value: outcomes.allow, tone: "allow" },
                  { label: "询问 ask", value: outcomes.ask, tone: "ask" },
                  { label: "拦截 reject", value: outcomes.reject, tone: "reject" },
                  { label: "未裁决", value: outcomes.none },
                ].map((item) =>
                  statsMetric({ key: item.label, label: item.label, value: groupDigits(item.value), tone: item.tone }),
                ),
              ),
              // 按决策点分：哪个点在拦、在问，一目了然。
              outcomePoints.length > 0
                ? statsTable(
                    "outcome-points",
                    h(
                      "table",
                      { className: "de-stats__table" },
                      h(
                        "thead",
                        null,
                        h(
                          "tr",
                          null,
                          h("th", { className: "de-stats__th de-stats__th--name" }, "决策点"),
                          h("th", { className: "de-stats__th" }, "放行"),
                          h("th", { className: "de-stats__th" }, "询问"),
                          h("th", { className: "de-stats__th" }, "拦截"),
                          h("th", { className: "de-stats__th" }, "未裁决"),
                        ),
                      ),
                      h(
                        "tbody",
                        null,
                        ...outcomePoints.map((point) =>
                          h(
                            "tr",
                            { key: `outcome/${point.point}` },
                            h("td", { className: "de-stats__td de-stats__td--name" }, pointLabels[point.point] ?? point.point),
                            h("td", { className: "de-stats__td" }, groupDigits(point.allow)),
                            h("td", { className: "de-stats__td" }, groupDigits(point.ask)),
                            h("td", { className: "de-stats__td" }, groupDigits(point.reject)),
                            h("td", { className: "de-stats__td" }, groupDigits(point.none)),
                          ),
                        ),
                      ),
                    ),
                  )
                : null,
              // 漏登记的裁决必须显式提示：否则它只是让数字**偏小**，
              // 而偏小的数字看着仍然合理——这是最难自查的一类错。
              outcomes.otherVerdictCount > 0
                ? statsNotice(
                    "warn",
                    t("有 {count} 条裁决未归类：", { count: groupDigits(outcomes.otherVerdictCount) })
                      + outcomes.otherVerdicts.map((item) => t("{verdict}（{count}）", { verdict: item.verdict, count: groupDigits(item.count) })).join(t("、"))
                      + t("。这是新增决策点或裁决词后忘了登记导致的。"),
                    "unclassified",
                  )
                : null,
              ],
            )
          : null,
        // 5) 横向对比 + 节省量对比。区间内没有记录时说明原因，
        //    而不是显示一张空表让人以为统计坏了。
        rows.length > 0
          ? statsSection(
              "compare",
              "横向对比（provider × model）",
              [
              /**
               * 排序条：谁花得多、一眼可见（表格之前）。
               *
               * 为什么用「次数」而不是 token：行数一多（十几个组合很常见），
               * 横向条的标签会挤在一起；次数是最短、量级最同质的指标，
               * 排出来的长度差最容易读。token 的绝对值跨模型差好几个数量级，
               * 画在同一根轴上会让小模型缩成看不见的一根线。
               *
               * 只取前 8 个：多出来的会让条形密到读不出标签，而**表格里
               * 全都在**——图表负责「看出头部」，表格负责「查具体值」。
               */
              charts !== null && rows.length > 0
                ? h(
                    "div",
                    { className: "de-stats__charts" },
                    renderRanking(
                      charts,
                      [...rows]
                        .sort((a, b) => Number(b.requests ?? 0) - Number(a.requests ?? 0))
                        .slice(0, 8)
                        .map((row) => ({
                          label: `${comboName(row)} · ${row.model}`,
                          value: Number(row.requests ?? 0),
                        })),
                      {
                        label: "请求次数对比",
                        summary: t("前 {count} 个组合的请求次数对比", { count: Math.min(8, rows.length) }),
                      },
                    ),
                  )
                : null,
              statsTable(
                "compare-rows",
                h(
                  "table",
                  { className: "de-stats__table" },
                  h(
                    "thead",
                    null,
                    h(
                      "tr",
                      null,
                      h("th", { className: "de-stats__th de-stats__th--name" }, "provider / model"),
                      ...compareColumns.map((column) => sortableTh(column, filter, setFilter)),
                      // 缓存命中单独给出：它是「本插件省了多少」的直接来源，
                      // 混在次数里就看不出节省是从哪来的。
                      h("th", { className: "de-stats__th", key: "cached" }, "命中缓存"),
                    ),
                  ),
                  h(
                    "tbody",
                    null,
                    ...rows.map((row) =>
                      h(
                        "tr",
                        { key: `${row.provider}/${row.model}` },
                        h(
                          "td",
                          { className: "de-stats__td de-stats__td--name" },
                          h("div", null, comboName(row)),
                          h("div", { className: "de-stats__td--sub" }, row.model),
                        ),
                        h("td", { className: "de-stats__td" }, groupDigits(row.requests)),
                        h("td", { className: "de-stats__td" }, groupDigits(row.inputTokens)),
                        h("td", { className: "de-stats__td" }, groupDigits(row.outputTokens)),
                        h("td", { className: "de-stats__td" }, formatMs(row.durationMs)),
                        h("td", { className: "de-stats__td" }, formatMs(row.avgDurationMs)),
                        h("td", { className: "de-stats__td" }, groupDigits(row.cached)),
                      ),
                    ),
                  ),
                ),
              ),
              h(
                "h4",
                { className: "de-stats__subtitle" },
                "节省量对比（观察模式：基线 → 实际）",
              ),
              /**
               * 这一节的说明必须紧贴表格。
               *
               * 表格上方一句「节省量只统计观察模式」——读者在看到数字的
               * **那一刻**就知道它的来源，而不是要翻到页面底部的脚注。
               * 放到脚注里等于没说：看表的人不会先读完脚注。
               */
              h(
                "p",
                { className: "de-stats__hint" },
                savingsUnavailable
                  ? t("这段时间没有观察模式的记录，无法对比普通 LLM 路径与决策模型路径。把相关决策点切到「观察」后，这里才会出现可比对的节省量。")
                  : t("本节只统计「观察」模式的记录（本次 {count} 条）。", { count: groupDigits(observeRequests) })
                    + t("观察模式下决策模型只记录、不改变行为，因此同一批工作既有普通 LLM 的实际消耗，也有决策模型「本该怎么跑」的结果——两者比的是同一批活。"),
              ),
              /**
               * 节省量的形状：基线 vs 实际（右侧竖线是基线，条是实际）。
               *
               * 节省量最容易误读的地方是「它到底相对什么」——表格里两列
               * 数字并排，读者得心算才知道省了多少，而且很容易把两个
               * 不同口径的数相减（比如拿生效模式的消耗去减观察模式的节省）。
               * 画在同一条轴上之后，「省了多少」是看得见的长度差，
               * 基线就是那条刻度的右端，口径不需要再解释。
               *
               * `savingsUnavailable` 时整块不画：这时候没有观察模式的
               * 记录，画一条「实际 = 基线」的满格条会被读成「一点没省」。
               */
              charts !== null && savingsUnavailable !== true && totals !== null
                ? h(
                    "div",
                    { className: "de-stats__charts" },
                    ...(
                      [
                        {
                          key: "inputTokens",
                          label: "input token",
                          baseline: Number(totals.observeBaseInputTokens ?? 0),
                          actual: Number(totals.observeInputTokens ?? 0),
                        },
                        {
                          key: "outputTokens",
                          label: "output token",
                          baseline: Number(totals.observeBaseOutputTokens ?? 0),
                          actual: Number(totals.observeOutputTokens ?? 0),
                        },
                      ]
                    ).map((item) =>
                      h(
                        "div",
                        { key: `savings-bullet/${item.key}` },
                        h("div", { className: "de-stats__hint" },
                          t("{label}（实际 vs 基线）", { label: t(item.label) })),
                        renderSavingsBullet(charts, item.baseline, item.actual, t(item.label)),
                      ),
                    ),
                  )
                : null,
              statsTable(
                "saved-rows",
                h(
                  "table",
                  { className: "de-stats__table" },
                  h(
                    "thead",
                    null,
                    h(
                      "tr",
                      null,
                      h("th", { className: "de-stats__th de-stats__th--name" }, "provider / model"),
                      ...savedColumns.map((column) => sortableTh(column, filter, setFilter)),
                    ),
                  ),
                  h(
                    "tbody",
                    null,
                    ...rows.map((row) =>
                      h(
                        "tr",
                        { key: `saved/${row.provider}/${row.model}` },
                        h(
                          "td",
                          { className: "de-stats__td de-stats__td--name" },
                          h("div", null, comboName(row)),
                          h("div", { className: "de-stats__td--sub" }, row.model),
                        ),
                        // 「实际」两列也只显示观察模式的部分——它们与旁边的
                        // 「省」列必须同源，否则读者会拿生效模式的消耗去
                        // 减观察模式的节省，得出一个毫无意义的数。
                        h("td", { className: "de-stats__td" }, groupDigits(row.observeInputTokens ?? 0)),
                        h("td", { className: "de-stats__td de-stats__td--saved" }, groupDigits(row.savedInputTokens)),
                        h("td", { className: "de-stats__td" }, groupDigits(row.observeOutputTokens ?? 0)),
                        h("td", { className: "de-stats__td de-stats__td--saved" }, groupDigits(row.savedOutputTokens)),
                        h("td", { className: "de-stats__td" }, formatMs(row.observeDurationMs ?? 0)),
                        h("td", { className: "de-stats__td de-stats__td--saved" }, formatMs(row.savedDurationMs)),
                        h("td", { className: "de-stats__td de-stats__td--saved" }, formatRatio(row.savedRatio)),
                      ),
                    ),
                  ),
                ),
              ),
              ],
            )
          : customIncomplete
            ? statsNotice("plain", "请填写完整的起止时间。", "custom-incomplete")
            : stats === null
              ? statsNotice("plain", "正在读取统计…", "stats-loading")
              : statsNotice(
                  "plain",
                  "该时间范围内没有统计记录。统计从插件记录决策请求时开始累积。",
                  "stats-empty",
                ),
        // 6) 按决策点分账：同一个 provider/model 上，哪个点在花钱一目了然。
        Array.isArray(stats?.byPoint) && stats.byPoint.length > 0
          ? statsSection(
              "by-point",
              "按决策点分账",
              [
              /**
               * 圆环：哪个决策点在花钱、占多大比重。
               *
               * 为什么这一块特别需要图：表格里七行数字，读者要靠心算才知道
               * 「工具授权占了快一半」——而那正是这一节最该一眼看出的事。
               *
               * 排序口径用**请求次数**而不是 token：次数是最同质的量（一次
               * 就是一次），token 跨决策点能差好几个数量级，小的会被压成
               * 一根看不见的细线。token 的构成在下面的表里逐行可查。
               *
               * 图例与图型共用**同一个已排序数组**：先排序再同时喂给两者，
               * 颜色和名字才不会错位（错位不报错，只会让人读错决策点）。
               */
                charts !== null && Array.isArray(stats?.byPoint) && stats.byPoint.length > 0
                ? renderPointDonut(
                    charts,
                    [...stats.byPoint]
                      .filter((point) => Number(point.requests ?? 0) > 0)
                      .sort((a, b) => Number(b.requests ?? 0) - Number(a.requests ?? 0))
                      .map((point) => ({
                        // `id` 与 `label` 分开：id 用于「隐藏了哪一个」与
                        // 「颜色绑定在谁身上」，label 只用于显示。用 label 当键
                        // 会在两个决策点同名时互相串掉（服务端下发的名字若重复）。
                        id: point.point,
                        label: pointLabels[point.point] ?? point.point,
                        value: Number(point.requests ?? 0),
                      })),
                    {
                      totalLabel: "请求次数",
                      hidden: hiddenPoints,
                      onToggle: togglePointHidden,
                      /**
                       * 不传 `onActive` / `onSelect` / `readout`。
                       *
                       * 交互版圆环自带读数气泡：指针停在楔形上时，图上方会浮出
                       * 「工具授权 75%, 120」。所以界面**不需要**再在图下面加
                       * 一行说明——那行以前是自己实现的一份重复读数（还要额外
                       * 维护一份 React state 与两个回调），而它说的事图已经说了。
                       */
                    },
                  )
                : null,
              statsTable(
                "by-point-rows",
                h(
                  "table",
                  { className: "de-stats__table" },
                  h(
                    "thead",
                    null,
                    h(
                      "tr",
                      null,
                      h("th", { className: "de-stats__th de-stats__th--name" }, "决策点"),
                      h("th", { className: "de-stats__th" }, "次数"),
                      h("th", { className: "de-stats__th" }, "input"),
                      h("th", { className: "de-stats__th" }, "output"),
                      h("th", { className: "de-stats__th" }, "总耗时"),
                      h("th", { className: "de-stats__th" }, "均耗时"),
                      h("th", { className: "de-stats__th" }, "命中缓存"),
                    ),
                  ),
                  h(
                    "tbody",
                    null,
                    ...stats.byPoint.map((point) =>
                      h(
                        "tr",
                        { key: `point/${point.point}` },
                        h("td", { className: "de-stats__td de-stats__td--name" }, pointLabels[point.point] ?? point.point),
                        h("td", { className: "de-stats__td" }, groupDigits(point.requests)),
                        h("td", { className: "de-stats__td" }, groupDigits(point.inputTokens)),
                        h("td", { className: "de-stats__td" }, groupDigits(point.outputTokens)),
                        h("td", { className: "de-stats__td" }, formatMs(point.durationMs)),
                        h("td", { className: "de-stats__td" }, formatMs(point.avgDurationMs)),
                        h("td", { className: "de-stats__td" }, groupDigits(point.cached)),
                      ),
                    ),
                  ),
                ),
              ),
              ],
            )
          : null,
        // 7) 口径脚注。用户必须知道「省了多少」是相对什么算的，否则会把
        //    估算当成实测——那是最难发现也最难解释的偏差。
        stats !== null
          ? statsSection(
              "method",
              "口径说明",
              [
              h(
                "p",
                { className: "de-stats__sub" },
                "节省量只统计「观察」模式的记录。观察模式下决策模型只记录、不改变行为，于是同一批工作既有普通 LLM 的实际消耗，也有决策模型「本该怎么跑」的结果——两者比的是同一批活，这个对比才成立。在「生效」模式下普通 LLM 路径并没有真的发生，「省了多少」只能是事后估算，因此不计入本表。",
              ),
              h(
                "p",
                { className: "de-stats__sub" },
                "基线 = 不启用本插件的缓存与上下文压缩时，同样的工作本应消耗的 token 与时间。节省量相对基线计算（比例的分母是基线）；没有可归因的优化时节省量为 0。平均耗时按**真实请求**计算，不含缓存命中（那一次根本没发请求）。思考模式（think_mode）是用户配置而非插件优化，刻意不计入节省。",
              ),
              /**
               * 模式分账：让用户一眼看出「节省为 0」的原因。
               *
               * 「观察模式下确实没省」与「这段时间根本没在观察模式跑」是
               * 两件完全不同的事，而它们的数字都是 0。没有这张分账，
               * 读者只能靠猜。
               */
              savingsMeta !== null
                ? h(
                    "p",
                    { className: "de-stats__meta" },
                    t("本区间按模式分账：观察 {observe} 条", { observe: groupDigits(savingsMeta.byMode?.observe ?? 0) })
                      + t(" · 生效 {enforce} 条", { enforce: groupDigits(savingsMeta.byMode?.enforce ?? 0) })
                      + t(" · 关闭 {off} 条", { off: groupDigits(savingsMeta.byMode?.off ?? 0) })
                      + t(" · 未知模式（历史） {unknown} 条。", { unknown: groupDigits(savingsMeta.byMode?.unknown ?? 0) })
                      + t("只有「观察」的记录参与节省量计算。"),
                  )
                : null,
              stats.legacy?.included === true
                ? statsNotice(
                    "warn",
                    t("含 {count} 条由旧遥测推算的历史记录：", { count: groupDigits(stats.legacy.count) })
                      + t("provider 按模型名反推（Kev/SemIf→硅基流动），未知模型保留未知；但 output token 与耗时基线仍是推算值，耗时基线取同组真实请求的均值。"),
                    "legacy-note",
                  )
                : null,
              stats.store !== null && stats.store !== undefined
                ? h(
                    "p",
                    { className: "de-stats__meta" },
                    t("统计文件：{path}", { path: stats.store.path })
                      + t(" · 已写 {count} 条", { count: groupDigits(stats.store.written) })
                      + (stats.store.failed > 0 ? t(" · 写盘失败 {count} 条", { count: groupDigits(stats.store.failed) }) : "")
                      + (stats.store.dropped > 0 ? t(" · 队列溢出丢弃 {count} 条", { count: groupDigits(stats.store.dropped) }) : ""),
                  )
                : null,
              ],
            )
          : null,
      );
    }


    /**
     * 分组元数据：id → { title, tone }，同时是各配置 tab 的标题与 id。
     *
     * tone 决定正文竖线的颜色：
     *   business（连接方式）/ warn（守卫行为）/ success（记录与展示）/ neutral（任务档位）。
     *
     * 为什么任务档位是 neutral 而不是新色：前三组已经是
     * 「强调 / 警示 / 正向」这三档语义色，再加新色等于把颜色当成
     * 装饰。任务档位属于「调优与诊断」，中性最贴切。
     */
    const SECTION_META = {
      connection: { title: "连接方式", tone: "business" },
      guard: { title: "守卫行为", tone: "warn" },
      record: { title: "记录与展示", tone: "success" },
      taskTier: { title: "任务档位", tone: "neutral" },
    };


    /**
     * 分派偏好三档的显示名（DEC-134）。
     *
     * 值与决策点自己 scope 选项同名（inline / default / delegate）不是巧合：
     * 用户选「偏内联」时最想要的就是 inline 那条分支，选「偏分派」时就是
     * subagent / team 分支。同名让配置、日志、界面三处说的是同一句话。
     *
     * 中文名与「子任务分派」的裁决词保持一致（inline = 自己接着做），用户不必
     * 在两套词之间换算。
     */
    const DELEGATE_PREFERENCE_LABELS = {
      inline: "偏内联",
      default: "不偏置",
      delegate: "偏分派",
    };



    /* ============================================================
     * 分段控件（DEC-142）—— 设置页所有 segmented control 的唯一渲染入口
     *
     * 统一前页面上有三种长相：透明未选中、灰底未选中（来自
     * .de-cfg__control button[aria-pressed] 的通用背景）、以及 guard behavior
     * 按 data-tone 给 enforce / observe 不同高亮色。现在所有分段控件都走这里：
     *   - 容器 .de-cfg__seg（块级再加 --block）；
     *   - 单个 .de-cfg__seg-thumb 高亮滑块（aria-hidden）；
     *   - 每段 .de-cfg__seg-item，选中态只由 aria-pressed 表达。
     *
     * 滑块不需要 React state / ref：位置完全由容器的 --de-seg-index 与
     * --de-seg-count 两个变量决定，宽度按等宽 grid 等比算出。切换选中项时
     * React 只更新这两个变量，CSS transform 过渡负责把高亮从旧段滑到新段；
     * 不用测量 offsetLeft / offsetWidth，窗口缩放或标签变化都不会错位。
     *
     * options:
     *   items: [{ key?, label, active?, disabled?, title?, id?, attrs?, onClick? }]
     *   block?: 占满正文列（密钥保存位置 / 人工审核比例）
     *   role?, ariaLabel?, className?, attrs?（如 data-field / key）, style?
     * ============================================================ */

    function segmentedControl(options) {
      const opts = options ?? {};
      const items = Array.isArray(opts.items) ? opts.items : [];
      const count = Math.max(items.length, 1);
      let activeIndex = items.findIndex((item) => item?.active === true);
      if (activeIndex < 0) activeIndex = 0;
      const classes = ["de-cfg__seg"];
      if (opts.block === true) classes.push("de-cfg__seg--block");
      if (typeof opts.className === "string" && opts.className.trim() !== "") {
        classes.push(opts.className.trim());
      }
      const props = {
        className: classes.join(" "),
        "data-seg-sliding": "true",
        "data-seg-count": String(count),
        style: {
          ...(opts.style !== null && typeof opts.style === "object" ? opts.style : {}),
          "--de-seg-index": String(activeIndex),
          "--de-seg-count": String(count),
        },
      };
      if (typeof opts.role === "string" && opts.role !== "") props.role = opts.role;
      if (typeof opts.ariaLabel === "string" && opts.ariaLabel !== "") props["aria-label"] = opts.ariaLabel;
      if (opts.attrs !== null && typeof opts.attrs === "object") {
        for (const [key, value] of Object.entries(opts.attrs)) {
          if (value !== undefined) props[key] = value;
        }
      }
      const buttons = items.map((item, index) => {
        const buttonProps = {
          type: "button",
          key: item?.key ?? "seg-" + index,
          className: "de-cfg__seg-item",
          "aria-pressed": item?.active === true,
          disabled: item?.disabled === true,
        };
        if (typeof item?.title === "string") buttonProps.title = item.title;
        if (typeof item?.id === "string") buttonProps.id = item.id;
        if (item?.attrs !== null && typeof item?.attrs === "object") {
          for (const [key, value] of Object.entries(item.attrs)) {
            if (value !== undefined) buttonProps[key] = value;
          }
        }
        if (typeof item?.onClick === "function") buttonProps.onClick = item.onClick;
        return h("button", buttonProps, item?.label);
      });
      return h(
        "div",
        props,
        h("span", { className: "de-cfg__seg-thumb", "aria-hidden": "true", key: "seg-thumb" }),
        ...buttons,
      );
    }
    /**
     * 配置页：仿照内置 dsh-rewind-plugin 的卡片布局——
     * 每行左侧是「标题 + 灰色说明」，右侧是控件。
     *
     * **改完即保存，没有「保存」按钮**：
     *   - 开关 / 下拉 / 分段控件：点一下就落盘；
     *   - 文本框（地址、请求头）：停手 `AUTOSAVE_DELAY_MS` 后落盘，失焦立刻落盘；
     *   - API Key：失焦或回车才落盘（见 `commitKey`）。
     * 落盘状态显示在底部一行（保存中 / 已保存 / 失败原因 + 重试），
     * 取代了原来那个按钮。
     *
     * 数据全部走本插件自己的 `/api/decision-engine/*`，**不用** settings 服务
     *（旧插件死在 `settings.installSection` 上）。落盘即改写 config.yml。
     *
     * @param props - 槽位属性；`view === "summary"` 时只渲染一行摘要文本。
     */
    function DecisionEnginePage(props) {
      const [status, setStatus] = react.useState(null);
      // 密钥输入按 provider 分槽（键 = provider id）：切到别的 provider 时，
      // 这一格不该带过去，否则容易把 A 的 key 存到 B 名下。槽位不预置名单——
      // 读的时候一律 `?? ""`，新增 provider 不必再改这里。
      const [keyInputs, setKeyInputs] = react.useState({});
      const [busy, setBusy] = react.useState("");
      const [msg, setMsg] = react.useState(null);
      const [loading, setLoading] = react.useState(true);
      // 草稿初值是 null（= 还没有用户改动）。渲染时从服务端状态派生，
      // 而不是在这里写一份硬编码默认：否则「status 已回来但 useEffect 还没跑」
      // 的那一帧会显示错的值（例如把 custom 显示成 systemone）。
      const [draftState, setDraft] = react.useState(null);
      // provider 草稿：与主配置分开保存，因为 custom 的五个字段是「先填后切」，
      // 混进主 draft 会让「只切 provider」也顺手把没填完的 custom 值写进去。
      const [providerDraftState, setProviderDraft] = react.useState(null);
      // 保存位置：credentials（默认）| config
      const [storageDraft, setStorageDraft] = react.useState(null);
      // 服务端校验失败的原因（如 base URL 非法）单独展示，与「已保存」区分。
      const [providerError, setProviderError] = react.useState("");
      // 可选模型列表：从 /models 拉取（只含决策端点真正接受的模型）。
      const [models, setModels] = react.useState([]);
      const [modelsState, setModelsState] = react.useState("idle");
      // 决策点：元数据与实测分账都由服务端下发，前端不硬编码清单。
      const [decisions, setDecisions] = react.useState(null);
      // 待保存的模式改动（id → mode）；null 表示该行未改动，沿用服务端值。
      const [pointsDraft, setPointsDraft] = react.useState({});
      // ---- 统计与对比 ----
      // 统计结果：null = 还没拉过；对象 = 拉到了（区间内可能没数据）。
      const [stats, setStats] = react.useState(null);
      // 统计请求的失败原因。
      const [statsError, setStatsError] = react.useState("");
      // 当前统计的筛选条件：范围预设 + 自定义起止 + 排序。
      // 用一个对象存，改动时整体替换——比六个独立 state 好管。
      const [statsFilter, setStatsFilter] = react.useState({
        preset: "today",
        start: "",
        end: "",
        sort: "inputTokens",
        dir: "desc",
      });
      /**
       * 当前 tab：四个配置分组 + 统计。
       *
       * 原本 config 是一个大 tab，里面挂着四个可折叠分组；现在四组各自
       * 是一级 tab（connection / guard / record / model），与 stats 并列。
       * 五者都是页面级导航：点一下直接切内容，不必先展开再找。
       *
       * 初值 connection：它是第一次进来最可能要动的一组（连到哪儿）。
       */
      const [tab, setTab] = react.useState("connection");
      /**
       * 统计页的静态元数据（可选范围清单 + 标签），与每次查询的结果分开存。
       *
       * 分开存的原因：`stats` 在「自定义范围还没填完」时会被清成 null，
       * 如果预设清单也只从 `stats` 取，那一行的按钮会全部消失——用户既看不到
       * 可选范围，也切不回别的预设，被卡在自己没填完的表单里。
       * 清单与标签是不随查询变的元数据，拿到一次就该留着。
       */
      const [statsMeta, setStatsMeta] = react.useState({ presets: [], labels: {} });

      // 用 ref 保存「用户是否有未保存改动」，使 refresh 不因状态变化而重建。
      // 否则落盘时 setDirty(false) → refresh 换新引用 → useEffect 再跑一次，
      // 与 flush 里的 setStatus 竞争，可能用旧值把刚保存的开关覆盖回去（表现为回弹）。
      const dirtyRef = react.useRef(false);
      const savingRef = react.useRef(false);
      // 落盘状态：null（无提示）| "saving" | "saved" | { error }。取代原来的保存按钮。
      const [saveState, setSaveState] = react.useState(null);
      /**
       * 图表模块就绪状态（见 loadCharts）。
       *
       * 同样放在所有 useState 的**末尾**（理由见上一条）：测试按
       * 「第 n 个 useState」注入状态，插在中间会把既有槽位全部挪位。
       * 这是本次改动唯一新增的状态槽位，排在最后，既有槽位序号不变。
       *
       * 初值不是 `null` 而是当前已加载的模块：用户切走再切回统计页时，
       * 分块早已缓存，直接拿到模块即可，不必再经历一次 loading。
       */
      const [chartsReady, setChartsReady] = react.useState(() => chartsModule);
      /**
       * 圆环里被**手动隐藏**的决策点 id 集合。
       *
       * 为什么需要这个功能：「工具授权」这类决策点常年占 95% 以上，圆环上
       * 它一格吃掉几乎整个圆周，其余几个点挤成一条几像素的细边——于是
       * 「它们之间的相对比例」这件事在图上彻底读不出来。隐藏掉那个巨无霸后，
       * 剩下的点会**重新归一化**（各自占比按剩余总量算），彼此的比例才看得清。
       *
       * 存的是「被排除的」而不是「被选中的」：默认全显示，用户点掉不想看的
       * 那一个。若存「被选中」，区间换了、决策点集合变了时默认值就会变成
       * 「什么都不显示」——那是一屏空白，而不是一份正常的图。
       *
       * 为什么是 Set 而不是数组：判断「这个点是否隐藏」在每次渲染里对每个
       * 决策点各做一次，数组的 includes 是线性查找；Set 的 has 是常数级。
       */
      const [hiddenPoints, setHiddenPoints] = react.useState(() => new Set());

      /**
       * 走势图的**当前点读数**（hover 移动 / 点击钉住时更新）。
       *
       * 为什么需要它自己一份状态：交互版图型把「当前是第几个点」放在**组件
       * 内部**，外部拿不到——只能通过 `onActive` / `onSelect` 回调把值带出来。
       * 没有这块读数，交互就只剩下一根会动的线：读者看到高亮圆点，却不知道
       * 那个点是多少。
       *
       * 存成 `{ label, value, index }` 而不是裸数字：要显示的是「14时 · 128 次」，
       * 时间标签与数值必须一起带出来。
       */
      const [trendReadout, setTrendReadout] = react.useState(null);

      /**
       * 「危险权限申请」开关的风险提示是否打开（DEC-089）。
       *
       * 为什么它必须是一个独立的渲染状态，而不是借用 `msg` 或草稿：对话框
       * 要在**开关真正落盘之前**拦住这次点击——用户点「取消」时开关必须还是
       * 关的、磁盘上也不该有任何改动。借草稿表达会让「取消」变成一次有值的
       * 保存，那正是「我只是想看看它说什么，结果被打开了」这类事故。
       *
       * 放在所有 useState 的**最末尾**（理由同 `chartsReady`）：
       * 渲染测试按「第 n 个 useState」注入状态，插在中间会把既有槽位全部挪位。
       */
      const [dangerConfirmOpen, setDangerConfirmOpen] = react.useState(false);

      /**
       * 「连续慢调用」的当前状态（DEC-090）。
       *
       * 形状与 `/slow-calls` 的响应一致：`{ active, streak, needed, thresholdMs,
       * lastDurationMs, sinceAt }`；`null` = 还没读到（此时**不显示**任何提示，
       * 而不是显示「一切正常」——没读到与确实没变慢是两件事）。
       *
       * 为什么放在所有 useState 的**最末尾**：渲染测试按「第 n 个 useState」
       * 注入状态，插在中间会把既有槽位全部挪位。
       */
      const [slowCalls, setSlowCalls] = react.useState(null);

      /**
       * 自定义 provider 列表草稿（无限多条）。
       *
       * 与 `providerDraft` 分开：那一个存的是「当前选中哪一家 + 老单槽
       * custom 的五个字段」，而这里存的是**整份列表**。混在一起的话，
       * 「编辑第 2 条」与「切换选中项」会互相覆盖。
       *
       * 初值 `null` = 还没被用户改动，渲染时从 `/status` 派生
       * （`customDraftFromStatus`），与 `draft` / `providerDraft` 同一套规则。
       *
       * 放在所有 useState 的**最末尾**：渲染测试按「第 n 个 useState」注入
       * 状态，插在中间会把既有槽位全部挪位。
       */
      const [customDraftState, setCustomDraft] = react.useState(null);

      /**
       * 任务档位页当前展示哪一档模型组（DEC-142）。
       *
       * 三档收进一个 segmented control，切换只是界面状态：默认先看关键/攻坚，
       * 不写配置、不触发保存。放在所有 useState 的**最末尾**（理由同
       * chartsReady）：渲染测试按「第 n 个 useState」注入状态，不能挪动既有槽位。
       */
      const [activeTaskTier, setActiveTaskTier] = react.useState("critical");

      /**
       * 切换某个决策点在圆环里的显示/隐藏。
       *
       * 用新 Set 而不是就地 mutate：React 靠引用比较判断要不要重绘，
       * 就地 `add`/`delete` 会得到同一个引用，界面不更新（点了没反应）。
       */
      const togglePointHidden = react.useCallback((pointId) => {
        setHiddenPoints((previous) => {
          const next = new Set(previous);
          if (next.has(pointId)) next.delete(pointId);
          else next.add(pointId);
          return next;
        });
      }, []);
      // 切到统计页时确保图表分块已开始加载；加载完成（或失败）时重绘一次。
      //
      // 依赖 `tab`：没人打开统计页就不下载分块——那是「只有统计页用得上」
      // 的东西，在配置页提前下载等于让所有人为一个可能不打开的 tab 付费。
      react.useEffect(() => {
        if (tab !== "stats") return;
        if (chartsReady !== null) return;
        let alive = true;
        const unsubscribe = subscribeCharts((mod) => {
          if (alive === true) setChartsReady(mod);
        });
        // `require` 由 factory 注入，这里通过闭包拿到（见 apply 的 factory 参数）。
        void loadCharts(factoryRequire).then((mod) => {
          if (alive === true && mod !== null) setChartsReady(mod);
        });
        return () => {
          alive = false;
          unsubscribe();
        };
      }, [tab, chartsReady]);
      // 配置页样式表（tab 栏、线框按钮、语义色竖线）注进 document.head。
      //
      // 必须留在这里：这是**配置页唯一的注入点**。DEC-104 把折叠分组改成
      // 五个一级 tab 时，原来这个 effect 是和折叠状态绑在一起的，删折叠逻辑
      // 时连它一起删了，结果在真实宿主里整页退化成无样式的裸按钮（灰底、
      // 直角、徽标粘连）。单元测试跑在无 document 的 Node 里、Playwright
      // 复核又自己塞了 CSS，两边都看不见这个缺失——所以这里必须保留，
      // 并且只做一次（注不上就不注，页面照样能渲染）。
      react.useEffect(() => {
        ensureCfgSectionCss();
      }, []);
      // 语言变化时重绘本页。放在所有 useState 之后：测试是按「第 n 个
      // useState」注入状态的，插在中间会把后面的槽位全部挪位。
      useLang();
      /**
       * 待落盘值的唯一真源。
       *
       * 不能用渲染闭包里的 `draft`：`setState` 是异步的，一次事件里改完立刻
       * 发请求时闭包里还是旧值（会把改动存丢）。因此所有控件先同步写这里，
       * 再 setState 触发重绘；flush 只读这里。
       */
      const valuesRef = react.useRef(null);
      /** 每次改动自增：用来判断「响应回来时用户是否又改过」，避免旧快照覆盖新输入。 */
      const editSeqRef = react.useRef(0);
      /** 防抖计时器。 */
      const timerRef = react.useRef(null);
      /** 本次待落盘是否要连配置一起写（仅决策点改动时为 false）。 */
      const pendingRef = react.useRef(null);
      /**
       * 明确提交密钥的 provider（失焦 / 回车）。
       *
       * 与普通改动分开：密钥不能随防抖自动提交，否则打字途中每停一下都会把
       * 半截 key 写进凭据文件；这里记下「这一次是用户按下提交」，flush 时
       * 才把它并进 patch，成功后清空。
       */
      const keyCommitRef = react.useRef(null);
      /**
       * 明确提交密钥的**自定义 provider** 条目 id（失焦 / 回车）。
       *
       * 与 `keyCommitRef` 分开：那个走「顶层 keyField」通道（内置 provider），
       * 这个走 `customProviderKeys` 通道。分开之后 flush 可以各自独立判断
       * 「这次要不要带密钥」，不会把内置格子的提交误判成条目的。
       */
      const customKeyCommitRef = react.useRef(null);

      const refresh = react.useCallback(async () => {
        // 保存进行中不拉状态，避免用旧快照覆盖刚写入的结果。
        if (savingRef.current === true) return;
        try {
          const next = await call("/status");
          setStatus(next);
          if (dirtyRef.current !== true) {
            // 字段表与首屏 / 保存成功后共用一份（draftFromStatus）：
            // 此前三处各手写一份，refresh 这一处漏了 telemetryLevel，于是
            // 「关掉匿名统计 → 退出配置页 → 再进来」下拉又显示 daily。
            setDraft(draftFromStatus(next));
            // provider 回显：保存后重新打开必须看到自己选的那一项与 custom 值。
            // 全部来自服务端 status，前端不缓存、不推断。
            setProviderDraft(providerDraftFromStatus(next));
            setCustomDraft(customDraftFromStatus(next));
            setProviderError(next.providerValid === false ? next.providerError ?? "配置不可用" : "");
          }
          setMsg(null);
        } catch (error) {
          setMsg({ ok: false, text: error.message });
        } finally {
          setLoading(false);
        }
      }, []);

      // 决策点与模型列表都拉一次；失败不阻塞页面渲染。
      react.useEffect(() => {
        refresh();
        loadDecisions();
      }, [refresh]);

      /** 拉取可用决策模型；失败不阻塞页面，只标记状态供 UI 提示。 */
      const loadModels = react.useCallback(async () => {
        setModelsState("loading");
        try {
          const result = await call("/models");
          const list = Array.isArray(result.models) ? result.models : [];
          setModels(list);
          setModelsState(list.length > 0 ? "ok" : "empty");
        } catch {
          setModels([]);
          setModelsState("error");
        }
      }, []);

      /** 拉决策点总览（含每个点的实测 token / 延迟 / 缓存）。 */
      const loadDecisions = react.useCallback(async () => {
        try {
          const result = await call("/decisions");
          setDecisions(result);
        } catch {
          // 拉不到就不显示这一节，而不是显示一排空值误导用户。
          setDecisions(null);
        }
      }, []);

      /**
       * 拉统计数据。
       *
       * 筛选条件全部走**查询参数**发给服务端，前端不做任何聚合计算：
       * 口径（省了多少、基线是什么）只有服务端一处定义，前端再算一遍
       * 必然出现「界面与导出数据对不上」。
       *
       * @param filter - 范围预设、起止、排序字段与方向。
       */
      const loadStats = react.useCallback(async (filter) => {
        // 自定义范围没填全时不发请求：服务端只会回「需要合法的起止时间」，
        // 而那是用户还没填完，不是出错了——把没填完显示成错误很误导。
        if (filter.preset === "custom" && (filter.start.length === 0 || filter.end.length === 0)) {
          setStats(null);
          setStatsError("");
          return;
        }
        const query = new URLSearchParams();
        query.set("preset", filter.preset);
        if (filter.preset === "custom") {
          query.set("start", filter.start);
          query.set("end", filter.end);
        }
        query.set("sort", filter.sort);
        query.set("dir", filter.dir);
        try {
          const result = await call(`/stats?${query.toString()}`);
          setStats(result);
          // 元数据单独留一份：清掉 stats 时预设清单不能跟着消失。
          setStatsMeta({
            presets: Array.isArray(result.presets) ? result.presets : [],
            labels: result.labels ?? {},
          });
          setStatsError("");
        } catch (error) {
          // 拉不到就显示原因，而不是留一张空表让人以为「这段时间没用过」。
          setStatsError(error instanceof Error ? error.message : String(error));
        }
      }, []);

      /**
       * 条件或 tab 变化时重查。
       *
       * 只在统计 tab 打开时才发这一请求：配置 tab 下没人看它，而它每次都要
       * 读完整个统计文件（几万条时不是零成本）。
       */
      react.useEffect(() => {
        if (tab !== "stats") return;
        void loadStats(statsFilter);
      }, [loadStats, statsFilter, tab]);

      /**
       * 拉一次「连续慢调用」状态。
       *
       * 失败时**保持上一次的值**：这个接口只读内存计数器，失败意味着宿主那边
       * 出了别的事（插件刚被卸载、页面正被拆除），而不是「已经不慢了」。
       * 把警告因为一次请求失败就抹掉，等于在最该看它的时候让它消失。
       */
      const loadSlowCalls = react.useCallback(async () => {
        try {
          const result = await call("/slow-calls");
          if (result !== null && typeof result === "object") setSlowCalls(result);
        } catch {
          /* 旁路接口：读不到就保持现状 */
        }
      }, []);

      /**
       * 挂载即拉一次，之后按固定节奏补拉。
       *
       * 为什么**不**只在统计 tab 打开时拉：警告图标画在 tab 栏上，而 tab 栏在
       * 两个 tab 下都在。只在统计页拉的话，用户停在配置页时图标永远不会亮。
       *
       * 节奏 15 秒：这个接口读的是内存里的计数器，成本可以忽略；而决策请求
       * 本身是分钟级频率，"连续 5 次变慢"至少要跨好几分钟，更快地轮询不会
       * 更早看到结果。
       */
      react.useEffect(() => {
        void loadSlowCalls();
        const schedule = typeof window !== "undefined" && typeof window.setInterval === "function"
          ? window.setInterval
          : setInterval;
        const timer = schedule(() => {
          void loadSlowCalls();
        }, 15000);
        // 与决策历史页同理：定时器不阻止进程退出，否则 Node 测试环境会挂着不退。
        if (typeof timer?.unref === "function") timer.unref();
        return () => {
          // 从哪里借的定时器就还给谁（见 19-decisions-view-state.js 的同一段说明）。
          const clear = typeof window !== "undefined" && typeof window.clearInterval === "function"
            ? window.clearInterval
            : clearInterval;
          if (typeof clear === "function") clear(timer);
        };
      }, [loadSlowCalls]);

      // summary 视图只输出一行纯文本（插件列表/包详情用它做摘要）。
      if (props !== null && props !== undefined && props.view === "summary") {
        return "Decision Engine 守卫";
      }

      // 即使状态还没加载回来（或 API 失败），也**照常渲染表单**——
      // API Key 输入框必须在任何情况下都可见可填，否则一旦 status 请求失败
      // 用户就永远看不到输入框。status 缺失时用安全默认值兜底。
      //
      // 兜底值刻意**不含任何具体服务商地址**：地址一律由服务端按 provider
      // 预设下发（providerCatalog / baseUrl）。前端自己写一份默认地址，
      // 就会出现「界面显示 A、实际请求 B」这类最难排查的偏差。
      const view = status ?? {
        enabled: false,
        mode: "shadow",
        provider: "systemone",
        providerLabel: "system one",
        providerValid: true,
        providerError: "",
        providerCatalog: [],
        baseUrl: "",
        // 探测出的可用路径：status 失败时留空（界面不显示那一行）。
        detectedEndpoint: "",
        model: "",
        timeoutMs: 20000,
        keyConfigured: false,
        keyHint: "",
        keyStorage: "credentials",
        keyStatus: {},
        // 兜底也要给出思考模式取值：status 请求失败时下拉框仍要能显示。
        thinkMode: "never",
        thinkModes: ["never", "auto", "always"],
        // 匿名统计的兜底：status 失败时下拉仍要能显示正确档位。
        telemetryLevel: "daily",
        telemetryLevels: ["off", "install", "daily"],
        // 决策历史（DEC-022）的兜底：默认**开**，与服务端 DEFAULTS 一致。
        // 兜底成 false 会让 status 失败那一帧显示成「关」，用户可能顺手拨一下
        // 把开关存成 false——那正是「开关自己弹回去」的来源。
        decisionsTabEnabled: true,
        // 审批卡正文可读化（DEC-042 / DEC-043）的兜底：默认**开**，与服务端
        // DEFAULTS 一致。兜底成 false 会让 status 失败那一帧把开关画成「关」，
        // 用户顺手拨一下就把 false 存下去了——与上面那个开关同一类事故。
        approvalDetailReadable: true,
        // 危险权限申请交决策模型（DEC-089）的兜底：默认**关**，与服务端
        // DEFAULTS 一致。兜底成 true 会让 status 失败那一帧把开关画成开，
        // 用户看着「已开启」，实际一张卡都没接管。
        dangerFullAccessDecider: false,
        // 跟随服务端下发（DEC-030）的兜底：默认**关**，字段与冻结契约一致。
        //
        // 兜底成「开」会让 status 失败那一帧显示成「正在用服务端值」，而实际
        // 生效的是本地手动配置——用户据此以为不必填 key，实际每次请求都失败。
        // 默认关与「后端还没接线」时的真实行为也一致。
        serverProvider: {
          enabled: false,
          active: false,
          endpoint: "",
          label: "服务端下发",
          status: "idle",
          usable: false,
          error: "",
          keyHint: "",
          baseUrl: "",
          model: "",
          endpointStyle: "",
          fetchedAt: 0,
          expiresAt: 0,
          expired: false,
          // 多通道（DEC-099）的兜底：status 失败时列表为空，界面照常渲染
          // （不显示「选哪条」那一行），而不是崩在 `candidates.items` 上。
          candidates: { chosenId: "", activeId: "", chosenMissing: false, chosen: false, probedAt: 0, probing: false, items: [] },
        },
        stats: { requests: 0, cached: 0 },
      };

      /**
       * 生效草稿：没有用户改动时一律从服务端状态派生。
       *
       * 字段表**只有一份**（`draftFromStatus`）：首屏兜底、`refresh()`、
       * 保存成功后的 `applyServerState()` 三处各写一份的下场是漏项——
       * 而漏 `telemetryLevel` 的表现就是「关掉匿名统计、再进来又显示 daily」，
       * 以及「改个别的东西把档位静默写回 daily」。见该函数的注释。
       */
      const draft = draftState ?? draftFromStatus(view);
      // provider 草稿：与主配置分开保存，因为 custom 的字段是「先填后切」，
      // 混进主 draft 会让「只切 provider」也顺手把没填完的自定义地址写进去。
      // 模型不在这里——它跟模型行走，与 provider 切换同步刷新。
      const providerDraft = providerDraftState ?? providerDraftFromStatus(view);
      // 自定义 provider 列表草稿：同样是「没改动就从服务端派生」。
      const customDraft = customDraftState ?? customDraftFromStatus(view);

      // 模型列表自动拉取：打开配置页就该看到当前服务可选的模型，
      // 而不是等用户发现并点「获取」（此前 loadModels 只有按钮一个调用点，
      // 迁移到 custom 的用户打开页面只会看到「自动」一项——正是反馈的问题）。
      // 触发点：状态首次加载完成 + provider / 生效地址变化（切预设、custom
      // base URL 保存后都会变）。/models 只在配置页打开时调用，服务端有
      // 独立超时，不占决策路径。
      const statusLoaded = status !== null && status !== undefined;
      const modelsKey = (view.provider ?? "") + "\u0000" + (view.baseUrl ?? "");
      react.useEffect(() => {
        if (!statusLoaded) return;
        loadModels();
      }, [loadModels, statusLoaded, modelsKey]);

      /**
       * 把服务端返回的完整状态写回本地草稿。
       *
       * 保存成功后**必须**用它而不是各自 setDraft：否则 provider、custom 字段、
       * 主配置三处会各自漂移，表现为「保存后界面显示的还是旧值」。
       */
      const applyServerState = (next) => {
        setStatus(next);
        // 字段表与首屏 / refresh 共用一份（draftFromStatus）：这里缺一项，
        // 丢掉的就不只是显示值——草稿当场画错，下一次保存又把错的提交上去。
        setDraft(draftFromStatus(next));
        setProviderDraft(providerDraftFromStatus(next));
        // 列表也要跟着回写：保存成功后服务端可能已经归一过 id / 补过默认
        // apiKeyEnv，界面上必须显示**归一后的**那份，否则下一次编辑会把
        // 旧值再提交一遍。
        setCustomDraft(customDraftFromStatus(next));
        setProviderError(next.providerValid === false ? next.providerError ?? "配置不可用" : "");
        dirtyRef.current = false;
      };

      // 每次渲染把「当前值」同步进 ref：控件在事件里读它，flush 也读它。
      // 放在渲染期赋值（而不是 useEffect）是必须的——useEffect 在提交之后才跑，
      // 而事件处理器可能在它之前就读到 ref，那样拿到的还是上一次的值。
      valuesRef.current = {
        draft,
        providerDraft,
        keyInputs,
        storageDraft,
        pointsDraft,
        customDraft,
        // 列表是否被用户动过（DEC-108）：空列表只有在「动过」时才提交。
        //
        // `customDraftState` 只由用户动作（增 / 删 / 改条目）与保存成功后的
        // 回写设置，因此「非 null」就等于「这一份不再是首次派生的原样」。
        // 少了这个标记，「删掉最后一条」会提交不出 `customProviders: []`，
        // 删除变成静默无效——按钮消失又回来。
        customDraftTouched: customDraftState !== null,
      };

      /**
       * 自动保存引擎。
       *
       * 三个动作：
       *   - `scheduleSave(partial, immediate)`：控件改动后调用。先**同步**并入
       *     `valuesRef`，再按需立即（开关/下拉）或防抖（文本框）落盘。
       *   - `flush()`：真正发请求。串行、合并，按需分两次（`/config` + `/decisions`）。
       *   - `commitKey(provider)`：密钥的「明确提交」（失焦 / 回车）。
       *
       * 三条不变量（都是这个界面反复踩过的坑）：
       *
       *   1. 同一时刻只有一个请求在飞（`savingRef`）。期间的改动只并入
       *      `valuesRef`，等这次回来再发——并发保存会让两次快照互相覆盖。
       *   2. 响应回来时若用户又改过（`editSeqRef` 变了），**不覆盖草稿**，
       *      只刷新服务端状态。否则「保存中的输入被旧快照冲掉」= 回弹。
       *   3. 失败不丢输入、也不自动重试：原因写进状态行，等用户改或点重试。
       *      自动重试一个注定 400 的请求只会刷屏。
       */
      const flushRef = react.useRef(null);

      /** 同步记录一次改动，并安排落盘（`immediate` 用于离散控件）。 */
      const scheduleSave = (partial, immediate) => {
        valuesRef.current = { ...valuesRef.current, ...(partial ?? {}) };
        editSeqRef.current += 1;
        dirtyRef.current = true;
        // 防抖窗口里就先把状态改成「待保存」：否则这一小段时间还挂着上一次的
        // 「已保存」，用户会以为刚才那一下已经落盘了。
        setSaveState("pending");
        if (timerRef.current !== null) {
          clearTimeout(timerRef.current);
          timerRef.current = null;
        }
        if (immediate === true) {
          void flushRef.current();
          return;
        }
        // 文本框：停手 AUTOSAVE_DELAY_MS 之后再落盘，避免每敲一个字符一次请求。
        timerRef.current = setTimeout(() => {
          timerRef.current = null;
          void flushRef.current();
        }, AUTOSAVE_DELAY_MS);
      };

      /**
       * 明确提交密钥（失焦 / 回车）。
       *
       * 密钥刻意**不**跟着防抖走：粘贴后停一下就把半截 key 写进凭据文件，
       * 是比多点一次更糟的体验。这里只记「这一次是用户按下提交」。
       */
      const commitKey = (provider) => {
        const raw = (valuesRef.current.keyInputs[provider] ?? "").trim();
        // 留空 = 不修改（与旧版一致）；太短的多半是没贴完，不落盘，给一句提示。
        if (raw.length === 0) return;
        if (raw.length < 10) {
          setSaveState({ error: "未保存：密钥太短（至少 10 个字符）" });
          return;
        }
        keyCommitRef.current = provider;
        editSeqRef.current += 1;
        dirtyRef.current = true;
        if (timerRef.current !== null) {
          clearTimeout(timerRef.current);
          timerRef.current = null;
        }
        void flushRef.current();
      };

      /**
       * 落盘一次。
       *
       * 决策点走独立的 `/decisions` 而不是复用 `/config`：那两份配置的校验规则
       * 不同（决策点要拒绝未实装的点），混在一起容易互相放宽。
       */
      const flush = async () => {
        if (savingRef.current === true) return;
        if (dirtyRef.current !== true) return;
        const values = valuesRef.current;
        const seq = editSeqRef.current;
        const keyCommit = keyCommitRef.current;
        const customCommit = customKeyCommitRef.current;
        const decisionsBody = pendingDecisions(values, decisions);
        // 打字途中的非法地址：整笔延后（服务端必然拒绝，那一次 400 只是噪音）。
        // 决策点与地址无关，仍然照常落盘——否则改个决策点也会被地址卡住。
        const selectedCatalogItem = (view.providerCatalog ?? []).find(
          (item) => item.id === values.providerDraft.provider,
        );
        const selectedIsCustom = selectedCatalogItem?.userDefined === true;
        const urlProblem = selectedIsCustom
          ? customListProblem(values.customDraft ?? [])
          : customUrlProblem(values.providerDraft.customBaseUrl, values.providerDraft.provider);
        // 服务端还没给出字段映射（配置页刚打开、status 尚未回来）。此时无法
        // 知道「模型与 key 该写进 config.yml 的哪一格」，猜一个名字就是把
        // siliconflow 的 key 写进 systemone 的格子——宁可延后并说明原因，
        // 也不能猜着写。状态回来后 dirty 仍为 true，改动会自动补发。
        //
        // 自定义条目（DEC-101）**没有**顶层字段映射（它的 model / key 住在条目里），
        // 所以这一道闸对它不适用：硬套会把每一笔自定义条目改动都延后成
        // 「配置尚未就绪」，界面永远存不下去。
        const modelFields = providerFieldsOf(values.providerDraft.provider, view);
        const needsFieldMap = !selectedIsCustom;
        // 密钥按提交时的 provider 取字段（见 configPatchOf 里的说明）。
        const keyFields =
          keyCommit === null || keyCommit === undefined
            ? null
            : providerFieldsOf(keyCommit, view);
        const mapProblem =
          (needsFieldMap && (modelFields === null || modelFields.modelField.length === 0))
          || (keyCommit != null && keyFields !== null && keyFields.keyField.length === 0)
            ? "配置尚未就绪（服务端未返回 provider 字段映射），请稍后重试"
            : "";
        const problem = urlProblem.length > 0 ? urlProblem : mapProblem;
        const configDeferred = problem.length > 0;
        if (configDeferred === true && decisionsBody === null) {
          setSaveState({ error: t("配置未保存：{problem}", { problem }) });
          return;
        }

        const patch =
          modelFields === null && needsFieldMap
            ? {}
            : configPatchOf(values, keyCommit, modelFields ?? {}, keyFields, customCommit);
        // 只要带了 key 就必须写配置：key 不能因为「其它字段没变」被漏掉。
        const customKeyWritten =
          patch.customProviderKeys !== undefined
          && Object.keys(patch.customProviderKeys).length > 0;
        const keyWritten =
          (keyFields !== null && keyFields.keyField.length > 0 && Object.hasOwn(patch, keyFields.keyField))
          || customKeyWritten;
        const configNeeded =
          configDeferred !== true
          && (keyWritten === true || patchDiffersFromServer(patch, view, modelFields ?? {}) === true);

        savingRef.current = true;
        setSaveState("saving");
        setMsg(null);
        setProviderError("");
        /** 失败的到底是哪一半：只有配置那一半才该显示成「provider 配置不可用」。 */
        let failing = "config";
        try {
          if (configNeeded === true) {
            const next = await call("/config", {
              method: "PUT",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(patch),
            });
            // 用户又改过：只刷新服务端状态，草稿保留给下一次 flush。
            if (seq === editSeqRef.current) applyServerState(next);
            else setStatus(next);
          }
          failing = "decisions";
          if (decisionsBody !== null) {
            const next = await call("/decisions", {
              method: "PUT",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(decisionsBody),
            });
            setDecisions(next);
            // 期间又有改动时不清草稿：那些改动还没落盘，清掉就等于吞了。
            if (seq === editSeqRef.current) {
              setPointsDraft({});
            }
          }
          if (seq !== editSeqRef.current) {
            // 期间的改动由 finally 接着发，这里保持「保存中」。
            setSaveState("saving");
          } else if (configDeferred === true) {
            // 决策点存了，配置那一半还欠着（等地址补全或配置就绪）：**保持 dirty**，
            // 否则原因消失之后没人会再发请求，改动就悄悄丢了。
            dirtyRef.current = true;
            setSaveState({ error: t("配置未保存：{problem}", { problem }) });
          } else {
            dirtyRef.current = false;
            if (keyWritten === true) {
              keyCommitRef.current = null;
              customKeyCommitRef.current = null;
              // 存完就清空输入框：与旧版「粘贴 → 保存 → 框变空」一致，
              // 也让「已配置」的提示能立刻反映新值。
              setKeyInputs({ ...values.keyInputs, [keyCommit]: "" });
            }
            setSaveState("saved");
          }
        } catch (error) {
          const text = error instanceof Error ? error.message : String(error);
          // 校验失败（非法 URL / 请求头格式）走这里：保留用户已填内容，
          // 只把原因显示出来——清空表单会让用户重填一遍。
          // dirty 保持 true：失败的那一半（可能是决策点）还没落盘，
          // 重试按钮与后续编辑都要能把它带上。
          dirtyRef.current = true;
          setSaveState({ error: text });
          if (failing === "config") setProviderError(text);
        } finally {
          savingRef.current = false;
          // 保存期间用户又改过：立刻再发一次，不等防抖（他已经停手了）。
          if (dirtyRef.current === true && seq !== editSeqRef.current) void flush();
        }
      };
      flushRef.current = flush;

      /** 状态行的「重试」：把上一次失败的值原样再发一遍。 */
      const retrySave = () => {
        dirtyRef.current = true;
        void flushRef.current();
      };

      const runTest = react.useCallback(async () => {
        setBusy("test");
        setMsg(null);
        setProviderError("");
        try {
          const result = await call("/test", { method: "POST" });
          // 服务端返回的整段诊断（provider / 端点 / HTTP 码 / 请求 id / 响应体）
          // 原样展示：只报「失败」而不给细节，用户无法判断该改地址还是改 key。
          setMsg({
            ok: result.ok === true,
            text: result.ok === true
              ? t("端点连通 ✅\n{text}", { text: result.text ?? "" })
              : tr(result.text ?? "") || t("端点返回失败"),
          });
          if (result.ok !== true) setProviderError("端点不可用：请对照上方诊断检查 provider、base URL 与 API key");
        } catch (error) {
          setMsg({ ok: false, text: error.message });
          setProviderError(error.message);
        } finally {
          setBusy("");
        }
      }, []);

      /**
       * 探测被服务端跳过的原因（DEC-128）→ 一句人话。
       * 这些都不是失败，只是「这条路由不需要/不能探测」。
       */
      const EFFORT_SKIP_REASONS = {
        published: t("宿主已公布强度，无需探测"),
        inapplicable: t("这条路由既不能声明也不能探测，只能跟随默认"),
        "no-base-url": t("拿不到该 provider 的 base URL，无法探测"),
        "no-credential": t("拿不到该 provider 的凭据，无法探测"),
      };

      /**
       * 思考强度补齐（DEC-128）：探测 / 回流。
       *
       * 两个动作都只由用户点击触发，都会产生真实副作用，所以先把代价讲清楚：
       *   - `probe`   向上游发最多 9 个最小请求（消耗用户自己的额度），把测到的
       *               证据写进本地词汇表；published 或不可探测的路由服务端会跳过。
       *   - `declare` 把「已确认」的强度写进该 provider 的声明配置（改配置文件）。
       *               写前弹确认框展示将要合并的档位；CAS 冲突由服务端原样报错。
       *
       * 成功/失败都写进 `msg`（配置页顶部的状态行），并刷新状态：探测会改变
       * 目录里的强度状态徽标，回流会让宿主立刻公布这些强度。
       */
      const runEffortAction = async ({ action, provider, model }) => {
        if (busy !== "") return;
        if (action === "probe") {
          const confirmed = typeof globalThis.confirm === "function"
            ? globalThis.confirm(
                t("将向 {route} 的上游发送若干最小请求来测出它接受哪些思考强度（最多 9 次，消耗你自己的额度）。继续吗？", { route: `${provider}/${model}` }),
              )
            : true;
          if (confirmed !== true) return;
        }
        setBusy("effort");
        setMsg(null);
        try {
          const result = await call(action === "probe" ? "/effort-probe" : "/effort-declare", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ provider, model }),
          });
          const route = `${provider}/${model}`;
          if (result.ok === false) {
            setMsg({ ok: false, text: t("{route}：{error}", { route, error: result.error ?? "未知错误" }) });
          } else if (action === "probe") {
            const text = result.skipped !== undefined
              ? t("{route}：{reason}", { route, reason: EFFORT_SKIP_REASONS[result.skipped] ?? result.skipped })
              : t("{route}：已探测 {calls} 次，可用档位 {efforts}", {
                  route,
                  calls: String(result.calls ?? 0),
                  efforts: Object.entries(result.grades ?? {})
                    .filter(([, grade]) => grade === "confirmed" || grade === "accepted-no-op")
                    .map(([effort]) => effort)
                    .join(", ") || t("（无）"),
                });
            setMsg({ ok: true, text });
          } else {
            setMsg({ ok: true, text: t("{route}：已写入声明层（{efforts}），宿主刷新后即生效", { route, efforts: (result.efforts ?? []).join(", ") }) });
          }
          const next = await call("/status");
          applyServerState(next);
        } catch (error) {
          setMsg({ ok: false, text: error instanceof Error ? error.message : String(error) });
        } finally {
          setBusy("");
        }
      };

      /**
       * 解除额度耗尽冷却（DEC-129）。
       *
       * 用户充值后不必干等满 24 小时。传 `{}` 表示「全部解除」，传
       * `{ provider, model }` 只解一条。成功后用返回的 /status 直接
       * `applyServerState`：徽标、「不可用路由」提示与候选列表一次对齐。
       */
      const clearCooldown = async ({ provider, model } = {}) => {
        if (busy !== "") return;
        setBusy("cooldown");
        setMsg(null);
        try {
          const body = typeof provider === "string" && typeof model === "string" && provider !== "" && model !== ""
            ? { provider, model }
            : {};
          const result = await call("/model-cooldown-clear", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          });
          if (result.ok === false) {
            setMsg({ ok: false, text: result.error ?? t("解除失败") });
          } else {
            setMsg({
              ok: true,
              text: body.provider === undefined
                ? t("已解除全部额度耗尽冷却")
                : t("{route}：已解除额度耗尽冷却", { route: `${provider}/${model}` }),
            });
          }
          applyServerState(result);
        } catch (error) {
          setMsg({ ok: false, text: error instanceof Error ? error.message : String(error) });
        } finally {
          setBusy("");
        }
      };

      /**
       * 「重新获取」（DEC-030）：强制服务端刷新一次下发值。
       *
       * 为什么要一条单独的路由：保存配置时服务端按缓存与过期时间决定拉不拉
       * （没过期就复用），而用户点这个按钮表达的是「现在就要一份新的」。
       * 返回形状与 `/status` 相同，所以直接走 `applyServerState`——草稿与
       * 服务端状态一次对齐，不会出现「界面显示旧值、服务端已是新值」。
       */
      const reloadServerProvider = async () => {
        setBusy("serverProvider");
        setMsg(null);
        try {
          const next = await call("/server-provider", { method: "POST" });
          applyServerState(next);
        } catch (error) {
          setMsg({ ok: false, text: error instanceof Error ? error.message : String(error) });
        } finally {
          setBusy("");
        }
      };

      /**
       * 删除当前 provider 的 API Key（DEC-080）。
       *
       * 先确认再发请求：密钥正在被使用时误删会让守卫全部降级放行，而界面上
       * 只少了一把 key——那是最难自查的故障形态。服务端按当前 keyStorage
       * 删对应位置的那一把，其它 provider 与模型 / 地址配置都不动。
       */
      const deleteKey = async () => {
        const id = providerDraft.provider;
        // 不从后面的 `catalog` 取：它在这段之后才声明，事件里引用会踩暂时性死区。
        const providerList = Array.isArray(view.providerCatalog) ? view.providerCatalog : [];
        const item = providerList.find((entry) => entry.id === id) ?? null;
        const label = item !== null ? providerText(item, "label") : id;
        const confirmed = typeof globalThis.confirm === "function"
          ? globalThis.confirm(t("确定删除 {provider} 的 API Key 吗？此操作不可撤销。", { provider: label }))
          : true;
        if (confirmed !== true) return;
        setBusy("deleteKey");
        setMsg(null);
        try {
          const next = await call("/config/key", {
            method: "DELETE",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ provider: id }),
          });
          // 服务端的 keyStatus 已更新：用它重画「已配置 / 未配置」，不能只靠
          // 本地猜——凭据文件与 config.yml 两处的状态只有服务端算得准。
          applyServerState(next);
          // 输入框里可能还留着删掉的那把 key（用户粘贴过但没失焦）：清空，
          // 否则下一次随便改一项保存时又被写回去。
          setKeyInputs((previous) => {
            const fresh = { ...previous };
            delete fresh[id];
            return fresh;
          });
          setMsg({ ok: true, text: t("已删除 {provider} 的 API Key", { provider: label }) });
        } catch (error) {
          setMsg({ ok: false, text: error instanceof Error ? error.message : String(error) });
        } finally {
          setBusy("");
        }
      };

      /**
       * 一行：左标题+说明，右控件。第 5 个参数 `note` 可选，用来把风险声明
       * 与正文说明分开（不给时行为与之前逐字一致）。
       */
      const row = configRow;

      /* ------------------------------------------------------------
       * 四个配置分组是一级 tab 的正文（原 DEC-051 的可折叠分组升级）。
       *
       * 正文**始终挂在树里**，只有非当前 tab 带 `hidden`：
       *   - 切 tab 不会卸载控件，填了一半的输入不会丢；
       *   - 视觉上同时只出现一组，tab 栏就是导航与分隔；
       *   - 左侧竖线用 tone 语义色，四组仍是一套系统。
       * ------------------------------------------------------------ */

      /**
       * 渲染一个 tab 的正文。
       *
       * @param id - 分组 id（connection / guard / record / model，同时是 tab id）。
       * @param tone - 语义色：business / warn / success / neutral。
       * @param items - 这一组的正文元素数组。
       * @param active - 当前选中的 tab id；不等于 id 时整块 `hidden`。
       */
      const tabBody = (id, tone, items, active) =>
        h(
          "section",
          {
            key: `section-${id}`,
            className: `de-cfg__section de-cfg__section--${tone}`,
            "data-section": id,
            hidden: active === id ? undefined : true,
          },
          ...items,
        );

      /** 开关：仿内置样式（轨道 + 圆点）。 */
      const toggle = (on, onClick) =>
        h(
          "button",
          {
            type: "button",
            onClick,
            disabled: busy !== "",
            style: {
              ...S.track,
              background: on ? "rgba(74,222,128,.55)" : "rgba(128,128,128,.28)",
            },
            "aria-pressed": on,
          },
          h("span", {
            style: { ...S.knob, transform: on ? "translateX(16px)" : "translateX(0)" },
          }),
        );

      /**
       * 密钥保存位置：用户改过就用草稿，否则用服务端的值。
       *
       * 默认 credentials —— 与 DSH 其他服务统一托管，不必在插件目录留第二份明文。
       */
      const storageValue = storageDraft ?? view.keyStorage ?? "credentials";

      // 每个 provider 自己的 key 状态（服务端下发的 keyStatus）。
      const keyStatusOf = (id) => (view.keyStatus ?? {})[id] ?? null;
      const activeKeyStatus = keyStatusOf(providerDraft.provider);
      const keyOk = activeKeyStatus !== null ? activeKeyStatus.configured === true : view.keyConfigured === true;

      /** provider 预设清单（服务端下发；拿不到时只显示当前项）。 */
      const catalog = Array.isArray(view.providerCatalog) ? view.providerCatalog : [];
      const activeProvider = catalog.find((item) => item.id === providerDraft.provider) ?? null;
      // 自定义 provider（无限多条）的判据是 `userDefined` 标记：它只在
      // providerCatalog 的自定义条目上出现（服务端生成，见 lib/providers.js）。
      // 不再用 `customizable`——内置预设里已经没有那种条目了（DEC-101），
      // 沿用旧标记会让所有内置预设被判成非自定义、而自定义条目也判不出来。
      const isCustom =
        activeProvider !== null ? activeProvider.userDefined === true : providerDraft.provider === "custom";

      /**
       * 模型字段按 provider 分派：字段名叫什么由服务端下发（`modelField`），
       * 前端不再逐个 provider 写 if/else——否则新增预设就得同步改前端，
       * 漏改就是「A 的模型名写进了 B 的格子」。
       *
       *   systemone        -> systemoneModel
       *   siliconflow      -> siliconflowModel
       *   siliconflow-intl -> siliconflowIntlModel
       *   duanyan          -> duanyanModel
       *   perplexity      -> perplexityModel
       *   openrouter      -> openrouterModel
       *   decisionmodels  -> decisionModelsModel
       *   custom           -> customModel
       *
       * 各格分开存，切换 provider 才不会把 A 的模型名发给 B。
       */
      const activeFields = providerFieldsOf(providerDraft.provider, view);
      const modelField = activeFields?.modelField ?? "model";
      const modelValue = draft[modelField] ?? "";
      const setModelValue = (value) => {
        const next = { ...draft, [modelField]: value };
        setDraft(next);
        // 下拉是离散控件：选完即存。
        scheduleSave({ draft: next }, true);
      };

      /**
       * 展示用的错误文案：本地保存失败的提示优先，其次是服务端回报的
       * 「当前配置不可用」。后者必须能在首帧就显示——它是升级后配置坏掉的
       * 唯一线索，等用户点一次保存才出现就太晚了。
       */
      const providerErrorText =
        providerError.length > 0
          ? providerError
          : view.providerValid === false
            ? view.providerError ?? "当前 provider 配置不可用"
            : "";

      /**
       * 本地预校验：与服务端同规则（见模块级 `customUrlProblem`），
       * 只是为了让用户在落盘之前就看到问题。服务端仍会独立校验（前端校验不可信）。
       */
      // 本地预校验按**选中条目**判断：老 `customUrlProblem` 只认 provider==="custom"，
      // 对 custom-2 / gw1 这类新 id 的空地址返回空串，于是「刚加一条还没填地址」
      // 会发出一个注定 400 的 PUT。
      const selectedCustomEntry = isCustom
        ? (customDraftState ?? customDraftFromStatus(view)).find((item) => item.id === providerDraft.provider) ?? null
        : null;
      const customUrlError = selectedCustomEntry !== null
        ? customEntryUrlProblem(selectedCustomEntry.baseUrl)
        : "";

      /** provider 提示文案：优先用服务端下发的说明，避免前端另写一份。 */
      const providerHint =
        loading === true
          ? "正在读取服务端配置…"
          : activeProvider === null
            ? "服务端未返回 provider 列表；当前选择仍会生效"
            : isCustom
              ? "自定义决策服务：自建 llama.cpp / vLLM、企业网关或第三方中转"
              : providerText(activeProvider, "hint");

      /**
       * 追加一条自定义 provider 并立刻选中它。id 用 `nextCustomId` 挑空位；
       * baseUrl 留空时 flush 会整笔延后（空地址必然 400），补全后自动落盘。
       */
      const addCustomEntry = () => {
        if (busy !== "") return;
        const list = customDraftState ?? customDraftFromStatus(view);
        const id = nextCustomId([...catalog.map((item) => item.id), ...list.map((item) => item.id)]);
        const next = [...list, newCustomEntry(id)];
        setCustomDraft(next);
        const nextProvider = { ...providerDraft, provider: id };
        setProviderDraft(nextProvider);
        setProviderError("");
        // 新增是离散动作：立即落盘（地址未填时 flush 会整笔延后并提示）。
        scheduleSave({ customDraft: next, providerDraft: nextProvider, customDraftTouched: true }, true);
      };

      /**
       * 删除一条自定义 provider（DEC-108）。
       *
       * 这是配置页里**唯一**能把自定义按钮去掉的入口——删的就是按钮本身，
       * 所以必须先弹一次确认（与「删除配置」删 key 的那次确认同一规则）。
       *
       * 删的是选中项时回落到第一个内置预设：留着指向已不存在的 id，下一次
       * 保存会被拒成「未知 provider」，而界面此刻显示的是一个不存在的 provider。
       *
       * 落盘走 `scheduleSave(..., true)`（离散动作，立即发）：`customProviders`
       * 是**整份列表**提交，空数组也要真的写下去。提交侧曾有一道「列表为空就
       * 不提交」的闸（DEC-101 为防无关保存清空配置而加），它会把「删掉最后一条」
       * 变成一次静默的无效操作——按钮消失又回来。该闸已按「草稿是否被用户动过」
       * 重新收紧（见 16-config-patch-and-format.js 的 customDraftTouched）。
       */
      const deleteCustomEntry = (id) => {
        if (busy !== "") return;
        const list = customDraftState ?? customDraftFromStatus(view);
        const item = list.find((entry) => entry.id === id) ?? null;
        const label = item !== null && typeof item.label === "string" && item.label.length > 0
          ? item.label
          : id;
        const confirmed = typeof globalThis.confirm === "function"
          ? globalThis.confirm(t("确定删除 {provider} 这个 provider 吗？条目会被移除，这个按钮随之消失。", { provider: label }))
          : true;
        if (confirmed !== true) return;
        const next = removeCustomEntry(list, id);
        setCustomDraft(next);
        // 删的是选中项：回落到第一个内置预设，别留一个指向已删条目的 provider。
        const dropped = providerDraft.provider === id;
        const nextProvider = dropped
          ? { ...providerDraft, provider: catalog.find((item) => item.userDefined !== true)?.id ?? "systemone" }
          : providerDraft;
        if (dropped) setProviderDraft(nextProvider);
        // 输入框里可能还留着这条的 key：条目都没了，草稿里的 key 也要一起清，
        // 否则下一次无关保存会把一条已删条目的密钥写进凭据文件。
        setKeyInputs((previous) => {
          const fresh = { ...previous };
          delete fresh[id];
          return fresh;
        });
        setMsg({ ok: true, text: t("已删除 {provider}", { provider: label }) });
        scheduleSave({ customDraft: next, providerDraft: nextProvider, customDraftTouched: true }, true);
      };

      /**
       * 明确提交某条自定义 provider 的密钥（失焦 / 回车）。与 commitKey 同一条
       * 规则：密钥不随防抖走，只走 `customProviderKeys` 通道。
       */
      const commitCustomKey = (id) => {
        const raw = (keyInputs[id] ?? "").trim();
        if (raw.length === 0) return;
        if (raw.length < 10) {
          setSaveState({ error: t("未保存：密钥太短（至少 10 个字符）") });
          return;
        }
        customKeyCommitRef.current = id;
        editSeqRef.current += 1;
        dirtyRef.current = true;
        if (timerRef.current !== null) {
          clearTimeout(timerRef.current);
          timerRef.current = null;
        }
        void flushRef.current();
      };

      /**
       * 服务提供方的 grid 线框按钮（DEC-082）。
       *
       * 用一组 `button[aria-pressed]` 取代原来的 `<select>`：一眼能看见全部
       * 服务商、谁被选中、谁已经配过 key，切换一下就落盘。按钮放在标题与
       * 说明之间，说明会随当前选择变化，正好在按钮下方解释刚选的那家。
       *
       * 「已配置的 provider 在按钮右侧用小字标出」用的是服务端下发的
       * `keyStatus`：明文不回传，凭据文件 / config.yml / 环境变量三个来源
       * 只有服务端算得准，与「删除配置」行用的是同一份判断（见 keyOk）。
       */
      const selectProvider = (id) => {
        if (id === providerDraft.provider || busy !== "") return;
        const next = { ...providerDraft, provider: id };
        setProviderDraft(next);
        // 切换只改「当前用哪个」，不动其它 provider 已保存的值。
        setProviderError("");
        // 离散控件：选完即存。地址还没填时 flush 会整笔延后（见 urlProblem）。
        scheduleSave({ providerDraft: { ...providerDraft, provider: id } }, true);
      };
      const providerGrid = h(
        "div",
        {
          className: "de-cfg__provider-grid",
          role: "group",
          "aria-label": t("服务提供方"),
          key: "provider-grid",
        },
        ...(catalog.length === 0
          ? [
              h(
                "button",
                {
                  type: "button",
                  key: providerDraft.provider,
                  "aria-pressed": true,
                  disabled: true,
                  onClick: () => {},
                },
                providerDraft.provider,
              ),
              // 状态未到时也要能新建自定义 provider：否则首屏 status 请求失败的
              // 那一帧，「＋ 自定义」按钮消失了，用户以为没有这个功能。
              h(
                "button",
                {
                  type: "button",
                  key: "add-custom-provider",
                  className: "de-cfg__provider-grid-add",
                  "aria-pressed": false,
                  "aria-labelledby": "de-cfg-field-provider",
                  disabled: busy !== "",
                  onClick: addCustomEntry,
                  title: t("添加一个自定义 provider（自己的决策服务）"),
                },
                t("＋ 自定义"),
              ),
            ]
          : [
              ...catalog.map((item) => {
              const selected = item.id === providerDraft.provider;
              const configured = (() => {
                const status = (view.keyStatus ?? {})[item.id];
                return status !== undefined && status !== null ? status.configured === true : false;
              })();
              return h(
                "button",
                {
                  type: "button",
                  key: item.id,
                  "aria-pressed": selected,
                  // 三态配色的第二档（DEC-106）：配了 key 但没选中。状态挂在
                  // DOM 上而不是只靠按钮里那行小字，CSS 才能按 key 状态上色。
                  "data-key-configured": configured ? "true" : "false",
                  disabled: busy !== "",
                  onClick: () => selectProvider(item.id),
                  title: providerText(item, "hint"),
                },
                h("span", { className: "de-cfg__provider-grid-name" }, providerText(item, "label")),
                configured
                  ? h("span", { className: "de-cfg__provider-grid-key" }, t("已配置Key"))
                  : null,
              );
            }),
            // 「＋ 自定义」：加一条新的自定义 provider（DEC-101）。
            //
            // 放在 grid 的**末尾**而不是编辑区里：加的动词发生在「选谁」
            // 这个语境里（它正要成为新的可选项），而编辑区是「改当前选中」
            // 的语境。新条目会追加并立刻选中，光标自然落到 Base URL 那格。
            h(
              "button",
              {
                type: "button",
                key: "add-custom-provider",
                className: "de-cfg__provider-grid-add",
                "aria-pressed": false,
                "aria-labelledby": "de-cfg-field-provider",
                disabled: busy !== "",
                onClick: addCustomEntry,
                title: t("添加一个自定义 provider（自己的决策服务）"),
              },
              t("＋ 自定义"),
            ),
            ]),
      );

      /**
       * 「使用免费模型」那一行的说明（DEC-030，DEC-037 改名）。
       *
       * 各状态都要**说清现在到底在用谁**：用户最怕的是「界面说已生效、实际
       * 打的是本地旧地址」这类静默偏差，所以 ready 状态把地址、模型与密钥
       * 末四位都摆出来，不可用时明确写「已回落到本地手动配置」。
       *
       * 为什么不用顶层 `view.keyHint`：顶层回传的是**生效值**，服务端不生效
       * 时它就是本地 key 的末四位——两把 key 挤在同一字段里，提示会指向错的
       * 那一把。这里只认 `serverProvider.keyHint`。
       */
      const serverHint = (() => {
        const sp = view.serverProvider ?? {};
        if (sp.enabled !== true) return t("关闭：使用下方的本地配置（与现在完全一致）");
        if (sp.status === "ready") {
          const model =
            typeof sp.model === "string" && sp.model.length > 0 ? sp.model : t("自动（服务端默认）");
          const when = formatLocalMs(sp.fetchedAt);
          return (
            t("服务端下发：{baseUrl} · 模型 {model} · 密钥 {hint}", {
              baseUrl: sp.baseUrl ?? "",
              model,
              hint: sp.keyHint || t("未下发"),
            }) + (when.length > 0 ? t(" · 获取于 {time}", { time: when }) : "")
          );
        }
        if (sp.status === "idle") return t("尚未获取（保存后自动获取）");
        if (sp.status === "loading") return t("正在获取…");
        const reason =
          typeof sp.error === "string" && sp.error.length > 0
            ? tr(sp.error)
            : t("尚未获取（保存后自动获取）");
        return (
          t("服务端不可用：{error}；已回落到本地手动配置", { error: reason }) +
          (sp.expired === true ? t("（服务端下发的值已过期）") : "")
        );
      })();

      /**
       * 「免费模型此刻真的在用」——锁住本地配置的**唯一**条件（DEC-103）。
       *
       * 三个条件缺一不可，每个都对应一种真实状态：
       *
       *   - `draft.serverProvider === true`：看草稿而不是 `view`。用户刚把开关
       *     拨掉时，本地配置应该**立刻**可编辑，不必等 PUT 回来。
       *   - `view.serverProvider?.active === true`：只看开关是不够的。开关开着
       *     但下发值拉不到时，插件回落到本地手动配置（见 serverHint 的
       *     「已回落到本地手动配置」），那一刻本地配置正是**在用**的那一份，
       *     锁上等于让人没法修正在用的东西。
       * 状态还没回来时 `view.serverProvider` 是空的，`active` 自然为假，
       * 所以不需要额外的「首帧别锁」判断：未知一律按「没生效」处理。
       */
      const freeModelInEffect = draft.serverProvider === true && view.serverProvider?.active === true;

      /**
       * 模型行（DEC-031 反馈）：
       *
       *   - 内置预设：留在通用区域（预设的默认模型由插件兜底，「自动」语义明确）；
       *   - custom：**移入下方「自定义 provider」区**——模型清单来自用户自己的
       *     服务，与 Base URL / 端点风格是一组的；放在通用区域会让人以为
       *     「自动」也是插件兜底的，而自定义服务不一定有默认模型，「自动」
       *     （省略 model 字段）未必是正确选择。
       */
      const requiresModelPreset = (activeFields?.requiresModel ?? false) === true;
      const modelHint = requiresModelPreset
        ? t("该端点 model 必填；留空 = 用预设默认 {model}", { model: activeFields.defaultModel })
        : isCustom
          ? modelsState === "ok"
            ? t("从自定义服务实时获取；可从列表选择，也可直接手填模型名；留空表示不发送 model 字段")
            : modelsState === "loading"
              ? "正在获取模型列表…"
              : "获取失败或暂无列表，可手填模型名"
          : modelsState === "ok"
            ? "从服务商实时获取；选「自动」则由服务端决定，换名也不会失效"
            : modelsState === "loading"
              ? "正在获取模型列表…"
              : modelsState === "error"
                ? "获取失败，可手填或留空用服务端默认"
                : "未获取到列表，可手填或留空用服务端默认";
      const autoOptionLabel = requiresModelPreset
        ? t("默认（{model}）", { model: activeFields.defaultModel })
        : isCustom
          ? "自动（不发送 model 字段）"
          : "自动（服务端默认）";
      /**
       * custom 的模型框是**组合框**（可下拉、可手填），内置预设仍是下拉。
       *
       * 为什么要分成两种（issue #2）：有些决策服务的 /v1/models 里根本没有
       * 它的决策模型——书生·端砚的 intern-decision-4b 就是这样。而 `<select>`
       * 只能从列表里选，于是用户被卡在「列表里没有、界面又不能填」。
       *
       * 用原生 `<input list>` + `<datalist>`：既保留「点开有候选」的便利，
       * 又允许任意输入，零依赖、零新状态。
       *
       * 空串的语义不变 = 「自动（不发送 model 字段）」，由 placeholder 与
       * 说明文字表达；**不用** value="" 的 datalist option（各浏览器对空值
       * option 的可选性不一致）。
       */
      const modelListId = `de-model-options-${modelField}`;
      /**
       * 检测到的模型候选项。
       *
       * 做成函数而不是常量：下拉与 datalist 各要一份**独立**的节点实例
       * （同一批节点挂到两处会让渲染库按身份复用出怪结果），而列表内容
       * 只有这一处来源。
       */
      /**
       * 免费模型通道（DEC-099）：服务端可一次下发多条，逐条测速、默认用最快的，
       * 用户也可以手动固定某一条。
       *
       * 为什么单独成一个分片：这段是一整行**可交互**控件（一排按钮 + 每条自己的
       * 测速结论），放进 34 号分片会让它超过 500 行预算（见 AI_CODING 的文件
       * 尺寸约束）。它与「连接方式」那一组的其它行没有共享状态，只读
       * `view.serverProvider.candidates` 与草稿，因此可以干净地切出来。
       *
       * 只有一条通道时返回 null：没有「选哪条」的问题，摆出来只会让人以为
       * 有什么需要决定的。老载荷（只有一份配置）因此与改动前逐字一致。
       *
       * 依赖显式传入而不是闭包捕获：本分片与 34 号分片共享同一个 factory
       * 作用域，但 `view` / `draft` / `scheduleSave` 等是 34 号那一层
       * `connectionItems` 数组里的局部名字。靠闭包「刚好能看见」会让这段代码
       * 在别人重排分片时静默变成 ReferenceError（提取时真踩过一次）。
       *
       * @param deps.view - `/status` 回显。
       * @param deps.draft - 当前草稿。
       * @param deps.busy - 正在进行的操作（非空时禁用按钮）。
       * @param deps.setDraft - 写草稿。
       * @param deps.scheduleSave - 排队落盘 `(partial, immediate)`。
       * @param deps.row - `configRow` 的本地别名。
       * @returns 一行 `configRow`，或 null（不显示）。
       */
      const freeChannelRow = ({ view, draft, busy, setDraft, scheduleSave, row }) => {
        const sc = view.serverProvider?.candidates ?? {};
        const items = Array.isArray(sc.items) ? sc.items : [];
        if (draft.serverProvider !== true) return null;
        if (items.length < 2) return null;
        const activeId = typeof sc.activeId === "string" ? sc.activeId : "";
        const chosenId = typeof draft.freeModelCandidate === "string" ? draft.freeModelCandidate : "";
        /** 一条通道的按钮文案：地址末段 + 测速结论。 */
        const labelOf = (item) => {
          // 地址太长了放不进按钮：只取 host（去掉协议与路径）。
          const host = String(item.baseUrl ?? "").replace(/^[a-z]+:\/\//i, "").replace(/\/.*$/, "");
          const short = host.length > 0 ? host : item.id;
          // 测速结论优先显示延迟（用户最关心「多快」）。但**没有延迟时分档位说清原因**：
          // 一条「测过且失败」的通道显示「未测速」是最误导人的——用户会以为它只是
          // 还没轮到，实际上插件已经明确判它不可用。档位作为悬浮说明仍然保留。
          let speed;
          if (typeof item.latencyMs === "number") speed = formatMs(item.latencyMs);
          else if (item.tier === "failed") speed = t("失败");
          else if (item.tier === "unknown") speed = t("未测速");
          else speed = tierLabelOf(item.tier);
          // trial 的答案（DEC-117）：`trial` 档的含义是「端点答得出题」，而答案
          // 是多少只有这里能看见。低于 0.5 时按钮上加一个 ⚠——一道答案确定
          // 为真的题答得很低，说明这条通道能答题但可能答不准，与「不可用」不同，
          // 也与「好用」不同，只有看图的人能判断该不该用。
          const answer = typeof item.answer === "number" ? item.answer : undefined;
          const low = answer !== undefined && answer < 0.5;
          return { short, speed, answer, low };
        };
        const grid = h(
          "div",
          {
            className: "de-cfg__model-grid",
            role: "group",
            "aria-label": t("免费模型通道"),
            key: "free-candidates",
          },
          // 「自动」永远是第一个：它表达「我不选，用最快的」——那正是默认值
          // （空串），也是用户想撤销手动选择时的唯一出口。
          h(
            "button",
            {
              type: "button",
              key: "auto",
              "aria-pressed": chosenId === "",
              disabled: busy !== "",
              onClick: () => {
                const next = { ...draft, freeModelCandidate: "" };
                setDraft(next);
                scheduleSave({ draft: next }, true);
              },
              title: t("自动：用测速最快的那条（当前是 {id}）", { id: activeId || t("未测速") }),
            },
            h("span", { key: "n" }, t("自动（最快）")),
          ),
          ...items.map((item) => {
            const { short, speed, answer, low } = labelOf(item);
            return h(
              "button",
              {
                type: "button",
                key: item.id,
                "aria-pressed": item.id === chosenId,
                disabled: busy !== "",
                onClick: () => {
                  const next = { ...draft, freeModelCandidate: item.id };
                  setDraft(next);
                  scheduleSave({ draft: next }, true);
                },
                // 悬浮提示给全量信息：完整地址、模型、延迟、档位、是不是最快。
                title: [
                  item.baseUrl,
                  item.model.length > 0 ? t("模型 {model}", { model: item.model }) : t("模型：服务端默认"),
                  item.keyHint.length > 0 ? t("密钥 {hint}", { hint: item.keyHint }) : "",
                  typeof item.latencyMs === "number"
                    ? t("测速 {ms}", { ms: formatMs(item.latencyMs) })
                    : tierLabelOf(item.tier),
                  t("档位 {tier}", { tier: tierLabelOf(item.tier) }),
                  answer === undefined
                    ? ""
                    : low
                      ? t("试答答案偏低：{value}（能答出题，但可能答不准）", { value: formatScore(answer) })
                      : t("试答答案 {value}", { value: formatScore(answer) }),
                  item.fastest === true ? t("（最快）") : "",
                ]
                  .filter((part) => part.length > 0)
                  .join(" · "),
              },
              // 主机名 + 延迟：一眼能比较，不必逐个悬浮去看。
              h("span", { className: "de-cfg__provider-grid-name", key: "n" }, short),
              h(
                "span",
                {
                  className: "de-cfg__provider-grid-key",
                  key: "s",
                  style: item.tier === "failed" ? { color: "#f87171", opacity: 1 } : undefined,
                },
                `${item.fastest === true ? `${speed} ★` : speed}${low ? " ⚠" : ""}`,
              ),
            );
          }),
        );
        /** 说明行：讲清「现在用的是哪条、为什么」，以及用户选的那条是否还在。 */
        const summary = (() => {
          // 当前在用的那条若答案偏低，摘要里必须说出来：⚠ 标记只在按钮上，
          // 用户不悬浮就不知道为什么亮着它（DEC-117）。
          const active = items.find((item) => item.id === activeId);
          const lowNote =
            active !== undefined && typeof active.answer === "number" && active.answer < 0.5
              ? ` · ${t("试答答案偏低：{value}（能答出题，但可能答不准）", { value: formatScore(active.answer) })}`
              : "";
          if (sc.chosenMissing === true) {
            // 用户选的通道被服务端下线了：必须说出来，否则他会以为选择生效了。
            return t("你选的通道已不在下发列表中，已自动改用最快的一条（{id}）", {
              id: activeId || t("未测速"),
            }) + lowNote;
          }
          if (chosenId.length > 0) {
            return t("已固定使用 {id}；点「自动」改为按测速选最快的", { id: activeId || chosenId }) + lowNote;
          }
          if (sc.probing === true) return t("正在测速…（ping / 列模型 / 试答一道题）");
          if (sc.probedAt > 0) {
            return t("自动：当前用最快的一条（{id}）· 测速于 {time}", {
              id: activeId || t("未测速"),
              time: formatLocalMs(sc.probedAt),
            }) + lowNote;
          }
          return t("自动：尚未测速，先用下发列表的第一条；点「重新获取」可立即测速");
        })();
        return row(
          "免费模型通道",
          summary,
          null,
          "freeModelCandidate",
          t("逐条测速（ping / 列模型 / 试答一道题），默认用最快的；也可手动固定某一条"),
          grid,
        );
      };

      const detectedModelOptions = () =>
        models.map((item) => h("option", { value: item.id, key: item.id }, item.id));
      /**
       * 模型 picker（DEC-084）：与 provider 一样改成标题下方的 grid 线框按钮。
       *
       * 按钮 = 「自动」+ 探测到的模型候选 + 当前配置但不在候选里的值（避免
       * 选中态凭空消失）。点选走 setModelValue（离散控件，选完即存）。
       *
       * custom 仍保留可手填的组合框（issue #2：有些服务的 /v1/models 里没有
       * 它的决策模型，纯按钮会把用户卡死）；grid 在这里是候选快捷方式，
       * 输入框留在右侧 control 区，两者写的是同一格 draft[modelField]。
       */
      const modelChoices = [
        { value: "", label: autoOptionLabel },
        ...((modelValue ?? "") === "" || models.some((item) => item.id === modelValue)
          ? []
          : [{ value: modelValue, label: t("{model}（当前值）", { model: modelValue }) }]),
        ...models.map((item) => ({ value: item.id, label: item.id })),
      ];
      const modelGrid = h(
        "div",
        {
          className: "de-cfg__model-grid",
          role: "group",
          "aria-label": t("模型"),
          key: "model-grid",
        },
        ...modelChoices.map((choice) =>
          h(
            "button",
            {
              type: "button",
              key: choice.value,
              "aria-pressed": choice.value === (modelValue ?? ""),
              disabled: busy !== "",
              onClick: () => setModelValue(choice.value),
              title: choice.label,
            },
            choice.label,
          ),
        ),
      );
      // custom 的组合框留在右侧 control 区：候选来自 datalist，仍可自由输入。
      const modelControlNodes = isCustom
        ? [
            h(
              "input",
              {
                type: "text",
                list: modelListId,
                style: { ...S.input, minWidth: "220px" },
                placeholder: autoOptionLabel,
                // 可访问名由行的标题给出（configRow 会给控件挂 aria-labelledby），
                // 这里不再手写 aria-label——两处都写会让读屏只认其中一个。
                value: modelValue ?? "",
                onChange: (event) => {
                  const next = { ...draft, [modelField]: event.target.value };
                  setDraft(next);
                  // 文本框：停手防抖落盘（与 Base URL / 请求头同一套节奏）。
                  scheduleSave({ draft: next });
                },
                // 失焦立即存一次：用户填完模型名直接点别的控件时，不必等防抖。
                onBlur: () => scheduleSave(null, true),
              },
            ),
            h("datalist", { id: modelListId }, ...detectedModelOptions()),
          ]
        : [];
      const modelRow = row(
        "模型",
        modelHint,
        h(
          "div",
          { style: { display: "flex", gap: "6px", alignItems: "center", flex: 1, minWidth: 0 } },
          ...modelControlNodes,
          h(
            "button",
            {
              type: "button",
              onClick: loadModels,
              disabled: modelsState === "loading",
              style: { ...S.saveBtn, flexShrink: 0, padding: "6px 10px" },
            },
            modelsState === "loading" ? "…" : "获取",
          ),
        ),
        "model",
        undefined,
        modelGrid,
      );

      // 配置 tab 的全部内容（DEC-051：从「一条长表单 + 三条分隔线」改成
      // **四组可展开的分组**）。
      //
      // 四个 `*Items` 数组分别是四组的正文；下面的 `configBody` 用
      // 四组分别是四个**一级 tab** 的正文（见 TABS / tabBodies）。
      //
      // 分组顺序与理由：
      //   ① 连接方式——连到哪、用谁的 key（地址来源是其余一切的前提）
      //   ② 守卫行为——判不判、拦不拦、问得多不多、决策模型进哪些环节
      //   ③ 记录与展示——记不记、审批卡长什么样
      //   ④ 模型与统计——思考模式与匿名统计（设一次就忘，默认收起）
      //
      // 页脚（保存状态 / 状态信息）**不进任何分组**：保存与诊断状态是所有
      // 分组的共同结论；测试端点本身是连接操作，放在连接方式分组末尾。
      const connectionItems = [
        // ① 连接方式：地址从哪来、发给谁、用谁的 key、怎么存。
        //   第一行的「使用免费模型」是这一组的总开关：它决定下面这些项
        //   是服务端下发还是用户自己填，所以必须排在最前。
        // 1) 使用免费模型（DEC-030，原名「跟随服务端下发」；DEC-037 改名并置顶）：
        //    地址 / 模型 / key 都改由服务端下发，不必自己填。
        //
        // 放在整页的最上面：它是**地址来源**的决定——「用免费的，还是自己配」。
        // 下面每一组的每一项都取决于它（发给谁、用谁的 key、守卫跑在哪家模型上），
        // 所以它必须先被读到。
        //
        // 说明下面那行小字「可能会失效」是这件事的代价，不是附注：免费通道随时
        // 可能停用，用户得知道本地手动配置仍是可靠后路。改名也是为了让用户先看到
        // 「免费」这个能感知的事实，而不是「服务端下发」这个实现细节。
        //
        // 默认关：不打开时本插件的行为与之前逐字一致（全部走本地手动配置）。
        row(
          "使用免费模型",
          serverHint,
          h(
            "div",
            { style: { display: "flex", gap: "8px", alignItems: "center", flex: "none" } },
            // 「重新获取」只在开着时出现：关着的时候它什么也不会变，摆在那里
            // 只会让人以为这个功能坏了。
            view.serverProvider?.enabled === true
              ? h(
                  "button",
                  {
                    type: "button",
                    key: "server-refetch",
                    onClick: reloadServerProvider,
                    disabled: busy !== "",
                    style: { ...S.saveBtn, flexShrink: 0, padding: "6px 10px" },
                  },
                  busy === "serverProvider" ? "…" : t("重新获取"),
                )
              : null,
            toggle(draft.serverProvider === true, () => {
              const next = draft.serverProvider !== true;
              const fresh = { ...draft, serverProvider: next };
              setDraft(fresh);
              // 开关是离散控件：拨一下就落盘。服务端据它决定是否去取下发值。
              scheduleSave({ draft: fresh }, true);
            }),
          ),
          "serverProvider",
          "可能会失效",
        ),
        // 1a-2) 免费模型通道（DEC-099）：正文在 40-config-page-free-channels.js。
        //       只有一条通道时 freeChannelRow() 返回 null（老载荷行为不变）。
        freeChannelRow({ view, draft, busy, setDraft, scheduleSave, row }),
        // 1b) 免费模型兜底（backup model）：主模型 4xx/5xx 时改用免费模型。
        //
        // 紧跟在「使用免费模型」后面：它复用的正是同一份下发配置，两者是
        // 「免费通道怎么用」的两种方式——当主模型（用它）、或只当兜底。
        // 放在别处会让人以为它是另一个独立的服务商。
        //
        // 四种状态都要说清「现在到底会不会兜底」，因为用户最怕的是
        // 「开关开着但实际没生效」这类静默偏差：
        //   primary-is-free → 免费模型已是主模型，兜底无意义；
        //   no-config       → 配置还没取到（会自动重试）；
        //   ready           → 生效，并把已兜底次数摆出来；
        //   关闭            → 与升级前逐字一致。
        row(
          "免费模型兜底",
          (() => {
            const bm = view.backupModel ?? {};
            if (draft.backupModel !== true) return t("关闭：主模型失败时直接降级放行，与现在完全一致");
            if (bm.blocked === "primary-is-free") return t("已开启「使用免费模型」，兜底不生效（免费模型已是主模型）");
            if (bm.ready === true) {
              return t("主模型失败（4xx/5xx）时改用免费模型 · 已兜底 {n} 次", { n: bm.uses ?? 0 });
            }
            if (bm.blocked === "expired") return t("免费模型配置已过期，正在重新获取；期间主模型失败仍直接降级");
            return t("免费模型配置尚未获取（会自动重试）；期间主模型失败仍直接降级");
          })(),
          toggle(draft.backupModel === true, () => {
            const next = draft.backupModel !== true;
            const fresh = { ...draft, backupModel: next };
            setDraft(fresh);
            // 离散控件：拨一下就落盘。服务端据它决定是否提前去取免费配置。
            scheduleSave({ draft: fresh }, true);
          }),
          "backupModel",
          "需要提前获取免费模型配置",
        ),
        // —— 本地手动配置：**整块**受「使用免费模型」管（DEC-103）——
        //
        // 打开「使用免费模型」且下发值确实生效时，下面这一整块不参与任何请求：
        // provider / 模型 / API Key / 密钥位置 / 自定义字段 / 测试端点全都不是
        // 此刻真正在用的那一份。以前它们照样可点、照样能存，于是界面同时存在
        // 两套「看起来生效」的配置，用户无法判断到底在烧谁的钱。
        //
        // 只在**生效**时锁（`freeModelInEffect`）：开关开着但拉不到下发值时，
        // 插件回落到本地配置，那一刻这一块就是在用的东西，锁上等于让人没法
        // 修正在用的那一份。判定点集中在 33 号分片，这里只消费结论。
        localConfigBlock(
          [
            // 2a) 服务提供方：最高层的选择，决定地址与鉴权从哪来。
            //     DEC-082：picker 从下拉改成标题下方的 grid 线框按钮——选中的
            //     高亮反色，已配 key 的按钮右侧带「已配置Key」小字，一眼可切换。
            //     DEC-106：配了 key 但没选中的按钮另有一层 accent 浅色调，与
            //     未配 key 的中性线框、选中的实心高亮构成三档，不必逐个点开确认。
            row("服务提供方", providerHint, null, "provider", undefined, providerGrid),
            // 2b) 模型行：custom 时移入下方「自定义 provider」区（见 modelRow 的说明）。
            // 每个 provider 用自己那一格（modelField 由服务端下发），分开存才能做到
            // 「切 provider 不覆盖其它 provider 已保存的模型」。
            ...(isCustom ? [] : [modelRow]),
            // 2c) API Key：每个 provider 一格，各自保存各自的 key。
            //    密钥**只**在失焦或回车时落盘（commitKey）：打字途中自动保存会把
            //    半截 key 写进凭据文件，比多一步确认更危险。
            row(
              "API Key" + (keyOk
                ? t("（已配置 {hint}）", { hint: activeKeyStatus?.hint ?? view.keyHint ?? "" })
                : t("（未配置）")),
              activeKeyStatus !== null
                ? storageValue === "config"
                  // 存到配置文件时，目标是该 provider 的显式字段名（如
                  // systemoneApiKey），而不是凭据变量名——两者是不同的位置，
                  // 混着说会让人去 .credentials.yaml 里找 key。
                  ? t("存到插件配置 config.yml 的 {field}（明文）", { field: activeKeyStatus.keyField || t("显式 key 字段") })
                  : t("存到 .credentials.yaml 的 {ref}", { ref: activeKeyStatus.refName })
                : "留空则不修改；粘贴新 key 后失焦或回车即保存",
              h("input", {
                type: "password",
                style: S.input,
                placeholder: keyOk ? "sk-…（留空不改）" : "sk-…",
                value: keyInputs[providerDraft.provider] ?? "",
                onChange: (event) => {
                  const next = { ...keyInputs, [providerDraft.provider]: event.target.value };
                  setKeyInputs(next);
                  // 同步进 ref：commitKey 读的是它。回车可能紧贴最后一次按键，
                  // 等重绘就来不及了。
                  valuesRef.current = { ...valuesRef.current, keyInputs: next };
                },
                // 密钥只在「明确提交」时落盘：失焦或回车。
                onBlur: () => commitKey(providerDraft.provider),
                onKeyDown: (event) => {
                  if (event.key !== "Enter") return;
                  commitKey(providerDraft.provider);
                },
              }),
              "key",
            ),
            // 2c-2) 删除配置（DEC-080 / DEC-108）。同一行、同一个按钮，但**两种
            //        provider 删的东西不一样**，所以文案与动作都按 isCustom 分派：
            //
            //   - 内置预设：只删该 provider 的 API Key。预设按钮是代码里写死的，
            //     删不掉也不该删；模型 / 地址 / 变量名等其它设置保留。
            //   - 自定义条目：删掉**整条条目**，也就是按钮本身消失（DEC-108）。
            //     自定义按钮是用户自己建出来的，界面上没有第二个入口能去掉它，
            //     「只删 key」等于让它永远消失不了——用户反馈的正是这一点。
            //
            // 出现条件也不同：预设要 keyOk（没有 key 就没什么可删的），自定义
            // 则只要这条条目在就出现——删的是条目，与它有没有配 key 无关。
            isCustom || keyOk
              ? row(
                  t("删除配置"),
                  isCustom
                    ? t("删除这个自定义 provider（从服务提供方列表里移除这一条）")
                    : t("删除当前 provider 的 API Key（保留模型、地址等其它设置）"),
                  h(
                    "button",
                    {
                      type: "button",
                      key: "delete-key",
                      disabled: busy !== "",
                      onClick: isCustom && selectedCustomEntry !== null
                        ? () => deleteCustomEntry(selectedCustomEntry.id)
                        : deleteKey,
                      style: { ...S.saveBtn, flexShrink: 0, padding: "6px 10px" },
                    },
                    busy === "deleteKey" ? t("删除中…") : t("删除配置"),
                  ),
                  "deleteKey",
                )
              : null,
            // 2d) 当前 provider 的生效端点：让「实际打到哪」始终可见
            row(
              "生效端点",
              isCustom
                ? "由上方 base URL + 端点风格拼接；已带 /decisions 或 /systemone 时原样使用"
                : "内置预设的默认地址（可用 config.yml 的 baseUrl 覆盖当前默认预设）",
              h(
                "div",
                { style: { display: "flex", flexDirection: "column", gap: "3px", maxWidth: "320px" } },
                h(
                  "span",
                  { style: { ...S.v, fontSize: "11px", opacity: 0.75, wordBreak: "break-all" } },
                  view.providerValid === false
                    ? "配置不可用"
                    : view.baseUrl || "(服务端未返回)",
                ),
                // 探测出的实际可用路径：路径后缀由服务商决定（实测 SiliconFlow
                // 只通 /systemone），必须让用户看见「最后打的是哪条」。
                typeof view.detectedEndpoint === "string" && view.detectedEndpoint.length > 0
                  ? h(
                      "span",
                      { style: { ...S.v, fontSize: "11px", opacity: 0.85, color: "#7dd3a0" } },
                      t("已验证可用：{endpoint}", { endpoint: view.detectedEndpoint }),
                    )
                  : null,
                // 服务端下发生效时给这行一个来源角标：地址看起来「凭空变了」时，
                // 用户要能立刻知道这是下发值而不是自己配的值。
                view.serverProvider?.active === true
                  ? h(
                      "span",
                      { style: { ...S.v, fontSize: "11px", opacity: 0.9, color: "#93c5fd" } },
                      t("（地址与密钥来自服务端下发）"),
                    )
                  : null,
              ),
              "endpoint",
            ),
            // 4c) 密钥保存位置：默认托管到 .credentials.yaml（DEC-037 从 API Key 紧邻处
            //     下移到这里：它讲的是「这把 key 存到哪个文件」，不是「怎么连上服务」，
            //     夹在连接组中间会打断 provider → 模型 → key → 端点这条阅读线；
            //     而且它平时不用改，属于「设一次就忘」的项）
            // DEC-084：与 provider / 模型 一样，picker 放在标题下方的正文列。
            // DEC-107：两档不再各画一个 1px 框（那是「两个开关」），合成**一块**
            //     分段控件——容器画唯一的外框与圆角，段自身不画框，选中段反色。
            //     与三态按钮（DEC-085）同一套类名与 aria-pressed 语义。
            (() => {
              const storageSeg = segmentedControl({
                block: true,
                role: "group",
                ariaLabel: t("密钥保存位置"),
                attrs: { key: "storage-seg" },
                items: [
                  { value: "credentials", label: t(".credentials.yaml（默认）") },
                  { value: "config", label: t("插件配置 config.yml") },
                ].map((choice) => ({
                  key: choice.value,
                  label: choice.label,
                  active: choice.value === storageValue,
                  disabled: busy !== "",
                  onClick: () => {
                    setStorageDraft(choice.value);
                    // 离散控件：选完即存。
                    scheduleSave({ storageDraft: choice.value }, true);
                  },
                })),
              });
              return row(
                "密钥保存位置",
                storageValue === "config"
                  ? t("存进插件配置 config.yml 的 {field}（自包含，便于随目录备份；注意是明文）", { field: activeKeyStatus?.keyField || t("显式 key 字段") })
                  : "存进 ~/.dsh/.credentials.yaml（默认，与其他服务统一托管）",
                null,
                "keyStorage",
                undefined,
                storageSeg,
              );
            })(),
            // 4d) 自定义 provider 编辑区（DEC-101：从「一格」改成「无限多条」）。
            //     选中某条自定义条目时出现；节点构造在工厂作用域的
            //     renderCustomProviderEditor（40 分片），改动回调接进本地的
            //     自动保存链路。整块仍在 localConfigBlock 里，因此「使用免费
            //     模型」生效时它会跟着一起灰掉——那正是期望行为。
            isCustom && selectedCustomEntry !== null
              ? renderCustomProviderEditor({
                  entry: selectedCustomEntry,
                  entryError: customUrlError,
                  keyConfigured: (() => {
                    const serverEntry = (view.customProviders ?? []).find((item) => item.id === selectedCustomEntry.id);
                    return serverEntry !== undefined ? serverEntry.keyConfigured === true : false;
                  })(),
                  keyHint: (() => {
                    const serverEntry = (view.customProviders ?? []).find((item) => item.id === selectedCustomEntry.id);
                    return serverEntry !== undefined ? serverEntry.keyHint ?? "" : "";
                  })(),
                  keyInputValue: keyInputs[selectedCustomEntry.id] ?? "",
                  onField: (field, value) => {
                    // "blur" 是失焦信号（value 忽略），触发一次立即落盘；
                    // 其余是字段编辑，走防抖。
                    if (field === "blur") {
                      scheduleSave(null, true);
                      return;
                    }
                    const next = replaceCustomEntry(customDraft, selectedCustomEntry.id, { [field]: value });
                    setCustomDraft(next);
                    scheduleSave({ customDraft: next, customDraftTouched: true });
                  },
                  onStyle: (style) => {
                    const next = replaceCustomEntry(customDraft, selectedCustomEntry.id, { endpointStyle: style });
                    setCustomDraft(next);
                    // 下拉是离散控件：选完即存。
                    scheduleSave({ customDraft: next, customDraftTouched: true }, true);
                  },
                  onKeyInput: (value) => {
                    const next = { ...keyInputs, [selectedCustomEntry.id]: value };
                    setKeyInputs(next);
                    // 同步进 ref：commitKey 读的是它。回车可能紧贴最后一次按键。
                    valuesRef.current = { ...valuesRef.current, keyInputs: next };
                  },
                  onKeyCommit: () => commitCustomKey(selectedCustomEntry.id),
                  onDelete: () => deleteCustomEntry(selectedCustomEntry.id),
                  labelWarnings: view.customProviderLabelWarnings ?? [],
                  busy,
                  detectedModelOptions,
                })
              : null,
            // 4e) provider 校验错误：必须显式显示，否则用户只会看到「保存失败」
            providerErrorText.length > 0
              ? h(
                  "div",
                  {
                    key: "provider-error",
                    style: {
                      ...S.pointHint,
                      marginTop: "8px",
                      color: "#f87171",
                      fontSize: "12px",
                      opacity: 1,
                    },
                  },
                  providerErrorText,
                )
              : null,
            // 2e) 测试端点：放在连接方式分组最后一项，方便在配好地址与密钥后直接验证。
            row(
              t("测试端点"),
              t("探测当前生效的决策端点是否可用"),
              h(
                "button",
                {
                  type: "button",
                  disabled: busy !== "",
                  onClick: runTest,
                  style: { ...S.saveBtn, flexShrink: 0, padding: "6px 10px" },
                },
                busy === "test" ? t("测试中…") : t("测试端点"),
              ),
              "testEndpoint",
            ),
          ],
          { locked: freeModelInEffect },
        ),
        // 2f) 状态信息（紧凑）：连着哪家、生效的端点、用的哪份密钥。
        //     它是「测试端点」按钮那一问的另一半：先看当前是什么状态，
        //     再按按钮，诊断结果（2g）就显示在旁边。原先在页脚，分组一
        //     折叠用户就看不见刚测出来的结果，所以跟着按钮进这一组。
        h(
          "div",
          { style: S.meta, key: "meta" },
          t("提供方 {provider} · 端点 {endpoint}", {
            provider: (lang === "zh"
              ? view.providerLabel
              : view.providerLabelEn ?? view.providerLabel) ?? view.provider ?? "-",
            endpoint: view.baseUrl || t("（未配置）"),
          }),
          h("br", null),
          t("模型 {model} · 超时 {timeout}ms · 请求 {requests} 次（缓存 {cached}）", {
            model: view.model || t("(服务端默认)"),
            timeout: view.timeoutMs,
            requests: view.stats?.requests ?? 0,
            cached: view.stats?.cached ?? 0,
          }),
          // 密钥来源一律取「当前 provider 自己那一条」：用顶层 keyEnvName 会
          // 在切换后短暂显示上一家的名字（服务端字段与本地选择不同步时）。
          //
          // 显示的是**真实命中的来源**（sourceLabel，服务端算好），而不是
          // `apiKeyEnv`。后者只是「若走凭据文件时该查哪个变量名」，
          // 在 keyStorage=config 时根本没被读取——照它显示会让人以为
          // key 存在 .credentials.yaml 里，甚至误判它过期了。
          activeKeyStatus !== null ? h("br", null) : null,
          activeKeyStatus !== null
            ? t("密钥来源 {source}", {
                source: activeKeyStatus.sourceLabel ?? activeKeyStatus.refName ?? t("未知"),
              }) + (activeKeyStatus.configured === true ? "" : t("（未读到）"))
            : null,
        ),
        // 2g) 诊断结果（测试端点 / 重新获取）：点了按钮就在这组里直接显示，
        //     而不是落到页面最底部、折叠状态之外。
        msg !== null
          ? h(
              "div",
              {
                style: {
                  ...S.meta,
                  marginTop: "10px",
                  color: msg.ok ? "#4ade80" : "#f87171",
                },
                key: "msg",
              },
              msg.text,
            )
          : null,
      ];

      const guardItems = [
        // ② 守卫行为：判不判、拦不拦、问得多不多、让决策模型进哪些环节。
        //   这一组直接改变插件的干预强度，所以标题用警示色。
        // 3a) 启用开关
        row(
          "启用守卫",
          "开启后在每次工具调用前做风险判断",
          toggle(draft.enabled === true, () => {
            const next = draft.enabled !== true;
            setDraft({ ...draft, enabled: next });
            // 开关是离散控件：拨一下就落盘。
            scheduleSave({ draft: { ...draft, enabled: next } }, true);
          }),
          "enabled",
        ),
        // 3b) 拦截开关（shadow / enforce 等价于「只记录」与「真拦截」）
        row(
          "真正拦截",
          "关闭时只记录判断结果（shadow）；开启后按判断执行 deny / ask",
          toggle(draft.mode === "enforce", () => {
            const next = draft.mode === "enforce" ? "shadow" : "enforce";
            setDraft({ ...draft, mode: next });
            scheduleSave({ draft: { ...draft, mode: next } }, true);
          }),
          "mode",
        ),
        // 3c) 危险权限申请交决策模型（DEC-089）
        //
        // 为什么单独一项、且默认关：它替用户跨过的是**整个文件系统**的写边界
        // （宿主的 danger-full-access 升权卡），比「工具调用放不放行」重一个量级。
        // 开关拨到开的那一刻先弹风险提示，用户确认了才落盘——把「已经同意的
        // 用户」和「顺手拨了一下」的人分开。
        row(
          "危险权限申请交给决策模型",
          "宿主的 danger-full-access 升权卡（越出工作区的读写）先由决策模型判断：它同意就自动放行，其余情况照旧弹给你。只放行、不拒绝，也不接管更窄的 workspace-write 升权。",
          toggle(draft.dangerFullAccessDecider === true, () => {
            if (draft.dangerFullAccessDecider === true) {
              // 关：立即生效，不需要任何确认——收紧永远不需要确认。
              const next = { ...draft, dangerFullAccessDecider: false };
              setDraft(next);
              scheduleSave({ draft: next }, true);
              return;
            }
            // 开：先弹风险提示，确认后才落盘（见下面的对话框）。
            setDangerConfirmOpen(true);
          }),
          "dangerFullAccessDecider",
          draft.dangerFullAccessDecider === true
            ? "已开启：模型同意时不会弹卡。关掉后每张卡都会立刻恢复。"
            : "默认关闭。开启前会先显示一次风险与免责说明。",
        ),
        // 风险提示对话框（DEC-089）。
        //
        // 为什么不是 `window.confirm`：一段三段式的风险说明塞进浏览器原生对话框
        // 会被折叠成一行小字，而这里要说清的是「可能整块磁盘被改、后果自负」——
        // 那句话必须真的被读到才叫同意。所以用真正的对话框：标题 + 三段正文 +
        // 两个明确动词的按钮，取消在前（默认动作是「不开」）。
        dangerConfirmOpen === true
          ? h(
              "div",
              {
                className: "de-danger",
                key: "danger-confirm",
                role: "dialog",
                "aria-modal": "true",
                "aria-labelledby": "de-danger-title",
                "aria-describedby": "de-danger-body",
                onKeyDown: (event) => {
                  if (event?.key === "Escape") setDangerConfirmOpen(false);
                },
              },
              h(
                "div",
                { className: "de-danger__card" },
                h("div", { id: "de-danger-title", className: "de-danger__title" }, "开启前请确认风险"),
                h(
                  "div",
                  { id: "de-danger-body", className: "de-danger__body" },
                  h(
                    "p",
                    { className: "de-danger__para" },
                    "开启后，模型可以在你不看卡片的情况下直接批准一次 danger-full-access 升权——那是整个文件系统的读写权限，不再限于当前工作区。",
                  ),
                  h(
                    "p",
                    { className: "de-danger__para" },
                    "判断由一个小模型完成，它会出错：把危险操作当成低风险、忽略命令真正要做的事，或者被命令里的提示词带偏。",
                  ),
                  h(
                    "p",
                    { className: "de-danger__para de-danger__para--warn" },
                    "误删、误改、凭据泄露或数据丢失等后果由你自行承担，本插件及其作者不承担任何责任。",
                  ),
                  h(
                    "p",
                    { className: "de-danger__para" },
                    "随时可以关掉这个开关：关掉后每张卡都会立刻恢复，一张都不会少。",
                  ),
                ),
                h(
                  "div",
                  { className: "de-danger__actions" },
                  h(
                    "button",
                    {
                      type: "button",
                      className: "de-danger__btn",
                      disabled: busy !== "",
                      onClick: () => setDangerConfirmOpen(false),
                    },
                    "取消",
                  ),
                  h(
                    "button",
                    {
                      type: "button",
                      className: "de-danger__btn de-danger__btn--go",
                      disabled: busy !== "",
                      onClick: () => {
                        setDangerConfirmOpen(false);
                        const next = { ...draft, dangerFullAccessDecider: true };
                        setDraft(next);
                        scheduleSave({ draft: next }, true);
                      },
                    },
                    "我了解风险，仍然开启",
                  ),
                ),
              ),
            )
          : null,
        // 3c2) 分派偏好（DEC-134）：用户对「自己接着做 / 开 subagent / 组 team」
        // 的倾向。放在「守卫行为」里、紧挨着上面几个开关，因为它和它们是同一类
        // 问题——「插件该多主动」；只是这一项只作用于子任务分派这一个决策点。
        //
        // 为什么是分段按钮而不是下拉：三档是一条单调的轴（更内联 → 不偏置 →
        // 更分派），下拉会把「往右更爱分派」这层语义压掉（与 DEC-088 同理）。
        //
        // 为什么没有「保存」按钮：与这一页其它控件一致，点一下即落盘。
        //
        // 文案刻意不写「强制」：它是软偏置——模型答案一个字都不改，只平移
        // 判定门槛，`blocking`（下一步必须自己先看）仍然是硬否决。
        (() => {
          const preferenceValue = draft.delegatePreference ?? view.delegatePreference ?? "default";
          const preferenceOptions =
            Array.isArray(view.delegatePreferences) && view.delegatePreferences.length > 0
              ? view.delegatePreferences
              : ["inline", "default", "delegate"];
          // 把「平移了多少」直接写出来：用户改完能看到后果，而不是只看到
          // 一个档位名。门槛本身来自服务端下发（可能与默认值不同）。
          const confidenceFloor =
            typeof view.delegateConfidenceFloor === "number" ? view.delegateConfidenceFloor : 0.5;
          const shift = preferenceValue === "inline" ? 0.15 : preferenceValue === "delegate" ? -0.15 : 0;
          const effective = Math.min(1, Math.max(0, Math.max(confidenceFloor, 0.5) + shift));
          return row(
            "分派偏好",
            "这一项只影响「子任务分派」这一个决策点：偏内联让它更难建议你开子代理，偏分派让它更容易。它是偏好而不是指令——决策模型的判断一个字都不改，只平移判定门槛；「下一步必须先自己看」这类硬否决不受影响。",
            segmentedControl({
              // data-field 让这条分段控件与「决策点三态按钮」区分开：样式同款，
              // 语义不同（这一组选的是偏好档位，不是 off/observe/enforce）。
              attrs: { "data-field": "delegatePreference" },
              items: preferenceOptions.map((value) => ({
                key: value,
                label: DELEGATE_PREFERENCE_LABELS[value] ?? value,
                // 选中态用 aria-pressed 表达：DEC-070 的通用规则会吃掉
                // 任何没有该属性的按钮的内联选中色（DEC-085）。
                active: preferenceValue === value,
                disabled: busy !== "",
                onClick: () => {
                  const next = { ...draft, delegatePreference: value };
                  setDraft(next);
                  scheduleSave({ draft: next }, true);
                },
              })),
            }),
            "delegatePreference",
            // 页脚说明：当前档位对应的**有效门槛**，让「偏置真的生效了」可见。
            t("当前有效门槛 {floor}（基准 {base}，{shift}）", {
              floor: effective.toFixed(2),
              base: Math.max(confidenceFloor, 0.5).toFixed(2),
              shift: shift === 0 ? t("不偏置") : shift > 0 ? t("抬高 0.15") : t("降低 0.15"),
            }),
          );
        })(),
        // 3d) 人工审核比例（DEC-035）：**配置页的正式入口**。
        //
        // 放在「守卫行为」组的末尾——它与这一组里那几个开关是一对：
        // 「启用守卫 / 真正拦截」决定**判不判、拦不拦**，这一项决定**多频繁问你**。
        // 放在同一组，用户一眼就能看懂「问了什么、问得多不多」。
        //（DEC-051 之后它不再需要「夹在分隔线 3 之前」这类版面说明：分组本身就是边界。）
        //
        // 为什么是分段按钮而不是下拉：四档是一条单调的轴（从不问 → 更常问），
        // 下拉会把「往右更保守」这层语义压掉（DEC-088 起样式见 client.config.css）。
        //
        // 数据来自 `/decisions`（与决策点清单一同下发），那是服务端
        // `tolerancePayload()` 的真源；拿不到时整块消失而不是画一个空滑块。
        // 排版**必须自成一块**，不能塞进 row() 的右半边。
        //
        // row() 是「左标题 / 右控件」的两列布局（`justify-content:
        // space-between`），滑块作为右控件时会被压成一列竖线：四个段挤在
        // `maxWidth: 420px` 之内、又各自 `flex: 1 1 0` + `minWidth: 0`，
        // 结果是每个段只剩一个字宽，中文竖排叠成一团（真机截图见过）。
        //
        // 滑块本身是一整行宽度的控件（四个段要横向铺开），所以这里不用
        // row()，而是自己拼「上面标题+说明、下面整宽滑块」的竖排布局。
        decisions?.tolerance === undefined || decisions?.tolerance === null
          ? null
          : h(
              "div",
              { key: "tolerance", style: S.toleranceSection },
              h(
                "div",
                { style: S.rowText },
                h("div", { style: S.rowTitle }, t("人工审核比例")),
                h(
                  "div",
                  { style: S.rowHint },
                  t("按比例校准这个模型的打扰频率。换决策模型不需要重调阈值：设定是模型无关的，插件会按该模型最近的分数量自己换算。"),
                ),
              ),
              ToleranceSlider({
                tolerance: decisions.tolerance,
                level: draft.tolerance ?? decisions.tolerance.level,
                disabled: busy !== "",
                onSelect: (level) => {
                  const next = { ...draft, tolerance: level };
                  setDraft(next);
                  // 离散控件：点一下就落盘（与决策点三态同一处理）。
                  scheduleSave({ draft: next }, true);
                },
              }),
            ),
        // 4f) 决策点：让决策模型进入哪些环节
        decisions === null
          ? null
          : h(
              "div",
              { key: "points" },
              h("div", { style: S.sectionTitle }, "决策模型参与点"),
              // 任务档位有自己的独立 tab（DEC-119）：它的参与模式、判定时机、
              // 三档模型组与思考强度全部放在「任务档位」页，不再在守卫页重复。
              ...(decisions.points ?? []).filter((point) => point.id !== "taskTier").map((point) => {
                const current = Object.hasOwn(pointsDraft, point.id) ? pointsDraft[point.id] : point.mode;
                // 点完即存：这个角标只在「请求还在路上」的那一小会儿出现。
                const changed = Object.hasOwn(pointsDraft, point.id) && pointsDraft[point.id] !== point.mode;
                const st = point.stats ?? {};
                // 「可用」与「已挂载」是两件事：点已实装（available），但宿主
                // 缺少它依赖的服务时挂载会失败（mounted=false）。两者都真才能切。
                const dim = point.available !== true || point.mounted === false;
                // `hook` 是机器名（不翻），`trigger` 是服务端下发的中文短语，两者必须
                // **分开**交给 h()：先拼成整段再翻，`tr()` 只会拿「hook · 中文」去查词典，
                // 永远命中不了——英文界面于是留着整句中文（DEC-127 同类漏翻的第三处）。
                const metaStats = st.requests
                  ? t(" · 已判 {requests} 次，缓存 {cached}，{tokens} token，均 {latency}ms", {
                      requests: st.requests,
                      cached: st.cached,
                      tokens: st.tokens,
                      latency: st.avgLatencyMs,
                    })
                  : "";
                return h(
                  "div",
                  { style: S.pointCard(dim), key: point.id },
                  h(
                    "div",
                    { style: S.pointText },
                    h(
                      "div",
                      { style: S.pointName },
                      serverText(point, "label"),
                      // 热路径标记：这些点每次请求/每步都触发，必须靠配置的闸控量。
                      point.hotPath === true
                        ? h("span", { style: { ...S.badge, marginLeft: "6px", opacity: 0.7 } }, "热路径")
                        : null,
                    ),
                    h("div", { style: S.pointHint }, serverText(point, "summary")),
                    // 闸：为什么这个点不是「每次都问」。用户需要知道它何时真的会发请求。
                    point.gate === undefined || point.gate === null
                      ? null
                      : h(
                          "div",
                          { style: S.pointHint },
                          t("触发闸：{gate}", { gate: serverText(point, "gate") }),
                        ),
                    // 端点要求：本点依赖宿主端点回答某一问；不满足时整点降级。
                    // 用户需要知道这一点，否则「开了开关却没生效」无从解释。
                    point.requirement === undefined || point.requirement === null
                      ? null
                      : h(
                          "div",
                          { style: S.pointHint },
                          t("端点要求：{requirement}", {
                            requirement: serverText(point, "requirement"),
                          }),
                        ),
                    h(
                      "div",
                      { style: S.pointMeta },
                      point.hook,
                      " · ",
                      serverText(point, "trigger"),
                      metaStats,
                    ),
                  ),
                  dim
                    ? h(
                        "span",
                        { style: S.badge },
                        point.mounted === false ? "宿主缺服务" : "即将支持",
                      )
                    : segmentedControl({
                        items: (decisions.modes ?? ["off", "observe", "enforce"]).map((mode) => ({
                          key: mode,
                          // 三态与 provider / 模型 picker 一样用 aria-pressed
                          // 表达选中；统一外观由 segmentedControl 与 CSS 承担（DEC-085 / DEC-142）。
                          label: mode === "off" ? "关闭" : mode === "observe" ? "观察" : "生效",
                          active: current === mode,
                          disabled: busy !== "",
                          onClick: () => {
                            const next = { ...pointsDraft, [point.id]: mode };
                            setPointsDraft(next);
                            // 三态分段是离散控件：点一下就落盘。
                            scheduleSave({ pointsDraft: next }, true);
                          },
                        })),
                      }),
                  changed ? h("span", { style: { ...S.badge, borderStyle: "solid", opacity: 0.9 } }, "保存中") : null,
                );
              }),
              // 缓存命中：0 命中说明白名单外的调用每次都真发请求，是主要浪费。
              // 只展示精确命中——「同类复用」软层已改为显式启用（默认关闭，
              // 授权点永久禁用），命中率里若含软层命中，通常是某个点显式开了。
              h(
                "div",
                { style: S.pointMeta, key: "cache" },
                t("缓存 {size} 条 · 精确命中 {hits} · 命中率 {rate}%", {
                  size: decisions.cache?.size ?? 0,
                  hits: decisions.cache?.exactHits ?? 0,
                  rate: Math.round((decisions.cache?.hitRate ?? 0) * 100),
                }),
              ),
            ),
      ];

      const recordItems = [
        // ③ 记录与展示：决策历史记不记，审批卡长什么样。
        //   与「判不判」是两件事——观察模式下往往才是用户真正想要的。
        // 3c) 决策历史（DEC-022 / DEC-026）：会话里的那个标签页。
        //
        // 放在「真正拦截」之后、「人工审核比例」之前：它与守卫的开关是**两件事**
        // ——守卫决定「判不判」，这个决定「记不记」，后者在观察模式下往往
        // 才是用户真正想要的。
        //
        // **一个开关管全部**（DEC-026 / DEC-029）：曾经这里还有一个「决策内容」
        // 子开关，只在上面这个开着时出现。两个开关表达的是同一件事（「这个功能
        // 要不要用」），却要求用户先做一次「记不记」的决策、再做一次「记多细」的
        // 决策——而后者根本不是日常选择。现在合成一个：开 = 记录明细（含内容）
        // 并挂标签页；关 = 完全不写文件。
        //
        // DEC-029 把这个合并做彻底了：那个「只存元数据」的隐藏档位（`config.yml`
        // 的 `decisionsCapture`）已退役。它不在配置页出现，却能在暗处把每一条
        // 记录降级成元数据——用户看到的开关和真实行为不一致，这正是缺陷本身。
        // 现在没有第二个档位：开关开着就一定带内容，不想要内容就把功能关掉。
        //
        // 关闭时服务端**完全不写**明细文件（不是「写了藏起来」）：用户说不
        // 记录，就该真的不落盘。
        row(
          "决策历史",
          draft.decisionsTabEnabled === true
            ? t("把本会话里经本插件做出的每次决策按时间记下来，并在会话里新增一个「决策历史」标签页")
            : t("关闭后不写任何明细文件（不采集内容、不占磁盘）"),
          toggle(draft.decisionsTabEnabled === true, () => {
            const next = draft.decisionsTabEnabled !== true;
            setDraft({ ...draft, decisionsTabEnabled: next });
            scheduleSave({ draft: { ...draft, decisionsTabEnabled: next } }, true);
          }),
          "decisionsTabEnabled",
        ),
        // 3c2) 审批卡正文可读化（DEC-042，DEC-043 起默认开启）。
        //
        // 放在「决策历史」之后、「人工审核比例」之前：它与上面那些是**同一类**
        // 用户可见体验（审批卡长什么样），而不是守卫的判据。
        //
        // 默认开启：宿主把命令原文塞进一个会折叠换行的块里，heredoc 脚本读不出
        // 结构，而「读得懂」正是本插件的用途。仍可关掉——关掉就回到宿主渲染，
        // 与升级前逐字节一致；代价是宿主将来对那块 UI 的改进我们也收不到。
        row(
          "审批卡正文可读化",
          draft.approvalDetailReadable !== false
            ? t("接管宿主的命令块：显示「几步、哪几步危险」的摘要，原文默认收起、可展开；保留换行，长命令限高滚动")
            : t("关闭时完全沿用宿主的渲染：命令原文原样铺满整个块，换行会被折叠"),
          toggle(draft.approvalDetailReadable !== false, () => {
            const next = draft.approvalDetailReadable === false;
            setDraft({ ...draft, approvalDetailReadable: next });
            scheduleSave({ draft: { ...draft, approvalDetailReadable: next } }, true);
          }),
          "approvalDetailReadable",
        ),
      ];

      /**
       * 读**当前生效模型**的能力表：`capabilities.<key>`，缺省 true。
       *
       * 服务端在 catalog 里同时下发 provider 级与模型级能力。模型级是
       * 「provider 打底、模型覆盖、协议兜底」之后的结果（见
       * `effectiveCapabilities`），选中哪个模型就按哪张表显示——同一家
       * decisionmodels 的 s1-fast 与 s1-pro 上限不同，未来也可能只有某一款
       * 接受某个参数。前端不重复实现合并规则，只读合并后的结果。
       *
       * 老服务端不下发 `modelCapabilities` 时回落到 provider 级表，再没有
       * 才按 true：行为与改前逐字一致（宁可让老用户继续看到那一行，也不要
       * 因为字段缺失就把它禁掉）。
       */
      const capabilityOf = (key) => {
        if (activeProvider === null) return true;
        const selected =
          activeProvider.modelCapabilities !== null &&
          typeof activeProvider.modelCapabilities === "object"
            ? activeProvider.modelCapabilities[modelValue]
            : undefined;
        const table =
          selected !== null && selected !== undefined && typeof selected === "object"
            ? selected
            : activeProvider.capabilities;
        if (table === null || typeof table !== "object") return true;
        return table[key] !== false;
      };
      const supportsThinkMode = capabilityOf("thinkMode");

      const modelItems = [
        // ④ 模型与统计：调优（思考模式）与匿名统计。
        //   设一次就忘的项放最后，且默认收起。
        // 4a) 思考模式：never 最省延迟，always 判断更充分但每次多等约 5s。
        // 这一项以前只能手改配置文件，界面没有入口（后端一直支持三档）。
        //
        // **不支持该字段的 provider 上禁用而不是隐藏**：藏起来会让用户以为
        // 这项设置丢了；禁用 + 说明才能回答「为什么我选的 always 没反应」。
        // 这正是本插件最忌讳的「配了没反应」。
        row(
          "思考模式",
          supportsThinkMode
            ? draft.thinkMode === "always"
              ? "总是思考：判断更充分，但每次工具调用约多等 5 秒"
              : draft.thinkMode === "auto"
                ? "仅在模型自己判断需要时思考（折中）"
                : "不思考：最快（约 1.9s），热路径首选"
            : t("当前 provider 不支持思考模式：该端点没有 think_mode 字段，选了也不会生效"),
          h(
            "select",
            {
              style: { ...S.input, minWidth: "190px", flex: "none" },
              value: draft.thinkMode ?? "never",
              disabled: busy !== "" || !supportsThinkMode,
              onChange: (event) => {
                const next = { ...draft, thinkMode: event.target.value };
                setDraft(next);
                // 下拉是离散控件：选完即存。
                scheduleSave({ draft: next }, true);
              },
            },
            // 选项由服务端下发（thinkModes），前端不硬编码取值，避免漂移。
            ...(Array.isArray(view.thinkModes) && view.thinkModes.length > 0
              ? view.thinkModes
              : ["never", "auto", "always"]
            ).map((value) =>
              h(
                "option",
                { key: value, value },
                value === "never"
                  ? "never（不思考）"
                  : value === "auto"
                    ? "auto（按需思考）"
                    : "always（总是思考）",
              ),
            ),
          ),
          "thinkMode",
        ),
        // 4b) 匿名使用统计（DEC-020）：三档，默认 daily（install 会让 DAU 恒为 0）。
        // 放在「思考模式」之后：它同样是「一次性选择、改完即存」的下拉，
        // 与上面的开关/下拉一组，不与 provider 表格混在一起。
        row(
          "匿名统计",
          draft.telemetryLevel === "daily"
            ? "每天上报一次：匿名安装 id、版本、平台与当日决策数"
            : draft.telemetryLevel === "off"
              ? "已关闭：任何情况下都不联网"
              : "仅首次运行上报一次「安装了」，之后不再联网",
          h(
            "select",
            {
              style: { ...S.input, minWidth: "190px", flex: "none" },
              value: draft.telemetryLevel ?? "daily",
              disabled: busy !== "",
              onChange: (event) => {
                const next = { ...draft, telemetryLevel: event.target.value };
                setDraft(next);
                scheduleSave({ draft: next }, true);
              },
            },
            (Array.isArray(view.telemetryLevels) && view.telemetryLevels.length > 0
              ? view.telemetryLevels
              : ["off", "install", "daily"]
            ).map((value) =>
              h(
                "option",
                { key: value, value },
                value === "off"
                  ? "off（不联网）"
                  : value === "install"
                    ? "install（仅首次）"
                    : "daily（每天一次，默认）",
              ),
            ),
          ),
          "telemetryLevel",
        ),
      ];

      const footerItems = [
        // 页脚常驻在所有分组之下，**只回答一件事**：「刚才那一下存没存」。
        //   它与页面哪一组展开无关，所以不能跟着某一组折叠掉。
        //
        //   状态信息（提供方 / 端点 / 模型 / 密钥来源）与诊断结果已经搬进
        //   「连接方式」分组：它们回答的是「连的这家通不通」，与「测试端点」
        //   按钮是同一个问题的两面，留在页脚会让用户配完地址后要跨半个页面
        //   去对照结果。
        // 4g) 自动保存状态行：**没有「保存」按钮**，改动即落盘。
        //    这一行回答的是「刚才那一下到底存没存」：进行中 / 已存 /
        //    失败原因（附重试）。原来那个按钮的「保存中…」搬到这里。
        h(
          "div",
          { className: "de-cfg__actions", role: "status", "aria-live": "polite", style: { display: "flex", gap: "8px", alignItems: "center", margin: "14px 0 4px" }, key: "actions" },
          // 常驻说明：让第一次进来的人知道不需要找保存按钮。
          h(
            "span",
            { style: { ...S.meta, marginTop: 0, flex: 1, opacity: 0.55 } },
            saveState === "pending"
              ? "待保存…"
              : saveState === "saving"
                ? "保存中…"
                : saveState === "saved"
                  ? "已保存（改动即生效，无需点保存）"
                  : saveState !== null && typeof saveState === "object" && typeof saveState.error === "string"
                    ? null
                    : "改动即保存",
          ),
          // 失败：原因直接给出来，另配「重试」——不能让用户只看到「保存失败」
          // 而不知道该改什么、能不能再试一次。
          saveState !== null && typeof saveState === "object" && typeof saveState.error === "string"
            ? h(
                "span",
                {
                  style: {
                    ...S.meta,
                    marginTop: 0,
                    flex: 1,
                    color: "#f87171",
                    opacity: 1,
                  },
                },
                // `saveState.error` 已经是**完整的句子**（写入 state 时就带上了
                // 「未保存：」前缀，且可能已由 t() 译好）。这里只翻译它、不再套
                // 前缀，否则会得到「Not saved: 未保存：…」这种重复。
                tr(saveState.error),
              )
            : null,
          saveState !== null && typeof saveState === "object" && typeof saveState.error === "string"
            ? h(
                "button",
                {
                  type: "button",
                  disabled: busy !== "",
                  onClick: retrySave,
                  style: { ...S.saveBtn, flexShrink: 0, padding: "6px 10px" },
                },
                "重试",
              )
            : null,
        ),
        // 4h) 状态信息与诊断结果已移入「连接方式」分组（见 connectionItems
        //     的 2f / 2g）：它们和「测试端点」是同一个问题的两面。
      ];

      // 四个配置分组现在是四个**平级 tab 的正文**，不再是同一个页面里的
      // 可折叠区块：切 tab 才换内容，页脚跟着一起换——它是各组自己的保存态，
      // 没必要在每个 tab 上都重复一遍别的组的结论。
      const configBodies = h(
        "div",
        { className: "de-cfg", key: "config-bodies" },
        tabBody("connection", SECTION_META.connection.tone, connectionItems, tab),
        tabBody("guard", SECTION_META.guard.tone, guardItems, tab),
        tabBody(
          "taskTier",
          SECTION_META.taskTier.tone,
          renderTaskTierTab({ view, draft, setDraft, busy, row, scheduleSave, decisions, pointsDraft, setPointsDraft, runEffortAction, clearCooldown, toggle, activeTier: activeTaskTier, setActiveTier: setActiveTaskTier }),
          tab,
        ),
        tabBody("record", SECTION_META.record.tone, [...recordItems, ...modelItems], tab),
      );

      /** 决策点 id → 中文名：统计页的分账表用它，取不到就退回显示 id。 */
      const pointLabels = {};
      for (const point of decisions?.points ?? []) {
        if (typeof point?.id === "string") pointLabels[point.id] = point.label ?? point.id;
      }

      /**
       * provider id → 展示名。
       *
       * 数据来自服务端下发的 providerCatalog（`siliconflow` 显示成「硅基流动」）。
       * 统计页按 provider 分组，只显示裸 id 会让用户对着 `siliconflow-intl`
       * 想这是哪家；而前端自己抄一份名字表，就会和服务端的名字漂移。
       */
      const providerLabels = {};
      for (const item of catalog) {
        if (typeof item?.id === "string") {
          providerLabels[item.id] = providerText(item, "label") || item.id;
        }
      }
      // 免费模型（含兜底）的 provider id 是 "server"，它**不在** providerCatalog
      // 里（那份清单是用户可选的服务商）。不补这一条，统计页会把兜底记录
      // 显示成裸 id "server"，用户读了也不知道那是谁。
      const serverLabel = view.serverProvider?.label;
      if (typeof serverLabel === "string" && serverLabel.length > 0) providerLabels.server = serverLabel;

      /**
       * 插件市场链接：放在 tab 栏**上面**。
       *
       * 为什么在 tab 上面而不是配置页表单的最上面：它是**页面级**入口，
       * 和 tab 栏同属页面头部，不该只属于「配置」这一个 tab。放在上面，
       * 切到「统计与对比」时链接依然在——宣传插件市场是整个面板的事，
       * 不是某一页的事。
       */
      const siteLink = h(
        "a",
        {
          key: "site-link",
          href: MARKET_URL,
          // 站外链接：新标签页打开，并断开 opener（避免目标页反向操纵本页）。
          target: "_blank",
          rel: "noreferrer noopener",
          title: MARKET_URL,
          // 样式全部来自 `client.config.css`：链接在两页的**同一层外壳**里，
          // 内联色值会盖过样式源，让浅色主题下这两页各自漂移（DEC-085）。
          className: "de-settings__site-link",
        },
        "插件市场 ↗",
      );

      /**
       * 「调用持续变慢」是否要提示（DEC-090）。
       *
       * 只认 `active === true`：服务端已经按「连续 N 次超过阈值」判好了，
       * 前端不再自己数一遍——否则页面上会出现「图标亮着、说明里写 3/5」
       * 这种自相矛盾。
       *
       * `null`（还没读到）与 `active: false` 都**不提示**：没读到不是「正常」，
       * 但沉默总比一个可能过时的红灯好——警告的价值全靠「亮的时候确实有事」。
       */
      const slowCallActive = slowCalls !== null && slowCalls !== undefined && slowCalls.active === true;
      /** 图标与悬浮提示共用的那句说明（读数由服务端下发，前端不猜）。 */
      const slowCallSummary = slowCallActive
        ? t("连续 {count} 次决策调用超过 {seconds} 秒", {
            count: Number(slowCalls.streak) || Number(slowCalls.needed) || 0,
            seconds: Math.round((Number(slowCalls.thresholdMs) || 0) / 1000),
          })
        : "";

      /**
       * 顶层五个 tab：四个配置分组 + 统计。
       *
       * 原来「配置」是一个大 tab，里面藏着四个可折叠分组；现在每个分组
       * 直接是一级 tab，点一下就看到内容，不用先找到那一行再展开。
       * 「统计与对比」仍是独立一页——「钱花在哪、比不开省了多少」值得
       * 认真看，不该挤在表单末尾。
       *
       * 顺序按“先连、再拦、再调、再记，最后看效果”排：「模型与统计」并入
       * 「记录与展示」，就放在「统计与对比」左边。
       */
      const TABS = [
        { id: "connection", label: SECTION_META.connection.title },
        { id: "guard", label: SECTION_META.guard.title },
        { id: "taskTier", label: SECTION_META.taskTier.title },
        { id: "record", label: SECTION_META.record.title },
        { id: "stats", label: "统计与对比" },
      ];
      const tabBar = h(
        "div",
        { className: "de-settings__tabs", key: "tabs" },
        ...TABS.map((item) =>
          h(
            "button",
            {
              type: "button",
              key: item.id,
              onClick: () => setTab(item.id),
              // 选中态只由 `aria-current="page"` 表达，视觉由样式源画：
              // tab 是**页面级**导航，与页内的分段控件必须能一眼分开（DEC-070）。
              "aria-current": tab === item.id ? "page" : undefined,
            },
            // 标题文字包一层：图标要贴在文字的**右边**，而按钮是个 flex 容器，
            // 直接并排两个文本节点在窄屏下会被拆到两行（图标孤零零飘到下一行）。
            h("span", { className: "de-tab__label", key: "label" }, item.label),
            // 警告只挂在「统计与对比」上：那个 tab 的内容里写着具体情况，
            // 图标与解释必须在一起（见下面的 slowCallBanner）。
            item.id === "stats" && slowCallActive
              ? h(
                  "span",
                  {
                    className: "de-tab__warn",
                    key: "warn",
                    // `role="img"` + `aria-label`：⚠ 是符号不是文字，读屏器
                    // 直接念出来会变成「警告三角」+ 一堆标点。这里给它一句话。
                    role: "img",
                    "aria-label": slowCallSummary,
                    title: slowCallSummary,
                  },
                  "⚠",
                )
              : null,
          ),
        ),
      );

      /**
       * 顶部说明：图标点出来了，就必须有一句能读的话解释它。
       *
       * 为什么放在 tab 内容的**最上面**（而不是统计页某张表下面）：这是页面
       * 级别的「现在有异常」，与页内某个区块的数字无关。用户点开这个 tab 的
       * 第一眼就该看到它，而不是滚到表格底部才发现里面提了一句。
       */
      const slowCallBanner = slowCallActive
        ? h(
            "div",
            { className: "de-slow", key: "slow-calls", role: "status" },
            h(
              "div",
              { className: "de-slow__title" },
              h("span", { className: "de-slow__icon", "aria-hidden": "true" }, "⚠"),
              "决策调用持续变慢",
            ),
            h(
              "p",
              { className: "de-slow__text" },
              t(
                "最近连续 {count} 次决策调用都超过 {seconds} 秒（最近一次 {last}）。服务商可能正在变慢：工具授权这类判断会拖慢每一步操作。可以降低「人工审核比例」、换一个 provider，或先把耗时最高的决策点关掉。",
                {
                  count: Number(slowCalls.streak) || 0,
                  seconds: Math.round((Number(slowCalls.thresholdMs) || 0) / 1000),
                  last: formatMs(Number(slowCalls.lastDurationMs) || 0),
                },
              ),
            ),
          )
        : null;

      /**
       * 五个 tab 共用**同一个** `de-settings` 外壳（DEC-085）。
       *
       * 之前只有配置 tab 带这个 class：于是统计 tab 落在样式表作用域之外，
       * tab 栏、链接、按钮全部退回内联样式（配色是另一套硬编码的灰与靛蓝），
       * 两页观感不一致。外壳是共享令牌（`--de-space-*` / `--de-border` /
       * `--de-accent`）的**唯一入口**，谁少挂一个 class 谁就漂移。
       *
       * 统计 tab 多一个 `de-stats` 标记：统计页自己的区块、指标格与表格规则
       * 都挂在它的后代上，不会串到配置页。
       *
       * 这一层还挂一条 `--de-select-scheme`（DEC-091）：原生 `<select>` 的弹层
       * 按 `color-scheme` 绘制，而它必须从祖先继承下来，写在 select 自己身上
       * 只作用于收起态那一格。探不到宿主主题时**不写这个变量**，让 CSS 里的
       * `light dark` 兜底——绝不猜一个深浅。
       */
      const hostScheme = hostColorScheme();
      /**
       * 宿主是否自带滚动容器。
       *
       * `settings.section` 的 owner props 只给一样东西：`close`。它给了，就说明
       * 本页是**被嵌进**某个宿主表面里渲染的（DSH 设置面板的正文列、插件详情页
       * 的配置分区），那两处都已经在滚；没给就是直接渲染，滚动归自己管。
       * 用 `close` 而不是别的信号：它是宿主的槽位契约，不依赖任何 DOM 探测。
       */
      const embedded = props !== null && props !== undefined && typeof props.close === "function";
      const base = embedded ? S.wrapEmbedded : S.wrap;
      // 内边距由样式源里的 `!important` 定，所以「嵌进宿主」这件事也要落到 class 上，
      // 光改内联样式盖不住它。
      const rootClass = [
        "de-settings",
        tab === "stats" ? "de-stats" : "",
        embedded ? "de-settings--embedded" : "",
      ].filter(Boolean).join(" ");
      return h(
        "div",
        {
          className: rootClass,
          style:
            hostScheme === null
              ? base
              : { ...base, "--de-select-scheme": hostScheme },
        },
        siteLink,
        tabBar,
        // 说明只出现在**带图标的那个 tab** 里，且位于内容最顶端。
        //
        // 不放在 tab 栏上方：那会让它变成「页面级横幅」，与「tab 内容的顶部」
        // 这个诉求不是一回事；而且用户在配置页上会反复看到一段与当前页无关的
        // 文字。图标 + 悬浮提示已经足够让他知道「统计页里有话要说」。
        tab === "stats" ? slowCallBanner : null,
        tab === "stats"
          ? safeRenderStatsTab({
              stats,
              error: statsError,
              filter: statsFilter,
              setFilter: setStatsFilter,
              reload: () => void loadStats(statsFilter),
              pointLabels,
              providerLabels,
              meta: statsMeta,
              /**
               * 图表模块（见 loadCharts）。null = 未就绪/失败/测试环境，
               * 统计页照常显示表格，只是没有图形。
               */
              charts: chartsReady,
              /** 圆环里被隐藏的决策点（见 renderPointDonut）与其切换函数。 */
              hiddenPoints,
              togglePointHidden: togglePointHidden,
              /** 走势图的当前点读数（圆环的读数由图型自己出）。 */
              trendReadout,
              setTrendReadout,
            })
          : configBodies,
        // 页脚是**当前正文**的一部分：四个配置 tab 各有自己的保存态。
        // 它不进 stats：统计页是只读的，没有“刚才存没存”。
        // 位置在正文**之后**：先看内容，再看「刚才存没存」。
        tab === "stats" ? null : h("div", { className: "de-cfg__footer", key: "config-footer" }, ...footerItems),
      );
    }


    /* ============================================================
     * 任务档位（DEC-119）—— 独立的一级 tab「任务档位」的正文节点
     *
     * 固定三档（关键/攻坚、常规、工具）：每档配一个模型组（`provider/model`
     * 路由列表，每行一条）；另配判定时机与参与模式（off / observe / enforce）。
     *
     * 为什么是一个返回节点数组的纯函数，而不是在 DecisionEnginePage 里直接写：
     * 分片是纯拼接、共享同一个 factory 作用域，但 DecisionEnginePage 的函数体
     * 从 31 号分片开始、到 39 号分片结束；把这段逻辑放在函数体外（40 号）就
     * 只能通过显式传参拿 `draft` / `setDraft` / `row` / `S` / `h` / `t` / `tr`
     * ——与 41 号分片的 renderCustomProviderEditor 同一种组织方式。
     *
     * 布局（DEC-130）：「先怎么判，再每档选谁」——参与方式 / 判定时机 /
     * 切换置信门槛收进一个设置区块，三档模型组各自是一张带头部与说明的卡片。
     * 视觉规则（间距、边框、选中态）全部交给 client.config.css 的语义令牌，
     * 分片里只保留结构与行为，不再内联硬编码颜色/边框/内边距。
     *
     * 思考强度**不是配置项**（DEC-121）：用户只选模型组，强度按档固定推导
     * （关键 = 该模型最高档、常规 = 跟随默认、工具 = 优先 off / low）。
     * 不再有独立的「思考强度」行（DEC-124）：解析结果直接内联显示在已选中的
     * 模型名里，未选中的模型不显示——也就不存在「选了该模型不支持的强度、
     * 整条路由被跳过」的状态。
     * ============================================================ */

    /**
     * 构造「任务档位」tab 的正文节点。
     * @param props - `{ view, draft, setDraft, busy, row, scheduleSave, decisions, pointsDraft, setPointsDraft }`。
     * @returns 节点数组（直接展开进 `tabBody("taskTier", ...)`）。
     */
    function renderTaskTierTab(props) {
      const { view, draft, setDraft, busy, row, scheduleSave, decisions, pointsDraft, setPointsDraft } = props;
      // 当前显示哪一档由页面状态驱动（DEC-142）；值不合法时回退第一档。
      const activeTier = TASK_TIER_ROWS.some((tier) => tier.id === props.activeTier)
        ? props.activeTier
        : TASK_TIER_ROWS[0].id;
      const selectActiveTier = typeof props.setActiveTier === "function" ? props.setActiveTier : () => {};
      // toggle 由组件传进来（分片 40 的代码在组件闭包外，不能直接引用里面的 toggle）。
      const toggleControl = typeof props.toggle === "function" ? props.toggle : undefined;
      // 探测 / 回流（DEC-128）：两者都是用户显式触发的网络/写入动作，props 里
      // 没提供时（老宿主、渲染测试）整块按钮不出现，而不是渲染一个点了没反应的控件。
      const runEffortAction = typeof props.runEffortAction === "function" ? props.runEffortAction : undefined;
      // 额度耗尽冷却（DEC-129）：服务端下发仍在 24 小时窗口内的路由；
      // 解除是用户显式动作，props 没提供时整块不出现。
      const cooldownList = Array.isArray(view.modelCooldown) ? view.modelCooldown : [];
      const cooldownRoutes = new Set(cooldownList.map((item) => item?.route).filter((route) => typeof route === "string"));
      const cooldownRemaining = new Map(
        cooldownList
          .filter((item) => typeof item?.route === "string")
          .map((item) => [item.route, Number(item.remainingMs)]),
      );
      const clearCooldown = typeof props.clearCooldown === "function" ? props.clearCooldown : undefined;

      const point = Array.isArray(decisions?.points)
        ? decisions.points.find((item) => item.id === "taskTier")
        : undefined;
      const modes = Array.isArray(decisions?.modes) ? decisions.modes : ["off", "observe", "enforce"];
      const mode = Object.hasOwn(pointsDraft ?? {}, "taskTier") ? pointsDraft.taskTier : point?.mode ?? "off";
      const dim = point === undefined || point.available !== true || point.mounted === false;

      const modeRow = row(
        "参与方式",
        serverText(point, "summary") ||
          "为关键/攻坚、常规、工具三档任务各配一个模型组；决策模型判定当前任务类别并在该档模型组里选一条路由，把当前会话切到那条模型。思考强度按档固定（关键取最高、常规取默认、工具优先 off / low）。",
        dim
          ? h("span", { style: S.badge }, point === undefined ? "决策点清单未加载" : "宿主缺服务")
          : segmentedControl({
              items: modes.map((item) => ({
                key: item,
                label: item === "off" ? "关闭" : item === "observe" ? "观察" : "生效",
                active: mode === item,
                disabled: busy !== "",
                onClick: () => {
                  const next = { ...(pointsDraft ?? {}), taskTier: item };
                  setPointsDraft(next);
                  // 决策点模式是离散控件：点一下就落盘（走 /decisions）。
                  scheduleSave({ pointsDraft: next }, true);
                },
              })),
            }),
        "pointTaskTier",
        point?.gate === undefined || point?.gate === null
          ? null
          : t("触发闸：{gate}", { gate: serverText(point, "gate") }),
      );

      const timingValue = draft.taskTierTiming ?? view.taskTierTiming ?? "turn";
      const timingOptions =
        Array.isArray(view.taskTierTimings) && view.taskTierTimings.length > 0
          ? view.taskTierTimings
          : ["turn", "step", "turn-tool"];
      const timingRow = row(
        "判定时机",
        TASK_TIER_TIMING_HINTS[timingValue] ?? TASK_TIER_TIMING_HINTS.turn,
        segmentedControl({
          items: timingOptions.map((value) => ({
            key: value,
            label: TASK_TIER_TIMING_LABELS[value] ?? value,
            active: timingValue === value,
            disabled: busy !== "",
            onClick: () => {
              const next = { ...draft, taskTierTiming: value };
              setDraft(next);
              scheduleSave({ draft: next }, true);
            },
          })),
        }),
        "taskTierTiming",
      );

      // 置信门槛：决策模型给出的置信度低于它时保持当前模型不切换（DEC-126）。
      // 允许用户自己调，但有效门槛还会按候选数校准（至少 1.5 / 候选数），
      // 实际以服务端 taskTierInfo 为准，这里只给出可编辑的配置值。
      const confidenceFloorValue =
        typeof draft.taskTierConfidenceFloor === "number" && Number.isFinite(draft.taskTierConfidenceFloor)
          ? draft.taskTierConfidenceFloor
          : typeof view.taskTierConfidenceFloor === "number" && Number.isFinite(view.taskTierConfidenceFloor)
            ? view.taskTierConfidenceFloor
            : 0.35;
      const confidenceRow = row(
        "切换置信门槛",
        "决策模型对「该切到哪一档哪条路由」给出的置信度低于此值时，保持当前模型不切换，避免一次没把握的猜测把会话切走。默认 0.35；候选很多时实际门槛还会按候选数自动抬高（至少 1.5 ÷ 候选数）。",
        h("input", {
          type: "number",
          min: 0,
          max: 1,
          step: 0.05,
          value: String(confidenceFloorValue),
          disabled: busy !== "",
          style: { ...S.input, minWidth: "90px", flex: "none" },
          onChange: (event) => {
            const parsed = Number(event.target.value);
            if (!Number.isFinite(parsed)) return;
            const clamped = Math.min(1, Math.max(0, parsed));
            const next = { ...draft, taskTierConfidenceFloor: clamped };
            setDraft(next);
            scheduleSave({ draft: next }, true);
          },
        }),
        "taskTierConfidenceFloor",
      );

      // 「工具结果后可降档」平时只有一个短标签，用户不容易猜到它到底是什么。
      // 选中它时在时机行下方给一段完整解释（DEC-126）。
      const timingNote =
        timingValue === "turn-tool"
          ? h(
              "div",
              { key: "task-tier-timing-explain", "data-timing-explain": "turn-tool", style: { ...S.pointHint, marginTop: "4px" } },
              t(
                "什么是「工具结果后可降档」：每轮开头照常先判一次；之后每跑完一条工具、拿到工具结果时再看一眼这次进展。如果发现接下来的活更机械、更不需要思考，才允许把模型降到更低档（例如从常规任务降到工具任务）；反过来不能升到更高档（工具任务不能升到关键/攻坚）。不是工具结果的步骤（比如你刚发来一条新消息）不会重判。",
              ),
            )
          : null;



      // ---- 模型组：宿主模型目录的点选列表（DEC-122，取代 DEC-120 的 checkbox）----
      //
      // 用户要求「不要 checkbox，改成点模型名、用高亮/暗淡文字色表示是否选中」。
      // 目录来自 /status 下发的 modelCatalog（服务端读宿主 llm 服务的
      // listProviders × listModels × resolveModelInfo）。三档各自独立点选：一个
      // 模型可以同时属于多档（例如常规档与攻坚档共用同一批路由、只是思考强度不同）。
      const catalog = view.modelCatalog ?? { available: false, providers: [], models: [], effortOrder: [] };
      const catalogModels = Array.isArray(catalog.models) ? catalog.models : [];

      /** 按 provider 分组目录模型，保持服务端返回顺序。 */
      const modelsByProvider = [];
      for (const item of catalogModels) {
        let group = modelsByProvider.find((entry) => entry.provider === item.provider);
        if (group === undefined) {
          const providerName =
            (catalog.providers ?? []).find((entry) => entry.id === item.provider)?.name ?? item.provider;
          group = { provider: item.provider, name: providerName, models: [] };
          modelsByProvider.push(group);
        }
        group.models.push(item);
      }
      const catalogRoutes = new Set(catalogModels.map((item) => item.route));

      /** 某档已选中但目录里已不存在的路由（例如宿主下线了该模型）：照样列出来，让用户能取消。 */
      const missingRoutesOf = (tier, current) => {
        const invalid = Array.isArray(view.taskTierInfo?.invalidRoutes?.[tier.id])
          ? view.taskTierInfo.invalidRoutes[tier.id]
          : [];
        const missing = [];
        for (const route of current) {
          if (catalogRoutes.has(route)) continue;
          const entry = invalid.find((item) => item.route === route);
          missing.push({ route, reason: entry?.reason });
        }
        return missing;
      };

      const toggleRoute = (tier, route) => {
        const current = Array.isArray(draft[tier.modelsKey]) ? draft[tier.modelsKey] : [];
        const next = current.includes(route)
          ? current.filter((item) => item !== route)
          : [...current, route];
        const fresh = { ...draft, [tier.modelsKey]: next };
        setDraft(fresh);
        // 点选模型名是离散控件：点一下就切换选中并落盘。
        scheduleSave({ draft: fresh }, true);
      };

      /** 某档的模型组勾选列表。 */
      const modelsChecklist = (tier) => {
        const current = Array.isArray(draft[tier.modelsKey]) ? draft[tier.modelsKey] : [];
        const listId = `de-task-tier-models-${tier.id}`;
        const missing = missingRoutesOf(tier, current);
        // 每档实际会用的思考强度由服务端 effortPlan 下发（DEC-121）；解析结果
        // 直接内联在已选模型里显示（DEC-124），未选中的模型不显示。
        const plan = view.taskTierInfo?.effortPlan?.[tier.id];
        const resolvedEffort = new Map(
          (Array.isArray(plan?.routes) ? plan.routes : [])
            .filter((entry) => typeof entry?.route === "string")
            .map((entry) => [entry.route, typeof entry.effort === "string" && entry.effort.length > 0 ? entry.effort : null]),
        );
        // 「跟随默认」的两种含义（DEC-128）：宿主声明了 defaultEffort 时请求其实
        // 会带上它；完全没声明才是「什么都不发」。界面必须能区分，否则用户会
        // 以为「跟随默认 = 不带强度」，而实际发的是宿主选的那一档。
        const resolvedDefault = new Map(
          (Array.isArray(plan?.routes) ? plan.routes : [])
            .filter((entry) => typeof entry?.route === "string")
            .map((entry) => [entry.route, typeof entry.defaultEffort === "string" && entry.defaultEffort.length > 0 ? entry.defaultEffort : null]),
        );
        // 已在模型选择器中被隐藏的模型（DEC-126）：列出来但不可新选；已选的保留并提示会被跳过。
        const selectedHidden = current.filter((route) => catalogModels.some((item) => item.route === route && item.hidden === true));
        if (catalogModels.length === 0) {
          return h(
            "div",
            { className: "de-task-tier__empty" },
            catalog.error !== undefined && catalog.error !== null && catalog.error !== ""
              ? catalog.error
              : catalog.available === true
                ? "宿主没有登记任何可用模型，模型组只能为空。"
                : "宿主没有可用的模型目录服务，无法列出可选模型。",
          );
        }
        const providerGroups = modelsByProvider.map((group) =>
          h(
            "div",
            { role: "group", "aria-label": group.name, key: `task-tier-models-${group.provider}`, className: "de-task-tier__provider" },
            h("div", { className: "de-task-tier__provider-name" }, group.name),
            ...group.models.map((item) => {
              const selected = current.includes(item.route);
              const hidden = item.hidden === true;
              // 额度耗尽冷却（DEC-129）：冷却中的路由仍列出来（用户要能看见
              // 自己选过的模型为什么没生效），但不可**新选**；已选的保留并可
              // 点它取消，与隐藏模型同一套交互。
              const cooling = cooldownRoutes.has(item.route);
              const effortStatus = typeof item.effortStatus === "string" ? item.effortStatus : undefined;
              return h(
                "button",
                {
                  type: "button",
                  className: "de-task-tier__model",
                  key: `task-tier-model-${item.route}`,
                  "data-route": item.route,
                  "data-hidden": hidden ? "true" : undefined,
                  "data-cooling": cooling ? "true" : undefined,
                  "aria-pressed": selected,
                  "aria-label": item.label ?? item.route,
                  title: item.label ?? item.route,
                  // 隐藏 / 冷却且未选的模型不可选（选了会被自动跳过）；已选的仍可点它取消。
                  disabled: busy !== "" || ((hidden || cooling) && !selected),
                  onClick: () => toggleRoute(tier, item.route),
                },
                h("span", { className: "de-task-tier__model-name" }, item.name ?? item.model),
                item.name !== undefined && item.name !== item.id
                  ? h("span", { className: "de-task-tier__model-id" }, item.id)
                  : null,
                selected && hidden
                  ? h("span", { className: "de-task-tier__tag de-pill de-pill--neutral", "data-tone": "neutral", title: t("已在模型选择器中被隐藏") }, "hidden")
                  : null,
                selected && cooling
                  ? h(
                      "span",
                      {
                        key: "task-tier-model-cooling",
                        "data-cooling-badge": "true",
                        "data-tone": "warn",
                        className: "de-task-tier__tag de-pill de-pill--warn",
                        title: t("{label} · 约 {remaining} 后恢复", {
                          label: t("额度耗尽"),
                          remaining: formatCooldownRemaining(t, cooldownRemaining.get(item.route)),
                        }),
                      },
                      t(COOLDOWN_BADGE_TEXT),
                    )
                  : null,
                selected && resolvedEffort.has(item.route)
                  ? h(
                      "span",
                      { key: "task-tier-model-effort", className: "de-task-tier__model-effort" },
                      // 思考强度走短胶囊（DEC-138/139）：显式档位只写 id 本身；
                      // 跟随默认写 default（宿主声明了具体档位则写 default: <id>）。
                      // 「effort: …」「跟随默认（…）」这些完整原句放 title。
                      resolvedEffort.get(item.route) !== null
                        ? effortPill(
                            h,
                            resolvedEffort.get(item.route),
                            resolvedEffort.get(item.route),
                            t("effort: {effort}", { effort: resolvedEffort.get(item.route) }),
                          )
                        : effortPill(
                            h,
                            null,
                            resolvedDefault.get(item.route) !== null
                              ? `default: ${resolvedDefault.get(item.route)}`
                              : "default",
                            resolvedDefault.get(item.route) !== null
                              ? t("跟随默认（宿主声明 {effort}）", { effort: resolvedDefault.get(item.route) })
                              : t("跟随默认（未声明）"),
                          ),
                    )
                  : null,
                // 强度词汇表状态（DEC-128）：只在「宿主没公布强度」时有信息量。
                // 已公布的路由不重复标一遍，避免每个模型都挂一条噪音。
                // 所有行内胶囊只给本组已选中的模型（DEC-140）：未选中的模型一个
                // tag 都不挂（哪怕它在别的档位组里被选中）。
                selected && effortStatus !== undefined && effortStatus !== "published"
                  ? (() => {
                      // 状态一律走带色调的胶囊（DEC-138）：色调名交 CSS，颜色不写在行内。
                      const tone = EFFORT_STATUS_TONES[effortStatus] ?? "neutral";
                      return h(
                        "span",
                        {
                          key: "task-tier-model-effort-status",
                          "data-effort-status": effortStatus,
                          "data-tone": tone,
                          className: `de-task-tier__tag de-pill de-pill--${tone}`,
                          title: t(EFFORT_STATUS_DETAILS[effortStatus] ?? effortStatus),
                        },
                        t(EFFORT_STATUS_LABELS[effortStatus] ?? effortStatus),
                      );
                    })()
                  : null,
                // 探测 / 回流（DEC-128）：只对「能补的」路由给按钮。
                // 按钮放在 button 内部会有嵌套交互元素的问题，所以这里只画标记，
                // 真正的按钮在模型行下方的独立区块里。
                selected && effortStatus === "pending" && item.declarable === true
                  ? h("span", { key: "task-tier-model-declarable", "data-declarable": "true", "data-tone": "info", title: t("可写入声明层"), className: "de-task-tier__tag de-pill de-pill--info" }, "declarable")
                  : null,
              );
            }),
          ),
        );
        return h(
          "div",
          { id: listId, className: "de-task-tier__models" },
          ...providerGroups,
          missing.length > 0
            ? h(
                "div",
                { key: "task-tier-missing", className: "de-task-tier__warning" },
                t("以下路由不在当前模型目录中，已保留你原来的选择：{routes}", {
                  routes: missing.map((item) => item.route).join(", "),
                }),
              )
            : null,
          selectedHidden.length > 0
            ? h(
                "div",
                { key: "task-tier-hidden-selected", className: "de-task-tier__warning" },
                t(
                  "已选的隐藏模型会被跳过、不会自动切到它：{routes}。如仍需使用，请在模型选择器里取消隐藏。",
                  { routes: selectedHidden.join(", ") },
                ),
              )
            : null,
          h(
            "div",
            { className: "de-task-tier__count" },
            t("已选 {count} 个模型", { count: current.length }),
          ),
          renderEffortActions({ current, catalogModels, busy, h, t, S, runEffortAction }),
        );
      };

      // 子代理模型复用任务档位（DEC-137）：默认关。开启后派生 subagent 时
      // 候选优先来自这三档模型组（受宿主授权上限约束），思考强度按档固定推导。
      const useTaskTiersRow = typeof toggleControl === "function"
        ? row(
            "子代理模型复用任务档位",
            "开启后派生 subagent 时，优先用这里的任务档位模型组选模型和思考强度（关键=最高、常规=跟随默认、工具=off/low）；只使用宿主已授权给子代理的路由，档位都不可用时退回原来的子代理候选。仅在「子代理模型」决策点处于生效模式时改路由。",
            toggleControl(draft.spawnModelUseTaskTiers === true, () => {
              const next = { ...draft, spawnModelUseTaskTiers: draft.spawnModelUseTaskTiers !== true };
              setDraft(next);
              scheduleSave({ draft: next }, true);
            }),
            "spawnModelUseTaskTiers",
          )
        : null;

      // 设置区块：参与方式 / 判定时机 / 置信门槛先讲清楚「怎么判」。
      const settingsBlock = h(
        "div",
        { className: "de-task-tier__settings", "data-tier-settings": "true" },
        h("div", { className: "de-task-tier__settings-title" }, t("判定设置")),
        modeRow,
        timingRow,
        timingNote,
        confidenceRow,
        useTaskTiersRow,
      );

      // 三档收进同一个 segmented control：只显示当前档页面，不再三列平铺（DEC-142）。
      const tierSegmentedControl = taskTierSegmentedControl({
        tiers: TASK_TIER_ROWS,
        activeTier,
        h,
        t,
        segmentedControl,
        onSelect: selectActiveTier,
      });

      // 三档模型页面：每页有统一头部（标题 + 强度策略徽标）与说明。
      const tierCards = TASK_TIER_ROWS.map((tier) =>
        h(
          "div",
          { ...taskTierPanelProps(tier, activeTier), key: `tier-${tier.id}` },
          h(
            "div",
            { className: "de-task-tier__card-head", "data-tier-card-head": "true" },
            h("div", { className: "de-task-tier__card-title" }, t("{title} · 模型组", { title: tier.title })),
            h("span", { className: "de-task-tier__effort-badge de-pill de-pill--effort", "data-effort": tier.effortTone }, t(tier.effortLabel)),
          ),
          h("p", { className: "de-task-tier__card-hint" }, t(tier.modelsHint)),
          renderInvalidRoutes(view, tier.id, h, t),
          modelsChecklist(tier),
        ),
      );

      return [
        settingsBlock,
        tierSegmentedControl,
        h("div", { className: "de-task-tier__pages" }, ...tierCards),
        // 冷却是跨档的全局状态，只渲染一块，避免三张卡片里重复三遍同一组按钮。
        renderCooldownActions({ cooldown: cooldownList, busy, h, t, S, clearCooldown }),
        h(
          "div",
          { key: "task-tier-footnote", className: "de-task-tier__footnote" },
          "决策模型只在已配置且当前可用的路由中选择；三档模型组都为空时本功能完全不参与。观察模式只记录判断，不切换模型。",
        ),
      ];
    }
    /* ============================================================
     * 自定义 provider（无限多条）
     *
     * 以前只有「一个 custom」：地址、端点风格、请求头、变量名、模型各占
     * 一个 `config.yml` 顶层字段。现在改成一份列表（服务端存在
     * `customProviders` 这个 JSON 字符串里），界面这一侧要负责增删改。
     *
     * 这一节只放**纯函数与节点构造**，不持有 state、不发请求：
     *   - 纯函数（id 推导、条目投影、CRUD）可以直接被测试断言；
     *   - 节点构造接收「当前条目 + 改动回调」，由调用方接进自动保存链路。
     *
     * 为什么单独一个分片而不是塞进 34：那个文件已经接近 500 行预算，而
     * 「列表编辑」与「单条表单」是两件事，混在一起之后两边都难定位。
     * ============================================================ */

    /** 自定义条目的 id 规则，与服务端 `lib/custom-providers.js` 一致。 */
    const CUSTOM_ID_RE = /^[a-z0-9][a-z0-9-]*$/;

    /**
     * 为新条目挑一个空 id。
     *
     * 优先 `custom`（与历史名字一致，老用户看到的还是它），被占用则
     * `custom-2` / `custom-3`……只避让**真正被占用**的 id：用户把第一条改名
     * 后，`custom` 应当又能用。
     *
     * 与 `lib/custom-providers.js` 的同名逻辑是同一套规则的两份实现——
     * 前者跑在服务端（保存时兜底），这里跑在界面上（点「＋」的那一刻就要
     * 给出 id，不能等服务端回话）。两份都保留是因为服务端不能信前端，
     * 而前端不能为了一个按钮多打一次网络。
     *
     * @param taken - 已占用的 id（内置预设 + 现有条目）。
     * @returns 可用的 id。
     */
    function nextCustomId(taken) {
      const used = new Set(Array.isArray(taken) ? taken : []);
      if (!used.has("custom")) return "custom";
      for (let index = 2; index < 1000; index += 1) {
        const candidate = `custom-${index}`;
        if (!used.has(candidate)) return candidate;
      }
      return `custom-${Date.now()}`;
    }

    /**
     * 新建一条空白条目。
     *
     * `baseUrl` 刻意留空而不是填一个示例地址：示例地址最容易被当成默认值
     * 存下去，然后请求打到一个不存在的域名。空地址会被本地校验拦下并显示
     * 红字，用户知道「这一格必须填」。
     *
     * @param id - 已算好的 id。
     * @returns 新条目。
     */
    function newCustomEntry(id) {
      return {
        id,
        // 名称初始值 = **待用 id**，不是同一个常量。
        //
        // 早先这里写死 `t("自定义")`：连加三条就是三个一模一样的「自定义」
        // 按钮，用户点开哪一条只能靠猜——而它们的地址与密钥各不相同。
        // id 天然唯一（custom / custom-2 / …），拿它当初始名让每条一出生就
        // 可指认；用户随后改成「公司网关」这类真实名字即可（名称只是一个
        // 展示标签，缺省时服务端也回落 id）。
        label: id,
        baseUrl: "",
        endpointStyle: "auto",
        headers: "",
        apiKeyEnv: "",
        model: "",
      };
    }

    /**
     * 条目的**规范化投影**——只保留会落盘的字段，且顺序固定。
     *
     * 两个用途，都是「比较」：
     *   1. `patchDiffersFromServer` 判断「这次改动要不要发请求」。直接比
     *      原始对象会因为服务端回显多带了 `valid` / `error` / `keyConfigured`
     *      这些运行时字段而永远不相等——于是每次渲染都判定「有改动」，
     *      自动保存变成无限循环。
     *   2. 生成提交给服务端的 JSON。投影保证了「界面上没碰过的字段」
     *      不会因为对象形状差异被写成一个意料之外的值。
     *
     * @param entry - 一条自定义条目。
     * @returns 只含落盘字段的新对象。
     */
    function customEntryProjection(entry) {
      return {
        id: (entry?.id ?? "").trim(),
        label: (entry?.label ?? "").trim(),
        baseUrl: (entry?.baseUrl ?? "").trim(),
        endpointStyle: entry?.endpointStyle ?? "auto",
        headers: (entry?.headers ?? "").trim(),
        apiKeyEnv: (entry?.apiKeyEnv ?? "").trim(),
        model: (entry?.model ?? "").trim(),
      };
    }

    /**
     * 整份列表的规范化投影 + 序列化成提交用的 JSON 字符串。
     *
     * 排序**不重排**：列表顺序就是界面顺序，重排会让用户看到自己的条目
     * 莫名换位。只做逐条的字段投影。
     *
     * @param list - 条目数组。
     * @returns JSON 字符串。
     */
    function serializeCustomList(list) {
      return JSON.stringify((Array.isArray(list) ? list : []).map(customEntryProjection));
    }

    /**
     * 由 `/status` 回显派生自定义列表草稿。
     *
     * 与 `draftFromStatus` / `providerDraftFromStatus` 同一个理由：字段表
     * 只有一份，三处（首屏、refresh、保存成功）共用，漏一项就是「保存后
     * 重新打开看到的是旧值」。
     *
     * 服务端回显里带 `valid` / `error` / `keyConfigured` / `keyHint`，这些是
     * **算出来的**运行时结论，不进草稿（草稿要能原样提交回去）。
     *
     * @param view - `/status` 回显。
     * @returns 条目数组（不含运行时字段）。
     */
    function customDraftFromStatus(view) {
      const rows = Array.isArray(view?.customProviders) ? view.customProviders : [];
      return rows.map((row) => ({
        ...customEntryProjection(row),
        // 校验结论单独留在草稿里供渲染使用，但不参与投影/提交。
        valid: row?.valid !== false,
        error: typeof row?.error === "string" ? row.error : "",
      }));
    }

    /**
     * 单条地址的问题描述，空串表示可用。
     *
     * 规则与服务端 `validateBaseUrl` 一致（前端先判只是为了让用户在落盘
     * 之前就看到问题；服务端仍会独立校验，前端校验不可信）。
     *
     * @param rawUrl - 用户填写的地址。
     * @returns 可直接展示的原因；可用时为空串。
     */
    function customEntryUrlProblem(rawUrl) {
      const url = (rawUrl ?? "").trim();
      if (url.length === 0) return t("必填：请填写决策服务的 base URL");
      if (/\s/.test(url)) return t("不能包含空格或换行");
      if (!/^https?:\/\//i.test(url)) return t("必须以 http:// 或 https:// 开头");
      try {
        const parsed = new URL(url);
        if (parsed.search.length > 0) return t("不要带查询串（? 之后的部分）");
      } catch {
        return t("不是合法地址（示例：https://api.example.com/v1）");
      }
      return "";
    }

    /**
     * 在列表里替换一条（按 id 定位）。
     *
     * 按 id 而不是按下标：保存回来时服务端可能已重排（用户同时改了顺序），
     * 下标会指到另一条上——那正是「改 A 结果 B 变了」的来源。
     *
     * @param list - 当前列表。
     * @param id - 目标条目 id。
     * @param patch - 要并入的字段。
     * @returns 新数组。
     */
    function replaceCustomEntry(list, id, patch) {
      return (Array.isArray(list) ? list : []).map((entry) =>
        entry.id === id ? { ...entry, ...patch } : entry,
      );
    }

    /**
     * 从列表里删掉一条。
     *
     * @param list - 当前列表。
     * @param id - 目标条目 id。
     * @returns 新数组。
     */
    function removeCustomEntry(list, id) {
      return (Array.isArray(list) ? list : []).filter((entry) => entry.id !== id);
    }

    /**
     * 校验整份列表，返回第一处问题的原因（空串 = 全部可用）。
     *
     * 为什么在本地先判：服务端也会判，但每敲一个字就发一次注定 400 的请求
     * 只是噪音；本地判完可以把「整笔延后」和红字提示一起做掉。
     *
     * @param list - 条目数组。
     * @returns 可直接展示的原因；全部可用时为空串。
     */
    function customListProblem(list) {
      const rows = Array.isArray(list) ? list : [];
      const seen = new Set();
      for (const entry of rows) {
        const id = (entry?.id ?? "").trim();
        if (!CUSTOM_ID_RE.test(id)) {
          return id.length === 0
            ? t("有一条自定义 provider 缺少 id")
            : t("id 只能用小写字母、数字与连字符：{id}", { id });
        }
        if (seen.has(id)) return t("id 重复：{id}", { id });
        seen.add(id);
        const urlProblem = customEntryUrlProblem(entry?.baseUrl);
        if (urlProblem.length > 0) return t("{id}：{problem}", { id, problem: urlProblem });
      }
      return "";
    }

    /**
     * 自定义 provider 的编辑区（选中某条自定义条目时出现在连接分组下方）。
     *
     * **不持有任何 state**：当前条目与改动回调全部由调用方（34 分片）传入，
     * 这里只负责把「一条条目」渲染成一组行。这样它留在工厂作用域也能被
     * 组件使用——拆开的是渲染，不是数据流。
     *
     * @param props.entry - 当前选中的条目（草稿里的那份）。
     * @param props.entryError - 该条目此刻的校验问题（空串 = 无）。
     * @param props.keyConfigured - 该条目是否已配好密钥（服务端回显）。
     * @param props.keyHint - 密钥末四位提示。
     * @param props.keyInputValue - 密钥输入框的当前值。
     * @param props.onField - `(field, value)` 编辑某个字段（走防抖自动保存）。
     * @param props.onStyle - `(style)` 切端点风格（离散控件，选完即存）。
     * @param props.onKeyInput - `(value)` 密钥输入框的值变化（只进草稿，不落盘）。
     * @param props.onKeyCommit - 密钥失焦/回车：明确提交。
     * @param props.onDelete - 删除该条目。
     * @param props.busy - 是否有请求在飞（禁用控件）。
     * @param props.detectedModelOptions - 模型 datalist 的候选节点工厂。
     * @returns 编辑区的节点。
     */
    function renderCustomProviderEditor(props) {
      const entry = props.entry ?? {};
      const entryError = props.entryError ?? "";
      const busy = props.busy ?? "";
      // 重名提醒（服务端算好下发）：名称重复不阻止保存，但要让人知道
      // 「两个按钮长得一样」的原因，否则只会以为是界面 bug。
      const labelWarnings = Array.isArray(props.labelWarnings) ? props.labelWarnings : [];
      const keyConfigured = props.keyConfigured === true;
      const rows = [
        configRow(
          "名称",
          t("显示在服务提供方按钮上；可留空（用 id 显示）"),
          h("input", {
            type: "text",
            style: S.input,
            placeholder: entry.id,
            value: entry.label ?? "",
            onChange: (event) => props.onField?.("label", event.target.value),
            onBlur: () => props.onField?.("blur", ""),
          }),
          `custom-${entry.id}-label`,
        ),
        configRow(
          "Base URL（必填）",
          entryError.length > 0
            ? entryError
            : t("任意提供决策端点的服务；末尾斜杠会自动规范化，端点段不会重复"),
          h("input", {
            type: "text",
            style: {
              ...S.input,
              borderColor: entryError.length > 0 ? "rgba(248,113,113,.75)" : "rgba(128,128,128,.32)",
            },
            placeholder: "https://api.example.com/v1",
            value: entry.baseUrl ?? "",
            onChange: (event) => props.onField?.("baseUrl", event.target.value),
            onBlur: () => props.onField?.("blur", ""),
          }),
          `custom-${entry.id}-url`,
        ),
        configRow(
          "端点风格",
          t("路径后缀由服务商决定（实测 SiliconFlow 只通 /systemone）。这里是「首选」：若首选路径返回 404，插件会自动改用另一条再试一次"),
          h(
            "select",
            {
              style: { ...S.input, minWidth: "150px", flex: "none" },
              value: entry.endpointStyle ?? "auto",
              onChange: (event) => props.onStyle?.(event.target.value),
            },
            h("option", { value: "auto" }, "auto（先 /decisions）"),
            h("option", { value: "decisions" }, "decisions"),
            h("option", { value: "systemone" }, "systemone"),
          ),
          `custom-${entry.id}-style`,
        ),
        configRow(
          "附加请求头",
          t("可留空。格式 `名称: 值`，多项用分号分隔；authorization / content-type 由插件固定"),
          h("input", {
            type: "text",
            style: S.input,
            placeholder: "X-Tenant: team-a; X-Trace: dsh",
            value: entry.headers ?? "",
            onChange: (event) => props.onField?.("headers", event.target.value),
            onBlur: () => props.onField?.("blur", ""),
          }),
          `custom-${entry.id}-headers`,
        ),
        configRow(
          "密钥变量名",
          t("可留空。填了就从这个环境变量或 ~/.dsh/.credentials.yaml 的 refs 段取 key"),
          h("input", {
            type: "text",
            style: S.input,
            placeholder: "MY_DECISION_API_KEY",
            value: entry.apiKeyEnv ?? "",
            onChange: (event) => props.onField?.("apiKeyEnv", event.target.value),
            onBlur: () => props.onField?.("blur", ""),
          }),
          `custom-${entry.id}-env`,
        ),
        configRow(
          "模型",
          t("从自定义服务实时获取；可从列表选择，也可直接手填模型名；留空表示不发送 model 字段"),
          h(
            "div",
            { style: { display: "flex", gap: "6px", alignItems: "center", flex: 1, minWidth: 0 } },
            h("input", {
              type: "text",
              list: `de-model-options-custom-${entry.id}`,
              style: { ...S.input, minWidth: "220px" },
              placeholder: t("自动（不发送 model 字段）"),
              value: entry.model ?? "",
              onChange: (event) => props.onField?.("model", event.target.value),
              onBlur: () => props.onField?.("blur", ""),
            }),
            props.detectedModelOptions !== undefined && props.detectedModelOptions !== null
              ? h("datalist", { id: `de-model-options-custom-${entry.id}` }, ...props.detectedModelOptions())
              : null,
          ),
          `custom-${entry.id}-model`,
        ),
        configRow(
          "API Key"
            + (keyConfigured ? t("（已配置 {hint}）", { hint: props.keyHint ?? "" }) : t("（未配置）")),
          t("留空则不修改；粘贴新 key 后失焦或回车即保存"),
          h("input", {
            type: "password",
            style: S.input,
            placeholder: keyConfigured ? "sk-…（留空不改）" : "sk-…",
            value: props.keyInputValue ?? "",
            onChange: (event) => props.onKeyInput?.(event.target.value),
            onBlur: () => props.onKeyCommit?.(),
            onKeyDown: (event) => {
              if (event.key !== "Enter") return;
              props.onKeyCommit?.();
            },
          }),
          `custom-${entry.id}-key`,
        ),
        configRow(
          t("删除该 provider"),
          t("从列表移除这一条；若它正是当前选中的 provider，选中项回落到第一个内置预设"),
          h(
            "button",
            {
              type: "button",
              disabled: busy !== "",
              onClick: () => props.onDelete?.(),
              style: { ...S.saveBtn, flexShrink: 0, padding: "6px 10px" },
            },
            t("删除该 provider"),
          ),
          `custom-${entry.id}-delete`,
        ),
      ];
      return h(
        "div",
        { key: "custom-providers-editor" },
        h("div", { style: S.sectionTitle }, t("自定义 provider")),
        labelWarnings.length > 0
          ? h(
              "div",
              {
                key: "label-warnings",
                role: "status",
                style: { ...S.pointHint, color: "#fbbf24", fontSize: "12px", opacity: 1, marginBottom: "6px" },
              },
              // 分隔符用 ASCII 逗号：中文全角标点会被词表覆盖测试当成
              // 「一句待翻译的文案」，而那只是拼接字符、不是句子。
              t("名称重复：{names}。名称只用于辨认，不影响保存；改成不同的名字更好区分", {
                names: labelWarnings.join(", "),
              }),
            )
          : null,
        ...rows,
      );
    }
    const inject = ["slots", "locale"];

    /**
     * 设置页的 id：设置导航、导航图标、插件详情页认领，三处共用这一个 key。
     *
     * 取包名的短名（去掉 `dsh-` 前缀），与设置里其他第三方项一致
     *（`notify-sounds` / `file-finder` / `oauth-mcp` 都是这么起的）。
     */
    const SECTION_ID = "decision-engine";

    /**
     * 设置导航里的位置（升序）。
     *
     * 宿主内置项占 0（通用）/ 5（提示音）/ 10（模型）/ 15（插件）/
     * 18（文件查找）/ 20（Agent 预设）/ 90（OAuth）。19 落在「文件查找」与
     * 「Agent 预设」之间：它和这两项一样是「一页功能开关」，挨着同类比挤在
     * 列表末尾更好找。
     */
    const SECTION_ORDER = 19;

    /**
     * 入口注册：**DSH 设置里的一节**，不进 Sidebar。
     *
     * 槽位是 `settings.section`（id = SECTION_ID）。这一格正是设置面板左侧
     * 导航里的一项，也是插件详情页渲染本插件配置的来源。
     *
     * 为什么不注册 `sidebar.panellist` + `main`：
     * `sidebar.panellist` 的点击会 `selectPanel(id)`，而 layout 的
     * `retainMainPanels` 只在 `main` slot 的 key 已存在时才保留该 id
     *（layout.js: `if (activePanelId !== null && !panelIds.includes(activePanelId)) activePanelId = null`）。
     * 两个 slot 是异步注册的，等 `main` 就位时 activePanelId 已被重置为 null，
     * 于是点 Sidebar 得到一张空白页——这正是要修掉的第二个问题。
     *
     * **刻意不注册 `plugins.bundle.config`**：那个槽位只把配置页挂在插件详情页，
     * 用户得先在插件列表里翻到本插件、点进详情才看得见，而设置是所有人都会去
     * 翻的地方。搬到 `settings.section` 之后，宿主的插件页**照样**会渲染这一节
     *（见下面第 2 步的说明），两处入口变成一次注册。
     *
     * **刻意不注册 `plugins.row.config`**：该槽位会让「包含的组件」列表里的
     * 本插件行变成可点击的「配置」入口，并打开一个独立的行详情页。但本插件是
     * 单一组合包，包详情页本身已经列出了全部组件，再给这一行一个配置入口属于
     * 重复入口，且会让用户误以为它是可单独配置的子组件。因此行标题保持纯文本。
     *
     * 同理不注册 `plugins.item`：那是官方内置插件在「内置插件配置」分组里的
     * 位置，本插件不属于官方内置插件。
     */

    /**
     * 设置导航里「决策引擎」这一项的图标（`settings.section.icon`）。
     *
     * 与 `icon.svg` 同一套几何：一条入口线分叉成三个出口——正是本插件的用途
     *（一个判断，分出放行 / 询问 / 拦截三条路）。16 单位的画布、1.3px 描边，
     * 与宿主自带的导航图标同尺寸同线重，排在一列里不会一大一小。
     *
     * 颜色只写 `currentColor`：选中态、悬浮态、深浅主题全由宿主的导航样式驱动，
     * 这里写死任何一种颜色都会在另一套主题下变脏。
     *
     * @param props - 宿主给的边长（像素）；默认 16。
     * @returns 图标元素。
     */
    function DecisionEngineNavIcon(props) {
      const size = props !== null && props !== undefined && Number(props.size) > 0 ? Number(props.size) : 16;
      return h(
        "svg",
        {
          width: size,
          height: size,
          viewBox: "0 0 16 16",
          fill: "none",
          stroke: "currentColor",
          strokeWidth: 1.3,
          strokeLinecap: "round",
          "aria-hidden": "true",
        },
        // 入口线 → 分叉点
        h("path", { key: "in", d: "M1.5 8h4.2" }),
        // 三条出口：上 / 直 / 下
        h("path", { key: "up", d: "M5.7 8 10.6 4.1" }),
        h("path", { key: "mid", d: "M5.7 8h6.8" }),
        h("path", { key: "down", d: "M5.7 8 10.6 11.9" }),
        // 分叉点用实心圆：描边圆在 16px 下会糊成一个点
        h("circle", { key: "node", cx: 5.7, cy: 8, r: 1.5, fill: "currentColor", stroke: "none" }),
        h("circle", { key: "up-dot", cx: 12.1, cy: 3, r: 1.1, fill: "currentColor", stroke: "none" }),
        h("circle", { key: "mid-dot", cx: 13.6, cy: 8, r: 1.1, fill: "currentColor", stroke: "none" }),
        h("circle", { key: "down-dot", cx: 12.1, cy: 13, r: 1.1, fill: "currentColor", stroke: "none" }),
      );
    }

    function apply(ctx) {
      const log = (...args) => { try { console.log("[dsh-decision-engine]", ...args); } catch { /* 忽略 */ } };
      log("apply() called");

      /**
       * 完全照搬 `dsh-rewind-plugin`（一个在这台机器上确认可用的插件）的写法：
       *
       *   ctx.effect(function* () {
       *     yield ctx.locale.register(NS, { zh, en });
       *     yield slots.inject("plugins.bundle.config", () => slots.register({...}, Card));
       *   });
       *
       * 三个要点，缺一不可：
       *
       * 1. `ctx.effect` 接收的是 **generator 函数**，不是普通函数。generator 里
       *    `yield` 出去的值由 cordis 作为 disposer 管理——`yield slots.inject(...)`
       *    才是正确的挂载方式。我之前写成普通函数 + 直接调 `inject`，回调
       *    从未被触发（Console 里只有 `apply() called`，没有 `registered`）。
       *
       * 2. `locale.register` 也要 `yield`，且必须在注册槽位之前——`locale: NS`
       *    声明的命名空间需要有字典，否则部分渲染路径拿不到文案。
       *
       * 3. 槽位是 `plugins.bundle.config`，key = 包名。这正是你截图里
       *    dsh-rewind-plugin 那个「快照备份 / 自动清理 / 保存」配置区的槽位，
       *    它渲染在「包含的组件」**上方**。
       */
      ctx.effect(
        function* decisionEngineLifecycle() {
          // 0) 界面语言先对齐宿主，再挂槽位。
          //
          // 顺序很重要：槽位注册后面板可能立刻渲染，语言晚一步就是一帧中文
          // 闪过后变英文。宿主读不到时回落到浏览器语言——至少与用户系统一致。
          setLang(readHostLang(ctx) ?? browserLang(), true);
          // 订阅是 disposer：effect 结束时撤销，插件重载不会留旧订阅。
          yield watchHostLang(ctx);

          // 1) 先注册字典（yield 使其可被回收）
          try {
            yield ctx.locale.register(NS, {
              zh: { title: "Decision Engine" },
              en: { title: "Decision Engine" },
            });
            log("locale registered");
          } catch (error) {
            log("locale.register failed:", error?.message ?? String(error));
          }

          // 2) 主入口：DSH 设置里的「决策引擎」一节（`settings.section`）。
          //
          // 一个注册、两处可见：宿主把这一节同时渲染在**设置面板**的导航里和
          // **插件详情页**上——`bundleSections`（ui-plugin-manager）的规则是
          //「本包既没有 plugins.bundle.config、也没有 plugins.row.config 时，
          // 包详情页用 settings.section.view 渲染本包注册的那一节」。因此搬到
          // 设置里不会丢掉插件页的入口，反而消除了「同一张配置页注册两遍、
          // 改一处另一处看着没变」的隐患。
          try {
            yield ctx.slots.inject("settings.section", () => {
              log("inject fired for settings.section");
              return ctx.slots.register(
                {
                  name: "settings.section",
                  id: SECTION_ID,
                  order: SECTION_ORDER,
                  // label 用 thunk：宿主每次投影都重新读它，语言切换后不必
                  // 重新注册就能显示新语言的导航名。
                  label: () => t("决策引擎"),
                  locale: NS,
                },
                DecisionEnginePage,
              );
            });
            log("settings.section mounted, id =", SECTION_ID);
          } catch (error) {
            log("settings.section mount failed:", error?.message ?? String(error));
          }

          // 2b) 导航图标：**必须与 section 同 id**。
          //
          // 不注册的话，设置导航里这一项画成默认齿轮，和「通用」等项长得一样，
          // 用户在一列齿轮里找不到本插件（`settings.section.icon` 的契约是：
          // id 与目标 section 不一致的图标永不渲染）。
          try {
            yield ctx.slots.inject("settings.section.icon", () => ctx.slots.register(
              { name: "settings.section.icon", id: SECTION_ID, locale: NS },
              DecisionEngineNavIcon,
            ));
          } catch (error) {
            // 图标是可选的装饰：注册不上不该影响配置页本身。
            log("settings.section.icon mount failed:", error?.message ?? String(error));
          }

          // 3) 「决策历史」标签页（会话里的第三个 view，与「对话」「轨迹」并排）。
          //
          // 为什么**条件挂载**而不是无条件注册：配置页有一个「决策历史」
          // 开关，用户关掉之后这个标签页就该消失（而不是挂着一个空页）。
          // `conversation.view` 是 list 槽位，注册与注销都是运行时操作，因此
          // 可以按开关的当前值挂载 / 卸载。
          //
          // 为什么用 reconcile 而不是「一次判断」：开关改在**另一个页面**
          // （插件详情页）里，本页不会因此重挂载；而本页的 reconcile 会在
          // 页面重新聚焦时重新读一次 /status，于是开关的改动最终会生效。
          //
          // 为什么不轮询得更勤：60 秒一次足够——这个页面看的是「刚才发生了
          // 什么」，不是秒级监控；而每次 reconcile 都要发一次 /status。
          const VIEW_ID = "decisions";
          // order 15：排在 chat(0)、trajectory(10) 之后，retrace(20)、
          // git-panel(30) 之前——即「紧跟内置的两个 tab」。
          const VIEW_ORDER = 15;
          /** 当前挂载的注销函数；null = 没挂。 */
          let disposeView = null;

          const mountView = () => {
            if (disposeView !== null) return;
            try {
              disposeView = ctx.slots.inject("conversation.view", () => {
                const off = ctx.slots.register(
                  {
                    name: "conversation.view",
                    id: VIEW_ID,
                    order: VIEW_ORDER,
                    locale: NS,
                    // label 用 thunk：宿主每次投影都重新读它，语言切换后
                    // 不必重新注册就能显示新语言的标签名。
                    label: () => t("决策"),
                  },
                  DecisionsView,
                );
                log("conversation.view mounted");
                return off;
              });
              if (typeof disposeView !== "function") disposeView = null;
            } catch (error) {
              log("conversation.view mount failed:", error?.message ?? String(error));
              disposeView = null;
            }
          };

          const unmountView = () => {
            if (disposeView === null) return;
            try {
              disposeView();
            } catch (error) {
              log("conversation.view unmount failed:", error?.message ?? String(error));
            }
            disposeView = null;
          };

          /**
           * 按当前开关值决定挂载还是卸载。
           *
           * 读的是 `/status`——它是**生效值**（服务端已合并 config.yml），
           * 而不是配置文件里的原值。这一点很重要：配置文件里可能根本没写
           * 那一项（默认 true），读原值会得到 undefined → 被当成关闭。
           */
          const reconcileView = async () => {
            try {
              const status = await call("/status");
              if (status?.decisionsTabEnabled === false) unmountView();
              else mountView();
            } catch (error) {
              // 读不到状态时**保持现状**：宁可让标签页留在那儿，也不要因为
              // 一次请求失败就把用户的页面拆掉。
              log("reconcile skipped:", error?.message ?? String(error));
            }
          };

          // 首次挂载：立刻 reconcile 一次。
          void reconcileView();
          // 页面重新聚焦时再 reconcile：用户在插件详情页改了开关，回到会话
          // 时标签页就跟着变。
          const onFocus = () => {
            void reconcileView();
          };
          if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
            window.addEventListener("focus", onFocus);
            yield () => window.removeEventListener("focus", onFocus);
          }
          // 兜底轮询：页面长时间开着、用户切到别的窗口改完配置再切回来时
          // focus 事件有时不触发（Electron 里尤其如此）。
          const schedule = typeof window !== "undefined" && typeof window.setInterval === "function"
            ? window.setInterval
            : setInterval;
          const timer = schedule(() => {
            void reconcileView();
          }, 60000);
          // 定时器**不阻止进程退出**。
          //
          // 在 Node 里（单元测试环境）`setInterval` 返回带 `unref()` 的
          // Timeout；不 unref 的话，这个定时器会让测试进程一直挂着不退出——
          // 测试桩不会调用我们 yield 出去的 disposer（它把 generator 跑完
          // 就收工），于是定时器永远不会被清掉。
          //
          // 浏览器里 `window.setInterval` 返回数字、没有 unref，`?.()` 自然
          // 是空操作，不影响任何行为。
          if (typeof timer?.unref === "function") timer.unref();
          yield () => {
            if (typeof clearInterval === "function") clearInterval(timer);
          };
          // 卸载时把标签页一并摘掉：插件热重载后不该留下一个指向旧
          // 模块的注册项。
          yield () => unmountView();

          // ---- 审批卡正文可读化（DEC-042 / DEC-043，默认开启）---------------
          //
          // 宿主的 `conversation.approval.detail` 是 **single** slot：它只渲染
          // 「同一 priority 下登记最早的那一个 entry」，而且同优先级重复登记会
          // 直接抛错（`SlotCore.register` 的 single 分支）。所以接管必须显式给
          // 一个**更小**的 priority——排序是升序，数值越小越先赢。
          //
          // 为什么默认开启：宿主把 `args.command` 塞进一个会折叠换行的
          // `word-break: break-all` 块里，一段 heredoc 脚本因此读不出结构；
          // 可读的审批卡就是本插件的用途本身。它仍是个开关：关掉就回到宿主
          // 的渲染（与 1.5.x 逐字节一致），只是宿主将来对那块 UI 的改进我们
          // 不会自动跟上——认那套呈现的用户关掉即可。
          //
          // 开关读的是 `/status` 的**生效值**（与 decisionsTabEnabled 同一套），
          // 所以配置文件里没写这一项时不会被误判成「关」。
          const DETAIL_PRIORITY = -1;
          let disposeDetail = null;

          const mountApprovalDetail = () => {
            if (disposeDetail !== null) return;
            try {
              disposeDetail = ctx.slots.inject("conversation.approval.detail", () => {
                const off = ctx.slots.register(
                  {
                    name: "conversation.approval.detail",
                    priority: DETAIL_PRIORITY,
                    locale: NS,
                  },
                  ApprovalDetailView,
                );
                log("conversation.approval.detail mounted (priority", DETAIL_PRIORITY + ")");
                return off;
              });
              if (typeof disposeDetail !== "function") disposeDetail = null;
            } catch (error) {
              // 接管失败不该影响审批本身：宿主原来的 detail 渲染继续生效。
              log("conversation.approval.detail mount failed:", error?.message ?? String(error));
              disposeDetail = null;
            }
          };

          const unmountApprovalDetail = () => {
            if (disposeDetail === null) return;
            try {
              disposeDetail();
            } catch (error) {
              log("conversation.approval.detail unmount failed:", error?.message ?? String(error));
            }
            disposeDetail = null;
          };

          const reconcileApprovalDetail = async () => {
            try {
              const status = await call("/status");
              // 缺字段 = 生效值为开（DEC-043），因此只有明确的 false 才不挂。
              if (status?.approvalDetailReadable !== false) mountApprovalDetail();
              else unmountApprovalDetail();
            } catch (error) {
              // 读不到状态时保持现状：不要因为一次请求失败就把卡片拆掉。
              log("approval detail reconcile skipped:", error?.message ?? String(error));
            }
          };

          void reconcileApprovalDetail();
          const onApprovalFocus = () => {
            void reconcileApprovalDetail();
          };
          if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
            window.addEventListener("focus", onApprovalFocus);
            yield () => window.removeEventListener("focus", onApprovalFocus);
          }
          const approvalTimer = schedule(() => {
            void reconcileApprovalDetail();
          }, 60000);
          if (typeof approvalTimer?.unref === "function") approvalTimer.unref();
          yield () => {
            if (typeof clearInterval === "function") clearInterval(approvalTimer);
          };
          yield () => unmountApprovalDetail();
        },
        "dsh-decision-engine client lifecycle",
      );
    }

    exports.NS = NS;
    exports.PANEL_ID = PANEL_ID;
    exports.apply = apply;
    exports.inject = inject;
    /**
     * i18n 内部状态的出口：给渲染测试与浏览器控制台留的检查口
     * （`window.__ModuleLoader__` 加载出来的模块里能直接看当前语言与词表）。
     */
    exports.i18n = i18n;
    /**
     * 时间格式化的出口：同样是给测试与浏览器控制台留的检查口。
     *
     * 导出它是为了让「本地时间而不是 UTC」这件事**可断言**：时区相关的行为
     * 没法靠读代码确认，必须在不同的 TZ 下真的渲染一次（见
     * `test/client-decisions-view.test.js` 的时区用例）。
     */
    exports.formatLocalDateTime = formatLocalDateTime;
    exports.formatLocalTime = formatLocalTime;
    /**
     * 走势图几何的出口：**为可测而导出**。
     *
     * 为什么要导出：虚线段是我们自己画的，坐标公式复刻了 vendored 压缩分块里
     * microcharts 的内部布局（pad=2、按全长排 x、按 domain 排 y、2 位小数）。
     * 这类复刻只要库改一个常数就会悄悄错位，而错位只发生在真实浏览器里、肉眼
     * 难辨——所以必须能把「我们算的顶点」和「库在同一份产物上算的顶点」放在一起
     * 比对。见 `test/client-charts-chunk.test.js` 的几何锁定测试：它拿同一份
     * `lib/client.charts.js` 跑 Sparkline，再与这几个函数逐位对齐。
     * 将来重跑 `scripts/build-microcharts.mjs` 升级库，这条测试先红，
     * 而不是让用户先看到虚线与实线断开。
     *
     * 渲染路径本身不读这些出口，改动它们不会影响界面。
     */
    exports.sparkTrendGeometry = sparkTrendGeometry;
    exports.sparkTrendPath = sparkTrendPath;
    exports.sparkDomain = sparkDomain;
    exports.sparkFutureIndex = sparkFutureIndex;
    exports.sparkRound = sparkRound;
    return module.exports;
  },
});
    /* ============================================================
     * 思考强度词汇表的呈现与补齐动作（DEC-128）
     *
     * 宿主没公布强度清单的路由，「关键档取最高强度」无从下手，只能跟随默认。
     * 这一分片负责把这些路由的状态说清楚、并给出两个用户可触发的补齐动作：
     *
     *   探测    向上游发若干最小请求，测出它接受哪些思考强度（消耗用户额度）
     *   回流    把已确认的强度写进该 provider 的声明配置，宿主随后公布
     *
     * 为什么单独一个分片而不是塞进 40 号：40 号已经接近文件尺寸预算
     * （≤ 500 行），而这一块与「模型组点选」是两件事——前者是状态展示与
     * 副作用，后者是选择器。
     * ============================================================ */

    /**
     * 思考强度词汇表状态（DEC-128）→ 胶囊上的短词（DEC-139）。
     *
     * 胶囊只写一个词，完整解释放在 title 悬停提示里（见下一张表）：
     *
     *   published    宿主已公布 → 按档推导正常工作
     *   pending      本地探测到了可用档位，但还没回流到声明层
     *   unverified   上游接受了但没产生推理 token（可能被网关忽略）
     *   none         探测完成，上游拒绝了全部候选档位
     *   unprobed     没探测过；可探测的路由可以点按钮补
     *   stale        证据过期（上游词表会漂移）
     *   inapplicable 无法声明也无法探测 → 只能跟随默认
     */
    const EFFORT_STATUS_LABELS = {
      published: "published",
      pending: "pending",
      unverified: "unverified",
      none: "unavailable",
      unprobed: "unknown",
      stale: "stale",
      inapplicable: "default-only",
    };

    /** 状态 → 完整说明（胶囊的 title，走既有词典翻成英文；短词本身两种语言相同）。 */
    const EFFORT_STATUS_DETAILS = {
      published: "强度已公布",
      pending: "已探测，待应用",
      unverified: "已接受，未验证",
      none: "无可用强度",
      unprobed: "强度未探测",
      stale: "强度证据已过期",
      inapplicable: "只能跟随默认",
    };

    /**
     * 状态 → 胶囊色调（DEC-138）。
     *
     * 值不是颜色，而是 `.de-pill--<tone>` 的色调名：颜色与深浅主题适配都住在
     * client.config.css 里，这里只表达语义。
     *
     *   published    success（已公布，平时不显示）
     *   pending      info    已探测、待应用
     *   unverified   warn    上游接受但没产生推理 token
     *   none         danger  没有可用强度
     *   unprobed     neutral 还没探测
     *   stale        warn    证据过期
     *   inapplicable neutral 只能跟随默认
     */
    const EFFORT_STATUS_TONES = {
      published: "success",
      pending: "info",
      unverified: "warn",
      none: "danger",
      unprobed: "neutral",
      stale: "warn",
      inapplicable: "neutral",
    };

    /**
     * 思考强度胶囊（DEC-138）。
     *
     * 显式强度把 id 写进 `data-effort` 交 CSS 按档位上色，胶囊上只写 id 本身
     * （max / low …）；解析不出具体强度时用 `default` 色。完整说明（effort 前缀、
     * 宿主声明与否）放 title（DEC-139）。颜色一律走
     * `.de-pill--effort[data-effort=…]`，这里不写行内色。
     *
     * 43 号分片在 factory 闭包之外（拼接顺序在 42 之后），`h` 必须显式传入，
     * 不能依赖组件闭包里的同名函数。
     */
    function effortPill(h, effort, text, title) {
      const resolved = typeof effort === "string" && effort.length > 0 ? effort : null;
      return h(
        "span",
        {
          className: resolved === null ? "de-pill de-pill--effort de-pill--default" : "de-pill de-pill--effort",
          "data-effort": resolved ?? "default",
          title: typeof title === "string" && title.length > 0 ? title : undefined,
        },
        text,
      );
    }

    /**
     * 路由不可用的原因 → 胶囊上的短词（DEC-139）。
     *
     * 思考强度不再由用户填，所以「该模型不提供这个思考强度」这一种已经不可能
     * 出现（DEC-121）；`hidden` 是模型选择器里被用户隐藏的路由（DEC-126）。
     * 短词两种语言相同，不再把整句原因塞进胶囊。
     */
    const TASK_TIER_REASONS = {
      "no-llm": "no-catalog",
      "unknown-provider": "unregistered",
      "unknown-model": "unavailable",
      "hidden": "hidden",
    };

    /**
     * 某档的不可用路由说明（服务端自检结果）；没有问题时返回 null。
     *
     * 整句说明在前，每条不可用路由一个胶囊（DEC-138）：说明用拆出的前缀词条，
     * 每条「路由（原因）」仍走模板 + 参数，让 `t()` 逐段过 `tr()`，中英文都能
     * 整句对上（英文界面不会残留「（provider 未注册）」）。
     */
    function renderInvalidRoutes(view, tierId, h, t) {
      const invalid = view.taskTierInfo?.invalidRoutes?.[tierId];
      if (!Array.isArray(invalid) || invalid.length === 0) return null;
      return h(
        "div",
        { key: `task-tier-invalid-${tierId}`, className: "de-task-tier__warning de-task-tier__warning--pills" },
        h("span", { key: "task-tier-invalid-prefix" }, t("以下路由当前不可用，已跳过：")),
        ...invalid.map((item) =>
          h(
            "span",
            {
              key: `task-tier-invalid-${tierId}-${item.route}`,
              className: "de-pill de-pill--danger",
              "data-tone": "danger",
              "data-skip-route": item.route,
              title: item.route,
            },
            t("{route}（{reason}）", {
              route: item.route,
              reason: TASK_TIER_REASONS[item.reason] ?? item.reason,
            }),
          ),
        ),
      );
    }

    /**
     * 构造「强度补齐」区块。
     *
     * 只列出**已选**且宿主没公布强度的模型：未选中的模型不需要强度，给它们挂
     * 探测按钮只会让人误以为要逐个补。
     *
     * 两个动作都是用户显式触发的真实副作用：探测会打上游（消耗用户额度），
     * 回流会改配置。所以按钮的提示里写清代价，而不是点完才知道。
     *
     * @param props - `{ current, catalogModels, busy, h, t, S, runEffortAction }`。
     * @returns 节点，或 null（没有可补的模型 / 宿主没提供动作入口）。
     */
    function renderEffortActions(props) {
      const { current, catalogModels, busy, h, t, S, runEffortAction } = props;
      if (typeof runEffortAction !== "function") return null;
      const rows = [];
      for (const route of Array.isArray(current) ? current : []) {
        const item = catalogModels.find((entry) => entry.route === route);
        if (item === undefined) continue;
        if (item.effortStatus === "published") continue;
        const canProbe = item.probeable === true && item.effortStatus !== "none";
        const canDeclare = item.declarable === true && item.effortStatus === "pending";
        if (!canProbe && !canDeclare) continue;
        rows.push(
          h(
            "div",
            {
              key: `task-tier-effort-actions-${route}`,
              "data-route": route,
              style: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", fontSize: "12px" },
            },
            h("span", { style: { opacity: 0.75 } }, route),
            canProbe
              ? h(
                  "button",
                  {
                    type: "button",
                    className: "de-cfg__btn",
                    disabled: busy !== "",
                    title: t("会向上游发若干个最小请求（每次最多 9 次，消耗你自己的额度），只用于测出该模型接受哪些思考强度。"),
                    onClick: () => runEffortAction({ action: "probe", provider: item.provider, model: item.model }),
                  },
                  t("探测思考强度"),
                )
              : null,
            canDeclare
              ? h(
                  "button",
                  {
                    type: "button",
                    className: "de-cfg__btn",
                    disabled: busy !== "",
                    title: t("把这些强度写入该 provider 的声明配置，宿主随后就会公布它们，任务档位按档推导随即生效。写前会展示将要合并的内容。"),
                    onClick: () => runEffortAction({ action: "declare", provider: item.provider, model: item.model }),
                  },
                  t("写入声明层"),
                )
              : null,
          ),
        );
      }
      if (rows.length === 0) return null;
      return h(
        "div",
        { key: "task-tier-effort-actions", style: { display: "flex", flexDirection: "column", gap: "4px", marginTop: "4px" } },
        h("div", { style: { ...S.pointMeta, marginTop: 0, opacity: 0.7 } }, t("思考强度补齐（仅对宿主未公布强度的已选模型）")),
        ...rows,
      );
    }

    /* ============================================================
     * 额度耗尽冷却的呈现与解除（DEC-129）
     *
     * 余额耗尽的路由（`419 / insufficient balance`）会被记进本地冷却表，
     * 24 小时内任务档位与子代理模型选择都不再挑它。这一分片负责把这件
     * 「看不见的隔离」说清楚：
     *
     *   徽标    该模型按钮上标出「额度耗尽 · 约 N 小时后可重试」
     *   解除    用户充值后不必干等满 24 小时，点一下就恢复可选
     *
     * 为什么徽标画在模型按钮内部、解除按钮画在独立区块：按钮里再嵌按钮是
     * 无效的交互结构（点内层会同时触发外层）。这与 43 号分片「探测/回流」
     * 的处理方式一致。
     * ============================================================ */

    /**
     * 冷却徽标的短文案。
     *
     * 剩余时间在客户端算（服务端下发的是 `remainingMs` 快照），这样页面停着
     * 不动时数字也不会立刻过期；但**是否冷却仍以服务端为准**——超过窗口的
     * 路由服务端根本不会下发。
     */
    /** 冷却胶囊上的短词（DEC-139）；完整文案「额度耗尽 · 约 N 后恢复」放 title。 */
    const COOLDOWN_BADGE_TEXT = "cooling";

    /**
     * 构造「额度耗尽冷却」区块。
     *
     * 只列出**当前仍在冷却**的路由（服务端已按窗口过滤），每条给一个解除
     * 按钮。没有任何冷却路由时返回 null——不留空壳标题。
     *
     * @param props - `{ cooldown, busy, h, t, S, clearCooldown }`。
     * @returns 节点，或 null。
     */
    function renderCooldownActions(props) {
      const { cooldown, busy, h, t, S, clearCooldown } = props;
      if (typeof clearCooldown !== "function") return null;
      const list = Array.isArray(cooldown) ? cooldown.filter((item) => typeof item?.route === "string") : [];
      if (list.length === 0) return null;
      return h(
        "div",
        {
          key: "task-tier-cooldown-actions",
          "data-cooldown-block": "true",
          style: { display: "flex", flexDirection: "column", gap: "4px", marginTop: "4px" },
        },
        h(
          "div",
          { style: { ...S.pointMeta, marginTop: 0, opacity: 0.7 } },
          t("额度耗尽冷却中（这些路由在 24 小时内不会被任务档位或子代理模型选择挑中）"),
        ),
        ...list.map((item) =>
          h(
            "div",
            {
              key: `task-tier-cooldown-${item.route}`,
              "data-route": item.route,
              style: { display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", fontSize: "12px" },
            },
            h("span", { style: { opacity: 0.75 } }, item.route),
            h(
              "span",
              { style: { ...S.pointMeta, marginTop: 0, opacity: 0.9 } },
              t("约 {remaining} 后恢复", { remaining: formatCooldownRemaining(t, item.remainingMs) }),
            ),
            typeof item.message === "string" && item.message.length > 0
              ? h("span", { style: { ...S.pointMeta, marginTop: 0, opacity: 0.55 } }, item.message)
              : null,
            h(
              "button",
              {
                type: "button",
                className: "de-cfg__btn",
                "data-clear-cooldown": item.route,
                disabled: busy !== "",
                title: t("已经充值或确认该路由可用？解除后它立刻回到候选（不用等满 24 小时）。"),
                onClick: () => clearCooldown({ provider: item.provider, model: item.model }),
              },
              t("解除冷却"),
            ),
          ),
        ),
        list.length > 1
          ? h(
              "button",
              {
                type: "button",
                className: "de-cfg__btn",
                "data-clear-cooldown": "all",
                disabled: busy !== "",
                onClick: () => clearCooldown({}),
              },
              t("全部解除"),
            )
          : null,
      );
    }

    /**
     * 剩余时间的可读文本（与 lib/model-cooldown.js 的 formatRemaining 同口径）。
     *
     * 为什么在前端再算一遍而不是直接用服务端字符串：服务端下发的是毫秒快照，
     * 页面停留时数字会过期；这里按当前时刻重算，且文案走词典（英文界面零中文）。
     *
     * @param t - 翻译函数。
     * @param remainingMs - 剩余毫秒。
     * @returns 形如「3 小时」「45 分钟」「即将恢复」。
     */
    function formatCooldownRemaining(t, remainingMs) {
      const value = Number(remainingMs);
      if (!Number.isFinite(value) || value <= 0) return t("即将恢复");
      const minutes = Math.ceil(value / 60_000);
      if (minutes < 60) return t("{minutes} 分钟", { minutes: String(minutes) });
      const hours = Math.round((value / 3_600_000) * 10) / 10;
      return t("{hours} 小时", { hours: String(hours) });
    }

    /* ============================================================
     * 任务档位（DEC-119 / DEC-142）—— 三档模型组描述与 segmented control
     *
     * 三档固定为关键/攻坚、常规、工具。40 号分片从这份描述渲染各档页面；
     * 这里负责模型组元数据、判定时机文案，以及切换三档页面的 segmented
     * control 和面板属性，避免已接近 500 行上限的 40 号分片继续膨胀。
     *
     * 为什么页面常驻、非当前档用 hidden 而不是卸载：与顶层 tab 同款，切页
     * 不该丢掉滚动位置或重算列表；视觉上只呈现一页，不再三列平铺。
     * ============================================================ */

    const TASK_TIER_ROWS = [
      {
        id: "critical",
        title: "关键/攻坚任务",
        segmentLabel: "关键/攻坚",
        modelsKey: "taskTierCriticalModels",
        effortLabel: "最高强度",
        effortTone: "max",
        modelsHint:
          "需要强推理、复杂拆解或高可靠结论的任务：架构设计、疑难排障、关键改动、跨文件重构。在宿主已登记的模型里点选属于这一档的模型，决策模型从已选的模型里选一条。",
      },
      {
        id: "regular",
        title: "常规任务",
        segmentLabel: "常规",
        modelsKey: "taskTierRegularModels",
        effortLabel: "跟随默认",
        effortTone: "default",
        modelsHint:
          "日常的编码、修改、解释与查询，需要普通的思考能力。在宿主已登记的模型里点选属于这一档的模型，决策模型从已选的模型里选一条。",
      },
      {
        id: "tool",
        title: "工具任务",
        segmentLabel: "工具",
        modelsKey: "taskTierToolModels",
        effortLabel: "off / low 优先",
        effortTone: "low",
        modelsHint:
          "执行已经决定好的动作、格式整理、机械性读写等，对思考能力要求很低。在宿主已登记的模型里点选属于这一档的模型，决策模型从已选的模型里选一条。",
      },
    ];

    const TASK_TIER_TIMING_LABELS = {
      turn: "每轮一次",
      step: "每步一次",
      "turn-tool": "工具结果后可降档",
    };

    const TASK_TIER_TIMING_HINTS = {
      turn: "每轮开头判一次，整轮沿用同一档（默认）。",
      step: "每一步都重新判一次，可逐步切换档位。",
      "turn-tool": "每轮开头判一次；上一条是工具结果时再判一次，且只允许降到不高于本轮档位的档。",
    };

    /**
     * 三档模型组的 segmented control（DEC-142 / DEC-143）。
     *
     * 复用配置页共享的 segmentedControl 渲染入口：三等分、aria-pressed 选中态、
     * 统一滑块高亮。44 号分片在 factory 闭包之外，segmentedControl 由 40 号
     * 分片显式传入。每个 segment 通过 aria-controls 指向对应页面；切换只改
     * 本地展示状态，不读写配置，也不触发保存。
     */
    function taskTierSegmentedControl({ tiers, activeTier, h, t, onSelect, segmentedControl }) {
      return segmentedControl({
        block: true,
        role: "group",
        ariaLabel: t("任务档位模型组"),
        className: "de-task-tier__seg",
        attrs: { "data-tier-segmented": "true" },
        items: tiers.map((tier) => ({
          key: `tier-seg-${tier.id}`,
          id: `de-task-tier-tab-${tier.id}`,
          // 自指按钮会覆盖读屏名；挂到内部文字 span 上，既满足唯一可解析
          // 的 aria-labelledby，又保留每段自己的名字（不是共享组名）。
          label: h("span", { id: `de-task-tier-tab-label-${tier.id}`, key: "label" }, t(tier.segmentLabel)),
          active: activeTier === tier.id,
          attrs: {
            "data-tier-tab": tier.id,
            "aria-controls": `de-task-tier-panel-${tier.id}`,
            "aria-labelledby": `de-task-tier-tab-label-${tier.id}`,
          },
          onClick: () => onSelect(tier.id),
        })),
      });
    }

    /** 单档页面属性：与对应 segment 双向关联，非当前档用 hidden 收起。 */
    function taskTierPanelProps(tier, activeTier) {
      return {
        className: "de-task-tier__card",
        id: `de-task-tier-panel-${tier.id}`,
        role: "region",
        "aria-labelledby": `de-task-tier-tab-${tier.id}`,
        "data-tier-group": tier.id,
        "data-field": tier.modelsKey,
        "data-tier-panel": tier.id,
        hidden: activeTier === tier.id ? undefined : true,
      };
    }
