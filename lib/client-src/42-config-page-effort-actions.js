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
     * 本片（42 号）在 factory 闭包内、但在 DecisionEnginePage 组件函数体之外，`h` 必须显式传入，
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
      // 模型目录尚未到达时，强度状态未知：不渲染探测/回流按钮，避免误判。
      if (props.catalogPending === true) return null;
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
