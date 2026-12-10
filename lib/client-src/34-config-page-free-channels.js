      /**
       * 免费模型通道（DEC-099）：服务端可一次下发多条，逐条测速、默认用最快的，
       * 用户也可以手动固定某一条。
       *
       * 为什么单独成一个分片：这段是一整行**可交互**控件（一排按钮 + 每条自己的
       * 测速结论），放进 34 号分片会让它超过 500 行预算（见 AI_CODING 的文件
       * 尺寸约束）。它与「连接方式」那一组的其它行没有共享状态，只读
       * `view.serverProvider.candidates` 与草稿，因此可以干净地切出来。
       *
       * 只有一条通道时返回 null：没有「选哪条」的问题，摆出来只会让人以为
       * 有什么需要决定的。老载荷（只有一份配置）因此与改动前逐字一致。
       *
       * 依赖显式传入而不是闭包捕获：本分片与 34 号分片共享同一个 factory
       * 作用域，但 `view` / `draft` / `scheduleSave` 等是 34 号那一层
       * `connectionItems` 数组里的局部名字。靠闭包「刚好能看见」会让这段代码
       * 在别人重排分片时静默变成 ReferenceError（提取时真踩过一次）。
       *
       * @param deps.view - `/status` 回显。
       * @param deps.draft - 当前草稿。
       * @param deps.busy - 正在进行的操作（非空时禁用按钮）。
       * @param deps.setDraft - 写草稿。
       * @param deps.scheduleSave - 排队落盘 `(partial, immediate)`。
       * @param deps.row - `configRow` 的本地别名。
       * @returns 一行 `configRow`，或 null（不显示）。
       */
      const freeChannelRow = ({ view, draft, busy, setDraft, scheduleSave, row }) => {
        const sc = view.serverProvider?.candidates ?? {};
        const items = Array.isArray(sc.items) ? sc.items : [];
        if (draft.serverProvider !== true) return null;
        if (items.length < 2) return null;
        const activeId = typeof sc.activeId === "string" ? sc.activeId : "";
        const chosenId = typeof draft.freeModelCandidate === "string" ? draft.freeModelCandidate : "";
        /** 一条通道的按钮文案：地址末段 + 测速结论。 */
        const labelOf = (item) => {
          // 地址太长了放不进按钮：只取 host（去掉协议与路径）。
          const host = String(item.baseUrl ?? "").replace(/^[a-z]+:\/\//i, "").replace(/\/.*$/, "");
          const short = host.length > 0 ? host : item.id;
          // 测速结论优先显示延迟（用户最关心「多快」）。但**没有延迟时分档位说清原因**：
          // 一条「测过且失败」的通道显示「未测速」是最误导人的——用户会以为它只是
          // 还没轮到，实际上插件已经明确判它不可用。档位作为悬浮说明仍然保留。
          let speed;
          if (typeof item.latencyMs === "number") speed = formatMs(item.latencyMs);
          else if (item.tier === "failed") speed = t("失败");
          else if (item.tier === "unknown") speed = t("未测速");
          else speed = tierLabelOf(item.tier);
          // trial 的答案（DEC-117）：`trial` 档的含义是「端点答得出题」，而答案
          // 是多少只有这里能看见。低于 0.5 时按钮上加一个 ⚠——一道答案确定
          // 为真的题答得很低，说明这条通道能答题但可能答不准，与「不可用」不同，
          // 也与「好用」不同，只有看图的人能判断该不该用。
          const answer = typeof item.answer === "number" ? item.answer : undefined;
          const low = answer !== undefined && answer < 0.5;
          return { short, speed, answer, low };
        };
        const grid = h(
          "div",
          {
            className: "de-cfg__model-grid",
            role: "group",
            "aria-label": t("免费模型通道"),
            key: "free-candidates",
          },
          // 「自动」永远是第一个：它表达「我不选，用最快的」——那正是默认值
          // （空串），也是用户想撤销手动选择时的唯一出口。
          h(
            "button",
            {
              type: "button",
              key: "auto",
              "aria-pressed": chosenId === "",
              disabled: busy !== "",
              onClick: () => {
                const next = { ...draft, freeModelCandidate: "" };
                setDraft(next);
                scheduleSave({ draft: next }, true);
              },
              title: t("自动：用测速最快的那条（当前是 {id}）", { id: activeId || t("未测速") }),
            },
            h("span", { key: "n" }, t("自动（最快）")),
          ),
          ...items.map((item) => {
            const { short, speed, answer, low } = labelOf(item);
            return h(
              "button",
              {
                type: "button",
                key: item.id,
                "aria-pressed": item.id === chosenId,
                disabled: busy !== "",
                onClick: () => {
                  const next = { ...draft, freeModelCandidate: item.id };
                  setDraft(next);
                  scheduleSave({ draft: next }, true);
                },
                // 悬浮提示给全量信息：完整地址、模型、延迟、档位、是不是最快。
                title: [
                  item.baseUrl,
                  item.model.length > 0 ? t("模型 {model}", { model: item.model }) : t("模型：服务端默认"),
                  item.keyHint.length > 0 ? t("密钥 {hint}", { hint: item.keyHint }) : "",
                  typeof item.latencyMs === "number"
                    ? t("测速 {ms}", { ms: formatMs(item.latencyMs) })
                    : tierLabelOf(item.tier),
                  t("档位 {tier}", { tier: tierLabelOf(item.tier) }),
                  answer === undefined
                    ? ""
                    : low
                      ? t("试答答案偏低：{value}（能答出题，但可能答不准）", { value: formatScore(answer) })
                      : t("试答答案 {value}", { value: formatScore(answer) }),
                  item.fastest === true ? t("（最快）") : "",
                ]
                  .filter((part) => part.length > 0)
                  .join(" · "),
              },
              // 主机名 + 延迟：一眼能比较，不必逐个悬浮去看。
              h("span", { className: "de-cfg__provider-grid-name", key: "n" }, short),
              h(
                "span",
                {
                  className: "de-cfg__provider-grid-key",
                  key: "s",
                  style: item.tier === "failed" ? { color: "#f87171", opacity: 1 } : undefined,
                },
                `${item.fastest === true ? `${speed} ★` : speed}${low ? " ⚠" : ""}`,
              ),
            );
          }),
        );
        /** 说明行：讲清「现在用的是哪条、为什么」，以及用户选的那条是否还在。 */
        const summary = (() => {
          // 当前在用的那条若答案偏低，摘要里必须说出来：⚠ 标记只在按钮上，
          // 用户不悬浮就不知道为什么亮着它（DEC-117）。
          const active = items.find((item) => item.id === activeId);
          const lowNote =
            active !== undefined && typeof active.answer === "number" && active.answer < 0.5
              ? ` · ${t("试答答案偏低：{value}（能答出题，但可能答不准）", { value: formatScore(active.answer) })}`
              : "";
          if (sc.chosenMissing === true) {
            // 用户选的通道被服务端下线了：必须说出来，否则他会以为选择生效了。
            return t("你选的通道已不在下发列表中，已自动改用最快的一条（{id}）", {
              id: activeId || t("未测速"),
            }) + lowNote;
          }
          if (chosenId.length > 0) {
            return t("已固定使用 {id}；点「自动」改为按测速选最快的", { id: activeId || chosenId }) + lowNote;
          }
          if (sc.probing === true) return t("正在测速…（ping / 列模型 / 试答一道题）");
          if (sc.probedAt > 0) {
            return t("自动：当前用最快的一条（{id}）· 测速于 {time}", {
              id: activeId || t("未测速"),
              time: formatLocalMs(sc.probedAt),
            }) + lowNote;
          }
          return t("自动：尚未测速，先用下发列表的第一条；点「重新获取」可立即测速");
        })();
        return row(
          "免费模型通道",
          summary,
          null,
          "freeModelCandidate",
          t("逐条测速（ping / 列模型 / 试答一道题），默认用最快的；也可手动固定某一条"),
          grid,
        );
      };

