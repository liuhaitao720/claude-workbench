/**
 * SSH Workbench 跨进程契约（S1.5 主控落骨架）
 * 唯一事实源：doc/design/spec-v1.md §5（v1.3）。契约变更须走主控编译红流程，子任务不得静默修改。
 */
import type { AnswerPendingView } from './remote-protocol'
import type { AnswerKind } from './answer-decision'

/** 项目记录【S2 project-store 写 / S3 侧栏读】 */
export interface ProjectRecord {
  /** uuid */
  id: string
  /** 显示名——renameProject 仅改此字段，绝不改动磁盘目录名 */
  name: string
  /** 项目磁盘目录绝对路径（注册后不可变）；远程项目=VM 内 Linux 绝对路径字符串 */
  dir: string
  /** 注册时检测的 git 状态 */
  isGit: boolean
  /**
   * SSH 远程归属（7.1=A，S1 批0）：绑定的连接档案 id（ConnectionRecord.id）；
   * undefined=本地项目（存量记录零迁移，9.1=A）。远程路由（S4）按此分流
   * AppContext.pty 到本地/远程 backend。
   */
  connectionId?: string
  /** ISO 8601 */
  createdAt: string
}

/** 任务记录【S2 task-store 写 / S3 任务列表读】 */
export interface TaskRecord {
  /** uuid；同一值同时作为 agent CLI --session-id（spawn 契约，id===sessionId） */
  id: string
  /** agent CLI 标识（P1）；缺省=claude——旧任务零迁移 */
  agentId?: AgentId
  /** T1：续接任务指向被交接的原任务 id */
  handoffFrom?: string
  projectId: string
  /** 显示名——renameTask 仅改元数据；会话内 claude 显示名下次 spawn（含 resume -n）生效 */
  name: string
  /** claude 会话 ID（=== id） */
  sessionId: string
  /** 实际工作目录：worktree 路径或项目根 */
  cwd: string
  /** 仅 isolation='worktree' 时存在 */
  worktreePath?: string
  /**
   * 跳过 claude 权限确认（spawn 附加 --dangerously-skip-permissions）。
   * 仅在下次 spawn（新建/恢复）生效——运行中会话不受切换影响；默认缺省=关闭（安全默认）。
   */
  skipPermissions?: boolean
  /**
   * 任务指定使用的模型服务 provider（v1.4；ProviderConfig.id）。
   * 与 skipPermissions 同语义：仅在下次 spawn 生效；缺省=跟随默认 provider；
   * 引用的 provider 已删除时回退默认 provider 链。
   */
  providerId?: string
  /**
   * 任务指定模型（v1.4；注入 ANTHROPIC_MODEL）。缺省=provider 的 defaultModel，
   * 两者皆空则不注入（claude 用账号默认）。
   */
  model?: string
  /**
   * 任务模型选择模式（v1.4）：'auto'=由 claude CLI 自主选择——不注入 ANTHROPIC_MODEL，
   * 档位映射（provider.slotModels）照常生效；undefined=旧语义（model → defaultModel 链）。
   */
  modelMode?: 'auto'
  /**
   * 任务状态（v0.3.2 三态跟踪）：
   * - running：PTY 运行中（UI 绿点+脉冲动画+运行时长）
   * - stopped：显式停止（灰点）
   * - exited：会话自行退出/崩溃（红点）——stopTask 之外路径的 onExit 落此态；
   *   stopped 与 exited 均可 resume；应用重启归一化 running→stopped（v0.1.2 语义不变）
   */
  status: 'running' | 'stopped' | 'exited'
  /** ISO 8601 */
  createdAt: string
  /** ISO 8601 */
  lastActiveAt: string
}

/** PTY 输出事件【S2 pty-manager 推送 / S3 终端面板消费】 */
export interface PtyDataEvent {
  taskId: string
  /** 终端转义字节流（UTF-8 字符串） */
  data: string
}

/** 任务变更事件（状态迁移/重命名等）【S2 推送 / S3 状态刷新】 */
export type TaskUpdateEvent = TaskRecord


/** skill 元信息【v0.5③：main skills-store 扫描 / renderer Skill 弹窗消费】 */
export interface SkillInfo {
  name: string
  description: string
  version?: string
  author?: string
  /**
   * user=用户级(~/.claude/skills，全局生效) | project=项目级(.claude/skills，仅该项目)
   * | plugin=插件（v1.2.1：~/.claude/plugins/cache/…，由 claude 插件机制加载）
   */
  source: 'user' | 'project' | 'plugin'
  projectId?: string
  /** skill 目录绝对路径（removeSkill 归属校验用） */
  dir: string
  /** v1.2.1 插件来源 id，如 `skill-creator@claude-plugins-official`（启用/停用/卸载的键） */
  pluginId?: string
  /** v1.2.1 插件是否在 claude settings.json 的 enabledPlugins 中启用（停用=会话里不生效） */
  pluginEnabled?: boolean
  /**
   * v1.2.1 调用方式（由 SKILL.md frontmatter 推导，见 main/skill-files 的 activationOf）：
   * - auto：默认生效——模型按需自动调用，用户也可 /name 手动触发
   * - paths：默认生效，但只在模型碰到匹配 files 时加载（frontmatter `paths`）
   * - modelOnly：模型自动调用，用户看不到斜杠命令（`user-invocable: false`）
   * - manual：模型不会自动用，必须用户输入 /name（`disable-model-invocation: true`）
   */
  activation?: 'auto' | 'paths' | 'modelOnly' | 'manual'
}

/** Skill 市场条目【v1.2.0：来自本机已配置 marketplace 目录】 */
export interface SkillMarketEntry {
  name: string
  /** marketplace 名（安装时拼 <name>@<marketplace>） */
  marketplace: string
  description: string
  category?: string
  author?: string
  version?: string
  /** 安装量（用于排序；无数据=0） */
  installs: number
  /** `<name>@<marketplace>`，安装命令与去重键 */
  installId: string
}

/** 已配置的 marketplace 概要【v1.2.0】 */
export interface SkillMarketplaceInfo {
  name: string
  count: number
}

/** CLI 执行输出事件【v0.5③：main CliRunner 推送 / renderer 弹窗内嵌终端消费】 */
export interface CliOutputEvent {
  commandId: string
  /** 输出字节（type='exit' 时缺省） */
  data?: string
  /** 缺省='output'；'exit'=进程结束（exitCode 见字段） */
  type?: 'exit'
  exitCode?: number
}

/** webhook 通知配置【v0.5④N：url 属凭据仅存 userData】 */
export interface NotifyConfig {
  url: string
  enabled: boolean
  channel: 'wecom' | 'dingtalk' | 'generic'
}

/**
 * v2.2.0 推送事件开关（notify.json 的 `events` 段）。
 * awaiting=等待答复（权限确认/选择）；stop=每轮结束；stopFailure=异常结束；
 * exit=进程退出/显式停止。
 * 缺省：v2.3.0 起为 等待答复开、进程退出开、每轮完成关、异常结束关（确认单 v1.4 §11
 * 「实现期裁决登记」；v2.2.0 的「全开」自此作废）。单一事实源在 `src/main/notify.ts`
 * 的 `DEFAULT_EVENT_FLAGS`；cwb-server 另有一份独立缺省，远程任务随 server 发版生效。
 */
export interface NotifyEventFlags {
  awaiting: boolean
  stop: boolean
  stopFailure: boolean
  exit: boolean
}

/**
 * v2.3.0 桌面提醒开关（本机 settings.json 的 `desktopNotify` 段；确认单 1.17 / 1.19）。
 * 与上面的 `NotifyEventFlags`（webhook 推送）相互独立：推送「不在场才发」，桌面提醒
 * 「在场看别处也发」。缺省值：待答复开、异常结束开、本轮完成关、进程自行退出关
 * （单一事实源：`defaultDesktopNotifyFlags()`，src/shared/desktop-notify.ts）——
 * 与推送缺省只差 异常结束 与 进程退出 两项。
 */
export interface DesktopNotifyFlags {
  awaiting: boolean
  stop: boolean
  stopFailure: boolean
  exit: boolean
}

/**
 * v2.2.0 手机答复配置（notify.json 的 `answer` 段；缺省关——2.23=A）。
 * 开启=把应答页经隧道暴露到公网，属安全姿态变更，须显式确认风险。
 */
export interface AnswerConfig {
  enabled: boolean
  /** 一次性 token 有效期（秒；2.5=A 15 分钟） */
  ttlSec: number
  /** 桌面在场判定阈值（分钟；2.16 改写：5 分钟无键入=不在场） */
  presenceMin: number
  /** 隧道服务商（2.3f=A Cloudflare Quick Tunnel） */
  tunnel: 'cloudflare'
  /** 应答页监听端口（0=OS 动态分配） */
  pagePort: number
}

/** v2.2.0 设置页聚合视图（webhook + 事件开关 + 手机答复；cid 缺省=本地） */
export interface NotifySettingsView {
  config: NotifyConfig
  events: NotifyEventFlags
  answer: AnswerConfig
}

/** v2.2.0 手机答复通道运行时状态（设置页状态卡/桌面横幅） */
export interface AnswerRuntimeState {
  /** 归属连接（本地配置=undefined 或本地连接 cid） */
  connectionId?: string
  enabled: boolean
  tunnel: 'off' | 'starting' | 'up' | 'down' | 'missing'
  /** 公网入口基址（up 时给出；页面地址 = baseUrl + /a/<token>） */
  baseUrl?: string
  pendingCount: number
}

/** v2.2.0 桌面待答复横幅条目（server 回执/远程挂起通知） */
export interface AnswerPendingInfo {
  connectionId?: string
  pending: AnswerPendingView
  /** 手机页面地址（隧道可用时） */
  url?: string
}

/** v2.2.0 已处理事件（清横幅 + toast「已由手机答复」） */
export interface AnswerResolvedEvent {
  connectionId?: string
  pendingId?: string
  taskId: string
  by: 'phone' | 'desktop' | 'system'
  action: 'answered' | 'cancelled' | 'expired'
}

/** v2.0 远程文件条目（FilesPanel 列表） */
export interface RemoteFileEntry {
  name: string
  isDir: boolean
  size: number
  /** epoch ms；取不到=0 */
  mtimeMs: number
}

/** v2.0 传输条目（传输条/队列） */
export interface TransferItem {
  id: string
  direction: 'upload' | 'download'
  name: string
  status: 'queued' | 'active' | 'done' | 'error' | 'canceled'
  transferredBytes: number
  totalBytes: number
  error?: string
  finishedAt?: number
}

/** v2.0 文件浏览结果（FilesList） */
export interface FilesBrowseResult {
  ok: boolean
  path?: string
  entries?: RemoteFileEntry[]
  error?: string
}

// ── v2.0.2 git diff 审查（主区审查模式）──────────────────────────────

/** 审查文件条目（DiffList）：状态字母与 git status --porcelain 同源 */
export interface DiffFileEntry {
  /** 仓库相对路径（重命名=新路径） */
  path: string
  /** M=修改 A=新增 D=删除 R=重命名 U=未跟踪 */
  status: 'M' | 'A' | 'D' | 'R' | 'U'
  /** 重命名时的原路径 */
  oldPath?: string
  /** +行数（未跟踪/二进制未知为 undefined） */
  add?: number
  /** −行数 */
  del?: number
}

/** 单行 diff：type 决定着色；旧/新行号按行型各有一侧 */
export interface DiffLine {
  type: 'ctx' | 'add' | 'del'
  oldNo?: number
  newNo?: number
  text: string
}

/** 修改点（hunk）：@@ 头 + 行序列 */
export interface DiffHunk {
  /** @@ -a,b +c,d @@ 上下文（含函数名截取） */
  header: string
  lines: DiffLine[]
}

/** 单文件 diff 详情（DiffFile） */
export interface DiffFileDetail {
  path: string
  status: DiffFileEntry['status']
  /** 二进制文件无 hunks（占位提示由 UI 展示） */
  binary: boolean
  /** 超 2MB/4000 行截断（提示由 UI 展示） */
  truncated: boolean
  hunks: DiffHunk[]
}

/** DiffList 结果：HEAD 基线的工作区改动清单 */
export interface DiffListResult {
  /** 'HEAD'（V1 固定；基线选择留作扩展） */
  base: 'HEAD'
  files: DiffFileEntry[]
}

/** v2.1.0 SSH 纯终端输出流事件（ssh2 shell → xterm） */
export interface SshDataEvent {
  connectionId: string
  /** W6（2026-12-01）实例 id：首实例=cid（缺省同 connectionId，旧消费方兼容），多实例 cid#n */
  sid?: string
  data: string
}

/** v2.1.0 SSH 纯终端会话结束事件（远端退出/断连/本地关闭） */
export interface SshClosedEvent {
  connectionId: string
  /** W6 实例 id（缺省=connectionId，兼容） */
  sid?: string
}

/** 第 2 步 W1 本机终端会话（term-local.* 通道组 DTO；确认单 2.1/2.2/2.6） */
export interface TermLocalSession {
  id: string
  pid: number
  shell: string
  cwd: string
  alive: boolean
  exitCode: number | null
}

/** 第 2 步 W1 本机终端输出事件（main→renderer） */
export interface TermLocalDataEvent {
  id: string
  data: string
}

/** 第 2 步 W1 本机终端退出事件（main→renderer） */
export interface TermLocalExitEvent {
  id: string
  exitCode: number
}

/** 第 2 步 W4 上下文占用快照（task-usage 通道 DTO；确认单 4.2） */
export interface TaskUsageSnapshot {
  tokens: number | null
  model: string | null
  /** 任务空闲且输入框为空（R2 收工压缩提示的闸门；旧快照缺省按 false） */
  idle?: boolean
}

/** R1：恢复前的冷回放风险 */
export interface ResumeRiskResult {
  stale: boolean
  tokens: number | null
  idleMs: number
}

/* ── Agent CLI 抽象层（P0；设计_设计_CodeBuddyCLI与Token治理方案.md §3）─────────
 * 这一层只承载结构与跨 agent 语义，不含 fs/node 依赖；claude 适配器的返回值
 * 与改造前逐字节一致，现有 TaskUsageSnapshot / renderer DTO 不动。
 */
export type AgentId = string

/** 用量解析 DTO：tokens/model 与 TaskUsageSnapshot 同源；扩展字段供 TokenGovernor（T1）使用 */
export interface AgentUsageSnapshot {
  tokens: number | null
  model: string | null
  /** 模型上下文窗口；未知 null */
  window?: number | null
  /** 本轮输入 token（不含缓存） */
  requestTokens?: number | null
  outputTokens?: number | null
  cacheReadTokens?: number | null
  cacheWriteTokens?: number | null
  /** 请求级采样键（msgId 语义；同键在 2s 轮询中只观察一次） */
  sampleKey?: string
  /** 最近一次压缩时刻（epoch ms） */
  compactedAt?: number | null
}

/** spawn 参数装配上下文（新会话/恢复会话共用） */
export interface AgentSpawnArgsCtx {
  sessionId: string
  name: string
  /** true=恢复会话（buildResumeArgs），false/undefined=新会话（buildNewSessionArgs） */
  resume?: boolean
  skipPermissions?: boolean
  settingsPath?: string
  /** 会话固定模型（codebuddy 用 --model；claude 走 providerEnv 注入，P0 忽略此字段） */
  model?: string
}

/** 模型目录项（列表/倍率展示；倍率文本由 CLI 面板给出，不自行换算） */
export interface AgentModelInfo {
  id: string
  name?: string
  window?: number
  rateLabel?: string
  source?: 'builtin' | 'custom' | 'observed' | 'config'
}

/** 登录态：unknown=不可判定，不误判为未登录 */
export type AgentLoginState = 'logged-in' | 'need-login' | 'quota-exhausted' | 'unknown'

/**
 * Agent CLI 适配器：每个 agent 一个实现，注册表按 id 取用。
 * 进程/env/会话/用量/模型切换/hooks/登录/自检/白名单全部走此接口——
 * 新增第三个 agent 只需新增适配器 + 注册，不改业务流程。
 */
export interface AgentAdapter {
  id: AgentId
  displayName: string
  /** 解析可执行命令（失败回退裸名，与实际 spawn 行为一致） */
  resolveBin(): Promise<string>
  /** 装配 spawn 参数（新会话/恢复会话） */
  buildArgs(ctx: AgentSpawnArgsCtx): string[]
  /** 装配子进程环境（providerEnv 注入/清洗） */
  buildEnv(providerEnv?: Record<string, string>): Record<string, string>
  /** provider 注入前须剥离的继承变量 */
  envDenylist(): readonly string[]
  /** 会话 id 参数名（codebuddy=--session-id） */
  sessionIdFlag(): string
  /** 远程 VM 上的可执行名（裸名交 VM PATH 解析，与 claude 同构） */
  remoteBin(): string
  /** 会话 jsonl 路径 */
  sessionFile(cwd: string, sessionId: string): string
  /** 单行 jsonl → 用量快照；无有效 usage 返回 null */
  parseUsageLine(line: string): AgentUsageSnapshot | null
  /** 模型切换注入指令（含结尾 \r） */
  modelSwitchCommand(model: string): string
  /** CLI 是否自带自动压缩（T1 压缩治理据此避免双重触发） */
  autoCompact(): boolean
  /** 带指令的压缩注入指令（含结尾 \r） */
  compactCommand(instruction: string): string
  /** 远程自检项 id */
  selfCheckId(): string
  /** CLI 受控命令白名单校验（首 token） */
  validateCliCommand(tokens: readonly string[]): boolean
  /** 以下能力在 P1/P2 接入，P0 可缺省 */
  detectLogin?(): Promise<AgentLoginState>
  buildHooksConfig?(bridgeUrl: string): unknown
  listModels?(): Promise<AgentModelInfo[]>
}

/** 第 2 步 W4+（2026-12-01 所有者指令：下拉列探测到的全部模型） */
export interface ModelsDetectResult {
  /** provider 预设/探测 ∪ 会话历史观测（去重保序：provider 在前） */
  models: string[]
  /** 档位 → 具体模型（provider slotModels；键可缺） */
  slots: Partial<Record<'sonnet' | 'opus' | 'fable' | 'haiku', string>>
  /** 2026-12-01 验收：是否解析到 provider（owner 反馈「四档显示 CLI 默认名而非 provider 配置」） */
  hasProvider?: boolean
  /** 生效 provider 显示名（浮层标题用） */
  providerName?: string
  /** 配置取自任务同侧的远程 VM（2026-12-01 澄清） */
  remote?: boolean
}

/** 2026-12-01 所有者指令：交付清单条目（`.cwb/deliverables.json` 解析结果） */
export interface DeliverableItem {
  /** 绝对路径（相对条目已按任务 cwd 解析） */
  path: string
  label?: string
  /** 2026-12-01 所有者指令：文件生成时间（浮窗按此倒序）；读取失败=未知 */
  mtimeMs?: number
  /** 2026-12-03：由工作台自动扫描写入清单（重建时剔除旧自动项，人工条目的 label 保留） */
  auto?: boolean
}

export interface DeliverablesResult {
  files: DeliverableItem[]
  /** 任务在远程 VM（清单经 SFTP 读取） */
  remote?: boolean
  /**
   * 2026-12-01 所有者反馈补充：本次会话写入的文件（jsonl tool_use Write/Edit/MultiEdit/
   * NotebookEdit 的 file_path，最新在前、去重、≤30）。清单是人工约定，代理未维护清单时
   * 其输出的文件也能在此找到（本机 fs / 远程 VM jsonl）。
   */
  sessionWrites?: string[]
  /**
   * 2026-12-03：路径 → 最近修改时间（会话写入日志优先，文件系统 mtime 兜底）。
   * 浮窗「清空记录」只记时间点，用本字段判断文件是否在清空之后被重新写出。
   */
  modifiedAt?: Record<string, number>
}

/** T1 上下文交接建议（main→renderer；TokenGovernor 判定压缩后仍高时推送） */
export interface HandoffSuggestEvent {
  taskId: string
  /** 压缩后 token 数 */
  tokens: number
  /** 常规请求平均 token 基线 */
  baseline: number
  /** 压缩后 / 基线倍率 */
  ratio: number
  reason: 'still-high' | 'frequent-compaction'
}

/** 任务结束审查提示事件（main→renderer；每项目 10 分钟节流一次） */
export interface ReviewHintEvent {
  projectId: string
  /** 审查目标目录（worktree 任务=worktree 路径，否则项目根） */
  cwd: string
  /** 改动文件数（含未跟踪） */
  files: number
  add?: number
  del?: number
}

/** 应用更新说明条目【v1.1.0：main 解析仓库 CHANGELOG.md → 设置中心展示】 */
export interface AppChangelogEntry {
  version: string
  items: string[]
}

/** 应用更新检查结果【v1.1.0】 */
export interface AppUpdateInfo {
  current: string
  latest: string
  upToDate: boolean
  /** current→latest 更新说明（已是最新=当前版本段）；拉取失败为空数组 */
  notes: AppChangelogEntry[]
  /** 清单/CHANGELOG 拉取失败时的降级描述（不影响版本对比结论） */
  manifestError?: string
  notesError?: string
  /** v1.3：当前平台是否支持应用内自动升级（win=true；linux 检查更新可用，
   *  下载/安装被门禁拒绝——UI 显示手动更新指引，不亮侧栏更新角标） */
  platformSupported?: boolean
}

/** v1.4 本地代理统计【main local-proxy 维护 / renderer 状态卡展示】 */
export interface LocalProxyStats {
  /** 累计连接数（CONNECT + 绝对 URI 请求） */
  total: number
  /** 当前活跃连接 */
  active: number
  /** 直连路由的连接数 */
  direct: number
  /** 经外部代理路由的连接数 */
  viaProxy: number
}

/** v1.4 本地代理状态（纯隧道：按目标 host 路由直连/外部代理；不做协议翻译） */
export interface LocalProxyStatus {
  running: boolean
  /** 实际监听端口（running 时存在；被占自动 +1 重试） */
  port?: number
  /** ISO 启动时刻 */
  startedAt?: string
  stats: LocalProxyStats
}

// ── SSH 远程模式契约（S1 批0 骨架；实现/消费子任务号见各 JSDoc）──────────

/**
 * SSH 连接档案【S2 connections-store 持久化（userData/connections.json，
 * 照 providers.json 原子写+容错读先例）/ S6 设置中心编辑与侧栏服务器节点展示】
 * （1.2=A，字段集=确认单 1.2；认证=1.3=B=B 私钥+密码）。
 */
/** 只读自检单项（S2 产出；S7 接管 server 项） */
export interface SelfCheckItem {
  id: 'sshd' | 'claude' | 'node' | 'server'
  status: 'ok' | 'missing' | 'unknown'
  /** 版本摘要等非敏感信息 */
  detail?: string
}

export interface ConnectionTestResult {
  ok: boolean
  error?: string
  /** 分级错误码：refused/timeout/auth/hostKeyConfirm/hostKeyChanged/selfCheckFailed…（仅 IPC 返回对象时保留） */
  kind?: string
  /** TOFU 首连/变更时出现；SHA256:<base64> 原串 */
  hostKeyFingerprint?: string
  checks?: SelfCheckItem[]
}

export interface ConnectionRecord {
  /** uuid（保存时 id 空串=新增，照 ProviderConfig 先例；S2 分配） */
  id: string
  /** 显示名（列表/侧栏服务器节点用） */
  name: string
  /** SSH 主机（VM 地址） */
  host: string
  /** SSH 端口（通常 22；S2 校验合法端口） */
  port: number
  /** 登录用户名 */
  user: string
  /** 认证方式（1.3=B：私钥+密码两种） */
  authMethod: 'key' | 'password'
  /** 私钥文件本机路径（authMethod='key' 时；S2 校验存在性） */
  keyPath?: string
  /**
   * base64(safeStorage 密文)——authMethod='password' 时的 SSH 密码
   * （1.4=A：Electron safeStorage 加密存 userData，凭据不落明文不入仓库）。
   * 仅 S2 connections-store 读写；renderer 经 saveConnection 传入后不回读展示。
   */
  /**
   * 一次性明文 password（saveConnection 单程传递专用）：
   * authMethod='password' 时=SSH 密码，'key' 时=可选私钥口令。
   * 仅 main 侧 parseConnectionInput 读取并即刻 safeStorage 加密，绝不进任何
   * 持久化/日志/回传（list()/get() 输出与 store 内部档案均不含本字段）。
   * 注意：把明文放进 passwordEncrypted 会被 main 视为既有密文原样传入而在
   * save 合并时丢弃（历史 bug：新建密码认证连接保存必失败——密码认证必须
   * 提供密码）。
   */
  password?: string
  passwordEncrypted?: string
  /**
   * TOFU 首连确认后锁定的 host key 指纹（1.5=A）；后续指纹变更阻断+告警（S2）。
   */
  lastHostKeyFingerprint?: string
  /** ISO 8601 */
  createdAt: string
  /**
   * v2.1.1 连接类型（用户需求：纯 SSH 连接可保存，仅针对 SSH，不支持 claude 开发）：
   * - 'dev'=远程开发机（现状）：claude 任务/自检 claude+node/cwb-server 可安装
   * - 'ssh'=纯 SSH 主机：仅 SSH 控制台与文件面板——跳过 claude 自检、永不触发
   *   cwb-server 安装、不可注册远程项目
   * 缺省 'dev'（存量档案零迁移）。
   */
  kind?: 'dev' | 'ssh'
  /**
   * 连接分组（目录）名（v2.1.6：连接管理按目录整理——SSH 视图侧栏按此分节；
   * 空/缺省=「未分组」）。仅影响展示收纳，不参与任何连接逻辑。
   */
  group?: string
}

/**
 * 连接认证材料（S1 定形状 / S2 connect 时由 ConnectionRecord 解出使用；不落盘）。
 * passwordEncrypted 同 ConnectionRecord 字段语义（safeStorage 密文 base64）。
 */
export type ConnectionAuth =
  | { method: 'key'; keyPath: string }
  | { method: 'password'; passwordEncrypted: string }

/**
 * 连接运行时状态（5.4=A：独立运行时维度，不写 tasks.json——断连是瞬态可自愈，
 * 不污染持久状态机）【S2 唯一产生 / S4 路由与 S6 状态着色消费】。
 */
export type ConnectionRuntimeState = 'connected' | 'connecting' | 'reconnecting' | 'offline'

/**
 * 连接状态变迁事件载荷【S2 唯一产生（经 S1 ipc.ts broadcastConnectionState 挂钩
 * → cwb:event:connection-state-changed）/ S6 侧栏服务器节点与断连冻结层消费】（A2 权属）。
 */
export interface ConnectionStateChangedEvent {
  connectionId: string
  state: ConnectionRuntimeState
  /** 自动重连尝试序号（state='reconnecting' 时存在；5.7=A 指数退避 1s→2s→5s→10s 封顶） */
  attempt?: number
}

/**
 * 远程 server 日志事件载荷【S3 产生（server.log 帧，脱敏元数据）/ S4 桥接为
 * cwb:event:remote-server-log / S6 安装升级弹窗消费】。8.1=A：仅元数据——
 * 终端内容（代码/可能的密钥）不落盘不进日志。
 */
export interface RemoteServerLogEvent {
  connectionId: string
  level: 'info' | 'warn' | 'error'
  message: string
}

/**
 * SFTP 目录浏览结果【S2 实现（ConnectionManager.sftp.list）/ S6 远程项目注册
 * 对话框的目录浏览器消费（3.1=C 手输+SFTP 浏览器）】。
 */
export interface SftpBrowseResult {
  ok: boolean
  /** 浏览成功的远端当前绝对路径（缺省请求=远端 home） */
  path?: string
  /** 目录条目（排序由 S2 定；不含 . / ..） */
  entries?: Array<{ name: string; isDir: boolean }>
  /** ok=false 时的分级错误文案（2.3=A，i18n conn.err.*） */
  error?: string
}

/**
 * 远程代理配置（6.4=c：代理由远程 server 内置，配置存 VM 侧，客户端经 SSH/
 * server 协议读写）【S4 定字段终态并实现协议转发 / S6 设置页「远程代理」消费】。
 */
export interface RemoteProxyConfig {
  /** 外部代理 URL（空/缺省=直连；路由语义沿用 v1.4 local-proxy） */
  proxyUrl?: string
}

/** 远程代理状态（6.4=c；统计口径同 LocalProxyStats）【S4 经协议 proxy.status 透出】 */
export interface RemoteProxyStatus {
  running: boolean
  /** VM 侧监听端口（running 时存在） */
  port?: number
  /** ISO 启动时刻 */
  startedAt?: string
  stats: LocalProxyStats
  /** 当前生效配置（proxy.config.get 读取） */
  config?: RemoteProxyConfig
}

/** 应用自更新进度事件【v1.1.0：下载/校验/就绪/安装中/出错】 */
export type AppUpdateProgressEvent =
  | { phase: 'downloading'; percent: number }
  | { phase: 'verifying' }
  | { phase: 'ready' }
  /** v1.2.1 自动升级：已下载就绪，正在等运行中的任务结束（count=当前运行任务数） */
  | { phase: 'waiting-tasks'; count: number }
  | { phase: 'installing' }
  | { phase: 'error'; error: string }
  /**
   * v1.2.1 启动自动检查结果（含版本对比与更新说明）：renderer 据此更新侧栏角标与
   * 设置中心说明，无需再次自查（与 checkAppUpdate 的缓存同源）。
   */
  | { phase: 'available'; info: AppUpdateInfo }

/** main 侧应用设置（v0.9：关闭行为/开机自启——userData/settings.json） */
export interface AppSettings {
  /** 关窗=最小化到托盘（true，v0.5⑥ 默认）/ 直接退出（false，退出仍走运行任务 confirm） */
  closeToTray: boolean
  /** 开机自启（app.setLoginItemSettings） */
  launchAtLogin: boolean
  /**
   * 界面语言（v1.2.0）：renderer 是权威（localStorage），打开/切换语言时同步到此，
   * 供 main 侧的托盘菜单与退出确认框取文案。缺省='zh'。
   */
  language?: 'zh' | 'en'
  /* ── v2.0 远程文件管理（下载落位；确认单：目录/方式/按连接分档）────── */
  /** 下载根目录（空串=默认「系统下载目录/SSH Workbench」） */
  downloadDir?: string
  /** direct=直接存入（同名自动重命名）；ask=每次弹保存框。缺省 direct */
  downloadMode?: 'direct' | 'ask'
  /** 按连接分子目录（缺省 true） */
  downloadPerConnection?: boolean
  /** v2.0 文件面板 per-connection 目录记忆（cid → 远端路径） */
  filesPanelPath?: Record<string, string>
  /** 第 2 步 W3（确认单 6.2）：SSH 侧栏分组（目录）节折叠态（组名 → 合拢） */
  sshGroupCollapsed?: Record<string, boolean>
  /** v2.1.0 SSH 纯终端分栏比例（connectionId → 上半占比 0.2–0.75） */
  sshSplit?: Record<string, number>
  /** v2.0.1 侧栏作用域：'all' | 'local' | 连接 id（连接删除后消费点归一回 all） */
  sidebarScope?: string
  /**
   * 自动升级（v1.2.1，缺省 true）：启动静默检查 → 有新版本后台下载校验 →
   * 运行中的任务全部结束后自动退出替换重启（有任务在跑时不打断）。
   * false 时仅检查并提示，由用户在设置中心手动升级。
   */
  autoUpdate?: boolean
  /** v1.4 本地代理随应用启动（缺省 false；运行期间任务 HTTP_PROXY 统一指向
   * 本地代理，停止则回退直接注入 provider 代理配置） */
  proxyAutoStart?: boolean
  /**
   * SSH 远程模式侧栏持久化键（S1 批0 锁键，3.7/3.8/3.10；S6 消费——renderer
   * 写入经 setAppSettings，main 侧仅存取不解释）。缺省不落键=现行为。
   */
  /** 侧栏宽度像素（3.7=A 可拖拽调宽 240–480，跨会话记住） */
  sidebarWidth?: number
  /** 整栏折叠态持久化（3.10=A：推翻 A17「折叠态刷新重置」） */
  sidebarCollapsedPersist?: boolean
  /** P3：新建任务默认 agent CLI（缺省 claude；旧数据零迁移） */
  defaultAgentId?: AgentId
  /**
   * v2.4.0 上下文窗口大小（token）：占用条百分比与 Token 治理压缩/交接阈值共用。
   * 缺省不落键=200k；写入经 normalizeContextWindowTokens 白名单校验（10k–2M）。
   */
  contextWindowTokens?: number
  /**
   * 仅压缩不交接（缺省 false）：开启后不再提示「切换并交接」，
   * 避免长任务进行中用摘要替代仍在生长的现场而丢信息；自动压缩照常。
   */
  compactOnly?: boolean
  /** 服务器节点折叠态（3.8=A：连接档案 id → 折叠/展开） */
  serverNodesCollapsed?: Record<string, boolean>
  /**
   * v2.3.0 桌面提醒开关（确认单 1.19=A：独立一组，存本机 settings.json）。
   * 可选字段：缺省不落键——消费点用 `defaultDesktopNotifyFlags()` 兜底。
   */
  desktopNotify?: DesktopNotifyFlags
}

/**
 * v2.3.0 注意力事件种类（确认单 1.2）。前三种复用手机答复的 `AnswerKind`（同源 hook）；
 * form=其它表单类待答复；stop / stopFailure 以 Stop / StopFailure hook 为源；
 * exit 仅在进程自行退出（`status === 'exited'`）时发。
 */
export type AttentionKind = AnswerKind | 'form' | 'stop' | 'stopFailure' | 'exit'

/**
 * v2.3.0 hook 级注意力事件（随活动态一并下发，取代「每 5 分钟才提醒一次」的粗粒度）。
 * - at / firstAt：epoch 毫秒；firstAt = 本段 awaiting 最早时刻（「已等」文案）
 * - seq：本段 awaiting 内第几次待答复 hook（限频依据）
 * - questions：本载荷的问题数（载荷不可解析或远程回放空体时取 1）
 * - episodeQuestions：本段 awaiting 累计问题数（「N 个问题」文案）
 * - 离开 awaiting 时 firstAt / seq / episodeQuestions 归零
 * 不含问题原文、命令、回复摘要（1.35）。
 */
export interface TaskAttentionEvent {
  taskId: string
  kind: AttentionKind
  at: number
  firstAt: number
  seq: number
  questions: number
  episodeQuestions: number
}

/** v2.3.0 系统通知被点击（main → renderer；taskId=null 落收件箱） */
export interface NotifyOpenEvent {
  taskId: string | null
}

/** v2.3.0 系统通知发送失败（main → renderer）；reason 为元数据码，不含内容 */
export interface NotifyFailedEvent {
  taskId: string | null
  reason: string
}

/** 任务活动状态事件（v3.2：'busy'=执行中黄转圈 | 'awaiting'=待答复红 | 'idle'=就绪绿） */
export interface TaskActivityEvent {
  taskId: string
  activity: 'busy' | 'awaiting' | 'idle'
}

/** 事件订阅退订函数 */
export type Unsubscribe = () => void

/** createTask 隔离选项【S3 经人工确认对话框传入 / S2 校验】 */
export interface CreateTaskOptions {
  /** 'worktree' 仅对 git 项目合法（非 git 项目的 worktree 请求 main 侧报错）；'shared' 共享项目根 */
  isolation: 'worktree' | 'shared'
  /** agent CLI（P1）：缺省 claude；codebuddy 目前仅本地项目可用 */
  agentId?: AgentId
  /** 传 true 时 spawn 附加 --dangerously-skip-permissions（缺省=关闭，安全默认） */
  skipPermissions?: boolean
  /** v1.4 任务指定 provider（ProviderConfig.id；缺省=默认 provider） */
  providerId?: string
  /** v1.4 任务指定模型（缺省=provider.defaultModel） */
  model?: string
  /** v1.4 任务模型模式：'auto'=CLI 自主选择（不注入 ANTHROPIC_MODEL） */
  modelMode?: 'auto'
}

/**
 * 模型服务 provider 档案【v1.4（参考 cc-switch）：main providers-store 持久化 /
 * renderer 设置中心「模型服务」编辑 / createTask-resumeTask 解析注入 env】。
 *
 * 本工具只做 API 配置注入（用户确认的边界）：协议兼容由 claude CLI 与 API 网关
 * 承担——baseUrl 必须是 claude 可用的 Anthropic 协议端点根（Anthropic 格式直连；
 * OpenAI 格式网关须自行提供 Anthropic 兼容入口），format 仅作配置标识与 UI 展示。
 */
export interface ProviderConfig {
  /** uuid（保存时 id 空串=新增） */
  id: string
  /** 显示名（列表/任务选择下拉用） */
  name: string
  /** 端点协议标识（anthropic=官方或兼容直连；openai=网关侧为 chat completions 格式） */
  format: 'anthropic' | 'openai'
  /** Anthropic 协议端点根（如 https://open.bigmodel.cn/api/anthropic）；无尾斜杠，main 侧归一 */
  baseUrl: string
  /** API Key 属凭据——仅存本机 userData/providers.json，不入仓库、不上传（红线，照 notify.json 先例） */
  apiKey: string
  /** 鉴权头形态：auth_token=ANTHROPIC_AUTH_TOKEN（Bearer，缺省，cc-switch 同款）；api_key=ANTHROPIC_API_KEY（x-api-key） */
  apiKeyType?: 'auth_token' | 'api_key'
  /** 预设模型列表（任务级下拉候选；空列表允许——纯手填） */
  models: string[]
  /**
   * v1.4.1 每模型声明：支持 1M 长上下文（设置页单行勾选；[1m] 类命名自动预勾）。
   * 仅本机标记展示（模型行/下拉候选提示），不改变 spawn 注入的模型名。
   */
  models1M?: string[]
  /** 该 provider 的缺省模型（任务未指定 model 时注入 ANTHROPIC_MODEL） */
  defaultModel?: string
  /**
   * 网络代理（v1.4，照搬 cc-switch：Anthropic 原生格式直连官方 api.anthropic.com 需开代理）。
   * 非空时 spawn 注入 HTTP_PROXY/HTTPS_PROXY（大小写双写）+ NO_PROXY=127.0.0.1,localhost
   * （本机 hooks 回调豁免，防代理劫持工作台自身链路）；国内直连端点留空。
   */
  proxyUrl?: string
  /**
   * 档位映射（v1.4，Anthropic 格式）：claude CLI 按档位（Sonnet/Opus/Fable/Haiku）选模型时
   * 落到对应具体模型——注入 ANTHROPIC_DEFAULT_SONNET/OPUS/FABLE/HAIKU_MODEL。
   * 任务级"固定模型"（ANTHROPIC_MODEL）优先于档位映射；"CLI 自主"时档位映射仍生效。
   */
  slotModels?: {
    sonnet?: string
    opus?: string
    fable?: string
    haiku?: string
  }
}

/** providers 持久化整体状态【providers.json 的文件形状】 */
export interface ProviderRegistryState {
  providers: ProviderConfig[]
  /** 默认（当前）provider；未配置任何默认时缺省（任务与全局回退：不注入，行为与 v1.3 前一致） */
  defaultProviderId?: string
}

export interface RemoveTaskOptions {
  /** true 时连带清理 .cwb-worktrees/<taskId>（git worktree remove） */
  deleteWorktree: boolean
}

export interface GitBranchInfo {
  name: string
  /** refs/remotes/ 下的分支 */
  isRemote: boolean
  upstream?: string
  ahead?: number
  behind?: number
  short: string
}

export interface GitCommitInfo {
  /** git --graph 的 ASCII 前缀（渲染层逐字符画：* 点 / | 竖线 / \ / 斜线） */
  graph: string
  hash: string
  short: string
  author: string
  /** ISO（--date=iso8601-strict） */
  date: string
  subject: string
  /** %D 装饰（HEAD, origin/main, tag: v1…）原样 */
  refs?: string
}

export type GitFileStatus = 'A' | 'M' | 'D' | 'R' | 'T' | 'C'

export interface GitCommitFileInfo {
  path: string
  /** R=改名时的原路径 */
  oldPath?: string
  status: GitFileStatus
  add?: number
  del?: number
}

export interface GitStashInfo {
  index: number
  short: string
  message: string
}

export interface GitRemoteInfo {
  name: string
  fetchUrl: string
  pushUrl?: string
}

export interface GitRepoStatus {
  current: string
  detached?: string
  branches: GitBranchInfo[]
  remotes: GitRemoteInfo[]
  stashes: GitStashInfo[]
  /** 工作区变更文件数（porcelain 行数） */
  wcCount: number
}


export type GitMergeMode = 'default' | 'ff-only' | 'no-ff'
export type GitPullMode = 'default' | 'rebase' | 'ff-only'

/** Git 动作统一载荷（gitAction IPC；危险模式（-D/-f/push/drop/remove）确认窗在 renderer） */
export type GitActionPayload =
  | { op: 'switch'; branch: string }
  | { op: 'switchTrack'; local: string; remoteRef: string }
  | { op: 'createBranch'; name: string; base?: string }
  | { op: 'merge'; branch: string; mode: GitMergeMode }
  | { op: 'pull'; mode: GitPullMode }
  | { op: 'push'; force?: boolean; remote?: string; branch?: string; setUpstream?: boolean }
  | { op: 'deleteBranch'; branch: string; force?: boolean }
  | { op: 'cherryPick'; hash: string }
  | { op: 'stashPush'; message?: string }
  | { op: 'stashPop'; index: number; apply?: boolean }
  | { op: 'stashDrop'; index: number }
  | { op: 'remoteAdd'; name: string; url: string }
  | { op: 'remoteSetUrl'; name: string; url: string }
  | { op: 'remoteRemove'; name: string }

export interface StopTaskOptions {
  /**
   * true=静默停止（关任务窗口引发）：跳过「已停止」终态推送（本地与 server 两侧）。
   * 完成推送（Stop/StopFailure hook）不受影响。用户 2026-11-17 指令。
   */
  quiet?: boolean
}

/**
 * window.cwb —— preload 暴露给 renderer 的完整 API（34 法）
 * 生产者：S2（main 侧 handler）+ S1.5（preload 桥接映射）；消费者：S3（renderer）
 */
export interface CWBApi {
  /** 运行平台（'win32' | 'linux' | 'darwin'；v1.3 跨平台适配——UI 据此分支：
   *  默认字体/claude 安装命令展示/windowsPty 终端选项/更新角标门禁） */
  readonly platform: string

  // ── projects（4）─────────────────────────────
  /** 全部项目 */
  listProjects(): Promise<ProjectRecord[]>
  /** 打开目录注册项目（git 检测、按 dir 查重，重复则返回既有记录） */
  addProject(dir: string): Promise<ProjectRecord>
  /** 移除项目记录（不删磁盘目录；其任务一并停止并移除记录，worktree 保留由用户手清） */
  removeProject(id: string): Promise<void>
  /** 重命名项目（仅显示名） */
  renameProject(id: string, name: string): Promise<ProjectRecord>

  // ── tasks（6）────────────────────────────────
  /** 任务列表（projectId 省略=全部） */
  listTasks(projectId?: string): Promise<TaskRecord[]>
  /**
   * 新建任务并 spawn claude（--session-id <新uuid> -n <name>；cwd 由 isolation 决定）
   * isolation 经 UI 人工确认后传入（git 项目 worktree 需用户在对话框确认）
   */
  createTask(projectId: string, name: string, opts: CreateTaskOptions): Promise<TaskRecord>
  /** 恢复任务：spawn claude --resume <sessionId> -n <当前name>（cwd 不变）；仅 stopped 状态可恢复 */
  /** cold=true：用户确认仍要恢复陈旧会话——登记首采样排除 + 60s 压缩宽限（R1） */
  resumeTask(taskId: string, cold?: boolean): Promise<TaskRecord>
  /** 停止任务：kill PTY → status='stopped' + onTaskUpdate 推送；quiet=关窗口停止不推送 */
  stopTask(taskId: string, opts?: StopTaskOptions): Promise<void>
  /** 删除任务（opts.deleteWorktree=true 时连带清理 worktree） */
  removeTask(taskId: string, opts: RemoveTaskOptions): Promise<void>
  /** 重命名任务（仅元数据 name） */
  renameTask(taskId: string, name: string): Promise<TaskRecord>
  /**
   * 切换"跳过权限确认"（仅元数据；下次 spawn 生效）并广播 TaskUpdate。
   * 【v0.3.1 契约变更·第 17 法】
   */
  setTaskSkipPermissions(taskId: string, on: boolean): Promise<TaskRecord>

  // ── pty（2）──────────────────────────────────
  /** 写入终端（用户键入） */
  ptyWrite(taskId: string, data: string): void
  /** 终端尺寸变化联动 */
  ptyResize(taskId: string, cols: number, rows: number): void
  /**
   * v2.3.0 上报前台任务（桌面提醒的抑制依据，确认单 1.21）：有焦点且该任务在前台可见
   * 才静默待答复通知。taskId=null 表示无前台任务（Git / SSH / 审查前台，或有浮层遮挡）。
   * renderer 只在值变化时发；订阅建立时发一次初值。SEND 面，无往返。
   */
  reportForeground(taskId: string | null): void

  // ── events（3）────────────────────────────────
  /** PTY 输出订阅；返回显式退订函数（任务删除/组件卸载必调用） */
  onPtyData(cb: (e: PtyDataEvent) => void): Unsubscribe
  /** 任务记录变更订阅；返回显式退订函数 */
  onTaskUpdate(cb: (t: TaskUpdateEvent) => void): Unsubscribe
  /**
   * 任务活动状态订阅（v3.2 事件驱动：busy 黄转圈/awaiting 红/idle 绿）。
   * 源=claude CLI hooks（PermissionRequest/UserPromptSubmit/Stop 族经 localhost HTTP）
   * + 本地合成（Esc 中断、字节兜底）；持久 status 仍走 onTaskUpdate。
   * 【v3.2 契约变更·第 18 法】
   */
  onTaskActivity(cb: (e: TaskActivityEvent) => void): Unsubscribe
  /** v2.3.0 hook 级注意力事件订阅（待答复 / 完成 / 异常 / 退出）；返回显式退订函数 */
  onTaskAttention(cb: (e: TaskAttentionEvent) => void): Unsubscribe
  /** v2.3.0 系统通知被点击；返回显式退订函数 */
  onNotifyOpen(cb: (e: NotifyOpenEvent) => void): Unsubscribe
  /** v2.3.0 系统通知发送失败；返回显式退订函数 */
  onNotifyFailed(cb: (e: NotifyFailedEvent) => void): Unsubscribe

  // ── dialog（1）───────────────────────────────
  /** 原生目录选择框（main 侧 dialog.showOpenDialog）；取消返回 null */
  pickDirectory(): Promise<string | null>


  // ── skills（3，v0.5③）──────────────────────
  /** 全部 skill（用户级+项目级；项目级需先有项目记录） */
  listSkills(cid?: string, agentId?: 'claude' | 'codebuddy'): Promise<SkillInfo[]>
  /** 导入本地 skill 文件夹（复制到目标 scope；同名冲突报错） */
  importSkillFolder(fromDir: string, target: { scope: 'user' | 'project'; projectId?: string }, cid?: string, agentId?: 'claude' | 'codebuddy', fromRemote?: boolean): Promise<SkillInfo>
  /** 移除 skill（回收站 shell.trashItem；main 做 realpath 归属校验） */
  removeSkill(skill: SkillInfo, cid?: string): Promise<void>

  // ── cli 执行（3，v0.5③）────────────────────
  /**
   * 校验并启动 claude CLI 命令（独立隐藏 PTY；白名单 {plugin,update,upgrade,mcp}）→ commandId。
   * M10（SSH 远程，S1 加法签名）：可选 connectionId——指定时命令经 SSH 在该连接的
   * VM 内执行（S5 路由实现）；缺省=本机执行（既有调用零改动零行为变化）。
   */
  runCliCommand(command: string, connectionId?: string): Promise<{ commandId: string }>
  /** CLI 输出订阅（disposer 模式同 onPtyData） */
  onCliOutput(cb: (e: CliOutputEvent) => void): Unsubscribe
  /** 终止 CLI 命令（弹窗关闭防孤儿） */
  killCliCommand(commandId: string): void

  // ── claude 版本/更新/安装（3，v0.5⑤）───────
  /** 当前 claude CLI 版本+实际路径（version='' 表示未安装） */
  getClaudeVersionInfo(cid?: string): Promise<{ version: string; path: string }>
  /** 检查更新（npm registry 对比；无 node 环境 degraded=true） */
  checkClaudeUpdate(cid?: string): Promise<{ current: string; latest: string; upToDate: boolean; degraded?: boolean }>
  /** 下载安装 claude CLI（固定模板：native=官方安装器 / npm=npm install -g；输出走 onCliOutput） */
  installClaudeCli(method: 'native' | 'npm', cid?: string): Promise<{ commandId: string }>
  /** v2.4.2 安装 CodeBuddy CLI（本机固定 npm 模板 / 远程 sudo -S 通道；输出走 onCliOutput） */
  installCodebuddyCli(cid?: string): Promise<{ commandId: string }>
  /** v2.4.2 一次性执行 CodeBuddy 账号命令（/login 切换账号、/logout 退出；输出走 onCliOutput） */
  codebuddyAccountCommand(command: '/login' | '/logout'): Promise<{ commandId: string }>

  // ── 应用设置（2，v0.9）─────────────────────
  /** 读取 main 侧应用设置（关闭行为/自启） */
  getAppSettings(): Promise<AppSettings>
  /** 保存应用设置（patch 合并），返回保存后全量 */
  setAppSettings(patch: Partial<AppSettings>): Promise<AppSettings>

  // ── 会话导入（1，v0.9 追加）───────────────
  /** 扫描该目录的 claude CLI 历史会话→生成可恢复任务（幂等，跳过已导入）；返回新增列表 */
  importTasksFromSessions(projectId: string): Promise<TaskRecord[]>

  // ── 字体扫描（1，v0.9.4）──────────────────
  /** 本机已安装等宽字体（字形宽度实测判定，图标字体过滤，结果缓存）；失败返回 [] */
  getInstalledMonoFonts(): Promise<string[]>

  // ── 外部链接（1，v1.0.8）───────────────────
  /**
   * 用系统默认浏览器打开 URL（shell.openExternal）。
   * main 侧协议白名单 http/https（file:、javascript: 等一律拒绝返回 false）——
   * 终端输出属不可信内容，OSC 8/WebLinks 链接必须经此出口而非 window.open。
   */
  openExternal(url: string): Promise<boolean>

  // ── 内置使用帮助（v2.4.1）──────────────────
  /** 读取随版本打包的 docs/使用帮助.md；失败时 text='' 并给 error（不抛异常） */
  helpGet(): Promise<{ text: string; error?: string }>

  // ── 应用自更新（3+1 事件，v1.1.0）──────────
  /**
   * 检查自身更新（GitHub Releases 清单 + CHANGELOG 更新说明；网络失败逐项降级）。
   * v1.2.1：非 force 时复用 main 侧缓存/进行中的检查（启动自动检查与手动检查不重复请求）。
   */
  checkAppUpdate(force?: boolean): Promise<AppUpdateInfo>
  /** 下载安装包并 sha256 校验（进度走 onAppUpdateProgress）；需先 checkAppUpdate */
  downloadAppUpdate(): Promise<{ ok: boolean; error?: string }>
  /** 退出并替换重启（写更新器脚本 → 杀 PTY 树正常退出 → 覆盖安装 → 拉起新版） */
  installAppUpdate(): Promise<{ ok: boolean; error?: string }>
  /** 自更新进度订阅（disposer 模式同 onPtyData） */
  onAppUpdateProgress(cb: (e: AppUpdateProgressEvent) => void): Unsubscribe

  // ── claude CLI 更新说明（1，v1.1.0）─────────
  /**
   * claude CLI 新版本更新说明（官方仓库 CHANGELOG 区间解析；raw Range 请求 +
   * releases.atom 兜底，双路失败返回 error）。参数取 checkClaudeUpdate 结果。
   */
  getClaudeChangelog(
    current: string,
    latest: string
  ): Promise<{ notes: AppChangelogEntry[]; error?: string }>

  // ── Skill 市场（3，v1.2.0）─────────────────
  /** 从本机已配置 marketplace 目录搜索 skill（空 query = 按安装量排序的推荐列表） */
  searchSkillMarket(query: string, marketplace?: string, limit?: number, cid?: string): Promise<SkillMarketEntry[]>
  /** 已配置的 marketplace 概要（名称 + 条目数；用于过滤器） */
  listSkillMarketplaces(cid?: string): Promise<SkillMarketplaceInfo[]>
  /**
   * 安装市场 skill：`claude plugin install <name>@<marketplace> -y`
   * （经 CLI 受控模板执行；返回 commandId 供弹窗挂 onCliOutput 展示进度）
   */
  installMarketSkill(
    installId: string,
    cid?: string
  ): Promise<{ ok: boolean; commandId?: string; error?: string }>
  /** 刷新所有 marketplace 目录（`claude plugin marketplace update`，走 CLI 网络/凭据策略） */
  refreshSkillMarket(cid?: string): Promise<{ ok: boolean; commandId?: string; error?: string }>
  /**
   * v1.2.1 启用/停用插件（`claude plugin enable|disable <id> -s user`）。
   * pluginId 必须来自已安装记录（main 侧白名单校验），否则直接返回错误不启动进程。
   */
  setSkillPluginEnabled(
    pluginId: string,
    enabled: boolean,
    cid?: string
  ): Promise<{ ok: boolean; commandId?: string; error?: string }>

  // ── webhook 通知（3，v0.5④N）───────────────
  /** 读取通知配置（默认 {url:'', enabled:false}） */
  getNotifyConfig(cid?: string): Promise<NotifyConfig>
  /** v2.0.1 通知留痕（"没收到推送"自诊）：最近 8 次推送尝试 + 本机开关态 */
  getNotifyTrail(): Promise<{
    trail: Array<{ at: string; taskId: string; status: string; detail?: string }>
    localEnabled: boolean
  }>
  onNotifyTrail(cb: (e: { at: string; taskId: string; status: string; detail?: string }) => void): () => void
  /** 保存 webhook 配置 */
  setNotifyWebhook(url: string, enabled: boolean, cid?: string): Promise<NotifyConfig>
  /** 立即推送测试消息 */
  sendTestNotify(cid?: string): Promise<{ ok: boolean; error?: string }>

  // ── 推送事件开关与手机答复（v2.2.0）───────────────
  /** 设置页聚合读取：webhook + 事件开关 + 手机答复（cid 缺省=本地文件） */
  getNotifySettings(cid?: string): Promise<NotifySettingsView>
  /** 保存事件开关（部分更新；远程 → VM 侧 notify.json read-modify-write） */
  setNotifyEvents(patch: Partial<NotifyEventFlags>, cid?: string): Promise<NotifyEventFlags>
  /** 保存手机答复配置（部分更新；数值越界抛错） */
  setAnswerConfig(patch: Partial<AnswerConfig>, cid?: string): Promise<AnswerConfig>
  /** 桌面中止挂起（「改本机输入」）：pendingId 与 taskId 二选一/同给 */
  cancelAnswer(pendingId?: string, taskId?: string, cid?: string): Promise<void>
  /** 待答复通知（桌面横幅；server 回执与远程任务挂起均经此） */
  onAnswerPending(cb: (e: AnswerPendingInfo) => void): () => void
  /** 已处理（手机/桌面/系统）：清横幅 + toast */
  onAnswerResolved(cb: (e: AnswerResolvedEvent) => void): () => void
  /** 答复通道状态（隧道/挂起计数；设置页状态卡） */
  onAnswerState(cb: (e: AnswerRuntimeState) => void): () => void

  // ── 模型服务 provider（5，v1.4）─────────────
  /** 全部 provider 档案 + 默认 id（设置中心「模型服务」与新建任务选择的数据源） */
  listProviders(cid?: string): Promise<ProviderRegistryState>
  /**
   * 新增/编辑 provider（id 空串=新增）；main 侧校验（名称/baseUrl 非空、format 合法、
   * baseUrl 为 http(s)）拒绝抛带原因 Error。返回保存后记录（含分配的 id）。
   */
  saveProvider(provider: ProviderConfig, cid?: string): Promise<ProviderConfig>
  /**
   * 删除 provider（引用它的任务不级联清理——回退默认链）；被删者恰为默认时默认清空。
   * 不存在返回错误。
   */
  removeProvider(id: string, cid?: string): Promise<void>
  /** 设默认 provider（id 空串=取消默认）；不存在返回错误 */
  setDefaultProvider(id: string, cid?: string): Promise<void>
  /**
   * v1.4 模型列表探测：GET {baseUrl}/v1/models（Anthropic/OpenAI 同形响应 {data:[{id}]}）；
   * provider 配了代理时走代理出口。失败返回 ok:false + error（网络/鉴权）。
   */
  probeProviderModels(id: string, cid?: string): Promise<{ ok: boolean; models?: string[]; error?: string }>
  /** v1.7.0 provider 跨作用域复制（源/目标：{kind:'local'} 或 {kind:'remote',id:连接id}；源侧重分配 id） */
  copyProvider(source: { kind: 'local' } | { kind: 'remote'; id: string }, target: { kind: 'local' } | { kind: 'remote'; id: string }, providerId: string): Promise<ProviderConfig>
  /* ── v2.0 远程文件管理 ──────────────────────────────────────────── */
  /** 目录清单（缺省=远端 home；realpath 解析后返回） */
  listRemoteFiles(cid: string, path?: string): Promise<FilesBrowseResult>
  mkdirRemote(cid: string, path: string): Promise<void>
  renameRemote(cid: string, from: string, to: string): Promise<void>
  /** 删除（v2.0.1 用户指令：直接删除不进回收站）：文件=unlink；目录=递归 rm -rf */
  deleteRemote(cid: string, path: string, isDir: boolean): Promise<void>
  /**
   * v2.2.4 压缩：dir 内选中条目打 tar.gz（<name>，相对 dir）。碰撞（name 已存在）
   * 抛错——确认弹窗内就近显示；成功后调用方刷新目录。纯 SSH 与开发连接同链
   * （connection.exec，不依赖 cwb-server）。
   */
  compressRemote(cid: string, dir: string, name: string, entries: string[]): Promise<void>
  // ── v2.2.5 Git 管理（本地/远程项目同链；结果 {ok} | {ok:false,error}）──
  gitStatus(projectId: string): Promise<{ ok: true; status: GitRepoStatus } | { ok: false; error: string }>
  /** v2.2.7：branch 给定=只看该分支提交（本地/远程 ref 均可）；缺省=全分支 */
  gitLog(projectId: string, limit?: number, branch?: string): Promise<
    { ok: true; commits: GitCommitInfo[] } | { ok: false; error: string }
  >
  gitCommitDetail(
    projectId: string,
    hash: string
  ): Promise<
    | { ok: true; message: string; author: string; date: string; files: GitCommitFileInfo[] }
    | { ok: false; error: string }
  >
  /** 单文件在某提交的 diff（DiffFileDetail——审查视图同款渲染） */
  gitCommitFileDiff(
    projectId: string,
    hash: string,
    path: string
  ): Promise<{ ok: true; detail: DiffFileDetail } | { ok: false; error: string }>
  gitAction(projectId: string, action: GitActionPayload): Promise<{ ok: boolean; error?: string }>
  /**
   * v2.2.5（用户需求 2026-11-23）：**用当前表单参数探测模型**（新增 provider 不必先
   * 保存）——draft 字段与 ProviderConfig 同口径；scopeCid 给定时经 VM 探测（远程作用域）。
   */
  /**
   * v2.2.6 Electron 原生 clipboard 桥（终端粘贴/复制与 hash 复制）——Electron 44
   * clipboard 为 Promise API，但**无 navigator.clipboard 的权限/瞬时手势/焦点约束**
   * （后者会静默 reject 致粘贴失灵），见 preload 注释。
   */
  clipboardReadText(): Promise<string>
  clipboardWriteText(text: string): Promise<void>
  probeProviderModelsDraft(
    draft: {
      baseUrl: string
      apiKey: string
      apiKeyType?: 'auth_token' | 'api_key'
      format?: 'anthropic' | 'openai'
      proxyUrl?: string
    },
    scopeCid?: string
  ): Promise<{ ok: boolean; models?: string[]; error?: string }>
  /** 小文本文件双击本机打开（文本扩展白名单 + <10MB；返回本机临时路径） */
  /**
   * v2.1.7 双击编辑（用户确认设计）：读远端文本（≤5MB；二进制拒绝）。
   * mtimeMs 供保存前冲突复核；binary=true 时 content 为空。
   */
  readRemoteTextFile(
    cid: string,
    remotePath: string
  ): Promise<{ ok: true; content: string; size: number; mtimeMs: number } | { ok: false; error: string; binary?: boolean; tooLarge?: boolean }>
  /** 直写远端文本（SFTP 覆写；baseMtimeMs 给出且远端已变 → conflict=true 不写） */
  writeRemoteTextFile(
    cid: string,
    remotePath: string,
    content: string,
    baseMtimeMs?: number
  ): Promise<{ ok: true; mtimeMs: number } | { ok: false; error: string; conflict?: boolean }>
  /** 清掉传输记录里已完成/失败/取消的项（活动项保留；成功后广播进度事件） */
  clearFinishedTransfers(): Promise<void>
  /**
   * v2.1.7 修复：该连接下载的**实际落位目录**（main 侧同源解析：自定义目录或
   * 系统下载/SSH Workbench + 按连接子目录；不存在则就地创建）——传输弹窗
   * 「打开保存目录」对默认目录也可用（此前仅自定义目录给按钮）。
   */
  getTransfersSaveDir(cid: string): Promise<string>
  /** 本机选择上传源（多选；files=true 含文件 / dirs=true 含目录） */
  pickLocalForUpload(files: boolean, dirs: boolean): Promise<string[] | null>
  /** 上传入队（冲突按 policy；返回条目与冲突清单——skip 由调用方对冲突项 cancel） */
  uploadRemoteFiles(cid: string, localPaths: string[], remoteDir: string, policy: 'overwrite' | 'skip' | 'rename'): Promise<{ items: TransferItem[]; conflicts: Array<{ remotePath: string; renameTo?: string }> }>
  /** 下载（main 按下载设置解析落位；ask 模式弹保存框，取消返回 null） */
  downloadRemoteFile(cid: string, remotePath: string, suggestedName?: string): Promise<TransferItem | null>
  /** 传输清单（跨连接合并，新→旧） */
  listTransfers(): Promise<TransferItem[]>
  cancelTransfer(id: string): Promise<void>
  retryTransfer(id: string): Promise<void>
  /** 传输进度订阅（节流 ~100ms；disposer 模式） */
  onTransfersProgress(cb: (items: TransferItem[]) => void): () => void
  /**
   * v1.4 任务级 provider/model 事后修改（照 setTaskSkipPermissions 第 17 法先例）：
   * 仅元数据，下次 spawn/resume 生效；undefined/空串=清除该项（回退默认链）；
   * modelMode:'auto'=CLI 自主选择（不注入 ANTHROPIC_MODEL）。
   */
  setTaskProvider(
    taskId: string,
    opts: { providerId?: string; model?: string; modelMode?: 'auto' | '' }
  ): Promise<TaskRecord>

  // ── 本地代理（3，v1.4）──────────────────────
  /** 代理状态（运行中含端口/启动时刻/统计） */
  getProxyStatus(): Promise<LocalProxyStatus>
  /** 启动（幂等；端口被占自动 +1；失败 reject 带原因） */
  startProxy(): Promise<LocalProxyStatus>
  /** 停止（幂等；活跃连接自然排空） */
  stopProxy(): Promise<LocalProxyStatus>

  // ── SSH 远程连接（12+1 改，S1 批0 契约；handler 归属见 ipc-channels 注释）──
  /** 全部连接档案（设置中心「远程连接」与侧栏服务器节点的数据源）【S2】 */
  listConnections(): Promise<ConnectionRecord[]>
  /**
   * 新增/编辑连接档案（id 空串=新增，main 侧校验+分配 uuid；密码字段经
   * safeStorage 加密落盘，回读不返回明文）【S2】
   */
  saveConnection(connection: ConnectionRecord): Promise<ConnectionRecord>
  /**
   * 删除连接档案（3.9=A 级联语义：仅删客户端记录与档案，不删 VM 内任何文件；
   * 其远程项目记录的处理由 S2 定）【S2】
   */
  removeConnection(id: string): Promise<void>
  /** 只读连通性测试（不改变连接状态；失败返回 ok:false + 分级文案 error；kind/指纹/自检清单为 S2 实际返回超集，契约 v2.2 升格）【S2】 */
  testConnection(id: string): Promise<ConnectionTestResult>
  /** 建立连接（懒连接 2.5=a；状态迁移经 onConnectionState 推送）【S2】 */
  connectConnection(id: string): Promise<void>
  /** 断开连接（幂等；5.9=b：断开不杀远端会话，server 保活）【S2】 */
  disconnectConnection(id: string): Promise<void>
  /** SFTP 目录浏览（path 缺省=远端 home；远程项目注册对话框路径选择用，3.1=C）【S2】 */
  browseRemoteDir(connectionId: string, path?: string): Promise<SftpBrowseResult>
  /**
   * 首连推送/升级 cwb-server（6.7=A；进度经 onRemoteServerLog 展示，安装确认
   * 弹窗 UI 归 S6，本方法为 main 侧 promise 接口）【S7】
   */
  installRemoteServer(connectionId: string): Promise<{ ok: boolean; error?: string }>
  /** 连接状态订阅（disposer 模式同 onPtyData；唯一产生者=S2，A2 权属） */
  onConnectionState(cb: (e: ConnectionStateChangedEvent) => void): Unsubscribe
  /** 远程 server 日志订阅（disposer 模式；server.log 帧脱敏元数据桥接，8.1=A） */
  onRemoteServerLog(cb: (e: RemoteServerLogEvent) => void): Unsubscribe
  /** VM 侧代理状态（6.4=c；经 server 协议 proxy.status 透出）【S4】 */
  getRemoteProxyStatus(connectionId: string): Promise<RemoteProxyStatus>
  /**
   * VM 侧代理配置写入并返回保存后全量（A5 回环验收：set→get 一致；
   * 设置页「远程代理」用）【S4】
   */
  setRemoteProxyConfig(
    connectionId: string,
    patch: Partial<RemoteProxyConfig>
  ): Promise<RemoteProxyConfig>
  /** VM 侧代理启动（v1.6.1：server 帧 proxy.start；返回启动后状态） */
  startRemoteProxy(connectionId: string): Promise<RemoteProxyStatus>
  /** VM 侧代理停止（v1.6.1：server 帧 proxy.stop） */
  stopRemoteProxy(connectionId: string): Promise<RemoteProxyStatus>

  // ── smoke（1，测试专用）──────────────────────
  /** S4 冒烟回执：renderer 收到 PTY 数据后回报 main */
  /** v2.0 拖拽文件 → 本机绝对路径（webUtils；Electron 44 File.path 已废） */
  getPathForFile(file: File): string | undefined
  /** v2.0.1 本机路径系统打开（目录=资源管理器定位；存在性 main 侧守门） */
  openLocalPath(target: string): Promise<{ ok: boolean; error?: string }>
  // ── v2.0.2 git diff 审查 ──────────────────────────
  /**
   * 工作区改动清单（HEAD 基线）：cwd 缺省=项目根，worktree 任务传 worktree 路径；
   * 远程项目经连接 exec 执行同一 git 命令。
   */
  listDiff(projectId: string, cwd?: string): Promise<DiffListResult>
  /** 单文件 diff 详情（U3 统一 diff；binary/truncated 防御位；status 自清单透传） */
  diffFile(projectId: string, cwd: string, path: string, status: DiffFileEntry['status']): Promise<DiffFileDetail>
  /** 任务结束审查提示（每项目 10 分钟节流；files=0 不推） */
  onReviewHint(cb: (e: ReviewHintEvent) => void): Unsubscribe
  /** T1：上下文交接建议（TokenGovernor）；初始化监听在 store.initListeners */
  onHandoffSuggest(cb: (e: HandoffSuggestEvent) => void): Unsubscribe
  /** 创建续接任务（生成交接文档 + 继承配置 + 注入首条消息），返回新任务 */
  handoffCreate(taskId: string): Promise<TaskRecord>
  /** 稍后：静默 30 分钟 */
  handoffSnooze(taskId: string): Promise<void>
  /** 仅压缩：手动注入 /compact */
  handoffCompactNow(taskId: string): Promise<void>
  // ── v2.1.0 SSH 纯终端（不启 claude CLI）─────────────────────────
  /** 打开裸 shell（同连接重开=先关旧会话）；输出经 onSshData 流回 */
  /** W6：wantSid=重开指定实例槽（缺省由 main 分配：首实例=cid，多实例 cid#n）；响应 sid=落地实例 */
  openSshShell(connectionId: string, wantSid?: string): Promise<{ ok: boolean; error?: string; sid?: string }>
  /** 键入透传（SEND 面，无往返） */
  writeSshShell(connectionId: string, data: string): void
  /** 栅格同步 */
  resizeSshShell(connectionId: string, cols: number, rows: number): void
  /** 关闭会话（幂等） */
  closeSshShell(connectionId: string): Promise<void>
  /** shell 输出流订阅（disposer 模式） */
  onSshData(cb: (e: SshDataEvent) => void): Unsubscribe
  /** 会话结束订阅 */
  onSshClosed(cb: (e: SshClosedEvent) => void): Unsubscribe
  /** 第 2 步 W1 本机终端：打开（cwd=项目目录，2.2）返回会话 */
  termLocalOpen(cwd: string): Promise<TermLocalSession>
  termLocalWrite(id: string, data: string): void
  termLocalResize(id: string, cols: number, rows: number): void
  termLocalClose(id: string): Promise<void>
  /** 存活会话清单（关闭确认列进程，2.6） */
  termLocalList(): Promise<TermLocalSession[]>
  onTermLocalData(cb: (e: TermLocalDataEvent) => void): Unsubscribe
  onTermLocalExit(cb: (e: TermLocalExitEvent) => void): Unsubscribe
  /** 第 2 步 W4：本机任务上下文占用（尾读会话 jsonl；确认单 4.2） */
  taskUsageGet(cwd: string, sessionId: string, agentId?: AgentId, taskId?: string): Promise<TaskUsageSnapshot>
  /** P2：远程任务用量（VM 侧 jsonl 尾读，按 agent 解析；失败=空快照） */
  remoteTaskUsageGet(
    connectionId: string,
    cwd: string,
    sessionId: string,
    agentId?: AgentId,
    taskId?: string
  ): Promise<TaskUsageSnapshot>
  /** 第 2 步 W4+：模型下拉探测结果（2026-12-01 所有者指令） */
  modelsDetectGet(taskId: string): Promise<ModelsDetectResult>
  /** 2026-12-01 所有者指令：交付清单（任务目录 .cwb/deliverables.json） */
  deliverablesGet(taskId: string): Promise<DeliverablesResult>
  /** R1：恢复前陈旧会话风险（空闲>5min 且上下文>100k） */
  resumeRiskCheck(taskId: string): Promise<ResumeRiskResult>
  /** R2：收工前压缩（任务空闲时注入 /compact） */
  wrapupCompact(taskId: string): Promise<void>
  reportSmoke(payload: string): void
}
