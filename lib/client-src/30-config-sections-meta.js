    /**
     * 分组元数据：id → { title, tone }，同时是各配置 tab 的标题与 id。
     *
     * tone 保留为分组语义 class 标识（de-cfg__section--<tone>）；DEC-146 起
     * 正文不再画左侧竖线，它只作为结构钩子：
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
