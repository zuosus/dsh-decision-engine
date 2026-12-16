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
     * 思考强度词汇表状态（DEC-128）→ 一行短标签。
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
      published: "强度已公布",
      pending: "已探测，待应用",
      unverified: "已接受，未验证",
      none: "无可用强度",
      unprobed: "强度未探测",
      stale: "强度证据已过期",
      inapplicable: "只能跟随默认",
    };

    /** 状态 → 颜色（沿用配置页既有语义令牌，缺失时回退到中性色）。 */
    const EFFORT_STATUS_TONES = {
      published: "var(--de-muted, var(--dsw-alias-label-secondary, GrayText))",
      pending: "var(--dsw-alias-state-business-primary, Highlight)",
      unverified: "var(--dsw-alias-state-warn-primary, #d9822b)",
      none: "var(--de-muted, var(--dsw-alias-label-secondary, GrayText))",
      unprobed: "var(--de-muted, var(--dsw-alias-label-secondary, GrayText))",
      stale: "var(--dsw-alias-state-warn-primary, #d9822b)",
      inapplicable: "var(--de-muted, var(--dsw-alias-label-secondary, GrayText))",
    };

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
