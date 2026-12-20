    /**
     * 配置页：仿照内置 dsh-rewind-plugin 的卡片布局——
     * 每行左侧是「标题 + 灰色说明」，右侧是控件。
     *
     * **改完即保存，没有「保存」按钮**：
     *   - 开关 / 下拉 / 分段控件：点一下就落盘；
     *   - 文本框（地址、请求头）：停手 `AUTOSAVE_DELAY_MS` 后落盘，失焦立刻落盘；
     *   - API Key：失焦或回车才落盘（见 `commitKey`）。
     * 落盘状态显示在底部一行（保存中 / 已保存 / 失败原因 + 重试），
     * 取代了原来那个按钮。
     *
     * 数据全部走本插件自己的 `/api/decision-engine/*`，**不用** settings 服务
     *（旧插件死在 `settings.installSection` 上）。落盘即改写 config.yml。
     *
     * @param props - 槽位属性；`view === "summary"` 时只渲染一行摘要文本。
     */
    function DecisionEnginePage(props) {
      const [status, setStatus] = react.useState(null);
      // 密钥输入按 provider 分槽（键 = provider id）：切到别的 provider 时，
      // 这一格不该带过去，否则容易把 A 的 key 存到 B 名下。槽位不预置名单——
      // 读的时候一律 `?? ""`，新增 provider 不必再改这里。
      const [keyInputs, setKeyInputs] = react.useState({});
      const [busy, setBusy] = react.useState("");
      const [msg, setMsg] = react.useState(null);
      const [loading, setLoading] = react.useState(true);
      // 草稿初值是 null（= 还没有用户改动）。渲染时从服务端状态派生，
      // 而不是在这里写一份硬编码默认：否则「status 已回来但 useEffect 还没跑」
      // 的那一帧会显示错的值（例如把 custom 显示成 systemone）。
      const [draftState, setDraft] = react.useState(null);
      // provider 草稿：与主配置分开保存，因为 custom 的五个字段是「先填后切」，
      // 混进主 draft 会让「只切 provider」也顺手把没填完的 custom 值写进去。
      const [providerDraftState, setProviderDraft] = react.useState(null);
      // 保存位置：credentials（默认）| config
      const [storageDraft, setStorageDraft] = react.useState(null);
      // 服务端校验失败的原因（如 base URL 非法）单独展示，与「已保存」区分。
      const [providerError, setProviderError] = react.useState("");
      // 可选模型列表：从 /models 拉取（只含决策端点真正接受的模型）。
      const [models, setModels] = react.useState([]);
      const [modelsState, setModelsState] = react.useState("idle");
      // 决策点：元数据与实测分账都由服务端下发，前端不硬编码清单。
      const [decisions, setDecisions] = react.useState(null);
      // 待保存的模式改动（id → mode）；null 表示该行未改动，沿用服务端值。
      const [pointsDraft, setPointsDraft] = react.useState({});
      // ---- 统计与对比 ----
      // 统计结果：null = 还没拉过；对象 = 拉到了（区间内可能没数据）。
      const [stats, setStats] = react.useState(null);
      // 统计请求的失败原因。
      const [statsError, setStatsError] = react.useState("");
      // 当前统计的筛选条件：范围预设 + 自定义起止 + 排序。
      // 用一个对象存，改动时整体替换——比六个独立 state 好管。
      const [statsFilter, setStatsFilter] = react.useState({
        preset: "today",
        start: "",
        end: "",
        sort: "inputTokens",
        dir: "desc",
      });
      /**
       * 当前 tab：四个配置分组 + 统计。
       *
       * 原本 config 是一个大 tab，里面挂着四个可折叠分组；现在四组各自
       * 是一级 tab（connection / guard / record / model），与 stats 并列。
       * 五者都是页面级导航：点一下直接切内容，不必先展开再找。
       *
       * 初值 connection：它是第一次进来最可能要动的一组（连到哪儿）。
       */
      const [tab, setTab] = react.useState("connection");
      /**
       * 统计页的静态元数据（可选范围清单 + 标签），与每次查询的结果分开存。
       *
       * 分开存的原因：`stats` 在「自定义范围还没填完」时会被清成 null，
       * 如果预设清单也只从 `stats` 取，那一行的按钮会全部消失——用户既看不到
       * 可选范围，也切不回别的预设，被卡在自己没填完的表单里。
       * 清单与标签是不随查询变的元数据，拿到一次就该留着。
       */
      const [statsMeta, setStatsMeta] = react.useState({ presets: [], labels: {} });

      // 用 ref 保存「用户是否有未保存改动」，使 refresh 不因状态变化而重建。
      // 否则落盘时 setDirty(false) → refresh 换新引用 → useEffect 再跑一次，
      // 与 flush 里的 setStatus 竞争，可能用旧值把刚保存的开关覆盖回去（表现为回弹）。
      const dirtyRef = react.useRef(false);
      const savingRef = react.useRef(false);
      /** 最近一次 status 的同步镜像：refresh 只在「从未拿到过状态」时置 loading（DEC-150）。 */
      const statusRef = react.useRef(null);
      statusRef.current = status;
      // 落盘状态：null（无提示）| "saving" | "saved" | { error }。取代原来的保存按钮。
      const [saveState, setSaveState] = react.useState(null);
      /**
       * 图表模块就绪状态（见 loadCharts）。
       *
       * 同样放在所有 useState 的**末尾**（理由见上一条）：测试按
       * 「第 n 个 useState」注入状态，插在中间会把既有槽位全部挪位。
       * 这是本次改动唯一新增的状态槽位，排在最后，既有槽位序号不变。
       *
       * 初值不是 `null` 而是当前已加载的模块：用户切走再切回统计页时，
       * 分块早已缓存，直接拿到模块即可，不必再经历一次 loading。
       */
      const [chartsReady, setChartsReady] = react.useState(() => chartsModule);
      /**
       * 圆环里被**手动隐藏**的决策点 id 集合。
       *
       * 为什么需要这个功能：「工具授权」这类决策点常年占 95% 以上，圆环上
       * 它一格吃掉几乎整个圆周，其余几个点挤成一条几像素的细边——于是
       * 「它们之间的相对比例」这件事在图上彻底读不出来。隐藏掉那个巨无霸后，
       * 剩下的点会**重新归一化**（各自占比按剩余总量算），彼此的比例才看得清。
       *
       * 存的是「被排除的」而不是「被选中的」：默认全显示，用户点掉不想看的
       * 那一个。若存「被选中」，区间换了、决策点集合变了时默认值就会变成
       * 「什么都不显示」——那是一屏空白，而不是一份正常的图。
       *
       * 为什么是 Set 而不是数组：判断「这个点是否隐藏」在每次渲染里对每个
       * 决策点各做一次，数组的 includes 是线性查找；Set 的 has 是常数级。
       */
      const [hiddenPoints, setHiddenPoints] = react.useState(() => new Set());

      /**
       * 走势图的**当前点读数**（hover 移动 / 点击钉住时更新）。
       *
       * 为什么需要它自己一份状态：交互版图型把「当前是第几个点」放在**组件
       * 内部**，外部拿不到——只能通过 `onActive` / `onSelect` 回调把值带出来。
       * 没有这块读数，交互就只剩下一根会动的线：读者看到高亮圆点，却不知道
       * 那个点是多少。
       *
       * 存成 `{ label, value, index }` 而不是裸数字：要显示的是「14时 · 128 次」，
       * 时间标签与数值必须一起带出来。
       */
      const [trendReadout, setTrendReadout] = react.useState(null);

      /**
       * 「危险权限申请」开关的风险提示是否打开（DEC-089）。
       *
       * 为什么它必须是一个独立的渲染状态，而不是借用 `msg` 或草稿：对话框
       * 要在**开关真正落盘之前**拦住这次点击——用户点「取消」时开关必须还是
       * 关的、磁盘上也不该有任何改动。借草稿表达会让「取消」变成一次有值的
       * 保存，那正是「我只是想看看它说什么，结果被打开了」这类事故。
       *
       * 放在所有 useState 的**最末尾**（理由同 `chartsReady`）：
       * 渲染测试按「第 n 个 useState」注入状态，插在中间会把既有槽位全部挪位。
       */
      const [dangerConfirmOpen, setDangerConfirmOpen] = react.useState(false);

      /**
       * 「连续慢调用」的当前状态（DEC-090）。
       *
       * 形状与 `/slow-calls` 的响应一致：`{ active, streak, needed, thresholdMs,
       * lastDurationMs, sinceAt }`；`null` = 还没读到（此时**不显示**任何提示，
       * 而不是显示「一切正常」——没读到与确实没变慢是两件事）。
       *
       * 为什么放在所有 useState 的**最末尾**：渲染测试按「第 n 个 useState」
       * 注入状态，插在中间会把既有槽位全部挪位。
       */
      const [slowCalls, setSlowCalls] = react.useState(null);

      /**
       * 自定义 provider 列表草稿（无限多条）。
       *
       * 与 `providerDraft` 分开：那一个存的是「当前选中哪一家 + 老单槽
       * custom 的五个字段」，而这里存的是**整份列表**。混在一起的话，
       * 「编辑第 2 条」与「切换选中项」会互相覆盖。
       *
       * 初值 `null` = 还没被用户改动，渲染时从 `/status` 派生
       * （`customDraftFromStatus`），与 `draft` / `providerDraft` 同一套规则。
       *
       * 放在所有 useState 的**最末尾**：渲染测试按「第 n 个 useState」注入
       * 状态，插在中间会把既有槽位全部挪位。
       */
      const [customDraftState, setCustomDraft] = react.useState(null);

      /**
       * 任务档位页当前展示哪一档模型组（DEC-142）。
       *
       * 三档收进一个 segmented control，切换只是界面状态：默认先看关键/攻坚，
       * 不写配置、不触发保存。放在所有 useState 的**最末尾**（理由同
       * chartsReady）：渲染测试按「第 n 个 useState」注入状态，不能挪动既有槽位。
       */
      const [activeTaskTier, setActiveTaskTier] = react.useState("critical");

      /**
       * 模型信息（宿主模型目录 + 任务档位自检）的异步加载状态（DEC-150）。
       *
       * 形状：`{ phase: "idle" | "loading" | "ready" | "error", generation: number, error: string }`。
       * 模型目录与自检都要逐条问宿主模型，可能耗数秒；它们不再随 `/status` 同步下发，
       * 而是由这里单独拉 `/model-info`。其余配置项在 `/status` 回来后立刻渲染，不等它。
       * 放在所有 useState 的末尾：渲染测试按槽位注入状态，不能挪动既有槽位。
       */
      const [modelInfoStatus, setModelInfoStatus] = react.useState({ phase: "idle", generation: -1, error: "" });
      /** 每次拉取模型信息自增：只采纳最新一次请求的结果（重试/刷新时旧响应作废）。 */
      const modelInfoSeqRef = react.useRef(0);
      /** 组件是否仍挂着：卸载后到达的响应不再 setState。 */
      const aliveRef = react.useRef(true);
      react.useEffect(() => {
        aliveRef.current = true;
        return () => {
          aliveRef.current = false;
        };
      }, []);

      /**
       * 切换某个决策点在圆环里的显示/隐藏。
       *
       * 用新 Set 而不是就地 mutate：React 靠引用比较判断要不要重绘，
       * 就地 `add`/`delete` 会得到同一个引用，界面不更新（点了没反应）。
       */
      const togglePointHidden = react.useCallback((pointId) => {
        setHiddenPoints((previous) => {
          const next = new Set(previous);
          if (next.has(pointId)) next.delete(pointId);
          else next.add(pointId);
          return next;
        });
      }, []);
      // 切到统计页时确保图表分块已开始加载；加载完成（或失败）时重绘一次。
      //
      // 依赖 `tab`：没人打开统计页就不下载分块——那是「只有统计页用得上」
      // 的东西，在配置页提前下载等于让所有人为一个可能不打开的 tab 付费。
      react.useEffect(() => {
        if (tab !== "stats") return;
        if (chartsReady !== null) return;
        let alive = true;
        const unsubscribe = subscribeCharts((mod) => {
          if (alive === true) setChartsReady(mod);
        });
        // `require` 由 factory 注入，这里通过闭包拿到（见 apply 的 factory 参数）。
        void loadCharts(factoryRequire).then((mod) => {
          if (alive === true && mod !== null) setChartsReady(mod);
        });
        return () => {
          alive = false;
          unsubscribe();
        };
      }, [tab, chartsReady]);
      // 配置页样式表（tab 栏、线框按钮、语义色竖线）注进 document.head。
      //
      // 必须留在这里：这是**配置页唯一的注入点**。DEC-104 把折叠分组改成
      // 五个一级 tab 时，原来这个 effect 是和折叠状态绑在一起的，删折叠逻辑
      // 时连它一起删了，结果在真实宿主里整页退化成无样式的裸按钮（灰底、
      // 直角、徽标粘连）。单元测试跑在无 document 的 Node 里、Playwright
      // 复核又自己塞了 CSS，两边都看不见这个缺失——所以这里必须保留，
      // 并且只做一次（注不上就不注，页面照样能渲染）。
      react.useEffect(() => {
        ensureCfgSectionCss();
      }, []);
      // 语言变化时重绘本页。放在所有 useState 之后：测试是按「第 n 个
      // useState」注入状态的，插在中间会把后面的槽位全部挪位。
      useLang();
      /**
       * 待落盘值的唯一真源。
       *
       * 不能用渲染闭包里的 `draft`：`setState` 是异步的，一次事件里改完立刻
       * 发请求时闭包里还是旧值（会把改动存丢）。因此所有控件先同步写这里，
       * 再 setState 触发重绘；flush 只读这里。
       */
      const valuesRef = react.useRef(null);
      /** 每次改动自增：用来判断「响应回来时用户是否又改过」，避免旧快照覆盖新输入。 */
      const editSeqRef = react.useRef(0);
      /** 防抖计时器。 */
      const timerRef = react.useRef(null);
      /** 本次待落盘是否要连配置一起写（仅决策点改动时为 false）。 */
      const pendingRef = react.useRef(null);
      /**
       * 明确提交密钥的 provider（失焦 / 回车）。
       *
       * 与普通改动分开：密钥不能随防抖自动提交，否则打字途中每停一下都会把
       * 半截 key 写进凭据文件；这里记下「这一次是用户按下提交」，flush 时
       * 才把它并进 patch，成功后清空。
       */
      const keyCommitRef = react.useRef(null);
      /**
       * 明确提交密钥的**自定义 provider** 条目 id（失焦 / 回车）。
       *
       * 与 `keyCommitRef` 分开：那个走「顶层 keyField」通道（内置 provider），
       * 这个走 `customProviderKeys` 通道。分开之后 flush 可以各自独立判断
       * 「这次要不要带密钥」，不会把内置格子的提交误判成条目的。
       */
      const customKeyCommitRef = react.useRef(null);

      /**
       * 拉取模型信息（宿主模型目录 + 任务档位自检）—— DEC-150。
       *
       * 只在 `/status` 说 `modelInfo.loading === true`（或用户点重试）时调用；
       * 失败保留上一次已拿到的目录（若有），只在没有可展示数据时显示错误与重试。
       */
      const loadModelInfo = react.useCallback(async () => {
        const seq = modelInfoSeqRef.current + 1;
        modelInfoSeqRef.current = seq;
        setModelInfoStatus((previous) => ({ phase: "loading", generation: previous.generation, error: "" }));
        try {
          const result = await call("/model-info");
          if (aliveRef.current !== true || seq !== modelInfoSeqRef.current) return;
          if (result?.modelInfo?.error) throw new Error(result.modelInfo.error);
          const hasCatalog = result?.modelCatalog !== null && result?.modelCatalog !== undefined;
          const hasInfo = result?.taskTierInfo !== null && result?.taskTierInfo !== undefined;
          if (!hasCatalog && !hasInfo) throw new Error(result?.error ?? t("模型信息暂不可用"));
          // 只合并模型相关字段：其余配置仍以 /status 为准（保存/刷新可能同时进行）。
          // 代数比手上状态旧的响应直接丢弃：期间保存过的话，较新的 status 才是真源。
          const resultGeneration = Number(result?.modelInfo?.generation ?? 0);
          const known = Number(statusRef.current?.modelInfo?.generation ?? -1);
          // 期间保存过（服务端状态代数更新）：这份旧结果整份丢弃，等较新的那次取数。
          if (known > resultGeneration) return;
          setStatus((previous) => previous === null || previous === undefined
            ? previous
            : {
                ...previous,
                modelCatalog: result.modelCatalog ?? previous.modelCatalog,
                taskTierInfo: result.taskTierInfo ?? previous.taskTierInfo,
                modelInfo: { ...(previous.modelInfo ?? {}), loading: false, ready: true, generation: resultGeneration },
              });
          setModelInfoStatus({ phase: "ready", generation: resultGeneration, error: "" });
        } catch (error) {
          if (aliveRef.current !== true || seq !== modelInfoSeqRef.current) return;
          setModelInfoStatus((previous) => ({ phase: "error", generation: previous.generation, error: error instanceof Error ? error.message : String(error) }));
        }
      }, []);

      /** DEC-150：服务端说模型信息已作废（loading=true）时，单独异步取回；配置不等它。 */
      const syncModelInfo = (next) => {
        if (next?.modelInfo?.loading === true) void loadModelInfo();
      };

      const refresh = react.useCallback(async () => {
        // 保存进行中不拉状态，避免用旧快照覆盖刚写入的结果。
        if (savingRef.current === true) return;
        // DEC-149：还没有任何状态时（首次打开或失败后重试）回到中性读取态，
        // 避免重试按钮点下后仍停在失败态、看起来像没反应。已有状态时不回退，
        // 防止后续刷新把已渲染的配置短暂换成加载占位。
        if (statusRef.current === null || statusRef.current === undefined) setLoading(true);
        setMsg(null);
        try {
          const next = await call("/status");
          setStatus(next);
          syncModelInfo(next);
          if (dirtyRef.current !== true) {
            // 字段表与首屏 / 保存成功后共用一份（draftFromStatus）：
            // 此前三处各手写一份，refresh 这一处漏了 telemetryLevel，于是
            // 「关掉匿名统计 → 退出配置页 → 再进来」下拉又显示 daily。
            setDraft(draftFromStatus(next));
            // provider 回显：保存后重新打开必须看到自己选的那一项与 custom 值。
            // 全部来自服务端 status，前端不缓存、不推断。
            setProviderDraft(providerDraftFromStatus(next));
            setCustomDraft(customDraftFromStatus(next));
            setProviderError(next.providerValid === false ? next.providerError ?? "配置不可用" : "");
          }
          setMsg(null);
        } catch (error) {
          // 失败原因留给读取失败占位显示（不再同时渲染配置表单）。
          setMsg({ ok: false, text: error instanceof Error ? error.message : String(error) });
        } finally {
          setLoading(false);
        }
      }, []);

      // 决策点与模型列表都拉一次；失败不阻塞页面渲染。
      react.useEffect(() => {
        refresh();
        loadDecisions();
      }, [refresh]);

      /** 拉取可用决策模型；失败不阻塞页面，只标记状态供 UI 提示。 */
      const loadModels = react.useCallback(async () => {
        setModelsState("loading");
        try {
          const result = await call("/models");
          const list = Array.isArray(result.models) ? result.models : [];
          setModels(list);
          setModelsState(list.length > 0 ? "ok" : "empty");
        } catch {
          setModels([]);
          setModelsState("error");
        }
      }, []);

      /** 拉决策点总览（含每个点的实测 token / 延迟 / 缓存）。 */
      const loadDecisions = react.useCallback(async () => {
        try {
          const result = await call("/decisions");
          setDecisions(result);
        } catch {
          // 拉不到就不显示这一节，而不是显示一排空值误导用户。
          setDecisions(null);
        }
      }, []);

      /**
       * 拉统计数据。
       *
       * 筛选条件全部走**查询参数**发给服务端，前端不做任何聚合计算：
       * 口径（省了多少、基线是什么）只有服务端一处定义，前端再算一遍
       * 必然出现「界面与导出数据对不上」。
       *
       * @param filter - 范围预设、起止、排序字段与方向。
       */
      const loadStats = react.useCallback(async (filter) => {
        // 自定义范围没填全时不发请求：服务端只会回「需要合法的起止时间」，
        // 而那是用户还没填完，不是出错了——把没填完显示成错误很误导。
        if (filter.preset === "custom" && (filter.start.length === 0 || filter.end.length === 0)) {
          setStats(null);
          setStatsError("");
          return;
        }
        const query = new URLSearchParams();
        query.set("preset", filter.preset);
        if (filter.preset === "custom") {
          query.set("start", filter.start);
          query.set("end", filter.end);
        }
        query.set("sort", filter.sort);
        query.set("dir", filter.dir);
        try {
          const result = await call(`/stats?${query.toString()}`);
          setStats(result);
          // 元数据单独留一份：清掉 stats 时预设清单不能跟着消失。
          setStatsMeta({
            presets: Array.isArray(result.presets) ? result.presets : [],
            labels: result.labels ?? {},
          });
          setStatsError("");
        } catch (error) {
          // 拉不到就显示原因，而不是留一张空表让人以为「这段时间没用过」。
          setStatsError(error instanceof Error ? error.message : String(error));
        }
      }, []);

      /**
       * 条件或 tab 变化时重查。
       *
       * 只在统计 tab 打开时才发这一请求：配置 tab 下没人看它，而它每次都要
       * 读完整个统计文件（几万条时不是零成本）。
       */
      react.useEffect(() => {
        if (tab !== "stats") return;
        void loadStats(statsFilter);
      }, [loadStats, statsFilter, tab]);

      /**
       * 拉一次「连续慢调用」状态。
       *
       * 失败时**保持上一次的值**：这个接口只读内存计数器，失败意味着宿主那边
       * 出了别的事（插件刚被卸载、页面正被拆除），而不是「已经不慢了」。
       * 把警告因为一次请求失败就抹掉，等于在最该看它的时候让它消失。
       */
      const loadSlowCalls = react.useCallback(async () => {
        try {
          const result = await call("/slow-calls");
          if (result !== null && typeof result === "object") setSlowCalls(result);
        } catch {
          /* 旁路接口：读不到就保持现状 */
        }
      }, []);

      /**
       * 挂载即拉一次，之后按固定节奏补拉。
       *
       * 为什么**不**只在统计 tab 打开时拉：警告图标画在 tab 栏上，而 tab 栏在
       * 两个 tab 下都在。只在统计页拉的话，用户停在配置页时图标永远不会亮。
       *
       * 节奏 15 秒：这个接口读的是内存里的计数器，成本可以忽略；而决策请求
       * 本身是分钟级频率，"连续 5 次变慢"至少要跨好几分钟，更快地轮询不会
       * 更早看到结果。
       */
      react.useEffect(() => {
        void loadSlowCalls();
        const schedule = typeof window !== "undefined" && typeof window.setInterval === "function"
          ? window.setInterval
          : setInterval;
        const timer = schedule(() => {
          void loadSlowCalls();
        }, 15000);
        // 与决策历史页同理：定时器不阻止进程退出，否则 Node 测试环境会挂着不退。
        if (typeof timer?.unref === "function") timer.unref();
        return () => {
          // 从哪里借的定时器就还给谁（见 19-decisions-view-state.js 的同一段说明）。
          const clear = typeof window !== "undefined" && typeof window.clearInterval === "function"
            ? window.clearInterval
            : clearInterval;
          if (typeof clear === "function") clear(timer);
        };
      }, [loadSlowCalls]);

      // summary 视图只输出一行纯文本（插件列表/包详情用它做摘要）。
      if (props !== null && props !== undefined && props.view === "summary") {
        return "Decision Engine 守卫";
      }

