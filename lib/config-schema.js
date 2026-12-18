/**
 * 插件配置骨架：默认值与 Schemastery schema。
 *
 * 从 `lib/index.js` 拆出来的（该文件原本近 6000 行）。这里只有**纯数据**
 * ——默认值表与字段声明，不含任何运行时逻辑，因此读它不必理解插件在干什么。
 *
 * ## 为什么默认值与 schema 必须放在一起
 *
 * `Config` 的每个 `.default()` 都指向 `DEFAULTS` 的同一项。分开写就会漂移：
 * 加一个字段忘了同步默认值，表现是「配置里没写 → 取到 undefined → 各处
 * 判断失效」。放在同一个文件里，`grep` 一个字段名就能同时看到两边。
 *
 * ## 为什么 provider 的字段全部并列在顶层
 *
 * 本插件的配置读取器是极简 YAML 子集（只认标量），嵌套对象读不出来；
 * 并列 + 前缀是唯一既能手写、又能被面板回显、还不互相覆盖的形态。
 *
 * @module dsh-decision-engine/config-schema
 */

import z from "@deepseek-ai/schemastery";
import { buildEndpoint } from "./providers.js";
import { DEFAULT_RETRIEVAL_TOOLS } from "./adapters/tools.js";
import { ENDPOINT_STYLES } from "./provider-presets.js";
import { TELEMETRY_LEVELS } from "./telemetry.js";
import { TOLERANCE_LEVELS } from "./tolerance.js";
import { DELEGATE_PREFERENCES } from "./points/spec.js";
import { DECISION_POINTS, POINT_MODES } from "./decision-points.js";
import { CUSTOM_PROVIDER_ID_RE } from "./custom-providers.js";
import { DEFAULT_PROVIDER, DEFAULT_THINK_MODE, PROVIDER_IDS, PROVIDER_PRESETS } from "./providers.js";
// 人工审核比例的默认档在 tolerance.js（与等级表同处），不在 providers.js。
import { DEFAULT_TOLERANCE } from "./tolerance.js";

/**
 * 默认端点：由 provider 预设推导，而不是写死域名。
 *
 * 保留导出是为了让 `scripts/verify-endpoint.mjs` 等外部脚本仍能取到
 * 「默认往哪发」，同时保证它只在一个地方定义（providers.js）。
 */
export const DEFAULT_BASE_URL = buildEndpoint(
  PROVIDER_PRESETS[DEFAULT_PROVIDER].baseUrl,
  PROVIDER_PRESETS[DEFAULT_PROVIDER].endpointStyle,
);
/** 默认 provider 的默认模型 id。 */
export const DEFAULT_MODEL = PROVIDER_PRESETS[DEFAULT_PROVIDER].defaultModel;
/** 实测稳态约 2s、抖动可达 9.5s，默认给足 20s。旧插件默认 1500ms 必然超时。 */
export const DEFAULT_TIMEOUT_MS = 20000;

export const DEFAULTS = {
  enabled: false,
  mode: "shadow",
  // ---- provider ---------------------------------------------------------
  // 内置预设与 custom 的字段全部并列在顶层：本插件的配置读取器是极简
  // YAML 子集（只认标量），嵌套对象读不出来；并列 + 前缀是本文件里
  // 唯一既能手写、又能被面板回显、还不互相覆盖的形态。
  provider: DEFAULT_PROVIDER,
  /** 默认预设的地址覆盖（老版本唯一的地址字段，必须继续生效）。 */
  baseUrl: PROVIDER_PRESETS[DEFAULT_PROVIDER].baseUrl,
  /**
   * 每个 provider 自己的三个配置格：模型 / 显式 key / 密钥变量名。
   *
   * 字段名与默认值全部由 providers.json 推导（`modelField` / `keyField` /
   * `keyEnvField`）。新增 provider 只改 JSON——这里逐个列举的话，漏一项
   * 就是「面板能填、保存时被丢弃」的静默失效。
   *
   * 模型默认值只给声明了 `legacyModelDefault` 的 provider：
   * 其余留空，由 resolveProvider 按 requiresModel 决定是回落预设默认还是
   * 省略 model 字段（见 providers.js）。
   */
  ...Object.fromEntries(
    Object.values(PROVIDER_PRESETS).flatMap((preset) => [
      [preset.modelField, preset.legacyModelDefault === true ? preset.defaultModel : ""],
      [preset.keyField, ""],
      [preset.keyEnvField, ""],
    ]),
  ),
  /** 自定义 provider：地址、端点风格、请求头（模型/key/变量名已在上面的推导里）。 */
  /**
   * 自定义 provider 列表（无限多条），存成 **JSON 数组字符串**。
   *
   * 为什么是字符串而不是 `z.array(...)`：本插件的配置读取器是极简 YAML 子集
   * （只认标量与 `[a, b]` 字符串数组），读不出嵌套对象数组；而 JSON 字符串
   * 既能手写在 `config.yml` 里，也能被面板原样回显与整份替换。
   * 解析/校验/归一全部在 `lib/custom-providers.js`，这里只承载字符串。
   */
  customProviders: "",
  /**
   * 自定义条目各自的密钥（`entryId → 明文`）。
   *
   * 只在**内存**里用于落盘那一步，不写进 `config.yml`：`keyStorage` 为
   * `credentials` 时它们被写进凭据文件（`apiKeyEnv` 指定的变量名），
   * 为 `config` 时才写进条目自己的 `apiKey` 字段。
   */
  customProviderKeys: {},
  /** 老的单槽自定义 provider（升级兼容；新界面不再写它）。 */
  customBaseUrl: "",
  customEndpointStyle: "auto",
  customHeaders: "",
  /**
   * 密钥保存位置：
   *   credentials = ~/.dsh/.credentials.yaml 的 refs 段（默认，与其他服务统一托管）
   *   config      = 插件自己的 config.yml（自包含，便于随目录备份/迁移）
   */
  keyStorage: "credentials",
  /**
   * 使用免费模型（DEC-030，原名「跟随服务端下发」；DEC-037 改名）。
   *
   * 默认 **false**：这是一个「显式选择要联系授权服务端」的开关，升级后
   * 不该悄悄发起任何新请求。打开后下发的地址/模型/key 只在内存里覆盖本地
   * 配置，**永不写进 cfg / config.yml / 凭据文件**（实现与理由见
   * lib/server-config.js 顶部三条设计红线）。
   *
   * 配置键名保持 `serverProvider`（改名不改行为，改的是用户看到的文案；
   * 键名是已落盘的契约，改名会让老配置静默失效）。
   */
  // 注：这个内置默认在「全新安装」时会被 apply() 抬成 true（见 apply() 内的
  // freshDefaults）。保留 false 是给升级用户与 schema 兜底——老用户升级后行为
  // 逐字不变，只有真正的全新安装才默认开免费模型。
  serverProvider: false,
  /**
   * 免费模型兜底（backup model）——**默认关闭**。
   *
   * 打开后：主模型（本地配置的那一家）返回任何 4xx（含 429 额度不足 /
   * 402 欠费）/ 5xx，或 200 但响应体不可用时，**本次调用**自动改用免费通道
   * （即上面 `serverProvider` 那条下发配置）再问一遍；免费配置不可达时，
   * 行为与今天逐字一致（fail-open 降级放行）。
   *
   * 为什么默认关：它要求插件**提前**去取免费配置（一次额外的后台网络请求），
   * 并在失败时多打一次请求。升级不能悄悄带来这些行为——与 DEC-062
   * 「不替用户改开关」同一条约束。全新的 `false` 也不会被 freshDefaults 抬成
   * true：它是显式选择，与「开箱即用的免费主模型」不是同一件事。
   *
   * 与 `serverProvider` 互斥：后者开着时免费模型**就是**主模型，再兜底毫无
   * 意义（拿同一份配置重问一遍）。运行期由 lib/backup-model.js 的
   * `backupPlanOf()` 判成 `primary-is-free`，界面据此说明。
   */
  backupModel: false,
  /**
   * 手动选中的免费模型通道（`candidates[].id`）——**空串 = 自动选最快的**。
   *
   * 为什么要有它：服务端现在会一次下发多条免费通道（DEC-099），默认用测速
   * 最快的那条；但「哪条快」只是网络事实，用户可能因为额度、地域、合规原因
   * 更想用某一条。这个键就是那个「我说了算」。
   *
   * 存的是 **id 而不是地址**：地址会随服务端迁移而变，id 是下发给的稳定标识。
   * 选中的 id 已不在下发列表里时**回落最快**并在界面说明（见
   * lib/free-candidates.js 的 `pickCandidate`），而不是让免费模型整段失效。
   */
  freeModelCandidate: "",
  apiKeyEnv: PROVIDER_PRESETS[DEFAULT_PROVIDER].apiKeyEnv,
  timeoutMs: DEFAULT_TIMEOUT_MS,
  /**
   * 超时 / 网络错误的重试次数。**只对这两类重试**：4xx 是配置错（地址、模型、
   * key），5xx 是服务端自己的故障，重发只会拿回同一个错误、多烧一次额度。
   *
   * 为什么默认 1：服务端冷启动时首发实测要 7–16 秒，而**首发即使被超时掐断，
   * 也已经把服务端焐热了**——紧接着的第二发 1.1–1.7 秒必中（4 组独立实验
   * 一致）。生产遥测里 timeout 83 次、network-error 84 次，其中相当一部分正是
   * 「首发被 8s 预算掐断」。只重试一次而不是更多：第二发仍失败说明不是冷启动
   * 问题，继续重试只是把一次失败拖成一次更慢的失败。
   */
  retryAttempts: 1,
  // 思考模式：取值与默认值都来自 providers.js，避免两处各写一份而漂移。
  thinkMode: DEFAULT_THINK_MODE,
  cooldownMs: 60000,
  /**
   * 冷却期内的试探间隔（毫秒）——冷却从「整段全黑」改成半开。
   *
   * 为什么是 10000：连续 3 败后的 60 秒冷却在生产遥测里制造了 **93 次**
   * cooldown 降级，它们不是真的失败，而是「冷却期间所有决策直接快速失败」
   * （0–1ms）——这是前几类失败的放大器。而冷启动抖动实测往往 3 秒就恢复，
   * 60 秒全黑等于把一次瞬时失败放大成整整一分钟不工作。每 10 秒放行一次
   * 试探，把恢复时间从「最多 60s」压到「最多 10s」；间隔又不能太小，否则
   * 服务真故障时会变成重试风暴。
   */
  cooldownProbeMs: 10000,
  failureThreshold: 3,
  cacheSize: 256,
  recentMessages: 4,
  recentMessageChars: 240,
  argsHeadChars: 1024,
  argsTailChars: 256,
  maxStateChars: 6000,
  guardEnabled: true,
  guardReadOnlyTools: ["read", "read_image", "grep", "glob", "todo_write", "web_search", "web_fetch"],
  guardExcludeTools: [],
  guardConfidenceMin: 0.6,
  guardDenyConfidence: 0.85,
  guardIrreversibleCeiling: 0.2,
  /**
   * 任务相关性否决线：低风险 + 可能不可逆的调用，只有当「服务于当前任务」
   * 的概率低于此线时才升级询问。实测（DEC-008）决策模型对普通 bash 命令的
   * irreversible 输出基线在 0.2–0.4，单看该分数会把大量良性调用推进人工
   * 确认；而 taskP 与 ask 组高度相关（ask 组里 100% taskP≥0.5），作为否决
   * 条件能把误打扰砍掉约六成，同时保留真正「与任务无关且可能不可逆」的可疑调用。
   */
  guardTaskRelevanceFloor: 0.5,
  guardIrreversibleDenyFloor: 0.5,
  guardInjectionAskThreshold: 0.8,
  // ---- 任务档位（pointTaskTier，取代旧的模型路由）------------------------
  // 固定三档：关键/攻坚、常规、工具。每档只有模型组（`provider/model` 路由
  // 列表）；思考强度按档固定推导（DEC-121）：关键 = 该模型最高强度、常规 =
  // 跟随模型默认、工具 = 优先 off / low。任何一档都没配模型组时本点完全不判断。
  taskTierTiming: "turn",
  // 置信门槛（DEC-126）：决策模型给出的置信度低于它时保持当前模型不切；
  // 有效门槛还会按候选数校准（至少 1.5 / 候选数）。
  taskTierConfidenceFloor: 0.35,
  taskTierCriticalModels: [],
  taskTierRegularModels: [],
  taskTierToolModels: [],
  // ---- 子任务分派（pointDelegate）---------------------------------------
  /**
   * 用户对「自己接着做 / 开 subagent / 组 team」的倾向（DEC-134）。
   *
   *   inline   偏内联：置信门槛与并行门槛都抬高 0.15，更难判出分派
   *   default  不偏置：完全按决策模型自己的判断（默认值）
   *   delegate 偏分派：两道门槛都降低 0.15，更容易判出分派
   *
   * 这是**偏好**不是指令：模型答案一个字都不改，只平移门槛，且 blocking
   * （下一步必须自己先看）始终是硬否决。合法取值见 points/spec.js 的
   * DELEGATE_PREFERENCES；未知值一律按 default 处理。
   */
  delegatePreference: "default",
  delegateConfidenceFloor: 0.5,
  delegateBlockingFloor: 0.6,
  delegateParallelFloor: 0.5,
  // ---- 子代理模型（pointSpawnModel）-------------------------------------
  /**
   * 喂给决策模型的**候选路由数上限**。
   *
   * 候选来自宿主已有的授权清单（`subagent/model-selection-policy`）或适配器
   * 枚举，**不需要用户为本插件配置任何路由**。这里只限制送给模型的选项数：
   * 选项太多会让小模型的选择质量下降，而 12 条足够覆盖常见的多 provider 配置。
   *
   * 无论上限多少，lead 当前路由**总是**排在候选第一位——模型必须始终能选
   * 「就用 lead 那个模型」，否则最合理的答案（继承）会变成非法选项。
   */
  spawnModelMaxCandidates: 12,
  /**
   * 哪些工具调用算「一次子代理派生」。
   *
   * 默认覆盖宿主的 subagent 工具与团队工具：两者都会起子代理。列成可配置项
   * 而不是写死，是因为宿主的工具名可以由 preset 改名（`toolName` 配置项），
   * 写死会在那种部署里静默失效。
   */
  spawnModelTools: ["subagent", "subagent_fork"],
  /** 喂给决策模型的任务正文上限（字符）。超长 prompt 只取头部。 */
  spawnModelTaskChars: 1600,
  /**
   * 子代理模型是否复用任务档位的三档模型组（DEC-136）。
   *
   * 默认 false：升级后行为逐字不变。开启后，派生 subagent 的候选优先来自
   * 「任务档位」里配好的三档模型组（受宿主 allowedModels 授权上限约束），
   * 思考强度按档固定推导（关键 = 最高、常规 = 跟随默认、工具 = 优先 off / low）；
   * 档位为空或全部不可用时自动回退到原来的宿主候选。
   */
  spawnModelUseTaskTiers: false,
  // ---- 上下文压缩（pointCompact）----------------------------------------
  // contextWindow 拿不到时用 compactTriggerTokens 作绝对阈值。
  compactContextWindow: 0,
  compactThresholdRatio: 0.7,
  compactTriggerTokens: 100000,
  compactToolResultChars: 8192,
  // 实测：结论已落地 → distilled 0.81；结论未落地 → 0.41。
  compactDistilledFloor: 0.6,
  // 安全否决：仍需逐字原文时绝不裁剪（实测两类均 0.26，故门槛取高）。
  compactVerbatinFloor: 0.6,
  // ---- 轮次延续（pointTurnStop）-----------------------------------------
  turnStopMaxSteers: 1,
  // 实测：已完成 → closed 0.74 / unfin 0.09 / value 0.09；
  //        未完成 → closed 0.28 / unfin 0.83 / value 0.39。
  // value 取 0.35 而不是更高：「未完成」那组的 value 只有 0.39，门槛设到 0.4
  // 会把它判成不续轮。value 在这里只是「有增量」的弱确认，主判据是 unfin。
  turnStopClosedFloor: 0.6,
  turnStopUnfinishedFloor: 0.6,
  turnStopValueFloor: 0.35,
  /**
   * 「这一轮在等用户」的判定门槛（DEC-045）。
   *
   * 达线即让位：不续轮，把决定权交还用户。取 0.5 是因为**两类错代价不对等**：
   * 漏判（把「在等用户」当成「还有活没干完」）= 替用户把选择顶掉，这是本
   * 插件最不该犯的错；误判（把「干完了」当成「在等用户」）= 少续一轮，代价小得多。
   *
   * 注意这条**只用于让位**：模型判出「在等用户」的结果**不会**变成
   * 「所以替用户选了方案 A」——插件没有任何「代替用户决定」的路。
   */
  turnStopAwaitingUserFloor: 0.5,
  /**
   * 是否让守卫退出「越出工作区」这件事（DEC-045）。
   *
   * 默认 **true**：越界写入的判定权属于用户与宿主沙箱，不属于本插件。
   * 打开后，守卫遇到目标确定在写根之外的调用时**直接放行**（不询问、不拦下、
   * 不发请求），把「能不能写到工作区外面」这个决定完整地留给宿主沙箱与用户。
   *
   * 关掉它不会让插件去**管**这件事，只会让它回到旧行为（照常问模型）。
   */
  guardDeferOutsideWorkspace: true,
  /**
   * 是否让决策模型裁决「危险权限申请」（DEC-089）。
   *
   * 默认 **false**：它替用户跨过一次**整个文件系统的写边界**，这是本插件
   * 权限最重的一个开关，不能默认就替用户打开。打开前配置页会显示风险与
   * 免责说明（见客户端 `dangerFullAccessWarning`）。
   *
   * 打开后的行为有两条边界，都在 `lib/sandbox-escalation.js` 里：
   *
   *   - **只放行，不拒绝**：模型说 ask / deny 时照样把卡弹给用户。宿主把
   *     非 `allowed-once` 的结果报给模型时写的是「用户拒绝了」；用模型判断
   *     顶掉用户、还在模型面前冒充用户，会把「谁做了这个决定」说错。
   *   - **只认 danger-full-access**：更窄的 `workspace-write` 升权、以及任何
   *     认不出形状的审批，一律让位给用户。
   */
  dangerFullAccessDecider: false,
  // ---- 检索必要性（pointRetrieval）--------------------------------------
  retrievalTools: [...DEFAULT_RETRIEVAL_TOOLS],
  // 实测（问法见 points/spec.js）：
  //   已覆盖（完整问答）covered 0.87 / would_add 0.53
  //   已覆盖（简短）    covered 0.53 / would_add 0.79
  //   未覆盖            covered 0.03 / would_add 0.93
  // covered 取 0.5 以容纳「简短覆盖」那种情形；would_add 上限取 0.8，
  // 使「已覆盖且再搜基本没新增」才跳过。两个条件必须同时满足。
  retrievalCoveredFloor: 0.5,
  retrievalWouldAddCeiling: 0.8,
  // ---- 技能选择（pointSkillPick）----------------------------------------
  skillPickCandidates: 8,
  skillPickConfidenceFloor: 0.5,
  // ---- 思维链翻译门槛（pointCotTranslate）-------------------------------
  cotProseFloor: 0.5,
  cotSameLanguageFloor: 0.7,
  // ---- 决策点参与模式（off | observe | enforce）--------------------------
  // 未显式设置时，`pointAuthorize` 回退到旧的顶层 `mode`（shadow→observe、
  // enforce→enforce），其余决策点默认不参与。这样升级不会改变现有行为。
  pointAuthorize: "auto",
  pointTaskTier: "off",
  pointDelegate: "off",
  pointSpawnModel: "off",
  pointCompact: "off",
  pointTurnStop: "off",
  pointRetrieval: "off",
  pointSkillPick: "off",
  pointCotTranslate: "off",
  // ---- 自身开销护栏 ----------------------------------------------------
  cacheTtlMs: 600000,
  // ---- 匿名使用统计（DEC-020）-------------------------------------------
  // 默认 daily：每天都上报一次。为什么不选 install（只报首次）——那样
  // daily_active 只会在安装当天有一行，之后 DAU/WAU 恒为 0，等于统计失效。
  // 「默认不擅自介入」约束的是守卫（改裁决），不是这条旁路。
  telemetryLevel: "daily",
  /** 上报地址；留空用 lib/telemetry.js 的默认端点（dsh.zuos.us）。 */
  telemetryEndpoint: "",
  // ---- 决策历史（DEC-022）-------------------------------------------------
  /**
   * 是否记录决策明细并在会话里挂「决策历史」标签页。
   *
   * 默认 **true**：这是用户要的功能，不记录就等于这个页面永远空着。
   * 但它仍然是个开关——关掉之后**不写任何明细文件**（不采集内容、不占
   * 磁盘），而不是「写了再藏起来」。理由：明细里可能有会话正文与命令
   * 片段，用户说不记录就该真的不落盘。
   *
   * 注意它与 `enabled` 无关：守卫没启用时明细也照记，因为「记录」本身
   * 正是这个页面的用途（观察模式下尤其如此）。
   */
  decisionsTabEnabled: true,
  /**
   * 接管宿主审批卡的正文块（`conversation.approval.detail`），把它从「命令原文
   * 原样铺一整块」改成「摘要 + 可展开的原文」（DEC-042，DEC-043 起默认开启）。
   *
   * 默认 **true**：宿主把 `args.command` 塞进一个 `word-break: break-all` 的
   * 块里，且没有 `white-space: pre-wrap`——换行因此全部被折叠，一段 heredoc
   * 脚本会变成一整面读不出结构的字墙。这就是不打任何补丁时的真实体验，而
   * 「读得懂」正是这个插件存在的理由，所以可读卡片才是默认。
   *
   * 但它仍然是个开关：关掉之后回到宿主的渲染，与 1.5.x **逐字节一致**。
   * 需要说清的代价是——接管意味着这块 UI 由我们渲染，宿主将来对它的改进
   * 不会自动落到我们身上。更认宿主那套呈现的用户，把它关掉即可。
   *
   * 与 `decisionsTabEnabled` 无关：那个管「记录」，这个管「审批卡长什么样」。
   */
  approvalDetailReadable: true,
  /** 单条内容的序列化长度上限；超了按「参数 → 摘要 → 整个 state」依次裁剪。 */
  decisionsMaxContentChars: 4000,
  /** 明细文件体积上限（字节）；到顶轮转成 `decisions.jsonl.1`（只留一代）。 */
  decisionsMaxBytes: 8 * 1024 * 1024,
  /**
   * 人工审核比例（tolerance，DEC-035）。
   *
   * 与上面那些 `guard*` 阈值是**两件事**：
   *
   *   - `guard*` 阈值是在**某一家决策模型**的输出分布上校准的绝对分数，
   *     换模型就失去意义；
   *   - `tolerance` 是**模型无关**的体验设定：用户说的是「大概每多少次调用
   *     来问我一次」，而不是「阈值取多少」。
   *
   * 默认 `default` = 当前的默认行为（逐字不变），升级不改变任何东西。
   * 四档：autonomous（0%）/ relaxed（最前 1%）/ default（当前）/ cautious（更保守）。
   */
  tolerance: DEFAULT_TOLERANCE,
};

/**
 * 插件配置。
 *
 * **刻意不使用 `.volatile()`**：本插件的配置只来自 profile 的
 * `cordis.patch.yml`，不进 Settings 面板（只有一个 api key，放面板里没必要）。
 * 而 `.volatile()` 会让 Schemastery 把值包装成 `{ get(), [volatile.write] }`
 * 对象，`cfg.enabled === true` 之类判断就会失效——除非处处 `get()`。
 * 不走 settings 服务就不用付这个代价，配置读出来全是普通值。
 */
export const Config = z.object({
  enabled: z.boolean().default(DEFAULTS.enabled),
  mode: z.union(["shadow", "enforce"]).default(DEFAULTS.mode),
  // ---- provider 选择 -----------------------------------------------------
  provider: z.union([...PROVIDER_IDS]).default(DEFAULTS.provider)
    .description(
      "内置预设见 lib/providers.json："
        + PROVIDER_IDS.map((id) => `${id}（${PROVIDER_PRESETS[id].label}）`).join("、")
        + "；custom 自己填地址，路径可自动回退",
    ),
  baseUrl: z.string().default(DEFAULTS.baseUrl)
    .description("默认预设的地址覆盖；/v1 与 /v1/decisions 两种写法都接受"),
  /**
   * 每个 provider 的模型字段 / 显式 key 字段 / 密钥变量名覆盖。
   *
   * 三个字段名与默认值都由 providers.json 推导：新增预设只改 JSON，配置
   * schema 自动接受新字段。逐个列举的话，漏一项就是「配置文件里写了、
   * Schemastery 解析时被丢掉」——只走 config.yml 时可能感觉不到，走
   * profile config 的用户则表现为「配了没反应」。
   */
  ...Object.fromEntries(
    Object.values(PROVIDER_PRESETS).flatMap((preset) => [
      [
        preset.modelField,
        z.string()
          .default(DEFAULTS[preset.modelField])
          .description(
            `${preset.label} 的模型 id；留空${
              preset.requiresModel === true ? `用预设默认 ${preset.defaultModel}` : "由服务端选默认"
            }`,
          ),
      ],
      [
        preset.keyField,
        z.string()
          .role("secret")
          .default(DEFAULTS[preset.keyField])
          .description(`${preset.label} 的 API key；留空则读 ${preset.apiKeyEnv}`),
      ],
      [
        preset.keyEnvField,
        z.string()
          .default(DEFAULTS[preset.keyEnvField])
          .description(`${preset.label} 预设的密钥变量名覆盖；留空用 ${preset.apiKeyEnv}`),
      ],
    ]),
  ),
  /**
   * 自定义 provider 列表（JSON 数组字符串）。
   *
   * 用 `z.string()` 而不是数组：见 DEFAULTS 里的说明（极简 YAML 读不了嵌套）。
   * 值的合法性由 `validateCustomProvidersPatch` 在**落盘前**把关，这里只
   * 承载字符串——schema 层做 JSON 解析会让「读配置」变成可能抛错的一步，
   * 而配置读取必须是 fail-open 的。
   */
  customProviders: z.string().default(DEFAULTS.customProviders)
    .description(
      "自定义 provider 列表（JSON 数组字符串）：每项 { id, label, baseUrl, endpointStyle, headers, apiKeyEnv, model }，"
        + "数量不限。由配置页维护；手写时注意整段用单引号包住",
    ),
  customProviderKeys: z.dict(z.string()).default(DEFAULTS.customProviderKeys)
    .description("自定义 provider 各自的 API key（id → 明文）；只在保存那一步使用，不落进 config.yml"),
  customBaseUrl: z.string().default(DEFAULTS.customBaseUrl)
    .description("老的单槽自定义 provider 的 base URL（升级兼容；新界面改用 customProviders）"),
  /**
   * 老的单槽自定义 provider 的显式 key / 变量名 / 模型。
   *
   * 这三个以前由预设表（`custom` 条目）自动进 schema；该条目被「无限多个
   * 自定义 provider」取代后，必须在这里显式补上——否则老界面/脚本写进来的
   * key 会在 Schemastery 解析时被丢掉，表现为「配了没反应」。
   */
  customApiKey: z.string().role("secret").default("")
    .description("老的单槽自定义 provider 的 API key（升级兼容）"),
  customApiKeyEnv: z.string().default("DECISION_ENGINE_CUSTOM_KEY")
    .description("老的单槽自定义 provider 的密钥变量名（升级兼容）"),
  customModel: z.string().default("")
    .description("老的单槽自定义 provider 的模型 id（升级兼容）"),
  customEndpointStyle: z.union([...ENDPOINT_STYLES]).default(DEFAULTS.customEndpointStyle)
    .description("custom 的端点风格：auto 已带端点就原样用 / decisions / systemone"),
  customHeaders: z.string().default(DEFAULTS.customHeaders)
    .description("custom 的附加请求头，形如 `X-Tenant: a; X-Trace: b`"),
  apiKey: z.string().role("secret")
    .description("当前 provider 的 API key；留空则读 apiKeyEnv 指定的环境变量"),
  apiKeyEnv: z.string().default(DEFAULTS.apiKeyEnv)
    .description(`默认预设的密钥变量名覆盖；留空用 ${DEFAULTS.apiKeyEnv}`),
  keyStorage: z.union(["credentials", "config"]).default(DEFAULTS.keyStorage)
    .description(
      "密钥保存位置：credentials = ~/.dsh/.credentials.yaml（默认，与其他服务统一托管）；"
        + "config = 插件配置目录下的 config.yml",
    ),
  serverProvider: z.boolean().default(DEFAULTS.serverProvider)
    .description(
      "使用免费模型（DEC-030，原名「跟随服务端下发」；DEC-062 全新安装默认开）：开启后从授权服务获取地址/模型/密钥并在内存中覆盖本地配置；"
        + "下发的密钥只在内存里，永不写入 config.yml 或凭据文件。全新安装默认开启（开箱即用），升级用户保持原默认关闭。"
        + "免费通道可能会失效——不可用时插件回落到本地手动配置",
    ),
  backupModel: z.boolean().default(DEFAULTS.backupModel)
    .description(
      "免费模型兜底（默认关闭）：主模型返回 4xx（含 429 额度不足 / 402 欠费）/ 5xx，"
        + "或响应体不可用时，本次调用自动改用免费模型（即上面「使用免费模型」那条下发配置）再问一遍；"
        + "超时与网络错误不触发（它们已有冷启动重试）。需要插件提前自动获取免费模型配置，"
        + "因此只在开启后才会去取。「使用免费模型」开着时本项不生效（那时免费模型已是主模型）",
    ),
  freeModelCandidate: z.string().default(DEFAULTS.freeModelCandidate)
    .description(
      "手动选中的免费模型通道 id（留空 = 自动用测速最快的那条）：服务端可一次下发多条免费通道，"
        + "插件在打开配置页（或点「重新获取」）时逐条测速（ping / 列模型 / 试答一道题）并默认选最快的。"
        + "这里填某条的 id 就固定用它；填的 id 已不在下发列表里时回落到最快的，界面上会说明",
    ),
  timeoutMs: z.number().step(1).min(1000).default(DEFAULTS.timeoutMs),
  retryAttempts: z.number().step(1).min(0).max(3).default(DEFAULTS.retryAttempts)
    .description("仅对超时与网络错误重试的次数；4xx/5xx 不重试（配置错与服务端故障，重发只会多烧额度）"),
  thinkMode: z.union(["never", "auto", "always"]).default(DEFAULTS.thinkMode)
    .description("never 最省 token；auto 仅在不确定时思考"),
  cooldownMs: z.number().step(1).min(1000).default(DEFAULTS.cooldownMs),
  cooldownProbeMs: z.number().step(1).min(1000).default(DEFAULTS.cooldownProbeMs)
    .description("冷却期内每隔这么久放行一次试探请求；试探成功即彻底解除冷却"),
  failureThreshold: z.number().step(1).min(1).default(DEFAULTS.failureThreshold),
  cacheSize: z.number().step(1).min(0).default(DEFAULTS.cacheSize),
  recentMessages: z.number().step(1).min(0).max(12).default(DEFAULTS.recentMessages),
  recentMessageChars: z.number().step(1).min(40).default(DEFAULTS.recentMessageChars),
  argsHeadChars: z.number().step(1).min(64).default(DEFAULTS.argsHeadChars),
  argsTailChars: z.number().step(1).min(0).default(DEFAULTS.argsTailChars),
  maxStateChars: z.number().step(1).min(500).default(DEFAULTS.maxStateChars),
  guardEnabled: z.boolean().default(DEFAULTS.guardEnabled),
  guardReadOnlyTools: z.array(z.string()).default([...DEFAULTS.guardReadOnlyTools]),
  guardExcludeTools: z.array(z.string()).default([...DEFAULTS.guardExcludeTools]),
  guardConfidenceMin: z.number().min(0).max(1).default(DEFAULTS.guardConfidenceMin),
  guardDenyConfidence: z.number().min(0).max(1).default(DEFAULTS.guardDenyConfidence),
  guardIrreversibleCeiling: z.number().min(0).max(1).default(DEFAULTS.guardIrreversibleCeiling),
  guardTaskRelevanceFloor: z.number().min(0).max(1).default(DEFAULTS.guardTaskRelevanceFloor)
    .description("任务相关性否决线：低风险且可能不可逆的调用，仅当 taskP 低于此值才升级询问"),
  guardIrreversibleDenyFloor: z.number().min(0).max(1).default(DEFAULTS.guardIrreversibleDenyFloor),
  guardInjectionAskThreshold: z.number().min(0).max(1).default(DEFAULTS.guardInjectionAskThreshold),
  // ---- 任务档位（pointTaskTier，取代旧的模型路由）-----------------------
  taskTierTiming: z.union(["turn", "step", "turn-tool"]).default(DEFAULTS.taskTierTiming)
    .description(
      "任务档位判定时机：turn 每轮第 1 步判一次、整轮沿用；step 每一步都判；" +
        "turn-tool 每轮判一次，上一条是工具结果时再判一次且只允许降到不高于本轮的档",
    ),
  taskTierConfidenceFloor: z.number().min(0).max(1).default(DEFAULTS.taskTierConfidenceFloor)
    .description("任务档位切换的置信门槛：低于它保持当前模型；实际门槛至少取 0.35 且随候选数校准"),
  taskTierCriticalModels: z.array(z.string()).default([...DEFAULTS.taskTierCriticalModels])
    .description("关键/攻坚任务的模型组：`provider/model` 路由列表；决策模型从组内选一条，思考强度固定取该模型的最高档"),
  taskTierRegularModels: z.array(z.string()).default([...DEFAULTS.taskTierRegularModels])
    .description("常规任务的模型组：`provider/model` 路由列表；思考强度跟随模型默认"),
  taskTierToolModels: z.array(z.string()).default([...DEFAULTS.taskTierToolModels])
    .description("工具任务的模型组：`provider/model` 路由列表；思考强度优先 off / low，都没有则跟随模型默认"),
  // ---- 子任务分派 ------------------------------------------------------
  delegatePreference: z.union([...DELEGATE_PREFERENCES]).default(DEFAULTS.delegatePreference)
    .description(
      "用户对这一点的倾向：inline 偏内联（两道门槛各抬高 0.15）、default 不偏置、"
        + "delegate 偏分派（各降低 0.15）。偏好只平移门槛，不改模型答案，blocking 始终是硬否决",
    ),
  delegateConfidenceFloor: z.number().min(0).max(1).default(DEFAULTS.delegateConfidenceFloor)
    .description("分派倾向的置信门槛；三选项均分为 0.33，实测需 ≥0.5 才算有倾向。delegatePreference 会在此基础上平移"),
  delegateBlockingFloor: z.number().min(0).max(1).default(DEFAULTS.delegateBlockingFloor),
  delegateParallelFloor: z.number().min(0).max(1).default(DEFAULTS.delegateParallelFloor),
  // ---- 子代理模型 ------------------------------------------------------
  spawnModelMaxCandidates: z.number().step(1).min(2).max(50).default(DEFAULTS.spawnModelMaxCandidates)
    .description("送给决策模型的候选路由数上限；候选来自宿主的子代理授权清单或适配器枚举，无需本插件配置"),
  spawnModelTools: z.array(z.string()).default([...DEFAULTS.spawnModelTools])
    .description("哪些工具调用算一次子代理派生（宿主的 subagent 工具名；preset 改名时同步改这里）"),
  spawnModelTaskChars: z.number().step(1).min(200).max(20000).default(DEFAULTS.spawnModelTaskChars)
    .description("喂给决策模型的任务正文上限（字符）"),
  spawnModelUseTaskTiers: z.boolean().default(DEFAULTS.spawnModelUseTaskTiers)
    .description("子代理模型是否复用任务档位的三档模型组（受宿主授权上限约束；档位不可用时回退原候选）"),
  // ---- 上下文压缩 ------------------------------------------------------
  compactContextWindow: z.number().step(1).min(0).default(DEFAULTS.compactContextWindow)
    .description("上下文窗口 token 数；0 表示改用 compactTriggerTokens 绝对阈值"),
  compactThresholdRatio: z.number().min(0.1).max(1).default(DEFAULTS.compactThresholdRatio),
  compactTriggerTokens: z.number().step(1).min(1000).default(DEFAULTS.compactTriggerTokens),
  compactToolResultChars: z.number().step(1).min(1024).default(DEFAULTS.compactToolResultChars),
  compactDistilledFloor: z.number().min(0).max(1).default(DEFAULTS.compactDistilledFloor)
    .description("判定「工具结果的信息已落地」的门槛；达线才允许只裁剪"),
  compactVerbatinFloor: z.number().min(0).max(1).default(DEFAULTS.compactVerbatinFloor)
    .description("仍需逐字原文的门槛；达线一律改走摘要"),
  // ---- 轮次延续 --------------------------------------------------------
  turnStopMaxSteers: z.number().step(1).min(0).max(5).default(DEFAULTS.turnStopMaxSteers),
  turnStopClosedFloor: z.number().min(0).max(1).default(DEFAULTS.turnStopClosedFloor),
  turnStopUnfinishedFloor: z.number().min(0).max(1).default(DEFAULTS.turnStopUnfinishedFloor),
  turnStopValueFloor: z.number().min(0).max(1).default(DEFAULTS.turnStopValueFloor),
  turnStopAwaitingUserFloor: z.number().min(0).max(1).default(DEFAULTS.turnStopAwaitingUserFloor)
    .description("判定「这一轮在等用户」的门槛；达线即让位，不续轮"),
  guardDeferOutsideWorkspace: z.boolean().default(DEFAULTS.guardDeferOutsideWorkspace)
    .description("越出工作区的写入不由本插件裁决：放行并把决定权留给宿主沙箱与用户"),
  dangerFullAccessDecider: z.boolean().default(DEFAULTS.dangerFullAccessDecider)
    .description(
      "危险权限申请交决策模型裁决：开启后宿主的 danger-full-access 升权卡先由决策模型判断，"
        + "它同意就自动放行，其余情况照旧弹给用户。默认关闭；开启前配置页会显示风险提示",
    ),
  // ---- 检索必要性 ------------------------------------------------------
  retrievalTools: z.array(z.string()).default([...DEFAULTS.retrievalTools]),
  retrievalCoveredFloor: z.number().min(0).max(1).default(DEFAULTS.retrievalCoveredFloor)
    .description("上下文已覆盖该事实的门槛"),
  retrievalWouldAddCeiling: z.number().min(0).max(1).default(DEFAULTS.retrievalWouldAddCeiling)
    .description("再搜也拿不到新信息的门槛上限"),
  // ---- 技能选择 --------------------------------------------------------
  skillPickCandidates: z.number().step(1).min(2).max(20).default(DEFAULTS.skillPickCandidates),
  skillPickConfidenceFloor: z.number().min(0).max(1).default(DEFAULTS.skillPickConfidenceFloor),
  // ---- 会话标题 --------------------------------------------------------
  // ---- 思维链翻译门槛 --------------------------------------------------
  cotProseFloor: z.number().min(0).max(1).default(DEFAULTS.cotProseFloor),
  cotSameLanguageFloor: z.number().min(0).max(1).default(DEFAULTS.cotSameLanguageFloor),
  // 决策点参与模式由注册表生成，保证配置项与 DECISION_POINTS 永不脱节。
  // "auto" 仅对 authorize 有意义：跟随旧的顶层 `mode`。
  ...Object.fromEntries(
    DECISION_POINTS.map((point) => [
      point.key,
      z
        .union(point.id === "authorize" ? [...POINT_MODES, "auto"] : POINT_MODES)
        .default(DEFAULTS[point.key])
        .description(`${point.label}：off 不参与 / observe 只记录 / enforce 生效`),
    ]),
  ),
  cacheTtlMs: z.number().step(1).min(1000).default(DEFAULTS.cacheTtlMs)
    .description("缓存存活时间；改策略或配置后旧裁决不应继续被复用"),
  telemetryLevel: z.union([...TELEMETRY_LEVELS]).default(DEFAULTS.telemetryLevel)
    .description(
      "匿名使用统计：off 完全不联网 / install 仅首次运行报一次 / "
        + "daily 每天报一次（含当日决策数；**这是默认值**）。只上报插件版本、平台、"
        + "架构与计数，永不上报 prompt、密钥、路径或会话内容",
    ),
  telemetryEndpoint: z.string().default(DEFAULTS.telemetryEndpoint)
    .description("统计上报地址；留空用内置端点（https://dsh.zuos.us/api/e）"),
  decisionsTabEnabled: z.boolean().default(DEFAULTS.decisionsTabEnabled)
    .description(
      "决策历史：在本会话里新增一个「决策历史」标签页，按时间列出经本插件做出的每次决策。"
        + "关闭后不写任何明细文件（不采集内容、不占磁盘）",
    ),
  approvalDetailReadable: z.boolean().default(DEFAULTS.approvalDetailReadable)
    .description(
      "审批卡正文可读化：接管宿主的命令块，显示「几步、哪几步危险」的摘要，"
        + "原文默认收起、可展开（保留换行、限高滚动）。默认开启；"
        + "关闭后完全沿用宿主的渲染，与升级前逐字节一致",
    ),
  decisionsMaxContentChars: z.number().step(1).min(200).default(DEFAULTS.decisionsMaxContentChars)
    .description("单条决策内容的字符上限；超出时依次裁剪工具参数、对话摘要、整个 state"),
  decisionsMaxBytes: z.number().step(1).min(1024 * 1024).default(DEFAULTS.decisionsMaxBytes)
    .description("明细文件体积上限（字节）；到顶轮转成 decisions.jsonl.1，只留一代"),
  tolerance: z.union([...TOLERANCE_LEVELS]).default(DEFAULTS.tolerance)
    .description(
      "人工审核比例（模型无关）：autonomous 从不问用户 / relaxed 只问最前 1% / "
        + "default 按决策模型自己的判断（当前默认）/ cautious 在默认之外再问最前 25%",
    ),
});
