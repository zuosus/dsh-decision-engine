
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
      // DEC-150：模型信息（宿主模型目录 + 档位自检）异步加载；其余配置项不等它。
      const modelInfoStatus = props.modelInfoStatus ?? { phase: "idle", generation: -1, error: "" };
      const retryModelInfo = typeof props.retryModelInfo === "function" ? props.retryModelInfo : undefined;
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
      // 还没有任何目录数据（/status 只给了 modelInfo.loading）：显示读取中/失败，
      // 不能把「没读到」说成「宿主没有模型目录服务」。
      const catalogPending = view.modelCatalog === null || view.modelCatalog === undefined;
      const modelInfoLoading = modelInfoStatus.phase === "loading" || modelInfoStatus.phase === "idle" || view.modelInfo?.loading === true;
      const modelInfoFailed = modelInfoStatus.phase === "error";
      const modelInfoError = modelInfoStatus.error || view.modelInfo?.error || "";
      /** 模型信息读取中 / 失败占位（带重试）；就绪后返回 null。 */
      const renderModelInfoState = () => {
        if (!catalogPending) return null;
        if (modelInfoFailed) {
          return h(
            "div",
            { className: "de-task-tier__state", "data-state": "error", role: "alert", key: "task-tier-model-info-error" },
            h("div", { className: "de-task-tier__state-title" }, t("读取模型目录失败")),
            h("div", { className: "de-task-tier__state-text" }, tr(modelInfoError) || t("未知错误")),
            typeof retryModelInfo === "function"
              ? h("button", { type: "button", className: "de-task-tier__retry", onClick: () => void retryModelInfo() }, t("重试"))
              : null,
          );
        }
        if (!modelInfoLoading) return null;
        return h(
          "div",
          { className: "de-task-tier__state", "data-state": "loading", role: "status", "aria-live": "polite", key: "task-tier-model-info-loading" },
          h("div", { className: "de-task-tier__state-text" }, t("正在读取模型目录…")),
        );
      };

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
        // DEC-150：还没读到目录时给读取中/失败占位，不误报「宿主没有目录服务」；
        // 模型组里已选的路由仍以警告列出，用户可取消（草稿来自 /status，不依赖目录）。
        if (catalogPending) {
          // 目录没到之前不能判断「哪些已选路由不在目录里」——不能拿没读到当不存在。
          return h(
            "div",
            { className: "de-task-tier__models-pending", key: "task-tier-models-pending" },
            h(
              "div",
              { className: "de-task-tier__count" },
              t("已选 {count} 个模型", { count: current.length }),
            ),
            renderModelInfoState(),
          );
        }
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
          renderEffortActions({ current, catalogModels, busy, h, t, S, runEffortAction, catalogPending }),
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
