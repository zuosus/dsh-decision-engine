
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
     * 三档模型组的 segmented control（DEC-142）。
     *
     * 复用配置页既有 .de-cfg__seg 分段控件：三等分、aria-pressed 选中态。
     * 每个 segment 通过 aria-controls 指向对应页面；切换只改本地展示状态，
     * 不读写配置，也不触发保存。
     */
    function taskTierSegmentedControl({ tiers, activeTier, h, t, onSelect }) {
      return h(
        "div",
        {
          className: "de-cfg__seg de-cfg__seg--block de-task-tier__seg",
          role: "group",
          "aria-label": t("任务档位模型组"),
          "data-tier-segmented": "true",
        },
        ...tiers.map((tier) =>
          h(
            "button",
            {
              type: "button",
              key: `tier-seg-${tier.id}`,
              id: `de-task-tier-tab-${tier.id}`,
              className: "de-cfg__seg-item",
              "data-tier-tab": tier.id,
              "aria-pressed": activeTier === tier.id,
              "aria-controls": `de-task-tier-panel-${tier.id}`,
              // 自指按钮会覆盖读屏名；挂到内部文字 span 上，既满足唯一可解析
              // 的 aria-labelledby，又保留每段自己的名字（不是共享组名）。
              "aria-labelledby": `de-task-tier-tab-label-${tier.id}`,
              onClick: () => onSelect(tier.id),
            },
            h("span", { id: `de-task-tier-tab-label-${tier.id}`, key: "label" }, t(tier.segmentLabel)),
          ),
        ),
      );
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
