        // 4.5) 裁决统计：allow / ask / reject。
        //
        // 与上面的用量统计是**两套口径**：用量回答「钱花在哪」，裁决回答
        // 「模型到底拦下了多少、惊动了用户多少次」。两者不能互相换算——
        // 一次降级没有裁决却花了时间，一次缓存命中的裁决照常计入却没花钱。
        outcomes !== null && (outcomes.decided > 0 || outcomes.none > 0)
          ? statsSection(
              "verdicts",
              "裁决统计（allow / ask / reject）",
              [
              h(
                "p",
                { className: "de-stats__sub" },
                "决策模型的裁决结果：放行 = 动作照常进行；询问 = 升级人工确认；拦截 = 动作被拦下。",
              ),
              /**
               * 裁决构成条：三格占比一眼可见。
               *
               * 放在卡片**之后**：卡片给的是三个绝对数（要核对具体数字时
               * 看它），这条给的是三者的**比例形状**（要判断「是不是被拦
               * 得太多」时看图）。先数字后形状，符合「先核对再判断」的顺序。
               *
               * 「未裁决」刻意不进这条：它不是第四种裁决结果，而是
               * 「这次根本没产生裁决」（降级、答案形状不符）。把它和
               * allow/ask/reject 拼成一条 100% 的条，会让「降级很多」
               * 看起来像「模型总是在拦/放」，那是两种完全不同的状况。
               */
              charts !== null && outcomes.decided > 0
                ? h(
                    "div",
                    { className: "de-stats__charts" },
                    renderOutcomeBar(charts, outcomes),
                  )
                : null,
              h(
                "div",
                { className: "de-stats__metrics" },
                ...[
                  { label: "放行 allow", value: outcomes.allow, tone: "allow" },
                  { label: "询问 ask", value: outcomes.ask, tone: "ask" },
                  { label: "拦截 reject", value: outcomes.reject, tone: "reject" },
                  { label: "未裁决", value: outcomes.none },
                ].map((item) =>
                  statsMetric({ key: item.label, label: item.label, value: groupDigits(item.value), tone: item.tone }),
                ),
              ),
              // 按决策点分：哪个点在拦、在问，一目了然。
              outcomePoints.length > 0
                ? statsTable(
                    "outcome-points",
                    h(
                      "table",
                      { className: "de-stats__table" },
                      h(
                        "thead",
                        null,
                        h(
                          "tr",
                          null,
                          h("th", { className: "de-stats__th de-stats__th--name" }, "决策点"),
                          h("th", { className: "de-stats__th" }, "放行"),
                          h("th", { className: "de-stats__th" }, "询问"),
                          h("th", { className: "de-stats__th" }, "拦截"),
                          h("th", { className: "de-stats__th" }, "未裁决"),
                        ),
                      ),
                      h(
                        "tbody",
                        null,
                        ...outcomePoints.map((point) =>
                          h(
                            "tr",
                            { key: `outcome/${point.point}` },
                            h("td", { className: "de-stats__td de-stats__td--name" }, pointLabels[point.point] ?? point.point),
                            h("td", { className: "de-stats__td" }, groupDigits(point.allow)),
                            h("td", { className: "de-stats__td" }, groupDigits(point.ask)),
                            h("td", { className: "de-stats__td" }, groupDigits(point.reject)),
                            h("td", { className: "de-stats__td" }, groupDigits(point.none)),
                          ),
                        ),
                      ),
                    ),
                  )
                : null,
              // 漏登记的裁决必须显式提示：否则它只是让数字**偏小**，
              // 而偏小的数字看着仍然合理——这是最难自查的一类错。
              outcomes.otherVerdictCount > 0
                ? statsNotice(
                    "warn",
                    t("有 {count} 条裁决未归类：", { count: groupDigits(outcomes.otherVerdictCount) })
                      + outcomes.otherVerdicts.map((item) => t("{verdict}（{count}）", { verdict: item.verdict, count: groupDigits(item.count) })).join(t("、"))
                      + t("。这是新增决策点或裁决词后忘了登记导致的。"),
                    "unclassified",
                  )
                : null,
              ],
            )
          : null,
        // 5) 横向对比。区间内没有记录时说明原因，
        //    而不是显示一张空表让人以为统计坏了。
        rows.length > 0
          ? statsSection(
              "compare",
              "横向对比（provider × model）",
              [
              /**
               * 排序条：谁花得多、一眼可见（表格之前）。
               *
               * 为什么用「次数」而不是 token：行数一多（十几个组合很常见），
               * 横向条的标签会挤在一起；次数是最短、量级最同质的指标，
               * 排出来的长度差最容易读。token 的绝对值跨模型差好几个数量级，
               * 画在同一根轴上会让小模型缩成看不见的一根线。
               *
               * 只取前 8 个：多出来的会让条形密到读不出标签，而**表格里
               * 全都在**——图表负责「看出头部」，表格负责「查具体值」。
               */
              charts !== null && rows.length > 0
                ? h(
                    "div",
                    { className: "de-stats__charts" },
                    renderRanking(
                      charts,
                      [...rows]
                        .sort((a, b) => Number(b.requests ?? 0) - Number(a.requests ?? 0))
                        .slice(0, 8)
                        .map((row) => ({
                          label: `${comboName(row)} · ${row.model}`,
                          value: Number(row.requests ?? 0),
                        })),
                      {
                        label: "请求次数对比",
                        summary: t("前 {count} 个组合的请求次数对比", { count: Math.min(8, rows.length) }),
                      },
                    ),
                  )
                : null,
              statsTable(
                "compare-rows",
                h(
                  "table",
                  { className: "de-stats__table" },
                  h(
                    "thead",
                    null,
                    h(
                      "tr",
                      null,
                      h("th", { className: "de-stats__th de-stats__th--name" }, "provider / model"),
                      ...compareColumns.map((column) => sortableTh(column, filter, setFilter)),
                      // 缓存命中单独给出：它是本插件优化的直接来源，
                      h("th", { className: "de-stats__th", key: "cached" }, "命中缓存"),
                    ),
                  ),
                  h(
                    "tbody",
                    null,
                    ...rows.map((row) =>
                      h(
                        "tr",
                        { key: `${row.provider}/${row.model}` },
                        h(
                          "td",
                          { className: "de-stats__td de-stats__td--name" },
                          h("div", null, comboName(row)),
                          h("div", { className: "de-stats__td--sub" }, row.model),
                        ),
                        h("td", { className: "de-stats__td" }, groupDigits(row.requests)),
                        h("td", { className: "de-stats__td" }, groupDigits(row.inputTokens)),
                        h("td", { className: "de-stats__td" }, groupDigits(row.outputTokens)),
                        h("td", { className: "de-stats__td" }, formatMs(row.durationMs)),
                        h("td", { className: "de-stats__td" }, formatMs(row.avgDurationMs)),
                        h("td", { className: "de-stats__td" }, groupDigits(row.cached)),
                      ),
                    ),
                  ),
                ),
              ),
              ],
            )
          : customIncomplete
            ? statsNotice("plain", "请填写完整的起止时间。", "custom-incomplete")
            : stats === null
              ? statsNotice("plain", "正在读取统计…", "stats-loading")
              : statsNotice(
                  "plain",
                  "该时间范围内没有统计记录。统计从插件记录决策请求时开始累积。",
                  "stats-empty",
                ),
