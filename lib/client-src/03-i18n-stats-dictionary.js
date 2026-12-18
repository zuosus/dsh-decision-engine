    /** i18n:stats —— 统计页（表头、口径说明、区间、裁决分账）。 */
    const EN_STATS = {
      // —— 表头 ——
      "未知（历史）": "Unknown (legacy)",
      "次数": "Calls",
      "总耗时": "Total time",
      "均耗时": "Avg time",
      "实际 input（观察）": "Actual input (observe)",

      "实际 output（观察）": "Actual output (observe)",

      "实际耗时（观察）": "Actual time (observe)",
      "请求次数": "Requests",
      "命中缓存": "Cache hits",
      "均耗时（真实请求）": "Avg time (real requests)",
      // —— 页面标题与说明 ——
      "用量统计与对比": "Usage & comparison",
      // 区块标题（DEC-085：统计页的区块与配置页的分组同一套节奏）
      "汇总": "Summary",
      "走势": "Trend",
      "口径说明": "Method",
      "重新读取": "Reload",
      "按 provider × model 独立统计；区间为左闭右开，相邻范围不会重复计入。": "Counted separately per provider × model; ranges are half-open, so adjacent ranges never double-count.",
      "时间范围": "Time range",
      "正在读取可选范围…": "Reading available ranges…",
      "至": "to",
      // —— 裁决统计 ——
      "裁决统计（allow / ask / reject）": "Verdicts (allow / ask / reject)",
      "决策模型的裁决结果：放行 = 动作照常进行；询问 = 升级人工确认；拦截 = 动作被拦下。": "Decision-model verdicts: allow = the action proceeds; ask = escalated to a human; reject = the action is stopped.",
      "放行 allow": "allow",
      "询问 ask": "ask",
      "拦截 reject": "reject",
      "未裁决": "Undecided",
      "决策点": "Decision point",
      "放行": "Allow",
      "询问": "Ask",
      "拦截": "Reject",
      "。这是新增决策点或裁决词后忘了登记导致的。": ". This happens when a new decision point or verdict word is added without registering it.",
      "横向对比（provider × model）": "Side by side (provider × model)",
      "请填写完整的起止时间。": "Fill in both the start and end time.",
      "正在读取统计…": "Reading statistics…",
      "该时间范围内没有统计记录。统计从插件记录决策请求时开始累积。": "No records in this range. Statistics accumulate once the plugin starts recording decision requests.",
      "按决策点分账": "Breakdown by decision point",
      "provider 按模型名反推（Kev/SemIf→硅基流动），未知模型保留未知；但 output token 与耗时基线仍是推算值，耗时基线取同组真实请求的均值。": "The provider is inferred from known model names (Kev/SemIf→SiliconFlow); unknown models remain unknown. Output tokens and the time baseline are still estimated, with the time baseline taken from the mean of real requests in the same group.",
      // —— 服务端下发的区间标签 ——
      "当日": "Today",
      "本周": "This week",
      "本月": "This month",
      "本年": "This year",
      "自定义": "Custom",
      // —— 图表（统计页）——
      "走势": "Trend",
      "请求次数对比": "Requests compared",
      "裁决构成": "Verdict mix",
      "小时": "hour",
      "天": "day",
      "月": "month",
      "本区间没有裁决记录": "No verdicts in this range",
      "input token": "input tokens",
      "output token": "output tokens",
      "请求次数": "Requests",
      // 走势图的线型说明（只在区间里有未来段时出现，见 renderTrend）。
      "虚线段是区间内还没到的时间，不计入读数。": "The dashed segment is time inside the range that has not arrived yet, so it takes no part in the readings.",
    };

