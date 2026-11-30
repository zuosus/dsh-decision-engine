    /**
     * 分组元数据：id → { title, tone }，同时是四个配置 tab 的标题与 id。
     *
     * tone 决定正文竖线的颜色，四组各一色：
     *   business（连接方式）/ warn（守卫行为）/ success（记录与展示）/ neutral（模型与统计）。
     *
     * 为什么最后一组是 neutral 而不是第四种色：四组里三组已经是
     * 「强调 / 警示 / 正向」这三档语义色，再加一档等于把颜色当成
     * 装饰。第四组是「调优与诊断」，中性最贴切——它的颜色不该读成
     * 任何一种状态。
     */
    const SECTION_META = {
      connection: { title: "连接方式", tone: "business" },
      guard: { title: "守卫行为", tone: "warn" },
      record: { title: "记录与展示", tone: "success" },
      model: { title: "模型与统计", tone: "neutral" },
    };


