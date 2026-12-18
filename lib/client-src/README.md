# lib/client-src —— 前端 bundle 的可编辑分片

`lib/client.js` 是**构建产物**，不要直接编辑它。真正的源码在这个目录里，按职责
切成若干分片；`scripts/build-client.mjs` 把它们按文件名前缀顺序拼回
`lib/client.js`。

## 为什么要这么拆

宿主把 `client.js` 当作**单文件浏览器 bundle** 直接加载
（`window.__ModuleLoader__.load({ factory })`）。factory 里的 `require` 只解析
shell 的共享模块表，**加载不了本包的其它源文件**——所以源码可以拆开写，下发给
浏览器的产物必须仍然是一个文件。

这与 `lib/client.config.css` / `lib/client.config-controls.js` 是同一套路
（见 DEC-051）：可编辑源单独放，构建期拼进 bundle。这里把范围从「CSS 与控件」
扩展到整个 bundle。

## 改代码的流程

1. 编辑 `lib/client-src/NN-name.js`；
2. 跑 `node scripts/build-client.mjs` 刷新 `lib/client.js`；
3. 提交两者（CI 的 `node scripts/build-client.mjs --check` 会拦住忘记第 2 步的提交）。

样式与行渲染仍然有各自的可编辑源，构建脚本会用它们**覆盖**分片里的对应内容：

| 可编辑源 | 覆盖位置 |
|---|---|
| `lib/client.config.css` | `CFG_SECTION_CSS = \`...\`` 模板字符串正文 |
| `lib/client.config-controls.js` | `// BEGIN … END CONFIG CONTROLS` 之间的正文 |

因此改样式**不要**改分片里的那一大段 CSS，改 `client.config.css`。

同理，**行的容器与「整块禁用」这种跨行的结构**住在 `client.config-controls.js`：
`configRow`（一行）与 `localConfigBlock` / `lockConfigControls`（一组行，DEC-103
用它在免费模型生效时把本地配置整块锁上）。它是渲染边界上的唯一入口，新增控件
自动被 `.de-cfg__local` 的锁定覆盖，不必回分片里逐个写 `disabled`。

## 分片约定

- 文件名 `NN-<职责>.js`，两位数字前缀决定拼接顺序，必须唯一且连续可比
  （重复前缀会让顺序取决于文件系统，构建脚本直接报错）。
- 分片是**原 bundle 的字符区间切片**，拼接是纯连接、不做任何空白规整；每片必须
  以换行结尾。
- 每片不超过 500 行（AI_CODING 的文件尺寸预算）。新增逻辑放对应职责的分片，
  不要把一个分片重新养大。
- 分片之间共享同一个 factory 作用域：`const` / `function` 的可见性照旧，但
  **不能**在声明前使用（TDZ）。顺序即语义，重排会让代码在声明前被引用。

## 顺序一览

| 前缀 | 职责 |
|---|---|
| 01 | bundle 头、factory 入口、共享常量 |
| 02–06 | i18n 词典（配置页 / 统计页 / misc / 服务端标签 / 模板） |
| 07 | i18n 运行时（语言探测、`t` / `tr`、`h`、`useLang`） |
| 08–09 | 样式注入工具、图表分块加载 |
| 10–13 | 内联样式表 `S` |
| 14 | 审批卡命令归纳规则（与 `lib/approval-detail.js` 逐字同源） |
| 15–17 | 配置值同步、地址校验、决策表排序 |
| 18–21 | 审批详情视图、决策历史视图 |
| 22–25 | 图表几何与图型封装 |
| 26–29 | 统计页 |
| 30–33 | 配置页：状态、保存、动作、分组元数据（30 同时承载共享的 `segmentedControl` 渲染入口与滑块索引变量，DEC-143） |
| 34 | 配置页：免费模型通道选择器（DEC-099，多通道测速结果 + 手动固定） |
| 35–38 | 配置页：四个分组的正文（各是一个一级 tab 的内容） |
| 39 | 配置页：整体渲染（六个 tab 栏 / 共用的外壳） |
| 40 | 配置页：任务档位 tab 的正文（`renderTaskTierTab`，函数在组件闭包外，只通过参数拿数据；模型组为宿主模型目录的点选列表（DEC-122），思考强度内联显示（DEC-124），隐藏模型标出且不可新选、置信门槛输入（DEC-126），turn-tool 解释走逐段模板（DEC-127），三档模型组收进 segmented control 分页展示（DEC-142）） |
| 41 | 配置页：自定义 provider 列表编辑器的纯函数与节点构造 |
| 42 | 配置页：任务档位页的思考强度与状态呈现——`effortPill`、`renderInvalidRoutes`、探测/回流动作与额度耗尽冷却（DEC-128/129/138）；在 factory 闭包内、组件函数体外，`h` / `t` 必须显式传参 |
| 43 | 配置页：任务档位三档元数据、判定时机文案、segmented control 与分页属性（`taskTierSegmentedControl`、`taskTierPanelProps`，DEC-142）；从 40 号拆出以守住 500 行预算 |
| 44 | 插件注册（`apply` / `inject` / 导出）。**必须是最后一个分片**：它闭合 `factory` 与 `__ModuleLoader__.load({...})`，排在它之后的分片会落到全局作用域，HMR 第二次执行时抛重复声明 |

**顺序即作用域**：分片之间是纯拼接，除 44 号（插件注册）外，所有分片都在 `factory` 里同一个函数作用域内；44 号闭合 factory，**任何新分片都必须排在 44 号之前**，否则会落到模块全局作用域，热替换（HMR）第二次执行时会抛 `SyntaxError: Identifier ... has already been declared`，宿主随即报告 `loaded without registering`。
`DecisionEnginePage` 从 31 号开始、到 39 号结束；从 40 号（`40-config-page-task-tier.js`）
起的代码已经在组件闭包外面，那里**不能**引用组件内的 `view` / `draft` /
`scheduleSave` 等局部变量，只能像 `renderCustomProviderEditor` 一样显式传参。
把新逻辑放进组件里，要改 31–39 号分片或把它写成接收 props 的函数。

跨分片共享的局部变量（`view` / `draft` / `scheduleSave` …）请**显式传参**，
不要靠闭包「刚好能看见」——重排分片时会静默失效。
