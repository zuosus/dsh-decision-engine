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
          renderTaskTierTab({ view, draft, setDraft, busy, row, scheduleSave, decisions, pointsDraft, setPointsDraft, runEffortAction, clearCooldown, toggle, activeTier: activeTaskTier, setActiveTier: setActiveTaskTier, modelInfoStatus, retryModelInfo: loadModelInfo }),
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
      // DEC-145：顶层五个大 tab 也改用统一 segmented control（不再画下划线
      // tab bar）：未选中透明、选中高亮走同一个滑块，并复用滑动动画与换行规则。
      const tabBar = segmentedControl({
        block: true,
        role: "group",
        ariaLabel: t("决策引擎"),
        className: "de-settings__tabs",
        attrs: { key: "tabs" },
        items: TABS.map((item) => ({
          key: item.id,
          label: h(
            "span",
            { className: "de-tab__content", key: "content" },
            // 标题与图标放在同一个可换行容器里：窄屏下文字折行，图标跟着文字居中。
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
          active: tab === item.id,
          // aria-pressed 负责分段控件选中态，aria-current 保留页面级导航语义。
          attrs: { "aria-current": tab === item.id ? "page" : undefined },
          onClick: () => setTab(item.id),
        })),
      });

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
      const rootProps = {
        className: rootClass,
        style:
          hostScheme === null
            ? base
            : { ...base, "--de-select-scheme": hostScheme },
      };
      // DEC-149：/status 尚未返回（或读取失败）时，绝不能拿一份兜底默认值
      // 画成「已保存的配置」——keyStorage 写死 credentials、守卫写死关闭，
      // 页面会先错约 2 秒再跳成正确值，用户会以为选了 config.yml 又被改回去。
      // 读取期间只画中性提示；失败给出原因与重试，不再渲染任何可编辑控件。
      const dataUnavailable = status === null || status === undefined;
      if (dataUnavailable) {
        const failed = loading !== true;
        const reason = failed && typeof msg?.text === "string" && msg.text.length > 0
          ? tr(msg.text)
          : failed
            ? t("未知错误")
            : "";
        return h(
          "div",
          rootProps,
          siteLink,
          h(
            "div",
            {
              className: "de-cfg__state",
              "data-state": failed ? "error" : "loading",
              role: failed ? "alert" : "status",
              "aria-live": failed ? "assertive" : "polite",
            },
            failed
              ? h(
                  "div",
                  { className: "de-cfg__state-title" },
                  t("读取配置失败"),
                )
              : null,
            failed
              ? h("div", { className: "de-cfg__state-text" }, reason)
              : h("div", { className: "de-cfg__state-text" }, t("正在读取服务端配置…")),
            failed
              ? h(
                  "button",
                  {
                    type: "button",
                    className: "de-cfg__state-retry",
                    onClick: () => void refresh(),
                  },
                  t("重试"),
                )
              : null,
          ),
        );
      }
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

