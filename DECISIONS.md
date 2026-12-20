# DECISIONS.md — 设计决策日志

<!-- APPEND-ONLY LOG: 新条目插入到此行之后 -->

## DEC-150 配置页模型信息改为异步加载 + 内存缓存：/status 不再等待宿主模型解析（2026-12-20）

**背景**：DEC-149 让设置页首帧不再拿兜底默认值冒充已保存配置，但用户仍要等约 2 秒才看到完整表单。排查确认等待来自 `/status`：它在返回前依次 `await` 了 `inspectTaskTierGroups`（三档模型组逐条 `resolveModelInfo`，跨档不去重）和 `modelCatalogReader.get()`（每个 provider × model 一次 `resolveModelInfo`）。宿主 adapter 解析模型可能涉及连接/凭据，几十次串行调用把整个配置页首屏拖住数秒；模型目录本身已有 60s TTL，但档位自检每次 `/status` 都重算。

**决定**：把「模型信息」（宿主模型目录 + 任务档位自检）从 `/status` 的同步路径挪走，改为 **async loading + 内存缓存**；配置、密钥保存位置、守卫、决策点等轻量字段照旧随 `/status` 立即下发，其余配置项立即渲染。

**实现**：

1. 新增 `lib/model-info-cache.js`：`createModelInfoCache({ load, fingerprint, now, ttlMs })`，返回 `peek / isFresh / ensure / get / refresh / invalidate / generation / error`。`ensure()` 不阻塞（新鲜就直接返回，否则同步发起一次后台 `load`）；同一指纹同代数的并发读取共享一次加载；加载失败不写快照、下次可重试；`invalidate()` 使代数 +1，进行中的旧读取结果不再被采用。默认 TTL 60s。
2. `lib/index.js`：`modelInfoFingerprint()` 由三档模型组路由、隐藏清单、冷却表（provider/model/until）与宿主 provider 清单组成；指纹变了旧快照立即作废，不让旧自检冒充新配置的结果。`modelInfoView()` 同步返回 `{ modelCatalog, taskTierInfo, modelInfo: { loading, ready, generation, error } }`，未就绪时前两者为 `null`（不再拿空目录/空自检兜底）。`/status` 不再 await 宿主模型解析；新增 `GET /api/decision-engine/model-info`，新鲜直接返回，否则等待共享的那一次后台刷新，失败返回 500 与原因。`PUT /config` 保存后立即返回（响应里 `modelInfo.loading=true`），`POST /effort-probe` / `effort-declare` 成功后 `invalidate()` + 后台强制重读，`POST /model-cooldown-clear` 由冷却表指纹变化触发后台重读。
3. `lib/adapters/task-tier.js`：`inspectTaskTierGroups` 按路由（provider/model）去重解析，三档共用的模型只问宿主一次；先把去重后的路由一次性发起解析，再按档位顺序组装结果；解析失败缓存为 `undefined`，不在别的档位重复打宿主。
4. 客户端 `31-config-page-state.js`：新增 `modelInfoStatus`（`{ phase: idle|loading|ready|error, generation, error }`，追加在所有既有 `useState` 末尾，槽位 26）与 `loadModelInfo`；`refresh()` 只在从未拿到过状态时置 `loading`；`/status` 返回 `modelInfo.loading=true` 时异步拉 `/model-info`，只合并 `modelCatalog / taskTierInfo / modelInfo`，代数比手上状态旧的响应直接丢弃；卸载后不再 setState。`32-config-page-save.js` 的 `applyServerState()` 复用同一 `syncModelInfo()`。
5. 客户端 `39/40/42` 分片：任务档位页在模型目录未到达时显示「正在读取模型目录…」占位（`data-state=loading`），失败显示「读取模型目录失败」+ 原因 + 「重试」（`data-state=error`），只有服务端明确 `available:false` 才显示「宿主没有可用的模型目录服务」；读取中不渲染模型按钮与探测/回流按钮，已选数量仍来自 `/status` 的轻量字段；判定设置、分档切换、冷却区块不等目录。`02-i18n-config-dictionary.js` 补英文三条；`lib/client.config.css` 补 `.de-task-tier__state` 样式；`lib/client.js` 重建。
6. 测试：新增 `test/model-info-async.test.js`（缓存单元 + 真实 `apply()` 路由：慢宿主下 `/status` 毫秒级返回、`/model-info` 取回、TTL 内不重复读宿主、保存后旧快照作废并复用目录缓存、冷却表变化失效与并发去重、无 llm 宿主、跨档去重解析）。`test/task-tier-route.test.js` 把原先断言「`/status` / 保存响应里同步带目录与自检」的用例改为异步契约（先 `loading`，再经 `/model-info` 取回）。`test/task-tier-ui.test.js` 新增读取中占位、失败原因 + 重试、英文文案三条。

**为什么**：首屏该展示的是「已保存的配置」，它只依赖磁盘配置与轻量状态；模型目录与档位自检依赖宿主逐个解析模型，是可选增强信息。把两者拆开后，打开设置立即看到真实配置，任务档位页只在自己的模型区显示读取态；缓存避免每次打开都重新问宿主，指纹失效保证保存/隐藏/冷却变化后不会展示过期自检。

**验证**：先红后绿——缓存/路由测试实现前 5 条失败，实现后通过；`node scripts/build-client.mjs --check`、`node scripts/verify-wiring.mjs` 通过；全量离线测试 `node --import ./test/support/offline.mjs --test test/` **1445/1445** 通过；另用真实 React 19 + ReactDOM `createRoot` 在 jsdom 中挂载 `lib/client.js` 复核（非迷你假运行时）：首帧配置页已渲染且显示 `config.yml`、`/model-info` 异步发起、任务档位页先显示读取中占位且判定设置可用、目录到达后出现已选模型按钮且不重复拉 `/status`、失败显示原因与重试且重试成功后恢复，18/18 断言通过。

**改动文件**：`lib/model-info-cache.js`（新增）、`lib/index.js`、`lib/adapters/task-tier.js`、`lib/client-src/31-config-page-state.js`、`lib/client-src/32-config-page-save.js`、`lib/client-src/39-config-page-render.js`、`lib/client-src/40-config-page-task-tier.js`、`lib/client-src/42-config-page-effort-actions.js`、`lib/client-src/02-i18n-config-dictionary.js`、`lib/client.config.css`、`lib/client.js`（重建）、`test/model-info-async.test.js`（新增）、`test/task-tier-route.test.js`、`test/task-tier-ui.test.js`、`DECISIONS.md`。
## DEC-149 设置页首帧不再用兜底默认值冒充已保存配置：加载中 / 读取失败改为中性占位（2026-12-20）

**背景**：用户报告设置里总显示密钥保存位置在 `.credentials.yaml`，实际用的是插件配置 `config.yml`；选完后者关闭设置再打开又变回 credentials。随后补充：打开设置后约 2 秒显示错误的配置，然后 UI 立即变成正确设置。检查本机 `~/.dsh/plugins/dsh-decision-engine/config.yml`（`keyStorage: config`）、隔离环境下的 `/status` 与 `PUT /config` 往返，服务端读写与回显均正确——问题只在客户端首帧。

**根因**：`DecisionEnginePage` 在 `/status` 返回前（`status === null`）用一份写死的兜底 `view` 照常渲染整张配置表单，其中 `keyStorage: "credentials"`、`enabled: false`、`serverProvider.enabled: false` 等全是默认值。真实状态约 2 秒后到达，草稿切到服务端值，`keyStorage` 从 credentials 跳到 config——看起来就像「选好的 config.yml 被改回了 .credentials.yaml」。旧测试把「状态未加载也渲染完整表单」当作特性钉住，掩盖了这一点。

**修复**：

1. `lib/client-src/39-config-page-render.js`：`status` 为 `null`/`undefined` 时不渲染 tab 栏、配置行与页脚，只保留插件市场链接和中性占位（`data-state="loading"`，`role="status"`，文案「正在读取服务端配置…」）。读取失败（`loading !== true` 且仍无状态）显示 `data-state="error"`、`role="alert"`、「读取配置失败」+ 具体原因 + 「重试」按钮（调用 `refresh()`）；未知错误走兜底文案。状态到达后走原有渲染，不做任何缓存或推断。
2. `lib/client-src/31-config-page-state.js`：`refresh()` 开始时 `setLoading(true)`、`setMsg(null)`，重试回到读取态；失败原因统一 `Error` 归一。已有 `status` 时再次刷新不会回退到占位（渲染闸门只看 `status` 是否为空）。
3. `lib/client.config.css`：新增 `.de-cfg__state` / `__state-title` / `__state-text` / `__state-retry` 中性占位样式，只用宿主主题令牌（`--de-text` / `--de-muted` / `--de-border` / `--de-surface`）。
4. `lib/client-src/02-i18n-config-dictionary.js`：补英文 `读取配置失败 → Failed to load configuration`。
5. 测试：`test/client-ui.test.js` 把旧的「未加载也渲染完整表单」改为「只显示中性读取提示、不出现密钥保存位置 / 任何可编辑控件」，新增失败态（原因 + 重试 + 不渲染控件）、重试会重新请求 `/status`、状态到达后 `keyStorage: config` 高亮 `config.yml` 三条；两条下拉兜底测试改为「状态到达但缺少清单时」仍回落默认选项。`test/slow-call-ui.test.js` 的渲染夹具改为已加载的最小状态（它测的是慢调用警告，不是未加载态）。

**为什么**：`/status` 回来之前界面不可能知道用户存了什么；拿一份默认值先画出来，等于把「默认」伪装成「已保存」，用户看到的就是一次静默的配置回弹，且可能顺手照着错误状态操作。宁可显示中性的读取提示，也不展示未经服务端确认的配置。

**验证**：先红后绿——新测试在实现前 3 条失败（加载态缺 `data-state=loading`、失败态缺 `data-state=error`），实现后通过；`node scripts/build-client.mjs --check`、`node scripts/verify-wiring.mjs` 通过；全量离线测试 `node --import ./test/support/offline.mjs --test test/` **1435/1435** 通过。

**改动文件**：`lib/client-src/39-config-page-render.js`、`lib/client-src/31-config-page-state.js`、`lib/client-src/02-i18n-config-dictionary.js`、`lib/client.config.css`、`lib/client.js`（重建）、`test/client-ui.test.js`、`test/slow-call-ui.test.js`、`DECISIONS.md`。

## DEC-148 修复热替换报 loaded without registering：分片 43/44 被排到插件注册分片之后（2026-12-18）

**背景**：用户报告 DSH Desktop 重启后首次正常，但修改插件后页面报
`Some plugins could not sync on this page... dsh-decision-engine: client-modules: could not load "dsh-decision-engine": plugins/??dsh-decision-engine/client.js&rev=...: loaded without registering "dsh-decision-engine" via __ModuleLoader__.load`。
排查确认：link 正常、Host 返回的 bundle 与本地逐字节一致、首次加载能注册；问题只在热替换第二次执行同一份 bundle 时出现。

**根因**：`lib/client-src/42-plugin-registration.js` 末尾的 `return module.exports; },` 与 `});` 闭合了 factory 和 `window.__ModuleLoader__.load({...})` 调用，但 DEC-128 新增的 `43-config-page-effort-actions.js` 与 DEC-142 新增的 `44-task-tier-segmented.js` 按数字前缀排在它**后面**。纯拼接后，这两个分片落在模块全局作用域：第一次执行时它们声明了全局 `const EFFORT_STATUS_LABELS` 等；热替换第二次执行同一 URL 时浏览器在编译阶段抛出 `SyntaxError: Identifier 'EFFORT_STATUS_LABELS' has already been declared`，脚本没执行到 `__ModuleLoader__.load(...)`，于是宿主报告 `loaded without registering`。这也解释了为什么重启后首次生效、一改就坏：首次是全新页面上下文，第二次是在同一页面上下文重复执行。

**修复**：

1. 分片重新编号，让插件注册分片成为最后一个：`43-config-page-effort-actions.js → 42-config-page-effort-actions.js`、`44-task-tier-segmented.js → 43-task-tier-segmented.js`、`42-plugin-registration.js → 44-plugin-registration.js`；重新构建 `lib/client.js`。三个分片的声明符号经检查无重名，43/44 不引用注册分片的符号，40 号只在函数体内引用 42/43 的符号（调用发生在 apply 挂载之后，无 TDZ 问题）。
2. 更新 `test/brand-rename.test.js` 里引用的注册分片路径；同步 `lib/client-src/README.md` 的分片顺序表与规则：插件注册分片必须是最后一个，任何新分片都排在它之前。
3. `test/client-build.test.js` 新增两条回归测试：注册分片必须是最后一个分片；同一份 `lib/client.js` 在同一 `vm` 上下文连续执行两次必须都成功注册、第二次不抛重复声明。修复前两条均红，修复后通过。

**验证**：`node scripts/build-client.mjs --check`、`node --check lib/client.js` 通过；全量离线测试 `node --import ./test/support/offline.mjs --test test/` **1432/1432** 通过；用 Chromium 对运行中的 Host 提供的 `plugins/??dsh-decision-engine/client.js&rev=cb7fde5ab4dd` 连续执行两次，两次均成功注册且无 pageerror（修复前第二次抛 `Identifier 'EFFORT_STATUS_LABELS' has already been declared`）；旧版 bundle（DEC-128 之前）在同一上下文连续执行两次也正常，确认是 DEC-128 起的回归。

**改动文件**：`lib/client-src/42-config-page-effort-actions.js`（原 43，改名）、`lib/client-src/43-task-tier-segmented.js`（原 44，改名）、`lib/client-src/44-plugin-registration.js`（原 42，改名）、`lib/client.js`（重建）、`lib/client-src/README.md`、`test/client-build.test.js`、`test/brand-rename.test.js`、`DECISIONS.md`。

## DEC-147 移除 Savings（节省量）统计与展示（2026-12-18）

**背景**：用户要求去掉 Savings 所有相关部分，不再统计。此前 stats 模块把观察模式的 token/耗时做成反事实节省量，统计页也有节省卡片、对比表和口径说明，牵涉服务端计算、前端渲染、i18n 与测试多处。

**决定**：

1. 服务端 lib/stats.js 删除 contributesSavings、节省量累加/汇总字段（saved*/observe*/savedRatio/estimatedBaselineMissing）、savings 元信息与模式分账；保留请求、token、耗时、缓存、降级、裁决、走势等原有统计口径。记录里的 mode/base* 字段保留只为兼容写入数据，不再参与任何计算。
2. 前端 client-src 删除节省汇总卡片、提示条、节省对比小节、基线/实际条形图、口径脚注及对应 i18n 文案；删除 25-chart-render-savings.js 的 renderSavingsBullet/renderDelta（保留通用渲染保护壳）。相关 CSS 与拆分表锚点同步清理。
3. lib/client.js 由 client-src 重建，lib/index.js、bench/REPORT.md 中指向节省量的注释/说明同步改写。
4. 测试移除节省相关断言与夹具字段，保持非节省统计、UI、i18n 的覆盖不变。

**为什么**：节省量是反事实估算，长期是统计页最容易误读的部分；用户明确不再需要此项统计，彻底移除口径与界面可避免继续维护一套没有读者的数字。

**验证**：全量 node --import ./test/support/offline.mjs --test test/ 通过；node scripts/build-client.mjs --check 与 node --check lib/client.js 通过；全仓 grep 无 savings/节省 残留（文档历史条目除外）。

**改动文件**：lib/stats.js、lib/client-src/*、lib/client.config.css、lib/client.js、lib/index.js、scripts/split-client-once.mjs、bench/REPORT.md、test/*.test.js、DECISIONS.md。

## DEC-146 移除配置分区正文左侧竖线与左缩进（2026-12-18）

**背景**：用户反馈设置里除 stats 外，其他 tab 的内容最左边都有一条竖线，要求移除它。该竖线来自 .de-settings .de-cfg__section 的 border-left: 2px solid var(--de-border)，同时附带 8px 左内边距；顶层导航改为分段控件（DEC-145）后它已无分组语义，只剩下无意义的装饰。

**决定**：

1. .de-settings .de-cfg__section 去掉左侧竖线（border-left: 0）和左内边距（padding: var(--de-space-1) 0 0 0），正文左边缘与顶层分段导航、统计页正文对齐。
2. 分组语义色调 class（de-cfg__section--business/warn/success/neutral）保留为结构钩子，不再用于绘制左侧竖线；更新 30-config-sections-meta.js 与 33-config-page-actions.js 中关于「左侧竖线」的过时注释。
3. test/config-design.test.js 新增 1 条回归测试：钉住 .de-cfg__section 无 border-left 实线且左缩进为 0。

**为什么**：竖线加左缩进会让四个配置 tab 的正文比 stats 与顶层导航缩进 8px，且没有对应信息；去掉后各 tab 正文左边缘统一。

**验证**：

- 先红后绿：新增测试在改 CSS 前失败，改后通过。
- 全量 node --import ./test/support/offline.mjs --test test/ **1445/1445** 通过；node scripts/build-client.mjs --check、node --check lib/client.js、node scripts/verify-wiring.mjs 通过。
- Playwright：计算样式 border-left-width 为 0px、border-left-style 为 none、padding-left 为 0px；section、row、顶层导航、stats 容器的左边缘均为 36px，完全对齐；无横向溢出。

**改动文件**：lib/client.config.css、lib/client-src/30-config-sections-meta.js、lib/client-src/33-config-page-actions.js、lib/client.js（重建）、test/config-design.test.js、DECISIONS.md。


## DEC-145 设置面板五个大 tab 改用统一 segmented control（2026-12-18）

**背景**：用户要求整个 setting panel 的大 tab（连接方式 / 守卫行为 / 任务档位 / 记录与展示 / 统计与对比）也使用 segmented control 作为 UI，而不是带下划线的 tab bar。

**决定**：

1. **顶层导航走共享 segmentedControl**：`39-config-page-render.js` 的 `tabBar` 从手写五个按钮改为 `segmentedControl({ block: true, role: "group", ariaLabel: t("决策引擎"), className: "de-settings__tabs", attrs: { key: "tabs" }, items: ... })`。容器带 `de-cfg__seg de-cfg__seg--block de-settings__tabs` 与单个滑块，五段等宽占满正文列，复用 DEC-143 的统一 accent 高亮与 220ms 滑动动画、DEC-144 的多行换行规则。
2. **保留导航语义与行为**：每段仍带 `key=item.id` 与 `onClick={() => setTab(item.id)}`；选中态同时写 `aria-pressed=true`（分段控件）与 `aria-current="page"`（页面级导航），两项始终指向同一 tab。统计 tab 的 `de-tab__warn` 图标与说明仍只在 slowCallActive 时出现，标题与图标包进 `.de-tab__content` 以便窄屏一起换行居中。
3. **移除旧 tab bar 样式**：`client.config.css` 删除 `.de-settings__tabs` 的下边框/横排 baseline 布局，以及 `.de-settings__tabs button` 的下划线、hover 边框和 `[aria-current="page"]` 规则；只留 `.de-settings__tabs` 的底部间距、`.de-tab__content` 的居中换行排布与 `.de-tab__warn` 的警示色。
4. **测试同步**：`test/segmented-control-unified.test.js` 新增 2 条（顶层五段 segmented control 的 DOM/滑块/索引/aria 状态；旧 tab bar 下划线样式已移除）；更新 `test/client-ui.test.js` 的 tab 选中态用例断言 `aria-pressed` 与 `aria-current` 同指一项；`test/config-design.test.js` 的行内开关 aria-labelledby 检查排除页面级导航按钮（它们由组 aria-label 与按钮文字命名）。

**为什么**：顶层导航与页内分段控件本质都是「同一组互斥取值里选一个」，保留两套视觉（下划线 tab bar vs 分段控件）只会让页面像两种组件拼起来；统一后视觉语言、滑动高亮与键盘/读屏语义都收口到同一入口。

**验证**：

- 先红后绿：新增/更新的 3 条断言在实现前失败，实现后通过；相关 207 条测试全绿。
- 全量 `node --import ./test/support/offline.mjs --test test/` **1444/1444** 通过；`node scripts/build-client.mjs --check`、`node --check lib/client.js`、`node scripts/verify-wiring.mjs` 通过。
- Playwright：1100px 视口五段等宽 202.8px、单行、无横向溢出；390px 视口五段等宽 60.8px、全部多行且同高 58.38px、无裁切、页面不溢出；容器无下划线但保留分段控件圆角外框与 24px 底距；未选中背景透明、选中文字为对比色、滑块 accent 色；统计 tab 的 ⚠ 图标在按钮内可见；从第 1 段切到第 5 段时滑块中途位置位于起终点之间（39 → 586.67 → 698.19）并最终与选中段精确对齐（698.1875），触发 transform transitionend。

**改动文件**：`lib/client-src/39-config-page-render.js`、`lib/client.config.css`、`lib/client.js`（重建）、`test/segmented-control-unified.test.js`、`test/client-ui.test.js`、`test/config-design.test.js`、`DECISIONS.md`。


## DEC-144 分段标签超过 tab 宽度时多行显示（2026-12-18）

**背景**：用户要求 segmented control 里 tab 文字超过 tab 宽度时用多行显示。DEC-107/110/142 为了两档/四档/三档等高曾用 `white-space: nowrap` 把标签钉成单行；窄屏或较长标签（如英文长档位名、较长的中文选项）会被迫撑宽等宽轨道或被裁切。

**决定**：

1. **基础段允许换行并居中**：`.de-cfg__seg-item` 改为 `white-space: normal; overflow-wrap: anywhere; text-align: center`，同时直接具备 `display:flex; align-items:center; justify-content:center; min-width:0`，让多行文字在各自等宽列内水平、垂直居中；长单词/连续字符也能断行，不会撑破 `grid-auto-columns: 1fr` 的轨道。
2. **块级修饰只补尺寸**：`.de-cfg__seg--block .de-cfg__seg-item` 删除 `white-space: nowrap` 与重复的居中声明，只保留 `min-width:0`、`min-height`、`padding`、字号与行高。
3. **等高与滑块不受影响**：容器保持 `align-items: stretch`，同一分段控件内各按钮随最高者等高；`.de-cfg__seg-thumb` 仍按 `top/bottom:2px` 覆盖整段高度，多行时高亮块完整包住文字，切换动画保持原有 `transform` 过渡。
4. **测试同步**：`test/segmented-control-unified.test.js` 新增 1 条（normal/anywhere/居中/flex/min-width:0/无 nowrap/无 overflow hidden/等高）；更新 `test/tolerance-design.test.js`、`test/tolerance-segmented-unified.test.js`、`test/client-ui.test.js` 中钉住 `nowrap` 的旧断言。

**为什么**：等宽列与滑块已经保证同组视觉一致，单行 `nowrap` 只会把内容挤出轨道；允许在列宽内换行并保持整组等高，才能兼顾可读性与对齐。

**验证**：

- 先红后绿：新增/更新的换行断言在改 CSS 前 3 条失败，改后通过。
- 全量 `node --import ./test/support/offline.mjs --test test/` **1442/1442** 通过；`node scripts/build-client.mjs --check`、`node --check lib/client.js`、`node scripts/verify-wiring.mjs` 通过。
- Playwright：420px 视口下块级两档与任务档位三档各换为 2 行且同组各段等高（42.38px）、等宽、无裁切、滑块与选中段对齐且覆盖整段高度；320px 视口下内联分派偏好三段各 82px 宽、均 2 行（高 36.6px），分段宽度 256px 适配控件，页面无横向溢出；未选中背景仍透明，滑块位置与动画保持正常。

**改动文件**：`lib/client.config.css`、`lib/client.js`（重建）、`test/segmented-control-unified.test.js`、`test/tolerance-design.test.js`、`test/tolerance-segmented-unified.test.js`、`test/client-ui.test.js`、`DECISIONS.md`。


## DEC-143 设置页分段控件统一为透明未选中 + 统一高亮滑块（2026-12-18）

**背景**：用户反馈本插件设置页里的 segmented control 有三种样式：未选中 tab title 没有背景色（块级分段与任务档位分页）、未选中带灰色背景（`.de-cfg__control button[aria-pressed]` 通用规则把 `.de-cfg__seg-item` 也铺上了边框色）、以及「守卫行为」决策点按 `data-tone` 给 enforce / observe 不同高亮色。用户要求统一为没有背景色的样式、高亮颜色统一，并给 tab 选中增加高亮移动动画。

**决定**：

1. **唯一渲染入口**：在 `lib/client-src/30-config-sections-meta.js`（factory 作用域内）新增 `segmentedControl({ items, block, role, ariaLabel, className, attrs, style })`。密钥保存位置、人工审核比例、分派偏好、守卫行为各决策点三态、任务档位参与方式/判定时机、以及 DEC-142 的三档模型组分页全部改走它；旧的 `S.seg` / `S.segItem` 内联样式与分段上的 `data-tone` 删除。
2. **统一外观**：容器用 `inline-grid` + `grid-auto-columns: 1fr`（块级 `display:grid; width:100%`），保留 2px 内衬与 2px 段缝；未选中段与 hover 都透明，只变文字色；选中高亮一律 `--de-accent`，不再有 enforce 绿 / observe 琥珀的分段规则。通用 `.de-settings .de-cfg__control button[aria-pressed]` 规则加 `:not(.de-cfg__seg-item)`，不再给分段铺灰底。
3. **滑动高亮**：容器只带 `data-seg-sliding="true"`、`data-seg-count` 与 `--de-seg-index` / `--de-seg-count`，内部只渲染一个 `<span class="de-cfg__seg-thumb" aria-hidden="true">`。滑块宽度与位移用 CSS `calc()` 按段数/索引等比计算，`transform` 走 220ms cubic-bezier 过渡；切换选中项时 React 只改索引，不测量 DOM、不用 ref，窗口缩放或标签变化都不会错位。`prefers-reduced-motion: reduce` 下关闭过渡；无滑块的分段仍回退到选中段 `--de-accent` 底色。
4. **保留 DEC-142 语义**：`taskTierSegmentedControl` 改为委托共享 helper（由 40 号显式传入 `segmentedControl`），仍保留 `data-tier-segmented`、每段 `id` / `data-tier-tab` / `aria-controls` / 内部文字 span 的 `aria-labelledby`；切换只改本地 state，不写配置。
5. **测试与文档**：新增 `test/segmented-control-unified.test.js` 3 条（统一 DOM 结构、索引随选中项变化且覆盖任务档位分页、CSS 统一/动效/减弱动效/通用规则排除）；同步更新 `config-design`、`tolerance-design`、`tolerance-segmented-unified` 中钉住旧 `inline-flex`、`flex`、`data-tone` 与选中底色的断言。

**为什么**：

- 三种长相并非三种语义：都是同一条选择轴上的取值，只是历史规则叠出来的（通用按钮背景、守卫行为 tone、内联样式）。收成一个渲染入口和一套 CSS 后，新加分段控件自动获得一致外观与动画，不必记得覆盖哪条 `!important`。
- 滑块用 CSS 变量 + transform 而不是 JS 量 `offsetLeft`：标签、字体、容器宽度都会随语言/主题/窗口变化，纯 CSS 等比轨道无需 ResizeObserver；段等宽后索引直接映射位置，无浏览器测试也能断言 `--de-seg-index`。
- 保留无滑块时的 accent 底色回退：避免合并顺序不同或其它分片先落地时出现「选中了却没有高亮」的中间态。

**验证**：

- 先红后绿：新测试 3 条在实现前全红（0 组分段控件 / 缺 CSS 规则），实现后通过；相关测试 200 条全绿。
- 全量 `node --import ./test/support/offline.mjs --test test/` **1441/1441** 通过（含 rebase 后 DEC-142 的 5 条任务档位分页测试）；`node scripts/build-client.mjs --check`、`node --check lib/client.js`、`node scripts/verify-wiring.mjs` 通过。
- Playwright（实际 `lib/client.config.css` + 同构 DOM）：未选中与 hover 的 `background-color` 均为 `rgba(0, 0, 0, 0)`，选中文字为宿主对比色，滑块底色等于 `--de-accent`（`rgb(37, 99, 235)`），过渡为 `transform 0.22s cubic-bezier(0.2, 0.8, 0.2, 1)`；点击从第 1 段切到第 3 段时滑块 x 坐标 925.375 → 994.924（中途）→ 1009.094，与选中段 1009.125 对齐；任务档位三档分页同样 39 → 495.16 → 588.31，与目标 588.33 对齐；人工审核比例四段宽度 140.91 / 140.92px 等宽；1100px 与 390px 宽度下无横向溢出、未选中段全部透明；`reducedMotion: reduce` 下 transition-duration 为 0s；旧版无滑块分段回退到 accent 选中底色。

**改动文件**：`lib/client.config.css`、`lib/client-src/10-styles-shell-and-controls.js`、`lib/client-src/15-config-values-and-url.js`、`lib/client-src/30-config-sections-meta.js`、`lib/client-src/35-config-page-connection-items.js`、`lib/client-src/36-config-page-guard-items.js`、`lib/client-src/37-config-page-record-items.js`、`lib/client-src/40-config-page-task-tier.js`、`lib/client-src/44-task-tier-segmented.js`、`lib/client-src/README.md`、`lib/client.js`（重建）、`test/segmented-control-unified.test.js`（新增）、`test/config-design.test.js`、`test/tolerance-design.test.js`、`test/tolerance-segmented-unified.test.js`、`DECISIONS.md`。


## DEC-142 任务档位三档模型组收进 segmented control 分页展示（2026-12-18）

**背景**：用户要求把任务档位页的三档模型组收在一个 segmented control 下，用切换 segment 的方式展示页面，不再把三个 group 平铺在一起。

**决定**：

1. **一个 segmented control 驱动三页**：判定设置下方新增三等分的分档控件（关键/攻坚、常规、工具），复用 `.de-cfg__seg de-cfg__seg--block` 外形；默认显示关键/攻坚，点击只切换本地 `activeTaskTier` 状态，不写配置、不发保存请求。segment 使用 `aria-pressed` 选中态、`aria-controls` 指向页面，并用各自内部文字 span 作为 `aria-labelledby` 的可解析目标。
2. **三页常驻、非当前页 hidden**：与顶层 tab 同款，三档面板都保留在树里，仅当前档没有 `hidden`；页面容器从三列自适应网格改为单列 `.de-task-tier__pages`，并为 `.de-task-tier__card[hidden]` 显式写 `display:none`（卡片自身的 `display:flex` 会覆盖浏览器默认 hidden 规则）。
3. **状态放在最后一个 useState**：`activeTaskTier` 加在 `DecisionEnginePage` 所有既有 useState 之后（槽位 25），不挪动渲染测试注入的既有槽位；通过 props 传给 `renderTaskTierTab`。
4. **守住分片行数上限**：40 号分片原本已 494 行，把三档元数据、判定时机文案、`taskTierSegmentedControl` 与 `taskTierPanelProps` 拆到新的 `44-task-tier-segmented.js`；40 号降到 465 行。
5. **i18n 与文档**：分档短标签（Critical / Routine / Tool）、组名 `aria-label` 加入配置词典；中英 README 与 `lib/client-src/README.md` 同步描述。

**为什么**：

- 三档并排时模型列表把页面撑得很长，且一次只能改一档；分段控件把当前焦点收成一页，标题与强度策略徽标随页面呈现，页内所有既有交互（点选模型、不可用路由、提示、强度胶囊）保持不变。
- 用 hidden 而不是卸载页面：与配置页五个一级 tab 的既有约定一致，切换不丢滚动/草稿，且不改变既有行查询契约（三档 DOM 仍在）。
- 新分片而不是继续压缩 40 号：40 号已贴近 500 行预算，分段控件与档位元数据是独立职责。

**验证**：

- `test/task-tier-ui.test.js` 新增 4 条（默认仅关键页可见且三页 id/aria-controls 关联、切到常规/工具仅对应页可见、点 segment 调 setActiveTaskTier 且无网络/保存、英文短标签翻译）；`test/config-design.test.js` 新增 1 条（单列页面、hidden 必须 display:none、不再三列网格）。实现前 5 条先红，实现后针对两文件 **59/59** 绿。
- 全量 `npm test` 首跑 1437/1438，唯一失败为已知偶发 `test/sandbox-escalation.test.js`「打开且模型判定放行：直接批准，不再弹卡」（与本次改动无关）；单跑该文件通过，复跑全量 **1438/1438** 通过。`node scripts/build-client.mjs --check`、`node --check lib/client.js`、`node scripts/verify-wiring.mjs` 均通过。
- Playwright（真实客户端 bundle + React 19，本地桩数据）渲染中/英 × 浅/深四套：三个 segment 等宽、默认为关键/攻坚；依次点击常规/工具/关键/攻坚后，任一时刻仅对应 `[data-tier-group]` 可见，其余 `hidden` 且计算样式 `display:none`；无横向溢出（scrollWidth 954 = 内容宽），切换期间 `window.__previewWrites` 保持 0。390px 窄屏：三个 segment 各 91px 宽、不溢出，切到工具页正常。

**改动文件**：`lib/client-src/02-i18n-config-dictionary.js`、`lib/client-src/31-config-page-state.js`、`lib/client-src/39-config-page-render.js`、`lib/client-src/40-config-page-task-tier.js`、`lib/client-src/44-task-tier-segmented.js`（新增）、`lib/client.config.css`、`lib/client.js`（重建）、`test/task-tier-ui.test.js`、`test/config-design.test.js`、`README.md`、`README.zh.md`、`lib/client-src/README.md`、`DECISIONS.md`。





## DEC-141 精简 README、去掉「多份免费配置」一节，发布 3.1.0（2026-12-18）

**背景**：用户要求 README 去掉第 6 节「多份免费配置」（Several free configs / 多份免费配置：逐条测速，用最快的）并减少文字数量，然后发布 3.1.0 到 npm。

**决定**：

1. 两份 README（`README.md` / `README.zh.md`）整节删除「多份免费配置」；正文从 115 行压到 69 行（英文 3108 → 1002 words，中文 8207 → 1232 字），保留运行要求、3.0.0 迁移小节与 §1–§5 的事实要点；§3 补上 DEC-138/139/140 的现行界面行为（短标签、未选中模型不显示任何 tag）。
2. `package.json` 版本从 3.0.0 升到 3.1.0；`test/release-manifest.test.js` 的版本断言从「精确等于 3.0.0」改为「主版本 3 且不低于 3.0.0」，3.0.0 迁移契约（迁移小节、engines.dsh、agent.model.select()）继续保留。
3. 通过 publish-deploy skill 的 preflight / publish 流程发布 3.1.0（凭据运行时检查，先计划与 dry-run，经用户确认后 `--yes`，发布后回查 registry）。

**为什么**：README 是 npm 包的门面，第 6 节的多通道测速细节对多数读者是噪音；压缩后只留下快速上手与迁移必需的信息。版本断言改为下界，避免每次发版改测试，同时仍钉住 3.0.0 的破坏性契约。

**验证**：

- 全量 `node --import ./test/support/offline.mjs --test test/` 第二次 **1433/1433** 通过（首跑有一条无关偶发 `test/scope-guard.test.js`，单跑该文件 10/10 绿）；`node scripts/build-client.mjs --check` 通过。
- npm 发布：npm publish 返回 202（排队处理），约 3 分钟后 registry 可查；`npm view dsh-decision-engine@3.1.0 version` 为 `3.1.0`，dist-tags.latest = `3.1.0`；下载的 tarball 内 README 69 行 / 1002 words、无第 6 节、package.json 版本 3.1.0（2026-12-18T06:39:49Z）。

**改动文件**：`README.md`、`README.zh.md`、`package.json`、`test/release-manifest.test.js`、`DECISIONS.md`。


## DEC-140 未选中的模型不显示任何 tag：即使它在别的档位组被选中（2026-12-18）

**背景**：用户要求「没有被选中的 model 就不要显示任何 tag（哪怕在其他 group 被选中也不行）」。DEC-138/139 之后，模型行的强度胶囊原本就只给已选模型；但 hidden、cooling、强度状态、declarable 四类胶囊仍挂在所有模型上，导致每个档位组重复出现一大串与当前选择无关的状态（预览里 38 个胶囊，只有少数属于本组选中项）。

**决定**：

1. 40 号分片里模型行的全部胶囊一律以**本组** `selected`（`current.includes(item.route)`）为前提：hidden、cooling、强度状态、declarable 与既有 effort 胶囊同样门控。未选中的模型只显示模型名 / id，不渲染任何胶囊；跨档共享的模型在每个档位组各自按本组选中态判断。
2. 未选中但隐藏 / 冷却的模型仍保留 `data-hidden` / `data-cooling` 与禁用逻辑（不可新选），只是不再显示 tag。
3. 组级提示（不可用路由、缺失路由、已选隐藏模型提示）与卡片头部的强度策略徽标不属于模型行 tag，保持不变。

**为什么**：档位组里大部分模型只是候选项，把它们的探测 / 冷却 / 隐藏状态全铺出来只会淹没已选模型真正会用到的强度信息；胶囊跟着选中态出现，列表才干净。

**验证**：

- `test/task-tier-ui.test.js`：新增「未选中的模型不显示任何 tag：即使它在别的档位组被选中」；更新隐藏/冷却/可声明测试与冷却徽标测试（未选中组零胶囊只禁用，选中组才显示 cooling 与 title），英文冷却测试补选中；先红 2 条后绿。
- 全量 `node --import ./test/support/offline.mjs --test test/` **1433/1433** 通过；`node scripts/build-client.mjs --check`、`node --check lib/client.js`、`verify-wiring` 通过。
- Playwright 预览（中/英 × 浅/深）：胶囊总数 38 → 16，只出现在本组选中的行（`strong/pro[max]`、`quiet/model[default, unknown]`、`mid/std[default: medium, unverified]`、`mid/hidden[hidden, default, pending, declarable]`、`cheap/flash[low]`），未选中行零胶囊、无溢出。

**改动文件**：`lib/client-src/40-config-page-task-tier.js`、`lib/client.js`（重建）、`test/task-tier-ui.test.js`、`DECISIONS.md`。


## DEC-139 任务档位的胶囊标签改用短词，完整说明移到 title（2026-12-18）

**背景**：DEC-138 把思考强度与状态改成胶囊后，用户反馈内容仍太长：「Effort levels not probed」要改成 `unknown`，「Hidden in the model picker」只要一个 `hidden`，等等；否则一排长胶囊反而比纯文本更吵。

**决定**：

1. **胶囊正文一律只写一个短词**（中英文相同，沿用 `max` / `low` / `off` 这类机器词的写法）；完整说明放 `title` 悬停提示，提示文案沿用既有词典条目，英文界面照常翻译。
2. **强度状态**：published → `published`，pending → `pending`，unverified → `unverified`，none → `unavailable`，unprobed → `unknown`，stale → `stale`，inapplicable → `default-only`。新增 `EFFORT_STATUS_DETAILS`（43 号分片）放完整说明；`EFFORT_STATUS_LABELS` 改为短词表。
3. **思考强度**：显式档位只写 id 本身（`max` / `low` / `off`…，不再带 `effort:` 前缀）；跟随默认写 `default`，宿主声明了 `defaultEffort` 时写 `default: <id>`（如 `default: medium`），原句「跟随默认（宿主声明 {effort}）/（未声明）」放 title。`effortPill(h, effort, text, title)` 新增 `title` 参数。
4. **其它标记**：隐藏 → `hidden`，可写入声明层 → `declarable`，额度耗尽冷却 → `cooling`（完整文案「额度耗尽 · 约 N 后恢复」放 title；`COOLDOWN_BADGE_TEXT` 改为 `"cooling"`）。
5. **不可用路由原因短词**：no-llm → `no-catalog`，unknown-provider → `unregistered`，unknown-model → `unavailable`，hidden → `hidden`；胶囊正文仍是 `route（reason）`。
6. **色调、圆角、淡底与 `.de-pill` 结构不变**（DEC-138）；40 号分片把 hidden / declarable 节点压回单行，保持 492 行（≤500）。

**为什么**：胶囊的价值是让人扫一眼归类，不是把整句说明塞进小圆角框；短词让一排胶囊读起来像一组状态码，需要细节时悬停 title 仍能拿到完整文案。

**验证**：

- 更新 `test/task-tier-ui.test.js` 17 处断言（先红 13 条）：状态短词逐项断言 + title 是完整说明且不等于短词；强度胶囊只写 `max` / `default` / `default: medium`；hidden / declarable / cooling 短词与 title；不可用路由短词（中英文）。
- 全量 `node --import ./test/support/offline.mjs --test test/` **1432/1432** 通过；`node scripts/build-client.mjs --check`、`node --check lib/client.js`、`verify-wiring` 通过。
- Playwright 预览复核中/英 × 浅/深四套：模型行胶囊为 `[max]`、`[default, unknown]`、`[unverified]`、`[hidden, pending, declarable]`、`[cooling]`、`[unavailable]`、`[stale]`、`[default-only]` 等；38 个胶囊无溢出；title 属性含完整说明（如 `Effort levels not probed`、`Out of credit · recovers in about 3 h`）。

**改动文件**：`lib/client-src/40-config-page-task-tier.js`、`lib/client-src/43-config-page-effort-actions.js`、`lib/client.js`（重建）、`test/task-tier-ui.test.js`、`DECISIONS.md`。

## DEC-138 任务档位页的思考强度与状态改用彩色胶囊标签（2026-12-18）

**背景**：用户反馈任务档位页的信息 UI 里，思考强度（`max` / `low` / 跟随默认…）与强度状态（未探测、已接受未验证、无可用强度、过期、只能跟随默认）都混在模型名旁边当纯文本，有色也只是有色文字、没有胶囊边界，扫一眼分不出哪段是值、哪段是状态。用户要求改成彩色胶囊标签（colored capsulated / pilled tags）。

**决定**：

1. **新增一套统一胶囊 `.de-pill`**（`lib/client.config.css`，作用域 `.de-settings`）：全圆角（999px）、1px 同色描边、12% 同色淡底（`color-mix`；不支持时退回中性表面色），10.5px / 1.65 行高。结构（`className` + `data-*`）写在分片里，颜色一律在 CSS；不再往行内 `style.color` 写颜色。
2. **六种语义色调**：`neutral` / `info` / `success` / `warn` / `danger` / `violet`。强度的固定色相（minimal / medium / high / max / violet）在支持 `color-mix` 时再与 `--de-text` 混 32%：浅色主题混深、深色主题混浅，两套主题下小字号都有足够对比度；`low` 用宿主 success 令牌，`off` / `neutral` 用 `--de-muted`。
3. **思考强度色阶**：`off`（中性）→ minimal（灰蓝）→ low（绿）→ medium（青）→ high（蓝）→ max（紫）；「跟随默认」用 `data-effort="default"` + 虚线描边的中性胶囊，与真实档位区分。胶囊文本保持 `effort: <id>`，宿主声明的默认档仍写进胶囊（`跟随默认（宿主声明 {effort}）` / `跟随默认（未声明）`）。
4. **状态色调**：pending → info，unverified / stale → warn，none → danger，unprobed / inapplicable → neutral；`EFFORT_STATUS_TONES`（`lib/client-src/43-config-page-effort-actions.js`）的值从「CSS 颜色字符串」改为「色调名」，`data-tone` 与 `de-pill--<tone>` 对应。隐藏 → neutral，额度耗尽 → warn，可写入声明层 → info。
5. **档位卡片头的强度策略徽标**（最高强度 / 跟随默认 / off / low 优先）也走同一套胶囊，并按档位取 `data-effort`（max / default / low）。
6. **「以下路由当前不可用，已跳过」**改为前缀说明 + 每条路由一个 danger 胶囊（`data-skip-route`，含原因）；新增词典条目「以下路由当前不可用，已跳过：」供说明单独取用，`{route}（{reason}）` 模板与参数翻译保持不变。
7. **40 号分片已超 500 行预算**：把胶囊构造与不可用路由渲染拆到 43 号分片（`effortPill(h, effort, text)`、`renderInvalidRoutes(view, tierId, h, t)`）。43 号在 factory 闭包之外（拼接顺序在 42 之后），`h` / `t` 必须显式传参。

**为什么**：胶囊把「值 / 状态」从正文里隔出来，扫一眼就能按色相归类；颜色集中在一个 CSS 文件里而不是散在行内，深浅主题只需改令牌；`data-*` 属性也为测试与后续调整留了稳定钩子。

**验证**：

- 新增 `test/task-tier-ui.test.js` 6 条（强度胶囊与 `data-effort`、跟随默认与未声明、六种状态色调、隐藏/冷却/可声明、档位头部徽标、不可用路由胶囊）与 `test/config-design.test.js` 1 条（圆角 999px、6 个色调类、6 个强度色选择器）；实现前先红（UI 5 条红 + CSS 1 条红）。
- 全量 `node --import ./test/support/offline.mjs --test test/`最终 **1432/1432** 通过；中途一次运行出现过 `test/sandbox-escalation.test.js` 的「打开且模型判定放行：直接批准，不再弹卡」（调用计数 2 !== 1），单跑该文件 15/15 绿、与本改动无关（DEC-135 已记录同类偶发）。`node scripts/build-client.mjs --check` 同步、`verify-wiring` 通过。
- Playwright（headless Chromium）渲染「任务档位」页的中/英文 × 浅/深四套组合：38 个胶囊全部 `border-radius: 999px`、有同色淡底与描边，无横向溢出，模型按钮内 0 个胶囊越界；固定色相在浅/深主题下分别得到更深/更浅的实际计算色。

**改动文件**：`lib/client-src/40-config-page-task-tier.js`、`lib/client-src/43-config-page-effort-actions.js`、`lib/client-src/06-i18n-template-dictionary.js`、`lib/client-src/README.md`、`lib/client.config.css`、`lib/client.js`（由 `scripts/build-client.mjs` 重建）、`test/task-tier-ui.test.js`、`test/config-design.test.js`、`DECISIONS.md`。
## DEC-137 子代理模型可选复用任务档位：档位标签 + 按档推导强度（2026-12-18）

**背景**：用户指出分派新 subagent 同样需要预测任务所需的 reasoning 强度来决定模型，而任务档位已经有一套「三档模型组 + 按档固定推导强度」的机制，两者却完全不相通（`pointSpawnModel` 不 import `task-tier.js`，候选来自宿主授权清单，强度由 `depth` 分数预测）。用户要求「gracefully 地把它们连起来」。

**决定**：

1. **新增默认关闭的开关 `spawnModelUseTaskTiers`（默认 false）**，在「任务档位」页「判定设置」块中提供开关。升级后既有行为逐字不变；只有用户显式打开后才启用桥接。
2. **复用而非复制**：`lib/adapters/spawn-candidates.js` 直接调用 `task-tier-candidates.js` 的 `collectCandidates(probe, groups, { isVisible, cooldown })`，与任务档位共用可见性、冷却、provider/model 有效性校验及 TTL 缓存，档位顺序与强度推导（`pickTierEffort`）完全一致。
3. **宿主授权仍是上限**：父会话存在 `subagent/model-selection-policy` 的 `allowedModels` 时，档位候选只保留已授权的 provider/model 组合；桥接不扩大宿主允许子代理使用的路由范围。
4. **单次组合选择**：候选带上 `tier` 与按档算好的 `effort`，在 choice 题里以 `Critical / demanding — provider/model` 这类带类别标签的选项呈现（与 taskTier 的格式一致），避免「档位与路由矛盾」。
5. **强度按档固定推导**：选中带档位的候选时，`spec.decide` 返回 `tier` 与 `effort`（可能缺省 = 跟随模型默认），**不返回 `depth`**；适配器直接透传 `effort`，不再用 `resolveModelInfo` 的 `effortForScore` 回算。没有档位的候选（继承项、回退候选）保持旧的 `depth → effortForScore` 协议。
6. **「继承 lead」必须始终合法**：若档位组里没有 lead 当前路由，把它作为**不带档位标签**的候选补在最前（不占 `spawnModelMaxCandidates` 名额）；选中它仍是 keep（不 select）。`build` 只给第一个匹配的候选标注「lead 当前路由」——档位组可能让同一路由在多档各出现一次（强度不同）。
7. **回退与不介入**：开关关闭、档位组为空、或全部被授权/可见性/冷却/有效性过滤掉（只剩 lead 当前路由）时，回退到原宿主候选逻辑。显式 `provider/model` 与 `set_model` 覆盖仍优先于决策模型；`observe` 只记日志；解析异常/降级一律继承 lead（fail-open）。

**为什么**：

- **为什么默认关闭**：改变现有 `pointSpawnModel` 的候选来源与强度语义属于行为变更，必须由用户显式选择；关闭时旧测试逐条通过。
- **为什么用档位标签而非两个问题**：决策端点只有 choice / score / noul；把档位与路由合成一个选项，二者在结构上不可能矛盾（与 taskTier 同一思路）。
- **为什么不再用 depth**：按档固定推导是任务档位的既定语义（DEC-121）；带档位候选若再用预测深度回算，会绕过档位策略（例如关键档被算出低强度）。
- **为什么不扩大授权**：`allowedModels` 是用户在 DSH 设置里对子代理可用的明确授权；桥接只新增候选来源，不能替用户放宽这一层。

**验证**：

- `test/spec.test.js` 新增 5 条：档位标签与 lead 标注、选中关键/常规档返回 tier+effort（不返回 depth）、无档位候选保持旧 depth 协议、当前路由 keep、未知档位名回退。
- `test/spawn-adapter.test.js` 新增 7 条：档位候选装配与强度（max / 无 / off）、lead 当前路由作为继承项补最前、allowedModels 上限、档位全过滤回退宿主候选、开关关闭走原候选、选中关键档/常规档的 select 结果。
- `test/task-tier-route.test.js` 新增 1 条（PUT 落盘与回显、非法类型 400、恢复 false）；`test/task-tier-ui.test.js` 新增 2 条（开关默认关、点击发出 PUT、回显按下态）。
- 全量 `node --import ./test/support/offline.mjs --test test/` **1425/1425** 通过；`build-client --check` 同步；`verify-wiring` 通过。

**改动文件**：`lib/points/spec.js`、`lib/adapters/spawn.js`、`lib/adapters/spawn-candidates.js`（新增）、`lib/config-schema.js`、`lib/index.js`、`lib/client-src/15-config-values-and-url.js`、`lib/client-src/16-config-patch-and-format.js`、`lib/client-src/02-i18n-config-dictionary.js`、`lib/client-src/39-config-page-render.js`、`lib/client-src/40-config-page-task-tier.js`、`lib/client.js`（构建产物）、`config.example.yml`、`README.md`、`README.zh.md`、`test/spec.test.js`、`test/spawn-adapter.test.js`、`test/task-tier-route.test.js`、`test/task-tier-ui.test.js`、`DECISIONS.md`。

## DEC-136 合并「记录与展示」与「模型与统计」两个 tab（2026-12-18）

**背景**：用户要求把配置页两个相邻的 tab 合为一个，并移到「统计与对比」左边。原顺序：连接方式 / 守卫行为 / 记录与展示 / 任务档位 / 模型与统计 / 统计与对比。

**决定**：

1. 「记录与展示」(`record`) 与「模型与统计」(`model`) 合并为单个 tab，保留 `record` id 与标题「记录与展示」（用户在合并时确认沿用此标题）。合并后正文依次含四组控件：决策历史、审批卡正文可读化、思考模式、匿名统计。
2. `SECTION_META.model` 删除；`TABS` 顺序改为：连接方式 / 守卫行为 / 任务档位 / 记录与展示 / 统计与对比，合并 tab 紧贴「统计与对比」左侧。
3. `lib/client.js` 由 `scripts/build-client.mjs` 从 `lib/client-src/` 重新生成，不手改 bundle。
4. 测试契约同步：`client-ui.test.js` tab 数 5、分组正文数 4，`record` 组含四字段；`settings-section.test.js` tab 标签清单去掉「模型与统计」。全量 1409 条测试通过，`verify-wiring` 通过。

**理由**：四项控件本就是「记什么、怎么记、记多细」的连续决策，拆成两页反而要来回切；标题沿用「记录与展示」是用户明确选的，避免再造一个新词。

## DEC-135 服务端下发文案自带英文对照，界面读数据而不是读词典（2026-12-18）

**背景**：用户反馈「DSH 已经切成英文，`从不询问用户；只有高风险调用会被直接拦下`
这类提示还是中文」。用临时脚本真的 `apply()` 插件取 `/decisions` 载荷、再用
bundle 按 `en` 渲染，查出**15 条**残留，全部来自服务端下发的文案：四档审核比例的
summary、`spawnModel` 的 label/summary/gate、以及**每一个**决策点的 trigger。
根因不是词典漏了几行，而是**取词的位置**错了：

- 界面一半的文案是服务端**运行期**下发的（档位名/说明、决策点名/说明/触发时机/
  触发闸/端点要求）；
- 客户端 `tr()` 只认「整段中文命中词典」，而词典 `lib/client-src/0?-i18n-*.js`
  是**静态**的；
- 于是「只改服务端一个文件就写好双语」的东西，仍要靠人来客户端再抄一遍。抄漏的
  地方全部变成用户可见的中文：`tolerance.js` 早就写着 `summaryEn`，但
  `decisionsPayload()` 连字段都没下发，`ToleranceSlider` 也只读 `summary`；
  trigger 更隐蔽——它被拼进 `${hook} · ${trigger}` **整段**后才交给 `tr()`，
  这是 DEC-127 已经判过一次的用法错误，当时只修了任务档位那一处。

**决定**：

1. **数据自带英文，界面就读数据**。`lib/index.js` 的 `decisionsPayload()` 给每个
   中文字段并排下发 `triggerEn` / `summaryEn` / `savingEn` / `gateEn` /
   `requirementEn`（`labelEn` 本来就有）。`lib/decision-points.js` 补齐缺的
   8 条 `gateEn` 与 1 条 `requirementEn`，文件头的字段说明写明「`*En` = 该字段的
   中英对照，新增一档/一个点只改这里就两边正确」。
2. **客户端加一个取词入口** `serverText(item, key)`（`15-config-values-and-url.js`）：
   中文界面取 `key`，英文界面优先 `${key}En`，没有才回落 `key`。既有的
   `providerText()` 改为它的转发——provider 那套（DEC-093）本来就是这条规则，
   只是没推广到档位与决策点。
3. **渲染点全部改走 `serverText`**：档位名、当前档说明、档位按钮的 `title`
   tooltip、决策点名字/说明/触发时机/触发闸/端点要求（配置页与任务档位 tab）。
4. **拼接处必须拆开**：元信息行从整段模板串改成四个 child
   （`hook`、` · `、`serverText(point, "trigger")`、统计尾巴）。`hook` 是机器名
   不翻，翻的是 child，不是拼好的整段。
5. **词典降级为兜底**：`EN_LABELS` / `EN_MISC` 的中文条目保留，专门服务「老服务端
   只下发中文」，并新增一条用例钉住这个回落。
6. **新增 `test/i18n-server-payload.test.js`（7 条）**，用**真实载荷**而不是夹具，
   分三层断言：载荷层（每个中文字段必须带非中文的 `*En`）、渲染层（配置页 +
   决策历史页英文渲染零 CJK，且 `Never asks…` / `Subagent model` /
   `every tool call` 确实出现）、回落层（剥掉全部 `*En` 后仍能靠词典翻出
   `Autonomous`）。

**为什么**：

- **为什么不补完那 15 行词典就收工**：补完这一批，下一个加档位、加决策点的人仍然
  要靠「记得来客户端抄一遍」，而**没有任何测试会因为他没抄而变红**——旧用例的
  `decisions` 是手写夹具，字符串恰好都在词典里，`tolerance` 干脆没下发，滑块整块
  不渲染。规则改成「数据自带双语」后，`test/tolerance.test.js` 与新的载荷测试就
  是强制的。
- **为什么不做成「中文走词典、英文走 `*En`」之外的第三种**（比如服务端按请求语言
  只下发一种）：面板的语言是**宿主 locale**，不在插件请求里；加语言参数要把
  `/decisions`、`/status`、`/session-decisions` 三条都改一遍，还要处理「切语言后
  缓存的旧语言载荷」，而双语字段本来就已在数据文件里。
- **为什么渲染测试必须真启插件**：本次 15 条残留没有一条是手写在测试里的字符串能
  暴露的。夹具测的是「我记得登记的词」，真实载荷测的是「服务端到底下发了什么」。

**验证**：新用例实现前先红（7 条里 5 条失败，断言消息里直接印出用户看到的四句中文
档位说明），实现后 7/7 绿。临时审计脚本渲染六个 tab + 决策历史页：英文界面中文残留
**15 条 → 0 条**；同脚本按 `zh` 渲染仍有 153 条中文（中文界面逐字未变，中文仍是源
语言，DEC-051）。全量 `node --test test/` **1409 通过 / 1409**（连跑两次全绿；首跑
出现过一次 `sandbox-escalation` 的调用计数失败，单独跑该文件 15/15 绿、`main` 基线
同文件亦绿，与本改动无关，属该类断言的既有偶发）。`build-client --check` 同步、
`verify-wiring` 通过、无新增出网（`test/no-network.test.js` 在套件内）。

**改动文件**：`lib/decision-points.js`、`lib/index.js`、
`lib/client-src/15-config-values-and-url.js`、
`lib/client-src/36-config-page-guard-items.js`、
`lib/client-src/40-config-page-task-tier.js`、`lib/client.js`（重建）、
`test/i18n-server-payload.test.js`（新增）、`DECISIONS.md`。

## DEC-134 子任务分派加「分派偏好」：软偏置，但真的改变结果（2026-12-18）

**背景**：用户要求给「守卫行为」加一项 **subagent delegation 偏好**，三档可选
（自己接着做 / 默认 / 多子代理），并且**偏好要真的造成差别**——不是存下来就算
数。原话：「a soft bias, but should make the result really biased, make a
difference actually.」用户同时指出两点：裁决词的中文名（`自己接着做` /
`inline`）已经存在，不要另造一套；这个「偏好 → 置信度」的机制日后可以推广到
其他决策点，但那是 TODO。

**决定**：

1. **新配置项 `delegatePreference`，取值 `inline` / `default` / `delegate`。**
   与决策点自己的 scope 选项同名不是巧合：用户选「偏内联」时最想要的就是
   `inline` 分支，选「偏分派」时就是 `subagent` / `team` 分支。同名让配置、
   日志、界面三处说的是同一句话。
2. **偏置实现为「平移门槛」，不是「给 confidence 加减分」。** `inline` 把置信
   门槛与并行门槛各抬高 0.15，`delegate` 各降低 0.15，`default` 不动。两条理由：
   - 给概率本身加减分会让日志里的 `conf=0.62` 与模型真实输出对不上，事后无法
     复现判断；门槛是「多确定才算数」，本来就是用户能表态的量。
   - 平移门槛对**所有**判据一致生效。只给 confidence 加分的话，`team` 分支还会
     卡在并行闸前面——偏好只成功一半。
3. **`blocking` 是硬否决，偏好动不了它。** 「下一步必须自己先看」是事实约束，
   不是倾向问题。测试里专门钉了这一条（`blocking=0.95` 时偏分派仍判 inline）。
4. **平移量取 0.15。** 实测同一任务在不同提示下 `confidence` 常见跨度为 0.1~0.2，
   0.15 足以把边缘案例翻面，又不会把「模型其实没倾向」（三选项均分 ≈0.33）也
   硬拗成分派。门槛平移后夹进 [0,1]：用户可能把门槛本身配到 0 或 1，加减后出界
   会让比较恒真/恒假，等于偏好变成强制。
5. **未知取值一律按 `default`**，并在**保存前**拒绝非法值（400）。前者防手改坏
   配置，后者防「面板能选、显示已保存、值从来没落盘」这类静默失效——本仓库最
   常见的一类缺陷。为此 `delegatePreference` 也进了 PUT 白名单、草稿派生、
   `patchDiffersFromServer()` 的比较表三处；漏任何一处都是「改了控件却一个 PUT
   都不发」。
6. **界面放在「守卫行为」组，用分段按钮**（不是下拉）：三档是一条单调的轴
   （更内联 → 不偏置 → 更分派），下拉会把「往右更爱分派」这层语义压掉。控件带
   `data-field="delegatePreference"`，与「决策点三态按钮」区分——样式同款、语义
   不同（`client-ui.test.js` 里靠这个标记把它排除出三态按钮的计数）。
7. **页脚写出当前有效门槛**（基准 + 平移量 → 结果），让「偏置真的生效了」可见，
   而不是只给一个档位名让用户猜后果。
8. **推广到其他决策点列为 TODO**（用户明确说「could be TODOs if too much
   effort」）。本次只做分派一个点：机制（偏好 → 门槛平移表 → 夹取 → reason 带
   `pref=`）已经是通用的，但每个点的门槛语义不同（例如压缩的 distilled /
   verbatim 是**反向**的两道闸），不能照抄一个 0.15 就完事。

**为什么**：

- **为什么不做成「强制」**：用户要的是 preference。强制会让模型正确判出「这事
  必须自己做」时仍被推翻，而分派错的代价（新开一整个上下文 + 后续合并）比多问
  一次大。
- **为什么 `default` 是默认值**：升级不能改变既有行为。存量用户的
  `pointDelegate` 行为必须逐字不变，测试里也钉了「默认档与缺省配置完全一致」。
- **为什么 reason 里带 `pref=`**：非默认档会改变裁决，事后看日志必须能解释
  「为什么同一份 conf 这次判了分派」。默认档**不加**这个字段，既有日志与测试的
  reason 文本保持不变。

**验证**：

- `test/spec.test.js` 新增 8 条（默认档不变、偏内联翻面、偏分派翻面、组队并行闸
  双向、blocking 硬否决、未知值退默认、门槛夹取、reason 带 pref）。
- 新增 `test/delegate-preference-ui.test.js`（4 条）：控件在守卫行为里、三档齐全、
  `aria-pressed` 标当前档、点选真的发出带 `delegatePreference` 的 PUT、页脚显示
  有效门槛、服务端未下发档位表时退回三档默认。
- 全量 `node --test test/` **1397/1397** 通过；`build-client --check` 同步；
  `verify-wiring` 通过。

**改动文件**：`lib/points/spec.js`、`lib/config-schema.js`、`lib/index.js`、
`lib/client-src/15-config-values-and-url.js`、`lib/client-src/16-config-patch-and-format.js`、
`lib/client-src/30-config-sections-meta.js`、`lib/client-src/36-config-page-guard-items.js`、
`lib/client-src/04-i18n-misc-dictionary.js`、`lib/client-src/06-i18n-template-dictionary.js`、
`lib/client.js`（构建产物）、`config.example.yml`、`test/spec.test.js`、
`test/client-ui.test.js`、`test/delegate-preference-ui.test.js`（新增）、`DECISIONS.md`。
## DEC-133 发布 3.0.0：两条破坏性变更 + 宿主要求提到 DSH 0.3（2026-12-16）

**背景**：自 2.4.3（2026-12-10）以来累积了 22 个提交，主体是任务档位（DEC-119 ~ DEC-130）与测试禁网护栏（DEC-132）。用户要求更新两份 README 后发布 **3.0.0**（而不是 2.5.0），即按语义化版本承认这里面有破坏性变更。

**决定**（已与用户确认）：

1. **破坏性变更一：旧「模型路由」决策点删除，且不迁移。** `pointRoute` / `routeCheapProvider` / `routeCheapModel` / `routeMax*` / `routeRiskFloor` 与 `lib/adapters/route.js` 在 DEC-119 已整体移除，本次只是把它**写进发布说明**。2.x 配置升级后这些键被静默忽略，任务档位是关着的——用户必须到「任务档位」页重新为三档各选一个模型组。README 两份都点名了这些键名，因为「升级后自动路由没了」如果只靠用户自己发现，会表现为「插件不工作了」。
2. **破坏性变更二：`engines.dsh` 从 `>=0.2.0 <0.3.0` 改为 `>=0.3.0-0 <0.4.0`。** 任务档位的落地途径是 `agent.model.select()`，那是 DSH 0.3 才取代 `agent/request` 的契约；在 0.2 宿主上这个点永远只能降级。旧 range 还有一个现网问题：本机宿主是 `0.3.0-rc.2`，而 `>=0.2.0 <0.3.0` 在 `includePrerelease` 下判它**不兼容**——插件会被 `evaluatePluginCompatibility` 直接判为 unmet，装都装不上。下界写 `0.3.0-0` 而不是 `0.3.0`，是因为预发布版（rc）本身也要能装；上界停在 `<0.4.0`，0.4 没验证过就不声称支持。
3. **`package.json` 的描述与关键词跟着改**：`model routing` 不再是本插件的能力，换成 `task tiers`；关键词 `model-routing` → `task-tiers`，并补 `reasoning-effort`（顺带把被我误删的 `compaction` 恢复原位）。
4. **两份 README 各加两节**（`## Requirements` / `## 运行要求` 与 `## Upgrading to 3.0.0` / `## 升级到 3.0.0`），位置在开头简介之后、正文第 1 节之前。正文六节的结构、编号与既有内容一字未动——它们是 2.x 就已经写好的现状描述，本次没有改变任何行为。
5. **版本号直接写 `3.0.0`**，不用 `--bump major` 从 2.4.3 推（结果相同，但显式写目标版本让发布脚本的计划行更直白，也避免与「已经发布过」的检查绕弯）。

**为什么**：

- **为什么主版本而不是次版本**：删掉的配置键属于「用户显式填过的东西不再生效」，按 semver 是 breaking。挂在 2.5.0 下会让 `^2.4.3` 的依赖自动吃到，而这批用户的任务档位配置是空的。
- **为什么宿主要求一并算进破坏性变更**：`engines.dsh` 变了，2.x 时代装在 0.2 宿主上的用户升级后会得到「不兼容」而不是「功能少一点」。这两件事必须写在同一条发布说明里，否则用户会把「装不上」当成插件坏了。
- **为什么加守卫测试而不是只改文件**：这三件事（版本号、range 语义、README 迁移小节）**没有任何代码依赖**——删掉 README 那两节、把 range 写回 `<0.3.0`，全量 1382 条测试一条都不会红。`test/release-manifest.test.js` 把事实钉住：range 对 `0.3.0-rc.2` / `0.3.0` / `0.3.1` 必须为真、对 `0.2.9` / `0.4.0` 必须为假，两份 README 必须同时出现被删除的键名与 `agent.model.select()`。
- **为什么测试里自带一个 semver 子集**：测试进程禁网、也不该依赖 profile 里恰好装了 `semver`（`node_modules` 是软链到 profile 的）。比较器只支持本文件要验的 `>=a <b`，另有一条自测先证明它自己是对的——否则「range 判定」这条断言可能因为比较器写错而永远为真。

**验证**：

- `node --test test/release-manifest.test.js`：改文件前 **5 红 1 绿**（唯一绿的是比较器自测），改完 **6/6 绿**。
- 全量 `node --test test/` **1388/1388** 通过（原 1382 + 新增 6）；`node scripts/build-client.mjs --check` 同步；`node scripts/verify-wiring.mjs` 通过。
- `npm publish` 见下方发布记录；`npm view dsh-decision-engine@3.0.0 version` 回查通过，`dist-tags.latest` 指向 3.0.0。

**改动文件**：`README.md`、`README.zh.md`、`package.json`、`test/release-manifest.test.js`（新增）、`DECISIONS.md`。

## DEC-132 每个联网测试文件各自注入假 fetch，并配一条护栏自测（2026-12-16）

**背景**：2026-12-16 一天内三次把 DSH 拖到 40–105 GB 内存。现场取证：`node --test` 的
测试 worker（`dsh-decision-engine` 两个 worktree）`footprint` 从 37 GB 涨到 105 GB，
`vmmap` 显示全是 `Malloc Large` 原生内存（JS 堆只有几十 MB），`sample` 的 1683 个主线程
样本 100% 停在 `Http2Session::SendPendingData → CopyDataIntoOutgoing → memmove`，
`lsof` 指向 Clash TUN 的 fake-ip 网段。根因：遥测（`lib/telemetry.js`）与服务端配置
（`lib/server-config.js`）都是 fail-open 的，测试里没有注入假 fetch 就会真的出网；全量套件
实测 **72 次 POST `dsh.zuos.us/api/e` + 19 次 GET `cdn.zuos.us`、18 条 HTTP/2 连接**，
1377 条测试全绿，没有一条因此变红。Clash 的 fake-ip 握完手不读，node 把数据复制进
HTTP/2 session 级出站缓冲——那是原生内存，不受 V8 堆上限约束。

**决定**：
1. **边界护栏**：新增 `lib/test-net-guard.js`，只在 `node --test` 进程里把
   `globalThis.fetch` 换成 fail-closed 闸门——本地回环放行、显式 `offlineAllow(host)`
   放行、其余直接抛 `offline: unstubbed fetch to <host>`。`lib/index.js` 首行 import 它，
   因此**裸跑 `node --test test/` 也受保护**，不依赖是否记得加 `--import`。
2. **逐个文件注入假 fetch**：新增 `test/support/fake-fetch.js`，导出
   `installFakeFetch()`；会走到真实 `apply()` 的 12 个测试文件在顶部各调用一次，
   接管遥测与配置下发两个端点并记录 `calls`，未登记主机直接抛。护栏只保证「不出网」，
   假 fetch 才让测试能断言「发了几次、发了什么」——只靠护栏等于在断言「异常被
   fail-open 吞掉」，不是断言业务行为。
3. **护栏自测**：新增 `test/no-network.test.js`，断言测试进程里 fetch 已被接管、
   未登记外网主机必须抛、回环必须放行、`offlineAllow` 之后必须放行。护栏是一行普通
   import，删掉它套件照样全绿，所以必须有这条测试盯着闸门还在。
4. **相对路径按本地处理**：渲染层的 `fetch("/api/decision-engine/…")` 是本地路由，
   拿占位 base 去 `new URL()` 会得到 `placeholder.invalid` 假主机，把本地调用误判成
   出网；改为先判是否绝对 URL 再解析。
5. `package.json` 的 `test` / `verify` 预载 `test/support/offline.mjs`，与护栏双保险。

**为什么**：
- 为什么不是只装护栏：fail-open 让「出网失败」与「不出网」在断言上无法区分，
  只有假 fetch 才能把「上报了几次」变成可断言的事实。
- 为什么不做成全局自动注入：显式调用点让每个测试文件自己表明「我联网，所以我桩了」，
  删掉时 diff 里一眼可见；隐式全局替换会让新加的出网路径继续静默通过。
- 为什么不关 Clash / 不改 fake-ip：fake-ip 是用户正常在用的环境，缺的是测试的边界，
  不是网络配置。修好边界后 fake-ip 开着也不会再触发。

**验证**：`node --test test/` 与 `npm test` 均 **1382/1382** 通过，`NODE_DEBUG=http2`
计数 **0**；记录型探针在摘掉护栏的副本上复测，12 个文件的出网调用全部归零。
`test/no-network.test.js` 5 条先红后绿（其中「登记后放行」一条最初断言真实请求，
因本机连不通 example.com 而误红，改为断言允许清单快照）。
## DEC-130 任务档位 tab 重排为「判定设置 + 三档卡片」，样式交给 CSS 令牌（2026-12-16）

**背景**：用户要求「make the 'Task Tier' tab UI more organized and modern」。原界面的参与方式 / 判定时机 / 置信门槛与三档模型组平铺成六行，没有层次；模型名的选中态、边框、内边距等视觉规则内联硬编码在 40 号分片里，既冗长又容易与宿主主题漂移；跨档共享的「额度耗尽冷却」区块在三张卡片里各渲染一遍，重复三次。

**决定**：
1. **两层信息架构**：40 号分片改为先输出一个「判定设置」区块（参与方式 / 判定时机 / 置信门槛，含 turn-tool 解释），再输出三档模型卡片网格（`data-tier-group` + `data-field` + 卡片头 + 强度徽标 + 说明）。阅读顺序从「怎么判」到「每档选谁」。
2. **视觉规则下沉到 CSS**：新增 `.de-task-tier__*` 一套类，边框 / 圆角 / 间距 / 选中态全部写在 `client.config.css`，只消费宿主语义令牌（`--de-border` / `--de-accent` / `--de-muted` / `--de-surface`），明暗主题自动跟随。模型名按钮不再内联写死 `color/background/border/padding`，只保留 `aria-pressed` 语义；选中 = `--de-accent` 文字、未选 = `--de-muted` 文字，仍是 DEC-122/123 的「只靠文字颜色」。
3. **响应式**：三档卡片用 `grid-template-columns: repeat(auto-fit, minmax(260px, 1fr))`，`@container (max-width: 640px)` 降为单列；不新增横向滚动。
4. **跨档冷却只渲染一次**：`renderCooldownActions` 从每张卡片内部移到三档卡片之后，作为全局区块，避免同一组解除按钮重复三遍；其稳定钩子 `data-cooldown-block` 与点击行为不变。
5. **保留全部既有契约**：`data-field` / `data-route` / `data-hidden` / `data-cooling` / `aria-pressed` / 各自 `aria-label`、所有自动保存点击链路与 i18n 逐段翻译口径逐字不变；现有 22 条 task-tier-ui 用例仅把「内联颜色断言」改为 `aria-pressed` + CSS 契约断言。

**为什么**：
- 为什么不下沉成独立组件：分片是纯拼接、共享同一 factory 作用域，40 号已在闭包外、靠显式传参；新增组件会引入新的作用域边界与传参面，收益不抵风险。
- 为什么颜色/边框交给 CSS 而非内联：DEC-104/123/125 都踩过「内联样式或旧样式表在真实宿主里覆盖/漂移」的坑；语义令牌是明暗主题唯一的真相来源。
- 为什么冷却区块全局只放一块：它是跨档状态（同一路由可同属多档），重复三次既啰嗦又让人误以为有三份独立的冷却。

**验证**：新增 3 条布局断言（分区存在、卡片头与 provider 分组、无内联颜色/边框）先红后绿；`test/task-tier-ui.test.js` 全 25 条、`test/config-design.test.js`、`test/client-ui.test.js`、`test/i18n-coverage.test.js` 通过；全量 `node --test test/` **1377/1377**，`node scripts/build-client.mjs --check` 同步。用真实 bundle + 真 React 在 Playwright 里渲染，浅色 / 深色 / 480px 窄屏三张截图确认卡片网格、令牌配色与单列降级均正常。

**改动文件**：`lib/client-src/40-config-page-task-tier.js`、`lib/client-src/02-i18n-config-dictionary.js`、`lib/client.config.css`、`lib/client.js`（重建）、`test/task-tier-ui.test.js`、`README.md`、`README.zh.md`、`DECISIONS.md`。

## DEC-131 拆分 lib/index.js：抽出配置骨架、决策客户端、凭据与遥测助手（2026-12-16）

**背景**：`lib/index.js` 到了 5920 行，`apply()` 单函数 2984 行，`DecisionEngineClient` 类 957 行，远超文件/函数尺寸预算（500 / 80 行）。大文件让检索成本与误改风险都失控——想改一个配置默认值，得在一堆 HTTP 路由与事件订阅里翻。

**决定**：

1. **按职责纵向切片，不横向挖 `apply()`**。`apply()` 里剩约 1421 行的「面板 API」块虽大，但依赖 30 个外层闭包变量；硬抽成工厂要造 30 个 deps 参数，调用点反而更难读。经与用户确认，选择「降到 4000 行左右」的稳妥目标，保留该组装块不动。
2. **`lib/config-schema.js`（625 行）**：`DEFAULTS` 与 `Config` 搬在一起。两者必须同处——`Config` 每个 `.default()` 都指向 `DEFAULTS` 的同一项，分开写必然漂移。顺带把三个默认常量（`DEFAULT_BASE_URL` / `DEFAULT_MODEL` / `DEFAULT_TIMEOUT_MS`）一并搬过去，index.js 用 re-export 保持公开面不变。
3. **`lib/engine-client.js`（1018 行）**：`DecisionEngineClient` 类整体搬出。它的构造器注入 `resolveKey`——**不能用 providers.js 的同名简化版**：本插件的 `resolveKey` 额外传了 `credentialReader: readCredentialFromDsh`（统一凭据源），用错会让 ~/.dsh/.credentials.yaml 里的 key 读不到，表现为「配了 key 却说没 key」。测试直接 `new DecisionEngineClient()` 不带该参数，因此构造器保留 providers.js 版作默认值，apply 里注入增强版。
4. **`lib/credentials-store.js`（223 行）**：`resolveKey` / `readCredentialFromDsh` / `readCredentialText` / `readServerToken` / `credentialFilePath` / `writeCredentialToDsh` / `listCredentialRefs` 连同模块级 `credentialTextCache` 一起搬出。写侧成功后显式失效读缓存——原来靠 mtime+size，在「同一毫秒写入等长内容」时会读到旧值；拆分后加载顺序变化使这个既有隐患暴露出来。
5. **`lib/telemetry-helpers.js`（58 行）**：`recordTelemetry` / `defaultTelemetryDir` / `styleOfEndpoint` 抽成共享模块。前两者被 `DecisionEngineClient` 与入口同时用到，留在入口会造成客户端模块反向依赖入口（循环依赖）。
6. **公开面不变**：`Config` / `DEFAULTS` / `DecisionEngineClient` / `resolveKey` 等仍从 `lib/index.js` 导出（`scripts/verify-wiring.mjs` 与多套测试按这个路径取用），拆文件不改变调用方式。

**为什么**：

- **为什么保留 `apply()` 的面板块**：那 1421 行是一个连贯的组装体——14 条 HTTP 路由共享同一批状态对象与闭包。拆开后要么传 30 个 deps（更难读），要么引入一个大 context 对象（同样难读，还多一层间接）。降行数不是目的，可读性才是；用一个可读性更差的 2000 行换一个更好读的 4000 行，不划算。
- **为什么 `resolveKey` 必须注入而非直接 import**：注入让类的依赖可见、可替换，也避免把「凭据读取器」这条关键路径藏进模块内部。
- **为什么缓存显式失效**：mtime+size 不是内容的可靠指纹。写入路径自己最清楚什么时候内容变了，由它失效缓存比靠 stat 猜测可靠。

**验证**：

- 全量 `node --test test/` **1374 通过 / 1374**（拆分前基线同为 1374，逐条一致）；`node scripts/build-client.mjs --check` 同步；`node scripts/verify-wiring.mjs` 通过。
- 拆分过程中三次真实缺陷均由全量测试捕获并修复：`resolveKey` 误用 providers.js 简化版、`recordTelemetry` / `styleOfEndpoint` 漏 import 造成客户端模块依赖断裂、`statSync` 漏 import 导致凭据永远读不到（被 catch 吞成 undefined）。
- `lib/index.js` **5920 → 4148 行**；新增四个模块合计 1924 行；总代码量基本不变（纯移动）。

**改动文件**：`lib/index.js`、`lib/config-schema.js`（新增）、`lib/engine-client.js`（新增）、`lib/credentials-store.js`（新增）、`lib/telemetry-helpers.js`（新增）、`DECISIONS.md`。


## DEC-129 额度耗尽的路由记进本地冷却表，24 小时内不再被选中（2026-12-16）

**背景**：用户要求「新的 task tier 功能，在选择模型的时候，要避免已经碰到 `419/insufficient balance` 这种 credit/balance 耗尽的模型。需要等待 24 小时后才允许重新尝试遇到这样对象的模型，所以本地需要记录对应的信息」。

现状是一个**反复踩坑的闭环**：任务档位按任务类别在模型组里挑一条并 `agent.model.select()`，子代理模型选择也会在多条授权路由里挑一条。只要其中某条路由的账号余额耗尽，这两处都会继续把它当合法候选——挑中即失败，用户看到的是「模型切过去了，请求立刻报错」，还得手动改回来；下一次判定又会再挑它。余额耗尽不是限流，几分钟不会好，一天内几乎必然重复。

**决定**：

1. **只认「余额耗尽」，不认限流。** 判定顺序固定为「否决项 → 状态码 → 额度 code → 文案」：
   - 否决项 `RATE_LIMIT` / `AUTH` / `ABORTED` 命中即判「不是余额耗尽」，**压过文案匹配**（网关常把「限流」与「检查余额」写进同一句，按文案会误锁一整天）；
   - `status ∈ {402, 419}` → 是（419 是网关对 credit 用尽的自定义码，402 是欠费标准语义）；
   - `code ∈ {QUOTA, ACCOUNT_QUOTA}` → 是（宿主 `dsh-llm` 的 `isQuotaExceededError()` 已把 `insufficient_quota` / `insufficient_balance` / `out of credits` 归一成 `QUOTA`）；
   - 文案命中 `insufficient[\s_-]*(quota|balance|credits?)` 等 → 是。
   **刻意不含裸 429**：OpenAI 的额度不足是 `429 + insufficient_quota`（由 code/文案判），而限流也是 429（必须排除）。401/403、5xx、`TIMEOUT`/`TRANSPORT` 一律不算——它们与余额无关，锁 24 小时会掩盖真正的配置问题。
2. **24 小时滚动续期**：`until = 最近一次命中 + 24h`，不是「首次命中后满 24 小时就放行」。23 小时后再撞一次说明它仍未恢复，从那一刻重新计时才符合「再给它一天」；从首次算会让 23:59 的失败在 1 分钟后被忘掉。边界取严格大于（`now === until` 即放行）。
3. **落盘在插件数据目录**：`$DSH_HOME/plugins/dsh-decision-engine/model-cooldown.json`（与 `telemetry.jsonl`、`effort-vocabulary.json` 同处）。数组 + 显式字段（模型 id 可能含 `/`，NUL 键不可读）。原子写（tmp + rename）、整行过 `maskSecrets`（错误原文可能带 key）、损坏/缺失 fail-open 按空表、读时 prune 过期条目。**进程重启后仍然生效**——「等 24 小时」不能因为重启就忘掉。
4. **多进程共用同一家目录**：桌面端与 CLI 可能同时开着。store 按 mtime+size 判断文件是否被别的进程改过，需要时重读；写入后立刻更新指纹。否则 A 进程记的冷却 B 看不见，B 写一次还会覆盖掉 A 的记录。
5. **采集挂在 `agent/request-error`**：这是宿主的官方恢复扩展点，payload 带归一化好的 `LlmFailure`（含 `code`/`status`）与 `provider`。三条硬约束：**永远 `next()` 并原样返回下游结论**（`dsh-llm-retry` 就在这条链上，抢答会让宿主的重试策略静默失效）、**绝不抛**（记账失败只记 telemetry，不能把「记一笔」升级成「请求失败」）、**model 只能从 `session.requestHeader().config` 取**（payload 只有 provider；取不到就不记——宁可漏记，也不锁错模型）。不用 `llm/stream` 包装：那层拿不到 session，也就拿不到 model。
6. **两处过滤，口径一致**：任务档位 `collectCandidates()` 与子代理 `collectCandidates()` 都跳过冷却中的路由。**但 lead 当前路由例外**：子代理候选里它由 `withCurrent()` 在过滤之后补回，因为「继承 lead 的模型」必须永远是合法选项，否则模型被迫换到别处。候选全部冷却时**不问决策模型、不切换、不 reject**（与既有「没有可选项就不判」同一条规矩）。冷却查询器是**可选依赖**：没提供时行为与改动前完全一致。
7. **界面**：`/status` 下发 `modelCooldown`（路由 + `remainingMs` + `hits` + 状态码/code/文案），`taskTierInfo.invalidRoutes` 增加 `cooldown` 原因并带 `remainingMs`（放在 `hidden` 之后——两者同时命中时报 `hidden` 更有指导性，因为「取消隐藏」是用户能立刻做的动作）。设置页模型按钮带 `data-cooling` 徽标与剩余时间，冷却中**不可新选**（已选的保留并可点它取消，与隐藏模型同一套交互）；独立的「冷却区块」列出每条并给解除按钮。`POST /model-cooldown-clear`：`{provider, model}` 解一条、空 body 解全部、只给一半返回 400（免得用户以为解掉了）。
8. **解除入口**：用户充值后不必干等满 24 小时。解除后立刻重算档位自检并 `applyServerState`，否则点了按钮却看到旧徽标，会以为没生效。

**为什么**：

- **为什么不只按状态码 419**：只认 419 会漏掉 OpenAI 这类「429 + insufficient_quota」的最常见形态；只按 429 又会把限流锁一整天。结构化字段优先、文案兜底、否决项压顶，是唯一同时避开两个方向的写法。
- **为什么采集不参与重试决定**：重试是 `dsh-llm-retry` 的职责。本插件只记事实，抢答等于替别人做决定，而且会静默改掉既有行为。
- **为什么 model 取不到就不记**：锁错模型的代价（一整天用不上一条好路由）远大于漏记一条。等下一次失败，header 就是正确的了。
- **为什么冷却不参与「当前模型」的判断**：用户手动选的模型即使冷却中也该照常生效——本插件只影响**自动挑选**，不替用户改会话。这与 DEC-126「手动选择后本轮不抢」是同一条边界。
- **为什么冷却表要跨重启**：这正是需求的原话（「等待 24 小时后才允许重新尝试」）。只在内存里记，重启就忘，等于没有。

**验证**：

- 新增 `test/model-cooldown.test.js`（13：判定表、否决项压过文案、滚动续期、边界、畸形输入、格式化）、`test/model-cooldown-store.test.js`（12：落盘/重开、续期、到期清理、解除、坏文件 fail-open、畸形条目丢弃、脱敏、原子写无 tmp 残留、注入时钟）、`test/model-cooldown-capture.test.js`（10：prepend、永远 next、provider 以 payload 为准、限流不记、取不到 model 不记、无 requestHeader 不抛、写盘失败只记 telemetry、下游抛错原样抛出、无 store 降级、子代理会话同样记账）。
- `test/task-tier-point.test.js` +5（冷却不进候选、全部冷却不问不切、到期自动回归、`inspectTaskTierGroups` 的 cooldown 原因带 remainingMs、hidden 优先）、`test/spawn-adapter.test.js` +4（冷却不进候选、lead 当前路由保留、只剩继承时不问、无依赖时行为不变）、`test/task-tier-route.test.js` +5（`/status` 下发 modelCooldown 且过滤过期、invalidRoutes 报 cooldown、解除单条、全部解除与只给一半 400、坏 JSON 不动磁盘）、`test/task-tier-ui.test.js` +5（徽标与禁用、解除按钮发 POST、多条给全部解除、无冷却不渲染空壳、英文零中文）。
- 全量 `node --test test/` **1374 通过 / 1374**，连跑三次全绿；`node scripts/build-client.mjs --check` 同步；`node scripts/verify-wiring.mjs` 通过。
- **出网核对**：`NODE_DEBUG=http2 … | grep -c "Http2Session client: created"` 本分支 17，main 三次分别为 18 / 18 / 17——**无新增出网**（该计数本身有抖动，单次低值 13 是异常值，不作为基线）。

**文件尺寸**：加完冷却过滤后 `lib/adapters/task-tier.js` 到了 523 行（硬上限 500），按职责拆出 `lib/adapters/task-tier-candidates.js`（候选收集 + 有效性探测 + 冷却查询器，119 行），适配器回落到 432 行，行为不变（拆分前后 `task-tier-*` 三套共 64 条测试均通过）。`lib/index.js` 改动前即 5846 行（既存超限，非本次引入），本次 +77 行且只增加接线与一条路由。

**改动文件**：`lib/model-cooldown.js`（新增）、`lib/model-cooldown-store.js`（新增）、`lib/adapters/model-cooldown.js`（新增）、`lib/adapters/task-tier-candidates.js`（新增，从 task-tier.js 拆出）、`lib/adapters/task-tier.js`、`lib/adapters/spawn.js`、`lib/index.js`、`lib/client-src/40-config-page-task-tier.js`、`lib/client-src/43-config-page-effort-actions.js`、`lib/client-src/32-config-page-save.js`、`lib/client-src/39-config-page-render.js`、`lib/client-src/02-i18n-config-dictionary.js`、`lib/client-src/06-i18n-template-dictionary.js`、`lib/client.js`（重建）、新增与更新的测试、`README.md`、`README.zh.md`、`DECISIONS.md`。

## DEC-128 宿主未公布思考强度的路由：探测、缓存与回流声明层（2026-12-16）

**背景**：用户报告「除了 workbuddy/deepseek 的 reasoning effort 是 max 外，其他所有任务档位里选择的模型 reasoning effort 都是跟随默认」，不符合「关键任务用最高强度、常规用默认、工具优先 off/low」的要求。排查结论：任务档位的按档推导（DEC-121）本身正确，缺口在于**很多 provider 的适配器根本不公布 `reasoning.efforts`**——多模型代理无法离线得知每个模型接受哪些档位，目录来自上游 `/v1/models` 时上游也从不声明推理能力。宿主 `resolveCallWithInfo` 在请求前就用这份元数据做本地校验（`reasoning === undefined` 时任何显式强度直接抛 `UNSUPPORTED_REASONING_EFFORT`），所以未公布的强度**根本发不出去**，推导只能退回默认。

**决定**：

1. **一条不变式**：`resolvedEffortsOf()` 只认宿主当前公布的清单，本地证据永不参与推导。`pickTierEffort` 的输入不变，缓存过期在结构上不可能变成请求失败——最坏退回今天的行为。证据只做三件事：判断值不值得探测、生成回写提案、给界面一句话结论。
2. **四种能力通用判定**（不认任何具体 provider）：`published`（`resolveModelInfo().reasoning.efforts` 非空）、`declarable`（在 `llm.listConfigurableProviders()` 里且有 `settingsNs`）、`probeable`（能拿到 `defaultBaseURL` 与 `nativeAuth.env` 经 `credentials.resolve`）、`inapplicable`（三者皆无 → 只能跟随默认，不探测不提示）。由 `classifyProviderCapabilities` / `classifyRouteCapabilities` 实现。
3. **证据分级**：`confirmed`（200 且 `usage.reasoning_tokens > 0`）、`accepted-no-op`（200 但无推理 token，可能被网关 clamp）、`rejected`（4xx 且错误指向强度字段）、`unknown`（429/5xx，**不是证据**，永不覆盖已有结论）。`mergeEvidence` 按时间覆盖且 `unknown` 被挡住。
4. **哨兵优先探测**：先故意发一个非法强度，很多上游会在 400 里回显完整合法枚举——一次调用换整张词表，比逐档试省得多。`extractEffortEnum()` 只认触发词后的列表段，候选须是单个 token，少于 2 个返回空（避免把散文残片当词表）。回显到词表时以它为准（含 ladder 之外的拼写如 `none`）。
5. **本地存储**：`$DSH_HOME/plugins/dsh-decision-engine/effort-vocabulary.json`，数组 + 显式字段（模型 id 含 `/`，NUL 键不可读）。损坏/缺失 fail-open 按空处理；原子落盘（tmp + rename）；TTL 14 天，过期降级为 `stale`。新鲜度取 `probedAt` 与逐档证据 `at` 的最大值——单条观察不写 `probedAt`，只看它会误判刚观察到的结论为过期。
6. **回流走 `settings.mutate`**：写 `providers.<id>.modelOverrides.<model>.reasoningEfforts`（**不是**改 `models[]` 数组，合并干净、不破坏用户原有条目），带 `expectedRevision` 做 CAS，冲突**原样报错、绝不重试**——重试等于用旧证据盖掉别人（可能是用户手改）的新值。只对 `declarable` 路由开放；不写 `reasoningEfforts: false`（那是「确定没有档位」的哨兵，误写会把能思考的模型降级）。
7. **只在用户触发时出网**：`POST /effort-probe` 与 `POST /effort-declare`，探测前弹确认框说明「最多 9 次最小请求、消耗你自己的额度」。探测请求是合成 prompt（`max_tokens: 1`），不带任何会话内容。`fetchImpl` 必须注入，缺省直接抛错，绝不回落 `globalThis.fetch`。
8. **界面**：模型目录为每个模型带 `effortStatus` / `defaultEffort` / `declarable` / `probeable`；设置页对「宿主未公布强度」的已选模型显示状态徽标（强度未探测 / 已探测待应用 / 已接受未验证 / 无可用强度 / 证据已过期 / 只能跟随默认），并给出「探测思考强度」「写入声明层」两个按钮。已公布的路由不重复标徽标，避免噪音。
9. **「跟随默认」的两种含义**：宿主在 `resolveCallWithInfo` 里把 `reasoning.defaultEffort` **物化**进请求，所以「跟随默认」可能是「按宿主声明的 max 发」或「完全不发、由适配器决定」。界面区分显示「跟随默认（宿主声明 max）」与「跟随默认（未声明）」。
10. **文件尺寸**：`40-config-page-task-tier.js` 加完功能后 560 行超预算，按职责拆出 `43-config-page-effort-actions.js`（状态标签 + 补齐动作区块），40 号回落到 459 行。

**为什么**：

- **为什么不靠「使用中被动学习」扩张词表**：宿主预校验决定了未公布的强度连请求都发不出去，业务流量里永远观察不到「未公布档位其实可用」。被动观察只能发现「已公布档位被上游拒绝」这类谎报，扩张必须靠主动探测或错误回显。
- **为什么缓存不参与推导**：一旦参与，探测结论过期就变成「切过去 → 下一个请求必然失败」。把证据挡在推导之外，最坏情况等于今天。
- **为什么不自动跑探测**：探测真实消耗用户额度，且会在用户不知情时改变所有会话的请求行为；回流改配置文件更应显式确认。
- **为什么用 `settings.mutate` 而不是改 `cordis.patch.yml`**：patch 文件的所有者是用户/安装器，插件不写它；`settings.mutate` 是宿主给配置面的同一条落盘路径，自带 schema 校验与 revision。
- **为什么 `accepted-no-op` 单独一级**：200 不等于真生效，很多网关静默忽略或 clamp。把它当 confirmed 会回流一个实际无效的档位。

**验证**：

- 新增 `test/effort-vocabulary.test.js`（18）、`test/effort-vocabulary-store.test.js`（7）、`test/effort-probe.test.js`（14）、`test/effort-probe-service.test.js`（11），全部用注入 `fetchImpl` / 临时目录，零出网。
- `test/task-tier-catalog.test.js` 追加 `defaultEffort`/`effortStatus`/`declarable`/`probeable` 与 pending/none/unprobed 用例；`test/task-tier-route.test.js` 追加 `/effort-probe`（published 跳过、缺参 400、坏 JSON 400）与 `/effort-declare`（无证据拒绝）用例；`test/task-tier-ui.test.js` 追加状态徽标与「跟随默认」区分用例（17）。
- 全量 `node --test test/` **1318 通过 / 1318**；`node scripts/build-client.mjs --check` 同步；`node scripts/verify-wiring.mjs` 通过。`NODE_DEBUG=http2` 计数与 main 基线一致（无新增出网）。

**改动文件**：`lib/effort-vocabulary.js`（新增）、`lib/effort-vocabulary-store.js`（新增）、`lib/effort-probe.js`（新增）、`lib/effort-probe-service.js`（新增）、`lib/model-catalog.js`、`lib/adapters/task-tier.js`、`lib/index.js`、`lib/client-src/40-config-page-task-tier.js`、`lib/client-src/43-config-page-effort-actions.js`（新增）、`lib/client-src/32-config-page-save.js`、`lib/client-src/39-config-page-render.js`、`lib/client-src/02-i18n-config-dictionary.js`、`lib/client-src/06-i18n-template-dictionary.js`、`lib/client.js`（重建）、新增与更新的测试、`README.md`、`README.zh.md`、`DECISIONS.md`。

## DEC-127 不可用路由提示的原因逐段过词典，修复英文界面残留中文括号注释（2026-12-16）

**背景**：DEC-126 交付后用户在英文界面看到「These routes are currently unavailable and were skipped: sensenova-pool/glm-5.3（已在模型选择器中被隐藏）, modelscopeai/…（provider 未注册）」。`invalidNote` 先把 `route（原因）` 拼成**一整段**塞进 `t("以下路由当前不可用，已跳过：{routes}")` 的参数：模板本身命中 `T_CONFIG`，但拼好的参数不是任何词典条目的整段，`t()` 对参数只做逐段 `tr()`，那句中文注释没有独立条目，于是漏进英文界面。`i18n-coverage` 只扫源码字面量，扫不出运行期拼接。

**决定**：「路由（原因）」改为模板 `{route}（{reason}）` 经 `t()` 渲染（`06-i18n-template-dictionary.js` 登记 → `{route} ({reason})`），原因值复用 `EN_CONFIG` 已有的四条中文条目（`已在模型选择器中被隐藏` / `provider 未注册` / `模型不可用` / `宿主没有可用的模型目录服务`）。`test/task-tier-ui.test.js` 的 render 夹具宿主语言参数化（`locale`），新增英文界面用例：断言不可用路由整句与两条原因都翻成英文、该行零中文。

**为什么**：这是既有 `t()` 契约的用法错误，不是机制缺陷——带变量的句子必须整句走模板，不能先拼好中文再交给 `t()`；逐段模板 + 参数是本仓库 i18n 唯一能保证「英文零中文」的写法（既有 30 多处插值文案都是这么写的）。

**验证**：新用例实现前红（英文界面断言到中文残留）、实现后绿；另用真实 `decision-points.js` 的 summary/gate 串整页扫描任务档位 tab 的英文渲染，CJK 残留 0。全量 `node --test test/` **1263/1263**、`build-client --check` 同步。

**改动文件**：`lib/client-src/40-config-page-task-tier.js`、`lib/client-src/06-i18n-template-dictionary.js`、`lib/client.js`（重建）、`test/task-tier-ui.test.js`、`DECISIONS.md`。

## DEC-126 任务档位不选隐藏模型、手动选择后本轮不抢、加置信门槛；解释「工具结果后可降档」（2026-12-16）

**背景**：用户报告「打开任务档位后，手动选一个模型开始 turn，模型名很快变成『请选择模型 Off』，然后请求一定失败」。会话日志与 flatmap 配置确认了三件事：① `~/.dsh/dsh-model-flatmap/config.yaml` 的 `hidden` 里有 `sensenova-pool/deepseek-flash`（以及 `sensenova-pool/glm-5.3` 等），但任务档位的候选只来自宿主 `llm` 目录，不知道 flatmap 隐藏了什么，02:40:37 的 `taskTier` 判定（`conf=0.19`，`step` 模式）把会话切到了这条被隐藏的路由；flatmap 在可见目录里找不到当前模型，触发按钮回退成「请选择模型」，后面拼的 `Off` 是模型默认思考强度 `off` 的显示名，随后请求以 `400 inference request is invalid` 失败（该路由还反复 503/限流）。② `step` 模式每步都重判，用户手动选择会被下一步立即覆盖。③ `taskTier` 历史切换的置信度多为 0.19–0.45，而本点没有任何置信门槛。另外用户之前要求设置页解释「工具结果后可降档」的含义。

**决定**：

1. **候选与自检过滤隐藏路由**：新增 `lib/model-visibility.js`，只读 `$DSH_HOME/dsh-model-flatmap/config.yaml` 的 `hidden`（块列表 / 行内列表 / 引号 / 注释都要认），规则同 flatmap：命中 `provider/model` 或整个 `provider` id 都算隐藏；文件缺失或格式不可识别按「未隐藏」fail-open；按 mtime/size 缓存。`collectCandidates()` 跳过隐藏路由（全部被隐藏时本步不判定、不切换）；`inspectTaskTierGroups()` 把隐藏路由记为新的 `invalidRoutes` 原因 `hidden`，从 `effortPlan` 排除。`readModelCatalog()` 为每个模型附带 `hidden` 标记。
2. **设置页**：隐藏模型照常列出但带 `data-hidden="true"` 与「已在模型选择器中被隐藏」标记，未选的按钮禁用；已选的保留（不自动改配置）并可点它取消，同时在该档给出「已选的隐藏模型会被跳过」的提示。`TASK_TIER_REASONS` 增加 `hidden`。
3. **手动选择后本轮不抢**：适配器在每轮判定前扫描会话「最近一次 `turn/end` 之后」的 `model/selection` 事件；只要存在不是本插件写入的事件，就视为用户手动（或别处）选择了模型，本轮跳过全部任务档位判定（不询问、不切换、不 reject），下一轮恢复自动。本插件自己 `agent.model.select()` 追加的事件 seq 记入集合排除（无 seq 的桩按事件对象身份排除）。用最近一次 `turn/end` 而不是保存「上次应用值」作基线，才能覆盖新会话第一次手动选择（新会话没有历史值，保存旧值会漏掉）。
4. **置信门槛**：新增配置 `taskTierConfidenceFloor`（默认 0.35，0–1），进入 `DEFAULTS`、Config schema、`PUT /config` 白名单与 `/status` 回显，`validateTaskTierPatch` 校验类型/范围。`taskTierConfidenceFloor(cfg, candidateCount)` 计算有效门槛：用户配置值与「候选数 > 1 时的选项数校准 `1.5 ÷ 候选数`」取较高者（单个候选没有选择歧义，不校准）。门槛检查放在 `points/spec.js` 的 `taskTier.decide()`：低于门槛返回 `keep`，原因写明「置信不足，沿用当前模型」，不切换；适配器不再另算一遍。
5. **设置页新增「切换置信门槛」数字输入**（走既有自动保存链路），`draftFromStatus` / `configPatchOf` / `patchDiffersFromServer` 三处登记。
6. **解释「工具结果后可降档」**：判定时机选到 `turn-tool` 时，在时机行下方显示一段完整说明（每轮开头先判一次；上一条是工具结果时再判一次；只允许降档，不能升档；非工具结果步骤不重判）。文案登记中英文词典。
7. **合并 DEC-124 / DEC-125 的协作**：本轮改动基于 DEC-125 之后的 main，解决 `40-config-page-task-tier.js` 与 `lib/client.js` 的冲突，保留「思考强度内联显示在已选模型」的 DEC-124 行为与隐藏标记。

**为什么**：

- **为什么不改 flatmap**：`请选择模型 Off` 是当前模型不可见时的正常降级显示；根因在任务档位不该选隐藏路由，修复应落在选择方。
- **为什么不自动删除配置里的隐藏/无效路由**：与既有「目录外路由保留 + 标出 + 可手动取消」一致，静默删除会在用户临时取消隐藏时把配置吃掉。
- **为什么手动选择用事件窗口判断**：`step` 模式没有事件窗口就会每步把刚手动选的模型切走；比较「上次应用值」无法区分「用户选的」和「插件上次切的」，新会话第一轮也没有历史值。
- **为什么加置信门槛**：历史记录里切换置信度低至 0.19，门槛能在模型乱选时保持当前模型；单候选中选它没有歧义，所以不因候选数校准被误伤。

**验证**：

- 新增 `test/model-visibility.test.js`（解析、provider 级/模型级隐藏、缺失与坏文件 fail-open、DSH_HOME 路径）；`test/task-tier-point.test.js` 追加隐藏路由不进候选、全部隐藏不询问不切换、`inspectTaskTierGroups` 的 `hidden` 原因、手动选择本轮不抢且下一轮恢复、插件自身 selection 不误判、低置信 keep 等用例；`test/task-tier-ui.test.js` 追加隐藏标记与禁用、`turn-tool` 解释、置信门槛输入落盘用例；`test/task-tier-route.test.js` 追加 `taskTierConfidenceFloor` 落盘/回显/非法 400；`test/task-tier.test.js` 追加有效门槛计算；`test/task-tier-catalog.test.js` 追加 `hidden` 字段。
- 全量 `node --test test/`、`node scripts/build-client.mjs --check`、`node scripts/verify-wiring.mjs` 在合并后的 main 上重跑。

**改动文件**：`lib/model-visibility.js`（新增）、`lib/model-catalog.js`、`lib/adapters/task-tier.js`、`lib/task-tier.js`、`lib/points/spec.js`、`lib/index.js`、`lib/client-src/40-config-page-task-tier.js`、`lib/client-src/15-config-values-and-url.js`、`lib/client-src/16-config-patch-and-format.js`、`lib/client-src/02-i18n-config-dictionary.js`、`lib/client-src/06-i18n-template-dictionary.js`、`lib/client.js`（重建）、`README.md`、`README.zh.md`、`config.example.yml`、新增与更新的测试、`DECISIONS.md`。

## DEC-125 插件热重载后刷新已存在的样式表，修复「选中模型仍显示蓝色背景」（2026-12-16）

**背景**：DEC-123 交付后用户报告「目前选中的还是显示蓝色背景色，文字看不到。这个没有修复完全。」。排查发现 `ensureCfgSectionCss()` 只按 `document.getElementById(CFG_SECTION_STYLE_ID)` 判重：标签存在就直接 `return true`，不再更新内容。插件 HMR 换掉 JS bundle 后，页面里的旧 `<style>` 还在，旧 CSS 没有 DEC-123 的 `.de-task-tier__model` 透明背景覆盖规则，于是通用规则 `.de-settings .de-cfg__control button[aria-pressed="true"] { background: var(--de-accent) !important }` 继续把选中项涂成蓝底，而文字色也接近强调色导致看不清。该问题在 Node 渲染测试和只加载新 CSS 的 Playwright 夹具里都看不到。

**决定**：`ensureCfgSectionCss()` 发现同 id 的 `<style>` 已存在时，若 `textContent !== CFG_SECTION_CSS` 就就地更新 `textContent`，内容相同则不动（保持幂等，不追加第二个标签）。新增 `test/client-decisions-view.test.js` 用例模拟「已有旧样式标签」验证会被刷新为当前 bundle 的 CSS 且不重复追加。

**为什么**：热重载/重挂会保留文档里的样式标签，样式表内容必须跟着当前 bundle 走；只按 id 判重等于把第一次注入的旧 CSS 永久钉死。

**验证**：新增用例实现前红、实现后绿；全量 `node --test test/` 1242/1242。

**改动文件**：`lib/client-src/08-style-injection.js`、`lib/client.js`（重建）、`test/client-decisions-view.test.js`、`DECISIONS.md`。

## DEC-124 思考强度内联显示在已选模型里，不再有独立的「思考强度」行（2026-12-16）

**取代**: DEC-121 第 5 条「设置页那一行变成只读说明」以及 DEC-122 / DEC-123 里关于「思考强度行」的界面布局。DEC-121 的「强度按档固定推导、不是配置项」继续有效。

**背景**：用户反馈「don't show `reasoning effort` as a section beneath model selection section for DEC-120. Show reasoning effort inline for each model if selected.」——每档模型组下面原本还有一个独立的「{title} · 思考强度」行，只显示策略标签和 `route → effort` 列表，既占一整行又和上面的模型选择脱节。用户希望选中某个模型时，直接在那个模型名字里看到它会用的思考强度。

**决定**：

1. **删掉独立的思考强度行**（`40-config-page-task-tier.js`）：`TASK_TIER_ROWS` 去掉 `effortField` / `effortMode` / `effortHint`，删除 `TASK_TIER_EFFORT_LABELS` 与 `effortInfo(tier)`；`tierRows` 从 `flatMap` 两行变回 `map` 一行，每档只剩「{title} · 模型组」。
2. **已选模型内联显示解析后的强度**：`modelsChecklist(tier)` 从服务端 `taskTierInfo.effortPlan[tier.id].routes` 建 `route → effort` 映射；模型按钮在 `selected && resolvedEffort.has(route)` 时追加一段 `<span data-key="task-tier-model-effort">`，文本为 `t("effort: {effort}", { effort: effort ?? t("跟随默认") })`（例如 `effort: max`、`effort: 跟随默认`）。未选中的模型不显示强度，也不再重复显示该模型公布的全部 effort 清单。
3. **强度仍是只读推导值**（DEC-121）：前端不自己推，直接读服务端 `effortPlan`；`effort: {effort}` 登记进 `T_CONFIG` 模板词典（`06-i18n-template-dictionary.js`）。
4. **测试同步**：`task-tier-ui.test.js` 去掉对 `taskTier*Effort` 行与 `· 思考强度` 标题的断言，改为断言独立强度行不存在、已选模型内联显示 `max`、`effort: null` 显示 `跟随默认`、未选模型不显示强度；`client-ui.test.js` 的分组标签改为三档 `· 模型组`。

**为什么**：思考强度是「选中这个模型之后才会发生的事」，放在模型名字里比另起一行更直接，也少一行重复的 `route → effort` 列表；未选模型不显示强度，避免每个模型都带一段用不上的噪音。

**验证**：`node --test test/` **1242 通过 / 1242**（其中包含本轮新增的 `client-decisions-view` 热重载样式刷新用例，见 DEC-125）；`node scripts/build-client.mjs --check` 同步。

**改动文件**：`lib/client-src/40-config-page-task-tier.js`、`lib/client-src/06-i18n-template-dictionary.js`、`lib/client.js`（重建）、`test/task-tier-ui.test.js`、`test/client-ui.test.js`、`DECISIONS.md`。

## DEC-123 任务档位模型名只靠文字颜色区分，不要背景色块（2026-12-16）

**取代**: DEC-122 第 2 条里「`fontWeight` 选中 600 / 未选 400」以及任何会被读成「背景色/字重高亮」的实现。DEC-122 的其余条款（点模型名切换、`button`、`aria-pressed`、文字色高亮/暗淡）继续有效。

**背景**：DEC-122 交付后用户反馈「不要背景色来区分，就只要文字颜色区分就行」。问题出在两处：一是模型名按钮挂了 `aria-pressed`，而配置页 CSS 的通用规则 `.de-settings .de-cfg__control button[aria-pressed] { background: var(--de-border) !important; }` 与 `[aria-pressed="true"] { background: var(--de-accent) !important; }` 会给选中项铺强调色底、未选项铺边框色底；二是 DEC-122 还给选中项加了 `fontWeight: 600`。两者都让「区分」不再只是文字颜色。

**决定**：

1. **给模型名按钮加专用类 `de-task-tier__model`**，在 `lib/client.config.css` 里追加覆盖规则（排在通用 `aria-pressed` 背景规则之后，同优先级后者生效）：
   `.de-settings .de-cfg__control button.de-task-tier__model[aria-pressed], ... [aria-pressed="true"], ...:hover { background: transparent !important; border-color: transparent !important; box-shadow: none !important; }`
   —— 选中、未选、悬停三种状态都没有背景色块、边框或阴影。
2. **去掉字重差异**：按钮不再设 `fontWeight: 600/400`，选中与未选字重一致；颜色改用配置页既有的语义令牌 `--de-accent`（选中）/ `--de-muted`（未选），缺失时回退 `--dsw-alias-state-business-primary` / `--dsw-alias-label-secondary`。
3. **保留 `aria-pressed`**：它是可访问状态，不是视觉样式；读屏器与测试仍能判读选中态。模型名自身的 `fontWeight: 500` 与 effort 小字的 `opacity` 不属于选中态区分，保持不变。

**为什么**：

- **为什么不用背景色**：用户明确要求只要文字颜色；而且通用规则是 `!important`，不覆盖就会在真实宿主里悄悄生效——上一轮只做了内联样式、在单测里看不出，只有把真实 CSS 与节点放在同一页面里量计算样式才会暴露。
- **为什么连字重一起去掉**：字重也是「文字之外的区分手段」；既然要求只有颜色，就统一字重，颜色是唯一信号。

**验证**：`test/task-tier-ui.test.js` 增加断言（按钮带 `de-task-tier__model` 类、无背景色、选中/未选 `fontWeight` 相同）；`test/config-design.test.js` 增加 CSS 覆盖断言（专用类规则存在且排在通用规则之后）。用 Playwright 在 `.de-settings` 真实 CSS 外壳里渲染真实 40 号分片：选中 `color: rgb(47, 111, 237)`、未选 `rgb(122, 122, 122)`，两者 `backgroundColor: rgba(0, 0, 0, 0)`、`borderColor: rgba(0, 0, 0, 0)`、`fontWeight: 400`，hover 同样透明。

**改动文件**：`lib/client-src/40-config-page-task-tier.js`、`lib/client.config.css`、`lib/client.js`（重建）、`test/task-tier-ui.test.js`、`test/config-design.test.js`、`README.md`、`README.zh.md`、`DECISIONS.md`。

## ⛔️ DEC-122 任务档位模型组：点模型名选择，取代 checkbox（2026-12-16）

**取代**: DEC-120 第 3 条（「按档独立的 checkbox 列表」）及第 6 条中与 checkbox 可访问名相关的部分。其余条款（目录来源、TTL 缓存、目录外路由保留、思考强度按档推导）继续有效。

**背景**：DEC-120 把模型组从手填 textarea 改成宿主目录的 checkbox 列表。用户看了实际界面后明确要求：「不要用 checkbox 来选择模型，应用点击模型名称的方式，以及采用高亮/暗淡文字颜色的方式来选择模型和表示模型是否被选中。现在 checkbox 太丑了。」checkbox 的方框在这个高密度目录列表里视觉噪音大，而且「选中/未选」要靠一个小勾来辨认；用户想要的是直接点名字、靠文字本身的明暗一眼看出选没选。

**决定**：

1. **每个模型一个可点击的 `button`**（`40-config-page-task-tier.js` 的 `modelsChecklist`）：显示模型名、原始 id（与名称不同时）与该模型公布的思考强度，取代原来的 `label + input[type=checkbox]`。点一下即 `toggleRoute(tier, route)`，按当前是否已选做布尔翻转；离散动作立即 `scheduleSave({ draft: fresh }, true)` 落盘，与原来的 checkbox 一致。
2. **选中态用文字高亮、未选态用文字暗淡表示**：按钮 `style.color` 选中取 `var(--dsw-alias-state-accent-primary, var(--dsw-alias-state-info-primary, #3b82f6))`、未选取 `var(--dsw-alias-fg-muted, rgba(128,128,128,0.7))`，`fontWeight` 选中 600 / 未选 400。没有任何 checkbox 或勾形图标。选中/未选的语义仍由 `aria-pressed` 承载，读屏器与自动化都能判读。
3. **可访问名不变**：每个按钮用 `aria-label = item.label ?? item.route`（如 `Strong · Pro`），`title` 同值；不再需要 DEC-120 第 6 条为 checkbox 做的 `aria-label` 防覆盖处理（那条改动本身仍保留，普通控件仍挂行标签）。
4. **其余全部沿用 DEC-120 / DEC-121**：目录来自宿主 `llm` 服务并经 `/status` 下发、60 秒 TTL 缓存；三档独立、同一模型可多档选中；目录外已保存路由保留并标出、可点它取消；思考强度只读、按档固定推导；参与模式与判定时机不变。文案从「勾选 / 已勾选」统一改为「点选 / 已选 / 取消选中」（中英词典同步）。

**为什么**：

- **为什么是 `button` 而不是给 `<span>` 挂 `onClick`**：`button` 自带键盘可达（Tab + Enter/Space）、`disabled` 与 `aria-pressed`，在共享 factory 的渲染里不必自己补键盘事件；测试也用 `node.type === "button"` 作稳定 locator。
- **为什么文字色而不是背景色/边框高亮**：用户要的就是「高亮/暗淡文字颜色」；背景或边框会把这个原本安静的列表变成一片按钮块，密度一高反而更难扫。字号 12px、字重差（600 vs 400）作为第二信号，颜色不是唯一区分手段。
- **为什么保留 `aria-pressed` 而不是只靠颜色**：颜色对色觉障碍用户不可靠，`aria-pressed` 让读屏器读到「已按下/未按下」，也让自动化测试不依赖具体色值就能断言选中态。

**红→绿**：改写 `test/task-tier-ui.test.js` 的模型组用例（无 checkbox、4 个 `data-route` 按钮、`aria-pressed` 回显、选中/未选文字色不同、点击选中与取消提交新数组、三档独立、目录外路由、无目录提示、强度只读）。实现前 7 条红（找不到 checkbox/button）、实现后 11/11 绿；`i18n-coverage` 4/4（新增 5 条中英词条）。

**改动文件**：`lib/client-src/40-config-page-task-tier.js`、`lib/client-src/02-i18n-config-dictionary.js`、`lib/client.js`（重建）、`test/task-tier-ui.test.js`、`README.md`、`README.zh.md`、`DECISIONS.md`。

## DEC-121 任务档位的思考强度改为按档固定推导，不再由用户选择（2026-12-16）

**背景**：DEC-120 交付后用户报告设置页出现「以下路由当前不可用，已跳过：XXX（该模型不提供这个思考强度）」。根因是思考强度此前是**每档一个用户配置项**（`taskTier*Effort`）：用户要先知道每个模型公布了哪些 `reasoningEffort` id 才填得对，填错一条不会报错，只会让整条路由在运行时被静默跳过——用户配了模型，却看到「已跳过」，而且改起来无从下手。用户的要求很明确：**不允许用户选择（也不在 UI 上展示可选项），改成按档强制**——关键任务用最高强度、常规任务用默认强度、工具任务有 `off` / `low` 就用它、没有就跟随默认。

**决定**：

1. **思考强度不再是配置项**：`DEFAULTS`、Config schema、`PUT /config` 白名单、`/status` 回显全部去掉 `taskTierCriticalEffort` / `taskTierRegularEffort` / `taskTierToolEffort`。旧配置里残留的这三个键**被忽略而不是报错**（不删用户文件、不 400 旧界面），`validateTaskTierPatch` 也不再校验它们。
2. **新增纯函数 `pickTierEffort(tierId, effortIds)`**（`lib/task-tier.js`）：输入是该模型公布、**按强弱升序**排好的 id 列表（调用方用 `orderEfforts()` 排）。
   - `critical` → 取最后一个（最高档，例如 `max`）；
   - `regular` → `undefined`（不传强度 = 跟随模型默认）；
   - `tool` → 按 `TOOL_EFFORT_PREFERENCE = ["off", "none", "minimal", "low"]` 取第一个存在的；一个都没有 → `undefined`。
   档位定义里用 `effortMode` / `effortLabel` 描述策略，取代原来的 `effortKey`。
3. **适配器改用推导值**（`lib/adapters/task-tier.js`）：`createValidityProbe` 只回答「这个路由能不能用」和「它公布了哪些强度」，不再拿用户填的强度去过滤；`collectCandidates` 为每条候选附上 `pickTierEffort()` 的结果。
4. **自检结果从「可选值清单」改为「推导计划」**：`inspectTaskTierGroups()` 返回 `effortPlan[tier] = { mode, offered, routes: [{ route, effort }] }`（`effort: null` = 跟随默认），取代原来的 `effortOptions`。`invalidRoutes` 只剩三种**模型本身**的原因：`no-llm` / `unknown-provider` / `unknown-model`——`effort-unsupported` 从类型上消失了。
5. **设置页那一行变成只读说明**（`40-config-page-task-tier.js`）：删掉 `<select>`，改为「策略标签 + 每条已勾选路由解析出的具体强度」（如 `strong/pro → max`、`mid/std → 跟随默认`）。标签与解析结果都来自服务端 `taskTierInfo.effortPlan`，前端不再自己推一遍，避免「界面显示的」和「实际生效的」是两个值。行的 `data-field` 保留原名，只作行标识，不再绑定任何配置。

**为什么**：

- **为什么不让用户选**：强度 id 是模型适配器各自公布的，没有统一枚举；让用户填等于让他记住宿主的内部细节，而填错的代价是整条路由被静默跳过（正是用户看到的告警）。按档固定之后，「配了模型却用不上」这一整类故障消失。
- **为什么关键档取最高而不是取中间**：这一档的定义就是「需要强推理、错误代价高」，强度上省下来的钱远小于答错的代价；要省钱应该换档（选更便宜的模型组），而不是在同一档里降强度。
- **为什么常规档不传强度**：不传即跟随模型默认，是模型作者为通用任务调的平衡点，比任何硬编码的中间档更不容易出错。
- **为什么工具档优先 `off` 而不是 `minimal`**：工具任务的判定本身已经说明「不需要推理」，能关就关；`off` / `none` 是同一件事的两种叫法，两者都优先于 `low`。
- **为什么保留 `data-field` 原名**：`test/client-ui.test.js` 的 tab 契约按行标题与字段名断言这一页的结构，保留标识让「哪一行是什么」仍然可测，而它已不再承载配置。

**Rejected**：（1）保留下拉、只是把不支持的选项置灰——用户仍要理解每个模型的强度清单，且「灰色」会被读成「暂不可用」而不是「不需要选」。（2）按模型组取交集自动选强度——同一个组里不同模型公布的强度不同，交集可能为空，等于又回到「某条路由用不了」。（3）在保存时校验用户填的强度、不合法就 400——比静默跳过好，但仍然要求用户先知道 id。

**Consequences / 验证**：

- 新增 `pickTierEffort` 单测（最高 / 默认 / `off`→`low`→`minimal` / 无低档回落默认 / 空清单）；`readTaskTierGroups` 不再返回 `effort`，`taskTierStatusFields` 不再回显强度字段（有断言防止回退）。
- 适配器测试改为断言推导值：`strong/pro`（high,max）→ `max`，`mid/std` → 不传，`cheap/flash`（off,low）→ `off`；`inspectTaskTierGroups` 断言 `effortPlan` 新形状，并断言 `invalidRoutes` 里不再出现 `effort-unsupported`。
- UI 测试改为断言「整页没有 `<select>`、该行没有可交互控件、只读文本显示策略与实际强度」；路由测试断言残留的 effort 键**不落盘、不回显**。
- `node --test test/`：**1240 项、1236 通过**，4 条失败与 `main` 基线逐条相同（tokenhub 旧测试）；`node scripts/build-client.mjs --check` 同步。

**改动文件**：`lib/task-tier.js`、`lib/adapters/task-tier.js`、`lib/index.js`、`lib/client-src/40-config-page-task-tier.js`、`lib/client-src/15-config-values-and-url.js`、`lib/client-src/16-config-patch-and-format.js`、`lib/client-src/02-i18n-config-dictionary.js`、`lib/client-src/06-i18n-template-dictionary.js`、`lib/client.js`（重建）、`test/task-tier.test.js`、`test/task-tier-point.test.js`、`test/task-tier-route.test.js`、`test/task-tier-ui.test.js`、`README.md`、`README.zh.md`、`config.example.yml`、`DECISIONS.md`。

## DEC-120 任务档位模型组改为勾选宿主模型目录，不再手填（2026-12-16）

**背景**：DEC-119 交付后用户提出：「模型组的内容，我不要自己输入；请给模型列表，让我可以进行勾选。」原来的模型组是每档一个 textarea，要求用户自己敲 `provider/model`，还要自己记住宿主里注册了哪些 provider 和模型 id——填错一条只会在保存时被拒或被静默跳过。

**决定**：

1. **模型目录来自宿主 `llm` 服务**（新模块 `lib/model-catalog.js`）：`readModelCatalog(ctx)` 依次调用 `listProviders()` → 每个 provider 的 `listModels(provider)` → 每个模型的 `resolveModelInfo(provider, model)`，整理为 `{ available, providers:[{id,name}], models:[{provider, model, name, route, label, efforts}], effortOrder }`。单个 provider 的 `listModels` 或单个模型的 `resolveModelInfo` 抛错只跳过那一项，不拖垮整份目录；宿主没有 `llm` 服务或没有目录方法时 `available:false`、`models:[]`。**不复用 `/models` 路由**：那个列的是**决策端点**的 `/v1/models`（免费模型/本地决策服务），与用户要挑来做任务切换的聊天模型是两套目录。`effortOrder` 用 `spawn-model.js` 的 `orderEfforts` 排序，前端不再抄一份 `EFFORT_RANK`。
2. **目录随 `/status` 下发并带 60 秒 TTL 缓存**（`createModelCatalogReader`）：并发 `get()` 共享一次读取；`/status` 与保存 `taskTier*` 后的 `PUT /config` 响应里带 `modelCatalog`。缓存只活在进程内存里，不写盘。
3. **前端模型组从 textarea 改为按档独立的 checkbox 列表**（`40-config-page-task-tier.js`）：按 provider 分组，每个模型一个 `checkbox`，显示模型名、原始 id（与名称不同时）与该模型公布的思考强度；已保存的路由回显为已勾选；每行显示「已选 N 个模型」。勾选/取消是离散动作，立即 `scheduleSave(..., true)` 发 `PUT /config` 的 `taskTier*Models` 数组（清空最后一勾也提交 `[]`）。三档各自独立勾选，同一模型可以同时属于多档。
4. **已保存但不在目录里的路由不丢**：如果某档已保存的路由在宿主目录里已不存在（模型下线、provider 被移除），列表下方用警示色列出「以下路由不在当前模型目录中，已保留你原来的勾选：…」，计数包含它，用户可取消勾选但插件不会擅自把它从配置里删掉；原来按档显示的 `taskTierInfo.invalidRoutes` 原因说明保留。
5. **思考强度下拉的选项改为「该档已勾选模型公布过的 effort」∪ 服务端自检结果**，按 `modelCatalog.effortOrder` 排序，保留当前值并带「跟随模型默认」。
6. **可访问性**：`lib/client.config-controls.js` 的 `associateConfigControl` 不再覆盖控件自带的 `aria-label` / `aria-labelledby` / `aria-describedby`。此前同一行里的所有控件都会被强制挂上行的 `aria-labelledby`——勾选列表里每个 checkbox 都会被读屏器念成「关键/攻坚任务 · 模型组」，分不清在勾哪个模型。现在 checkbox 用 `aria-label`（模型的 `label`，如 `Strong · Pro`）作可访问名；没有自有名字的普通 input/select/button 仍挂行的标签，既有行为不变。
7. **空目录提示**：宿主有目录但没有登记模型，显示「宿主没有登记任何可用模型，模型组只能为空。」；宿主没有目录服务，显示「宿主没有可用的模型目录服务，无法列出可选模型。」，不渲染 checkbox。

**为什么**：

- **为什么目录走宿主 `llm` 服务而不是决策端点 `/models`**：任务档位切换的是主对话用的聊天模型，这些模型只登记在宿主的 `llm` 适配器里；决策端点的 `/models` 只列决策小模型，选它来跑任务毫无意义。
- **为什么勾选后立即保存、不做防抖**：checkbox 是一次点击完成一个离散决定，没有「打字途中半截值」的问题；立即落盘与三态分段、思考强度下拉一致。
- **为什么目录外路由要保留**：静默删除用户之前的选择会在模型临时不可用时把配置吃掉；保留 + 标出 + 可手动取消，与「invalidRoutes 只提示不自动删」同一条原则。

**验证**：

- `node --test test/`：**1235 通过 / 1239**，4 条失败与 `main` 基线逐条相同（tokenhub 旧测试）。新增 `test/task-tier-catalog.test.js`（9 条：目录读取、思考强度排序与 effortOrder、空/缺失 llm、单 provider/单模型失败不拖垮、路由格式、TTL 缓存/force/并发共享）；`test/task-tier-ui.test.js` 重写为 11 条（模型组不再是 textarea、按宿主目录渲染 4 个 checkbox 且回显已选、每个 checkbox 有各自可访问名、勾选/取消/清空发带新数组的 PUT、三档独立勾选、目录外路由保留并可取消、空目录/无目录服务提示、思考强度下拉、判定时机、参与方式、自检原因）；`test/task-tier-route.test.js` 扩到 6 条（真实 `apply()` 下 `/status` 的 `modelCatalog`、无 llm 宿主、保存后响应带最新目录与自检）。`node scripts/build-client.mjs --check` 同步；`node scripts/verify-wiring.mjs` 仅剩基线 tokenhub 失败。

**改动文件**：`lib/model-catalog.js`（新增）、`lib/index.js`（导入并接入 `/status` 与任务档位保存响应）、`lib/client.config-controls.js`、`lib/client-src/40-config-page-task-tier.js`、`lib/client-src/02-i18n-config-dictionary.js`、`lib/client.js`（重建）、`test/task-tier-catalog.test.js`（新增）、`test/task-tier-ui.test.js`、`test/task-tier-route.test.js`、`README.md`、`README.zh.md`、`config.example.yml`、`DECISIONS.md`。

## DEC-119 任务档位：按任务类别选模型组与思考强度，取代旧的模型路由点（2026-12-16）

**背景**：用户希望本插件也具备 `dsh-set-model` 那种「让 Agent 自主决策」的能力：允许用户为关键/攻坚任务（思考能力高要求）、常规任务（思考能力普通要求）、工具任务（思考能力低要求）设置模型组与思考强度，再由 decision engine 判定任务类别与模型选择。旧版「模型路由」点（`pointRoute`）只能把机械步骤下沉到**一条**固定的便宜路由，既没有任务类别，也不能控制思考强度。

**决定**（已与用户确认）：

1. **固定三档**：`critical`（关键/攻坚）、`regular`（常规）、`tool`（工具）。每档配一个**模型组**（`provider/model` 路由列表，文本域每行一条，模型 id 可再含 `/`，按第一个 `/` 切分）与一个**思考强度**（`reasoningEffort` id；留空跟随模型默认）。
2. **决策模型在组内选一条**：一次 `choice` 同时定「档位 × 路由」，选项 `r0`… 的文本是 `<类别> — provider/model`，只有一个问题 `route`。不拆成两问，避免小模型给出「类别选工具、路由却挑攻坚组」这类自相矛盾的答案。合法的路由由本地保证——候选只包含经宿主 `listProviders` / `resolveModelInfo` 校验、且提供该档 effort 的路由；没有一条可用就完全不问。
3. **新决策点 `taskTier`（`pointTaskTier`）取代旧 `route` 点**：旧的 `pointRoute` / `routeCheapProvider` / `routeCheapModel` / `routeMax*` / `routeRiskFloor` 与 `lib/adapters/route.js`、`test/route-point.test.js` 全部删除，不再读取（旧配置里这些键会被忽略）。
4. **判定时机是用户可选项**（`taskTierTiming`，三选一）：`turn` 每轮第 1 步判一次、整轮沿用（默认）；`step` 每一步都判；`turn-tool` 每轮第 1 步判一次，上一条相关事件是工具结果时再判一次，且只给出不高于本轮已定档位的候选（只降档、不升档）。
5. **顺带迁移到 DSH 0.3 的模型选择契约**：DSH 0.3 起 `agent/request` 不能再改 provider/model（会抛错），唯一合法途径是 `agent.model.select()`。适配器挂在 `agent/pre-step`（`prepend: true`）：步中（`step` / `turn-tool` 的后续步骤）调用 `select()`，按宿主语义从**下一步**生效；轮首（`step === 1`）若新选择与当前不同，则 `select()` 后返回 `{ kind: 'reject' }` 让这一空转步结束，等 `agent.whenIdle()` 后把刚被 claim 的**同一批消息对象**原样重新入队（前缀回 `next-step`、最后一条 `followup`），在重入队的那次 pre-step 里凭消息 id 认出「本轮已判过」直接放行，于是新档位从第 1 步起生效。子代理会话（`origin === 'subagent'`）不参与（由 `spawnModel` 点负责）。观察模式只询问、不 `select`、不 `reject`。
6. **fail-open 与降级**：点没开、三档全空、路由无效、答案形状不符、决策调用或 `select()` 抛错、当前已是目标选择——都原样放行/不改模型；适配器异常只记遥测。
7. **独立的一级 UI tab「任务档位」**（用户明确要求不能塞进「守卫行为」）：位于「记录与展示」之后、「模型与统计」之前。内容：参与方式（off/observe/enforce，走 `/decisions` 的 `pointsDraft`）、判定时机（分段控件，选完即存）、三档各自的模型组（textarea，防抖 + 失焦落盘）与思考强度（下拉，选项来自 `/status` 下发的 `taskTierInfo.effortOptions`，保留当前值并带「跟随模型默认」）、以及服务端自检出的不可用路由及原因。守卫行为页的决策点列表过滤掉 `taskTier`，不再重复展示。
8. **配置与状态**：`DEFAULTS` 新增 `taskTierTiming` 与三档 `*Models`（数组）/ `*Effort`（字符串）；`Config` schema 用 `z.union` / `z.array(z.string())`；`PUT /config` 白名单加入这 7 个键，落盘前用 `validateTaskTierPatch` 校验（非法时机、非数组模型组、非 `provider/model` 条目一律 400）；`/status` 回显 `taskTierTiming`、`taskTierTimings` 与全部三档字段；每次 `/status` 用 `inspectTaskTierGroups` 做自检并写入 `taskTierInfo`。前端 `draftFromStatus` / `configPatchOf` / `patchDiffersFromServer` 三处同步登记（数组逐元素比较），草稿缺字段时不提交，避免首屏把已保存配置清空。
9. **前端分片编号**：新增 `lib/client-src/40-config-page-task-tier.js`（`renderTaskTierTab`，在组件闭包外、只通过参数取 `draft` / `setDraft` / `row` / `scheduleSave` / `S` / `h` / `t`），原 40、41 号分片顺移为 41、42 号（自定义 provider 编辑器、插件注册）；`brand-rename.test.js` 引用的注册分片路径同步改成 42。

**为什么**：

- **为什么用一个组合 choice 而不是两问**：决策端点只支持 choice / score / noul。两问会让模型给出互相矛盾的类别与路由，而矛盾时唯一安全的处置是整次放弃，等于白问。组合选项让矛盾在结构上不存在，路由合法性仍由本地保证（与 `spawnModel` 同一思路）。
- **为什么轮首必须 reject 再重入队**：宿主 `preStep()` 在派发 `pre-step` 之前就 `model.current()` 快照了本步 selection，在 pre-step 里 `select()` 只能影响下一步；单步任务、以及每轮第一步，如果只 select 就永远在旧模型上跑。reject 不消耗 step、不发请求、不写 user/message，重入队用同一消息对象，凭消息 id 去重，不会来回反复。
- **为什么默认 `turn`**：与旧 route 的闸门精神一致——一个任务的「要不要强模型」在开头就定了，逐步重问只是多花一次调用和等待；需要更细粒度的人可显式选 `step` 或 `turn-tool`。
- **为什么 `turn-tool` 只降不升**：工具结果后模型是在做延续动作，此时判成「攻坚」多半是误判，升回去会把已经下沉的任务又拉回贵模型；只允许降档让这个模式只有省钱的单向收益。
- **为什么思考强度归档位而不由决策模型选**：推理强度是各模型公布的不同 id，让决策模型猜 effort 容易给出模型不支持的 id，宿主会直接拒绝请求；绑定到用户配置的档位、并在候选校验时丢弃不支持的组合，是唯一不会把任务跑挂的做法。

**验证**：

- `node --test test/`：**1218 通过 / 1222**，4 条失败与 `main` 基线逐条相同（tokenhub 预设已从 `lib/providers.json` 删除、测试仍断言它存在）。新增 `test/task-tier.test.js`（8 条纯函数）、`test/task-tier-point.test.js`（15 条适配器：轮首 reject→idle 重入队、observe、off、空配置、候选过滤、已一致不 select、turn/step/turn-tool 三种时机、子代理忽略、select/决策抛错、多消息批次、自检结果）、`test/task-tier-ui.test.js`（6 条真驱动控件断言发出带对应字段的 PUT）、`test/task-tier-route.test.js`（3 条真实路由：PUT 落盘与回显、非法 400、`/decisions` 切模式）；`test/spec.test.js` / `test/engine.test.js` 中旧的 route 用例改写为 taskTier；`test/client-ui.test.js`、`test/settings-section.test.js` 的 tab 契约更新为六个 tab（任务档位在记录与展示之后、模型与统计之前）；`test/i18n-coverage.test.js` 全绿。
- `node scripts/build-client.mjs` 重建 `lib/client.js`，`node scripts/verify-wiring.mjs` 仅剩基线 tokenhub 失败。

**仍然没做 / 说明**：

- 旧配置里的 `pointRoute` / `routeCheap*` / `routeMax*` / `routeRiskFloor` 不做迁移，也不再读取：用户需在「任务档位」页重新填写三档模型组。
- `agent/request` 不再被本插件使用；其他决策点未做 DSH 0.3 适配改造（不在本次范围）。
- 没有对真实 GUI 做 Playwright 点击验证（本机会话里 0.3.0-rc.2 宿主加载的是旧 bundle，需重启后生效）；验证以渲染测试 + 真驱动交互测试 + 真实路由测试为准。

**改动文件**：`lib/task-tier.js`（新增）、`lib/adapters/task-tier.js`（新增）、`lib/adapters/route.js`（删除）、`lib/points/spec.js`、`lib/decision-points.js`、`lib/index.js`、`lib/outcomes.js`、`lib/stats.js`、`lib/session-events.js`、`lib/client-src/02-i18n-config-dictionary.js`、`04-i18n-misc-dictionary.js`、`06-i18n-template-dictionary.js`、`15-config-values-and-url.js`、`16-config-patch-and-format.js`、`30-config-sections-meta.js`、`36-config-page-guard-items.js`、`39-config-page-render.js`、`40-config-page-task-tier.js`（新增）、`41-config-page-custom-providers.js`（原 40 重命名）、`42-plugin-registration.js`（原 41 重命名）、`lib/client.js`（重建）、`lib/client-src/README.md`、`config.example.yml`、`scripts/verify-wiring.mjs`、`scripts/verify-endpoint.mjs`、`test/spec.test.js`、`test/engine.test.js`、`test/outcomes.test.js`、`test/route-point.test.js`（删除）、`test/client-ui.test.js`、`test/settings-section.test.js`、`test/brand-rename.test.js`、`test/task-tier*.test.js`（新增 4 个）、`README.md`、`README.zh.md`。

## DEC-118 把 trial 的答案画到配置页上：能答题 ≠ 答得准（2026-12-10）

**背景**：DEC-117 让服务端开始把 trial 的 `answer`（那次真实决策请求返回的 noul）写进 `/status` 的通道摘要，但前端没画——数据在了没人看得见。用户要求补上这一半，并明确**不要**顺手做「96 个 GET」的探测触发改造（那是另一件事，范围不许扩大）。

**决定**：

1. **答案进悬浮说明，不占按钮主行。** 按钮主行已经有「主机名 + 延迟 + ★」，再塞一个 0..1 的数字只会把可比较性弄丢。悬浮说明里加一行 `试答答案 0.91`，与地址、模型、密钥末四位、延迟、档位并列。
2. **低于 0.5 时给两个可见信号**：按钮上标 `⚠`，摘要行追加一句「试答答案偏低：0.12（能答出题，但可能答不准）」。理由：`⚠` 单独出现时用户不知道它在警告什么，而不悬浮就永远看不到说明——摘要行是唯一不需要交互就能读到的地方。
3. **0.5 是提醒阈值，不是判据。** 服务端的档位仍只看答案形状（DEC-117 第 3 条：方向不作通过判据）；前端这个阈值只决定「要不要提醒人看一眼」，不影响任何自动选择。模型校准各不相同，把 0.4 当失败会在界面上否掉一条能用的通道。
4. **答案按两位小数显示，不用百分数。** noul 是端点给的分数，不是校准过的概率；`91%` 会让用户以为它有概率含义。

**为什么**：

- **为什么值得到前端来**：`trial` 档的语义是「端点答得出题」，这条信息对用户最有用的部分恰恰是**答得怎么样**。只显示「已试答」等于把最有诊断价值的那一列扔掉了——同一件事在服务端日志里也发生过一次（DEC-114 只看状态码）。
- **为什么不把低答案的通道自动降档**：降档会让它落到 `models`，而 `models` 与 `trial` 的区别是「能不能答」。「答得不准」是模型行为，不是通道能力，混进档位会让排序表达错误的东西。人工判断，与「手动选择压过测速」同一条原则。
- **为什么摘要只对**当前生效**的那条给提醒**：其它通道的偏低答案在悬浮说明里已经能看到，摘要行是单行，堆两条以上就没人读了。

**红→绿**：新增 2 条渲染测试，实现前全红。

| 用例 | 钉住什么 |
|---|---|
| 答案出现在悬浮说明里；没有答案的通道不得凭空显示 | 数据真的画出来了，且不编造 |
| 答案偏低时按钮有 `⚠`、摘要给出说明；正常答案不加标记 | 提醒既可见又可解释，且不误伤 |

顺带修了一次自己引入的 bug：`lowNote` 一开始声明在 `summary` IIFE 的中间，而前面两条 `return` 先用了它——`Cannot access 'lowNote' before initialization` 被两条既有测试当场抓到。这条记在这里是因为它正是「声明位置必须在使用之前」的一类错误，靠测试而不是靠眼睛抓到的。

**验证**：全套 `node --test test/` **1199 通过 / 1203**，4 条失败与 `main` 逐条相同（tokenhub 既有问题）。`lib/client.js` 已重建（`node scripts/build-client.mjs`），`client-build.test.js` 的「产物 == 构建(源)」断言与 `i18n-coverage.test.js` 的漏翻检查均通过。分片尺寸：`34-config-page-free-channels.js` 163 行、`02-i18n-config-dictionary.js` 206 行、`16-config-patch-and-format.js` 326 行，均在 500 行预算内。

**仍然没做**（用户明确排除 / 属另一件事）：`ping` / `models` 由 `/status` 轮询驱动、GUI 开着时每小时约 96 个 GET 的触发问题**没有动**。

**改动文件**：`lib/client-src/34-config-page-free-channels.js`（答案与提醒）、`lib/client-src/16-config-patch-and-format.js`（`formatScore`）、`lib/client-src/02-i18n-config-dictionary.js`（两条模板文案）、`lib/client.js`（重建产物）、`test/free-candidates-ui.test.js`（+2）、`README.md`、`README.zh.md`、`DECISIONS.md`。

## DEC-117 探测要读回答案、结论缓存拆成独立模块，并更正 DEC-114 的三处过度断言（2026-12-10）

**背景**：用户读完 DEC-114 后追问「用尽你的力气回答你的改动是否合理」，并接受了随后的自查结论。自查暴露的不是方向错，而是**证据强度被夸大**，以及**改动本身没有解决用户最初的问题**：他说的「这个请求体没有携带任何有意义的内容」，在 DEC-114 之后依然成立——那次只让请求**良构**，仍然只看 HTTP 状态码，`answers` 从来没被读过。本条同时做两件事：把探测改成真能证明「这条通道会裁决」，并把 DEC-114 里站不住的说法更正掉。

**决定**：

1. **trial 必须读回答案，形状合格才算通过。** 通过判据从「HTTP 2xx」改成「2xx **且** `readNoul(answers, "ready")` 有值」。形状的权威用 `lib/points/spec.js` 的 `readNoul`（`type === "noul"`、有限、落在 [0,1]），不另写一套校验——探测与实跑若各有一套「什么算合格答案」，就会出现「测速说能裁决、实跑解析不出」的老偏差。2xx 但答案不可读落在 `models` 档，错误文案写明是答案的问题。
2. **题面从反问改成答案确定的陈述，并显式写 criteria。** 由 `Is this request well formed?` 改为 `The request body contains a non-empty questions object.`，`criteria` 自己写清而不是依赖 `normalizeNoulCriteria` 的通用兜底句。理由见「为什么」第 2 条。
3. **noul 的方向不作通过判据。** 一道明确为真的题答成 0.4 属于模型校准偏差，不是通道不可用；方向原样带在结果的 `answer` 字段里供人判断，并透出到 `/status` 的通道摘要。档位只表示「端点确实答得出来」。
4. **缓存规则拆成 `lib/trial-cache.js`**（TTL / 指纹 / `shouldTrial` / `mergeTrialVerdicts` / `recordVerdicts`），发请求的实现拆成 `lib/probe-steps.js`（ping / models / trial 各一步 + 注入项上下文），`lib/free-probe.js` 只留「对哪些通道、按什么顺序、怎么并发」。这是 DEC-114 留下的尺寸债：那次把 `free-probe.js` 从 269 推到 **375** 行、`refreshProbes` 从 31 推到 **67** 行，两条都越过本仓库 300 / 40 的目标线。现在：`free-probe.js` **151**、`probe-steps.js` **297**、`trial-cache.js` **149**，`refreshProbes` **36**。
5. **合并缓存结论时只补档位，不补延迟。** DEC-114 的 `mergeTrialVerdicts` 会把缓存的 `latencyMs`（可能半小时前）一起盖回去，而 `probedAt` 每轮刷新——界面于是显示「刚到测量时间、300ms」，实际那是半小时前的数字。现在延迟永远用本轮的，缓存只提供 `tier`，并带一个 `cachedAt` 说明档位是什么时候判断的。
6. **`probeAll` 不再把整个 options 展开给 `probeCandidate`**（DEC-114 把 `trialIds` / `trialBudget` 也传了进去），改成显式白名单 `probeOptionsOf`。

**对 DEC-114 的更正（三处，均为过度断言）**：

1. **`noul: 0.001` 的归因撤回。** DEC-114 写「你那个 `noul: 0.001` 就是这份漂移的产物」——这是**未经证实的因果**。缺 `criteria` 是客观事实（可从 diff 读出），但模型那句 0.001 完全可能是在判断「这份请求没有实质内容」（用户的原始观点），而不是「缺字段」。两种解释都成立，当时选了对自己改动有利的那一种。改法本身不需要这个因果：形状同一是独立成立的正确性要求。**更正**：因果降为待验证假设，不写进任何结论。
2. **「一个会话最多测一两次」撤回。** 30 分钟 TTL 意味着每小时仍到期两轮 × 3 条 = **6 个决策 POST**。相对 DEC-114 之前的 36 个是 **6 倍**下降，不是「一两」。
3. **h2 连接数的归因撤回。** DEC-114 写「`main` 17、改后 16，反而少了一条」。同一提交连跑三次得到 **15 / 15 / 16**，与 `main` 的 17 无显著差异——那是噪声，不是收益。

**为什么**：

- **为什么「200 但没答案」必须落在 models 而不是 trial**：`trial` 档在排序里压过一切（`tier` 是第一关键字），而一条只会回空壳的通道一旦拿到 `trial`，就会长期压过一条真正能裁决的通道。档位的语义必须是「证据强度」，不是「HTTP 好不好看」。
- **为什么不把方向做判据**：把 0.4 判成失败，等于用一次模型校准的偏差否掉一条能用的通道；而把 0.4 判成成功，又等于承认「答案是多少都行」。所以只判形状、不判方向，方向给人看。
- **为什么保留 `models` 这一档而不是二档到底**：`/v1/models` 通过已经证明 key 与地址搭配正确，这与「不收这道题」是两件事；合成一个档会让用户没法区分「我的 key 错了」和「这个端点不认这个题型」。
- **为什么拆三个文件而不是继续注释**：DEC-114 已经把两个文件推到目标线之外，再往同一个文件加「读答案」只会更糟。按「发请求 / 缓存规则 / 编排」拆，是让每个文件的职责与它的大小同时成立。

**红→绿**：新增/改写 9 条测试，实现前全红（`answer` 未读、空 `answers` 仍判 trial、越界 noul 仍判 trial、非 JSON 响应抛错、题面仍是反问、`merge` 仍覆盖延迟、`recordVerdicts` 未导出）。

| 用例 | 钉住什么 |
|---|---|
| trial 成功必须读到合法 noul，答案写进结果 | 通过判据从状态码改成答案 |
| 2xx 但无 `answers` / `answers` 为空对象 | 「200 壳子」不再算通过 |
| 拿 `choice` 冒充 `noul` | 题型必须对 |
| `noul` 越界 / 非数值（1.4、-0.1、NaN、字符串） | 不夹取、判为不可读 |
| 响应体不是 JSON（HTML 错误页） | 不抛错，退 models |
| 题面不得是反问、必须带自己的 criteria | 题目本身可解读 |
| `mergeTrialVerdicts` 只补档位、延迟用本轮的 | 界面不再显示半小时前的数字 |
| `recordVerdicts` 只刷新深探测过的通道 / 指纹不符即丢弃 | 失败的通道不会每轮重测 |
| 探针体与 `buildRequestBody` 逐字同形 | DEC-114 的不变式继续成立 |

**验证**：全套 `node --test test/` **1197 通过 / 1201**，4 条失败与 `main` 逐条相同（tokenhub 系列：`tokenhub` 已从 `lib/providers.json` 删除、测试仍断言它存在）。真实出网计数 `NODE_DEBUG=http2 … | grep -c "Http2Session client: created"`：同一提交三次 **15 / 15 / 16**，`main` 17——**不声称任何改善**（见更正 3）。

**仍然没做**（写清以免被当成已完成）：

- `ping` / `models` 仍由后台 reconciler 的 `/status` 轮询驱动，GUI 开着时每 5 分钟一轮、每小时约 96 个 GET。真正的修法是让探测只由「配置页真的在看」触发（`/status?probe=1`），要同时改客户端与路由，属另一件事。
- 界面尚未显示 `answer`（数据已进 `/status`，前端未画）。要看它得先重建客户端分片（`npm run build:client`），本轮不碰前端以免扩大范围。

**改动文件**：`lib/probe-steps.js`（新增）、`lib/trial-cache.js`（新增）、`lib/free-probe.js`（只留编排）、`lib/index.js`（改用 trial-cache、`refreshProbes` 缩到 36 行）、`lib/free-candidates.js`（摘要透出 `answer`）、`test/free-probe.test.js`（+7）、`test/trial-verdict-cache.test.js`（改写 +2）、`test/probe-body-parity.test.js`（改写 +1）、`test/free-candidates-route.test.js`（桩补 `answers.ready`）、`README.md`、`README.zh.md`、`config.example.yml`、`DECISIONS.md`。


## DEC-116 旧版本已无用户，删掉整层旧文件名/旧目录兼容（取代 DEC-115 的白名单第 1 类）（2026-12-09）

**背景**：DEC-115 把 `startlux.yml`、`dsh-startlux-decision`、`dsh-startlux-guard` 留在白名单里，理由是「老用户磁盘上真实存在的文件名与目录名，改掉 = 升级后读不到配置」。用户随后确认**本机已无旧版本用户**。前提消失，结论就要跟着变——否则那三个字面量会以「历史契约」的名义永久留在代码里，而这正是 DEC-115 想消灭的东西。

**决定**：不是把常量改个名了事（把 `dsh-startlux-decision` 改名成 `dsh-decision-engine` 只会和主目录撞车，或造出一个谁也不认识的目录名），而是**整层兼容删掉**：

1. `lib/index.js`：删除 `LEGACY_CONFIG_FILE_NAMES`、`legacyConfigPaths()`、`migrateLegacyData()` 及其调用与启动日志分支。`resolveConfigPath()` / `resolveTelemetryDir()` / `hasAnyPriorConfig()` 从「候选五处以上」收缩到「新目录 + 家目录根部旧地址」两处——**目录结构迁移（`migratePluginDataDir`）保留**，它处理的是 `$DSH_HOME` 根 → `plugins/` 的搬家，与品牌无关，且迁移失败时仍需要回退读取。
2. `scripts/migrate-profile.mjs` 整个删除：它存在的唯一目的就是把 `dsh-startlux-decision` 的 profile 行改写掉。同时从 `package.json` 的 `files` 白名单里移除。
3. `test/config-rename.test.js`（4 个用例）整个删除：它测的就是被删掉的迁移。`test/fresh-install-default.test.js` 的两条旧路径用例合并重写为「家目录根部旧地址」一条；顺带修掉一个**一直没生效的用例**——原来那两条各自 seed 了 `dsh-decision-engine/config.yml` 与 `dsh-startlux-decision/startlux.yml`，前者与上一条用例的 seed 位置重复，等于没测到新位置。
4. `scripts/verify-endpoint.mjs`、`config.example.yml`、`.gitignore` 同步去掉旧文件名。
5. `test/providers.test.js` 里「旧目录名必须留在回退表」的断言**直接删掉，不改成反向断言**：在测试源码里写死那个旧字面量，本身就会让 `test/brand-rename.test.js` 的扫描命中。把「旧名字必须彻底消失」交给品牌守卫统一守，一条规则一个地方。

**为什么不保留「改了名但没用」的兼容分支**：留着 `dsh-startlux-guard` 之类的读取路径，等于永久维护一条没人走的代码，而它每次都要在启动路径上 stat 三次。更糟的是它会让「配置到底从哪读的」永远说不清——DEC-115 的注释里已经承认这一点。

**红→绿**：`test/brand-rename.test.js` 的契约白名单从 7 条收缩到 2 条（只剩 `StartLux Decision` / `StartLux SystemOne` 端点类型字符串），改完 4/4 绿，且全仓裸旧品牌归零（`DECISIONS.md` 历史条目除外）。全量 `node --test test/`：1191 项 / 1187 通过 / 4 失败，4 项仍是基线 `main` 上同样红的 `tokenhub` 预设缺失。用例总数 1196 → 1191（删 4 条迁移用例、合并 1 条）。

**遗留（本次不修，已确认非本次引入）**：测试进程偶发挂起。`test/save-path.test.js` 8 个用例本身只跑 45ms，进程却要 1s–12s 才退出，且基线 `main` 上同样如此（实测 12.9s / 1.1s / 1.9s 抖动）。症状指向事件循环里有未释放的句柄——优先怀疑 `lib/index.js` `/models` 处理器里的 `AbortSignal.timeout(20000)`：它的定时器在 fetch 早已返回后仍然挂着。这一条与品牌无关，单独立项修。

## DEC-115 旧品牌 StartLux 退出代码与界面，只保留三份对外契约（2026-12-09）

**背景**：仓库早已叫 `dsh-decision-engine`（改名两次：`dsh-startlux-guard` → `dsh-startlux-decision` → 现名），但旧品牌还散在 148 处：导出的类仍叫 `StartluxClient`、三个错误类和三个错误码是 `STARTLUX_*`、`package.json` 还挂着 `startlux` 关键词，最要紧的是**注册时写死的设置项标题还是「StartLux 守卫」/「StartLux Guard」**——`locale/zh.json`、`locale/en.json` 的 `meta.title` 早已是 `Decision Engine`，两处文案各说各话；宿主最终渲染哪一个本次没有实测，但让注册表里留着旧品牌本身就是错的。

**决定**：

1. **自有名称统一到 `DecisionEngine*` / `DECISION_ENGINE_*`**（仓库里已有的 `DecisionEngineNavIcon`、`DECISION_ENGINE_CLIENT_LOADED__` 就是这套惯例）：`StartluxClient` → `DecisionEngineClient`、`StartluxPage` → `DecisionEnginePage`、三个错误类同前缀、`startluxLifecycle` → `decisionEngineLifecycle`。
2. **界面标题改成 `Decision Engine`**，与 `locale/zh.json`、`locale/en.json` 的 `meta.title` 对齐；i18n 字典里两条旧条目删掉——`"StartLux 守卫"` 与 `"决策引擎": "Decision engine"` 重复，`"StartLux 官方端点…"` 对应的 provider 预设早已不存在，是孤儿键（原文没有 emitter）。
3. **保留三类字面量，一律不替换**，它们是契约不是品牌：
   - `startlux.yml` / `dsh-startlux-*`：老用户磁盘上真实存在的文件名与目录名。改掉 = 升级后读不到配置，用户唯一感知是「我的 API key 没了」。
   - `StartLux Decision` / `StartLux SystemOne`：第三方网关在 `supported_endpoint_types` 里回给我们的类型字符串，是对方的协议常量；改名会让模型下拉静默清空。
   - `startlux-decision-v1.1-27b-autothink`：服务商真实模型 id，写在遥测样例与 `docs/lessons/` 里。
4. **注释里提到端点类型的地方改写成语面量本身**（`按 StartLux 系端点类型` → `按 \`StartLux Decision\` / \`StartLux SystemOne\``），这样既不丢信息，也不留裸品牌。

**为什么把边界写成测试而不是靠人眼**：更名从来不是一次性动作——类名、错误码、i18n 文案、关键词会各自漂移，两次改名之后就漂到了「面板标题还是旧品牌」这个状态。新增 `test/brand-rename.test.js` 4 条：扫描全部源码/文档（`DECISIONS.md` 除外，append-only 日志里的旧名是史实），把白名单契约字面量掩码后不许再有裸 `startlux`；另加导出面、面板标题、关键词三条正向断言。以后新增白名单条目必须说清「这是谁的契约」。

**红→绿**：新增 4 条在改动前全红（扫描命中 20+ 文件；`DecisionEngineClient` 未导出；注册标题非 `Decision Engine`；关键词仍有 `startlux`），改动后 4/4 绿。全量 `node --test test/` 1196 项、1192 通过、4 项失败——这 4 项是 `tokenhub` 预设相关的**既有红**（基线 `main` 上同样红，`lib/providers.json` 里没有 `tokenhub`，与本次改名无关）。`node scripts/build-client.mjs --check` 通过（`lib/client.js` 由 `client-src` 重建）。

**代价与遗留**：

- 导出的 `StartluxClient` 改名属于**对包使用者的破坏性变更**，当前版本 2.4.2 若按语义化版本发布需要 major。使用者若 `import { StartluxClient }`，升级后拿到 `undefined`——这一点必须写进发布说明。
- 三个错误码从 `STARTLUX_*` 变成 `DECISION_ENGINE_*`，对按 `info.code` 做匹配的外部自动化同样是破坏性的。
- `DECISIONS.md` 里历史条目仍写 `StartluxClient`（append-only，不改写历史）；读旧条目时以本条为准。
## DEC-114 通道探测的请求体必须走唯一构造器，trial 结论按指纹缓存（2026-12-07）

**背景**：用户观察到插件在向免费通道大量发送同一个「空」请求（`state: {probe: true}`、只有一道 `alive` 题、`think_mode: "never"`），并追问「这种请求有意义吗」。抓到的响应是 `{"answers":{"alive":{"type":"noul","noul":0.001}},...}`——**模型明确回答「这个请求不是良构的」**，而插件只判了 HTTP 200，把这句话整个丢掉了。

**根因（两个，彼此独立）**：

1. **探测体是手写的，已经和真实请求漂移。** `lib/free-probe.js` 的 `trialBody()` 刻意绕开 `buildRequestBody()`（旧注释的理由是「候选只有四个字段，凑不出完整 provider」）。2026-11-23 给 noul 补 `criteria: {true,false}` 的改动只落在构造器里，副本没跟上；`think_mode` 还被硬编码成 `"never"`，而真路径对不支持该字段的端点是**省略**它。于是探测发出的请求按线协议确实畸形——模型那句 `0.001` 是对一份畸形请求的正确回答。后果不止「答非所问」：端砚这类缺 `criteria` 就回 400 的端点，会在测速里被判成 `trial HTTP 400`、降级到 `models` 档，而 `tier` 是排序的第一关键字，一条实际能用的通道因此永远排不到前面，真实的决策请求跟着被改道。
2. **trial 是真实决策请求，却跟着 5 分钟测速 TTL 一起重生。** 结论回答的是「这条通道认不认决策端点」——通道的静态属性；但旧实现把它塞进 5 分钟一轮的测速里，而 `/status` 由客户端 reconciler 每 60 秒轮询一次（`lib/client-src/41-plugin-registration.js`），GUI 开着就每 5 分钟触发一轮：三条最快通道 × 12 轮 = **每小时 36 个决策 POST，结论从头到尾一样**。DEC-113 只更正了「启动时也测」这条文档偏差，没有触及「trial 不该按延迟的节奏重来」。

**决定**：

1. **请求体只准有一处定义。** `wire-protocol.js` 新增 `buildDecisionBody(target, payload)`：`target` 只要 `{ model, protocol, thinkMode, supportsThinkMode }`，一条候选通道刚好能给全。`buildRequestBody(provider, payload)` 退化成薄壳（把 provider 抽成 target）。热路径、配置页「测试」、通道探测、两个校验脚本此后全部从这一处出去。
2. **静态守卫钉住「没有第二份实现」**：测试断言 `lib/free-probe.js` 整个文件只有**一处** `JSON.stringify(`，且它必须直接包住 `buildDecisionBody(...)`。手写请求体必然要自己序列化一次，这条判据比「别忘了补字段」更难绕过。
3. **trial 结论按通道指纹缓存**（`TRIAL_TTL_MS = 30 分钟`）。指纹 = `id + baseUrl + model + key`：服务端换 key / 换地址 / 换模型后旧结论自动失效，`id` 相同也不例外——拿旧结论评价「id 一样但目标已变」的通道是最误导人的复用。指纹只在内存里当键，绝不进 `/status` 或日志。
4. **只 ping 的轮次用缓存补回档位**（`mergeTrialVerdicts`）：本轮 `failed` 以本轮为准（此刻就是不通）；本轮已有深探测结论时新证据压过缓存；其余情况按 `tierRank` 取更高的一档，并带上它自己的 `latencyMs`——否则一条已证明能裁决的通道会在两轮之间掉回 `ping` 档，排序与默认通道跟着抖。
5. **`/server-provider` 只重置 `probeState`，不清 `trialVerdicts`**：同一条通道再花一次决策请求得到的答案还是同一个；真换了通道的，指纹自然对不上。

**为什么**：

- **为什么不删掉 trial**：它是唯一能区分「端点活着」与「端点认决策协议」的一档——实测 SiliconFlow 只通 `/systemone`，`/v1/decisions` 回 404；ping 与 models 都抓不到这件事。
- **为什么不调 TTL 或轮询间隔**：频率不是杠杆。trial 根本不该待在延迟循环里；调小只会让「每小时 36 次」变成「每小时 12 次」，问题依旧。
- **为什么不拿 `noul: 0.001` 判探测失败**：它是对畸形请求的正确回答，拿它判死会误伤健康端点。修的是请求体本身；形状校验（`answers.alive.type === "noul"`、值落在 [0,1]）**留作后续**，因为它需要与「答案值不参与通过/失败」这条口径一起定，本轮不做。
- **`0.001` 的教训写在这里而不是只写在代码注释里**：这次漂移是「文档里承诺形状一致、代码里两份实现」的典型；两次改动相隔两周，没人红过。

**红→绿**：新增 `test/probe-body-parity.test.js` 4 条 + `test/trial-verdict-cache.test.js` 8 条 + `test/free-candidates-route.test.js` 1 条端到端。实现前红的是：探针体与 `buildRequestBody` 深比较失败、`criteria` 缺失、静态守卫命中第二处序列化、三个 helper 未导出；实现后 13/13 全绿。

| 用例 | 钉住什么 |
|---|---|
| 探针体 = `buildRequestBody` 的结果（逐字深比较） | 形状一致性，不再靠两份代码「长得像」 |
| 三种 `endpointStyle` 探测体一致 | 协议固定 systemone，只有路径不同 |
| 单一序列化静态守卫 | 防止有人为省一次 import 再抄一份 |
| 指纹随 key / model / baseUrl / id 变化 | key 轮换后旧结论不得复用 |
| TTL 内不重测、过期重测、没结论必测 | 频率语义 |
| 合并：缓存补档位 / failed 不被盖 / 新证据优先 / 指纹不符不套用 | 只 ping 那几轮的档位与排序稳定 |
| `probeAll` 的 `trialIds` | 只有点名的通道才做深探测 |
| 二次「重新获取」零决策探针，且档位仍是 `trial` | 端到端：既省了请求，又没丢结论 |

**验证**：全套 `node --test test/` **1192 通过 1188 / 失败 4（共 1192）**。4 条失败全部是既有问题：`test/providers.test.js` 的 tokenhub 系列（`tokenhub` 已从 `lib/providers.json` 删除、测试仍断言它存在；在 `main` 上单独跑该文件同样是 3 条失败，全量时并发下多出一条同族用例，均与本次改动无关）。`test/save-path.test.js` 在 worktree 下单独跑 8/8。真实出网计数用 `NODE_DEBUG=http2 … | grep -c "Http2Session client: created"`：`main` **17**、本改动后 **16**——没有新增，反而少了一条（少掉的是那一轮 trial 的 POST）。剩余的 16 条是本仓库既有的测试出网问题（见 AGENTS 记录的 17 条事故），不在本次范围。

**已知未做**（写清以免被当成已完成）：

- `ping` / `models` 仍每 5 分钟一轮、由后台 reconciler 的 `/status` 轮询驱动（每小时约 96 个 GET）。真正的修法是让探测只由「配置页真的在看」触发（`/status?probe=1`），本轮刻意没做——它要同时改客户端与路由，属于另一件事。
- 探测仍然只看状态码，不校验 `answers` 的形状与取值范围（见上）。

**改动文件**：`lib/wire-protocol.js`（`buildDecisionBody` + `buildRequestBody` 变薄壳）、`lib/free-probe.js`（探测体改走构造器、`TRIAL_TTL_MS` / `trialFingerprint` / `shouldTrial` / `mergeTrialVerdicts`、`probeAll` 支持 `trialIds`）、`lib/index.js`（`trialVerdicts` 状态、按需 trial、排序合并缓存结论）、`test/probe-body-parity.test.js`（新增）、`test/trial-verdict-cache.test.js`（新增）、`test/free-candidates-route.test.js`（+1）、`README.md`、`README.zh.md`、`config.example.yml`、`DECISIONS.md`。

## DEC-113 「启动预取免费配置」这个触发点其实没接上：补上它，并更正测速的同类文档偏差（2026-12-01）

**背景**：用户问「如果用户不打开使用免费模型，但是打开免费模型兜底，这个模型配置会下载吗？」。查代码：会——`prefetchBackupConfig()` 的两道闸正是「`backupModel` 开」且「`serverProvider` 关」，这个组合恰好是它唯一服务的场景。但顺着核对触发点时发现，DEC-075 写下的**三个触发点里「启动」那个从来没接上**：`prefetchBackupConfig()` 全仓只有两处调用，`GET /status`（`lib/index.js:5026`）与 `classify()` 开头（`:2607`）。实测（`DSH_HOME` 指到临时目录、下发端点打桩、跑真实 `apply()`）确认：`apply()` 之后等 3 秒、既不开配置页也不发生决策，下发端点请求数为 **0**。

**根因**：DEC-075 的实现提交（`89f4875`）只加了两个调用点，而函数注释与 DEC 条目都写了三个。文档承诺的是「开箱即用，不必等第一次失败」，代码给的是「第一次决策或第一次打开配置页时才取」。影响面有限但不为零：装了插件、开着兜底、又一直没打开过设置页的用户，若在第一分钟内主模型报错，会看到「免费模型配置尚未获取」——而那正是兜底最该有用的时刻。实际缓解来自客户端每 60 秒轮询 `/status`（`lib/client.js:9704`/`9720`），它顺带走到了预取，所以这个窗口通常不超过一分钟。

**决定**：

1. **接上启动这一个触发点**：在 `apply()` 末尾、`reloadOwnConfig` 落定之后加一条独立链 `void reloadOwnConfig().catch(() => {}).then(() => prefetchBackupConfig())`。**不并进**旁边那条 `.then(emitBootLog, emitBootLog)`——那条的职责是打启动日志、失败也要打；这条只关心「配置读完了」。
2. **必须等 `reloadOwnConfig` 落定再喊**：`prefetchBackupConfig` 的第一道闸读 `cfg.backupModel`，而 `cfg` 要等这次读文件才合成完成。提前喊会在内置默认值（`backupModel: false`）上判一次「没开」，于是开着的用户照样要等第一次决策——那正是要消灭的窗口。
3. **启动路径绝不 await**：取配置是旁路，一个卡住的下发端点不能拖住插件启动。并发去重与 30 秒失败重试下限都在 `ServerConfigSource` 里，启动喊一发是安全的。
4. **不动测速（`refreshProbes`）**：它同样被 DEC-099 与 README 写成「启动时也测」，但**刻意不补**。两者成本不同量级——取配置是一次 GET、缓存 10 分钟；测速要对每条通道打 ping / models，并对最快的那几条真的发一道决策题（花额度）。每次启动都跑一轮，等于把「打开面板才付」的诊断成本变成「开机就付」，而启动时并没有人在看测速结果。因此选择**改文档**而不是加行为：函数注释、`freeModelCandidate` 的 schema 描述、`config.example.yml`、README（中英）四处统一改成「打开配置页时 / 点重新获取时」。
5. **DEC-075 与 DEC-099 的旧文字不删不改**（append-only），由本条 `更正`。

**为什么**：

- **为什么不在 `classify()` 里兜住这个窗口**：那里已经有一发预取，但它是**同一次调用的主模型请求已经发出去之后**才跑，救不了这一次；而且它要求先有决策发生。启动这一发才是「开箱即用」。
- **为什么两条链分开而不是串成一条**：串起来会让「打启动日志」与「取免费配置」共享一个失败分支——日志那条是 `then(f, f)`（失败也打），预取那条要吞掉失败。混在一起后，读配置失败时到底该不该预取会变得难以推理。
- **为什么测速不改代码**：需求是「提前下载免费模型配置」，指的是那份下发配置（一次 GET），不是测速结论。测速是诊断，它的结论只在人看面板时有意义。

**红→绿**：新增 `test/backup-prefetch-startup.test.js` 4 条，实现前 2 条红（`启动后应自动请求一次下发端点，实际一次都没有` / `启动应至少试一次`），实现后 4 条全绿：

| 用例 | 钉住什么 |
|---|---|
| 开着兜底、不开免费模型 → 启动后自动取一次 | 需求本身（DEC-075 的第一个触发点） |
| 两个开关都关 → 启动时零请求 | 默认行为逐字不变 |
| 两个都开（免费模型已是主模型）→ 零请求 | 互斥闸在启动路径同样成立 |
| 启动预取失败只试一次 | 30 秒重试下限仍管用，启动不会变成循环 |

另有一条时序断言：`apply()` 返回时下发请求数必须仍是 0——启动路径不等网络。

**验证**：`node --test test/backup-prefetch-startup.test.js` 4/4；全套 `node --test test/` 在 `main` 上改动前 **1168 通过 / 7 失败（共 1175）**，改动后 **1172 通过 / 7 失败（共 1179）**——新增的 4 条全过，失败数一条未增，无回归。7 条失败全部既有：`test/providers.test.js` 的 6 条（`tokenhub` 已由 `7ffe1cd` 从 `lib/providers.json` 删除，但测试文件仍断言它存在），以及 `test/sandbox-escalation.test.js` 的 1 条对绝对路径敏感的用例（它只在主仓路径下失败，在 worktree 路径下通过；单独跑该文件 15/15 全绿）。两者都与本次改动无关。

**改动文件**：`lib/index.js`（启动链接线 + `prefetchBackupConfig` 之外的 `refreshProbes` 注释更正 + `freeModelCandidate` schema 描述更正）、`test/backup-prefetch-startup.test.js`（新增）、`README.md`、`README.zh.md`、`config.example.yml`、`DECISIONS.md`。

## DEC-112 端点风格字段必须有合法值：空串会让**所有保存**静默失败（2026-12-01）

**背景**：用户连报三个现象——① 一打开设置总是选中 `Impossibl`，模型列表里是 `convaiinnovations/*`；② 切到别的 provider，那两个模型也不消失；③ 即便选了别的 provider，实际请求用的还是 Impossibl 的模型。三条看起来像「模型列表串台」，实际是**同一个根因**。

**根因**：DEC-108/111 修「删除自定义 provider」时，把老的单槽字段一并清空，其中 `customEndpointStyle` 被写成了**空串**。但这个字段是**有枚举约束**的（只认 `auto` / `decisions` / `systemone`），于是形成一条闭环：

1. `config.yml` 里 `customEndpointStyle:` 为空；
2. `/status` 用 `cfg.customEndpointStyle ?? "auto"` 回显——`??` 只兜 null/undefined，**空串照样透传**，界面拿到 `""`；
3. 界面每次保存都把 `""` 原样提交（`configPatchOf` 总是提交这一项）；
4. `validateProviderPatch` 回 400「未知端点风格」——**每一次保存都失败**；
5. 失败是静默的（只写状态行），于是 provider 从未真正切换：`/status` 仍报旧 provider，`/models` 一直解析旧 provider，模型列表自然一直是 `convaiinnovations/*`，实际请求也一直打 Impossibl。

**决定**：

1. **写侧不再产生非法值**：两处清空老字段（DELETE 单条 / PUT 整份提交）都把 `customEndpointStyle` 回落成 `DEFAULTS.customEndpointStyle`（`auto`），而不是空串。`auto` 对任何配置都是安全行为（先试 `/decisions`，404 再换 `/systemone`）。
2. **读侧兜住历史坏数据**：新增 `normalizeEndpointStyle()`，在 `/status` 的两处回显（`customEndpointStyle` 与 `legacyCustom.endpointStyle`）统一归一——空串 / 缺字段 / 大小写不一致 / 历史坏值一律给 `auto`。已落盘的坏配置因此**自动恢复**，不必等用户手改文件或重置。
3. **不做「拒绝写空串」式的静默修正**：那会让保存继续 400，只是错误信息更清楚；用户要的是能存下去。

**为什么**：`??` 与「空串即缺省」这两个假设在**有枚举约束**的字段上不成立。这条 bug 之所以难查，是因为它把「一个字段存了非法值」放大成「所有保存都失败」，而失败又被静默处理——症状完全指向别处（模型列表、provider 选择）。**凡是枚举字段，读边界就必须归一，写边界就不能产生空串**。

**红→绿**：`test/custom-providers-route.test.js` 新增 4 条——DELETE 删空后 `customEndpointStyle` 为 `auto` 且随后切 provider 成功 / PUT 提交空列表后回显为 `auto` 且随后切换成功 / **历史坏数据（空串）读取时自动归一、保存不再 400** / **切换 provider 后 `/models` 跟着换、不再出现 `convaiinnovations/*`**。前两条实现前红（实际是空串），后两条实现前红（保存 400、`/models` 停在旧 provider）。实现后全绿，全套 **1175/1175**。另用用户真实配置端到端复跑：打开时 `customEndpointStyle = "auto"`；切到 `duanyan` 返回 200、`config.yml` 落盘 `provider: duanyan`、`/models` 返回 `["intern-decision-4b"]` 且不含 `convaiinnovations`。

**改动文件**：`lib/index.js`（`normalizeEndpointStyle()`、`/status` 两处归一、DELETE 与 PUT 两处清空改为回落 `auto`）、`test/custom-providers-route.test.js`。

## DEC-111 「删掉最后一条自定义 provider」必须清老单槽字段，否则按钮复活（2026-12-01）

**背景**：用户反馈 DEC-108 修完后「不行，删不掉」。查用户机器上的 `config.yml`：`customProviders` 里有一条 `custom`，老单槽字段 `customBaseUrl` 也在——删除后按钮仍在。

**根因**：DEC-108 只修了 `DELETE /config/key` 这一条路径（把自定义 id 从 400 分支里救出来、删条目时清老字段）。但界面上「删除该 provider」（`deleteCustomEntry`）走的是 **`PUT /config`**：整份列表提交 `customProviders: []`。PUT 的归一逻辑把 `[]` 正常落盘了，却没碰 `customBaseUrl`；`customProviderList()` 在列表为空时回落到 `legacyCustomEntry()`，老地址还在 → `custom` 被重新合成出来。DEC-108 的服务端修复根本没走到。

**决定**：在 PUT 的 `customProviders` 归一之后，若**写出的列表为空**，就把老单槽字段（`customBaseUrl` / `customEndpointStyle` / `customHeaders` / `customApiKeyEnv` / `customModel` / `customApiKey`）一并置空。字段行保留成空行，不破坏用户注释。列表非空时一概不动老字段——老用户升级后的兼容语义原样保留。

**为什么**：与 DEC-108 DELETE 分支同一条理由——要让「用户主动删空」与「从没配过」可区分，最省状态的方式就是把老地址清掉，而不是再加一个「已迁移」标记。两处入口（PUT 整份提交、DELETE 单条删除）都要做这件事，DEC-108 只覆盖了后者。

**红→绿**：`test/custom-providers-route.test.js` 新增 1 条（用户机器上的字段形态：`customProviders` 与 `customBaseUrl` 并存 → PUT `[]` 后老字段清空、明文 key 消失、`status.customProviders` 为空、catalog 里不再有自定义按钮），实现前红（按钮仍为 `["custom"]`），实现后绿。全套 **1171/1171** 绿。另用用户真实配置跑端到端 PUT 对比：修复前按钮 `["custom"]` 仍在、`customBaseUrl` 还带地址；修复后按钮为空、`customProviders: []`、`customBaseUrl:` 为空。

**改动文件**：`lib/index.js`（PUT 路由的 customProviders 归一后清空老字段）、`test/custom-providers-route.test.js`。

## DEC-110 人工审核比例改用与密钥保存位置相同的分段控件（2026-12-01）

**背景**：用户原话——「Review tolerance 的选择控件目前并不是 segmented control，而是 buttons 挨到一起。请修改为 API key storage 里的那种 segmented control」。DEC-095 给 tolerance 做的是「共一条外框 + 段间分隔线」的 iOS 式外形；DEC-107 给 API key storage 做的是「2px 内衬 + 缝隙 + 选中色块」的分段控件。同一页两种分段外形并存，用户点名要后者。

**决定**：

1. **DOM 统一**：ToleranceSlider 的容器换成 `de-cfg__seg de-cfg__seg--block`（带 `role="group"` / `aria-label`），四档换成 `de-cfg__seg-item`。`de-tolerance__stop` / `de-tolerance__stops` 从 bundle 与 CSS 规则里清零，只留 `.de-tolerance` 作外层容器（标题、脚注、说明）。
2. **CSS 统一并解除 `.de-settings` 作用域**：DEC-085/107 的 `.de-cfg__seg*` 规则原本只在 `.de-settings` 下生效。tolerance 还渲染在「决策」会话页（无该外壳），因此把整套规则提升为全局类选择器，并把宿主语义令牌（`--de-text` / `--de-border` / `--de-accent` 等）挂在 `.de-cfg__seg` 自身——沿用 DEC-088 对 `.de-tolerance` 的做法，两处都能拿到同一套配色。
3. **保留三态按钮的语义**：决策点三态沿用 `data-tone` 绿/琥珀规则与 `aria-pressed`；`.de-cfg__seg--block` 只是块级尺寸修饰，不改变它们的选中色。
4. **测试先红后绿**：新增 `test/tolerance-segmented-unified.test.js` 4 条（两页 DOM、旧类清零、CSS 外形、令牌）；改写 `test/tolerance-design.test.js`、`test/config-design.test.js`、`test/client-ui.test.js`、`test/client-decisions-view.test.js` 中钉住旧外形与新作用域的断言。实现前新文件 3/4 红；实现后全套 **1170/1170** 通过，`build-client --check` 与 `verify-wiring` 全绿。

**为什么**：同页里「一个控件两种长相」正是 DEC-107 反对的「缝隙把一条轴切成几块」的同类问题——只是这次切在**控件之间**而不是档位之间。复用同一组类名也省掉了两套 CSS 各改一次的漂移风险。

**改动文件**：`lib/client-src/15-config-values-and-url.js`、`lib/client.config.css`、`lib/client.js`（构建产物）、`test/tolerance-segmented-unified.test.js`（新增）、`test/tolerance-design.test.js`、`test/config-design.test.js`、`test/client-ui.test.js`、`test/client-decisions-view.test.js`、`DECISIONS.md`。

## DEC-108 自定义 provider 的「删除配置」删的是整条条目，不是它的 key（2026-12-01）

**背景**：用户原话——「我有一个 custom provider，但是我不想用了，点击它的 Delete Config 按钮却并没有生效，配置都在，而且 custom 作为 provider 还是显示着。应该删除这个 custom button 才对（只有 custom 才需要删除，其他 preset provider button 的 delete config 不会删除按钮）」。DEC-080 把「删除配置」定义成「只删该 provider 的 API Key」，那条决定对内置预设是对的（预设按钮是代码里写死的，删不掉也不该删），但自定义条目的按钮是**用户自己建出来的**，界面上没有第二个入口能把它去掉——「只删 key」等于让它永远消失不了。

**三个根因**（都用真实 `apply()` + 路由 + 客户端渲染复现过，不是推断）：

1. **服务端根本不认这个 id**：`DELETE /api/decision-engine/config/key` 只查 `PROVIDER_PRESETS[id]`。`custom` 从 DEC-101 起已经不在预设表里，于是每一次删除都回 400「未知的 provider: custom」——按钮点了等于没点。
2. **删了会被合成回来**：即使把 `customProviders` 提交成 `[]`，`customProviderList()` 在列表为空时会回落到 `legacyCustomEntry()`，只要老的单槽字段 `customBaseUrl` 还留着地址，那条 `custom` 就**重新出现**。这正是用户说的「配置都在」。
3. **空列表提交不出去**：`configPatchOf()` 的条件是 `customList.length > 0`，本意是「草稿没有这一项就不提交」（DEC-101 为防无关保存清空全部条目）。它把「草稿为空且用户没动过」和「草稿为空且用户刚删掉最后一条」混成了一件事——后者必须发 `[]`，否则删除是静默无效的：界面按钮消失，落盘的 `customProviders` 一个字节没变。

**决定**：

1. **同一个按钮、两种语义，按 `isCustom` 分派**。内置预设仍只删 key（DEC-080 原样保留），自定义条目删整条。文案也分开：「删除当前 provider 的 API Key（保留模型、地址等其它设置）」vs「删除这个自定义 provider（从服务提供方列表里移除这一条）」。
2. **出现条件也不同**：预设要 `keyOk`（没 key 就没什么可删），自定义只要条目在就出现——删的是条目，与它有没有配 key 无关。
3. **服务端把删除条目做成独立的 `deleteCustomProviderEntry()`**，三件事一起做：从列表摘掉那一条；列表删空时**清空老的单槽字段**（`customBaseUrl` / `customApiKey` 等置空，字段本身保留成空行以不破坏用户注释）；`cfg.provider` 正是被删 id 时回落到 `DEFAULT_PROVIDER`。少做第三件的后果是留一个指向已删条目的 `provider`，下一次任何保存都会被拒成「未知 provider」。
4. **提交侧的闸换成「列表是否被用户动过」**（`values.customDraftTouched`），不再用「非空」。标记由持有 state 的分片给出（`customDraftState !== null`），各改动点也显式带上，两条路径都能命中。
5. **删条目要弹一次确认**，与删 key 同一规则——它删的是按钮本身，误触后只能重建。

**为什么**：

- **为什么不给预设也加删除**：预设来自 `providers.json`，删掉一条等于改代码；用户要的是「别再用这家」而不是「从插件里抹掉这家」。真正的诉求「不显示这个按钮」只对自定义条目成立。
- **为什么清老字段而不是让 `legacyCustomEntry()` 也判列表被显式清空过**：老字段是**升级兼容层**，它的存在意义是「列表为空时老用户还能用」。要让「用户主动删空」与「从没配过」可区分，就得再存一个「已迁移」标记——多一个状态、多一种半真形态。直接把地址清掉，两种状态自然合一，且用户机器上那份明文 key 也一并消失（顺带堵掉一个「删了条目、key 还躺在 yml 里」的破口）。
- **为什么删除走 `DELETE /config/key` 而不是新开一条 `/config/provider`**：同一个按钮、同一次点击，两条路径会让「删的是 key 还是条目」这个判断在前后端各有一份。现在语义由服务端按 id 自己判定（在内置表里 → 删 key；在自定义列表里 → 删条目），前端只发 id。

**红→绿**：`test/delete-key-route.test.js` 新增 5 条（删条目成功不再 400 / 老字段被清空且明文 key 消失 / 选中项回落且 `providerValid` / 只删目标条目另一条不受影响 / 预设仍只删 key 且按钮还在），实现前 4 条红（第一条就失败在 `400 !== 200`）、第 5 条绿（保护既有行为）；`test/client-ui.test.js` 新增 2 条（自定义的删除行说删 provider 而不是删 key / 点删除后提交的列表为空且 provider 回落），实现前 2 条全红。实现后全套 **1152/1152** 绿，`build-client --check` 与 `verify-wiring` 同绿。另用真实 `apply()` 端到端复跑用户机器上的那份配置形态（`customProviders` 与 `customBaseUrl` 并存），删除后 catalog 里自定义项为空、`provider` 回落 `systemone`、yml 里 `customProviders: '[]'` 且老字段全空。

**改动文件**：`lib/index.js`（`deleteCustomProviderEntry()` + DELETE 路由分派）、`lib/client-src/33-config-page-actions.js`（`deleteCustomEntry` 加确认/回落/清 key 草稿）、`lib/client-src/35-config-page-connection-items.js`（删除配置行按 `isCustom` 分派）、`lib/client-src/16-config-patch-and-format.js`（空列表提交判据）、`lib/client-src/32-config-page-save.js`（`customDraftTouched`）、`lib/client-src/05-i18n-label-dictionary.js`（三条英文文案）、`lib/client.js`（构建产物）、`test/delete-key-route.test.js`、`test/client-ui.test.js`。

## DEC-109 匿名统计里自定义 provider 记 baseUrl 主机名，不再记字面量 `custom`（2026-12-01）

**背景**：用户要求「统计 provider × model 的功能中，custom provider 应该记录 baseurl 而不是 `custom` literally」。DEC-096 的 `pm` 字段里，provider 一列直接取 `aggregate().rows` 的 provider，而自定义 provider 的 provider 值就是条目 id——首条永远是 `custom`。于是服务端的模型排行里，所有自建网关都挤在同一个 `custom` 下：它只说明「用户自己加的」，说明不了实际跑在哪台服务上，换台机器就是另一家服务，报上去等于报了个占位符。

**决定**：

1. **自定义 provider 的 provider 一列改记它 `baseUrl` 的主机名**（`gw.example.com`）。内置预设不变，仍记稳定 id（`systemone` / `siliconflow`…）。判定依据是「这个 id 在不在当前配置的自定义条目列表里」，由 `lib/index.js` 现算一张 `id → baseUrl` 的映射传进 `buildModelUsagePayload`；`model-usage.js` 保持纯函数。
2. **只取主机名**：不带协议、端口、路径、查询串。`http`/`https` 之外的一律不发，`new URL` 解析失败也退回 id——**绝不猜一个主机名**。
3. **主机名撞上保留 id（`server` / `unknown`）时退回 id**：`http://server/v1` 是合法地址，但主机名恰好等于免费模型的保留 id；原样采用会让这一行被排除规则整条丢掉，数据凭空消失。退回 id 至多不精确，不会丢数据。
4. **同一 (provider, model) 合并次数，而不是发两条**；**合并键与发出的值都按站点口径截到 32 字符**（`MAX_FIELD`，与 dsh-site 的 `make-bundle.mjs` 同口径）。
5. **改掉 DEC-096 里那句已经为假的承诺**：`lib/telemetry.js` 顶部原写「不发送 … provider 网址」，`config.example.yml` 原写「绝不上报 … provider 地址」。现在确实会发一个主机名，因此两处改写成一条更窄、可核对的承诺（只发主机名，不带协议/端口/路径/查询串），并说明这是本次唯一的地址类字段。

**为什么**：

- **为什么是主机名而不是完整 baseUrl**（用户明确选了「只记主机名」）：完整地址会把内网域名、端口、路径一并送出，而「谁在答」只需要主机名就答得出来。代价是同一主机下的两条网关（`/v1` 与 `/v2`）会并成一行——这个代价被接受，因为它换来的是更小的泄露面；而**并成一行**必须在客户端算好次数，见下一条。
- **为什么必须合并次数**：站点侧 `model_usage_daily` 的主键是 `(plugin, day, install_id, provider, model)`，写入用 `decisions = MAX(...)`。两条同键记录不会相加，而是被压成较大的那一个——4 次决策就这么没了，日报上完全看不出来。主机名口径天然会产生同键行（同一主机的两条网关、或两条条目指向同一地址），所以合并是这条口径的**必要配套**，不是可选优化。
- **为什么合并键也要截断**：这条是实测发现的第二个丢数口子。站点会把 provider 清洗后截到 32 字符再落库；若客户端按**未截断**的主机名算合并键，`aaaa…(32).one.com` 与 `aaaa…(32).two.com` 在客户端是两行、到服务端撞成同一个键，较小的计数同样被 `MAX` 吃掉。已用单测钉住（先红后绿）。
- **为什么退回 id 而不是干脆不发这一行**：少一行是「用户看不到自己的用量」，报一个占位符是「数据没意义」——两者都比如实报一个不精确的 id 更差。id 至少能在本机配置里对上是谁。

**被否决的方案**：

- **记完整 baseUrl**：否决，泄露面最大（内网域名 + 端口 + 路径），而区分能力只多出「同一主机的不同路径」这一种情况。
- **记 `host + path`**：否决，与「只记主机名」相比多送一段路径，换来的区分能力仍然有限；用户选的是主机名。
- **在 `stats.js` 的 `aggregate()` 里就换掉 provider**：否决。那会让本机统计页的 provider 列也变成主机名，而那一页的 `providerLabels` 是按 catalog id 建映射的，换了之后标签全对不上——本次只改上报字段，本机统计页维持 id 口径（用户也确认只改上报这一处）。
- **保留「不发送 provider 网址」的承诺、靠文档解释**：否决。代码里躺着一句已经为假的话，下一个人会照着它做判断。

**红→绿**：

- `test/model-usage.test.js` 新增 9 条（先红后绿；该文件由 4 条增至 13 条）：主机名替换字面量 id、无映射时逐字不变、同主机合并次数、非法/非 http(s) 地址退回 id、主机名撞保留 id 退回 id、大小写与端口/路径清洗、超 32 字符按站点口径截断后合并且不撞键、短主机名不受影响。
- `test/model-usage-route.test.js`（新增 4 条，端到端走真实 `apply()` + 真实 `startTelemetry`，`globalThis.fetch` 打桩只记录上报体）：自定义条目记主机名、老的单槽 `customBaseUrl` 配置同样记主机名、没有自定义条目时内置 id 原样上报、条目地址非法时退回 id 且上报照常发出。**并验证了这 4 条不是空转**：临时摘掉 `index.js` 的接线后前两条立即变红，恢复后全绿——纯函数绿而调用点没传参，正是本次最容易漏的一种「改了等于没改」。
- 全套 `node --test test/`：**1158/1158 全绿**（改动前 1145 条，新增 13 条）；`node scripts/build-client.mjs --check` 同步；`node scripts/verify-wiring.mjs` 全部通过。

**站点侧无需改动**：`dsh-site` 的 `/api/e` 对 `pm` 的校验是「清洗后非空、非 `server`/`unknown`」，主机名形态（含 `xn--` 的 IDN）本来就通过，落库与日报查询按 (provider, model) 聚合，不区分 id 与主机名。已用该白名单实测确认 `gw.example.com` / IDN / `localhost` 均不被丢弃。

**改动文件**：`lib/model-usage.js`、`lib/index.js`、`lib/telemetry.js`（承诺改写）、`config.example.yml`（承诺改写）、`test/model-usage.test.js`、`test/model-usage-route.test.js`（新增）、`DECISIONS.md`。

## DEC-106 provider 按钮按 key 状态分三色：中性 / accent 浅色调 / 实心高亮（2026-12-01）

**背景**：用户原话——「provider tile 设置三种颜色：1. no key est, normal color 2. key set, but not chosen/active, a bit different color 3. chosen, highlight color」。此前 picker 只有两档视觉：默认线框与选中反色；「配了 key 但没选中」只在按钮里多一行「已配置Key」小字，要比较哪几家已经可用，得逐个读小字。

**决定**：

1. **第二档是一层 accent 浅色调**：`color-mix(in srgb, var(--de-accent) 12%, transparent)` 作底色，边框 `color-mix(in srgb, var(--de-accent) 45%, var(--de-border))`。第一档保持原中性线框（透明底 + `--de-border`），第三档保持实心 `var(--de-accent)` 反色——用户说的 normal / a bit different / highlight 正好是这三档。
2. **状态挂在 DOM 上，不靠样式探测**：按钮新增 `data-key-configured="true|false"`，取值来自服务端算好的 `view.keyStatus[id].configured`（与「已配置Key」小字、删除 key 行同一份判断）。CSS 用 `[data-key-configured="true"]:not([aria-pressed="true"])` 命中第二档——`:not` 让「选中 + 已配 key」自然归到第三档，不必把三档写成互斥分支。
3. **用 color-mix 而不是写死一个浅蓝**：宿主 accent 浅色是 #4176e6、深色是 #7aaaff，写死的 tint 在另一套主题下会发脏；混色跟着主题走，也不新增宿主 token。
4. **hover 单独加深到 20%**：第二档的静止底色已比 hover 底（`--de-surface`）重，若 hover 不做区分，指针扫上去就没有反馈。

**为什么**：

- **为什么第二档必须比第一档重、比第三档轻**：中间档的语义是「可用，但不是当前在用的那家」——它不能抢走选中态的注意力，又必须一眼和未配置区分开。实测（真实宿主 token，Playwright 合成）：浅色第二档 #e8effc（与页面底色 ΔE 9）、深色 #1c2331（ΔE 12），选中档 ΔE 79–81，顺序正确。
- **为什么保留「已配置Key」小字**：颜色只加速扫视，说不出「配了 key」这件事；小字是可读的确定信息，两者不替代。

**验证**：`test/config-design.test.js` 新增一条（DOM 属性 + 三条 CSS 断言）。先红后绿：实现前失败于「配了 key 的按钮要带 data-key-configured」，实现后通过。全套 **1144/1144**，`build-client --check` 与 `verify-wiring` 全绿。另用 Playwright 以宿主真实 token 合成网格，量得文字对比度：第一档 15.9（浅）/16.3（深）、第二档 13.7/13.5、第三档 3.8/5.2（第三档是既有配色，本次未改）。

**改动文件**：`lib/client-src/33-config-page-actions.js`（`data-key-configured`）、`lib/client.config.css`（两档新规则）、`lib/client-src/35-config-page-connection-items.js`（行注释）、`lib/client.js`（构建产物）、`test/config-design.test.js`。

## DEC-107 密钥保存位置的两档合并为一块分段控件（2026-12-01）

**背景**：用户原话——「API key storage 2 options, making them a segmented control button」。DEC-084 把它从下拉改成标题下方的 grid 线框按钮后，两档各自带 1px 边框与 6px 圆角、中间留 8px 缝：视觉上是两个互不相干的开关，而「存到 .credentials.yaml」和「存进 config.yml」明明是同一条选择轴上的相邻取值。判断沿用 DEC-095 对「人工审核比例」四档的那一条：缝隙把一条轴切成了几块，用户得自己脑补它们的连续性。

**决定**（DOM 换控件，CSS 复用已有的分段控件语言）：

1. **复用 DEC-085 的分段控件，不新造外形**：容器 `de-cfg__seg` + 新增的块级修饰 `de-cfg__seg--block`，两个段 `de-cfg__seg-item`。配置页里「决策模型参与点」的三态按钮早就是这个控件，密钥保存位置改用同一种，页面上就不再有两套并行。

2. **只有容器画框**：外框、圆角、2px 内衬与段间 2px 缝隙全部由容器承担；段自身边框透明，选中段用 `--de-accent` 反色加 1px accent 描边。段与段之间不再各画一条边，读起来才是一整块。

3. **块级修饰只补尺寸**：`--block` 让容器 `display: flex; width: 100%`，段 `flex: 1 1 0` 等宽平分，段高 30px、字号 12px、`white-space: nowrap`（「插件配置 config.yml」换行会把两档撑成不同高度）。

4. **位置与保存节奏零改动**：仍在标题与说明之间的正文列（DEC-084），点选仍走 `setStorageDraft` + `scheduleSave(..., true)` 即选即存；选中语义仍由 `aria-pressed` 承担，另有 `role="group"` 与 `aria-label`，读屏器读成「一个组、两档」。

5. **顺带补上漏掉的 `t()`**：两个段的文案在 `02-i18n-config-dictionary.js` 里早有英文条目（`.credentials.yaml (default)` / `Plugin config config.yml`），源码却写的是中文字面量——英文界面下这两档一直显示中文。这次一并包上 `t()`。

6. **旧类与旧规则一并删除**：`de-cfg__storage-grid` 从 `client.config.css` 的三处选择器组里移除，不留死样式；测试用 `doesNotMatch` 钉住它不会回来。

**为什么不用 DEC-095 的「紧贴 + 分隔线」外形**：那是给四档单调轴用的；只剩两档时唯一的分隔线正好落在视觉正中，会把控件读成「左半 / 右半」。2px 内衬加选中色块是 iOS 分段控件的原生形态，也是配置页里那块三态控件的样子——同一页里出现两种分段外形，才是真正的不一致。

**为什么去掉按钮上的 `title`**：两档文案本身就是完整短语（`.credentials.yaml（默认）` / `插件配置 config.yml`），不需要 tooltip 复述；分段控件里弹出一个不对齐的小气泡只会碍事。

**红→绿**：先改测试——`test/client-ui.test.js` 两条（断言 `de-cfg__seg--block` 容器、两段 `de-cfg__seg-item`、恰好一个 `aria-pressed`、旧 `de-cfg__storage-grid` 不出现），`test/config-design.test.js` 两条（容器在标题与说明之间、CSS 里容器横排占满、两段等宽、旧类规则清零）。实现前 4 条全红（「密钥保存位置行应含 de-cfg__seg--block 分段控件」等），实现后全套 **1144/1144 通过**，`build-client --check` 与 `verify-wiring` 全绿。

**验证（Playwright，真实 CSS 渲染）**：用 `git show HEAD:lib/client.config.css` 的旧样式与新样式各渲染一份同构 DOM（宿主语义令牌取 app.asar 里的 deepseek / neutral-bluish 色值，浅色与深色各一份），同时读计算样式与逐像素比对：新控件容器 `display: flex`、唯一一条 1px 外框、`padding 2px`，两段各 196×30 等宽；顶边那 1px 在整宽（含两段接缝）都是同一个边框色，旧形态在接缝处是页面底色——「一整块」与「两个框」在像素上可区分。选中段填充 `#4176e6`（深色主题 `#7aaaff`），未选中段与底色一致。

**改动文件**：`lib/client-src/35-config-page-connection-items.js`、`lib/client.config.css`、`lib/client.js`（构建产物）、`test/client-ui.test.js`、`test/config-design.test.js`、`DECISIONS.md`。

## DEC-105 配置入口从插件详情页搬到 DSH 设置：注册 `settings.section`（2026-12-01）

**背景**：用户原话——「将插件的设置从插件配置页面搬到 DSH 设置里，为他创建一个单独的 setting item」。此前配置页注册在 `plugins.bundle.config`（key = 包名），入口只在插件详情页：用户得先点 Sidebar 的 Plugins、在列表里找到 Decision Engine、再点进去，才看得见这张表。而设置（`sidebar.settings` 打开的面板）是所有人都会去翻的地方，本插件的九项开关本来就更像「设置」而不是「插件信息」。

**决定**：

1. **改注册 `settings.section`，id = `decision-engine`**（包名去掉 `dsh-` 前缀，与 `notify-sounds` / `file-finder` / `oauth-mcp` 同一套命名）。`order: 19`——落在「文件查找」(18) 与「Agent 预设」(20) 之间，和这两项一样是「一页功能开关」。
2. **同时注册 `settings.section.icon`，id 必须一致**。契约里「id 与目标 section 不一致的图标永不渲染」，所以两处写同一个 `SECTION_ID` 常量，而不是各抄一遍字面量。图标是 16 单位、1.3px 描边、只写 `currentColor`：深浅主题与选中态全交给宿主的导航样式，写死颜色会在另一套主题下变脏。
3. **不再注册 `plugins.bundle.config`**。留着它等于同一张表挂在两处，改一处另一处看着没变。
4. **插件详情页的入口没有丢**：`bundleSections`（ui-plugin-manager）的规则是「本包既没有 `plugins.bundle.config`、也没有 `plugins.row.config` 时，包详情页用 `settings.section.view` 渲染本包注册的那一节」。所以是一次注册、两处可见——设置面板的导航里有，插件页上也有。真机两种路径都验过（见下）。
5. **嵌入宿主的页面不再自建滚动容器**：根容器原来是 `height: 100%` + `overflowY: auto` + 24px 内边距。设置面板的正文列（`.options`）本身就是 `overflow-y: auto` 且自带 24px 侧边距，搬进来就变成「列里套一个滚动条」（外层永远滚不动、内层被压成一小条）加「48px 悬空」。判定信号用槽位契约本身：`settings.section` 的 owner props 只给一样东西 `close`，给了就说明在宿主表面里渲染。

**为什么**：

- **为什么用 `close` 判「被嵌进宿主」而不是探测 DOM**：`close` 是宿主明说的契约，DOM 探测会随宿主的 class 名一起漂（class 名是 CSS Modules 的哈希，`_77Pn0W_options` 这种根本没法当锚点）。
- **为什么内边距要落到 class 而不是只改内联样式**：`client.config.css` 里的 `.de-settings { padding: … !important }` 优先级高于内联样式，光改 `S.wrap` 盖不住它。所以「嵌入」这件事同时体现在内联样式（不滚、不留边）和 `de-settings--embedded` 这个 class（压掉 `!important`）上。
- **为什么 `label` 用 thunk**：宿主每次投影都重新读它，切语言不必重新注册。词表里本来就有「决策引擎 → Decision engine」，直接 `t("决策引擎")` 即可。

**红→绿**：新增 `test/settings-section.test.js` 5 条——`settings.section` 只注册一次且 id/label 正确、`settings.section.icon` 同 id、`plugins.bundle.config` 归零、注册的组件就是配置页（渲染出五个一级 tab）、嵌入时不再自建滚动且无宿主时保持原样。实现前 5 条全红（`settings.section 应当只注册一次，实际 0 次` / `留着 plugins.bundle.config … 1 !== 0`），实现后全绿；全套 **1143/1143**，`build-client --check` 与 `verify-wiring` 全绿。

**踩到的坑**：

1. **CSS 里不能出现反引号或 `$`**：注释里写 `` `close` `` 让 `scripts/client-bundle.mjs` 直接抛「含反引号或 $，无法安全嵌入模板字符串」。DEC-103 已经踩过一次同样的坑，这次又在注释里踩到——注释里描述标识符不要用 markdown 反引号。
2. **`!important` 会盖掉内联样式**：只把 `S.wrap` 换成不滚的版本，内边距仍然被样式源里的 `padding: var(--de-space-3) !important` 顶着。结构性的「嵌入/独立」两种形态必须同时改样式源，不能只改内联。

**验证（Playwright，真实 Web GUI）**：临时 `DSH_HOME` 起一份同配置的 web profile（不碰用户正在用的实例），设置面板导航里出现「Decision engine」并带自己的分叉图标，点开即渲染出五个一级 tab 与全部配置行；插件详情页滚到底、点进组件行，配置表同样在。全程无 pageerror / console error。

**改动文件**：`lib/client-src/41-plugin-registration.js`（注册改槽位 + `DecisionEngineNavIcon`）、`lib/client-src/39-config-page-render.js`（嵌入判定与根节点 class）、`lib/client-src/10-styles-shell-and-controls.js`（`S.wrapEmbedded`）、`lib/client.config.css`（`.de-settings--embedded`）、`lib/client.js`（构建产物）、`test/settings-section.test.js`（新增）、`DECISIONS.md`。

## DEC-103 免费模型生效时，本地手动配置整块锁上（2026-12-01）

**背景**：用户原话——「如果选择了使用免费模型，那下面的非免费模型的部分就全部都要 gray out，不能交互。这样可以避免造成误解：到底是在用免费模型还是在用用户配置的模型。」此前「使用免费模型」开着且下发值生效时，下半页的 provider / 模型 / API Key / 密钥保存位置 / 自定义 provider 编辑区 / 测试端点**照样可点、照样能落盘**，但那些值一个都不进请求。页面上同时存在两套「看起来生效」的配置，用户只能靠回忆判断此刻烧的是谁的钱。

**决定**：

1. **锁的条件是「真的在用」，不是「开关开着」**：`freeModelInEffect = draft.serverProvider === true && view.serverProvider?.active === true`。`active` 由服务端算（开关 × 下发值可用），因此「开关开着但拉不到下发值、已回落到本地手动配置」的那一刻**不锁**——那时本地配置正是**在用**的那一份，锁上等于让人没法修正在用的东西。三个状态各有一条用例钉住。
2. **交互拦截落在 `disabled` 属性上，不是 `pointer-events`**：`pointer-events: none` 只挡鼠标，Tab 键仍会走进去、方向键仍能改 `<select>`、读屏器仍会把它读成可操作控件。「不能交互」必须是 `disabled`，CSS 的灰化只是让它在**视觉上**也成立。
3. **在渲染边界递归遍历，而不是逐个控件写字面量**：新增 `localConfigBlock(items, { locked })` + `lockConfigControls(node)`，两者都住在 `lib/client.config-controls.js`（那个文件本来就是「行渲染与控件标签关联」的可编辑源，构建期嵌入 bundle）。理由是**漏一个就前功尽弃**：这一块横跨两个分片、十几个控件，以后往里面加一个新输入框必然忘了加 `disabled`——而漏掉的那个仍然可点，正是这次要消除的误导。遍历只认 `input/select/textarea/button`，所以以后加控件自动被锁。
4. **说明跟着块走，且不被灰化**：锁定时块首插入一行 `role="status"` 的说明「使用免费模型时，下面的本地配置不生效；关掉上面的开关即可编辑」。只禁用不说话，用户会以为界面坏了；只说明不禁用，则是「说了但不拦」。CSS 用 `> *:not(.de-cfg__local-lock)` 把说明排除在灰化之外，并单独把它的 `pointer-events` 放回 `auto`——那句话是块里唯一还需要被读的东西。
5. **用 `grayscale(1)` 而不是压透明度**：本面板配色全部来自宿主语义令牌，灰度化把「已选中/未选中」的色相差异一起收掉；只调 `opacity` 时选中态仍是彩色的，看起来像还能点。
6. **锁的范围是「本地手动配置」这一整块，守卫行为等其它分组不受影响**：锁的是「地址与密钥从哪来」，不是「插件怎么干预我」。`启用守卫` / `真正拦截` / 人工审核比例 / 决策点三态这些与用哪个模型无关的项保持可用（有用例反向钉住）。
7. **免费模型自己的控件保持可用**：总开关、免费模型通道选择、免费模型兜底都在锁定块**之外**。锁住用户唯一的出口会变成死路。

**为什么**：

- **为什么判定集中在 33 号分片、块在 35 号分片**：`freeModelInEffect` 与 `serverHint` 讲的是同一件事的两面（「现在在用谁」），放在一起才不会漂移；35 号只消费结论。跨分片共享靠显式传参（DEC-099 踩过「靠闭包刚好能看见」的坑）。
- **为什么容器要一层 `.de-cfg__local`**：灰化一个区域和灰化十二个互不相干的行是两种说法；容器也让说明与它管的那一块在 DOM 上成为一体，`aria-disabled` 有地方可挂。
- **为什么不用「隐藏」代替「禁用」**：隐藏会让用户以为这些设置丢了（DEC-030 的验收核心之一就是「新功能不得削弱手工路径」）；而且关掉开关后它们要立刻回到原位，隐藏/显示会跳版。禁用 + 说明才是「在这儿，但现在不作数」。

**红→绿**：`test/config-free-model-lock.test.js` 8 条（生效时整块全禁用 / 说明文案 / 六类行都在块内 / 免费模型自己的控件仍可用 / 守卫行不受影响 / 自定义 provider 编辑区同锁 / 回落时可编辑 / 关闭时无锁定痕迹），`test/config-design.test.js` 新增 1 条 CSS 断言（`grayscale(1)`、`pointer-events: none`、说明行的 `pointer-events: auto`）。实现前逐条红（`找不到本地配置块`），实现后全绿；全套 **1138/1138**，`build-client --check` 与 `verify-wiring` 全绿。

**踩到的坑**：

1. **在共享工作区里改代码，撞上并发的 DEC-101 改动**：中途一次 `git merge` 把两边的改动搅进同一个工作副本，`lib/client-src/35-config-page-connection-items.js` 与构建产物出现冲突标记，而单测还在对着源码跑。教训是**任何代码改动先开 worktree**（AI_CODING 的既定要求），这次没做。
2. **`.de-cfg__local` 多了一层容器，把老测试的「直接子元素」断言打穿**：`test/client-ui.test.js` 里 `connectionRow` 与「最后一项是 testEndpoint」两处都只看 `body.children`，包一层后行就找不到了。改成递归查找并**限定在连接方式分组内**——断言原本问的是「这一行属于哪一组」，不是「在第几层」。这是结构变更必须同步的正当改动，不是放松断言。
3. **CSS 里的反引号会让构建直接失败**：`scripts/client-bundle.mjs` 把 CSS 原样嵌进模板字符串，注释里写 `` `disabled` `` 就报「含反引号或 $，无法安全嵌入」。注释里描述标识符不要用 markdown 反引号。

**改动文件**：`lib/client.config-controls.js`（`lockConfigControls` / `localConfigBlock`）、`lib/client.config.css`（锁定样式）、`lib/client-src/33-config-page-actions.js`（`freeModelInEffect`）、`lib/client-src/35-config-page-connection-items.js`（包住本地配置整块）、`lib/client-src/02-i18n-config-dictionary.js`（英文译文）、`lib/client.js`（构建产物）、`test/config-free-model-lock.test.js`（新增）、`test/config-design.test.js`、`test/client-ui.test.js`、`DECISIONS.md`。
## DEC-102 自定义 provider 必须有可分辨的名称（2026-12-01）

**背景**：用户反馈「custom 没有名称，这样会出现多个 custom 无法分辨」。根因不是没地方填名字——条目一直有 `label` 字段、编辑区也有「名称」行——而是**新建时把 label 写死成同一个常量**（`t("自定义")`）。连加三条就是三个一模一样的「自定义」按钮并排在服务提供方里，而它们的地址与密钥各不相同，用户点开哪一条只能靠猜。

**决定**：

1. **新条目的名称初始值 = 它的待用 id**（`custom` / `custom-2` / `custom-3`…），不再是同一个常量。id 天然唯一，因此每条一出生就可指认；用户随后改成「公司网关」这类真实名字即可。
2. **服务端缺省回落 id**：`normalizeCustomProvider` 的 `label` 缺省本来就回落 `id`（DEC-074 的规则），这条保持不变——手工写 `config.yml` 时不填 `label` 也不会出现空按钮。
3. **重名只提醒、不判非法**：新增 `labelWarningsOf()`，重名时给一条可展示的提示（`自建（custom 与 custom-2 同名）`），随 `/status` 的 `customProviderLabelWarnings` 下发，渲染在编辑区顶部。**不拒绝保存**——名称是给人看的标签，身份是 `id`，两条同名完全能工作；拒掉反而挡住「先把几条都建出来、之后再逐个命名」这个最常见的操作顺序。
4. **空名称不算重名**：缺省会回落 id（天然唯一），它们本来就能分辨。

**为什么**：

- **为什么不用「自定义 1 / 自定义 2」这类序号名**：序号名与 id 一一对应但要多维护一个计数器（删除后又要重排），而且序号和 id 的编号容易对不上（删了 custom-2 再加一条，序号是 3 而 id 是 custom-2）。直接拿 id 当初始名，两者永远一致。
- **为什么不强制填名称**：名称只是展示层，强制必填会让「先建三条再起名」变成三次阻塞。真正的唯一性由 id 保证。
- **为什么提醒放服务端算**：重名判定要遍历整份列表，而列表的唯一真相在服务端；前端再算一遍会随草稿状态漂移（编辑中尚未保存的名称也会参与判定，得出的提示与实际落盘的不一致）。

**验证**：

- `test/custom-providers.test.js` 新增 4 项（先红后绿）：缺省 label 回落 id 且三条两两不同、显式 label 不被覆盖、重名给 `labelWarnings` 但不判非法、不重名时为空。
- `test/client-ui.test.js` 新增 1 项：两条自定义 provider 渲染出的按钮名称互不相同、且都不为空。
- **Playwright 真实渲染复核**：三条都叫缺省名的场景下，服务提供方里是 `custom` / `custom-2` / `custom-3` 三个可分辨按钮，编辑区标题同步显示 `custom-2`；重名场景下编辑区顶部出现 `名称重复：自建（custom 与 custom-2 同名）…` 的 `role="status"` 提示。页面无 JS 错误。
- 顺带修正一处**测试自身的缺陷**：`i18n-coverage` 把 `labelWarnings.join("；")` 里的中文全角分号当成「一句待翻译文案」报错，分隔符改为 ASCII 逗号——拼接字符不是句子，不该进词表。

**改动文件**：`lib/client-src/40-config-page-custom-providers.js`、`lib/client-src/35-config-page-connection-items.js`、`lib/client-src/06-i18n-template-dictionary.js`、`lib/custom-providers.js`、`lib/index.js`、`lib/client.js`（重建）、`test/custom-providers.test.js`、`test/client-ui.test.js`、`DECISIONS.md`。

## DEC-101 自定义 provider 从「只有一格」改成「无限多条」（2026-12-01）

**背景**：用户要求「目前只能配置一个 custom；应该允许无限多个 custom」。此前 `lib/providers.json` 里有一条 `custom` 预设，地址/端点风格/请求头/变量名/模型固定为五个顶层字段（`customBaseUrl` / `customEndpointStyle` / `customHeaders` / `customApiKeyEnv` / `customModel` / `customApiKey`）。一家服务一格——想同时接「公司网关」与「备用中转」，只能改源码或来回手改地址。DEC-074 当时明确把「多家自定义」列为「值得单独设计一次」，这就是那一次。

**决定**：

1. **存储形态：`config.yml` 里一个新键 `customProviders`，值是 JSON 数组字符串**。条目字段 `{ id, label, baseUrl, endpointStyle, headers, apiKeyEnv, model, apiKey? }`。选 JSON 字符串而不是 `z.array(...)`：本插件的配置读取器是极简 YAML 子集（只认标量与 `[a, b]` 字符串数组），读不出嵌套对象数组；而 JSON 字符串既能手写、又能被面板原样回显与整份替换。代价是手写时要整段用单引号包住，已在 `config.example.yml` 里写明并给了可直接粘贴的示例。
2. **数据层单独一个文件 `lib/custom-providers.js`**（零 I/O、零宿主依赖）：`parseCustomProviders` / `normalizeCustomProvider` / `serializeCustomProviders` / `deriveCustomProviderId` / `customProviderList` / `resolveCustomProvider` / `customProviderViews`。`providers.js` 只保留「请求怎么构造」，并通过 `setReservedProviderIds()` 把内置 id 清单注进去——反向 import 会形成 ESM 循环引用。
3. **`custom` 不再是内置预设**：从 `providers.json` 删掉，`PROVIDER_IDS` 变成 10 家，`tokenhub` 收尾。自定义条目由 `providerCatalog(list)` 追加在末尾，带 `userDefined: true`，且 `keyField` / `modelField` / `keyEnvField` 一律是**空串**——这三个名字的语义是「config.yml 的顶层键」，而自定义条目的模型与密钥住在列表里；编一个字段名会让界面把值写进一个谁也不会读的位置。
4. **老配置零行为变化**：列表为空且 `customBaseUrl` 非空时，在**内存里**合成一条 `id: "custom"` 的条目，`provider: custom` 继续解析到它。老字段**不删不写**（配置里可能有明文 key，删错一次就要用户重填）。用户下一次在界面上保存时，整份列表才真正写进 `customProviders`。
5. **历史密钥变量名必须保住**：迁移条目的 `apiKeyEnv` 回落 `DECISION_ENGINE_CUSTOM_KEY`（那个常量以前住在 `providers.json` 的 `custom` 条目里），而不是按 id 推导成 `CUSTOM_API_KEY`。换名字会让升级表现为「我的 key 不见了」，而守卫是 fail-open 的，症状只是「配了没反应」。
6. **密钥通道：`customProviderKeys`（`entryId → 明文`）**，只在保存那一步使用，不落进 `config.yml`。`keyStorage: credentials`（默认）时按条目自己的 `apiKeyEnv` 写进 `~/.dsh/.credentials.yaml`，并从列表里剥离明文；`keyStorage: config` 时才写进条目自己的 `apiKey` 字段。`/status` 的 `customProviders` 永远不含明文，只有 `keyConfigured` 与末四位。
7. **坏数据不抛错、不丢弃**：整份 JSON 解析失败 → 空列表 + 原因；单条不合法（id 非法、地址写错、id 撞名）→ 留在列表里标 `valid: false` 并带原因。丢弃的后果是「用户看不到它、也没地方改好它」，只能去手改 yml。但**写入路径**是另一回事：`validateCustomProvidersPatch` 在落盘前拒绝坏数据并指出是第几条——用户刚编辑过它，此时报错比事后找一个红字更容易定位。
8. **校验放宽到「内置 id 或列表里的 id」**：`validateProviderPatch` 的可选集合由 `[...PROVIDER_IDS, ...customProviderIds(merged)]` 组成，且判的是**合并后**的列表——「新增一条并立刻选中它」是最常见的操作，只看当前配置会把它误判成「未知 provider」。
9. **`/models` 的免过滤判据从 `preset.customizable` 改成 `provider.source === "custom"`**：自定义条目已经没有 preset 表条目，沿用旧判据会让用户自己的网关被按 StartLux 类型过滤，下拉只剩「自动」。

**为什么**：

- **为什么不用「用户自己的 providers.json」覆盖内置**（DEC-074 当时留的口子）：那要定义「覆盖 / 追加 / 删除」三种语义与冲突优先级，还会让「你的配置为什么和文档不符」变成常态；而用户真正要的是「多加几家、每家有地址和 key」，用一份显式列表表达最直接，也最容易在界面上增删。
- **为什么老字段保留读取而不是直接迁移写盘**：加载期写盘意味着「读一次配置」变成「可能改一次文件」，而这个函数在每次工具调用前都会跑（靠 mtime 判断重读）。一旦迁移逻辑有 bug，坏的是用户唯一的那份配置。保留读取 + 内存合成是零风险的等价行为。
- **为什么 `custom` 从 `providers.json` 删掉而不是留一条「自定义」预设**：留着就是两套机制并存（内置 custom + 列表），`provider: custom` 到底指哪一个会变成永久的歧义。删掉后只有一条路径：列表，其中可能包含迁移来的 `custom`。
- **为什么单条坏数据不拒绝落盘**（读路径）而写路径要拒绝：读路径的目标是「让插件继续工作并让人看见问题」，写路径的目标是「别把刚敲坏的东西存下来」。两个目标不同，宽严也就不同。

**被否决的方案**：

- **`customProviders` 用 `z.array(z.object(...))`**：否决。极简 YAML 读取器读不出嵌套数组，用户手改一次就会被静默截断成空。
- **每条自定义 provider 生成一对顶层 `xxxApiKey` / `xxxModel` 字段**（与内置预设同形）：否决。字段名要跟着 id 走，而 id 是用户随时可改的——改个名字就要迁移一批顶层键，且 `persistKeys` 的槽位表得在运行期重建。列表自带 `model` 与 `apiKey` 就不需要这些派生字段。
- **id 放宽到任意字符串**：否决。id 会进 `config.yml` 的 JSON、统计的 `provider` 列、界面的按钮 key，一个带空格或大写的 id 在这三处都会出问题。
- **坏条目直接丢弃**：否决，理由见上（用户既看不到也改不好）。

**验证**：

- `test/custom-providers.test.js`（新增 21 项，先红后绿）：坏数据四种形态都不抛、坏条目留在列表、id 与内置/server 撞名、缺省推导（`my-gw → MY_GW_API_KEY`）、`deriveCustomProviderId` 递增、老单槽迁移、序列化往返、**JSON 字符串穿过极简 YAML 读写逐字还原**、两条条目互不串台、`resolveProvider` 与 `resolveCustomProvider` 一致、catalog 追加且字段名为空。
- `test/custom-providers-route.test.js`（新增 9 项，端到端走真实 `apply()`）：两条各自存下读回、切换选中项端点跟着换、密钥各归各的变量名且明文不落 yml、`keyStorage=config` 写进条目、**决策请求真的打到选中那条的地址**、未知 id 被拒且错误里列出可选 id、选中条目地址非法被拒、坏 JSON 被拒且原列表还在、老单槽配置升级后仍用 `DECISION_ENGINE_CUSTOM_KEY`。
- 既有回归：`test/providers.test.js`（预设清单去掉 `custom`、字段清单同步）、`test/protocols.test.js`（收尾改成 `tokenhub`）、`test/save-path.test.js`（`customApiKey` 走老槽位）。`scripts/verify-wiring.mjs` 新增 4 项（schema 含 `customProviders`/`customProviderKeys`/`customApiKey`、内置清单里不再有 custom、数据层导出、自定义列表能解析且 catalog 字段名为空）。
- `node --test test/`：**1068/1068 全绿**；`node scripts/build-client.mjs --check`：产物与分片同步；`node scripts/verify-wiring.mjs`：全部接线检查通过。
- **Playwright 真实渲染复核**（临时 harness，验完即删）：用同一个 loader 协议把 `lib/client.js` 加载进 Chromium，配一个把元素树变成真实 DOM 的极简 react 实现 + 站点自己的 CSS，注入「两条自定义条目 + 选中第二条」的状态后截图。确认：provider grid 画出 13 个按钮（10 内置 + 公司网关 + 备用中转 + 「＋ 自定义」）、编辑区 8 行（名称 / Base URL / 端点风格 / 附加请求头 / 密钥变量名 / 模型 / API Key / 删除）全部按顺序出现、各控件回显的是**该条目自己的值**（`m-2` / `GW2_KEY` / `systemone`）、生效端点显示为 `https://gw2.example.com/v1/systemone` 并标注已验证、页面无 JS 错误、无溢出（高度 2223px）。这一步抓到的是 SSR 桩测不出的问题：**第一版 harness 忘了注入 status 槽位**，组件走首屏兜底画出一份空 catalog，看起来像功能坏了——「测试绿」与「真机能用」之间确实隔着这一层。

**改动文件**：`lib/custom-providers.js`（新增）、`lib/providers.json`（删掉 `custom` 条目）、`lib/providers.js`（import 数据层、`setReservedProviderIds`、`resolveProvider` 认列表 id 与老 `custom`、`providerCatalog(list)` + `customCatalogEntry`）、`lib/index.js`（`DEFAULTS`/schema/白名单/`validateProviderPatch`/`validateCustomProvidersPatch`/`normalizeCustomProvidersForWrite`/`persistKeys`/`buildKeyStatus`/`statusPayload`/`/models` 判据/导出）、`lib/client-src/39-config-page-custom-providers.js`（新增；原 `39-plugin-registration.js` 顺延为 `41-plugin-registration.js`——它是关闭 factory 的最后一片，任何新的组件内代码都必须排在它之前，否则会落在 factory 之外、拿不到 `t` / `S` / `h`）、`lib/client-src/02`、`06`、`16`、`31`、`32`、`33`、`34` 与 `lib/client.js`（配置页的多 provider 管理）、`test/custom-providers.test.js`（新增）、`test/custom-providers-route.test.js`（新增）、`test/providers.test.js`、`test/protocols.test.js`、`test/save-path.test.js`、`test/client-ui.test.js`、`test/config-design.test.js`、`scripts/verify-wiring.mjs`、`config.example.yml`、`README.md`、`README.zh.md`、`docs/custom-providers-contract.md`（新增）、`DECISIONS.md`。

## DEC-104 配置页四个分组升级为一级 tab：五个平级 tab（2026-12-01）

**背景**：用户原话——「插件配置页面，将 config 下面的4个项目都变成 tabs，去掉原来的 config。也就是变成5个 tabs。这样更容易看明白。」

**决定**：

1. **去掉聚合的「配置」tab**，把原来藏在它里面的四个可折叠分组提升为**一级 tab**：连接方式 / 守卫行为 / 记录与展示 / 模型与统计，与「统计与对比」并排，共 **5 个 tab**。`tab` 状态从 `config|stats` 变为 `connection|guard|record|model|stats`，默认 `connection`（第一次进来最可能要动的一组）。
2. **正文常驻，非当前组 `hidden`**：切 tab 不卸载控件，填了一半的输入不会丢（延续 DEC-051 的「折叠是 hidden 不是卸载」原则）。视觉上同时只出现一组；tab 栏本身既是导航也是分隔，不再需要分组标题行、chevron 与 localStorage 折叠记忆。
3. **删掉 `sectionOpen` useState（原槽位 19）与 localStorage 记忆**：折叠状态是纯 UI 偏好，过去写进 `localStorage`；现在 tab 由 React 状态表达，刷新后回到默认组，不再需要第二套持久化。相应地 `readSectionOpen` / `writeSectionOpen` / `SectionIcon` / `ensureCfgSectionCss` 的调用点全部移除；测试按「第 n 个 useState」注入状态的槽位从 19 起各前移一位。
4. **页脚保存态跟随当前正文**：四个配置 tab 各有一份页脚（保存中 / 已保存 / 失败重试），统计页是只读的，不再挂页脚。
5. **样式**：tab 栏 `flex-wrap: wrap` 容纳五个标题；分组保留 tone 语义色竖线；移除折叠专用的 `.de-cfg__section-hd` / `-body` / `-ic` / chevron 样式，补一条通用的 `.de-settings [hidden] { display: none !important }` 兜底（flex 子项会忽略 UA 的 hidden）。
6. **i18n**：四个 tab 标题复用原分组标题的译文（连接方式 / 守卫行为 / 记录与展示 / 模型与统计），从英文词典删除不再出现的「配置」一项。

**为什么**：用户要的是「更容易看明白」——一级 tab 把「先点哪个」直接摆出来，不再要求用户先猜哪一行是可展开的。保留正文常驻是为了不牺牲草稿安全性：切 tab 与过去折叠分组一样，不会清空输入。

**红→绿**：改写 `test/client-ui.test.js` 的 DEC-051 折叠契约为 5-tab 契约（5 个按钮、选中态、常驻正文、归属关系、语义色），把「折叠是 hidden 不是卸载」改写成「切 tab 是 hidden 不是卸载」，并同步所有按 useState 槽位注入的测试（`chartsReady` 20→19、`dangerConfirmOpen` 23→22、`slowCalls` 24→23）。合并 main 的 DEC-101/102/103 后全套 **1137/1137** 绿，`build-client --check` 与 `verify-wiring` 同绿。

**顺带修掉的两处**：

- 页脚原本被我放在正文**之前**，`client-ui` 的「页脚只保留保存状态」用例抓到了（它断言页脚排在正文之后）。改成正文之后——先看内容，再看「刚才存没存」。
- main 的 `3569942` 在两处测试注释里把「本地配置包在 `.de-cfg__local` 里」记成 DEC-100，但 DECISIONS.md 里从没有过 DEC-100（实际是 DEC-103 引入的锁定）。既然本条占用了 104，把那两处误引用改成 DEC-103，避免以后有人照着注释去找一条不存在的决策。

**Playwright 目视复核**：把真实 `lib/client.js` + 真实 CSS 渲进真 DOM（真 React 桩 + 真 `/api/decision-engine/*` fixture），逐 tab 截图确认——5 个 tab 顺序正确、正文只显示当前组、统计页无页脚、620px 窄宽下 tab 栏不溢出。期间发现两处**测试看不见**的问题：一是 `hook · trigger` 渲染成 `undefined · undefined`，查下来是我的 fixture 缺字段（服务端会下发），不是代码缺陷；二是 mini-React 桩的 `useCallback` 没做记忆化，导致 effect 依赖每帧变化、无限重渲染——桩的问题，记下来避免下次再踩。

**改动文件**：`lib/client-src/04-i18n-misc-dictionary.js`、`30-config-sections-meta.js`、`31-config-page-state.js`、`33-config-page-actions.js`、`35-config-page-connection-items.js`、`39-config-page-render.js`、`lib/client.config.css`、`lib/client.js`（构建产物）、`lib/client-src/README.md`、`test/client-ui.test.js`、`test/client-i18n.test.js`、`test/danger-approval-ui.test.js`、`test/danger-approval-save.test.js`、`test/free-candidates-ui.test.js`、`test/slow-call-ui.test.js`、`DECISIONS.md`。

## DEC-099 免费模型配置改成可下发的多通道数组 + 逐条测速 + 手动选择（2026-12-01）

**背景**：用户要求「改造 free decision model 的 JSON 格式（当前格式增加一个新的 key，对应的内容是数组，这样可以保证 backward compatible），因为我们要推荐多个。插件从服务端收到多个配置后，需要用 ping / list models / trial request 等工具检查哪个配置速度更快，就默认选择它。同时也要在免费模型标签下列出所有配置和测试速度，让用户可以手动选择。」

**决定**：

1. **加键不改格式**：载荷新增 `candidates: [...]`，顶层 `baseUrl` / `model` / `endpointStyle` / `key` **逐字保留且仍是权威值**。老客户端只读顶层，因此老载荷的行为完全不变；新客户端把顶层当作第 0 条通道，并按下发顺序把数组项追加在后。数组里与顶层指向同一「地址 + 模型」的项**合并**（采纳数组给的 id / label），不会出现两条一模一样的通道。
2. **数组坏项逐条跳过，顶层坏项整笔拒绝**：这个不对称是刻意的。顶层非法 → 没有配置可用，只能整笔拒绝；数组里的某一项写错 → 不该把主通道一起拖下水。`candidates` 本身不是数组时按「没有」处理，同样不整笔拒绝。
3. **三档探测，越深越可信**：`ping`（只证明链路通，401 也算通）→ `models`（证明 key 与地址的搭配，401/403 在这里打住、不再打 trial）→ `trial`（真的答一道最小决策题，唯一能证明「能给出裁决」的证据）。排序**先比档位再比延迟**：一条 800ms 但真答出决策题的通道，胜过一条 20ms 只 ping 通的。`failed` < `unknown` < `ping` < `models` < `trial`——「还没测」不能冒充「测通了」，「测过且失败」也不能排到「还没测」前面。
4. **trial 有预算**：默认只对 ping 得最快的 3 条做 trial。服务端一次可能下发 8 条，全做 trial 就是 8 次真实决策请求，而这只是「打开配置页」的副作用。全部探测并发、每档独立超时、失败只降级。
5. **`fastest` 必须有证据**：只有档位 >= `ping` 的通道才配被标成最快。否则「还没测」会显示成「最快」并被默认选中，第一次请求可能直接失败。
6. **手动选择压过测速，但不改写「哪条快」**：`freeModelCandidate` 存的是**id 而不是地址**（地址会随服务端迁移而变）。选中项排第一并标 `chosen`，`fastest` 仍标真正最快的那条——界面要能同时说清「你选的是 B」和「A 才是最快的」，否则用户看不出自己的选择是不是次优的。id 已不在下发列表里时**回落最快**并报 `chosenMissing`，而不是让免费模型整段失效。
7. **`serverOverride()` 是唯一决定点**：多通道时它只返回**选中的那一条**，形状仍是 `{ baseUrl, model, endpointStyle, key }`。因此 `classify` / 探测 / 兜底这些上层请求路径一行都没改。
8. **`/status` 的生效值改取选中候选**：原来回显 `state.baseUrl`（顶层那份）。多通道时那会造成最误导人的偏差——界面说「正在用 slow」，实际打的是 fast。现在 `baseUrl` / `model` / `keyHint` 都来自选中的候选，`state.*` 只作为「没有候选时」的兜底。

**为什么**：

- **纯函数与网络分层**：`lib/free-candidates.js`（归一 / 排序 / 挑选）不 import 任何东西、不发请求、不读时钟，因此能在裸 Node 下断言；`lib/free-probe.js`（三档探测）必须注入 `fetchImpl`。把两者混在一起，排序逻辑就只能靠「发不发得出请求」来间接验证。
- **不落盘**：测速结果只在内存里活 5 分钟（`PROBE_TTL_MS`）。落盘会让昨天的一次测量在今天仍然决定默认通道。
- **进决策热路径的只有「选哪条」这一个判断**：测速是旁路（打开面板、点「重新获取」两个触发点，都不 await）。让每次工具调用等测速，等于把守卫拖慢。**更正（DEC-113）**：本条原文写的是「启动、打开面板、点重新获取三个触发点」，但「启动」这个触发点在代码里从未存在，且 DEC-113 判定**不该加**——测速要真的发决策题（花额度），启动时没人在看结果。文档已改为两个触发点。
- **`fetchImpl` 用 `Object.hasOwn` 而不是 `??`**：`??` 会把显式传入的 `null` 也落到 `globalThis.fetch` 上，于是「没有 fetch 的环境」那条测试真的去打了网络（本项目的测试全离线，踩过一次）。

**红→绿**：`test/free-candidates.test.js` 17 条、`test/free-probe.test.js` 17 条、`test/server-config.test.js` 新增 4 条、`test/free-candidates-route.test.js` 8 条、`test/free-candidates-ui.test.js` 10 条。实现前逐组红（模块不存在 / `candidates` 键缺失 / `/status` 没有 `candidates` 字段 / 界面无通道行），实现后全绿；全套 **1094/1094**，`verify-wiring`（含新增的 `Config 含 provider 键 freeModelCandidate`）与 `build-client --check` 全绿。

**踩到的坑（记下来避免重犯）**：

1. **抽分片抽到了 factory 外面**：新建 `40-config-page-free-channels.js` 时前缀 40 落在 `39-plugin-registration.js` 的 `});` 之后，函数体直接跑到模块作用域里，`h` / `t` 全部 ReferenceError。修法是把 39→40、38→39、…、34→35 依次后移，给新分片腾出 **34**（必须在 `StartluxPage` 的闭包内、且在调用它的 35 号之前）。
2. **靠闭包「刚好能看见」的变量**：抽出来的那段用到 `view` / `draft` / `busy` / `setDraft` / `scheduleSave` / `row`，它们原本是 35 号那一层数组里的局部名字。改成**显式传参**，否则别人重排分片时会静默变成 ReferenceError。
3. **测试用裸子串定位按钮**：`title` 里有「模型 m-slow」，拿 `"slow"` 去比会命中 fast 那个按钮。改成按可见文案（host）定位。
4. **保存类用例需要 `providerCatalog` 非空**：`providerFieldsOf()` 拿不到字段映射时 `flush()` 会整笔延后，表现为「点了但没 PUT」——与 DEC-093 那个 bug 的症状一模一样，容易误诊。
5. **Playwright 目视复核抓到一个纯逻辑测试漏掉的显示错误**：一条「测过且失败」的通道在按钮上显示成「未测速」——那等于告诉用户它只是还没轮到，而实际插件已经明确判它不可用。修成按档位回退（`failed` → 「失败」、`unknown` → 「未测速」），并补断言把「失败通道不得显示未测速」钉死。纯虚拟 DOM 的渲染测试只看「有没有那行字」，看不出两种状态被画成同一个词。

**改动文件**：`lib/free-candidates.js`（新增）、`lib/free-probe.js`（新增）、`lib/server-config.js`、`lib/index.js`、`lib/client-src/34-config-page-free-channels.js`（新增）、`lib/client-src/15/16/32-config-page-*.js`、`lib/client-src/02-i18n-config-dictionary.js`、`lib/client-src/35-config-page-connection-items.js`（原 34）、`lib/client-src/36..40`（原 35..39，仅重命名）、`lib/client.js`（构建产物）、`test/free-candidates.test.js`、`test/free-probe.test.js`、`test/free-candidates-route.test.js`、`test/free-candidates-ui.test.js`、`test/server-config.test.js`、`scripts/verify-wiring.mjs`、`config.example.yml`、`README.md`、`README.zh.md`、`lib/client-src/README.md`、`DECISIONS.md`。

## DEC-098 所有预设 API 请求统一带 User-Agent: dsh-decision-engine/<version>（2026-11-30）

**背景**：用户要求「all presets send `User-Agent: dsh-decision-engine/<version>` on its API requests」。此前 `buildHeaders()` 只构造鉴权头与 content-type，所有预设（systemone / siliconflow / duanyan / perplexity / openrouter / decisionmodels / google-decisions / openai-decisions / tokenhub / custom 及服务端下发）都没有自报身份；服务端无法按插件版本归因流量与排查问题。

**决定**：

1. **统一在传输层 `lib/wire-protocol.js` 的 `buildHeaders()` 加入 `User-Agent`**：它是所有决策请求、`/v1/models` 列表请求、endpoints 探测共用且唯一的请求头构造入口（index.js 三处 + verify-endpoint 脚本），改一处即覆盖全部预设与全部 API 请求，不需要逐个调用点补。
2. **值 `dsh-decision-engine/<version>`，版本取自本包 `package.json`**：加载时同步读一次并缓存（Node >=20.3 的 `import ... with { type: "json" }` 尚不稳定，与 `index.js` 里 `readOwnPackage()` 同因）；读失败兜 `"unknown"`，与遥测的 `normalizeVersion` 兜底一致。发版只改 package.json，请求头自动跟上，杜绝硬编码漂移。
3. **`User-Agent` 与 `authorization` / `content-type` 同级：最后写入、自定义头不可覆盖**：custom 的 `X-Trace` 等仍生效，但 `User-Agent: fake/1.0` 这类自定义头不能伪装插件身份——自报家门必须是可信的。并在 `parseCustomHeaders()` 的受保护名单里同步加入 `user-agent`（与 authorization / content-type / host 一样大小写不敏感地忽略）：否则 `user-agent: fake/1.0` 会以不同键名绕过 `buildHeaders` 的覆盖，在 fetch 里形成冲突头。

**为什么**：

- 放在传输层而非各决策点或调用点：`buildHeaders` 是「请求头长什么样」的唯一事实来源；分散补写必然漏掉列表请求与探测请求，而且新预设接入时又要记得补一次。
- 版本读 package.json 而非写死：本仓库既有 `readOwnVersion()` 因版本漂移做过明确设计（见该文件注释），沿用同一口径才不会出现代码与包版本不一致的假标识。
- 兜 `"unknown"` 而非报错：请求头是旁路信息，缺版本不能让决策热路径故障，符合插件 fail-open 的一贯红线。

**红→绿**：`test/protocols.test.js` 新增 2 条——遍历所有 `PROVIDER_IDS` 断言 `User-Agent` 精确值、custom 自定义头不能覆盖；`test/providers.test.js` 扩展受保护头 1 条——大小写混合的 `user-agent` 也被忽略。实现前 3 条红（实际值 `undefined` / `fake/1.0` / 残留 `'User-Agent': 'fake/2.0'`，期望 `dsh-decision-engine/2.3.2` 与仅 `X-Ok`），实现后协议+provider 两组 92/92 绿，全套 1038/1038 绿。

**验证**：`node --test test/` 全绿；`npm run verify`（含 `verify-wiring`）通过。

**改动文件**：`lib/wire-protocol.js`、`lib/provider-endpoint.js`、`test/protocols.test.js`、`test/providers.test.js`、`DECISIONS.md`。

## DEC-097 统一 hero 图：JPEG→PNG 无损转换并移到仓库根 `hero.png`（2026-11-27）

**背景**：插件有两份 README（英文 / 中文），首图引用 `docs/assets/hero.jpeg`（2240x960 JPEG）——图片埋在 `docs/assets/` 子目录里、格式是 JPEG。需要一份跨中英 README 统一引用的、位于仓库根的 `hero.png`，并被 npm 包收录。

**决定**：

1. **格式 JPEG→PNG，像素不变**：用打包环境 Python 3.12 + Pillow 12.3.0 把 `docs/assets/hero.jpeg` 解码后 `save(format="PNG")`，不缩放、不重绘。`file hero.png` 确认为 `PNG image data, 2240 x 960, 8-bit/color RGB`，与源文件 2240x960 完全一致；`read_image` 目视复核，画面无可见变化。
2. **位置与命名统一**：新文件落在仓库根，文件名精确为 `hero.png`；`git rm docs/assets/hero.jpeg` 删除旧图（该目录原本只有这一个图片，`docs/assets` 条目保留在 files 中以兼容其它文档潜在引用，不删）。
3. **两份 README 同步**：`README.md` 与 `README.zh.md` 的 `<img>` 引用从 `docs/assets/hero.jpeg` 改为 `./hero.png`，alt 文本保留原样。
4. **npm 收录**：`package.json` 的 `files` 数组在 `README.zh.md` 后加入 `"hero.png"`，确保 `npm pack` 带上首图；`docs/assets` 条目原样保留。

**为什么**：

- **根目录 + 统一名字**让中英 README 用同一条 `./hero.png` 相对引用，不受文档层级变动影响，也便于其它工具/站点直接取用。
- **PNG 无损转换**保住 2240x960 原始像素与画面内容，避免用有损格式反复转存带来的二次压缩，同时满足「文件名必须叫 hero.png、格式 PNG」的硬性要求。
- **保留 `docs/assets`**：判断基于实测——转换前 `find docs -type f` 显示该目录仅 `hero.jpeg` 一个文件；保留该 files 条目成本为零，且为将来其它文档图片留出位置，不做无关清理。

**验证**：`file` 确认 PNG / 2240x960；`read_image` 目视确认画面一致；中英 README 与 `package.json` 引用逐项核对；`node --test test/` 测试套全绿。

**改动文件**：`hero.png`（新增，仓库根）、`docs/assets/hero.jpeg`（删除）、`README.md`、`README.zh.md`、`package.json`、`DECISIONS.md`。

## DEC-096 匿名统计新增非免费模型的 provider × model 次数（2026-11-27）

**背景**：用户要求「对于非免费模型，统计 provider 和模型名称；这个功能同样被匿名统计管理」。现有匿名统计只有七个字段（安装 id / 版本 / 平台 / 架构 / 宿主版本 / 当日决策数 / 事件种类），看不到用户实际在用哪些非免费模型；而配置页的 provider × model 是本机数据，服务端无从得知。

**决定**：

1. **一份新字段 `pm`，放在同一条心跳里**：`[provider, model, count][]`。不新增请求、不新增上报时机，照旧由 `telemetryLevel` 管理——`off` 时整条上报都不发，`install` 档只在首次运行带一次，`daily` 档每天一次。跨日补报定时器沿用原路径，因此明细与 `d`（决策数）永远来自同一个上一完整自然日。
2. **只统计非免费模型**：provider 为 `server`（服务端下发的免费模型）或 `unknown`（归因失败）的行排除在明细之外；总量 `d` 不受影响。`lib/model-usage.js` 是这层边界的唯一执行点，纯函数、可单测。
3. **只带标识与次数**：provider/model 名称按 `[0-9A-Za-z._:/+-]` 白名单清洗、各截到 32 字符（与站点 `MAX_FIELD` 对齐），次数上限 100000；最多 12 组，按次数降序、名称升序稳定排序。没有 token、耗时、prompt、工具参数、地址或 key。空明细整字段省略。
4. **站点侧同批落库**：`dsh-site` 新增迁移 `model_usage_daily`，主键 `(plugin, day, install_id, provider, model)`，`decisions` 取 MAX（与 `daily_active` 一致）。采集端只接受三元组数组，服务端再清洗一次并排除 `server`/`unknown`；按客户端声明的 `day` 归档，因为这是「昨天谁被用了」，按收到日归档会让日报永远查不到。写入与 `installs`/`daily_active` 共用一次 `DB.batch`。
5. **日报可见**：`scheduled()` 新增一行「模型排行（非免费）」，按前一天 `day` 查 `model_usage_daily`，按 provider × model 汇总取 Top5。

**为什么**：

- **不另开上报通道**：匿名统计的三档语义是用户唯一的隐私开关。任何「模型统计」若走另一条请求或另一个开关，等于绕开用户已经作出的选择；同一条心跳里带一个短字段，才能说「同样被匿名统计管理」。
- **免费模型排除是需求原话**：`server` 是服务端下发的免费额度，统计它既不符合「非免费」的口径，也会让排行被免费模型刷满。`unknown` 则是归因失败，上报只会污染数据——宁可少一条，不猜一个名字。
- **声明日归档**：客户端在跨日补报时，收到请求可能是今天，而数据属于昨天。`daily_active` 用收到日是因为它统计的是「今天活跃」，模型明细用声明日是因为它统计的是「昨天用了谁」——两套口径不能混用。

**红→绿**：插件端新增 `test/model-usage.test.js` 4 条 + `test/telemetry.test.js` 2 条（pm 透传 / 空明细省略）；实现前 6 条因模块缺失或字段缺失而红，实现后 24/24 绿。站点端新增 `test/model-usage.test.js` 4 条（迁移列、pm 校验与同批事务、SQL 列一致、日报排行）；实现前 4 条红，实现后站点全套 564/564 绿，bundle 构建成功。

**改动文件**：`lib/model-usage.js`（新增）、`lib/telemetry.js`、`lib/index.js`、`test/model-usage.test.js`（新增）、`test/telemetry.test.js`、`config.example.yml`、`DECISIONS.md`；`dsh-site`：`migrations/0003_model_usage_daily.sql`（新增）、`make-bundle.mjs`、`test/model-usage.test.js`（新增）。

## DEC-095 ⛔️ 取代 DEC-088 的控件外形：四档合并为一整块 iOS 式分段控件（2026-11-27）

**背景**：用户要求把「人工审核比例」的 UI 改成 iOS 的 segmented control——「按钮都是挨着的」。DEC-088 的形态是四个**独立**线框按钮，档与档之间留 `gap: 8px`，各自画 1px 边框与 6px 圆角：视觉上读起来是「四个按钮」，而四档明明是同一条单调轴（从不问 → 更常问）上的相邻取值，应该读成「一个控件、四个刻度位」。

**决定**（纯 CSS，DOM/JS 零改动）：

- **外框交给 `.de-tolerance__stops` 容器**：`gap` 从 `var(--de-space-1)` 改为 `0`，容器加一条 1px 边框与 `--de-radius` 圆角，并显式 `box-sizing: border-box`——决策历史页不在 `.de-settings` 外壳里，那里没有全局 border-box 兜底，不写就会溢出 2px。
- **段不再各自画框**：`.de-tolerance__stop` 基础规则改 `border: none; border-radius: 0`；档间唯一的线是**分隔线**，由 `.de-tolerance__stop + .de-tolerance__stop { border-left: 1px solid var(--de-border) }` 画在非首段左缘。
- **iOS 行为：紧贴选中段的分隔线隐去**——选中段自己的左线与它右邻的左线都 `border-left-color: transparent`。只转透明不撤宽度：1px 占位仍在，背景按 border-box 铺到边，选中色块与相邻段严丝合缝。
- **首末段圆角贴合外框内侧**：`calc(var(--de-radius) - 1px)`（外框占了 1px，内侧半径要减掉，否则选中色块的直角会顶穿圆角）。
- **选中态保留 `--de-accent` 反色 + 宿主 contrast 文字色**；旧规则里的 `border-color: var(--de-accent)` 删除——已经没有段级外框可涂。hover 反色问题不存在：选中规则带 `!important`，压过 hover。

**DEC-088 保留的部分**：去掉贯穿圆点横线、配色走宿主语义令牌（`--de-*` 映射 `--dsw-alias-*`）、`aria-pressed` 表达选中、令牌挂在控件自身让配置页与决策历史页共用。被取代的仅是「四个独立线框按钮」这一控件外形。

**为什么**：

- **外形与语义一致**：离散轴的相邻取值 → 一整块共享边框的控件；8px 缝隙把「一条轴的四个档位」切成「四个互不相干的开关」，用户得自己脑补它们的连续性——这正是 DEC-088 反对 dropdown 时用的同一条理由的反面应用。
- **分隔线隐藏是 segmented control 的惯例**：选中块是连成整片的一块，不被线切成两半。
- **零 DOM 改动把变更半径压到最小**：既有类名、`aria-pressed`、i18n、竖排事故守卫全部原样通过，改动只落在 `client.config.css` 的一段规则里。

**红→绿**：先把 `test/tolerance-design.test.js` 第四条验收改写为分段控件断言（gap 0、容器承担外框与圆角、段无独立边框、相邻段分隔线、首末段贴合圆角、选中段两侧分隔线透明、选中反色不变）；实现前该条红（败在「分段之间不留缝隙」），实现后绿。全套 **1031/1031 通过**，`verify-wiring` 与 `build-client --check` 全绿。

**改动文件**：`lib/client.config.css`、`lib/client-src/15-config-values-and-url.js`（注释）、`lib/client-src/10-styles-shell-and-controls.js`（注释）、`lib/client.js`（构建产物）、`test/tolerance-design.test.js`、`DECISIONS.md`。

## DEC-094 `turnStop` 的边界问句缺席时整点降级，不照 fork 的「缺席即 stop」（2026-11-27）

**背景**：`turnStop` 的边界问句 `awaiting_user`（「这一轮是否在等用户」）在旧/兼容端点上可能根本不返回。原来的口径是 fail-open：缺席 = 判不出来 = 不据此改变行为，直接往下走 `unfinished` 判据。

**这条口径有个致命形状**：模型在「你要选 A 还是 B？」这类轮次上，对 `unfinished` 必然给高分（确实没干完）。实测 `unfin 0.83 / value 0.39` 双双过线 → `continue`，插件注入 steer 把轮次撑下去——**用一个小模型的猜测把用户的选择权顶掉**。正是 DEC-045 要防的事，只是从「判错」换成了「判不出来还硬判」。

**决定**：缺席（含形状不合格）→ `parse` 返回 `{ degraded: "turnstop-boundary-question-unavailable" }`，整点降级。

三条路的对比与取舍：

| 路子 | 行为 | 为什么没选 / 选 |
| --- | --- | --- |
| 保持 fail-open | 照常判，可能误续轮 | 就是上面那个致命形状 |
| 照 fork：缺席即 `stop` | 不续轮 | `stop` 是**裁决**——会写进决策历史、计入放行/询问/拦截构成，等于告诉用户「我判断过了，该停」。实际发生的是「这一问根本没答案」，把协议不兼容伪装成裁决结果，统计与页面都被这条假裁决污染 |
| **整点降级（本决定）** | 不续轮、不留裁决、记为未裁决 | 行为上安全，记录上诚实；端点补上后自动恢复 |

**配套三件事**（缺一件这个决定就落不了地）：

1. **引擎要认降级信号**：`parse` 可以返回 `{ degraded: "<reason>" }`，与 `answer-shape-mismatch` 共用记录路径——`action: "degraded"`、遥测 detail 可读、统计落「未裁决」。
2. **别每轮重复烧钱**：记住这个端点跑不了本点，后续轮次**连请求都不发**。签名 `provider|baseUrl|model` 一变立即重试；另有 30 分钟 TTL 自愈，不要求用户改配置再改回来。本插件的存在意义就是省 token，拿钱去反复确认一件已知的事是最不该有的浪费。
3. **界面上要能解释**：新增「端点要求」一行（`decision-points.js` 的 `requirement` → 配置页 → 服务端下发白名单）。用户必须在**打开开关之前**就看到「换端点可能不生效」，而不是事后对着一条降级记录猜。下发白名单漏了这个字段的话，客户端拿到 `undefined`、那行静默不渲染——改动看起来做了，其实没生效。

**顺带核对（C1，结论是「不是 bug」，故未改代码）**：`danger-full-access` 是唯一 `approval: "never"` 的预设（宿主 `dsh-permission-presets`）。该预设下插件若判 `ask`，宿主的 `never` 会按文档「自动拒绝」。三条后果逐条查过：

- 记录失真？`action` 字段的契约是「**裁决**与原因」，记 `ask` 准确（那是我们的裁决）；`stats.ok` 统计的是**模型请求成功**而非裁决，无重复计数。
- 失败原因串了？那是宿主按自身策略拒绝一次**合法**的 ask，不是本插件算错。
- 模型重试？未证实，不作依据。

所以 C1 属「归因口径」而非缺陷；真要动就是改产品哲学（「查不到 ≠ 不许」，见 DEC-045），不宜顺手改。

**改动文件**：`lib/points/spec.js`、`lib/engine.js`、`lib/adapters/agent.js`、`lib/decision-points.js`、`lib/client-src/35-config-page-guard-items.js`、`lib/client-src/05·06-i18n-*.js`、`lib/client.js`（重新构建）、`DECISIONS.md`。

**红→绿**：把 `parse` 改回旧写法时 5 条新断言全红（spec 3 + 引擎 1 + 适配器 1），修复后全绿。全套 **1029/1029 通过**，`build-client --check` 与 `verify-wiring` 全绿。

## DEC-093 新配置项必须同时登记进 `patchDiffersFromServer`，否则拨了也发不出请求（2026-11-26）

**背景**：用户报告「`危险权限申请交给决策模型` 选项，我打开后，去别的页面再回来，发现又是关闭的」。

排查顺序与结论：

1. `config.yml` 里仍是 `dangerFullAccessDecider: false`，mtime 还是 10:02——**一次都没写进去**；
2. 客户端三处接线（草稿派生 / patch 组装 / 兜底默认值）都在，渲染测试也绿；
3. 服务端 PUT 白名单里有这一项，落盘测试也绿；
4. 用最小 react 桩真驱动控件（点开关 → 点「我了解风险，仍然开启」），`fetch` 只看到两次 `GET /status`，**一个 PUT 都没有**。反推得到 `patch` 里确实带了 `dangerFullAccessDecider: true`，但 `configNeeded` 算成了 false。

真凶是 `patchDiffersFromServer()`：它用一张手写的 `pairs` 表判断「这次改动值不值得发请求」，新字段漏登记 → 判定「没有变化」→ 不发请求 → 但 `setSaveState("saved")` 照旧显示「已保存」→ 下次 `/status` 回显把它画回关。

**决定**：

- **在 `pairs` 里补 `["dangerFullAccessDecider", view.dangerFullAccessDecider === true]`**，位置紧跟 `tolerance`，并注明「缺了这一行的后果是拨了开关一个 PUT 都不发」。
- **新增 `test/danger-approval-save.test.js`（2 条）**：真驱动控件点到底、断言 `fetch` 收到 PUT 且请求体带该字段。两个方向都测——打开（`true`）与关闭（`false`）。关掉那个方向更重要：用户以为已经收回权限，实际服务端还开着。

**为什么**：

- **这是三张表必须同步的第三张**：一个配置项要同时出现在 `DEFAULTS` / zod schema / `/status` 回显 / PUT 白名单 / **`patchDiffersFromServer` 的 pairs 表** 五处。前四处 DEC-089 已经补全，第五处漏了，而这处的失效方式最隐蔽——**界面显示「已保存」**，既没有报错也没有回滚，只是什么也没发生。
- **渲染测试与白名单测试都测不到它**：前者证明「开关画得对」，后者证明「服务端收到就能存」，中间「客户端到底发没发」无人覆盖。这正是本项目反复出现的「两个端点各自都绿，中间那一段没人看」。
- **必须断言真实请求，而不是内部变量**：`patchDiffersFromServer` 返回什么不重要，重要的是 `fetch` 有没有被调用。测试因此一路点到 `fetch`，并在文件头写明「fetch 桩必须活到点击之后」——早还原会让请求打到真实网络，flush 的 catch 把错误吞成状态行文案，测试就只看到「没有 PUT」，分不清是没发还是发失败。

**红→绿**：把 `pairs` 那一行删掉再跑新测试，两条全红（实际请求列表里只有两次 `GET`）；补回后全绿。全套 **1014/1014 通过**，`verify-wiring` 与 `build-client --check` 全绿。

**改动文件**：`lib/client-src/16-config-patch-and-format.js`、`lib/client.js`（构建产物）、`test/danger-approval-save.test.js`（新增）、`DECISIONS.md`。

## DEC-092 深色主题下原生下拉弹层白底白字：option 自带底色 + color-scheme 跟宿主（2026-11-26）

**背景**：来自同项目的平行分支 `LeonhardtHUST/dsh-decision-engine`（该分支 `8238003`）。本项目与其共同祖先为 `ff75846`（1.8.3），此后各走各的；这条改动经复审确认在本项目**前置条件逐条成立**，因此按本仓库的分片结构重新落地。

**根因**：不是配色没调好，而是原生 `<select>` 的弹层根本不在页面的绘制上下文里。弹层由浏览器单独绘制，它不继承页面的背景（页面是深色、弹层默认浅色 = 白），选项行能用的颜色只有 `option` 元素自己的 `background-color` / `color`。本面板此前只给 `select` 设了 `background: transparent; color: inherit`：收起态那一格因此贴合宿主主题、看起来完全正常——这正是 bug 藏得深的原因；但弹层里没有底色，文字又是从页面继承来的主文本色，于是深色下变成**白底白字**，只剩浏览器自己上色的高亮行可见。本项目当时全仓既无 `option` 规则、也无 `color-scheme`，三个原生下拉（端点风格、思考模式、匿名统计）都在受害面上。

**决定**（两半必须同时存在）：

1. **选项自带不透明底色与主文本色**：`.de-settings select option{background-color:var(--dsw-alias-bg-layer-2,Canvas);color:var(--dsw-alias-label-primary,CanvasText)}`。fallback 用 Canvas / CanvasText 这一对系统色——浏览器保证它们互相有对比度，令牌改名或缺失时最坏是「不贴合主题」，绝不退化成「看不见」。只写 `var()` 不给 fallback 就是这次 bug 的形态，因此测试把两处 fallback 一起钉住。选 `bg-layer-2` 而不是 `bg-base`：宿主自己把 layer-2 用在浮层上，弹层正是一层浮在页面上的东西。
2. **`color-scheme` 跟着宿主主题走**：弹层的外框、圆角边缘与滚动条按 `color-scheme` 绘制，只补选项颜色会得到「深色行 + 白色外框」的半吊子效果。写成 `.de-settings select{color-scheme:var(--de-select-scheme,light dark)}`，变量由渲染时写进 `de-settings` 根节点。

**主题探测**：`hostColorScheme()` 造一个 0 尺寸探针挂上宿主的 `--dsw-alias-bg-base`，读**计算值**算亮度，返回 `dark` / `light` / `null`。**刻意不用 `prefers-color-scheme`**：那个只反映操作系统偏好，用户可以在 DSH 里单独切主题，两者不一致时它就会答错——而答错的后果正是这次要修的那个不可读状态。探不到（Node 渲染测试没有 `document`、宿主未定义该令牌、探针被 CSP 拦下）就返回 `null`，调用方**不写这个变量**，让 CSS 的 `light dark` 兜底交回浏览器：不比现状更糟，也绝不猜一个深浅。

**与 fork 的差异**：fork 的规则前缀是 `.de-cfg`、样式表是它自己的 `PANEL_CSS`；本项目是 `.de-settings`、CSS 源在 `lib/client.config.css`（构建期嵌入 `CFG_SECTION_CSS`）。因此只搬规则与探针逻辑，选址按本项目结构。另注意 `client.config.css` 有构建约束：**不允许出现反引号与 `$`**（要嵌进模板字符串），注释里也不能写，测试与 `node scripts/build-client.mjs` 会当场报错。

**验证**：`test/client-ui.test.js` 钉住三条规则（`color-scheme` 变量与两处 option 的 fallback 底/文字色），只写一半会红。探针在 Node 渲染测试里返回 `null`，渲染走 `S.wrap` 原样，既有断言不受影响。

## DEC-091 ⛔️ 取代 DEC-089 的注册方式：`approval/request` 必须 prepend，否则永远轮不到（2026-11-26）

**背景**：用户报告「已经加了开关，为什么还在不断收到 danger-full-access challenge」，并给出会话 `session-f72497ae-74a7-4664-9c22-af9c42a9bcec` 现场。两份证据：

1. `~/.dsh/plugins/dsh-decision-engine/config.yml` 里 `dangerFullAccessDecider: false`——开关**根本没打开**（配置时间 10:02，用户从未拨过）。
2. 该会话 11:38:55 与 11:39:05 两次 `approval/asked`（reason 都是 `escalate sandbox to danger-full-access: ...`），插件侧 `telemetry.jsonl` 里 `tag":"escalation"` 的记录数为 **0**。

第 2 条暴露出 DEC-089 的一个实现缺陷：**即使打开开关也不会生效**。

**决定**：

- **`ctx.on("approval/request", ...)` 改为 `{ prepend: true }`**。DEC-089 当时写下「不是 prepend，靠三道闸判断」，理由是宿主文档说「同级监听器顺序不是策略优先级机制」。这个判断只对了一半：顺序确实不是**策略**优先级，但它决定**我们在不在链上**。
  - 宿主 `@deepseek-ai/dsh-api-remotes` 在 boot 阶段就把 `approval/request` 注册成转发监听器（`API_REMOTE_FORWARDED_EVENTS` 的 `{ event: 'approval/request', mode: 'waterfall' }`），把请求推给浏览器的 `dsh-client-ui-approval`，在那边弹卡并**一直等到用户作答**；
  - 它只在两种情况下 `next()`：`sessionId === undefined`（会话不在这个客户端）、或卡片被显式交还（`pending.delegate()`）。正常弹卡时它挂着不返回；
  - 于是追加注册的监听器**永远轮不到**：配置对、开关开、单测全绿，用户看到的仍是每张卡照弹。
- **依据同包先例**：宿主 `dsh-experimental-auto-review` 在 `tools/pre-execute` 上就是用 `{ prepend: true }` 抢在链头，理由一致——想让自己的答案先生效，必须排在前面。
- **补一条专用验收**：`test/sandbox-escalation.test.js` 新增「注册在转发桥之前」用例，直接断言 `ctx.on` 收到的 `options.prepend === true`。去掉 prepend 后该用例变红（其余 14 条仍是绿的——这正是它必须单独存在的原因：功能失效而其它用例全绿）。

**为什么**：

- **「三道闸保证了顺序不重要」这个推理是错的**：三道闸决定「我们会不会作答」，顺序决定「我们会不会被问到」。前者不蕴含后者。DEC-089 把这两件事混成一件，于是写出了一段永远不执行的正确代码。
- **必须测注册形态，而不只是测行为**：行为测试的夹具自己实现了一套 `ctx.on`，它按调用顺序直接执行监听器——于是「追加注册也被视为先执行」，测试环境比真机宽松。夹具必须记录并断言 options，否则这类顺序故障在测试里永远看不见。
- **用户的现场记录比日志更可信**：`approval/asked` 在会话日志里、`escalation` 遥测为 0，两条一比就能定位「监听器没被调用」，而不是「模型判错了」。

**顺带确认的两件事**：用户当前 `tolerance: autonomous` 与 `pointAuthorize: enforce` 都已生效（11:38–11:40 的 `tag":"guard"` 遥测里 `tolerance.level=autonomous`、`action=delegate`），所以工具调用确实不再询问——弹的只有沙箱升权卡，与 DEC-089 的诊断一致。

**红→绿**：新增用例先红（去掉 prepend 后 14 绿 1 红，红点正是它），改回 prepend 后 15/15 全绿。全套 **982/982 通过**，`verify-wiring` 与 `build-client --check` 全绿。

**改动文件**：`lib/index.js`、`test/sandbox-escalation.test.js`、`DECISIONS.md`。

## DEC-090 连续慢调用在「统计与对比」tab 上报警：tab 图标 + 内容顶部横幅（2026-11-26）

**背景**：用户要求「如果连续多次出现一次调用耗时超过 10s 的情况，需要在 tab title 右边显示一个 warning icon，并且在 tab 内容的顶部说明这个情况」。经确认：落点是**插件详情页的「统计与对比」tab**（不是会话里的「决策」tab——那条路的宿主 `ViewTabLabel` 只渲染纯文本 label，塞不进真正的图标，只能退化成标题末尾的字符）；连续次数取 **5 次**，阈值**固定 10s**、不做成配置项。

**决定**：

- **判定单独成模块 `lib/slow-calls.js`**：`SLOW_CALL_THRESHOLD_MS = 10_000`、`SLOW_CALL_STREAK = 5`、`classifySlowCall()`、`createSlowCallMonitor()`。理由与 `resilience.js` / `tolerance.js` 同一条：热路径上的规则一旦散在路由和界面里就会漂移，而这里要判的是三种记录（真实往返 / 缓存命中 / 降级）各自的参与方式。
- **阈值是「严格超过」**：`duration > thresholdMs`，恰好 10000ms 不算。用户原话是「超过 10s」，边界必须逐字对齐——`>=` 会让每一次刚好踩线的调用都被算进来，而那条线的意义就是「明显不对」。
- **缓存命中不参与判定**（`skip`）：命中时根本没发请求、耗时 0。把它当快调用去清零，真机上「偶发命中一次就再也报不出来」；当慢调用又凭空报警。因此既不计数也不清零。
- **降级记录只在超过阈值时算慢**：降级的耗时里混着「发出去并超时」（真等了这么久）与「缺 key / 地址非法」（几乎 0ms），记录上分不开。超阈值 → 一定真等了，算慢；未超 → 无法断定，`skip`。
- **畸形耗时一律 `skip`**：`undefined` / NaN / 负数 / 字符串都不猜成 0。猜 0 会静默清零一段真实的连续段，猜慢会凭空报警。
- **内存态、不落盘**：这条警告回答「**现在**服务商是不是在拖慢我」。落盘会让昨天的一段慢调用今天还亮着，而一条常亮的警告等于没有警告。进程重启重新攒即可（第 5 次自然会再触发）。
- **喂数点放在 `recordDecision()` 的最前面、且在 `statsStore` 早退之前**：关掉统计不影响慢调用判定——它回答的问题与「要不要留统计」无关，而慢调用恰恰是最需要被看见的那类问题。
- **新增 `GET /api/decision-engine/slow-calls`**：读内存计数器，不扫文件不打网络，回 `{ active, streak, needed, thresholdMs, lastDurationMs, sinceAt }`。`status()` 每次返回新对象，路由拿到的是数据不是内部状态。
- **图标挂在「统计与对比」tab 标题右边**：`<span class="de-tab__warn" role="img" aria-label=…>⚠</span>`，标题文字包一层 `.de-tab__label`（`white-space: nowrap`）——按钮是 flex 容器，纯文本节点 + 图标在窄屏下会被拆行，图标孤零零飘到下一行。`role="img"` + `aria-label` 让读屏器念出一句人话，而不是「警告三角」加一堆标点。
- **横幅只出现在那个 tab 的内容最顶端**（`safeRenderStatsTab` 之前）：图标在这个 tab 上，解释也必须在这里；放页面级（tab 栏上方）会让用户在配置页反复读一段与当前页无关的文字，放页面底部等于没写。
- **`null`（还没读到）与 `active: false` 都不提示**：没读到不是「正常」，但沉默好过一个可能过时的红灯。轮询**失败保持上一次的值**——一次请求失败不该把警告抹掉。
- **轮询 15 秒、且不依赖当前 tab**：图标画在 tab 栏上，两个 tab 下都在；只在统计页拉的话，用户停在配置页时图标永远不会亮。接口读内存，成本可忽略。
- **文案中英双语**：`t()` 模板两条（悬浮说明 + 横幅正文），静态词表一条（横幅标题）。`i18n-coverage` 测试兜底。

**为什么**：

- **「连续」而不是「单次慢」**：单次 10s 可能只是冷启动或一次网络抖动；连续 5 次都慢才是「服务商在变慢」这个可行动的事实。报警要指向能行动的东西。
- **交给服务端判定、前端只读**：否则页面上会出现「图标亮着、说明里写 3/5」这种自相矛盾。前端不重复计数。
- **挂在统计 tab 而不是弹 toast**：警告说的是「长期趋势」，不是「刚才这一下卡了」。弹窗会被关掉、被忽略，而 tab 图标在那儿，用户想看的时候能看到。

**红→绿**：新增 `test/slow-calls.test.js`（13 条：阈值边界、缓存命中、降级两种、畸形数据、连续 5 次、快调用清零、缓存/降级不打断、streak 增长、快照隔离、`recordDecision` 喂数、路由回包形状、接线断言）与 `test/slow-call-ui.test.js`（6 条：报警时图标+aria-label、横幅含次数/阈值/最近耗时、横幅在内容顶部、未报警与未读到都不画、配置 tab 下图标照样在、英文界面零中文）。先跑：`slow-calls.js` 模块不存在（服务端 13 条全红）、客户端 6 条里 5 条红（只有「不画」那条因为功能缺失而侥幸绿）。实现后全绿。全套 **980/980 通过**（原 961 + 新增 19），`verify-wiring` 与 `build-client --check` 全绿；另连续跑 3 轮全套确认无抖动。适配一条既有测试：`test/client-ui.test.js` 的 `hasButtonLabeled` 从「只看按钮的直接文本子节点」改成「比对整个按钮的文本」——标题现在包了一层 `<span>`，旧写法会漏。

**改动文件**：`lib/slow-calls.js`（新增）、`lib/index.js`、`lib/client-src/31-config-page-state.js`、`lib/client-src/38-config-page-render.js`、`lib/client-src/04-i18n-misc-dictionary.js`、`lib/client-src/06-i18n-template-dictionary.js`、`lib/client.config.css`、`lib/client.js`（构建产物）、`test/slow-calls.test.js`（新增）、`test/slow-call-ui.test.js`（新增）、`test/client-ui.test.js`、`DECISIONS.md`。

## DEC-089 危险权限申请（danger-full-access）交决策模型：接管 approval/request，只放行不拒绝（2026-11-26）

**背景**：用户报告「已经开了自治（人工审核比例=autonomous）、工具授权也调到 enforce，但 `danger-full-access` 的权限申请还是经常弹出来」，并希望把这类请求做成可选项：打开后由决策模型判断是否放行，同时打开时弹一次风险与免责警告。

查证结论：这类卡片**根本不经过本插件的 `tools/pre-execute` 守卫**。链路是 `dsh-tool-bash` / `dsh-tool-fs` → `dsh-sandbox` 的 `approveEscalation()` → `ctx.approval.request({ reason: "escalate sandbox to <mode>: <justification>" })` → `approval/request` waterfall → 交互式应答者（UI 弹卡）。而 Auto 权限预设本身就是 `sandbox: danger-full-access` + `approval: ask`。所以「开了自治还老弹」不是插件失灵，而是这条通道与插件无关——根因是**没有任何插件接管它**。

**决定**：

- **新增开关 `dangerFullAccessDecider`，默认 `false`**。默认关：它替用户跨过的是整个文件系统的写边界，比「工具调用放不放行」重一个量级，不能默认替用户打开。
- **接管 `approval/request` 而不是 `tools/pre-execute`**：升权 ask 只在这条 waterfall 上出现。新模块 `lib/sandbox-escalation.js` 承载解析、裁决映射与失败方向，`lib/index.js` 只负责依赖注入，于是这段安全逻辑能被单测直接驱动而不必起整个插件。
- **只认宿主固定文案**：`escalate sandbox to <mode>: <justification>`（允许引号/大小写变体）；解析不出形状、不是 `danger-full-access`、reason 缺失（如 auto-review 回执）一律 `next()`。宁可多弹一张卡，也不能把别的审批误当成升权。
- **只放行，不拒绝**：模型裁决为 `ask` / `deny` 时一律 `next()`。宿主把任何非 `allowed-once` 的结果报给模型时写的是「**用户**拒绝了」；用模型判断顶掉用户、还在模型面前冒充用户，会把「谁做了这个决定」这条审计事实说错。
- **与工具守卫同一口径**：把守卫里「四问 → 最终裁决（含 tolerance 调整）」抽成 `adjudicateAuthorize()`，两条通道共用它——同一套阈值、同一个校准窗口、同一个档位。否则档位拨到自治后工具调用不问了、升权卡照弹，用户感受到的仍是「设置没生效」。
- **三道闸全开才接管**：开关为 true · reason 是 danger-full-access 升权 · 「工具授权」决策点为 enforce（observe 只记录）。任一不满足即 `next()`；模型降级、答案形状不符、抛异常同样 `next()`——最多让用户少看一张卡，绝不替用户挡掉他会同意的操作。
- **配置页开关 + 风险警告对话框**：对话框用独立状态 `dangerConfirmOpen` 表达，不借草稿——借草稿会让「点开看看说什么 → 取消」变成一次已保存的开启。文案分四段：越界范围（整块磁盘）、小模型会出错、后果自负且插件与作者不承担任何责任、随时可关且关掉立刻恢复。取消按钮在前（默认动作是「不开」），确认按钮用宿主错误语义色。
- **落盘链路三处齐补**：`DEFAULTS` / zod schema / 状态回显（传生效值）/ PUT 白名单。漏任何一处都是「面板能拨、显示已保存、值从来没落盘」——这一项尤其不能静默失效：界面已经弹过风险提示、用户已经确认，结果一次都没接管。

**为什么**：

- **「自治」的语义不该在两条通道上分裂**：用户说的「别问我了」是对打扰频率的设定，不区分这张卡是工具守卫发的还是沙箱发的。所以复用同一个 tolerance 档位，而不是给升权卡另设一套阈值。
- **只放行不拒绝是唯一诚实的做法**：宿主的错误文案把拒绝归因给用户（`the user rejected escalating this ...`）。模型可以替用户说「可以」，但不能替用户说「不」——前者是省事，后者是伪造审计记录。
- **默认必须关、且必须弹警告**：这个开关的实际效果是「无人值守地发出 disk-wide 写权限」。让它在用户读过风险说明之后才生效，是这块功能唯一可接受的产品形态。
- **接管点必须在交互式应答者之前**：同一条 waterfall 上 UI 一旦作答请求就结束，排在它后面等于永远轮不到。但行为正确性不依赖顺序——三道闸与 fail-open 让位保证了「排在前面」只影响谁先看到请求，不影响谁最终作答；模型判断期间用户仍可取消（signal 透传）。

**红→绿**：新增 `test/sandbox-escalation.test.js`（13 条：解析纯函数 4 条 + 真链路 9 条，覆盖默认关闭不发请求、模型放行即批准、高风险仍弹卡、observe 只记录、off 不问模型、更窄升权不接管、无 reason 让位、降级让位、插件关闭让位）与 `test/danger-approval-ui.test.js`（7 条：默认关、回显开、不发遮罩、四段风险文案、按钮顺序、开/关两态说明、英文无残留中文），另加 `test/save-path.test.js` 一条白名单落盘验收。把 `lib/index.js` 回退到改动前再跑，9 条链路用例全红（纯函数 4 条仍绿，因为它们测的是新模块）；实现后全绿。全套 **961/961 通过**，`verify-wiring` 与 `build-client --check` 全绿。

**改动文件**：`lib/sandbox-escalation.js`（新增）、`lib/index.js`、`lib/client-src/04-i18n-misc-dictionary.js`、`15-config-values-and-url.js`、`16-config-patch-and-format.js`、`31-config-page-state.js`、`32-config-page-save.js`、`35-config-page-guard-items.js`、`lib/client.config.css`、`lib/client.js`（构建产物）、`config.example.yml`、`README.md`、`README.zh.md`、`test/sandbox-escalation.test.js`（新增）、`test/danger-approval-ui.test.js`（新增）、`test/save-path.test.js`、`DECISIONS.md`。

## DEC-088 人工审核比例控件重做：去掉贯穿圆点的横线，配色交回宿主语义令牌（2026-11-25）

**背景**：用户指出「人工审核比例」UI 不够优雅——配色用的是硬编码的 `#818cf8` 圆点 / `#6366f1` 实心，且一条横线穿过所有未选中圆点。两处问题都在 `ToleranceSlider` 的内联样式里：轨道 `.toleranceRail` 绝对定位画一条灰线，四个档位是「圆点 + 标签」，线从圆点正中穿过。这个控件在配置页与「决策」会话页共用，后者不在 `.de-settings` 外壳里，走不到配置页的样式源。

**决定**：

- **四档改成线框分段按钮**：`.de-tolerance__stops` 用 grid 排四个 `.de-tolerance__stop` 按钮，选中态 `aria-pressed=true` 用 `--de-accent` 反色。与 provider / 模型 / 密钥保存位置 picker（DEC-082 / DEC-084）和统计页预设（DEC-087）是同一种控件语言；圆点与轨道横线彻底删除。
- **配色全部走宿主语义令牌**：`client.config.css` 的 `.de-tolerance` 自己定义 `--de-text` / `--de-muted` / `--de-border` / `--de-surface` / `--de-accent`，映射到 `--dsw-alias-*`。令牌挂在控件自身而非 `.de-settings` 上，于是「决策」会话页（无该外壳）也能拿到同一套值；在视图挂载时 `ensureCfgSectionCss()` 把同一份样式表注入文档（失败方向仍安全：注不上就不注）。
- **删除旧内联样式**：`10-styles-shell-and-controls.js` 去掉 `toleranceTrack` / `toleranceRail` / `toleranceStop`，`11-styles-points-and-charts.js` 去掉 `toleranceDot` / `toleranceLabel`。渲染逻辑只保留文案、状态与回调，视觉一概下放样式源。
- **红→绿**：新增 `test/tolerance-design.test.js` 四条验收（类名 + 单一选中、无轨道横线、源码无硬编码配色、CSS 令牌与反色规则），实现前 3/3 渲染类断言红（旧结构缺类名、残留 rail、CSS 缺规则）；实现后全绿。适配一条旧回归测试（「不塞进 rowLine」从检查 inline style 改为检查 `de-tolerance__stop` 类名 + CSS `nowrap`）与一条样式注入测试（从「全局只有一份 `<style>`」改为「每个 id 各一份」）。全套 **940/940 通过**，`verify-wiring` 与 `build-client --check` 全绿。

**为什么**：

- **圆点+横线的形态本身在说谎**：四档是离散选项，不是连续值；画一条线暗示「可以拖到中间」，而实际点击只能落到四档。改成独立按钮后形态与行为一致。
- **配色必须跟随宿主主题**：硬编码的靛蓝在浅色主题下与面板的深蓝语义色不是一套，在深色主题下又过亮；`--dsw-alias-*` 是宿主唯一的明暗切换源，控件跟着它走才能两主题都对。
- **与 picker 同语言减少学习成本**：同一个面板里 provider / 模型 / 存储 / 统计预设都是线框按钮，人工审核比例不该是第四种控件形状。
- **令牌挂在控件自己身上**：DEC-087 让统计页靠挂 `.de-settings` 拿到令牌；本控件有一半场景在那个作用域之外，所以令牌下沉到 `.de-tolerance`，这是两处共用的最小解。

**改动文件**：`lib/client-src/15-config-values-and-url.js`、`10-styles-shell-and-controls.js`、`11-styles-points-and-charts.js`、`19-decisions-view-state.js`、`35-config-page-guard-items.js`、`lib/client.config.css`、`lib/client.js`（构建产物）、`test/tolerance-design.test.js`（新增）、`test/client-ui.test.js`、`test/client-decisions-view.test.js`、`DECISIONS.md`。

## DEC-087 统计与对比页按 DEC-070 的视觉系统重做，两页共用 de-settings 外壳（2026-11-25）

**背景**：DEC-070（以及其后的 DEC-082 / DEC-084）把「配置」页重构成了语义变量 + 12 列行网格 + 分组细线的克制系统，但「统计与对比」tab 没有跟进。真机上切 tab 就能看出两页是两套设计：统计页根节点没有 `de-settings` class，整页落在样式表作用域之外；每个区块是一张自带 `rgba(128,128,128,.04)` 底色和边框的卡片，表头与单元格各自内联硬编码灰与绿，`汇总` / `裁决统计` 的指标格是另一套圆角盒子，时间范围预设是一组胶囊按钮——和配置页的线框 picker 语言相反。用户明确指出两者 UI 有差异。

**决定**：

- **两页共用一个 `de-settings` 外壳**：`tab === "stats"` 时根节点 className 改成 `de-settings de-stats`；`de-stats` 只是统计页专属规则的作用域标记。插件市场链接与 tab 栏也改为挂 `de-settings__site-link` / `de-settings__tabs` 类名，去掉 `S.siteLink` / `S.tabBar` / `S.tab()` 的内联色值。共享令牌（`--de-space-*` / `--de-border` / `--de-accent` / `--de-text` / `--de-muted`）的入口从此只有一个。
- **区块节奏与配置页一致**：新增 `statsSection` / `statsMetric` / `statsNotice` / `statsTable` 四个纯渲染构件（26 分片顶部）。区块用 `.de-stats__section`，相邻块之间一条 `--de-border` 顶边细线（和配置页 `.de-cfg__section + .de-cfg__section` 同一条规则），不再各自画卡片；标题是 `.de-stats__title`，解释文字是 `.de-stats__sub` / `.de-stats__hint` / `.de-stats__meta`，层级靠字号、字重和留白承担。
- **离散控件语言统一**：时间范围预设从 `S.tabItem(active)` 胶囊改成 `button[aria-pressed]` 线框按钮组 `.de-stats__presets`，与配置页的 provider / 模型 / 密钥保存位置 picker（DEC-082 / DEC-084）视觉一致：选中态由样式源用 `--de-accent` 反色绘制，`aria-pressed` 承担语义。图例按钮加 `de-stats__legend` 类名以便与预设按钮区分（两者都是 `button[aria-pressed]`）。
- **表格与指标格只走类名**：表头 `.de-stats__th`、单元格 `.de-stats__td`、名称列 `--name`、节省列 `--saved`；裁决计数改用 `statsMetric` + `tone`（allow/ask/reject 的语义色由 CSS 从 `--dsw-alias-label-*` 取），不再在渲染函数里写 `#7dd3a0` / `#f5b26b` / `#e8797f`。
- **提示条分三种语气**：`.de-stats__notice` 中性说明、`.de-stats__notice--warn` 误读警告（无观察模式记录 / 含历史推算数据）、`.de-stats__notice--error` 读取失败与渲染失败。旧的错误红框卡片与虚线脚注框消失。
- **删除双重实现**：bundle 里 `S.statsTable` / `S.statsTh` / `S.statsTd` / `S.statsNameTd` / `S.savedTd` / `S.statsCards` / `S.statsCard*` / `S.tabBar` / `S.tab()` / `S.tabItem` / `S.statsWrap` / `S.siteLink` / `S.chartTrendBlock` / `S.chartTrendLabel` 这些键全部不再使用，从分片里删除；配置页的真实来源始终是 `lib/client.config.css`，改那里才生效。`S.statsNote` 保留给会话里的「决策」视图（它不在 de-settings 作用域内）。
- **i18n 随行补齐**：新增区块标题「汇总」→ Summary、「走势」→ Trend、「口径说明」→ Method，避免英文界面残留中文。

**为什么**：

- **样式作用域是根 class 决定的**：配置页的整套视觉都写在 `.de-settings ...` 后代选择器下，统计页不挂这个 class 就等于主动退出样式系统；只改统计页内部的 CSS 而不统一外壳，tab 栏和链接仍是另一套颜色，用户切 tab 的割裂感不会消失。
- **两处定义同一套控件必然漂移**：DEC-082 / DEC-084 已经把 picker 的语言定为线框按钮，统计页再保留胶囊预设按钮，用户要在同一面板里学两种控件语义。共用一个 CSS 规则也避免以后改一处忘另一处。
- **渲染函数里的 hex/rgba 是主题切换的隐患**：宿主浅色/深色主题靠 `--dsw-alias-*` 别名切换，任何内联色值都会盖过它——旧统计页的浅灰卡片在浅色主题下几乎与背景同色，绿色节省数字在深色主题下又过亮。颜色语义下放给 CSS 是唯一能两主题都对的做法。
- **四个小构件只负责摆放，不碰口径**：统计数字怎么算全部在服务端（lib/stats.js），前端重排只改 DOM 结构，不动任何计算、文案、条件分支——把视觉重构限制在「怎么摆」，回归面最小。

**被否决的方案**：

- **只把统计页的 rgba 换成语义变量、保留卡片结构**：否决。两页的根本差异是层级与节奏（卡片 vs 细线分组），换色不改结构仍然一眼看出是两套设计。
- **保留 `de-settings` 但给统计 tab 单独再写一份 CSS 变量**：否决。那是两份令牌各自漂移，DEC-070 立「唯一可编辑样式源」的意义就没了。
- **把时间范围改成 `<select>` 下拉**：否决。DEC-082 的教训是下拉把「有哪些、选了谁」藏起来，和「一眼看清」的目标冲突。
- **改产物 `lib/client.js` 而不是分片**：否决。DEC-083 之后产物由 `node scripts/build-client.mjs` 生成，直接改产物会在 `build-client --check` 里判为漂移。

**验证**：

- 先写 `test/stats-design.test.js` 7 条设计验收（外壳 class、区块节奏、预设按钮语义、零内联硬编码配色、CSS 令牌、类名化的指标/表格/通知），实现前 **7/7 红**（失败原因均为行为缺失：根节点无 `de-settings`、无 `de-stats__section`、无 `aria-pressed` 预设、仍有 rgba/hex、类名计数器为 0），实现后 **7/7 绿**。
- `node --test test/`：**930/930 通过**（基线 923 + 新增 7）。红→绿途中暴露的 3 类回归全部修掉：新增区块标题漏登记英文（i18n 覆盖测试红）、图例按钮与时间范围预设同为 `button[aria-pressed]` 被测试混选（给图例加 `de-stats__legend` 类名并在测试里过滤）、英文界面残留中文。
- `node scripts/verify-wiring.mjs` 全部通过；`node scripts/build-client.mjs --check` 无漂移；`node --check lib/client.js` 通过。
- 视觉核对：用无头 Chrome 分别渲染两页静态快照截图，确认 tab 下划线、分组细线、按钮与表格字体一致（临时脚本已删，不入仓库）。
- 所有改动分片均 ≤ 500 行（最大 392 行）。

**改动文件**：`lib/client.config.css`（统计页样式区 + 共享外壳规则）、`lib/client-src/26-stats-tab-props.js`（四个构件 + 标题/范围/汇总重写）、`27-stats-tab-trend.js`、`28-stats-tab-verdicts.js`、`29-stats-tab-breakdown.js`（区块类名化）、`25-chart-render-savings.js`（渲染失败壳）、`24-chart-render-ranking.js`（图例类名）、`17-decision-table.js`（排序表头）、`38-config-page-render.js`（共用外壳）、`10-` / `11-` / `12-` / `13-styles-*.js`（删双重实现）、`03-i18n-stats-dictionary.js`（三个区块标题）、`lib/client.js`（构建产物）、`test/stats-design.test.js`（新增）、`test/client-ui.test.js`（图例按钮过滤）、`DECISIONS.md`。

## DEC-086 决策模型参与点三态按钮：以 aria-pressed 逃出通用 !important 覆盖，样式交回 CSS（2026-11-25）

**背景**：用户报告配置页「决策模型参与点」不显示按钮位置，点按也不显示。实测（Chrome computed style，2026-11-25）：9 个三态按钮的 `border=0px none`、`background=rgba(0,0,0,0)`、`aria-pressed=null`；内联 `style` 里明明有选中色和 border，却全被 DEC-070 引入的通用规则 `.de-settings button:not(.de-cfg__section-hd):not([aria-pressed]):not(.de-settings__tabs button) { border-color: var(--de-border) !important; background: transparent !important; color: var(--de-text) !important }` 吃掉，而 `S.segItem` 自己又写了 `border: none`。于是三态成了一排无框、无选中反馈的纯文本。DEC-070 的意图是给普通按钮统一的线框外观，但它把所有没有 `aria-pressed` 的按钮都当成了普通按钮——包括这个原本靠内联色表达选中态的三态分段。

**决定**：

- **三态按钮携带 `aria-pressed`**（当前模式 `true`，其余 `false`）：与 provider / 模型 / 密钥存储 picker 同一套语义。这样 DEC-070 的通用 `!important` 规则不再命中，按钮的视觉彻底由 scoped CSS 承担，不再与通用规则抢 `!important`。
- **容器加 `de-cfg__seg` 类、按钮加 `de-cfg__seg-item` 类与 `data-tone`**：`client.config.css` 新增 scoped 规则——容器 inline-flex + 统一边框；按钮 1px 线框、未选中用 `--de-muted`；选中态 `[aria-pressed="true"]` 用 `--de-accent` 反色，`[data-tone="enforce"]` 绿、`[data-tone="observe"]` 琥珀，保留原来的语义配色。分片 36 里原来的 `S.segItem(...)` 内联样式整段删除（它的 `border: none` 和内联色正是被覆盖的那部分）。
- **`S.seg` / `S.segItem` 的旧内联定义保留在 `client-src/10` 作为历史**：`S.seg` 仍作为容器内联布局使用；`S.segItem` 已无调用点，但删它需要动 10 号分片并重建，收益为零，留着不影响（没有第二处使用）。
- **红→绿**：两条新测试先红——`client-ui.test.js` 断言每组三态按钮都带 `aria-pressed` / `de-cfg__seg-item` 且恰好一个 `true`（当时 0 组）；`config-design.test.js` 断言 `client.config.css` 有 scoped 框线与 `[aria-pressed="true"]` 选中态（当时缺）。实现后两条转绿；全套 925/925、`verify-wiring` 全绿。

**为什么**：

- **`aria-pressed` 是这套设计里的“逃生口”**：DEC-082/084 的 picker 早就靠它逃出 DEC-070 的通用规则，三态按钮漏了这一点才坏。补上它不是新增语义，而是让这个控件遵守同一套约定。
- **不让 CSS 与内联样式打 `!important` 军备竞赛**：继续在内联色上加 `!important` 只是把冲突推到下一层；把视觉交给样式源、把状态交给 `aria-pressed`，才是 DEC-070 当初定的方向。
- **配色语义不变**：绿=生效、琥珀=观察沿用 `S.segItem` 原来的 rgba 值，用户不会看到陌生的新配色。

**改动文件**：`lib/client-src/35-config-page-guard-items.js`、`lib/client-src/36-config-page-record-items.js`、`lib/client.config.css`、`lib/client.js`（重建产物）、`test/client-ui.test.js`、`test/config-design.test.js`。

## DEC-085 「由 /status 派生草稿」收敛成唯一一处 draftFromStatus：修匿名统计回显（2026-11-25）

**背景**：用户反馈配置页「匿名统计」下拉显示错误，且「一直存在，但仅限于 UI」：改成 off / install 后实时保存确实写进了 config.yml，退出配置页再进来又显示 daily。查下来根因不是某一格拼错，而是**同一份「由 /status 派生草稿」的字段表写了三份**——首屏兜底（`draftState ?? {...}`）、`refresh()`、保存成功后的 `applyServerState()`。前两处都漏了 `telemetryLevel`，控件读到的因此永远是兜底值 `daily`；只有第三处有这一项，于是「刚点完那一小段时间」是对的，正好对上用户描述的「保存成功但重新进入就回去」。

**这不是纯显示问题**：`configPatchOf` 里 `telemetryLevel: draft.telemetryLevel ?? "daily"` 同样是兜底，草稿缺这一项时，用户改**任何无关开关**都会把 `telemetryLevel: daily` 一并提交、服务端照写——已经关掉的隐私开关被一次无关的保存重新打开。所以「只影响 UI」是当时的表象，实际存在静默改值的路径。

**决定**：

- 新增 `draftFromStatus(view)` / `providerDraftFromStatus(view)`（`lib/client-src/15-config-values-and-url.js`），作为草稿的**唯一**派生处；首屏兜底、`refresh()`、`applyServerState()` 三处全部改为调用它。加配置项只改这一个函数。
- `tolerance` 保持「拿到 `level` 才写进草稿」的条件派生：服务端整块缺席时写死 `default` 会覆盖用户已存的档位（DEC-035 同一类事故）。
- `configPatchOf` 的 `telemetryLevel` 改成与 `tolerance` 同款的条件提交：草稿里不是字符串就**不提交**，宁可少写一次，也不能替用户把隐私开关打开。
- 新增 4 条测试：回显档位、说明文字跟着档位走、改无关开关不污染 patch、以及一条**结构性守卫**——`draftFromStatus` 只能有一个实现、调用点固定 4 处、`"shadow"` 兜底只许出现在派生与 patch 比较两处、`telemetryLevel: "daily"` 字面量全局只许 1 处。最后这条防的是「下次又有人在某处手抄一份表回来」。

**为什么**：

- **漏项是结构性的，不是个人疏忽**：三份同形字段表 + 每个新配置项要在三处同时补，写成这样必然再漏。收敛成一处才把这类 bug 从「靠记性」变成「结构上不可能」。
- **兜底值的方向要选对**：隐私相关开关的兜底必须朝「保持用户原状」而不是「回到默认」。`daily` 作为读兜底（status 没回来）可以接受，作为写兜底则是替用户改配置——DEC-037 / DEC-062 早已禁止后者。
- **落到分片而非产物**：改动只落在 `lib/client-src/*` 与 `test/`，`node scripts/build-client.mjs` 重建 `lib/client.js`，`--check` 确认同步（DEC-083 的拆分约定）。

**被否决的方案**：

- **只在前两处派生表里补一行 `telemetryLevel`**：否决。它能让这次测试变绿，但三份字段表仍然并存，下一个新配置项照样漏——而且漏在哪一处，表现各不相同（显示错 / 保存后回弹）。
- **把 `patchDiffersFromServer` 也并入派生函数**：否决。它比的是「界面值 vs 服务端生效值」，与「由服务端派生草稿」方向相反，合并会让两边都不好读。

## DEC-084 模型 / 密钥保存位置 picker 同样改成 grid 线框按钮（2026-11-25）

**背景**：DEC-082 把「服务提供方」的下拉改成标题下方的 grid 线框按钮后，用户要求「模型」与「密钥保存位置」两个 picker 采用同样的 UI 改动。这两个原来也是 `<select>`：模型候选项一多就得点开翻找、选中态藏在列表里；存储位置只有两档，却也要点一下才看清当前是哪档。

**决定**：

- **模型行**：在「模型」标题与说明之间插入 `de-cfg__model-grid`，按钮 = 「自动/默认」+ 探测到的候选 + 当前配置但不在候选里的值（避免已配置值没有对应高亮）。点选走 `setModelValue`（离散控件，即选即存）。custom 的可手填组合框（issue #2）**保留在右侧 control 区**——有些服务的 `/v1/models` 里没有它的决策模型，纯按钮会把用户卡死；输入框与 grid 写的是同一格 `draft[modelField]`。「获取」按钮也留在右侧，负责刷新候选。
- **密钥保存位置行**：在标题与说明之间插入 `de-cfg__storage-grid`，两档 `.credentials.yaml（默认）` / `插件配置 config.yml` 各一按钮；点选走 `setStorageDraft` + `scheduleSave(..., true)`，与旧下拉的保存节奏逐字一致。右控件位置留空（传 `null`）。
- **样式共用**：把 DEC-082 的 provider 网格样式抽成 `:is(.de-cfg__provider-grid, .de-cfg__model-grid, .de-cfg__storage-grid)` 一组规则——三处视觉完全一致（线框、选中 `--de-accent` 高亮 + 反色文字、`aria-pressed` 表达语义），不复制三份 CSS。CSS 仍只改可编辑源 `lib/client.config.css`，改完 `node scripts/build-client.mjs` 重建 bundle。
- **测试随之更新**：模型写入格测试改为点 grid 按钮（注入 `/models` 候选夹具）；存储位置测试改为断言两档按钮与默认高亮；人工审核比例的两条测试原来全局扫 `aria-pressed` 且按「默认」字样匹配，会被 `.credentials.yaml（默认）` 误命中，改为只在 `key=tolerance` 区块内扫描。

**为什么**：

- **三处 picker 视觉与交互必须一致**：同一页里 provider 用按钮、模型用下拉、存储位置又用下拉，会让用户反复切换心智。共用 CSS 也避免三份样式各自漂移。
- **custom 的模型框不能删**：DEC-031 / issue #2 的教训是「列表里没有、界面又不能填」会把用户卡死。grid 是快捷方式，自由输入是后路，两者并存才不回退。
- **列表现取的候选也现取高亮**：当前值不在探测列表里时补一个「（当前值）」按钮，否则界面上没有任何按钮高亮，用户会以为配置丢了。
- **落在分片上而不是产物上**：本条目落地时 main 已合入 DEC-083（client.js 拆成 `lib/client-src` 分片）。按拆分约定只改 `34-config-page-connection-items.js` 与 CSS 可编辑源，再构建回 bundle；直接改 `client.js` 会在 `build-client --check` 里被判为漂移。

**被否决的方案**：

- **把模型 grid 塞进右侧 control 区**：否决。模型候选可能很多，右侧只有 5/12 列宽，会重演 tolerance 滑块竖排事故（那条的回归守卫仍在）。按钮必须像 provider 一样占位整行、放在标题与说明之间。
- **custom 也改成纯按钮网格**：否决，理由同上（issue #2）。

## DEC-083 把 8355 行的 client.js 拆成 lib/client-src 分片，构建期拼回单文件 bundle（2026-11-25）

**背景**：`lib/client.js` 涨到 8355 行 / 318 KB，远超 AI_CODING 的 500 行文件预算。后果是具体的：`grep` 一次命中一屏、读一段就要花掉大量上下文，而且「配置页」「统计页」「图表」「i18n」四种职责挤在同一个路径里，改任何一处都要先读完整个文件才能确认该动哪里。

**关键约束（决定了拆分形态）**：宿主把 `client.js` 当**单文件浏览器 bundle** 直接加载（`window.__ModuleLoader__.load({ factory })`）。factory 收到的 `require` 只解析 shell 的共享模块表，**加载不了本包的其它源文件**；`require.async("./client.<name>.js")` 虽然存在，但它把内容变成**异步分块**——配置页是首屏同步渲染的，拆成异步块会让面板先空白一段时间，且分块失败就等于设置页没了。所以「拆成多个 ES 模块、运行时 import」这条路在宿主约束下不可用。

**决定**：

- **源码分片 + 构建期拼接**：新增 `lib/client-src/NN-<职责>.js`（39 个分片），`scripts/client-bundle.mjs` 按文件名前缀顺序**纯连接**成 `lib/client.js`；`scripts/build-client.mjs` 只做读写与 `--check`。沿用 DEC-051 已经立过的套路（可编辑源单独放、构建期嵌进 bundle），只是把范围从「CSS 与控件」扩到整个 bundle。
- **拼接是纯连接，不做任何空白规整**：分片是原文件的字符区间切片，只有纯连接才能保证产物逐字节等于拆分前。这条是「拆分没改行为」的机械证明，不是靠人眼比对。
- **切分点按「可读边界」吸附，而不是硬编码行号**：`scripts/split-client-once.mjs` 里存的是锚点 + 吸附规则（优先语句级边界，退而求其次接受编号注释行）。主分支上代码上下挪几行不会让切分点落进表达式中间——本条目落地时就撞上过一次（main 期间前进了两个提交，`client.js` 多了 135 行）。
- **单次切分脚本保留在仓库里**：它记录「原文件 → 分片表」的映射，并在写盘前断言拼回结果与原文逐字节相同；同时**拒绝再次运行**（分片已存在即报错），因为重跑会把构建期覆盖区里的展开副本写回分片。
- **两份可编辑源继续覆盖分片内容**：`lib/client.config.css` 覆盖 `CFG_SECTION_CSS` 模板字符串正文，`lib/client.config-controls.js` 覆盖 `BEGIN/END CONFIG CONTROLS` 之间。改样式仍然改 CSS 文件、不改分片。
- **分片里那两块只留占位注释，不留展开副本**：既然构建期一定会覆盖，分片里再存一份就是「改了不生效」的静默失效陷阱。占位注释明确写出「构建期由哪个文件覆盖」。
- **旧 `scripts/sync-config-css.mjs` 删除**，职责并入 `build-client.mjs`；`package.json` 新增 `build:client`。
- **拆分后每个分片 ≤ 500 行**（最大 418 行），并新增 `test/client-build.test.js` 把预算钉成断言，防止分片重新长大。

**为什么**：

- **单一写入路径**：分片是唯一可编辑源，bundle 是产物。之前任何人都可以直接改产物，改完还没有任何机制告诉你「源码在哪」——拆分后这种歧义消失。
- **构建一致性必须被测试守住**：拆开之后多了一类只在提交时才暴露的事故——改了分片忘记构建，浏览器拿旧 bundle，而所有渲染测试都对着产物跑、全绿。所以把「产物 == 构建(源)」写成断言。
- **纯函数与 CLI 分离**：第一版把构建逻辑和写文件放在同一模块，测试 `import` 它会**顺手把 bundle 重新生成**——漂移断言在比对之前就被自己的 import 悄悄修好了，测试永远绿（实测：故意制造漂移后仍然 5/5 通过）。改成 `client-bundle.mjs`（纯函数、无副作用）+ `build-client.mjs`（读写 + CLI）后，漂移才真的会红。这是本次最重要的实现细节。

**被否决的方案**：

- **拆成运行时 ES 模块 / 动态 import**：宿主 factory 的 `require` 解析不到本包其它文件；`require.async` 是异步分块，会让首屏配置页变成空白等待，且分块失败即设置页不可用。
- **拆成多个 `client.<name>.js` 分块按需加载**：配置页是首屏必需的，拆块只增加失败面，不减少首屏体积（首屏本来就要它）。
- **保留 `sync-config-css.mjs` 另加一个拼接脚本**：两个脚本都要读同一批分片、都要处理同样的漂移判定，属于「两个文件都能改同一件事」的歧义，合并成一个。

**验证**：

- 切分当次（基线 main = DEC-082）：39 个分片拼回与原文**逐字节一致**（317895 字节）。
- 构建往返：`node scripts/build-client.mjs` 后与拆分前 `client.js` 相比只差 1 行注释（指向新脚本），语义为零；一遍 `diff` 零差异。
- `test/client-build.test.js`（新增 5 项）：产物与分片同步、分片按前缀升序且以换行结尾、每片 ≤ 500 行、bundle 内嵌 CSS/控件与两份可编辑源逐字一致、分片里的可编辑源只留占位不留展开副本。
- **红→绿证据**：在 `01-header.js` 末尾追加一行 → 「产物与分片同步」失败；在 `client.config.css` 末尾追加一行 → 同步用例与内嵌用例**两条**同时失败；把 `associateConfigControl` 正文塞回占位区 → 「只留占位」失败；撤销后均恢复 5/5。
- `node --test --test-concurrency=1 test/`：**919 项 / 919 通过 / 0 失败**（基线 914 + 新增 5）。`node scripts/verify-wiring.mjs`：全部接线检查通过。
- **发布包不受影响**：`package.json` 的 `files` 增加 `!lib/client-src`，分片只是开发期源码，不进 npm 包。

**改动文件**：`lib/client-src/`（新增 39 个分片 + README）、`lib/client.js`（改为构建产物，内容仅 1 行注释变化）、`scripts/client-bundle.mjs`（新增，纯构建逻辑）、`scripts/build-client.mjs`（新增，CLI）、`scripts/split-client-once.mjs`（新增，一次性切分与逐字节校验）、`scripts/sync-config-css.mjs`（删除，职责并入）、`test/client-build.test.js`（新增）、`package.json`（`build:client`、`files` 排除 `lib/client-src`）、`docs/local-dev-link.md`（补构建流程）、`DECISIONS.md`。

## DEC-082 服务提供方 picker 改成 grid 线框按钮：选中反色、已配 Key 标小字（2026-11-25）

**背景**：配置页「服务提供方」原来是一个 `<select>` 下拉：要确认「现在用的是哪家」得点开、在长列表里找高亮项，更没法一眼看出哪些 provider 已经配过 key。用户要求把 picker 改成 grid 线框按钮，放在标题与说明之间，选中项用高亮底色 + 文字反色表示，已配置的 provider 在按钮右侧用小字标 `已配置Key`，方便查看和切换。

**决定**：

- **picker 从 `<select>` 改成一组 `button[aria-pressed]`**：每个 provider 一格（`options = catalog`，含 custom），grid 用 `repeat(auto-fit, minmax(88px, 1fr))` 自然换行。按钮放在 `de-cfg__text` 里、title 与 hint 之间；hint 随当前选择变化，正好在按钮下方解释刚选的那家。
- **选中态用 `aria-pressed` 表达、CSS 画高亮反色**：`.de-cfg__provider-grid button[aria-pressed="true"]` 用 `--de-accent` 做底色、`--dsw-alias-state-business-contrast`（回落 `--de-surface`）做文字色，边框同强调色。语义由 `aria-pressed` 承担，视觉由 CSS 承担，测试断言 `aria-pressed=true` 恰好一个且随点击切换。
- **「已配置Key」角标只读服务端下发的 `keyStatus`**：与「删除配置」行用同一份判断（明文不回传，凭据 / config.yml / 环境变量三个来源只有服务端算得准）。每个 provider 独立判断，角标是 button 内的 `<span class="de-cfg__provider-grid-key">`，选中时用更高 opacity 保证反色底上也读得清。
- **`configRow` 加可选第 6 参数 `beforeHint`**：渲染在 label 与 hint 之间；传入的控件同样走 `associateConfigControl`，让按钮自动挂上 `aria-labelledby` / `aria-describedby`（复用既有可访问性链路，不另写一份）。第 5 参数 `note` 语义与位置不变，老调用点逐字兼容。
- **交互与旧下拉一致**：点按钮 → `setProviderDraft` + `setProviderError("")` + `scheduleSave({providerDraft}, true)`；`busy !== ""` 时整体禁用；catalog 为空时降级为单个禁用按钮，不空白。`EN_CONFIG` 增加 `已配置Key → Key set`，英文界面不夹中文。

**为什么**：

- **grid 按钮把「有哪些、选了谁、谁配了 key」三件事压进一屏**：下拉只回答「当前选了谁」，另外两件要逐个点开才能看到，与「方便查看和切换」的目标直接冲突。
- **位置放在 title 与 desc 之间**：说明是当前的解释，必须紧跟在被解释的控件下面；放在右侧 control 区会让 10 个预设挤成一条窄栏，说明与控件分家。
- **角标以 `keyStatus` 为准**：输入框内容只是用户此刻的草稿，不代表已经落盘；用凭据文件里的状态判断才不会被「粘贴了但没失焦」骗到。
- **`aria-pressed` 而非自定义 class 表达选中**：既拿到无障碍语义，又能复用 `associateConfigControl` 对 `aria-pressed` 按钮的既有处理，不引入第二套键盘/读屏路径。

**被否决的方案**：

- **保留 `<select>`、只在旁边加「已配置」列表**：否决。查看与切换仍要两步，没解决用户要的「一眼看清」。
- **用前端 key 输入框内容或顶层 `view.keyConfigured` 判断角标**：否决。前者可能是未提交的草稿，后者只是「生效 provider」的状态，都不能回答「这家 provider 到底配没配 key」。

## DEC-081 模型级 capabilities 覆盖 provider 级：同一家不同模型可以有不同脾气（2026-11-25）

**背景**：用户给出 decisionmodels.io 的模型说明：s1-fast 是快速文本模型，s1-pro 处理较难判断且每次最多收三道题，s1-vision 接受图片。此前 DEC-079 的 `maxQuestions` 写在 provider 层（decisionmodels 填 1，取默认模型 s1-fast 的保守值），DEC-078 的 `capabilities` 也只写在 provider 层。这与事实冲突：上限与能力都是**模型**属性——把 1 套到 s1-pro 上会让它被无谓拆成四发，把 `thinkMode:false` 写死在 provider 层则挡住「某款模型重开该字段」的可能。用户要求：把 capabilities 加进 `models` 数组每个对象的配置里，模型的配置 override provider 的配置。

**决定**：

- **`providers.json` 的 `models` 数组每项从「字符串」扩展为「字符串或 `{ id, capabilities }` 对象」**：字符串写法原样兼容（归一成空能力对象），对象写法给该模型声明自己的 `capabilities`。`preset.models` / `knownModels` / `catalog.models` 仍是 id 清单，既有消费者逐字不变；新增 `preset.modelCapabilities`（模型名 → 自己的能力表）承载对象里的声明。
- **新增 `effectiveCapabilities(preset, modelId)`（数据层纯函数）**：provider 表打底、模型表逐键覆盖（未知键同样覆盖、原样透传）、协议事实兜底（`thinkMode` 只有 systemone 协议才可能 true）。合并产生新对象，绝不写回 preset 自己的表，因此按不同模型反复合并不互相污染。
- **`resolveProvider` 按生效模型解析**：custom / preset 两个分支的 `capabilities`、`supportsThinkMode`、`maxQuestions` 都改读 `effectiveCapabilities(preset, model)`。`maxQuestions` 优先取模型能力里的值，没声明时回落 provider 级 `maxQuestions`（老 JSON 不写模型能力也照常工作）。server 下发分支不变（下发值不声明能力）。
- **传输层读生效值**：`buildRequestBody` 的 `think_mode` 判断从 `preset.supportsThinkMode === false` 改为 `provider.supportsThinkMode === false`——后者是 resolveProvider 合并后的结果，模型重开字段时请求体里才真的会出现它。
- **`providerCatalog()` 下发 `modelCapabilities`（每个模型合并后的表）**：provider 级 `capabilities` 保持「默认模型视角」给老界面，行为逐字不变；新界面按当前选中的模型改读 `modelCapabilities[modelValue]`。
- **界面按选中模型取能力**：`capabilityOf(key)` 优先读 `activeProvider.modelCapabilities[modelValue]`，没有该表或该模型时回落 provider 级表，再没有才按 true。于是同一 provider 换模型时「思考模式」下拉的可用状态跟着变。
- **`decisionmodels` 预设改造**：四个模型改成对象写法，`s1-fast` 声明 `maxQuestions: 1`，`s1-pro` / `s1-vision` / `reax-1` 声明 `maxQuestions: 3`，`s1-vision` 另声明 `vision: true`（未知能力键，验证透传）。provider 级 `capabilities: { thinkMode: false }` 保留，作为所有模型的共同默认值。

**为什么**：

- **能力必须跟着模型走**。DEC-079 已经确认上限是模型属性，但当时把它压在 provider 层是权宜之计（默认模型 s1-fast 的保守值）。现在用户明确要求模型级覆盖，保守值继续套在所有模型上就成了谎报：s1-pro 白拆四发，既多花请求又多等延迟。
- **模型只覆盖自己声明的键**。逐键合并而不是整表替换，是因为 `thinkMode:false` 这类「全模型共同事实」写在 provider 层一次就够；模型只说「我和别人不一样的那几项」。这也让未知能力键天然可扩展——数据层不认识就不吞。
- **协议事实仍优先**。非 systemone 协议的请求体里根本没有 `think_mode`，即使模型声明 `thinkMode:true` 也不能让能力表说谎（DEC-078 的同一条约束）。
- **三层都读同一张合并表**。界面与传输层若各实现一遍合并规则，就会回到「界面说支持、请求体里没有」的静默失效（docs/lessons/provider-capabilities.md 的教训）。把合并收在数据层一个函数里，两侧只消费结果。
- **字符串写法必须兼容**。老 JSON、外部脚本、`test/provider-json-catalog.test.js` 都按字符串数组读写 `models`；改成只收对象会让升级变成一次破坏性变更。

**被否决的方案**：

- **只把 `maxQuestions` 挪到模型上，其它能力仍在 provider 层**：否决。用户要求的是整个 capabilities 都能被模型覆盖；只挪一个字段等于把「模型级能力」做成特例，下次加能力还要再改一遍。
- **模型整表替换 provider 表**：否决。那样每款模型都要重复声明所有共同能力，漏一个就丢一个（DEC-078 已经吃过「界面一份、传输层一份」的亏）。
- **在界面里按模型 id 判断能力**：否决。那是把服务商的脾气抄进前端，新增一家就要改前端，漏改就是静默失效。
- **让模型声明盖过协议事实**：否决。请求体形状由协议决定，声明盖不过事实，否则能力表可以说谎。

**验证**：

- `test/model-capabilities.test.js`（新增，7 项）：对象/字符串两种写法归一、模型覆盖 provider（含未知键、provider 表不被改脏）、协议优先、decisionmodels 各模型能力、传输层读生效表、catalog 按模型下发合并表。
- `test/question-batching-route.test.js`（+1 项）：真实 `StartluxClient` + 桩 fetch，四问授权集在 s1-pro（上限 3）下拆成**两发**（s1-fast 是四发），答案合并后仍能解析出裁决。
- `test/client-ui.test.js`（+3 项）：选中模型声明 `thinkMode:true` 时下拉可用、换到不支持的模型即禁用、老服务端不下发 `modelCapabilities` 时回落 provider 级表。
- `test/providers.test.js`（修订 1 项）：JSON 里的 models 可能是对象，比对时先取 id 再与归一的 `preset.models` 比对。
- 红→绿证据：实现前新增的 `test/model-capabilities.test.js` 因缺少 `effectiveCapabilities` 导出而整文件加载失败；数据层实现后 4/7 通过、3 项仍红在 resolve/catalog/请求体；三层接线完成后 7/7 通过。
- `node --test test/`：**910 项 / 910 通过 / 0 失败**（基线 899 + 新增 11）。`node scripts/verify-wiring.mjs`：全部接线检查通过。

**改动文件**：`lib/providers.json`（decisionmodels 模型改成对象写法 + 各模型能力）、`lib/provider-presets.js`（`modelDefsOf` + `effectiveCapabilities` + `modelCapabilities`）、`lib/providers.js`（三个 resolve 分支按模型合并、catalog 下发 `modelCapabilities`）、`lib/wire-protocol.js`（读生效 `supportsThinkMode`）、`lib/client.js`（`capabilityOf` 按选中模型取值）、`test/model-capabilities.test.js`（新增）、`test/question-batching-route.test.js`、`test/client-ui.test.js`、`test/providers.test.js`、`README.md`、`README.zh.md`、`config.example.yml`、`DECISIONS.md`。

## DEC-080 配置页「删除配置」按钮：只删该 provider 的 API Key，两处存储按当前位置清（2026-11-25）

**背景**：用户多处配置过 key 后，没有界面入口把某一家已经配好的 key 撤销——只能去 `~/.dsh/.credentials.yaml` 手删 refs 项，或手改 `config.yml`，而 key 存在哪一处还取决于 `keyStorage`，用户根本不知道该改哪个文件。用户明确要求：在配置页「连接方式」分组、连接方式下方显示一个删除配置按钮，删除该配置；并在确认范围时选择「只删除 API Key」（模型 / 地址 / 变量名等其它设置保留）。

**决定**：

- **服务端新增 `DELETE /api/decision-engine/config/key`**：请求体 `{ provider }`，校验 provider 必须是预设之一，否则 400 且不碰任何凭据。按当前 `cfg.keyStorage` 决定删哪里：`credentials` → `writeCredentialToDsh(refName, "")` 清凭据文件 refs 项；`config` → `persistConfig({ [keyField]: "" })` 把 config.yml 里该 provider 的显式 key 字段清空。返回与 `/status` 相同的完整状态（`keyStatus` 随之刷新），前端一次对齐草稿与服务端状态。
- **只删当前生效位置的那一把**：`keyStorage=config` 时不顺手删凭据文件里同名的 ref（沿用 persistKeys 的既有约定——换回 credentials 模式时旧值还能用）；`credentials` 模式下也不去清 config.yml 里的明文。删除范围只针对 key，不动 provider / 模型 / base URL / 密钥变量名。
- **config.yml 里按键保留空行**（`systemoneApiKey:` 无值），不把整行删掉：`applyConfigUpdates` 的既有语义是「保留注释与顺序」，空值解析出来就是未配置；明文 key 字节不残留。
- **界面：已配置 key 时才显示**（用服务端下发的 `keyStatus[id].configured`，明文不回传、来源服务端最清楚），放在 API Key 行正下方，属于「连接方式」分组。文案说明「删除当前 provider 的 API Key（保留模型、地址等其它设置）」，避免误以为整份配置被清空。
- **先 `confirm()` 再发请求**：密钥正在被使用时误删会让守卫全部降级放行（fail-open），而界面上只少一把 key——是最难自查的故障形态。取消不发请求；确认后发 DELETE 并带当前 provider id，成功后清空该 provider 的 key 输入草稿（防止残留的明文在下次保存时被写回），删除结果走同一条 `msg` 诊断行展示。
- **中英文案进 client.js 的 EN_CONFIG / T_CONFIG 词表**：沿用本插件的 i18n 覆盖测试，不新增硬编码中文。

**为什么**：

- **删除与保存走不同的路由**：保存走 PUT `/config`（防抖、合并、按 provider 分派字段、可能两处写入、失败整体回滚）；删除是一次明确、离散、只针对一把 key 的动作。塞进 `/config` 的空串 patch 会复用那套复杂语义，且按钮「删的是哪一把」无法表达清楚。
- **凭据先写、配置后写**：与 PUT `/config` 同一条失败原则——凭据写失败整体报错，不让界面假装成功；配置写失败也如实返回错误，但删除本身已经落盘，不能伪造「没删成」。
- **按钮条件用服务端状态而不是输入框**：key 可能来自凭据文件 / 环境变量 / 服务端下发，输入框里什么都没有；用输入框判断会让「已配置」的 provider 永远看不到删除入口。

**被否决的方案**：

- **删除该 provider 的全部配置**（provider / 模型 / 地址 / 变量名一起清）：用户明确选了「只删除 API Key」；整份清空代价大且不可逆。
- **两处存储一起清**：否决。与 persistKeys 的既有约定（切换 keyStorage 不清另一处）冲突，还会把用户刻意保留的旧值删掉。
- **把删除按钮放在页脚或独立分组**：否决。它操作的是 API Key，必须与 API Key 行同组、紧邻，否则与它删的对象脱节。
- **把空值写成删除整行**：否决。破坏 `applyConfigUpdates` 的注释/顺序保持语义；空值本就等价未配置。

**验证**：

- `test/delete-key-route.test.js`（新增，7 项）：凭据模式删除（其它 provider 的 key 与 records 段保留）、config 模式删除（明文消失、空行保留、模型/开关不动）、删除不存在的 key 是空操作、未知 provider 被拒且不碰凭据、删除后再次 GET /status 仍是未配置、config 模式不动凭据里的旧 ref、凭据文件不存在时安全返回。
- `test/client-ui.test.js`（+3 项）：已配置时连接方式分组出现 `data-field=deleteKey` 行与按钮、未配置时不出现、点按钮先确认（取消不发请求）且确认后发一次 `DELETE /config/key` 并带当前 provider id。
- 红→绿证据：实现前 `delete-key-route.test.js` 7/7 失败在「应注册 DELETE 路由」、两条 UI 用例失败在「应有删除配置行」；实现后分别 7/7、3/3 通过。
- `node --test --test-concurrency=1 test/`：**899 项 / 899 通过 / 0 失败**（基线 889 + 新增 10）。`node scripts/verify-wiring.mjs`：全部接线检查通过。

**改动文件**：`lib/index.js`（新增 DELETE `/config/key` 路由）、`lib/client.js`（`deleteKey()` + 连接方式分组的删除行 + 中英文案）、`test/delete-key-route.test.js`（新增）、`test/client-ui.test.js`、`DECISIONS.md`。

## DEC-079 按「单次请求的题目上限」拆题：decisionmodels 的 s1-fast 只收 1 道（2026-11-25）

**背景**：用户报「openai、decisionmodels.io 两者请求都失败了，fallback to free model」。实测两家的失败**完全不同**：

- **OpenAI**：`HTTP 429 insufficient_quota / credit_balance_exhausted`——账号余额为 0，与插件无关。
- **decisionmodels**：`HTTP 400 too_many_questions`，`GET /v1/models` 写着 `s1-fast` 的 `max_questions: 1`，而本插件的决策点动辄一次问 2–4 道（授权点 4 道、turnStop 4 道、route/delegate 各 3 道）。于是**每一次**决策都被整笔拒掉后静默降级：面板显示「已连接、模型正确」，守卫一次都没生效过。八个决策点里只有 `skillPick`（1 道题）能过。

上限是**模型**属性而不是服务属性：同一家的 `s1-pro` / `reax-1` 是 3、`s1-llm-auto-router` 是 7。

**决定**：

- **新增 `lib/question-batching.js`（纯函数 + 一个记忆表）**：`chunkQuestions` 按上限切份（顺序不变、不超上限时原样一份）、`mergeAnswers` 合并、`isTooManyQuestions` 认拒绝信号、`QuestionLimitMemory` 按「provider × baseUrl × model」记学到的上限（只往小改）。
- **`providers.json` 新增 `maxQuestions` 字段**（0 / 缺省 = 不限制），decisionmodels 预设填 `1`（默认模型 s1-fast 的保守值）。服务端下发分支固定 0——下发值不声明上限，行为与改动前逐字一致。
- **`index.js` 的 `#attempt` 拆成两层**：原实现改名 `#attemptOnce`（单次请求，题目已切好），新的 `#attempt` 负责「算上限 → 切份 → 串行发 → 合并答案」。**不超上限时逐字走原路径**（一次请求），绝大多数 provider 不多出任何请求或延迟。
- **没声明上限的服务自愈**：单发被 `too_many_questions` 拒时，学成 1 并拆开重发一次。这不是重试策略——它换的是**请求形状**，不是把同一份请求再发一遍。
- **任何一份失败即整体失败**：只拿半份答案就裁决，等于让决策点的 `parse()` 对着缺字段的对象判断（返回 undefined），看起来像降级、实际是「一部分题目根本没问」。

**为什么**：

- **声明 + 学习，两条都要**。只有声明：用户填了没预设的服务（自建 vLLM、中转）仍会静默失效。只有学习：每次决策都要先被 400 拒一次再拆开重发，多一次注定失败的往返，遥测里持续出现 `http-400`，看起来像服务坏了。
- **上限必须跟着模型走**。按 baseUrl 记会把 s1-fast 的 1 套到 s1-pro 上（拆多了，只是多几次请求），反过来把 3 套到 s1-fast 上就是再次静默失效。
- **串行而不并发**：这些题目属于同一次决策，并发会把单次决策放大成 N 倍瞬时并发，而限流（429）恰好是本插件最不该自己制造的东西。
- **token 与延迟按整次决策累加**：拆成三发时用户等的是三发之和，遥测记的也该是这一次决策的真实消耗。有一发没报 usage 就不假装知道总数（保持 undefined，与单发语义一致）。

**被否决的方案**：

- **遇到 400 就自动换模型**（s1-fast → s1-pro）：否决。那等于替用户改配置（DEC-037/062 同一条约束），而且 s1-pro 贵 3 倍（$0.097 vs $0.032 / 百万 token）。
- **把 decisionmodels 预设的默认模型改成 s1-pro**（上限 3）：否决。仍不够（授权点与 turnStop 各 4 道），且贵 3 倍；拆题才是通用解。
- **按 baseUrl 记上限**：否决。上限是模型属性，见上。
- **并发发各份题目**：否决。理由见上（自造限流）。
- **学到的上限可以被更宽松的值覆盖**：否决。学到的值来自一次真实拒绝，比猜测可信；拆分不足会静默失效，拆分过多只是多几次请求。

**顺带修掉的第二个缺陷**：`scripts/verify-endpoint.mjs` 自己拼 `{ state, questions, think_mode }` 并自己读 `body.answers`，**绕过了线协议层**。后果是它对 OpenAI 报「HTTP 400 Missing required parameter: 'model'」——而插件运行时其实是 429 余额不足，两个完全不同的结论；对 decisionmodels 则把「只收一道题」误报成端点不可用。现在改为走 `buildHeaders` / `buildRequestBody` / `readAnswers` + 同一套 `chunkQuestions`。验收脚本必须和插件同一条路径，否则它说的不是插件的事。

**验证**：

- `test/question-batching.test.js`（新增，9 项）：上限归一、切份（顺序 / 每份只含自己的题 / 不超上限时原样一份）、畸形输入不抛、合并、拒绝信号识别（不误判普通 400）、记忆表（只往小改 / 按模型分开 / 畸形 provider 不抛）、`runChunks`（串行保序 / 一份失败即停 / 空输入不抛）。
- `test/question-batching-route.test.js`（新增，4 项）：真实 `StartluxClient` + 桩 fetch 走 `classify()`。四问授权集在 `maxQuestions: 1` 下拆成 4 次请求、每次只带自己那道题、答案合并后 `extractGuardAnswers` 真的解析出裁决；未声明上限时仍是一次请求发完；某一份失败即整体 `http-400` 且不返回半份答案；未声明上限的服务回 `too_many_questions` 时学成 1 并重发（第一次 5 发、第二次直接 4 发）。
- `node --test test/`：**877 项 / 877 通过 / 0 失败**（原 864 + 新增 13）。
- `node scripts/verify-wiring.mjs`：全部接线检查通过。
- **真实端点验收**（`node scripts/verify-endpoint.mjs`）：decisionmodels **8/8 个决策点通过**（改动前 0/8）；OpenAI 仍为 0/8，但原因已明确是 `429 credit_balance_exhausted`（账号余额为 0，不是形状问题——同一份请求在 429 之前已通过参数校验）。

**改动文件**：`lib/question-batching.js`（新增）、`lib/index.js`（`#attempt` 拆两层 + `#sendChunks`）、`lib/providers.js`（provider 上暴露 `maxQuestions`）、`lib/provider-presets.js`（解析 `maxQuestions`）、`lib/providers.json`（decisionmodels 填 1）、`scripts/verify-endpoint.mjs`（走线协议 + 分批）、`test/question-batching.test.js`（新增）、`test/question-batching-route.test.js`（新增）、`docs/lessons/max-questions-per-request.md`（新增）、`DECISIONS.md`。

## DEC-078 配置项按 provider 能力表个性化显示：能力写进 JSON，UI 与传输层共用一张表（2026-11-25）

**背景**：用户提出「不同 provider/model 对请求参数有不同要求，能不能在 `lib/providers.json` 里给他们定好参数，然后 UI 配置层根据参数决定个性化显示配置项」。这不是假设——`decisionmodels.io` 实测对 `think_mode` 回 400 `{"loc":["think_mode"],"msg":"Extra inputs are not permitted"}`，而 `google-decisions` / `openai-decisions` 的请求体里根本没有这个字段（它们用 `input` / `questions`）。此前的第一个补丁（`19e1556`）只在**传输层**跳过了该字段，UI 上「思考模式」下拉仍然无条件显示、可选、可存——用户选了 `always` 什么也不会发生，正是本插件反复强调的「配了没反应」。

**决定**：

- **能力写进 `lib/providers.json` 的 `capabilities` 表**：`{ "thinkMode": false }` 表示该端点不接受 `think_mode`。表是**开放**的——数据层不认识的新键原样下发，因此以后加一种能力只需要改 JSON，前端与传输层都不用动。
- **协议事实优先于 JSON**：只有 `systemone` 线协议有 `think_mode` 字段，另两种协议恒为 `false`——即使在 JSON 里写 `thinkMode: true` 也不能改变。否则能力表就成了谎报（请求体里根本没有该字段）。
- **`supportsThinkMode` 保留为 `capabilities.thinkMode` 的别名**（顶层老写法仍被接受）：`19e1556` 已经提交的顶层字段、传输层的读取点、既有测试都还在用它，直接删会造出一次无声的行为变化。
- **UI 读 `capabilities`，不认专用字段**：`capabilityOf(key)` 统一取值，`providerCatalog()` 把整张表下发。界面按 `capabilities.thinkMode` 决定「思考模式」下拉**禁用 + 说明原因**（不是隐藏——隐藏会让人以为设置丢了，也无法解释「为什么我选的 always 没反应」）。
- **拿不到能力表时按「支持」处理**：老服务端不下发这一项，行为与改前逐字一致。

**为什么**：

- **能力必须与请求构造同源**。分成「UI 一份、传输层一份」就会出现「界面说支持、实际发不出去」——那正是这次要消灭的故障。`test/protocols.test.js` 里专门有一条把两者钉在一起：声明 `supportsThinkMode: true` 的 provider，请求体里必须真的能看到 `think_mode`。
- **为什么用一张开放表而不是每项一个布尔**：每加一个参数就加一个专用字段，意味着每加一个参数都要改前端；而界面读的是同一套键，新能力天然被支持。
- **为什么禁用而不是隐藏**：这个插件里已经出现过太多次「静默失效」。隐藏控件让用户无从判断「是我不支持，还是它丢了」；禁用 + 一行说明把答案直接写在界面上。

**被否决的方案**：

- **在 `client.js` 里按 provider id 或协议名写 if/else**：否决。那是把服务商的脾气抄进前端，新增一家就要改前端，漏改就是又一次静默失效（DEC-074 已经为字段名否决过同一类做法）。
- **不支持时直接隐藏「思考模式」整行**：否决。用户看不到这一项，会以为设置丢了或插件坏了；而且「这个端点没有该字段」这条信息本身就值得显示。
- **删掉 `supportsThinkMode`、只留 `capabilities`**：否决。`19e1556` 已提交，传输层与测试都在读它；保留为别名是零风险的向后兼容，删它只为「好看」。
- **让 JSON 里的 `thinkMode: true` 覆盖协议推断**：否决。请求体是协议决定的，声明盖不过事实；允许覆盖只会让能力表可以说谎。

**验证**：

- `test/protocols.test.js`（+4 项）：`capabilities` 与 `supportsThinkMode` 一致；`providerCatalog()` 下发 `capabilities`；未知能力键原样下发；非 systemone 协议即使写 `true` 也按不支持；以及既有的一条「声明支持就必须真的发得出 `think_mode`」。
- `test/client-ui.test.js`（+5 项）：不支持的 provider 上「思考模式」行仍在但下拉 `disabled`；说明文案点明端点没有该字段；支持的 provider 行为不变；切换 provider 时能力跟着变；**界面读的是能力表而不是专用字段**（把 `capabilities.thinkMode` 改成 `false` 即禁用）。
- **变异验证**：把 UI 的 `capabilityOf("thinkMode")` 写死成 `true` → 4 条 UI 用例转红；把传输层的 `supportsThinkMode` 判断删掉 → 2 条协议用例转红。两侧都承重。
- `node --test --test-concurrency=1 test/`：**876 项 / 876 通过 / 0 失败**。`node scripts/verify-wiring.mjs`：全部接线检查通过。

**附记（并行测试的既有 flake，未在本次修复）**：并行跑 `node --test test/` 时 `test/backup-model-route.test.js` 的「primary-is-free」偶发失败（3 次里 1 次）；串行与单文件跑均稳定通过，`main` 基线连跑 4 次也全绿。判断是多文件并行时 `DSH_HOME` 环境变量互相覆盖导致，属于既有测试隔离问题，与本次改动无关；串行即绿。

**改动文件**：`lib/provider-presets.js`（新增 `capabilitiesOf()`，`capabilities` 归一 + `supportsThinkMode` 别名）、`lib/providers.js`（`resolveProvider` 三个分支与 `providerCatalog()` 下发 `capabilities`）、`lib/client.js`（`capabilityOf()` + 「思考模式」行按能力禁用与说明 + 英文文案）、`lib/providers.json`（`decisionmodels` 改用 `capabilities: { thinkMode: false }`）、`test/protocols.test.js`、`test/client-ui.test.js`、`README.md`、`README.zh.md`、`config.example.yml`、`DECISIONS.md`。

## DEC-077 新增 OpenAI Decisions API 预设，并把线协议拆成独立模块（2026-11-25）

**背景**：用户要求把 OpenAI 的 Decisions API（https://developers.openai.com/api/docs/guides/decisions）接成内置预设。它和现有的 System One 系端点**三样都不同**：请求体（`input` 而不是 `state`，`questions` 是带 `name` 的数组而不是对象）、题型名（`noul` 对应 `predicate`）、答案形状（`answers` 是数组，靠 `name` 认领，而不是按 id 索引的对象）。上一个提交（041a2c9，Google AI Studio）已经在 `providers.js` 里加了 `protocol` 字段与 `buildHeaders` / `buildRequestBody` 的分支，但当时没有答案归一这一半。

**决定**：

- **`lib/providers.json` 新增一条 `openai-decisions`**：`baseUrl: https://api.openai.com/v1`、`endpointStyle: decisions`、`protocol: openai-decisions`、`apiKeyEnv: OPENAI_API_KEY`、`requiresModel: true`、`defaultModel: gpt-6-luna`、`models: ["gpt-6-luna"]`。插在 `custom` 之前（`custom` 必须收尾）。三个配置格（`openaiDecisionsApiKey` / `openaiDecisionsModel` / `openaiDecisionsApiKeyEnv`）由预设表自动生成，`index.js` 的 schema / 保存白名单 / `persistKeys` / `rawModels` 一处都不用改——这是 DEC-074 那条抽象的直接收益。
- **线协议拆成 `lib/wire-protocol.js`（251 行）+ `lib/protocols/openai-decisions.js`（192 行）**。`providers.js` 从 927 行降到 767 行，仍超 500 行预算，但本次只搬不重构（拆它是另一件事）。`providers.js` 把 `buildHeaders` / `buildRequestBody` / `readAnswers` / `normalizeThinkMode` / `THINK_MODES` / `DEFAULT_THINK_MODE` 原样再导出，对外 API 不变。
- **答案归一放在传输层**：新增 `readAnswers(provider, body)`，`classify()` 用它取代原来的 `body.answers`。OpenAI 的数组在这里转成内部按 id 索引的对象；`predicate → noul`、`choice`/`score` 的 `probabilities` 数组转成按值索引的对象（`tolerance.js` 的连续严重度靠 `probabilities.high` / `.medium`）。**`refusal` 原样保留**，让各决策点的 `parse()` 判为形状不符 → 降级放行。
- **未知协议回落 `systemone`**，不抛错：`protocol` 是后加字段，老配置、老下发值里都没有；抛错会把「字段写错」放大成整个插件不可用。

**为什么**：

- **答案归一必须和请求构造放在同一层**：协议差异是**成对**出现的（请求换了形状，答案一定也换了）。只做请求那一半，结果是 HTTP 200 + 每次 `answer-shape-mismatch` 降级——面板显示「已连接、模型正确」，守卫却静默不工作。这是本插件历史上反复出现的故障模式（见 `docs/lessons/endpoint-path-vs-model.md`、`model-field-required-by-provider.md`）。
- **为什么不让九个决策点各自处理协议**：漏一个就是那个点静默失效，而决策点是逐个加出来的，后来加的人不会记得再写一遍。放传输层则天然覆盖将来新增的点。
- **为什么 `refusal` 不翻译**：把「模型拒绝判断」映射成 `noul: 0`（= 条件不成立 = 不危险）等于让拒绝变成放行。形状不符即降级，是本插件既有的 fail-open 原则。
- **为什么 `requiresModel: true`**：官方只支持 `gpt-6-luna`，且省略 `model` 会被拒。留空必须回落预设默认，否则「只填一个 API key 就能用」这条承诺落空，守卫还会静默失效。
- **为什么单开 `lib/protocols/` 目录**：OpenAI 这一支是「整套形状都不同」（约 180 行：题型映射 + 答案归一 + 概率归一），不是几行分支。留在 `wire-protocol.js` 会让三种协议挤在一起，且该文件会超预算。

**被否决的方案**：

- **把 OpenAI 当成 `custom` 让用户自己填**：否决。`custom` 只能发 System One 线协议，填了官方地址只会 400/404；用户要的是「选中就能用」的预设。
- **在 `providers.js` 里直接加分支、不拆文件**：否决。`providers.js` 改动前已 927 行，超「单文件 500 行」预算；再塞 200 行只会更难定位。
- **让 `readAnswers` 也处理 `google-decisions` 的答案**：否决。Google 的答案本来就是按 id 索引的对象，与 System One 同形；给它加分支等于凭空造一个不存在的差异。
- **把 `refusal` 当作 `noul: 0.5`（不确定）**：否决。0.5 会让阈值判断落在中间，既不是明确的放行也不是明确的拦截，比直接降级更难解释；而「形状不认识 → 降级」已有明确语义。

**验证**：

- `test/protocols.test.js`（新增，12 项）：预设本身（端点 / key 变量名 / 字段名 / 默认模型 / 协议名）、Bearer 鉴权且不带 `x-goog-api-key`、请求体（`input_json` + `questions` 数组 + `name` + `choices` / `levels`）、答案归一（三种题型各自能被 `readNoul` / `readChoice` / `readScore` 解析）、`refusal` 保留、畸形输入不抛、其它协议答案原样透传、未知协议回落 systemone。
- `test/openai-protocol-route.test.js`（新增，4 项）：真实 `StartluxClient` + 桩 fetch 走 `classify()`。**关键一条**用真实的 `extractGuardAnswers` 解析真实回包——只断言请求体不够，请求对、答案没接上正是上面那个故障。变异验证：把 `readAnswers(provider, body)` 换回 `body.answers`，该用例立刻转红。
- 既有回归：`test/providers.test.js`（provider 清单 / key 字段 / 模型字段三处枚举补 `openai-decisions`）、`scripts/verify-wiring.mjs`（「预设齐备」改 10 家 + 新增「custom 收尾」检查）。
- `node --test test/`：**862 项 / 862 通过 / 0 失败**。`node scripts/verify-wiring.mjs`：全部接线检查通过（含自动生成的三格 `openaiDecisions*`）。

**改动文件**：`lib/wire-protocol.js`（新增）、`lib/protocols/openai-decisions.js`（新增）、`lib/providers.js`（协议实现搬走，改为再导出）、`lib/providers.json`（新增预设）、`lib/index.js`（`classify()` 改用 `readAnswers`）、`test/protocols.test.js`（新增）、`test/openai-protocol-route.test.js`（新增）、`test/providers.test.js`、`scripts/verify-wiring.mjs`、`config.example.yml`、`README.md`、`README.zh.md`、`docs/lessons/openai-decisions-wire-format.md`（新增）、`DECISIONS.md`。

## DEC-076 状态信息与诊断结果跟着「测试端点」进「连接方式」分组，页脚只剩保存状态（2026-11-25）

**背景**：DEC-051 把配置页拆成四组可折叠分组时，「测试端点」按钮被移进了「连接方式」组的最后一项，但它的**结果**——紧凑状态信息（提供方 / 端点 / 模型 / 超时 / 请求次数 / 密钥来源）与 `msg` 诊断结果（`端点连通 ✅ ...` 或失败原因）——仍留在页脚。于是出现「按钮在组里、结果显示在页面最底部」的割裂：用户配完地址点测试，得跨半个页面去对照；更糟的是**「连接方式」一旦收起，刚测出的结果就完全看不见了**，而这一组恰恰是用户配完就会折起来的那一组。用户明确要求：整个测试结果那一段都要跟着挪过去。

**决定**：

- 把 `footerItems` 里的 `meta`（4h）与 `msg` 两个节点整体搬进 `connectionItems` 末尾，成为 2f / 2g，紧跟在 2e「测试端点」按钮之后。
- 页脚 `footerItems` **只保留**自动保存状态行（4g：进行中 / 已存 / 失败原因 + 重试）。页脚从此只回答一件事：「刚才那一下存没存」。
- 搬动是**逐字移动**，不重写内容：文案、`S.meta` 样式、`activeKeyStatus` 的取值理由（必须取当前 provider 自己那一条、显示真实命中的 `sourceLabel`）原样保留，注释跟着一起搬。

**为什么**：

- **「测试端点」和它的结果是一个问题的两面**：状态信息是「现在连的是什么」，诊断结果是「刚才那一下通不通」。拆到两个容器里，用户就要自己把两段对上。
- **折叠是主要风险**：`sectionBlock` 折叠时正文只是 `hidden`、仍在树里，但**视觉上不可见**。结果留在页脚时，收起「连接方式」后按钮和结果分处两个可见性状态，用户会以为「点了没反应」。
- **页脚不该承担两件事**：它常驻、不进任何分组，是因为「存没存」与页面展开状态无关；而「连的这家通不通」恰恰与「连接方式」这一组强相关，留在页脚反而破坏了分组的语义边界。

**被否决的方案**：

- **只把 `msg` 搬过去、状态信息留页脚**：否决。用户要挪的是「整个这个部分」；且状态信息（生效端点、密钥来源）正是判断诊断结果的前提，拆开会让「provider: 书生·端砚 POST ... HTTP 200」这段结果缺少上下文。
- **两处都保留（页脚继续显示、组里再显示一份）**：否决。同一段文字出现两次，改一处忘另一处就是漂移；且页脚那份在折叠后仍然可见，会让人以为结果没跟着走。
- **把整个页脚塞进「连接方式」组**：否决。保存状态行必须常驻——用户在任何一组改动都要能立刻看到「已保存 / 未保存 + 重试」，跟着一组折叠掉就丢了这个反馈。

**验证**：

- `test/client-ui.test.js`「测试端点、状态信息与诊断结果都在连接方式分组，页脚只保留保存状态（DEC-051）」：先把 `msg` 槽（useState 序号 3）注入一份成功诊断结果，断言 ① 连接方式组的最后一项 `data-field` 仍是 `testEndpoint`；② 该组正文含「超时」「密钥来源」「端点连通 ✅」；③ 页脚仍含「改动即保存」，且**不含**「测试端点」「超时」「端点连通 ✅」。改动前该用例失败在「连接方式分组应有状态信息」（红），实现后转绿。
- `node --test test/`：**846 项 / 846 通过 / 0 失败**。`node scripts/verify-wiring.mjs`：全部接线检查通过。

**改动文件**：`lib/client.js`（`connectionItems` 新增 2f/2g，`footerItems` 删除 4h 与 `msg`，页脚注释改写）、`test/client-ui.test.js`（`SLOTS.msg` + 用例改写）、`DECISIONS.md`。

## DEC-075 新增「免费模型兜底」（backup model）：主模型 4xx/5xx 时自动改用免费模型（2026-11-24）

**背景**：用户要求「当指定的 model 出现错误，不管是 429 insufficient balance 还是其他 4xx/5xx 时，如果本插件指定的免费模型可达，则本次调用自动使用免费模型。这个功能是可选项，默认关闭。当然这就要求本插件需要提前自动下载免费模型配置。」

现状的痛点很具体：用户填了自己的决策服务后，一旦额度用光（429/402）或 key 失效（401/403），守卫就整段 fail-open 降级——「没拦人」与「没工作」在界面上长得一模一样。而插件本来就有免费通道（DEC-030/037/062 的服务端下发），只是过去只能二选一：要么当主模型（`serverProvider` 开着），要么完全不用。

**决定**：

- **默认关闭的 `backupModel`**。打开后：主模型返回任何非 2xx（4xx 全族 + 5xx 全族，含 429/402/401/403）或 200 但响应体不可用（`invalid-json` / `invalid-response` / `missing-answers`）时，**本次调用**换免费通道再问一遍；免费配置不可达则行为与今日逐字一致。
- **复用现有下发通道，不新增第二个服务商**。兜底目标就是 `ServerConfigSource`（`SERVER_CONFIG_ENDPOINT`）那份配置，因此地址/模型/key 的校验、TTL、并发去重、失败重试下限、`keyHint` 末位脱敏全部继承，DEC-030 的三条红线（不落盘 / 绝不抛错 / 绝不外泄 key）自动适用。
- **判断层单独成模块** `lib/backup-model.js`（零依赖、零 I/O 纯函数）：`shouldFallback()` 定「哪些失败值得换人」，`backupPlanOf()` 定「此刻可不可用、为什么不可用」（`off` / `primary-is-free` / `no-config` / `expired`）。与 `endpoint-fallback.js` / `resilience.js` 同一分层，可裸 Node 单测。
- **超时与网络错误刻意不触发**。这两类已有专门的冷启动重试（resilience.js 的实测依据：首发被超时掐断时服务端已被焐热，第二发 1–2 秒必中）。再叠一次兜底会把单次决策的最坏等待从 2×timeout 抬到 3×timeout，而换一家服务商并不解决本机链路问题。`caller-aborted`（调用方已取消）与 `cooldown`（本地保护机制）同理排除。
- **与 `serverProvider` 互斥**。后者开着时免费模型**就是**主模型，再兜底等于拿同一份配置重问一遍。运行期报 `primary-is-free`，界面明说，但**不自动替用户关掉任何开关**（与 DEC-062 同一条约束）。
- **冷却语义改为「跳过主模型，直接走兜底」**。原来冷却期内一律 `degrade("cooldown")`；现在若兜底可用，冷却期间不发主模型请求、直接用它，每 `cooldownProbeMs` 仍放行一次主模型试探（半开冷却不变，试探成功即彻底解除）。否则「服务抖了一下」会让最有用的能力在最需要的时刻失效。
- **兜底成功不解除主模型的冷却**。`noteSuccess()` 会同时把 `cooldownUntil`/`cooldownStreak` 归零；免费模型答上来只证明**另一套账号**可用，对主模型是否恢复一无所知。若在这里清冷却，下一轮就会立刻再打一次已知故障的主模型——正是冷却要避免的白烧。主模型的冷却只由它自己的一次成功试探来解除（实测：第一版漏了这条，冷却期内的第二次调用又打了一次主模型，被新用例逮到）。
- **归因分得清**：`provider` 记既有常量 `server`，另加 `backup: true`；遥测、统计（`buildRecord`/`normalizeRecord`）、决策明细（`buildDecisionRecord`）三处各自透传，界面「标记」列显示「免费兜底」（排序值 2，夹在已降级与缓存命中之间）。降级路径额外回传 `backupAttempted`，审计能回答「为什么这次没兜底」。
- **兜底结果不进缓存**。缓存键由**主模型**的 endpoint/model 算；把兜底答案塞进去，后续同题会直接命中——既不再打主模型（也就无从得知它是否恢复），归因还会错记成主模型。
- **提前获取三个触发点**：启动（`reloadOwnConfig` 落定后）、热路径（`classify()` 开头）、进配置页（`/status`）。全部 `void`、不 await。另加 `BACKUP_REFRESH_MARGIN_MS = 120000`：临近过期也补一发，否则会出现「正好在过期窗口里失败 → 兜底不可用」。三处都只在开关打开时发生（关闭时零请求）。**更正（DEC-113）**：本条写下时「启动」那个触发点并未真的接上（实现只加了热路径与 `/status` 两处），直到 DEC-113 才补上启动那一发；现在三个触发点与代码一致。
- **先做了一次纯抽取**：把 `classify()` 里「对一个 provider 发一次请求（含重试循环、端点 404 回退、状态码分支、响应体解析）」抽成 `#attempt()` / `#successResult()`。兜底只是「换一套 provider+key 再调一次」，若复制一份发送逻辑，四段最容易漂移的代码会各自演化，而漂移的后果是「主模型与兜底模型对同一份题给出不可比的结论」。该提交单独可验证：792/792 全绿、测试文件一行未改。

**为什么**：

- **为什么不新增一个「backup provider」预设**：那会引入第二套地址/密钥/TTL 管理，而免费通道已经把这些做完了（含「不落盘、只给末四位」的既有承诺）。多一套就等于多一处会漂移的配置面。
- **为什么判断不写进 `classify()`**：四个闸（开关/互斥/有无配置/过期）各有独立失败语义与文案，散在 4300 行的 `index.js` 里就没法单测，也没法解释「为什么这次没兜底」。
- **为什么兜底只试一次**：它换的是「另一套账号与地址」，不是重试策略。再叠几轮只会成倍拉长最坏等待，却不会提高成功率。
- **为什么失败时保留主模型的失败原因**：主模型才是用户配的那个。用兜底的错误（可能是 401/404）盖掉 429，会把人引向完全错误的排查方向；「试过兜底」这件事另用 `backupAttempted` 记录。
- **为什么默认关且不跟随 DEC-062 的「全新安装默认开」**：DEC-062 那条是「开箱即用的免费主模型」，不产生额外网络行为；兜底要求提前取配置、并可能在失败时多打一次请求，属于必须由用户显式选择的行为变更。

**被否决的方案**：

- **把兜底塞进 `resilience.js` 的重试链**（当作「第三种可重试原因」）：**否决**。重试链换的是同一个端点的第二发，而兜底换的是另一套 provider + key + endpoint；混进去会让 `shouldRetry` 同时表达两件事，而它的 `maxAttempts`/`maxBudgetMs` 口径是按时长算的，容不下「换一家」。
- **把兜底结果写进缓存**：**否决**，理由见上（会遮蔽主模型是否恢复，并污染归因）。
- **在「使用免费模型」开着时自动关掉它，好让兜底生效**：**否决**。那等于替用户改了一个隐私相关开关（DEC-037/062 明令禁止），且用户本来可能就是想要免费模型当主模型。
- **让 `POST /test`（测试端点）也走兜底**：**否决**。它是「测你配的这个地址通不通」的诊断工具；静默改道后，它的结果就不再回答那个问题了。
- **把「用户主模型（reasoning model）自身报错」也接管**：不在本插件职责内——插件只判断决策模型，不拦截宿主主模型的请求。

**验证**：

- TDD 红→绿，新增 21 项：`test/backup-model.test.js`（18 项纯函数，覆盖触发集合的正反两侧、四种 `blocked`、畸形输入不抛、plan 不含明文 key）+ `test/backup-model-route.test.js`（13 项端到端：默认关零请求、就绪时接管且用下发 key、请求体除 model 外逐字相同、兜底也失败时保留主因并记 `backupAttempted`、超时不触发、互斥、key 不落盘 canary、白名单与布尔校验、统计/明细带 `backup`）。另有配置页 6 项与决策历史 2 项。先跑红确认失败原因是行为缺失（非环境/语法），再实现转绿。
- `node --test test/`：**840/840 全绿**（rebase 到含 DEC-074 provider-JSON 重构的 main 之后；main 基线 801 + 39 新增）。`node scripts/verify-wiring.mjs` 全部通过（含新增的 `Config 含 provider 键 backupModel`）。
- 抽取那一步单独验收：改动前后都是 792/792、测试文件零改动，证明「零行为变化」再叠功能。
- 三道既有护栏继续成立：下发明文 key 不落盘（沿用 `server-provider-route` 的递归读盘 canary，兜底路径也覆盖）；`serverProvider` 关闭时零请求下发端点；i18n 覆盖测试（新增 8 条中文文案全部登记英文）。

**改动文件**：`lib/backup-model.js`（新增）、`lib/index.js`（DEFAULTS/schema/白名单/校验/`#attempt` 抽取/兜底分支/冷却跳过主模型/`backupPlan`/`backupOverride`/`prefetchBackupConfig`/`statusPayload`/遥测与明细透传）、`lib/stats.js`、`lib/decision-store.js`、`lib/engine.js`、`lib/client.js`（配置页行、决策历史标记、provider 标签、英文词表）、`config.example.yml`、`README.md`、`README.zh.md`、`scripts/verify-wiring.mjs`、`test/backup-model.test.js`（新增）、`test/backup-model-route.test.js`（新增）、`test/client-ui.test.js`、`test/client-decisions-view.test.js`、`DECISIONS.md`。

## DEC-074 内置 provider 抽象成 `lib/providers.json`（一个 provider 一个对象，`models` 数组即多个可用模型）（2026-11-24）

**背景**：provider 的地址、端点风格、密钥字段名、默认模型原先写在 `lib/providers.js` 的 `PROVIDER_PRESETS` 字面量里，而「哪些字段要落进配置」又散在 `lib/index.js` 的 `DEFAULTS`、`Config` schema、保存白名单、`persistKeys` 槽位、`buildKeyStatus` 五处逐个列举。于是「加一家服务」等于改 8+ 处代码，漏一处就是静默失效（面板能填、保存时被丢掉；或字段名撞车导致切换 provider 互相覆盖）。用户要求：把内置 provider 抽象成 JSON，每个 provider 是数组里的一个对象，一家服务支持多个模型就写进对象里的数组，以后加自定义 provider 只改 JSON。

**决定**：

- **数据文件 `lib/providers.json`**：顶层数组，每个元素一个 provider，顺序即设置界面下拉顺序。字段：`id`（必填）/`label`、`labelEn`/`baseUrl`/`endpointStyle`/`apiKeyEnv`、`legacyApiKeyEnvs`/`keyField`、`modelField`、`keyEnvField`/`models`（该服务可用的模型，空数组 = 不限定）/`defaultModel`/`requiresModel`/`hint`、`hintEn`/`default`/`customizable`，以及只给老记录用的兼容标记（`legacyBaseUrlField`、`legacyKeyField`、`legacyKeyEnvOverride`、`legacyKeyEnvField`、`legacyModelDefault`、`typedModelsOnly`）。
- **数据层单独一个文件 `lib/provider-presets.js`**（零依赖，只读同目录 JSON 一次）：`parseProviderPresets()` 把数组归一成运行时清单，`PROVIDER_LIST` 是加载即用的结果。`providers.js` 只保留「请求怎么构造、端点怎么拼」，并把 `ENDPOINT_STYLES` / `parseProviderPresets` 原样再导出，对外 API 不变。
- **只有 `id` 必填，其余可推导**：`keyField`/`modelField`/`keyEnvField` 缺省按 id 推导（`my-gateway` → `myGatewayApiKey` / `myGatewayModel` / `myGatewayApiKeyEnv`），`apiKeyEnv` 缺省为 `MY_GATEWAY_API_KEY`，`label`/`labelEn` 缺省为 id，`defaultModel` 缺省取 `models[0]`，`endpointStyle` 缺省 `auto`。所以新增一家服务的最小写法是三行：`{ "id", "baseUrl", "models" }`。
- **坏数据在加载时抛错**：重复 id、两个 provider 共用同一个配置字段、id 不合 `[a-z0-9-]`、空数组、`default: true` 多于一条，一律直接抛。写坏的 JSON 会让插件起不来——这比「切过去没地址 / 没 key」的静默失效好。
- **代码里不再按 id 特判**：`if (id === "custom")` 改为预设的 `customizable` 标记；历史字段兼容改为数据里的 `legacyBaseUrlField` / `legacyKeyField` / `legacyKeyEnvOverride`；`typedModelsOnly`、`legacyModelDefault` 同理。`DEFAULT_PROVIDER` 取 `"default": true` 的那一条。
- **`lib/index.js` 的字段清单改为从数据推导**：`DEFAULTS`、`Config` schema、保存白名单、`persistKeys` 槽位、`rawModels`、`buildKeyStatus` 全部由 `PROVIDER_PRESETS` 生成，新增 provider 三格自动出现。
- **`models` 成为 canonical 字段**，`knownModels` 保留为同一份数据的兼容别名（外部脚本/旧测试在用）。
- **英文文案也走数据**：`providerCatalog()` 一直下发 `labelEn`/`hintEn`，客户端新增 `providerText()` 按语言取；`/status` 补 `providerLabelEn`。于是新增 provider 只写 JSON 的中英两栏，不必再到 `lib/client.js` 的 `EN_LABELS` 里补两行——那份镜像表已经漂移过一次（perplexity / openrouter 的 hint 从没登记）。

**为什么**：

- **为什么是 JSON 而不是 YAML**：YAML 需要新依赖（本插件目标之一是零运行时依赖），而 `JSON.parse` 是内置的；且 JSON 不允许注释、不允许隐式类型，正好避免「`true` 是字符串还是布尔」这类在自研 YAML 子集里踩过的坑。
- **为什么用 `readFileSync` 而不是 `require("./providers.json")`**：`require` 的 JSON 缓存会让「同进程里改数据再断言」永远读到旧值，测试无法覆盖解析与校验；ESM 的 JSON 导入语法（`assert` / `with`）在 Node 20.3 与 22 之间不兼容，与 `engines.node: >=20.3.0` 冲突。`readFileSync` 在模块加载时只跑一次，不在请求路径上。
- **为什么校验放数据层而不是 `resolveProvider`**：数据错误是**启动期**问题，应当在加载时就炸；`resolveProvider` 在每次决策的热路径上，那里抛错会把一次「配置坏了」放大成每步都失败，而守卫是 fail-open 的，结果仍是静默。
- **为什么拆出 `provider-presets.js`**：`providers.js` 在改动前已 1038 行，超过「单文件 500 行」的预算；再往里塞 190 行归一与校验只会更难定位。按职责拆（数据 vs 线协议）后 `providers.js` 875 行、数据层 186 行，且数据层可脱离线协议单独测。
- **为什么保留 `knownModels` 别名**：`scripts/`、`bench/` 与既有测试按这个名字读；同时保留 `models` 与 `knownModels` 两个名字是唯一的重复，注释里写清「同一份数据」，不引入第二个真相源。

**被否决的方案**：

- **把 `default: true` 也留给代码（硬编码默认 provider）**：否决。这样「换默认 provider」仍要改代码，与「只改 JSON」的承诺不一致；且新增 `default` 标记后测试可以断言「恰好一条」。
- **允许 `label`/`hint` 缺省为空串，让界面回落到 id**：否决。缺省文案会让下拉出现空白项，用户以为是加载失败；统一回落到 id 至少可读。
- **两个字段名撞车时只警告不抛错**：否决。撞车的后果是「切到 A 再切回 B，B 的值被 A 覆盖」——最典型也最难自查的一类静默失效，必须在加载时就拒绝。
- **支持用户自己的 `providers.json` 覆盖（`~/.dsh/plugins/<dir>/providers.json` 合并内置）**：本次不做。用户当前要的是「改内置数据」，而运行时合并要定义「覆盖 / 追加 / 删除」三种语义与冲突优先级，还会让「你的配置为什么和文档不符」变成常态。`custom` provider 已经覆盖了「接任意服务」的场景；真要多家自定义，值得单独设计一次。
- **把 provider 定义挪进 `config.yml`**：否决。`config.yml` 是**用户**配置（会被面板读改写），provider 定义是**插件**数据（随包发布、随版本更新）；混在一起会让升级覆盖用户改动，或让用户改动被升级冲掉。

**验证**：

- `test/provider-json-catalog.test.js`（新增 3 项）：**复制一份 `lib/` 到临时目录**，往副本的 `providers.json` 里追加一个 `my-gateway`（一家服务三个模型），再真的加载副本的 `lib/index.js`，断言 ① `Config` 能解析 `myGatewayModel` / `myGatewayApiKey` / `myGatewayApiKeyEnv`；② `resolveProvider` 拼出地址 `/systemone`、留空时回落 `m-large`（JSON 里填的显式值），`apiKeyEnv` 推导为 `MY_GATEWAY_API_KEY`；③ `providerCatalog` 的 label/labelEn/models/字段名/requiresModel 全部正确；④ 默认 provider 不受追加影响。另两项分别验证「改 `default` 标记就换默认 provider」与「重复 id 让加载失败并说明原因」。
- `test/providers.test.js`（新增 5 项）：JSON 与运行时清单同源、`models` ↔ `knownModels` 同源、`default`/`customizable` 各恰好一条、`parseProviderPresets` 的最小条目推导出全部字段、坏数据（重复 id / 字段撞车 / 非法 id / 空数组）抛错。既有 59 项全部保持绿色（行为逐字不变）。
- `test/client-i18n.test.js`（新增 1 项）：只存在于 catalog 里的 `acme`（中文 label + `labelEn`，`EN_LABELS` 里没有登记），英文界面显示 `Acme Gateway` 与 `A self-hosted gateway`，且不出现中文 label/hint。
- `node --test test/`：**800 项 / 800 通过 / 0 失败**（改前 792 项全绿；本次新增 8 项）。`node scripts/verify-wiring.mjs`：全部接线检查通过。

**改动文件**：`lib/providers.json`（新增，143 行）、`lib/provider-presets.js`（新增，186 行）、`lib/providers.js`（预设字面量删除、`customizable`/`legacy*`/`typedModelsOnly` 改为读数据、`providerCatalog` 下发 `models`）、`lib/index.js`（`DEFAULTS`、`Config` schema、保存白名单、`persistKeys`、`rawModels`、模型清单过滤改读 `preset.models`、`/status` 补 `providerLabelEn`）、`lib/client.js`（新增 `providerText()`；下拉/说明/统计页展示名按语言取；`isCustom` 改为读 `customizable`）、`test/providers.test.js`、`test/provider-json-catalog.test.js`（新增）、`test/client-i18n.test.js`、`test/client-ui.test.js`、`test/save-path.test.js`、`config.example.yml`、`README.md`、`README.zh.md`、`docs/lessons/model-field-required-by-provider.md`、`scripts/verify-wiring.mjs`、`scripts/verify-endpoint.mjs`、`DECISIONS.md`。

## DEC-073 免费模型配置下发地址改为 cdn.zuos.us 静态文件（2026-11-24）

**背景**：用户要求把免费模型接口（「使用免费模型」开关的配置下发端点）下载地址改为 `https://cdn.zuos.us/dsh-market/decision-config-free.json`。原地址是授权服务的动态 API `https://dsh.zuos.us/api/provider-config`（DEC-030 引入），新地址是 cdn.zuos.us 上的静态 JSON 文件。

**决定**：`lib/server-config.js` 的 `SERVER_CONFIG_ENDPOINT` 改为新 URL。该常量是唯一的真实来源：`lib/index.js` 的实例创建与 `/status` 展示都直接引用它，因此只改一处，运行时请求与面板显示同步生效。同步更新 `config.example.yml` 的注释与测试里的硬编码 fixture（`test/server-config.test.js`、`test/client-ui.test.js`）。`test/server-provider-route.test.js` 的 fetch 桩原先用 URL 子串 `provider-config` 识别下发请求，改为与 `SERVER_CONFIG_ENDPOINT` 常量做全等比较——这样下次再换地址时桩不会静默失配。

**协议兼容性**：新 URL 的响应体沿用既有格式（curl 实测旧端点为 `{ ok, v:1, baseUrl, model, endpointStyle, key, ttlSeconds }`）；`parseServerConfig` 的校验逻辑一个字节都不改。注意：本次验证时（2026-11-24）新 URL 尚返回 Cloudflare 404，属待部署状态；免费通道本就 fail-open，404 时静默回落到本地配置，与既有「服务端未部署 key」路径一致。

**验证**：TDD 红→绿——先把 `test/server-config.test.js` 的端点断言改成新 URL，确认因实际值仍为旧地址而失败（失败原因是行为缺失，非环境/语法问题），再改实现转绿。`npm test` 792 项全绿；`node scripts/verify-wiring.mjs` 全部通过。全库 grep 确认旧地址零残留。

## DEC-072 会话标签「决策历史」改名为「决策」（2026-11-24）

**背景**：用户要求把会话标签页的 label `决策历史` 改成 `决策`。页面正文、配置页开关、文档里的「决策历史」叫法不变——只改会话标签栏那一个 label。

**决定**：`lib/client.js` 里 `conversation.view` 注册的 `label: () => t("决策历史")` 改为 `t("决策")`。英文词典里 `决策` 已有映射 `Decision`（原 tab 用的 `决策历史` → `Decisions` 不再被 tab 使用），因此中文显示「决策」、英文显示 `Decision`，无需新增词条。`t()` 的 thunk 机制不变：语言切换仍由宿主每次投影重新读取。

**为什么**：改动范围严格限制在用户点名的那个 tab label；页面的表头、空态文案、配置项说明里的「决策历史」是同一个功能的不同语境叫法，不在本次请求范围内，避免连带修改十几处文案与对应测试。

**验证**：TDD 红→绿——先把 `test/client-decisions-view.test.js` 的标签断言从 `决策历史` 改成 `决策`，并新增英文界面断言 `Decision`，两者先失败（实际分别为 `决策历史` / `Decisions`），改完后通过。`node --test test/` 共 792 项全绿（原 791 项 + 新增 1 项）；`node scripts/verify-wiring.mjs` 全部通过。

## DEC-071 新增「书生·端砚」预设 + custom 模型框可手填（2026-11-24）

**背景**：上游 issue #2（`[Feature] 可自定义手动填写 authorization / content-type / model 字段`）提出：选 custom 时模型只能从下拉里选，而有些决策服务的 `/v1/models` 里**根本没有**它的决策模型——书生·端砚（Intern InkStone，上海人工智能实验室）的 `intern-decision-4b` 就是这样，用户只能手填，但界面没有地方可填。

实测（2026-11-23，真实 key）还暴露第二层问题：该端的 System One 端点（`POST https://discovery-api.intern-ai.org.cn/v1/systemone`）要求**每个 noul 问题都带 `criteria: { true, false }`**，缺了就回 HTTP 400：

```
question "irreversible" field `criteria` must be an object with `true`/`false` keys
```

本插件的决策点构造 noul 时都不写 criteria，于是「模型名填对了却每次 400」——不是模型不支持，是线协议差一层。守卫是 fail-open 的，这个 400 表现为**静默失效**（守卫不再拦人，也不再报错）。

**决定**：

- **新增「书生·端砚」预设**（`PROVIDER_IDS` 里 id = `duanyan`，插在 siliconflow-intl 之后、custom 之前）：地址 `https://discovery-api.intern-ai.org.cn/v1`、端点风格 `systemone`（实测 `/v1/decisions` 回 404）、默认模型 `intern-decision-4b`、`requiresModel`（该端点 model 必填，留空回落到预设默认）、`knownModels` 只列 `intern-decision-4b`（该站 `/v1/models` 会一并返回普通对话模型，与 SiliconFlow 同款问题）。它有自己的 key 格 `duanyanApiKey`、模型格 `duanyanModel`、变量名格 `duanyanApiKeyEnv`，与其它 provider 互不共用。
- **密钥变量名用平台自己的叫法** `TOKENPLAN_API_KEY`（端砚控制台的 key 属于「token plan」套餐，官方示例里就是这个变量名）。不另设回退名：这是**新预设**，没有需要兼容的历史变量名，凭空留一个「回退」只会让配置模板承诺一个代码里不存在的键。
- **noul 题统一补 `criteria: { true, false }`**：`buildRequestBody()` 在发请求前把缺 criteria 的 noul 补成 `{ true: "The stated condition is true.", false: "The stated condition is false." }`（语义与 `dsh-jev-decision-model` 的 `jev.mjs` 一致）。这是**协议层**的形状而不是某家服务商的偏好：`criteria` 是 System One 线协议里 noul 题的标准字段，端砚缺了就回 400，而允许省略它的端点（TypeSafe / Jev / SiliconFlow）收到显式的这两个键同样合法（实测 SiliconFlow 补与不补都回 200）。因此请求体形状与 provider 无关——内置预设、custom、服务端下发三条路径走同一条补齐逻辑，不会出现「换个接法就又撞上那条 400」。
- **custom 的模型框改成组合框**（原生 `<input list>` + `<datalist>`）：既能下拉选检测到的模型，也能直接手填模型名。空串的语义不变 = 「不发送 model 字段」，由 placeholder 与说明文字表达。**内置预设的模型框仍是下拉**——它们有预设默认模型与已知清单，不需要手填，也不必为它们改测试。

**为什么**：

- **为什么做成预设而不是扩展 custom**：custom 是「用户自己填地址」的那一格，把某家的地址、模型、变量名塞进去，等于让通用分支长出一家一家的特例；而预设表本来就是这个插件收拢 provider 差异的地方（`lib/providers.js` 顶部的说明：provider 只决定「往哪发、用谁的 key、默认哪个模型」）。做成预设还顺带得到「只填一个 API key 就能用」——地址、路径、默认模型都已预置，用户不用知道 `/v1/systemone` 这条路径该填什么。
- **为什么补 criteria 放在传输层**：它是**线协议对所有 noul 题的一视同仁的要求**，与「这道题问什么」无关。放在传输层，将来新增决策点不必记得再补一次；写进各决策点的题型定义，就得逐个写一遍，漏一个就是一次静默的 400。
- **为什么组合框只给 custom**：内置预设都有预设默认模型与已知清单，下拉就够用；把它们也换成文本框会改掉所有用户已经习惯的交互，还要连带改它们的测试。而 custom 面向的是「用户自己的服务」——那里的模型常常不在 `/v1/models` 里（书生·端砚实测就是如此），下拉会把人卡死。
- **为什么不顺手改掉「新增 provider 要改 8+ 处」这件事**：provider 的展示名与说明目前同时存在于 `lib/providers.js`（服务端下发）与 `lib/client.js` 的英文词表里，两处必须逐字相同——这是既有 i18n 路径的结构性债务（`lib/client.js` 的注释自己就写着「漏了就是那一句保持中文」，而且这份镜像表**已经漂移**：perplexity 与 openrouter 的 hint 从来没登记过）。把它改成「英文界面直接用 catalog 下发的 `labelEn` / `hintEn`」能一次消掉这份重复，但那会动到**所有** provider 的渲染路径与对应测试，属于独立的重构，不该混进这个 PR。

**被否决的方案**：

- **把「补 criteria」做成某个预设专属的标记**（`requiresNoulCriteria`，只对声明它的预先生效，其它 provider 的请求体一个字节都不变）：**否决**。初审时它是首选（影响半径最小），但实测发现这条路径只盖住三条接法里的一条——`custom` 与「服务端下发」的 provider 都没有预设表条目（`preset === undefined`），拿不到这个标记，于是「custom + 端砚地址」与「免费通道哪天换成端砚地址」会静默退回那条 400。要补齐就得在三处各打一个补丁（预设 + custom + 服务端下发分支），反而更复杂、更容易漏；而协议层的形状本来就该与 provider 无关（见本模块顶部的不变式），统一补齐只需一处。
- **把端砚做成 custom 的特例**（在 custom 分支里按域名判断）：那等于把「这家服务商的需求」写进通用分支，预设表也就失去意义。
- **保留下拉再加一个输入框**：两个输入点必然漂移（「下拉选了 A、输入框还显示 B」），保存时还要定义优先级。
- **顺手把 issue #2 的 `authorization` / `content-type` 也做成可自定义**：本 PR 不做。鉴权方式与响应结构绑定是既有设计（`buildHeaders` 固定 Bearer，`parseCustomHeaders` 保护性忽略这两个头），改动它是一次协议层决策，应单开一个 issue/PR 讨论。issue #2 的 **model 手动输入**部分由本 PR 的组合框实现；关联写法因此是 `Refs #2` 而不是 `Closes #2`——issue 标题里的另两项仍未覆盖。
- **给端砚的 custom 路径也补 criteria**（让「custom + 手填端砚地址」的老用法继续能用）：不做专门分支——统一补齐已经覆盖了这条路径（custom 与服务端下发都走同一处逻辑）。

**验证**：

- `test/providers.test.js` 新增 8 项（先红后绿）：预设齐备（地址 / 端点风格 / 默认模型 / 变量名 / 已知模型清单）、解析出的端点与模型、显式填模型以填的为准、noul 自动补 criteria、已写 criteria 原样保留、**所有 provider（含 custom 与服务端下发）的 noul 都带 criteria**、非 noul 题型不受影响。另有 1 项是既有用例（「各 provider 各读各的 key」）改名并补上端砚，不是新增。
- `test/client-ui.test.js` 更新 custom 模型行用例（断言组合框 + placeholder + datalist 候选 + 不出现「服务端默认」），新增 1 项「手填模型名会写进 `customModel`，且不写别的 provider 的模型格」。
- `test/save-path.test.js` 的凭据落盘用例补上端砚（六个 provider 各自的 refs 键互不覆盖）。
- `node --test test/*.test.js`：791 项 / 773~774 通过 / 17~18 失败。其中 **17 项与上游基线逐项相同**（上游 `ea2cd1b` 的干净副本在同一跑法下是 782 项 / 765 通过 / 同样这 17 项失败），全是 Windows 环境性失败：POSIX 权限位断言、用 `dirname` 切路径的 POSIX 分隔符、`DSH_HOME` 环境变量跨测试文件串味、测试机 `navigator.language=zh-CN` 而用例假设 `en-US`。第 18 项是**偶发**的 `telemetry.test.js` 临时目录清理竞态（`ENOTEMPTY`：删临时目录时还有异步写没落完；单独跑必过，重负载下更易撞上），与本次改动无关。结论：本次改动**新增 9 项全绿、零新增失败**。（上游 DEC-070 记录的「782/782 全绿」是上游 Linux/macOS 上的结果，两边差异只来自平台。）
- `node scripts/verify-wiring.mjs`：全部接线检查通过（新增两条：端砚解析出的端点与默认模型、noul 题带 criteria）。
- **真实端到端复验**（本机已有 key，密钥只在进程内使用、不落盘、不打印）：用仓库里新写的预设代码打 `https://discovery-api.intern-ai.org.cn/v1/systemone` → **HTTP 200**，`model=intern-decision-4b`。
  - 守卫四问（risk / irreversible / matches_task / injection_suspect）：全部返回，且答案**有判别力**（`irreversible=0.075`、`matches_task=0.638`、`injection_suspect=0.089`，不是同一个常数）。
  - **真实决策点题目**（直接调 `lib/points/spec.js` 的 `build()`，不手编）：`route`（score + 2×noul）→ HTTP 200，`capability=0.967`、`mechanical=0.693`、`risky=0.182`；`delegate`（choice + 2×noul）→ HTTP 200，`scope=inline conf=0.603`、`parallel=0.362`、`blocking=0.608`。**三种题型全部实测通过**，所以「只填一个 API key 即可使用」这句提示有据。
  - 同一份题**不补 criteria** → **HTTP 400**（正是上面那条 `criteria` 报错），证明这条兼容是必需的而不是多余的。
  - 另外两条实测事实（决定了预设的两个标记）：`GET /v1/models` 返回 11 个模型但**不含** `intern-decision-4b`（全是普通对话模型，与 issue #2 描述一致，因此 `knownModels` 白名单是必需的，否则下拉里会出现「选了就 400」的对话模型）；**省略 model 会回 400**（`field `model` must be a string`），因此 `requiresModel: true` 有据。
  - **三条接法终版复验**（统一补齐后）：端砚预设、`custom` + 手填端砚地址 + 手填模型、服务端下发 provider —— **三条都是 HTTP 200**，`model=intern-decision-4b`。后两条在改成「预设专属标记」的版本里会退回 400（`preset === undefined` 拿不到标记），这正是最终方案改成协议层统一补齐的原因。

**改动文件**：`lib/providers.js`（`PROVIDER_IDS` 新增 `duanyan`、`PROVIDER_PRESETS` 新增端砚条目、`buildRequestBody()` 统一补 noul 的 criteria、新增 `normalizeNoulCriteria()`、模块顶部不变式说明）、`lib/index.js`（`DEFAULTS` 与配置 schema 新增 `duanyanModel` / `duanyanApiKey` / `duanyanApiKeyEnv`）、`lib/client.js`（`EN_LABELS` 登记端砚的展示名 / 说明 / 密钥来源文案；custom 的模型框改为 `<input list>` + `<datalist>`，custom 的模型说明文案同步改写；「留空 = 用预设默认」的提示去掉只属于硅基流动的模型名）、`config.example.yml`（provider 清单、模型格、密钥变量名与 refs 示例、custom 模型格的说明）、`test/providers.test.js`、`test/client-ui.test.js`、`test/save-path.test.js`、`scripts/verify-wiring.mjs`、`scripts/verify-endpoint.mjs`、`DECISIONS.md`。

## DEC-070 配置页视觉重构：独立 CSS 源文件 + 语义变量 + 字体主导层级，不引入新框架（2026-11-24）

**背景**：配置页沿用早期仿 rewind 插件的行布局：分组标题带彩色色块图标与同色竖线、每行一条底边线、开关用绿/灰填充、多选按钮用靛蓝高亮。信息层级靠颜色和盒子表达，字符间距与留白不成系统，窄屏下左文右控件会互相挤压。用户要求「更高级优雅克制」，技术栈仍是原生 JS + CSS。

**决定**：
- **视觉减法**：分组的彩色图标与竖线直接移除（标题文字已经说明分组是什么，装饰不携带信息）；每行底边线只在分组之间保留一条；配色收敛为宿主语义变量（`--dsw-alias-*`），不再硬编码靛蓝/绿/红的 rgba；层级改由字号、字重与留白承担。
- **独立可编辑样式源**：`lib/client.config.css` 是唯一可编辑的样式源，用 `--de-space-*` 语义间距、8px 基线和 12 列网格（左 7 列文字 / 右 5 列控件）；`scripts/sync-config-css.mjs` 把它逐字嵌入 `client.js` 的 `CFG_SECTION_CSS`——宿主直接加载单文件 bundle，不解析本地 CSS import，因此样式源与产物必须同步，`--check` 在 CI 中防漂移。同理，行渲染与控件标签关联的实现源放在 `lib/client.config-controls.js` 并嵌入同一 bundle，避免继续加厚 8000 行的 `client.js`。
- **可访问性随重构补齐**：每行标题生成稳定 id，控件（input/select/textarea 及 `aria-pressed` 开关）递归关联 `aria-labelledby` 与 `aria-describedby`；tab 改用 `aria-current="page"` 而非 `aria-pressed`（它是页面导航，不是开关）；自动保存状态行加 `role="status"` / `aria-live="polite"`，失败原因与重试按钮保持可读可点；窄屏容器查询把行改为纵向占满，键盘焦点有 `:focus-visible`，系统减弱动效时不播放过渡。
- **行为不变**：自动保存（离散控件即时、文本框防抖、密钥失焦/回车才写）、分组折叠与 localStorage 偏好、provider 分槽存储、端点探测与所有配置字段逐字保留；只改结构与样式，不改任何配置语义。

**验证**：新增 `test/config-design.test.js`（9 项，先红后绿：实现前 8 项中 4 项失败，均为行为断言——缺 `de-settings` 根、缺 `de-cfg__row` / `data-field`、开关缺 `aria-labelledby`、保存失败缺 live 状态；随后补齐静态 CSS 与 bundle 内嵌一致的第 9 项）。全套 `node --test test/` 782/782 通过，`node scripts/verify-wiring.mjs` 全部通过，`scripts/sync-config-css.mjs --check` 无漂移。

**改动文件**：`lib/client.config.css`（新增）、`lib/client.config-controls.js`（新增）、`scripts/sync-config-css.mjs`（新增）、`test/config-design.test.js`（新增）、`lib/client.js`（嵌入样式与行渲染源、根与 tab 语义、状态行 live 属性）、`DECISIONS.md`。

## DEC-069 插件数据目录收进 $DSH_HOME/plugins/：一次性整目录迁移 + 失败回退读旧地址（2026-11-20）

**背景**：本插件把自有数据放在 `$DSH_HOME/dsh-decision-engine/`（家目录根部），与 DSH 自己的东西（`.credentials.yaml`、`profiles/`、`sessions/`）平级。而 `plugins/` 早已是既有的插件数据父目录惯例——本机已有 `~/.dsh/plugins/dsh-generative-ui/`、`~/.dsh/plugins/dsh-model-fusion/`。同一个家目录下两套摆法，用户看不出哪块目录属于哪个插件，卸载/备份时也没法一把抓。

**决定**：所有解析「插件自有目录」的入口统一改成 `$DSH_HOME/plugins/dsh-decision-engine/`，并加一次性整目录迁移把老地址搬过去。

- **惯例只写一份**：`lib/home-paths.js` 新增 `DSH_PLUGINS_DIR_NAME = "plugins"` 与 `dshPluginDataPath(name)`，`index.js` 的 `defaultTelemetryDir()` 改为调它。家目录解析的既有语义（`$DSH_HOME` 优先、空白视为未设置、`~` 展开、相对路径规范化）一字不动，只多一层目录。各插件自己拼 `join(resolveDshHome(), ...)` 的话，早晚有某个入口漏掉 `plugins/`，然后用户在两个位置各有一半配置。
- **整目录 move，不是单文件拷贝**：新增 `migratePluginDataDir()`，把 `<DSH_HOME>/dsh-decision-engine` 整体搬到 `<DSH_HOME>/plugins/dsh-decision-engine`。rename 优先（同卷原子、没有「拷了一半」的中间态），跨卷 EXDEV 退化为 `cpSync(recursive)` 到同父目录的 `<new>.migrating` staging、再 rename 落位、最后 `rmSync` 源目录。**先拷到 staging 再整体改名**是为了让半拷贝永远不占住新地址：否则一次磁盘写满就会留下一个「看着像迁移成功」的残缺目录，下次启动按「新地址已存在」直接跳过，用户从此读残缺配置。拷完必须删源，留着就是两份数据并存，之后读哪份说不清。
- **三条边界**：旧地址不存在 → 静默什么都不做（全新安装不该被凭空造出 `plugins/`）；新地址已存在 → 绝不覆盖、绝不合并（合并等于把两套配置混成一套）；旧地址是普通文件而不是目录 → 不动它（那是用户的东西）。
- **失败必须回退，不能让插件失效**：所有异常吞掉并返回 `"failed"`，`resolveConfigPath()` / `resolveTelemetryDir()` 继续从旧地址读。半拷贝的残骸顺手清掉，免得下次启动被误判成「新地址已存在」而永远不重试。
- **迁移先于一切读写**：放在 `apply()` 最前面、`migrateLegacyData()` 之前。顺序反了的话，第一次启动就会「读旧位置、写新位置」，一份配置劈成两半。两件事别混：`migratePluginDataDir()` 搬**目录**（本次目录结构变更），`migrateLegacyData()` 搬**单文件**（更早的改名与跨代目录）。
- **老用户不能被当成全新安装**：`hasAnyPriorConfig()` 的候选表补上旧地址里的 `config.yml` / `startlux.yml`。漏了它，迁移失败的老用户会被判成新装、默认打开免费模型，把本地 key 顶掉——这正是 DEC-062 明令禁止的。

**为什么迁移失败不重试到底**：家目录不可写是环境问题，插件无权修改权限。回退读旧地址能让插件照常工作，用户只看到一条 warn 日志；而反复重试只会在每次启动时多花一次失败的系统调用。

**验证**：`test/plugin-dir-migration.test.js`（新增 8 项，TDD 先红后绿）覆盖——正常搬迁（内容逐字保留、旧目录消失、`/status` 报新 `configPath`、key 仍可读、老用户默认仍关）、新地址已存在不覆盖不合并、旧地址不存在不造目录、迁移失败回退读旧目录且不崩溃、连续两次 apply 幂等、旧地址是普通文件时不动它、注入 `rename` 抛 EXDEV 时走拷贝分支并删源、落位失败时新地址不被残骸占住且 staging 被清掉。`test/home-paths.test.js` 新增 `dshPluginDataPath` 的三条断言（默认家目录 / `$DSH_HOME` / 空白值）。既有 8 个测试文件的夹具路径同步改到 `plugins/` 下。`node --test "test/*.test.js"` 全绿（773/773），`node scripts/verify-wiring.mjs` 全部通过。

**改动文件**：`lib/index.js`（`DATA_DIR_NAME` 注释、新增 `legacyDataDir()` / `migratePluginDataDir()`、`defaultTelemetryDir()`、`hasAnyPriorConfig()`、`resolveConfigPath()`、`resolveTelemetryDir()`、`apply()` 迁移顺序与启动日志）、`lib/home-paths.js`（`DSH_PLUGINS_DIR_NAME` / `dshPluginDataPath`）、`lib/decision-store.js`、`lib/stats-store.js`、`config.example.yml`、`docs/lessons/cold-start-timeout.md`、`scripts/verify-endpoint.mjs`、`test/plugin-dir-migration.test.js`（新增）、`test/home-paths.test.js`、`test/providers.test.js`、`test/config-rename.test.js`、`test/decisions-route.test.js`、`test/save-path.test.js`、`test/scope-guard.test.js`、`test/server-provider-route.test.js`、`test/tolerance-guard.test.js`、`test/fresh-install-default.test.js`、`test/engine.test.js`、`DECISIONS.md`。

## DEC-068 面板顶部链接改宣传 DSH 插件市场（2026-11-20）

**背景**：面板顶栏的页面级链接原来指向本插件的文档页 `https://dsh.zuos.us/dsh-decision-engine/`，文案「项目主页 ↗」。用户要求 link 部分改为宣传 `dsh.zuos.us` 的插件市场。`dsh.zuos.us` 首页本身就是插件市场（DEC-066：format 1 索引 + R2 自动更新，收录本插件等），其根 URL 即市场入口。

**决定**：

- 把顶部链接的 href/title 从文档页改为市场首页 `https://dsh.zuos.us/`，文案由「项目主页 ↗」改为「插件市场 ↗」（英文 "Plugin market ↗"，走既有 i18n 表）。
- 常量 `SITE_URL` 改名 `MARKET_URL`，注释同步；链接仍是页面级入口，保留在 tab 栏上方、统计页也可见，站外打开行为（target=_blank + noreferrer noopener）不变。
- 不改其它 `dsh.zuos.us` 引用：provider 配置端点、遥测上报端点是服务接口（`lib/server-config.js` / `lib/telemetry.js`），与宣传链接无关。

**验证**：`test/client-ui.test.js` 三条链接断言先改期望（URL + 文案），实现前 3 条红（「面板没有指向插件市场的链接」——行为缺失，非环境），实现后全绿；完整 `npm test` 764/764，`npm run verify:wiring` 通过。

## DEC-067 站点独立成 zuosus/dsh-site 仓库：只换代码托管位置，不换 Worker 身份（2026-11-20）

**背景**：`dsh.zuos.us` 站点（`site/` → Cloudflare Worker `dsh-worker`）一直放在本仓库里。但两者是两个发布单元：本仓库发 npm 包（`files` 白名单、`dsh` 字段、peerDependencies 全是宿主包），`site/` 发一个 Worker（wrangler + D1 + cron + R2）。混在一个仓库的代价：改一行站点文案也要在插件仓库 `main` 上产生提交，插件历史里混着大量站点改动；站点的 `wrangler` 依赖与插件的宿主 peerDependencies 互相干扰（DEC-016 记过 `@deepseek-ai/dsh-type-meta` 的 404，就是这种干扰的直接后果）。

**决定**：把站点独立成单独的项目仓库 `zuosus/dsh-site`，本仓库**删除 `site/` 与随它搬走的测试**。

- **历史保留**：`git subtree split --prefix=site` 抽出完整站点历史（含 DEC-066 的插件市场），新仓库根 = 原 `site/`，不是无历史快照。
- **线上标识一个都不动**：Worker 名仍是 `dsh-worker`，自定义域名仍是 `dsh.zuos.us`，D1 仍是 `dsh-telemetry`（`e828893a-…`），cron 仍是 `42 10 * * *`，R2 仍是 `public`，service binding 仍指向 `www-worker` 的 `Services`。**拆仓库只换代码托管位置，不换 Worker 身份**——换名意味着域名、D1 数据、cron、R2 绑定全部重建。
- **搬走的测试**：`test/site-theme.test.js`、`test/site-worker.test.js`、`test/market-index.test.js`、`test/site-home-market.test.js`、`test/fixtures/market-index-parser.mjs` 全部移到新仓库的 `test/`（改名 theme / worker / market-index / home-market），`SITE` 常量由 `join(HERE,"..","site")` 改成 `join(HERE,"..")`。
- **新仓库自己跑测试**：加 `npm test`（`node --test test/`），43 项全绿。

**为什么用 subtree split**：站点的历史里有大量「为什么这么写」的记录（DEC-016/017 的部署踩坑、DEC-020/021 的统计口径、DEC-065 的主题改造、DEC-066 的市场索引）。复制文件会把这些上下文丢掉，而 subtree split 是纯本地、零风险操作。

**验证**：

- 新仓库 `npm run build` 与拆分前**字节完全一致**：`worker/bundle.js` sha256 `2bdf28bbc7a578d2b69b7d5d377a0a4cb0c932f9e4b8d886ab5554c0ee366586`，拆分前后各算一次对比。这是「拆出来没改坏东西」的硬证据。
- 本仓库 `npm test`：807 项全绿（站点测试移走后其余不受影响）。

**顺手修掉的两个真问题**（都在新仓库）：

1. `test/fixtures/market-index-parser.mjs` 的「版本必须降序」判断写反了（`semver.lt(v.version, prev)` 应为 `lt(prev, v.version)`）。在旧仓库它永远走不到——官方包 `@deepseek-ai/dsh-plugin-market-index` 总能解析成功，离线回退分支从未执行。新仓库一开始没装官方包，立刻撞上，于是暴露。已修。
2. `theme.test.js` / `worker.test.js` 与 `home-market.test.js` 共享 `dist/`，而 `build.mjs` 开头会 `rm(DIST)`，`node --test` 并发加载时互相删文件（ENOENT 竞态）。现在 `build.mjs` 与 `make-bundle.mjs` 都支持 `DSH_SITE_DIST` / `DSH_SITE_OUT`，三个测试各建自己的临时目录。

**代价**：站点文案里的插件功能描述要与本仓库的 `README.md` / `README.zh.md` 手动对齐。这是拆分的固有成本，换来两条发布线互不牵连。

**线上切换还需一次手工操作**（本会话无 Cloudflare 凭据，未执行）：Cloudflare 后台把 `dsh-worker` 的 Workers Builds 从 `zuosus/dsh-decision-engine` 改连到 `zuosus/dsh-site`，Root directory 从 `site` 改成空（仓库根）。新仓库根目录就有 `wrangler.jsonc` 与 `package.json`，Root directory 指向仓库根不会再撞上 `@deepseek-ai/dsh-type-meta` 那个 404——那条约束只对插件仓库成立。步骤见新仓库 `README.md`「自动部署」一节。

## DEC-066 首页加入 DSH 插件市场入口：format 1 索引 + R2 public bucket 自动更新（2026-11-20）

**背景**：用户要在首页 hero 加一个「dsh plugin market」功能：一个按钮告诉用户怎么装索引、
一个符合 DSH 要求的 index.json URL、自动收录本项目列出的插件，并把 `cf R2` named `public`
绑进项目，让插件更新时主动更新 `public/index.json`。

**决定**：

- **入口**：首页（中英）hero 加原生 `<details class="market-install">` 按钮，展开后三步说明
  （插件 → 实验性插件启用「自定义插件索引」→ 发现 → 管理索引源），并给出可复制 URL
  `https://cdn.zuos.us/dsh-market/index.json`。无 JS 也能展开/复制，沿用既有 codeBlock。
- **索引格式**：严格按 DSH format 1（`format:1`、本地化 title 含 en、合法 npm 包名、
  精确 SemVer、真实 Unix 发布秒、npm source、版本降序、去重）。构建期用官方包
  `@deepseek-ai/dsh-plugin-market-index` 的 `parseMarketIndex` 自检；不合法直接构建失败。
  已用真实 npm registry 数据验证通过（decision-engine 31 版 / flatmap 12 版 / pocket-kit 2 版）。
- **自动收录**：`site/market-plugins.json` 是唯一收录源，生成器 `site/scripts/build-market-index.mjs`
  从中构建索引；新增插件只改 manifest 并跑构建，索引自动带上，不在生成器里复制首页卡片文案。
  `--refresh` 可从 npm 重抓版本/发布时间回写。
- **R2 绑定**：`binding:PUBLIC` / `bucket_name:public` 同时写进 `wrangler.jsonc`、
  `cloudflare.config.ts`、`deploy.mjs` metadata（沿用 DEC-063 的三路径对齐原则）。
  Worker 新增 `GET /dsh-market/index.json`：从 `env.PUBLIC.get()` 读，直接 200 + `max-age=300`
  + CORS `*`，不重定向（DSH 抓取用 `redirect:"error"`）；未绑定返回 503 JSON，缺对象 404。
  `cdn.zuos.us` 自定义域指向同一 bucket，用户给的 URL 与 Worker 路由字节一致。
- **自动更新**：`npm run deploy = npm run upload:market && cf deploy`，`deploy-market.mjs`
  用 `cf r2 objects put --bucket-name public --file ...` 上传。Workers Builds 的 Deploy command
  本就是 `npm run deploy`，因此每次 main 变更（含插件/manifest）先更新 R2 再部署 Worker；
  手动 `node deploy.mjs` 复用同一上传脚本，避免两条路径漂移。

**为什么不让 Worker 直接打包静态 index.json**：那样 cdn.zuos.us 的 R2 对象不会更新，
用户添加的索引源 URL 会长期停留在旧内容。必须让 R2 对象本身每次部署刷新。

**验证**：新增 `test/market-index.test.js`（5 项）+ `test/site-home-market.test.js`（7 项）
+ `test/site-worker.test.js` 追加 4 项运行时 R2 路由测试（真实执行 bundle，200/404/503/405）。
红→绿：实现前 11 项新测试全红（缺失文件/行为），实现后全绿；完整 `npm test` 807/807 通过。
另外用官方解析器对 `site/dist/dsh-market/index.json` 验证：format 1、3 插件、版本数 31/12/2。

## DEC-065 站点主题改为完全跟随浏览器偏好：删掉手动切换、data-theme 与 theme.js（2026-11-20）

**背景**：站点主题原来是三层——head 里 `theme.js` 同步落 `data-theme`（localStorage 显式选择 > 系统偏好 > light），导航有太阳/月亮按钮手动切换并写入 `dsh-theme`，CSS 用 `[data-theme=dark]` 与 `@media (prefers-color-scheme: dark) :root:not([data-theme])` 两套选择器。用户要求「都做成根据浏览器设置自动 light/dark 模式」：手动切换与持久化记住正是「自动」的对立面——用户改了浏览器的深色设置后，站点仍固执地显示上次手选的颜色，且同一台机器上不同标签页、不同设备间行为不一致。

**决定**：主题完全由浏览器 `prefers-color-scheme` 驱动，纯 CSS 实现：

- 样式表里深色整套 token（含 `color-scheme: dark`，表单控件与滚动条一并跟随）合并进单个 `@media (prefers-color-scheme: dark) { :root { … } }`；`:root` 默认浅色。
- 删除 `assets/theme.js` 与 head 里对它的引用；删除导航主题按钮（`THEME_BTN`）与 `themeAria` 参数；删除 `app.js` 的主题切换段（复制按钮逻辑保留）。
- `theme-color` 的两条 meta（本就带 light/dark media）保留，浏览器地址栏/状态栏配色继续跟随。
- 浏览器设置变化时媒体查询实时重新应用：无需 JS、无闪白，禁用 JS 也成立。

**为什么不留按钮做「默认自动 + 手动覆盖」**：需求是「根据浏览器设置自动」，留手动开关意味着同一人站点与浏览器设置会长期背离（切一次就被 localStorage 永远记住），正是这次要移除的行为。若将来需要手动覆盖，作为新决策重新引入，不在本轮留开关。旧 `dsh-theme` localStorage 值不再被任何代码读取（残留在浏览器里，无副作用）。

**验证**：`test/site-theme.test.js`（新增 11 项）真实执行 `node site/build.mjs` 后对 dist/ 产物断言——8 个页面均无主题按钮/data-theme/theme.js 引用；深色值（#0b0e14、`color-scheme: dark`、btn-primary 深色字色 #06210f）只存在于媒体查询块内；`app.js` 无 `dsh-theme`；`theme.js` 源与产物均不存在。红→绿：实现前该文件 11 项全红（断言失败原因是行为缺失，非环境），实现后全绿。

## DEC-064 www-worker 的 BARK_DEVICE_KEY 落成普通 Worker Secret：Store 里没有这个条目，绑定会阻断部署（2026-11-20）

**背景**：DEC-063 部署时 www-worker 报 CF 10182——它把 `BARK_DEVICE_KEY` 声明成了 Secrets Store 绑定，但 store `7d4345789d06443999d6b2d6cbd59caa` 里并没有这个 secret，引用不存在的 store 条目会让整个部署失败。

**决定**：device key 只 www-worker 一个 worker 用，不需要跨 worker 共享存储——改成普通 Worker Secret（`cloudflare.config.ts` 里 `bindings.secret()`，`wrangler.jsonc` 不声明，值用 `npx wrangler secret put BARK_DEVICE_KEY` 设置一次，部署保留）。www-worker 代码本就兼容字符串形态，无需改动。

**影响**：DEC-063 中「device key 走共享 secrets store」一句作废（其余结论不变）。对 dsh-worker 没有任何影响：它只经 `WWW_SERVICES` 调用，密钥细节全在 www-worker 侧。

## DEC-063 日报推送改走 www-worker 共享推送服务：device key 不再散落在各 worker（2026-11-19）

**背景**：日报原来由本 worker 直连 Bark（`GET https://api.day.app/<key>/<title>/<body>`，device key 存 Worker Secret `BARK_TOKEN`），Dynamics 的 `dynamics-worker` 也各自维护了一份同样的发送逻辑与 key。同一件事有三份实现、两份 key，截断与编码规则还不一致。

**决定**：推送收敛到 `www-worker` 作为基本服务对外暴露（RPC 入口 `Services.sendPush` / `sendPushNotification`，device key 走共享 secrets store 的 `BARK_DEVICE_KEY`）。本 worker 改为通过 service binding `WWW_SERVICES`（`service=www-worker`、`export_name=Services`）调用，删掉本地 Bark base URL、`seg()` 截断与 `barkPush()`。绑定必须同时写进三条部署路径：`site/wrangler.jsonc`、`site/cloudflare.config.ts`、`site/deploy.mjs` 的 metadata——少写一处就会出现「配置里看着有、线上跑起来没有」的漂移。

**影响**：

- 部署顺序变为 **先 www-worker，后本 worker**（service binding 在部署时校验目标存在）。
- `BARK_TOKEN` 在本 worker 上不再被读取；未绑定 `WWW_SERVICES`（如本地 dev）时推送降级为 `push-failed`，`digest_log` 记 `ok=0`，汇总本身不受影响。
- 标题/正文仍由本 worker 组装（口径见 DEC-046），截断（480 字符）与 URL 编码只在 www-worker 侧维护一份。
- 回归护栏写在 `test/site-worker.test.js`：bundle 不得再出现 `api.day.app` / `BARK_BASE`，且三处部署配置都要有 `WWW_SERVICES` 绑定。

## DEC-062 全新安装默认打开「使用免费模型」：开箱即用，但不替老用户改开关（2026-11-19）

**背景**：用户要求「新安装的用户默认打开使用预置的免费模型」。插件本来就有这条免费通道（DEC-030 服务端下发，DEC-037 改名「使用免费模型」），但开关默认关：新装的人打开配置页看到一行关着的开关，不知道免费模型已经准备好，得自己找到并拨开、还得填自己的 key 才能跑——这与「开箱即用」的初衷相悖。

**决定**：只把**全新安装**的缺省值翻成 `true`；升级用户与本机曾有过任何配置的用户，默认仍逐字保持原来的 `false`。

**怎么判定「全新安装」**：看本机有没有本插件写过的任何配置——新文件名 `config.yml`、旧文件名 `startlux.yml`、三处历史数据目录里的 `startlux.yml` 全部算数。任何一个存在就是老用户；只有全都不存在才算新装。这个判定必须在 `migrateLegacyData()` **之前**做：迁移本身会造出 `config.yml`，之后再问就永远是「有」。探测只读、不创建文件；探测异常一律当成老用户（宁可少给一个新用户默认开，也不翻掉老用户的选择）。

**为什么不直接改 DEFAULTS / schema 默认**：`apply()` 的合成顺序是 `DEFAULTS < DSH 传入的 config < config.yml`，而 DSH 传进来的 `config` 是 Schemastery 解析后的**完整默认值**（`serverProvider:false` 也在其中），并不是用户显式配置。直接把 DEFAULTS / schema 默认值改成 `true`，老用户没写这一项时也会被 DSH 传来的 `false` 盖回去，等于什么都没改；反过来若在合成后无条件抬成 `true`，又会替老用户把关着的开关翻开、升级即开始向授权服务端发请求。所以做法是：保留 DEFAULTS 与 schema 默认 `false`（老用户的语义一字不动），在 `apply()` 里算出 `freshDefaults`（新装时 `serverProvider:true`），用它作为合成基座；并且在全新安装时把 config 层里**等于内置默认的 `false`** 丢掉——那是「没配置」的另一种写法，不是用户选择。config.yml 在最后展开，用户显式落盘的 `true`/`false` 永远优先。

**缺省值不落盘**：新装的 true 只活在内存里，`config.yml` 不会因为默认开而被凭空创建（保持既有「无配置不建空文件」的约定）。用户第一次从配置页保存时，草稿从 `/status` 派生（那里已归一成 true），存下来的就是他自己看到的值；想关随时拨一下，显式 `false` 经 PUT /config 落盘后盖过缺省。免费通道失效时照旧静默回落到本地手动配置，面板显示原因——这条 DEC-030 的承诺不变。

**为什么不为老用户也默认开**：那会把「升级」变成一次未经同意的行为变更——悄悄开始联系授权服务端、把已经在用的本地 key 顶掉，而用户只会看到「key 好像失效了」。DEC-037 之所以坚持默认关，守的就是这件事；这次只在「本来就没有既往选择」的全新安装上翻默认值，正是把那条约束保留在它真正适用的地方。

**验证**：`test/fresh-install-default.test.js`（新增 5 项）钉住——全新安装默认开且不写 config.yml；新文件名、旧文件名、历史目录三种「已有配置」都默认仍关；显式 `false` 经保存后能关掉。`test/server-provider-route.test.js` 的默认回归改为两条：全新安装默认开、已有配置默认关；其 `setup()` 增加 `seedConfig` 以模拟升级用户。`test/scope-guard.test.js` 的夹具显式写 `serverProvider:false`，免得后台下发刷新多打一次 fetch 污染「问模型次数」断言。`node --test test/` 全绿（基线 773 + 新增 5 = 778），`node scripts/verify-wiring.mjs` 全部通过。

**改动文件**：`lib/index.js`（`hasAnyPriorConfig()`、`apply()` 里的 `freshDefaults` 与合成层处理、DEFAULTS 注释、schema 描述）、`config.example.yml`、`test/fresh-install-default.test.js`（新增）、`test/server-provider-route.test.js`、`test/scope-guard.test.js`、`DECISIONS.md`。

## DEC-061 子代理模型阶梯：决策模型只给分数，路由与 effort 由本地映射（2026-11-18）

**背景**：宿主派生 subagent 时的默认行为是**原样继承 lead 的 provider /
model / 推理强度**（`resolveChildAgentOptions` → `parentAgentOptionsForDelegation`）。
这个默认值只对「lead 自己也在做同类工作」成立，而它错的两个方向代价不同：

- 把调研、查证、格式整理这类子任务交给 lead 的强模型 —— 纯浪费；
- 把改关键代码、逐字迁移这类子任务下沉到便宜档 —— 返工，而返工成本总是
  高于那一次省下的钱。

因此新增第九个决策点 `pointSpawnModel`（子代理模型阶梯）。用户要求是
「让本插件决定 subagent 用的模型和推理强度，取代 DSH 自带的继承逻辑」，
并要求同时提供 `set_model` / `list_models` / `switch_preset` / `list_presets`
这类工具。

**决定**：

1. **决策模型只回答两个 0–1 分数，不直接挑路由。** 决策端点只有三种题型
   （choice / score / noul），没有自由文本。用 choice 让模型从几十条路由里
   挑，等于把 `provider/model` 当选项 key 塞进 criteria——小模型会拼错、会选到
   不存在的组合，而**拼错的代价是派生直接失败**（宿主 `resolveCallConfig` 会抛
   未注册 provider / UNSUPPORTED）。所以拆成：
   `capability`（能力需求）+ `depth`（思考深度）两个 score，加一个 `fidelity`
   安全否决（noul）。路由由本地的有序阶梯 `tierForScore` 映射，effort 由**该
   模型实际公布的清单** `effortForScore` 映射。

2. **能力与思考深度分开问，不合成一个分数。** 二者会分离：一次「照抄一段
   结论」是高能力但零思考；一次「把两个互相矛盾的口径算清楚」是低能力但深
   思考。合成一个分数会让其中一类必然被估错。

3. **两个钩子，一条队列。** 宿主的时序是死的：`tools/pre-execute` 拿得到
   完整任务但子代理还不存在；`agent/created` 子代理已存在（可以
   `agent.model.select()`）但载荷里没有任务内容。所以 `tools/pre-execute`
   判断并入队（按父会话 + `description` 配对），`agent/created` 取走并落地。
   **必须落在 `agent/created` 而不是 `agent/pre-step`**：循环在派发 pre-step
   **之前**就捕获了本步 selection（`preStep()` 第一行 `model.current()`），在
   pre-step 里 select 只能影响下一步——对只跑一两步的子代理等于永远不生效。

4. **并行派生按 label 配对，不靠 FIFO。** 宿主的 `create` 是并发执行的，
   `agent/created` 的到达顺序与工具调用发起顺序不保证一致；纯 FIFO 会把 A 的
   档位发给 B。子代理会话里宿主自己写的第一条事件
   `subagent/descriptor.label` 与派生调用的 `description` 逐字相同，用它配对。

5. **三类不介入的边界**（任一成立就完全不改，子代理照旧继承）：
   阶梯留空（默认）/ lead 在派生调用里显式给了 provider+model / 决策模型判
   keep 或降级。三条都落在「宁可不动」一侧：插件的判断是优化，不是正确性的
   必要条件。

6. **effort 取不到就省略，绝不猜。** 模型不公布 `reasoning.efforts` 时返回
   undefined 并**省略该字段**；硬塞一个不支持的 id 会让宿主抛
   `UNSUPPORTED_REASONING_EFFORT`，子代理直接派生失败。同理，查不到目标模型
   元数据时**完全不改**——不赌一条未经确认的路由。

7. **优先级：派生调用里的显式参数 > `set_model` > 决策模型 > 继承 lead。**
   `set_model` 的效果**不**取决于决策点的 off/observe/enforce：它是模型主动
   调用的工具，与「自动判断」是两条独立的路。覆盖按**父会话**存内存、不落盘
   ——「这个会话接下来派生的子代理用什么模型」是会话内的临时决定，写进
   config.yml 会让它变成下次启动的默认值。

8. **本版本不做 `switch_preset`。** 宿主的 `agentPresets.select()` 在会话开过
   turn 之后返回 `agent-preset/locked`，而插件无法改写 subagent 工具的
   `agent_preset` 参数（参数由模型给出）。所以切换 preset 只能靠「拦下这次
   调用 + 让模型带新参数重发」，那是与「技能选择」点同类的拒绝-重试模式，
   需要单独设计。本版本只提供只读的 `list_presets`。

**被否决的方案**：

- **让决策模型用 choice 直接挑 `provider/model`**：见第 1 条。拼错路由的代价
  是派生失败，而分数 + 本地阶梯把「判断」与「合法性」分开，合法性由本地保证。
- **在 `agent/pre-step` 里改路由**：见第 3 条。对本步无效，对短命子代理等于
  永远无效。
- **把阶梯写成结构化对象（嵌套 YAML）**：本插件的配置读取器只认标量与
  字符串数组（`lib/config-file.js`），嵌套对象读不出来。阶梯必须是能手写的
  部署知识，所以编码成 `provider/model[/effort]` 字符串数组。
- **阶梯末尾一律当 effort**：`provider/vendor/model`（第三方聚合路由）与
  `provider/model/effort` 语法同形。按位置切会把前者读成「model 叫 vendor、
  强度叫 model」——一条根本不存在的路由。改为**只有末尾是已知 effort id
  时才当强度**（`EFFORT_RANK` 的键）。
- **纯 FIFO 配对**：见第 4 条。

**验证**（随 lib 改动一同落地）：

- `node --test test/`：772 项全绿，其中新增 `spawn-model.test.js`（22 项纯函数）
  与 `spawn-adapter.test.js`（24 项接线行为，逐个断言「是否调用了 select」——
  三类不介入都不会抛错，只表现为「用了和 lead 一样的模型」，因此必须对着
  副作用断言而不是最终路由）。
- `node scripts/verify-wiring.mjs`：新增六个 Config 键、三个工具注册、以及
  「缺 llm / tools 服务的宿主仍不抛」共 16 项检查。
- 用**宿主自己的 `defineTool`**（从安装目录解析真实 `@deepseek-ai/dsh-tools`）
  校验三个工具的 schema 并实际执行，确认宿主的参数方言与 output schema 子集
  都接受。
- 端到端跑通：`tools/pre-execute` 判定 → `agent/created` 落地，日志输出
  `子代理 C1 路由 lead/lead-model → cheap/cheap-model @ high（来源：决策模型）`。

**教训（写进 `docs/lessons/subagent-model-timing.md`）**：宿主里「子代理已经
存在」与「子代理的任务已经可见」发生在**两个不同的时刻**，而改模型只在前一个
时刻有效。任何想「按任务内容给子代理选模型」的实现，都必须自己把这两半接
起来——并且要用会话里持久化的 label 配对，因为并发创建不保证顺序。

## DEC-060 冷启动尾延迟：预算抬到 20s、只对超时/网络错误重试一次、冷却改半开（2026-11-13）

**背景**：用户报「官方文档页点『发送请求』永远返回 200，但在插件里配好同一个
provider 点『测试』大约 2/3 会报错」。同一个端点、同一把 key，一边 100% 成功，
一边三分之二失败——这个反差必须解释清楚，否则任何「再点几次试试」的回应都只是
把用户推回随机。

实测（当时的默认预设，模型
`startlux-decision-v1.1-27b-autothink`，生产遥测 2573 次请求 / 358 次降级）：

| 场景 | 实测延迟 |
|---|---|
| 闲置 110 秒后首发 | **7.4–15.9 s**（服务端冷启动尾延迟） |
| 焐热之后 | 1.0–1.3 s |
| 首发被掐断后的第二发 | 1.1–1.7 s，**4 组独立实验一致** |
| `thinkMode: never` / `auto` | 约 1.9 s / 约 7.2 s |

成功请求延迟分布（n=2215）：<1s 36.1%、1-2s 31.8%、2-4s 18.3%、4-6s 8.8%、
6-8s 5.0%、**≥8s 0%**。最后那个 0% 是最有欺骗性的一格：不是没有慢请求，而是
慢的那些全被 8 秒预算掐掉了，根本没资格进入「成功」样本。

**根因是四层叠起来的，不是一层**：

1. **冷启动尾延迟被 8 秒预算截断**。闲置约 110 秒后的首发要 7.4–15.9 秒，
   而预算 8 秒——首发**稳定**落在预算线之外。这是「偶发失败」的错觉来源：
   它其实是确定性的。
2. **服务端 5xx 是服务商侧的问题，本地改不了**。响应体是服务商内部错误：
   `{"error":"Task request failed"}`、
   `{"error":{"message":"Database error, please contact the administrator
   (request id: …)","type":"new_api_error"}}`。带 request id 的错误说明请求
   已经进了对方的业务层，本机配置、key、地址全都无关。
3. **network-error 是链路层**。全部是 `fetch failed`，延迟 5004–5557 ms；本机
   DNS 解析到 198.18.0.145（Clash fake-IP），说明链路被本机代理接管过。
4. **cooldown 是放大器**。连续 3 次失败进入 60 秒全黑，而一次抖动往往 3 秒就
   恢复——「3 秒的服务端抖动」被放大成「60 秒完全不工作」，冷却期间的请求以
   0–1 ms 计入降级（遥测里 cooldown 记录的耗时全部是 0 或 1 ms：请求根本没
   发出去），把一次小故障记成一串大故障。

**「2/3」这个数字是采样偏差，不是端点属性**。真实降级率是 **13.9%**
（2573 次请求 / 358 次降级）。358 次降级的构成：timeout 83、network-error 84、
http-5xx 95、cooldown 93、caller-aborted 2、429 1、502 1、530 2。而「点测试」
是手动触发的，人点它的时机永远是「刚想起来 / 刚改完配置」——也就是端点**闲置
了一段时间**之后。每一次点击都是一次冷启动首发，等于永远在延迟分布最右端采样。
2/3 是「只在最差点采样」的产物。

**决定**：

1. **`timeoutMs` 默认 20000**。代码里的 `DEFAULT_TIMEOUT_MS` 本来就是 20000，
   只有 `config.example.yml` 还写着 8000——模板与代码不一致本身就是 bug。
   20 秒覆盖实测 7.4–15.9 秒的冷启动区间，且仍在「用户可感知的等待」之内。
2. **仅对 `timeout` / `network-error` 重试一次（`retryAttempts: 1`）**，
   总预算封顶 `min(2 × timeoutMs, 30s)`。4xx 是配置错（地址 / 模型 / key）、
   5xx 是服务端故障，重试只是多烧一次额度、拿回同一个错误。这与 DEC-002
   「**只有 404 才换路径**，400/401/5xx 不换」是同一条哲学：**只重试那些
   「再来一次可能不一样」的失败**。实测支撑：首发被掐断时服务端其实已经被焐热，
   第二发 1.1–1.7 秒必中。
3. **冷却改半开 + 指数退避**（`cooldownProbeMs: 10000`）。冷却期内每隔
   `cooldownProbeMs` 放行一次试探请求，成功即彻底恢复；冷却时长随连续失败次数
   指数增长，封顶 `10 × cooldownMs`（即 `cooldownMs` 是**首轮**时长，不是上限）。
   目的是让「一次抖动」只换来「一次抖动」，而不是 60 秒全黑。
4. **测试按钮有独立的 20 秒预算（总预算封顶 35s），且走同一条 `fetchFn` 路径**。不与正常决策
   共享预算（否则试探会被主预算连坐），也不另开一条旁路（否则它测到的不是
   用户实际走的那条链路）。失败沿用同一套分类（timeout / network-error /
   http-5xx），遥测里能直接按 detail 判读——错误分类必须**可执行**：看到
   `cooldown` 就知道「等」，看到 `http-500` 就知道「等或换 provider」，
   看到 `timeout` 才知道「抬预算」。
5. **不引入 undici 依赖做代理支持**。给 Node fetch 设 `HTTPS_PROXY` 环境变量
   是**无效的**（实测反而变成 `UND_ERR_CONNECT_TIMEOUT` 10.5 秒 + 连续
   ECONNRESET，比不设更差）；Node 26 的 `NODE_USE_ENV_PROXY=1`（或
   `--use-env-proxy`）才真正生效，实测某次 4001ms → 1949ms。但**在冷启动场景
   代理并不稳定优于直连**：同一次实验 8030ms（代理）vs 6035ms（直连）。
   收益不稳定 + 打破本插件的零运行时依赖约束，两件事一起否掉这个方向。
   改为**文档化** `NODE_USE_ENV_PROXY=1` 作为诊断手段——它是环境相关的排查
   工具，不是修复方案。

**被否决的方案**：

- **加 undici 的 `ProxyAgent`**：打破零依赖（本仓库刻意让 `lib/providers.js`
  能在裸 Node 下跑单测，连宿主的 peer 包都自己复刻而不引入），而实测收益
  不稳定甚至为负。为一个不稳定的收益付一个确定的架构代价，不划算。
- **对 5xx 也重试**：5xx 是服务商侧故障，重试烧的是项目方自掏的免费额度，
  拿回同一个 `Task request failed`。免费额度不是无限资源，省着用是义务。
- **把 `timeoutMs` 提到 60s 以上**：能覆盖一切冷启动，但 60 秒的等待已经超出
  用户可感知的上限——那时候用户早就以为卡死了。**一个「最终会成功但用户已经
  放弃」的预算等于失败**；正确的做法是 20 秒预算 + 一次重试，用两次机会覆盖
  冷启动，而不是用一次长等待赌运气。

**预期效果**：降级率从 **13.9%** 降到预计 **3–5%**（剩余部分主要是服务端
5xx 与真实链路故障，两者都不是本地能消除的）。「点测试」的体验变化最大——
它原本 100% 采在冷启动首发的点上，现在首发有 20 秒预算、被掐断还有一次重试。

**验证**（随 lib 改动一同落地，本条只记录决策与依据）：

- `timeoutMs` 默认值与模板一致（20000），`retryAttempts` / `cooldownProbeMs`
  三个键在 `config.example.yml` 与 `lib/index.js` 的配置 schema 里同名同义。
- 重试只发生在 timeout / network-error 两条分支上；4xx / 5xx 分支逐字未变。
- 冷却的半开试探不会绕过 fail-open：试探失败仍然降级放行，绝不阻塞用户。
- 遥测里 `cooldown` 降级的耗时应当从「0–1 ms 的成串记录」变成零散单条。

**教训（写进 `docs/lessons/cold-start-timeout.md`）**：「同一个端点浏览器 200、
Node 报错」不是「Node 不行」，而是四类失败（超时 / 网络错误 / 5xx / 冷却）被
混成了同一句「报错」，而这四类的修复动作完全不同。判别的第一步永远是看耗时：
0 ms = 请求没发出去，预算线整数值 = 被自己的预算掐了，5 秒上下 + `fetch failed`
= 链路层，带 request id 的 JSON = 服务端自己的问题。

## DEC-059 圆环不再自绘读数行：图型自己的读数气泡已经够用（2026-11-11）

**背景**：用户指出——「按决策点分账 在鼠标 hover 的时候，不必再在 chart 下面增加
显示一行说明，因为 chart 已经支持互动了」。

**为什么之前会多出那一行**：DEC-055 把统计页的图表换成了 microcharts 的
**交互入口**（`/interactive`）。交互入口自带两样东西：高亮当前数据点，以及一个
读数气泡（`.mc-spark-readout`，在图的上方浮出，内容是「工具授权 75%, 120」）。

但当时对走势图（Sparkline）来说，库的读数气泡只给数值（「120」），没有给**这一格
是哪个桶**（「14时」）。于是走势图那边补了一个自绘读数行——那是对的，库里确实
没有这句话可说。

而圆环不需要这一步：库的圆环读数气泡里**名字、占比、次数全都有**
（`shareAt(label, share, value)`），颜色 ↔ 名字 ↔ 数字在同一个气泡里就对齐了。
所以那一行自绘读数是**纯粹的重复**：同一件事说两遍，还多占一行版面；两处措辞
稍有差异（自绘行写「120 次请求」，气泡写「120」），读者会以为是两个不同的数。

**做法**：删掉圆环那一行自绘读数，以及它带来的全部附属物：

- `renderPointDonut` 里 `MicroDonut` 的 `onActive` / `onSelect` 回调不再往下传
  （图型内部的读数不需要外传）；
- `renderPointDonut` 里 `options.readout()` 这个插槽整个删掉（它只有圆环在用）；
- 组件里 `donutReadout` / `setDonutReadout` 这份 useState 删掉，连同它经 props
  进 `renderStatsTab` 的那条链路；
- 词表里的 `"次请求"` 条目删掉（唯一消费者就是那一行的单位标签）。

**刻意没动的**：

- **走势图的读数行保留**。库的气泡只给数值，不给桶标签；走势图要显示的是
  「14时 · 128 次」，那句话库里说不出来，自绘那一行是必需的。这条与本决策
  互为对照，测试里也钉住了两边。
- `S.chartReadout` 样式常量保留（走势图还在用）。
- `chartBox` 的「第三个参数只能是样式对象」防御保留（DEC-056 的真机事故，
  走势图的读数仍然经过它）。
- `options.readout` 机制本身保留（`renderTrend` 仍在用）。

**验证**：

- 新增两条回归守卫：一条钉住「圆环不再有自绘读数行」（且不接 onActive/
  onSelect/readout），一条钉住「走势图的读数行仍然在」。
  反向验证过：把自绘读数重新塞回去，第一条**确实会红**——不是空跑。
- 全套 **669 项通过**。

**取代 DEC-055 的一部分**：DEC-055 说「图表接入 hover 读数」，其中走势图部分
仍然成立；**圆环自绘读数行**的部分被本条取代。

## DEC-058 走势图把「还没到的时间」画成淡色虚线（2026-11-11）

**背景**：用户原话「走势的折线图显示的统计周期包含了未来。未来部分的颜色粗细风格
和过去的完全一致，是否可以采用淡一些的颜色，以及使用虚线而不是实线，以便用户更
清晰地了解时间分布？」

**根因（口径问题，不是画法问题）**：`resolveRange` 给的区间上界常常落在未来——
`today` → 次日 0 点、`week` → 本周末、`month` → 月末、`year` → 年末。`bucketKeys`
又刻意生成**连续**的桶（见 DEC-052 那条「空桶补 0」），于是序列尾部有一批值恒为 0
的桶。**同样画成实线的 0，此时有两种互相矛盾的含义**：「这段时间真的没有请求」
与「这段时间还没到」。图上无法区分，读者会把后者的平线读成前者——这是本插件在
统计口径上反复强调的那条原则（0 与「无数据」不是一回事）在时间维度上的同一个坑。

**决定**：

1. **未来段由服务端算好一个下标下发**，前端不做任何时间运算：
   `series.nowIndex` = 第一个「还没开始」的桶的下标。判定看**桶起点**：
   `bucketStartMs(key) > now` 才算未来（严格大于）。**正在进行的那个桶算过去**
   ——它已经有真实数据了，按桶终点判定会把它划进未来段，图上最后一段真实折线被
   画成虚线，读者以为「还没发生」，其实那就是刚刚发生的事。
   全过去 → `buckets.length`；全未来 → `0`；空序列 / 任一非法键 → `buckets.length`
   （非法键时**整段放弃**而非停在出错位置：返回出错位置等于把「说不清」画成
   「还没发生」，会凭空造出一段假虚线。宁可没有虚线，不可造假）。
2. **过去段照旧交给库，未来段自己画**：交给 `Sparkline` 的 `data` 在未来索引处置
   `null`——库把非有限值当断点，实线自然停在边界；同时 hover 与键盘漫游的候选点
   集合只剩过去的桶，**自动跳过未来的桶**（没发生的时间不该给出「0 次」的读数，
   这正是本次要修的那个误读）。虚线段由我们在 `children` 里塞一条
   `<path data-mc-ink="muted">`。
3. **线型复用库已有的 token，不硬编码颜色**：vendored 样式里
   `:where(.mc-root [data-mc-ink=muted]){fill:none;stroke:var(--mc-neutral)}` 且
   `:where(.mc-spark-interactive [data-mc-ink=muted]){stroke-dasharray:1.5 2}`；
   本插件的主题覆盖把 `--mc-neutral` 接到 `--dsw-alias-label-tertiary`（淡色），
   muted 又**没有**设 `stroke-width`（库只给 `[data-mc-ink=data]` 设 `--mc-sw`），
   线宽因此从 1.5 降到默认 1。**淡色 + 虚线 + 略细**一次满足，深色 / 浅色主题与
   forced-colors（muted → GrayText）都自动成立。硬编码颜色会在深色主题或高对比
   模式下变成看不见的线。
4. **`domain` 与 `maxPoints` 必须由我们显式传**：值域按**原始序列**算（未来那个 0
   照样参与缩放），否则库拿 null 化之后的序列自己算，过去段的坡度会随「后面挂了
   几格未来」被偷偷改掉——那比虚线缺席严重得多。`maxPoints` 只有存在未来段时
   才钉成桶数：库默认 200 会做 min/max 抽稀，长区间（year + 日桶 = 365 格）上
   虚线与实线的顶点就不再逐桶对应，会错开好几天。没有未来段时不传，保持旧行为。
5. **坐标系必须逐位复刻库的内部布局**：pad=2、按**全长**排 x、按值域排 y、坐标
   保留 2 位小数、null 处切子路径且每段各起一个 `M`（分隔符是 `" L"`）。复刻错了
   不会报错，只会错位。所以 `lib/client.js` 为此导出 `sparkTrendGeometry` /
   `sparkTrendPath` / `sparkDomain` / `sparkFutureIndex`，由
   `test/client-charts-chunk.test.js` 拿**同一份 vendored 产物**渲染 Sparkline，
   把库自己算出的 `d` 与我们算的**逐字符**比对。将来重跑
   `scripts/build-microcharts.mjs` 升级 microcharts、库改了 pad 或抽稀规则，
   这条立刻红，而不是让用户先看到错位的线。
6. **旧响应完全不受影响**：`nowIndex` 缺失 / 非整数 / 越界 / 为 0 一律当作「没有
   未来段」，`data`、`domain`、`maxPoints` 全部原样——这是向后兼容的底线。

**文案**：走势区块在有未来段时才多一行「虚线段是区间内还没到的时间，不计入读数。」；
无障碍摘要补「（虚线为未来 N 个桶，尚未发生）」——读屏用户看不见线型，虚线的含义
只能写进摘要里。两处都登记进了词表（`test/i18n-coverage.test.js` 盯着）。

**测试**：
- `test/stats-series.test.js` 新增 11 项：`bucketStartMs` 与 `bucketKey` 互逆
  （含 23 点 / 月末 / 跨年）、严格大于的边界两侧（13:59:59.999 → 14、
  14:00:00.000 → 15）、全过去 / 全未来、天与月粒度、空数组 / 乱码键 / 坏 now
  不抛异常、`aggregate` 下发形状。
- `test/client-ui.test.js` 新增 2 项：有未来段时 `data` 置 null 且虚线首尾顶点
  精确落在 `{x:130,y:32}` → `{x:258,y:2}`；以及 9 种退化输入（缺失 / 越界 /
  负数 / 0 / NaN / Infinity / 小数 / 字符串 / null）全部退回旧行为且摘要不提虚线。
- `test/client-charts-chunk.test.js` 新增几何锁定：我们算的 `d` 与真实 vendored
  库算出的 `d` 逐字符相同（含 NaN / Infinity / undefined 断成四段那条）。

**验证**：`node --test "test/*.test.js"` → 684 项全过；另用独立脚本让真库与我们
的几何函数在小时桶 / 日桶 / 负值 / 无未来段 / 全未来五种输入上比对，实线顶点
逐位一致、虚线起笔点与实线末点重合、虚线确实渲染进 SVG。

**补充（同日复检，修一处说明行与图不一致）**：说明行的判据原先只看**区间**的
事实（`seriesFutureCount > 0`），但虚线是否存在是**图**的事实。区间全零时
（例如本月一条记录都没有、`nowIndex` 仍指向月末），`renderTrend` 会直接返回
「本区间没有数据」占位——屏幕上根本没有图，说明行却照样渲染出一句「虚线段是
区间内还没到的时间」，去解释一个不存在的东西。修法：加 `trendHasData` 前提
（判据与 `renderTrend` 里那个 `hasData` 逐字相同），说明行必须跟着图走。
`test/client-ui.test.js` 新增一例钉住（全零区间既要有「没有数据」占位、又
不该出现虚线说明）。

另：曾担心 `year` + 日桶（366 点）时 `stroke-dasharray:1.5 2` 密到读不出虚线。
实测该担心不成立——`pickBucket` 给 `year` 的粒度是**月桶（12 个）**，不是日桶；
真实最密场景是 59 天自定义区间（60 个日桶，每桶约 4.3px，仍有 1.24 个虚线
周期），虚线清晰可辨。故不为此另写 CSS，保持「纯 ink 方案」。

## DEC-057 DEC-044 入场动画：时长翻倍 + 新增行背景色淡出（2026-11-11）

取代：DEC-044 第 4 条里 `S.decisionsRowEnter` 的 `300ms` 与
`from{opacity:0;transform:translateY(-4px)} to{opacity:1;transform:translateY(0)}`
这两处口径。keyframes 名、`both` 填充、只给新增行、首屏不动画、减弱动效不播、
幂等注入、新增判定放取数、换会话清基线等**其余约定一字未动**；DEC-044 条目按
append-only 规则原样保留（它正文里那几处 `300ms` 是当时的历史值），失效由本条声明。

**背景**：用户原话「DEC-044 的动画太快了……1. 动画效果 duration 延长一倍；
2. 增加 row background color 动画：新增 row 自带不同的 background color，在整个
动画过程中逐渐改变为默认 color」。

**决定**：

1. **时长 300ms → 600ms**（翻倍）。`S.decisionsRowEnter` 仍是一条
   `animation: dsh-decision-row-enter 600ms ease-out both`，不拆两段、不加延时、
   不加配置键、不升版本（沿用 DEC-044「不新增配置键、不升版本」）。
2. **在 `@keyframes` 里加 `background-color`**：`from` 帧给新增行一层靛蓝高亮
   `rgba(99,102,241,.28)`（与配置页 active 的 `rgba(99,102,241,.28)` 同一个语义
   色），`to` 帧褪到同色相 `rgba(99,102,241,0)`——即行默认的「无背景色」。颜色
   与 opacity / 位移走同一条 `from→to`、同一段 600ms，于是「逐渐改变为默认 color」
   正好铺满整个动画过程。

**为什么高亮只写在 keyframes、不写成行内联 `background`**：`DECISION_ROW_ENTER_CSS`
注不上（无 `document` / CSP 拦 `<style>`）时，浏览器找不到同名 keyframes，整条
`animation` 失效；此时若高亮是内联样式，行会**永久卡在一层底色**（要到下一次轮询
才被覆盖）。放进 keyframes 则随动画一起失效，行照常按默认背景出现。这与 DEC-044
「注不上就是不动画、行照常出现」是同一个失败方向，不能破。

**为什么 `to` 用 `rgba(99,102,241,0)` 而不是 `transparent` 关键字**：部分引擎把
`transparent` 当 `rgba(0,0,0,0)` 做非预乘插值，靛蓝 → 黑透明中途会透出灰调；
同色相 alpha=0 是纯 alpha 淡出，浅色/深色主题、各浏览器都不偏色，且 alpha=0 与
「无背景色」视觉等价——正是用户说的「默认 color」。

**只碰展示层**：背景色不牵动盒尺寸，不碰 `decisionsScroll` 的重排（沿用 DEC-044
「简单动画、不碰盒尺寸」）；5 秒轮询、新增判定、`newIds` / `seenIdsRef` 链路不动。

**验证**：`test/client-decisions-view.test.js` 仍 52 项。复用 DEC-044 那 7 项入场
动画用例：「要有明确时长」断言 `300ms` → `600ms`；在 keyframes 注入用例补三条——
`from` / `to` 两帧都带 `background-color`、起始色 ≠ 默认色、`to` 帧收敛到 alpha=0
（透明）。注释里残留的 `300ms` 同步改为 `600ms`。

## DEC-056 修「点统计页整页白屏」：读数元素被当成样式对象展开（2026-11-10）

**背景**：用户报告——「你肯定改错东西了，设置里点击 `统计与对比` 后，整个配置部分
（包括配置 tab）都消失了」。

**根因（真机事故，已复现并证实）**：

上一轮给走势图加 hover 读数的写法是：

```js
return chartBox(
  `trend/${options.label}`,
  h(charts.Sparkline, { ... }),
  typeof options.readout === "function" ? options.readout() : null,  // ← 第三个参数
);
```

而 `chartBox(key, children, extra)` 的第三个参数是**样式对象**：

```js
style: { ...S.chartBox, ...(extra ?? {}) }
```

于是那个 React 元素被**展开进了 `style`**，产生 `{ display:'inline-flex',
type:'div', props:{}, children:[...] }` 这样的畸形样式。React 设置样式时遇到
对象值直接抛 `TypeError`：

```
The style prop expects a mapping from style properties to values,
got an object for key "props"
```

React 在渲染期抛异常就会**卸载整棵组件树**——所以用户看到的不是「统计页坏了」，
而是「连配置 tab 一起消失」。这个现象正是根因的直接证据：**异常发生在统计页
渲染内部，但 React 的崩溃范围是整棵树**。

**为什么测试没抓到**：测试用的是图表替身（`chartsFixture`），且 `readout` 只在
真实数据 + charts 非 null 时才被调用；更关键的是，测试桩的 `h()` 不做任何样式
校验，展开出来的畸形对象被原样存进 `props.style`，没有任何断言去看它。

**修法（三层）**：

1. **改正写法**：读数作为图表的**兄弟节点**，放进一个外层 `div`，不再走
   `chartBox` 的第三个参数。
2. **`chartBox` 加防御**：第三个参数若带 `type` / `props` / `$$typeof`（即它是
   React 元素而不是样式对象），打一条英文警告并**忽略**它。实测：传元素进去后
   `style` 保持 `{display:'inline-flex'}` 干净、不再污染页面。这条防的是「同一类
   错误再次发生」——任何把非样式对象塞进第三个参数的调用都不会再拖垮整页。
3. **统计页加保护壳** `safeRenderStatsTab`：用 try/catch 包住整页渲染，异常时
   **把错误消息与完整堆栈显示在页面上**，而不是白屏。理由：统计页数据全部来自
   服务端（`/stats` 形状随版本变），一条缺字段的记录就可能让某张图崩掉——这种
   情况会一直存在，必须让它降级而不是炸掉整棵树；而白屏对用户毫无信息、对我们
   更是零线索（Console 里往往只有一句 `The above error occurred in…`）。

**验证**：
- 用真实数据 + 真实 charts 分块渲染统计页，四个区块（走势 / 横向对比 /
  按决策点分账 / 裁决构成）全部出现，未触发错误保护。
- `chartBox` 防御单测：传 React 元素 → 打警告、style 干净；传普通样式 → 正常合并。
- 新增回归守卫测试：遍历统计页渲染树，断言任何节点的 `style` 里都**不能**出现
  `type` / `props` / `children` / `$$typeof` 这些来自 React 元素的键。
- 全套 **667 项通过**，`verify-wiring` 通过。

**教训（已写进 DECISIONS 以便下次避免）**：给渲染辅助函数加「可选参数」时，
必须确认那个参数位的**语义**（是样式？是子节点？是回调？）。`chartBox` 的第三个
参数叫 `extra`，名字中性而实际是样式对象——这种命名本身就是坑。以后这类辅助函数
的参数名要写清类型（`styleExtra`），或者干脆只接受一个 options 对象。

## DEC-055 图表改用 microcharts 的交互入口（/interactive），并接入 hover 读数（2026-11-10）

**背景**：用户指出一件事——「这些图表都不能交互，但是 microcharts 是允许交互的，
请你查看问题」。

**根因**：microcharts 的每个图型都有**两个入口**，我之前一直只用静态的那个：

| 入口 | 例子 | 能力 |
|---|---|---|
| 静态 | `@microcharts/react/sparkline` | hook-free、零客户端 JS、**完全不可交互** |
| 交互 | `@microcharts/react/sparkline/interactive` | hover 读数 / 十字线 / 点选钉住 / 键盘漫游 |

也就是说，**不是「交互坏了」，而是「用的是没有交互的那个版本」**。106 个图型
全部有交互入口（`exports` 里每个图型都成对出现），只有静态版是「一张不会动的图」。

**为什么这个差别很要紧**：趋势图有几十个点，静态版既不能指着某个点问「这是多少」，
也不能键盘访问——那基本是一张装饰画。裁决构成条静态版也无法指出「哪一段是 ask」。

**决定与验证**：

1. **全部改用 `/interactive` 入口**（构建脚本 `scripts/build-microcharts.mjs`）。
2. **交互版仍只依赖 react**：实测全部 106 个交互入口的产物里只有
   `require("react")`（多几个同目录的相对引用，不是外部依赖），所以
   「宿主只保证 react」这条硬约束没有被破坏。交互版多用的 hook 是
   `useSyncExternalStore` / `useLayoutEffect` / `useMemo`。
3. **宿主满足这些 hook**：宿主是 React 18.3.1（从 app.asar 的 renderer bundle 里
   读到的版本号），`useSyncExternalStore` 自 React 18 起就提供，宿主 bundle 里
   还带 shim 回退。
4. **接入 hover 读数**：`onActive`（移过）/ `onSelect`（点选钉住）把当前点回传，
   界面在图下方显示「时间 · 数值」。没有它，交互就只剩一根会动的线——读者看到
   高亮圆点，却不知道那个点是多少。
5. **给走势图喂时间标签**（`labels` 数组）：交互版默认念「第 7 个点」，
   喂了桶标签之后念「13时」。桶键 `2026-11-10T14` 在 260px 的 viewBox 里放不下，
   因此按粒度缩成「14时」「10日」「11月」（见 `shortBucketLabel`）。
6. **圆环与构成条同样接入**：hover/点选某段时那一段会高亮，并报出它的占比与数值。

**代价**：产物从 24.8 KB / gzip 11.2 KB 涨到 68.0 KB / gzip 23.5 KB。仍是按需下载的
分块，不进首屏。

**过程中修掉的三个真实问题**：

1. **块注释里的 `*/` 提前闭合了注释**：注释里写 `**/interactive**` 时，`*/`
   正好闭合了 JSDoc 块，后面所有内容变成代码——chunk 直接语法错误、加载失败。
   改成不带 `*/` 的写法。
2. **CSS 里的反引号破坏了外层模板字符串**：产物用模板字面量拼接时，
   `JSON.stringify` 出来的 CSS 里含反引号（CSS 注释里有 `[data-mc-ink]`）会提前
   闭合模板。改为**用数组 join 拼装**（头 + 产物 + 尾），不再把第三方内容
   嵌进模板字面量。
3. **交互读数状态又踩了跨作用域的坑**：`trendReadout` 定义在组件里，却被
   组件**外部**的 `renderStatsTab` 直接引用 → `ReferenceError` → 整页崩掉。
   这与上一轮 `hiddenPoints` 是同一类错误，这次一次把两张图的读数都改走 props。

**验证**：
- 新增 `test/client-charts-chunk.test.js`（5 项）专门盯**构建产物**：语法正确、
  只依赖 react、注册协议正确、导出全部图型 + 样式、**交互层真的挂上了**
  （`data-mc-host` / `tabindex="0"` / `aria-live`）、CSS 具备图形可见性所需规则。
  这条测试能挡住「悄悄退回静态入口」——实测把产物里的 `data-mc-host` 改掉，
  该用例立刻变红。
- 测试桩补上 `useLayoutEffect` / `useMemo` / `useSyncExternalStore`：原来的桩
  只有 `useState`，静态版一切正常，**交互坏了这件事在测试里根本不会暴露**。
- 真实浏览器端到端：在 Chrome 里用 `PointerEvent` 扫过走势图，`onActive` 触发
  **6 次**，最后一次回报 `{index:5, value:7}`，与最后一个数据点一致；截图可见
  十字线、高亮端点与读数气泡（「12」）以及图下方的「13时 → 12」。
- 全套 666 项通过，`verify-wiring` 通过。

## DEC-054 圆环图例可点击隐藏；横向对比改为自绘排序条（2026-11-10）

用户报的两个问题，都是「图看起来没问题，但其实没传达信息」那一类。

### 一、圆环图例可点击，隐藏后重新归一化

**背景**：用户原话——「决策点 的每个项目可以点击来改变是否在饼状图里参与显示，
这样`工具调用`这种常年 95% 占用以上的决策点可以不参与柱状图绘制方便查看其他决策点的相互比例」。

**决定**：

1. **图例项做成 `<button>`**（不是带 onClick 的 div）：它是可操作控件，键盘用户必须
   能 Tab 到、Enter/Space 触发，读屏软件也要念成「按钮」。
2. **占比的分母跟着可见项走**。这是功能的意义所在：排除「工具授权」之后，剩下的点
   重新归一到 100%，彼此比例才看得清。若分母始终用全量总和，隐藏后留下的是几个
   2%、3% 的小数——比例关系依然读不出来，功能等于没做。同时把「被隐藏的部分占全量
   多少」单独写在图下方，免得读者以为看到的就是全集。
3. **颜色按决策点 id 固定，不按可见顺序**。这是本功能能不能用的关键：若颜色跟着
   「第几个可见项」走，隐藏掉第一名之后，原本第二名的颜色会顶到第一位——每点一次
   整张图换一套配色，读者无法在两次操作之间比较。实现上预先按**完整列表**的索引
   给每个 id 分配 `--mc-cat-N`，再通过 `colors` 显式传给图型。
4. **存「被排除的」而不是「被选中的」**。默认全显示，用户点掉不想看的那一个。
   若存「被选中」，区间换了、决策点集合变了时默认值会变成「什么都不显示」——
   一屏空白，而不是一份正常的图。
5. **全部隐藏时不画空环**，改为提示「所有决策点都被隐藏了，点击下面的图例可以重新显示」。
   空环会被读成「这段时间没有数据」，而真相是用户的排除操作——两者行动建议完全不同。

**修掉的一个真实 bug**：第一版把 `hiddenPoints` 定义在组件里，却在**组件外部**的
`renderStatsTab` 里直接引用，渲染时抛 `ReferenceError: hiddenPoints is not defined`，
表现为整页崩掉（而不是圆环不显示）。改为走 props 传递。

### 二、横向对比的柱状图「只有白色，没有文字，没有比例，没有不同颜色」

**背景**：用户原话——「横向对比（provider × model）的横向柱状图只有白色，没有文字，
没有比例，没有不同颜色」。

**根因**：第一版用的是 `charts.MiniBar` 横向模式。实测这个用法根本表达不了这层信息：

- **不画任何标签**：`label` 只有纵向的 `"max"` 一种，横向没有；
- **不能按条上色**：所有条共用同一个 `color`；
- **不能拼成对齐的图**：给单条数据配 `domain` 后，三条不同数值画出来都是**满宽**
