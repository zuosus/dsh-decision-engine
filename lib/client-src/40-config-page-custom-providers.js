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
