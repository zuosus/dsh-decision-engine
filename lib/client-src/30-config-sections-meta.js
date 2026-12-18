    /**
     * 分组元数据：id → { title, tone }，同时是各配置 tab 的标题与 id。
     *
     * tone 决定正文竖线的颜色：
     *   business（连接方式）/ warn（守卫行为）/ success（记录与展示）/ neutral（模型与统计、任务档位）。
     *
     * 为什么后两组是 neutral 而不是新色：前三组已经是
     * 「强调 / 警示 / 正向」这三档语义色，再加新色等于把颜色当成
     * 装饰。模型与统计、任务档位都属于「调优与诊断」，中性最贴切。
     */
    const SECTION_META = {
      connection: { title: "连接方式", tone: "business" },
      guard: { title: "守卫行为", tone: "warn" },
      record: { title: "记录与展示", tone: "success" },
      model: { title: "模型与统计", tone: "neutral" },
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


