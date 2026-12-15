    /* ============================================================
     * 任务档位（DEC-119）—— 独立的一级 tab「任务档位」的正文节点
     *
     * 固定三档（关键/攻坚、常规、工具）：每档配一个模型组（`provider/model`
     * 路由列表，每行一条）与一个思考强度；另配判定时机与参与模式
     * （off / observe / enforce）。
     *
     * 为什么是一个返回节点数组的纯函数，而不是在 DecisionEnginePage 里直接写：
     * 分片是纯拼接、共享同一个 factory 作用域，但 DecisionEnginePage 的函数体
     * 从 31 号分片开始、到 39 号分片结束；把这段逻辑放在函数体外（40 号）就
     * 只能通过显式传参拿 `draft` / `setDraft` / `row` / `S` / `h` / `t` / `tr`
     * ——与 41 号分片的 renderCustomProviderEditor 同一种组织方式。
     *
     * 全部字段都走既有的自动保存链路：点选模型名即落盘、分段控件选完即存；
     * 参与模式走 /decisions 的 pointsDraft。
     *
     * 模型组是「点模型名」的选择器（DEC-122，取代 DEC-120 的 checkbox）：
     * 每个模型一个 button，选中用高亮文字色、未选用暗淡文字色表示——不再
     * 画 checkbox。只用文字颜色区分，不用背景色块（DEC-123）。行为仍是离散的：
     * 点一下即切换选中并落盘。
     *
     * 思考强度**不是配置项**（DEC-121）：用户只选模型组，强度按档固定推导
     * （关键 = 该模型最高档、常规 = 跟随默认、工具 = 优先 off / low）。
     * 这一行因此是只读说明，不再是下拉框——也就不存在「选了该模型不支持的
     * 强度、整条路由被跳过」的状态。
     * ============================================================ */

    const TASK_TIER_ROWS = [
      {
        id: "critical",
        title: "关键/攻坚任务",
        modelsKey: "taskTierCriticalModels",
        // 只用于行标识（data-field），不再是配置字段。
        effortField: "taskTierCriticalEffort",
        effortMode: "highest",
        modelsHint:
          "需要强推理、复杂拆解或高可靠结论的任务：架构设计、疑难排障、关键改动、跨文件重构。在宿主已登记的模型里点选属于这一档的模型，决策模型从已选的模型里选一条。",
        effortHint: "本档固定使用该模型公布的最高思考强度，不可更改。",
      },
      {
        id: "regular",
        title: "常规任务",
        modelsKey: "taskTierRegularModels",
        effortField: "taskTierRegularEffort",
        effortMode: "default",
        modelsHint:
          "日常的编码、修改、解释与查询，需要普通的思考能力。在宿主已登记的模型里点选属于这一档的模型，决策模型从已选的模型里选一条。",
        effortHint: "本档固定跟随模型默认的思考强度，不可更改。",
      },
      {
        id: "tool",
        title: "工具任务",
        modelsKey: "taskTierToolModels",
        effortField: "taskTierToolEffort",
        effortMode: "low",
        modelsHint:
          "执行已经决定好的动作、格式整理、机械性读写等，对思考能力要求很低。在宿主已登记的模型里点选属于这一档的模型，决策模型从已选的模型里选一条。",
        effortHint: "本档优先使用 off / low 思考强度（该模型没有时跟随默认），不可更改。",
      },
    ];

    /** 三档固定强度策略的显示名（服务端未下发 effortPlan 时用它兜底）。 */
    const TASK_TIER_EFFORT_LABELS = {
      highest: "最高强度",
      default: "跟随模型默认",
      low: "off / low 优先",
    };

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
     * 路由不可用的原因。
     *
     * 思考强度不再由用户填，所以「该模型不提供这个思考强度」这一种已经不可能
     * 出现（DEC-121）；`hidden` 是模型选择器里被用户隐藏的路由（DEC-125）。
     */
    const TASK_TIER_REASONS = {
      "no-llm": "宿主没有可用的模型目录服务",
      "unknown-provider": "provider 未注册",
      "unknown-model": "模型不可用",
      "hidden": "已在模型选择器中被隐藏",
    };

    /**
     * 构造「任务档位」tab 的正文节点。
     * @param props - `{ view, draft, setDraft, busy, row, scheduleSave, decisions, pointsDraft, setPointsDraft }`。
     * @returns 节点数组（直接展开进 `tabBody("taskTier", ...)`）。
     */
    function renderTaskTierTab(props) {
      const { view, draft, setDraft, busy, row, scheduleSave, decisions, pointsDraft, setPointsDraft } = props;

      const point = Array.isArray(decisions?.points)
        ? decisions.points.find((item) => item.id === "taskTier")
        : undefined;
      const modes = Array.isArray(decisions?.modes) ? decisions.modes : ["off", "observe", "enforce"];
      const mode = Object.hasOwn(pointsDraft ?? {}, "taskTier") ? pointsDraft.taskTier : point?.mode ?? "off";
      const dim = point === undefined || point.available !== true || point.mounted === false;

      const modeRow = row(
        "参与方式",
        point?.summary ??
          "为关键/攻坚、常规、工具三档任务各配一个模型组；决策模型判定当前任务类别并在该档模型组里选一条路由，把当前会话切到那条模型。思考强度按档固定（关键取最高、常规取默认、工具优先 off / low）。",
        dim
          ? h("span", { style: S.badge }, point === undefined ? "决策点清单未加载" : "宿主缺服务")
          : h(
              "div",
              { className: "de-cfg__seg", style: S.seg },
              ...modes.map((item) =>
                h(
                  "button",
                  {
                    type: "button",
                    key: item,
                    className: "de-cfg__seg-item",
                    "aria-pressed": mode === item,
                    "data-tone": item,
                    disabled: busy !== "",
                    onClick: () => {
                      const next = { ...(pointsDraft ?? {}), taskTier: item };
                      setPointsDraft(next);
                      // 决策点模式是离散控件：点一下就落盘（走 /decisions）。
                      scheduleSave({ pointsDraft: next }, true);
                    },
                  },
                  item === "off" ? "关闭" : item === "observe" ? "观察" : "生效",
                ),
              ),
            ),
        "pointTaskTier",
        point?.gate === undefined || point?.gate === null
          ? null
          : t("触发闸：{gate}", { gate: point.gate }),
      );

      const timingValue = draft.taskTierTiming ?? view.taskTierTiming ?? "turn";
      const timingOptions =
        Array.isArray(view.taskTierTimings) && view.taskTierTimings.length > 0
          ? view.taskTierTimings
          : ["turn", "step", "turn-tool"];
      const timingRow = row(
        "判定时机",
        TASK_TIER_TIMING_HINTS[timingValue] ?? TASK_TIER_TIMING_HINTS.turn,
        h(
          "div",
          { className: "de-cfg__seg", style: S.seg },
          ...timingOptions.map((value) =>
            h(
              "button",
              {
                type: "button",
                key: value,
                className: "de-cfg__seg-item",
                "aria-pressed": timingValue === value,
                disabled: busy !== "",
                onClick: () => {
                  const next = { ...draft, taskTierTiming: value };
                  setDraft(next);
                  scheduleSave({ draft: next }, true);
                },
              },
              TASK_TIER_TIMING_LABELS[value] ?? value,
            ),
          ),
        ),
        "taskTierTiming",
      );

      // 置信门槛：决策模型给出的置信度低于它时保持当前模型不切换（DEC-125）。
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
      // 选中它时在时机行下方给一段完整解释（DEC-125）。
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

      /** 某档的不可用路由说明（服务端自检结果）；没有问题时返回 null。 */
      const invalidNote = (tierId) => {
        const invalid = view.taskTierInfo?.invalidRoutes?.[tierId];
        if (!Array.isArray(invalid) || invalid.length === 0) return null;
        return h(
          "div",
          { key: `task-tier-invalid-${tierId}`, style: { color: "var(--dsw-alias-state-warn-primary, #d9822b)", opacity: 1 } },
          t("以下路由当前不可用，已跳过：{routes}", {
            routes: invalid
              .map((item) => `${item.route}（${TASK_TIER_REASONS[item.reason] ?? item.reason}）`)
              .join(", "),
          }),
        );
      };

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
        const selectedHidden = current.filter((route) => catalogModels.some((item) => item.route === route && item.hidden === true));
        if (catalogModels.length === 0) {
          return h(
            "div",
            { style: { ...S.pointHint, opacity: 0.8 } },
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
            { role: "group", "aria-label": group.name, key: `task-tier-models-${group.provider}`, style: { display: "flex", flexDirection: "column", gap: "2px" } },
            h("div", { style: { ...S.pointMeta, marginTop: 0, opacity: 0.5 } }, group.name),
            ...group.models.map((item) => {
              const selected = current.includes(item.route);
              const hidden = item.hidden === true;
              return h(
                "button",
                {
                  type: "button",
                  className: "de-task-tier__model",
                  key: `task-tier-model-${item.route}`,
                  "data-route": item.route,
                  "data-hidden": hidden ? "true" : undefined,
                  "aria-pressed": selected,
                  "aria-label": item.label ?? item.route,
                  title: item.label ?? item.route,
                  // 隐藏且未选的模型不可选（选了会自动跳过）；已选的仍可点它取消。
                  disabled: busy !== "" || (hidden && !selected),
                  onClick: () => toggleRoute(tier, item.route),
                  style: {
                    display: "flex",
                    alignItems: "baseline",
                    gap: "6px",
                    width: "100%",
                    padding: "4px 6px",
                    border: "1px solid transparent",
                    borderRadius: "5px",
                    background: "transparent",
                    textAlign: "left",
                    cursor: busy !== "" || (hidden && !selected) ? "not-allowed" : "pointer",
                    fontSize: "12px",
                    lineHeight: 1.5,
                    opacity: busy !== "" ? 0.5 : 1,
                    flexWrap: "wrap",
                    // 选中=高亮文字色，未选=暗淡文字色（DEC-122：不画 checkbox）。
                    // 只用文字颜色区分，不用背景色或字重（DEC-123）。
                    color: selected
                      ? "var(--de-accent, var(--dsw-alias-state-business-primary, Highlight))"
                      : "var(--de-muted, var(--dsw-alias-label-secondary, GrayText))",
                  },
                },
                h("span", { style: { fontWeight: 500 } }, item.name ?? item.model),
                item.name !== undefined && item.name !== item.id
                  ? h("span", { style: { opacity: 0.5, fontSize: "11px" } }, item.id)
                  : null,
                hidden
                  ? h("span", { style: { ...S.pointMeta, marginTop: 0, opacity: 0.7 } }, t("已在模型选择器中被隐藏"))
                  : null,
                Array.isArray(item.efforts) && item.efforts.length > 0
                  ? h("span", { style: { ...S.pointMeta, marginTop: 0, opacity: 0.55 } }, `effort: ${item.efforts.join(" / ")}`)
                  : null,
              );
            }),
          ),
        );
        return h(
          "div",
          { id: listId, style: { display: "flex", flexDirection: "column", gap: "8px", width: "100%" } },
          ...providerGroups,
          missing.length > 0
            ? h(
                "div",
                { key: "task-tier-missing", style: { color: "var(--dsw-alias-state-warn-primary, #d9822b)", opacity: 1 } },
                t("以下路由不在当前模型目录中，已保留你原来的选择：{routes}", {
                  routes: missing.map((item) => item.route).join(", "),
                }),
              )
            : null,
          selectedHidden.length > 0
            ? h(
                "div",
                { key: "task-tier-hidden-selected", style: { color: "var(--dsw-alias-state-warn-primary, #d9822b)", opacity: 1 } },
                t(
                  "已选的隐藏模型会被跳过、不会自动切到它：{routes}。如仍需使用，请在模型选择器里取消隐藏。",
                  { routes: selectedHidden.join(", ") },
                ),
              )
            : null,
          h(
            "div",
            { style: { ...S.pointMeta, marginTop: 0, opacity: 0.55 } },
            t("已选 {count} 个模型", { count: current.length }),
          ),
        );
      };

      /**
       * 某档的思考强度说明（**只读**，没有可选控件）。
       *
       * 强度按档固定推导（DEC-121）：关键档取该模型公布的最高档、常规档跟随
       * 默认、工具档优先 off / low。推导结果由服务端 `taskTierInfo.effortPlan`
       * 下发——前端不再自己推一遍，否则界面显示的和实际生效的可能不是一个值。
       * 这里只显示「这一档用哪种策略」+ 每条已勾选路由解析出来的具体强度。
       */
      const effortInfo = (tier) => {
        const plan = view.taskTierInfo?.effortPlan?.[tier.id];
        const mode = typeof plan?.mode === "string" ? plan.mode : tier.effortMode;
        const label = TASK_TIER_EFFORT_LABELS[mode] ?? mode;
        const current = Array.isArray(draft[tier.modelsKey]) ? draft[tier.modelsKey] : [];
        const routes = Array.isArray(plan?.routes) ? plan.routes : [];
        const resolved = routes
          .filter((item) => typeof item?.route === "string" && current.includes(item.route))
          .map((item) =>
            t("{route} → {effort}", {
              route: item.route,
              effort: typeof item.effort === "string" && item.effort.length > 0 ? item.effort : "跟随默认",
            }),
          );
        return h(
          "div",
          { style: { ...S.pointHint, marginTop: 0 } },
          h("span", { key: "task-tier-effort-label", style: S.badge }, t(label)),
          h(
            "div",
            { key: "task-tier-effort-routes", style: { ...S.pointMeta, marginTop: "4px", opacity: 0.7 } },
            resolved.length > 0 ? resolved.join("，") : t("选择模型后在这里显示实际强度"),
          ),
        );
      };

      const tierRows = TASK_TIER_ROWS.flatMap((tier) => [
        row(
          t("{title} · 模型组", { title: tier.title }),
          t(tier.modelsHint),
          modelsChecklist(tier),
          tier.modelsKey,
          invalidNote(tier.id),
        ),
        row(
          t("{title} · 思考强度", { title: tier.title }),
          t(tier.effortHint),
          effortInfo(tier),
          tier.effortField,
        ),
      ]);

      return [
        modeRow,
        timingRow,
        timingNote,
        confidenceRow,
        ...tierRows,
        h(
          "div",
          { key: "task-tier-footnote", style: { ...S.pointHint, marginTop: "8px" } },
          "决策模型只在已配置且当前可用的路由中选择；三档模型组都为空时本功能完全不参与。观察模式只记录判断，不切换模型。",
        ),
      ];
    }
