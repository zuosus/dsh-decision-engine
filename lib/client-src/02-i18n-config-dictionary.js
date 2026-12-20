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
      "读取配置失败": "Failed to load configuration",
      "读取模型目录失败": "Failed to load the model catalogue",
      "正在读取模型目录…": "Loading the model catalogue…",
      "模型信息暂不可用": "Model information is unavailable",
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

