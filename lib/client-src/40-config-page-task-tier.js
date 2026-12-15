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
     * 全部字段都走既有的自动保存链路：文本域改动防抖落盘、失焦立即落盘，
     * 下拉与分段控件选完即存；参与模式走 /decisions 的 pointsDraft。
     * ============================================================ */

    const TASK_TIER_ROWS = [
      {
        id: "critical",
        title: "关键/攻坚任务",
        modelsKey: "taskTierCriticalModels",
        effortKey: "taskTierCriticalEffort",
        modelsHint:
          "需要强推理、复杂拆解或高可靠结论的任务：架构设计、疑难排障、关键改动、跨文件重构。每行一条 provider/model，决策模型从组内选一条。",
        effortHint: "该档路由使用的思考强度（如 low / medium / high / max）；留空跟随模型默认。",
      },
      {
        id: "regular",
        title: "常规任务",
        modelsKey: "taskTierRegularModels",
        effortKey: "taskTierRegularEffort",
        modelsHint:
          "日常的编码、修改、解释与查询，需要普通的思考能力。每行一条 provider/model，决策模型从组内选一条。",
        effortHint: "该档路由使用的思考强度；留空跟随模型默认。",
      },
      {
        id: "tool",
        title: "工具任务",
        modelsKey: "taskTierToolModels",
        effortKey: "taskTierToolEffort",
        modelsHint:
          "执行已经决定好的动作、格式整理、机械性读写等，对思考能力要求很低。每行一条 provider/model，决策模型从组内选一条。",
        effortHint: "该档路由使用的思考强度；留空跟随模型默认。",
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

    const TASK_TIER_REASONS = {
      "no-llm": "宿主没有可用的模型目录服务",
      "unknown-provider": "provider 未注册",
      "unknown-model": "模型不可用",
      "effort-unsupported": "该模型不提供这个思考强度",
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
          "为关键/攻坚、常规、工具三档任务各配一个模型组与思考强度；决策模型判定当前任务类别并在该档模型组里选一条路由，把当前会话切到那条模型。",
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

      /** 某档的思考强度下拉：选项来自服务端按该档可用路由汇总的 effort 清单，并保留当前值。 */
      const effortSelect = (tier) => {
        const current = typeof draft[tier.effortKey] === "string" ? draft[tier.effortKey] : "";
        const serverOptions = view.taskTierInfo?.effortOptions?.[tier.id];
        const options = Array.isArray(serverOptions) ? [...serverOptions] : [];
        if (current.length > 0 && !options.includes(current)) options.push(current);
        return h(
          "select",
          {
            style: { ...S.input, minWidth: "170px", flex: "none" },
            value: current,
            disabled: busy !== "",
            onChange: (event) => {
              const next = { ...draft, [tier.effortKey]: event.target.value };
              setDraft(next);
              scheduleSave({ draft: next }, true);
            },
          },
          h("option", { key: "", value: "" }, "跟随模型默认"),
          ...options.map((id) => h("option", { key: id, value: id }, id)),
        );
      };

      /** 某档的模型组文本域：每行一条 `provider/model`；草稿保留原始行，提交时才去空行。 */
      const modelsTextarea = (tier) => {
        const current = Array.isArray(draft[tier.modelsKey]) ? draft[tier.modelsKey] : [];
        return h("textarea", {
          style: { ...S.input, minHeight: "78px", resize: "vertical", lineHeight: 1.6 },
          rows: 3,
          spellCheck: false,
          placeholder: "provider/model（每行一条）",
          value: current.join("\n"),
          disabled: busy !== "",
          onChange: (event) => {
            const next = { ...draft, [tier.modelsKey]: event.target.value.split("\n") };
            setDraft(next);
            scheduleSave({ draft: next });
          },
          onBlur: () => scheduleSave(null, true),
        });
      };

      const tierRows = TASK_TIER_ROWS.flatMap((tier) => [
        row(
          t("{title} · 模型组", { title: tier.title }),
          t(tier.modelsHint),
          modelsTextarea(tier),
          tier.modelsKey,
          invalidNote(tier.id),
        ),
        row(
          t("{title} · 思考强度", { title: tier.title }),
          t(tier.effortHint),
          effortSelect(tier),
          tier.effortKey,
        ),
      ]);

      return [
        modeRow,
        timingRow,
        ...tierRows,
        h(
          "div",
          { key: "task-tier-footnote", style: { ...S.pointHint, marginTop: "8px" } },
          "决策模型只在已配置且当前可用的路由中选择；三档模型组都为空时本功能完全不参与。观察模式只记录判断，不切换模型。",
        ),
      ];
    }
