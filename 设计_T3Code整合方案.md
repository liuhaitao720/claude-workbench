# T3 Code 研究与 SSH Workbench 整合方案（多轮评审定稿 v0.3）

> 研究对象：`pingdotgg/t3code`（MIT；评审时点 commit `c5699927`，81k stars）
> 对照对象：本仓库 SSH Workbench v2.2.7
> 本文性质：方案评审稿，不含代码改动。文中「采纳 / 改造 / 不采纳」均为建议；最终以 §13 的用户决策为准。
> v0.3 变更：根据 R1（产品/UX、架构、安全）与 R2（交付一致性、事实/安全核对）两轮共 6 份评审重写。取消常驻 TaskHeader、三栏 Inspector、桌面转录时间线、PWA/设备配对；把「先修状态真实性」列为 Phase 1；移动端缩为快照作用域审批收件箱；新增可测验收、未来触发条件与残余风险登记。

---

## 0. 结论摘要

**不建议 fork、嵌入或整体移植 T3 Code。** 两者都面向「用多个 coding agent 干活」，但产品假设不同：

- T3 Code 是 **结构化 agent 控制面**：自带 server、provider 适配层、结构化会话协议、桌面/Web/iOS/Android 四端，围绕「消息—工具调用—审批—PR」组织界面。
- SSH Workbench 是 **终端工作台**：以 PTY + Claude Code TUI 为执行内核，强在终端保真、SSH 远程保活、hooks 活动裁决、轻量（约 3.6 万行）和既有工作流。

直接合并会同时摧毁两边的核心优势：CWB 失去轻量与 TUI 保真，T3 的 Effect/TanStack/Clerk/原生 App 栈也无法在现有 Electron 渲染层里低成本落地。

**建议「借形不借骨」：吸收 T3 的信息架构与审批交互，保留 CWB 的执行内核、终端优先布局和轻量技术栈。**

### 0.1 最值得吸收的五件事

1. **状态优先的收件箱**：先回答「现在哪里需要我」，而不是只按项目/时间组织任务。
2. **任务信息卡**：分支、worktree、provider/model、会话、改动、待答复收在一处，点开即用。
3. **任务级 diff**：worktree 任务看自己的工作区，而不是项目根的混合变更。
4. **命令面板 / 上下文动作**：停止、恢复、复制 sessionId、打开 worktree、回电脑处理等高频动作一个入口。
5. **移动审批收件箱**：手机不是只能收推送，而是能看「谁在等、等什么、等多久」并一键批准/拒绝。

### 0.2 明确不吸收

- T3 的三栏聊天工作台、结构化 composer、线程生命周期（settle/snooze/archive 全套）。
- 把桌面默认视图改成「聊天/活动时间线」；CWB 的终端 scrollback 更真、更全。
- 以转录 JSONL 尾读作为活动时间线的主路径；先用 hooks，转录只作研究备选。
- PWA / 原生 App / 设备长期 token / T3 Connect 式中继；现有 Quick Tunnel 的临时域名撑不起安装态。
- PR 创建/评审/合并/watch、四权限模式 picker、浏览器/设备/工作流/guest links。
- 任何提示词注入、完整转录上手机、终端屏内容上手机；这些触及既有 2.2=A / 2.11=A，必须单独立项。

### 0.3 推荐路线（分阶段、带 go/no-go 门）

| 阶段 | 主题 | 规模 | 关键前置 | 是否改协议 |
|---|---|---|---|---|
| Phase 0 | 探针/去风险 | 2–3 天 | 无 | 否 |
| Phase 1 | 状态真实性修复 | 1.5–2 周 | Phase 0 结论 | 是（server 0.3.0） |
| v2.3 | 状态收件箱 + 命令面板 + 任务信息卡 + 任务级 diff | 2–3 周 | Phase 1 通过 | 否（UI 层；依赖 Phase 1） |
| v2.4 | 任务上下文增强（PR 只读、置顶、事件摘要、diff 搜索） | 1–2 周 | Phase 1 + v2.3 | 否 |
| v2.5 | 移动审批收件箱 1.0（快照作用域链接） | 2–3 周 | Phase 1 + 安全验收 | 是（server 0.3.1） |
| 未来 | 持久移动工作台 / PWA / 完整活动时间线 / Inspector 内嵌 diff | 另立项 | 稳定域名 + 设备 token + 内容裁决 | 是 |

**三组必须先修的状态真实性问题**（否则收件箱会「说谎」）：

1. **远程 epoch/回放**：客户端重启后 hook epoch 失配，`awaiting`/Stop 不再更新；`task.attach` 回放字节会被误判 busy。
2. **断线快照**：断线期间 hook 与 pending 不补发；重连后桌面看不到已存在的 pending，重放还可能留下已解决的旧卡。
3. **状态事件**：`TaskActivityEvent` 没有 `at`/`lastEvent`；`StopFailure` 被映射成 idle；Elicitation 不可作答却进 awaiting；`backgroundWork` 未展示；`exited` 被误当 failed。

这些项已由 R1/R2 评审在代码路径中定位（§5.4），列为 Phase 1，先于任何 UI。**Phase 1 未通过时，v2.3 只能承诺本地任务收件箱，不能承诺远程收件箱。**

**最小可行整合（建议先做）**：Phase 0 → Phase 1 → v2.3 的「状态过滤 + TabBar 信息卡 + 命令面板 + 任务级 diff」。这四件事不需要新服务/内容外发，直接解决「哪里需要我、这个任务是什么、怎么快速行动」；v2.4/v2.5 作为独立增量，过了各自的 go/no-go 再投入。

**最大的决策点仍是内容边界。** 现有设计已裁决「手机不展示终端屏内容」（2.11=A）、「不做按键注入」（2.2=A）。本方案默认不推翻：v2.5 只做**待答复收件箱**，不展示助手摘要/文件/工具输出，不做任务工作台。若未来要持久移动端，按 §9.6 的前置条件单独立项。

---

## 1. 研究对象与方法

### 1.1 读了什么

- T3 仓库根文档：`README.md`、`docs/README.md`、`docs/user/*`（约 70 篇用户文档）、`docs/internals/*`（架构、Web UI、移动布局/导航、连接运行时、环境认证）。
- 桌面端：`apps/web/src/routes/*`、`components/ChatView.tsx`、`chat/ChatHeader.tsx`、`chat/ChatRightPanel.tsx`、`RightPanelTabs.tsx`、`sidebar/SidebarChrome.tsx`、`sidebar/SidebarThreadRow.tsx`、`chat/ThreadDetailsPanel.tsx`、`rightPanelStore.ts`。
- 移动端：`apps/mobile/src/features/home/*`、`features/threads/*`、`features/layout/*`、`docs/internals/11_mobile-layout.md`、`12_mobile-navigation.md`。
- 视觉：仓库 `/.github/readme/hero.webp`（桌面 + 手机同屏）、移动分层图。
- CWB：`App.tsx`、`ProjectSidebar.tsx`、`ProjectTree.tsx`、`TerminalPanel.tsx`、`GitPanel.tsx`、`DiffReview.tsx`、`AnswerBanner.tsx`、`store.ts`、`task-activity.ts`、`remote-pty.ts`、`answer-bridge.ts`、`notify.ts`、`pty-manager.ts`、`session-import.ts`、`remote-protocol.ts`、`answer-decision.ts`、`server/src/*`、`设计_推送扩展与手机答复.md`。

### 1.2 方法与边界

- 未运行 T3 应用；页面布局依据其路由、布局组件、用户文档与官方 hero 图交叉还原。
- 未做 T3 性能/资源实测；文中「快」是其产品声明与实现手段（虚拟列表、乐观更新、面板常驻），不作为 CWB 的性能结论。
- 未复制 T3 代码或品牌资产；T3 为 MIT，但商标/品牌/trade dress 不在授权范围。任何代码复用需单独评估并保留版权声明；视觉与命名必须独立。
- 架构评审中的远程 epoch/重连结论来自静态代码路径，Phase 0 需用回归测试/实测确认。

---

## 2. T3 Code 功能地图

T3 的功能可按「工作单元 → 生命周期 → 会话 → 审批 → 代码/Git → 上下文工具 → 远程/移动 → 自动化」八层理解。

### 2.1 工作单元

| 概念 | 含义 | 对 CWB 的映射 |
|---|---|---|
| Environment | 一台运行 agent 的机器（本机、VPS、SSH 主机） | 本地 / `ConnectionRecord`（SSH 连接） |
| Project | 机器上的一个目录（单仓库、多仓库目录或无 Git 的普通目录） | `ProjectRecord` |
| Thread | 一次任务；可跑在项目主检出或独立 worktree | `TaskRecord`（PTY 会话） |
| Worktree | 每个 thread 可选独立分支 + 工作目录 | 已有 `isolation: 'worktree'` |
| Side chat | 带父线程上下文的旁问，不污染主历史 | 无；后置 |
| Subagent | 父 agent 委派出的并行 agent；分 T3 委派与 provider 原生 | Claude 自身有 Task 子代理，CWB 只展示活动状态 |
| Scratch thread | 不挂项目的临时线程 | 无；后置 |

关键点：T3 把 **thread 当作一等公民**，项目只是分组维度。CWB 是 **项目树 + 任务节点**，任务依附项目。两者都能工作，但 T3 的列表更容易按状态聚合。

### 2.2 任务生命周期

T3 侧栏分组：**Pinned / Active / Working（beta）/ Settled / Snoozed / Archived**。

- **Working**：正在运行、等子代理、等 PR 检查的未固定线程自动收拢；结束后回到 Active 顶部。
- **Settle**：任务告一段落，保留可搜索，新消息自动唤醒；可自动在 7 天无活动或 PR 合并后结算。
- **Snooze**：定时隐藏，后台继续跑；审批/提问/错误/新消息提前唤醒。
- **Archive**：移出侧栏与搜索，拒绝新消息。
- **Undo**：取消固定、结算、休眠、归档、丢弃草稿都有 5 秒撤销。

这套生命周期是 T3 体验的核心之一，但也是**产品假设最重**的部分。CWB 的任务是常驻 PTY 会话，结算/休眠需要额外持久状态与唤醒语义，不建议照搬。

### 2.3 会话与 composer

T3 的 composer 是结构化聊天输入，不是终端：

- Markdown 实时渲染；`@` 引用线程/模型，`#` 引用 PR，`/` 命令，`$` 技能。
- 附件最多 100 个；大段粘贴自动转文本文件；图片缩略图货架。
- 运行中可 **Queue**（下一轮）或 **Steer**（注入当前轮）。
- 引用助手回复带评论；提示词历史召回；stash；从某条消息 rewind（可同时回滚文件）。
- 语音输入；`/goal` 持续目标；`/compact`、`/clear`。
- 模型/effort/权限/工作区模式在 composer 底部切换。

CWB 的对应物是 **Claude Code TUI 本身**。这些能力大部分已由 TUI 提供，但锁在终端里；本方案不替代 TUI。

### 2.4 审批与权限

- 四种权限模式：Supervised / Auto-accept edits / Auto / Full access，每线程可切换。
- 审批卡片内联在对话里，可 **Allow once / Allow session / Decline**；T3 的卡片会显示请求类型与将要执行的命令/目标。
- 子代理审批冒泡到父对话，带子代理名字。
- Git push hook 在 Full access 以下每次都要确认，且没有「总是允许」。
- 手机推送可远程批准（T3 Connect + Live Activity）。

CWB 已有 `PermissionRequest` / `AskUserQuestion` / `ExitPlanMode` 的 hook 挂起与手机作答，但桌面横幅不是内联卡，权限模式只有「跳过权限确认」一个开关。

### 2.5 代码、Diff 与 Git

- **Diff pane** 四种来源：Turn changes / Uncommitted / Changes vs base / Commits（最近 100 条）。
- 统一或分栏 diff、色盲配色、隐藏空白、默认展开/折叠、diff 内全局搜索。
- 工作区文件树 + 文件查看器/编辑器；Markdown/HTML/CSV/PDF/ZIP 预览。
- 在 diff 或文件里选行写 **行级评论**，评论作为上下文 chip 附到 composer，一次性发给 agent。
- 源控制集成：GitHub / GitLab / Forgejo / Gitea / 其他自托管代码托管 / Azure DevOps / GitCafe / Cursor Origin / Linear。
- PR：创建、评审、行评论、检查、合并、自动合并、栈、PR watch（每 2 分钟轮询，失败/新评论/冲突唤醒 agent）。
- Review guide（beta）：让 agent 生成 PR 的导览式评审路径。

CWB 已有 Git 工作台（分支/历史/工作区 diff/stash/远程管理）和 DiffReview，但 diff/file/Git 都是全屏虚拟 tab，且默认用项目根，worktree 任务需要传 cwd 才能看「本任务」变更。

### 2.6 上下文工具

- **Terminal**：宿主机器上的集成终端，断线保留 5000 行 / 8 MiB scrollback。
- **Browser**：内置预览浏览器，多 profile、视口、元素拾取、标注、录制、agent 浏览器访问、端口转发、远程流式。
- **Devices**：iOS Simulator、Android Emulator/真机、SSH device host、Simlock 池。
- **HTML renders / MCP apps**：对话内联 HTML 图表/示意图/原型，以及交互式 MCP App。
- **SnapShots**：桌面窗口截图 + 辅助功能文本，附到草稿。
- **Prompt links**：预填提示词的分享链接、线程链接。
- **Voice input**：本地/环境/云端语音转写。

这些是 T3 的「宽」的部分。CWB 已有终端、远程文件、SSH 控制台；浏览器/设备/截图属于另一个产品方向，不纳入本轮。

### 2.7 远程与移动

- **T3 Connect**：官方中继，免端口转发；设备配对码；多路由（LAN/Tailscale/VPN/公网/SSH）自动选最快；负载均衡新线程。
- **Desktop-managed SSH**：桌面端把 runtime 推到 Linux/macOS 主机，自动端口转发。
- **Mobile notifications**：推送、iOS Live Activities、Android Live Updates、桌面小组件。
- **Guest links**：只读分享线程，无需账号。
- **Linked environments**：两台 T3 机器互联，agent 可跨机委派任务。

CWB 已有用户自建 Cloudflare 隧道 + 一次性 token 的应答页，以及 SSH 远程 server 保活。**不应引入 T3 Connect 式中继**；T3 的「设备配对 + 作用域 token」只有在稳定域名隧道具备后才值得借鉴（§9.6）。

### 2.8 自动化与运维

- Workflows：持久化多阶段 TypeScript 工作流，带定时/webhook/审批。
- Scheduled tasks / webhook automations：定时跑线程、外部事件触发、签名、去重、合并、离线缓冲。
- Secrets、Usage、Diagnostics、Managed policy。

这些与 CWB 当前定位距离较远，不纳入本轮。

### 2.9 设置信息架构

- 「Applying settings for …」作用域：设备 / 环境 / 项目 / All environments。
- 继承链：项目覆盖 → 环境设置 → 仓库 `t3.json` → 内置默认。
- 设置页左侧导航 + 搜索；每个设置可查看继承链、跳到覆盖项目、重置。
- 设备偏好与环境设置分离。

CWB 已有 `SettingsScopeBar`（本机/服务器/全部）与项目级设置；可借鉴设置搜索，不是重做。

---

## 3. T3 Code 页面布局解剖

### 3.1 桌面三栏（官方 hero 图与组件交叉还原）

```
┌──────────────────────────┬──────────────────────────────────────────────┬──────────────────────────┐
│ Sidebar ~260px           │ Main                                         │ Right panel ~320-480px   │
│                          │                                              │                          │
│ [T3] Code   ← →          │ harbor / Sync offline edits on reconnect     │ [Beebox] [Open editor]   │
│ 🔍 Search          ⌘K    │                                      [▣][▤][▥]│ + Add project script     │
│ ✎ New thread             │                                              │ ──────────────────────── │
│                          │  ┌────────────────────────────────────────┐  │ ⑂ feat/offline-sync      │
│ PINNED                   │  │ user message                           │  │ ◉ Commit, push & PR      │
│  harbor-api   Approval   │  └────────────────────────────────────────┘  │ ▤ Changes vs origin/main │
│  Rate limit the public…  │                                              │   +71  -2                │
│  feat/search-rate-limit  │  Worked for 2m 14s  >                        │                          │
│                          │                                              │                          │
│ ACTIVE                   │  Offline edits now survive a reload…         │                          │
│  harbor       24m        │  • Queue first. …                            │                          │
│  Sync offline edits…     │  • Replay in order. …                        │                          │
│  feat/offline-sync       │                                              │                          │
│  harbor       41m        │  ┌─ Check ────────────── Result ──────────┐  │                          │
│  Fix the flaky checkout  │  │ Unit tests           14 passed          │  │                          │
│  fix/flaky-checkout-test │  │ Typecheck            Clean              │  │                          │
│                          │  │ Bundle size          +1.2 kB            │  │                          │
│ SETTLED              0 > │  └────────────────────────────────────────┘  │                          │
│                          │                                              │                          │
│ ⚙  ⎇  ▥                 │  ┌─ 3 changed files  +71 -2  [Open diff] ─┐  │                          │
│                          │  └────────────────────────────────────────┘  │                          │
│                          │                                              │                          │
│                          │  ┌────────────────────────────────────────┐  │                          │
│                          │  │ Ask anything. @ files, $ skills, / cmds│  │                          │
│                          │  │ 📎                          Opus 5.5 ◉ │  │                          │
│                          │  └────────────────────────────────────────┘  │                          │
└──────────────────────────┴──────────────────────────────────────────────┴──────────────────────────┘
```

要点：

- **左栏是工作队列，不是文件树。** 顶部搜索 + 新建；中部按 Pinned/Active/Working/Settled 分组；每行有项目徽标、标题、分支、时间、状态（Approval/Done/branch/working）。
- **主栏是单一任务的时间线。** 顶栏面包屑 `project / thread`，右侧面板开关；中间消息、折叠的工作日志、diff 卡片；底部 composer。
- **右栏是任务的上下文工具区。** 不是全局侧栏，而是「这个线程的」面板；tab 化（Diff/Files/Browser/Terminal/PR/Issue/Subagent），可拖拽排序、可最大化、窄屏变 sheet。
- **浮层承担重操作**：命令面板 `⌘K`、线程内查找 `⌘F`、设置、审批卡。避免离开主任务。
- **状态一级可见**：Approval / Done / working 直接出现在行上，不点进去才知道。

### 3.2 移动端五层布局

T3 把移动端拆成五层，每层只做一个决定：

1. **Router**：根 native stack 保存「选中了什么、push 了什么、哪个 sheet 开着」；旋转/折叠/改宽只重渲染同一栈。
2. **Workspace shell**：按宽度类决定列——Expanded 三列；Medium（600–720pt）侧栏在列表旁；Compact（<600pt）侧栏是根，页面 push；inspector 变 sheet。
3. **Feature screens**：只按角色放内容（AppBar、页面、inspector 声明），不判断平台/宽度。
4. **Design system**：统一的 AppBar / Pane / inset 契约。
5. **Native**：iOS 26 用 `UISplitViewController`，Android/iPadOS 18–25 用 JS 列。

移动端首页：

```
┌─────────────────────────────┐
│ ‹  T3 Code        [⚙] [＋] │
│ [All environments ▾] [All projects ▾] │
│ ┌─────────────────────────┐ │
│ │ ⚠ Needs approval  2m    │ │
│ │ Sync offline edits…     │ │
│ │ harbor · feat/offline   │ │
│ ├─────────────────────────┤ │
│ │ ● Working         24m   │ │
│ │ Fix flaky checkout…     │ │
│ ├─────────────────────────┤ │
│ │ ✓ Done            1h    │ │
│ │ Rewrite quickstart…     │ │
│ └─────────────────────────┘ │
│              [＋ New]       │
└─────────────────────────────┘
```

线程页：原生 header（返回、标题、分享/更多）→ 消息时间线 → 底部 composer / 审批卡；inspector 以 sheet 打开。

### 3.3 T3 的「快」来自哪里

- 面板常驻、tab 切换而不是全屏跳转；
- 命令面板与快捷键覆盖高频动作；
- 侧栏按状态收拢，减少扫描；
- 乐观更新 + 5 秒撤销，减少确认弹窗；
- 虚拟列表、按需订阅、服务端 projection；
- 单一任务路由，draft 提升不卸载 ChatView。

CWB 可借前四条；不需要借它的数据层。

### 3.4 可直接借用的视觉规则（不复制像素/配色/字体）

- **收件箱行两行**：第一行任务名 + 右侧状态文字/相对时间；第二行小字「项目 · 分支/worktree · 连接」。只在过滤视图用两行，项目树保持单行。
- **状态 = 文字 + 点**：颜色只保留「黄=进行中、红/橙=需要你、灰=空闲/离线」三档；不靠颜色单独传达语义。
- **详情用 section + muted label + 可复制值**：Workspace / Version Control / Runtime 三段，不加边框大卡片。
- **审批卡层级**：标题（类型）+ 等宽目标/命令 + 主按钮/危险按钮；手机只显示问题原文与选项。
- **密度**：沿用 CWB 现有 13px/紧凑间距，不引入 T3 的深色大圆角/三栏留白。
- **不复制**：T3 的图标、字体、配色、截图、像素级布局、trade dress。

---

## 4. T3 优点与 CWB 的取舍

| T3 做法 | 为什么有效 | CWB 的取舍 |
|---|---|---|
| 线程一等、项目分组 | 列表按「要做的事」组织，跨项目 | **采纳**：保留项目树，增加状态过滤（不另造列表） |
| Working/Needs input/Done 分组 | 一眼看到哪里需要人 | **改造**：只做「需要你/进行中」过滤 + 异常标识；不做 Working shelf |
| 三栏常驻 | 上下文不丢 | **不采纳**：终端宽度敏感；改为 TabBar 信息卡/浮层，不做第三栏 |
| 结构化消息/composer | 手机与概览可读、可操作 | **不采纳**：TUI 是执行内核；只做待答复收件箱 |
| 审批卡内联 + 手机批准 | 减少回到电脑 | **改造**：手机审批收件箱 1.0；桌面仍由 TUI 显示，不新增内联卡 |
| Diff/Files/PR 右栏 | 看代码不离开任务 | **改造**：先修任务级 diff（传 cwd）；不内嵌 DiffReview |
| 行级评论回传 composer | 评审反馈一次说清 | **后置**：本轮不做；行级评论、上下文回传与终端注入都需单独立项 |
| 权限四模式 | 风险与自动化平衡 | **不采纳**：保留「跳过权限」开关；四模式与 CLI 语义不一一对应，且 TUI 自己有权模式 |
| Worktree per thread | 并行不互相踩 | CWB 已有；补详情展示与任务级 cwd |
| PR 创建/评审/合并/watch | 闭环 | **后置**：最多只读状态；创建走终端命令，不自动 commit/push |
| T3 Connect 中继 | 免配置远程 | **不采纳**：保留用户自建 Cloudflare + SSH |
| 原生 iOS/Android | 最佳移动体验 | **不采纳**：先做移动 Web 审批收件箱；PWA/原生后置 |
| 浏览器/设备/工作流 | 产品宽度 | **不纳入本轮** |
| Settle/Snooze/Archive 全套 | 长期任务管理 | **不采纳**：PTY 会话生命周期不匹配；最多置顶 |
| 活动日志（工具调用） | 可读、可折叠 | **改造**：先做事件摘要（轮次/等待/失败）；完整工具时间线后置；转录尾读只作研究备选 |
| Effect/TanStack/Clerk 栈 | 其团队规模与产品形态适配 | **不采纳**：不换栈、不引重依赖 |

### 4.1 为什么不做三栏

T3 的主栏是聊天，宽度可以压缩；CWB 的主栏是 xterm，列数直接决定 Claude TUI 的显示质量和重绘频率。常驻第三栏/抽屉会：

- 永久或少几行终端；
- 触发 xterm `fit()` → PTY resize → Claude TUI 全量重绘；
- 在 IME 组合期抢焦点，导致输入漂移。

因此 CWB 的布局结论是：**两栏 + 浮层**，不是三栏。任务详情用 TabBar 右侧的状态 chip 打开浮层；变更/文件仍走现有全屏虚拟 tab。

### 4.2 为什么不做桌面活动时间线作为主路径

- CWB 的终端保留 8000 行真实输出，转录是二手的、可能延迟、schema 会漂移。
- 转录 JSONL 是 Claude 内部格式，含 `api-request-blob`、`file-history-*`、`queue-operation` 等非消息记录；单文件可到 16MB+、单行 242KB。
- 真要看工具调用，`PostToolUse` / `PostToolUseFailure` hook 比尾读更结构化、更便宜；但它是同步 HTTP hook，需先测延迟。

所以：**活动时间线是可选增强，不是 v2.3 的核心；转录尾读不在本路线图承诺内。**

---

## 5. CWB 现状与关键约束

### 5.1 架构

```
Electron renderer (React 19 + Zustand + xterm)
        │ IPC
Electron main ── PTY (local, node-pty) ── Claude Code TUI
        │            │
        │            └─ hooks HTTP → task-activity（busy/awaiting/idle）
        │
        └─ SSH ── cwb-server (VM) ── PTY + Claude Code TUI
                         │
                         ├─ answer page (127.0.0.1, Cloudflare Quick Tunnel)
                         └─ notify (webhook push)
```

已有能力：

- 本地/远程项目、任务、worktree/shared 隔离、恢复会话、session 导入。
- hooks 活动裁决（busy/awaiting/idle），Stop 摘要，桌面在场门控推送。
- 手机应答：PermissionRequest / AskUserQuestion / ExitPlanMode 的挂起与作答。
- Git 工作台：分支、历史、工作区 diff、stash、远程、cherry-pick。
- 文件面板、SSH 控制台、Skills、Providers、设置作用域、自更新。

### 5.2 当前页面布局

```
┌─ Sidebar 240-480 ─┬─ Main ───────────────────────────────────────────┐
│ 标题/版本/设置     │ TabBar: [项目-任务] [⑂ Git] [▣ SSH]              │
│ 作用域 chips       │ ┌──────────────────────────────────────────────┐ │
│ 搜索 / 打开目录    │ │ TerminalPanel（xterm，主区全部）              │ │
│ 项目树（任务节点） │ │                                              │ │
│ 最近 5 条          │ │                                              │ │
│ 折叠 rail          │ └──────────────────────────────────────────────┘ │
│                    │ 右缘竖条：[SSH] [审查]                           │
└────────────────────┴──────────────────────────────────────────────────┘
```

优点：终端最大化、结构简单、性能路径短。
缺口：任务状态只有「项目树里的点」；任务详情分散在菜单；看 diff/文件/Git 要切全屏 tab；没有全局命令入口；手机只有应答页。

### 5.3 与 T3 的关键差距

| 维度 | T3 | CWB | 差距性质 |
|---|---|---|---|
| 任务聚合 | 按状态/可操作性 | 按项目 + 时间桶 | 信息架构 |
| 任务详情 | 详情卡常驻/浮层 | 散落菜单/状态点 | 信息架构 |
| 上下文工具 | 右栏常驻 | 全屏虚拟 tab | 布局 |
| 活动可见性 | 结构化时间线 | 终端屏 + 状态点 | 数据/协议 |
| 审批 | 内联卡 + 手机 | TUI 对话框 + 手机页 | UI |
| 命令入口 | ⌘K + 可配置键 | 少量快捷键 | 交互 |
| 手机 | 列表/详情/审批/推送 | 仅待答复页 | 产品面 |
| Git/PR | 任务级 diff + PR 闭环 | 仓库级 Git 工作台 | 产品面 |
| 权限 | 四模式 | 跳过权限开关 | 安全模型 |

### 5.4 必须先解决的现状约束（R1/R2 评审定位）

1. **远程任务重启后 hook 活动失效（P0 风险）**
   - `task-activity` 用 epoch 丢弃旧 PTY 的迟到 hook；`noteSpawn` 自增 epoch。
   - 客户端重启后认领远程任务走 `task.list`/`task.attach`，不调用 `noteSpawn`；本地 epoch 归零，而 VM 上 per-task settings 的 hook URL 仍带旧 epoch（server ≥0.1.1 时 URL 指向 server 稳定口，不是 forwardIn；旧 server 才走 forwardIn），导致 hook 全部被丢弃。
   - 证据：`src/main/task-activity.ts:337-345,403-411`；`src/main/remote-pty.ts:501-568`；`src/main/ipc.ts:1160,1248`。
2. **断线/重连不补发 hook 与 pending**
   - server 只向在线客户端转发 `hook.event`；`broadcastFrame` 无客户端即静默；`AnswerService` 连接建立时不重放已有 pending。
   - 证据：`server/src/cwb-server.ts:258-261,464-467`；`src/main/remote-pty.ts:339-347`。
3. **重连回放会被误判为 busy（静态推断，Phase 0 实测）**
   - `task.attach` 回放最多 1.5MB 终端字节，经 `noteBytes` 会把已完成任务短暂判为 busy；空环时 resize toggle 触发的重绘在 result 之后到达，也需要抑制。
   - 证据：`src/main/ipc.ts:686-689`；`server/src/pty-registry.ts:206-224`。
4. **状态事件缺数据**
   - `TaskActivityEvent` 只有 `activity`，没有 `at`/`lastEvent`/`backgroundWork`；`StopFailure` 被映射为 idle；`AnswerPendingInfo` 没有 `createdAt`；`activityMap` 无 TTL。
   - 证据：`src/shared/types.ts:567-570,199-204`；`src/main/task-activity.ts:133-140`。
5. **`Elicitation` 是 awaiting 但不可作答**
   - 被算进「需要你」但没有动作；应标「需回终端」。
   - 证据：`task-activity.ts:133-140`；`answer-decision.ts:58-59`。
6. **本地 pending 在桌面断线后是「死 pending」**
   - 断线时客户端 `releaseAll()` 以 null 释放本地 hook，但不通知 server；server 连接关闭路径不取消 local-origin pending，页面仍列出；手机提交经已关闭 ws 静默丢弃，却仍返回 ok 并 settle。
   - 证据：`src/main/ipc.ts:803-808`；`src/main/answer-bridge.ts:285-291`；`server/src/cwb-server.ts:520-534`；`server/src/answer-store.ts:153-184`；`server/src/answer-page.ts:154-176`。
7. **token 是页面会话级**
   - 任一 active token 可查看/作答/取消全部 pending、停止任意任务；一次性链接泄漏的爆炸半径是全部 pending。
   - 证据：`server/src/answer-store.ts:268`；`server/src/answer-page.ts:125-149`。
8. **转录不是消息流**
   - 真实 JSONL 含大量内部记录；`type:'user'` 也可能是 `tool_result`；大文件/大行；`transcript_path` 在 CWB 代码中零使用，CLI 内嵌文档也未列全。
   - 本机实测：单文件 984 行/2MB、9516 行/16.6MB；单行最大 242KB（R2 复核 17.4MB/248KB）。
9. **Quick Tunnel 域名是临时的**
   - 只接受 `*.trycloudflare.com`；隧道重启 URL 变化。PWA/持久设备 token/localStorage 都会失效。
   - 证据：`server/src/tunnel.ts:1-24,107-155`。
10. **DiffReview 不是可复用展示组件**
    - 绑定全局单槽 `reviewState`；打开会置 `reviewActive`，`TerminalPanel` 直接 `display:none` 终端；关闭还调用 `closeReview + openTaskAutoResume`。
    - 证据：`DiffReview.tsx:19-46,127-138,186-198`；`store.ts:961-1006`；`TerminalPanel.tsx:784-806`。
11. **RemoteFilesPanel 不是本地通用文件面板**
    - 它支持远程 `sshFollowDir`/OSC 7 跟随，但本地任务没有文件浏览 IPC；面板宽度/挂载方式固定，不能直接当任务级 Inspector 面板复用。
    - 证据：`RemoteFilesPanel.tsx:70-73,175-198`。
12. **没有原生通知/任务栏角标**
    - 全仓没有 `new Notification` / `setBadgeCount`；托盘只有 tooltip/运行数。
    - 证据：`src/main/tray.ts:85-148`。

### 5.5 既有红线

- **2.11=A**：手机不展示终端屏内容 / 不展示 `tool_input` 摘要；待答页只给问题原文与选项 label。
- **2.2=A**：不做按键注入。
- token（一次性/快照）900s、页面仅 127.0.0.1 + Cloudflare、日志不记内容、token 不进日志。
- 推送在场门控；显式停止/退出静默。

本方案不静默推翻这些；任何扩展都要按 §13 单独立项。

---

## 6. 整合原则

1. **终端优先**：不加常驻 TaskHeader、不做永久第三栏；终端宽度/焦点/IME/滚动优先。
2. **单列表 + 过滤**：不另造「收件箱列表」；在现有项目树上加状态过滤，过滤态跨项目扁平化。
3. **先真后快**：先修远程 epoch/pending 重放/状态事件，再做状态 UI；否则收件箱会说谎。
4. **读优先、写后置**：先看状态、详情、待答复；提示词注入、文件编辑、PR 创建后置。
5. **复用现有链路**：hooks、answer bridge、cwb-server、GitRunner、existing full-screen tabs；不另起数据面。
6. **能力协商、旧端降级**：server→client 的加法帧/字段由旧 client 安全丢弃；client→server 的新帧先确认 server 能力；重连清 caps/version 缓存。
7. **不引中心服务、不换栈、不复制品牌**：继续用户自建隧道/SSH；不引 T3 框架；视觉独立。
8. **每阶段有 go/no-go 门**：探针不过就不做；某能力收益不足就停。

---

## 7. 目标布局（v2.3 / v2.4）

### 7.1 桌面：两栏 + TabBar 信息卡

```
┌─ Sidebar 240-480 ─┬─ Main ───────────────────────────────────────────────┐
│ SSH Workbench  ⚙  │ [proj-task ×] [task2 ×] [⑂ Git] [▣ SSH]   [● 等你] │
│ ─────────────────  │ ┌──────────────────────────────────────────────────┐ │
│ 🔍 搜索            │ │                                                  │ │
│ ＋ 新建任务        │ │ TerminalPanel（xterm）                            │ │
│ ─────────────────  │ │                                                  │ │
│ [全部 5]           │ │                                                  │ │
│ [需要你 2]         │ │                                                  │ │
│ [进行中 1]         │ │                                                  │ │
│ [异常 1]           │ └──────────────────────────────────────────────────┘ │
│ ─────────────────  │                                                      │
│ 项目树 / 最近      │                                                      │
│  ▾ proj            │                                                      │
│    task C          │                                                      │
│    task D          │                                                      │
│ ─────────────────  │                                                      │
│ ⚙ 设置  🧩 Skills │                                                      │
└────────────────────┴──────────────────────────────────────────────────────┘
```

- **过滤 chips 在项目树上方**，不是第二套列表。点「需要你/需回终端/进行中/异常」后，树切换为跨项目扁平列表，按等待/活动时间排序；点「全部」回到原项目树。「需回终端」仅在 >0 时显示。
- **搜索与过滤可叠加**；过滤态隐藏「最近」。
- **TabBar 右侧状态 chip**：当前任务的状态/等待时长；点击打开信息卡。分支、worktree、改动数、provider/model、sessionId 等在卡内。
- **信息卡是浮层**（360–420px，锚定 TabBar），不是常驻栏；`Ctrl+Shift+E` 打开；关闭后焦点回终端。
- **变更/文件仍走现有全屏虚拟 tab**；本轮不内嵌 DiffReview/RemoteFilesPanel。
- **无 TaskHeader**；TabBar 已经显示「项目-任务」和状态点，详情放浮层。

### 7.2 任务信息卡内容

| 分组 | 字段/动作 |
|---|---|
| 任务 | 项目/任务名、状态、等待时长、最近活动 |
| 位置 | cwd、worktree 路径、复制路径、打开目录 |
| Git | 分支、ahead/behind、改动文件数（任务 cwd）、打开 Git 工作台 |
| 运行 | provider、model、sessionId、复制 sessionId、创建时间 |
| 连接 | 本机/服务器名、连接状态（离线/重连） |
| 待答复 | pending 数量、类型（权限/问题/计划）、回电脑处理；本地任务可选「工具名 + 命令首行」（D11，不上手机） |
| 动作 | 停止/恢复、复制 cwd/branch/sessionId；置顶（v2.4） |

信息卡只读为主，动作复用现有 store/IPC；不做新协议。**不显示助手摘要、文件内容、工具输出。**

### 7.3 移动：审批收件箱 1.0（快照作用域链接）

```
┌───────────────────────────┐
│ SSH Workbench      ⚙      │
│ 远程 · 已连接             │
│ [需要你 2] [全部]         │
│ ┌───────────────────────┐ │
│ │ ⏳ 等你 12m            │ │
│ │ proj / task A         │ │
│ │ 权限 · Bash           │ │
│ │ [允许一次] [拒绝]     │ │
│ ├───────────────────────┤ │
│ │ ⏳ 等你 3m             │ │
│ │ proj / task B         │ │
│ │ 问题 · 2 个           │ │
│ │ [查看并回答]          │ │
│ └───────────────────────┘ │
│ 本地任务需桌面在线（折叠）│
└───────────────────────────┘
```

- **不展示**助手摘要、文件列表、工具输出、用户消息、终端屏；只展示任务名/项目/类型/等待时长/问题原文与选项（现有已允许）。
- **快照作用域链接**：`/s/<token>` 绑定签发时可见的 pending/task 集合，900s；submit/cancel 必须 token 与 pendingId 匹配，stop 只允许作用域内 task。新 pending 需新链接，不会自动进入旧链接。
- **本地 pending 生命周期**：桌面断线时 server 取消该连接的 local-origin pending 并广播 resolved；断线后不再展示；重放按 origin 过滤，避免幽灵卡。
- **无持久设备 token、无 PWA、无 Service Worker、无 Web Push**；页面每次从推送链接或桌面设置/信息卡的「手机访问」入口打开。
- 远程与本地 pending 都显示（本地经现有 answer bridge）；不做本地空闲任务列表。
- 停止任务保留二次确认；回电脑处理保留。
- **已知残余风险**：token 在 URL path（浏览器历史/Cloudflare 日志/截图）与 `unsafe-inline` CSP 仍存在；900s + no-referrer + 不记日志只能降低，不能消除。

### 7.4 不做

- 常驻 TaskHeader / 永久右侧 Inspector / 三栏。
- 底部常驻待办横幅（改为 TabBar 计数 + 窗口标题）。
- 手机任务工作台、任务列表、composer、完整转录。
- 桌面主区「终端/活动」视图切换。
- 内嵌 DiffReview / RemoteFilesPanel。
- PWA 安装、设备配对、Live Activity/小组件。

---

## 8. 功能整合清单

### 8.1 采纳 / 改造 / 不采纳

| T3 能力 | CWB 决策 | 阶段 | 说明 |
|---|---|---|---|
| 状态优先侧栏 | **采纳** | v2.3 | 项目树 + 过滤 chips，不另造列表 |
| 任务详情卡 | **采纳** | v2.3 | TabBar 信息浮层 |
| 命令面板 | **采纳** | v2.3 | `Ctrl+Shift+P`，上下文动作 |
| 窗口标题状态前缀 | **采纳** | v2.3 | 任务栏/Alt-Tab 一眼看到 |
| 待办提醒 | **改造** | v2.3 | TabBar 计数 + 窗口标题，不做底部横幅 |
| 任务级 diff | **采纳** | v2.3 | `openReview(projectId, task.cwd)` 已支持；GitPanel 需带 cwd |
| 桌面审批上下文 | **可选** | v2.3 | 仅本地任务、仅桌面显示工具名+命令首行；不上手机（D11） |
| PR 只读状态 | **可选** | v2.4 | `gh`/`glab` 可用时；不创建/合并 |
| 事件摘要 | **采纳** | v2.4 | 最近 10 条 hook 事件（轮次开始/完成/等待/失败），不是完整工具时间线 |
| 完整活动时间线 | **后置** | 未来 | `PostToolUse`/转录；先测延迟/收益（§8.6） |
| 置顶 | **采纳** | v2.4 | `TaskRecord.pinned`；不做归档 |
| 移动审批收件箱 | **采纳** | v2.5 | 快照作用域链接；不做任务工作台 |
| 持久移动端/PWA | **后置** | 未来 | 需稳定域名 + 设备 token + 内容裁决 |
| 转录时间线 | **研究备选** | 未承诺 | hooks 优先；尾读需严格白名单/路径/上限 |
| 三栏/右栏常驻 | **不采纳** | — | 终端宽度 |
| 结构化 composer | **不采纳** | — | TUI 是执行内核 |
| 线程生命周期 | **不采纳** | — | settle/snooze/archive 不匹配 PTY |
| 四权限 picker | **不采纳** | — | 保留跳过权限；四模式语义不一一对应 |
| PR 创建/评审/watch | **后置** | — | 与运行中 agent 抢 index/凭据 |
| T3 Connect/原生/浏览器/设备/工作流 | **不采纳** | — | 中心服务/范围过大 |

### 8.2 Phase 1 前置（blocking，先于 v2.3 UI）

| # | 修复 | 做法 | 验收 |
|---|---|---|---|
| 1 | 远程 epoch 来源 | `task.spawn` 请求携带 `hookEpoch`；server registry 保存；`task.list`/`task.attach` 返回 `hookEpoch/lastEvent/lastEventAt/lastActivityAt/activity`；客户端认领时播种；无 epoch 时 adopt-first | 客户端重启 → 远程 running → PermissionRequest → awaiting；Stop → idle |
| 2 | pending 快照 | 连接建立时 server 发 `answer.snapshot`（替换语义，新客户端清空后应用）；本地 pending 绑定 owner connection，断线时 server 取消并广播 resolved | 断线期间 pending 重连可见；已 resolved 不残留；桌面断线本地卡消失 |
| 3 | 状态事件 | `TaskActivityEvent` 加 `at/lastEvent/backgroundWork`；`StopFailure` 不再只落 idle；`activityMap` 改对象；更新 fixtures、`statusVisualOf` 调用点、`sync:protocol` | typecheck/vitest 全绿；StopFailure 可派生 failed |
| 4 | 桶规则 | pending > Elicitation > StopFailure > offline > working(background) > idle；`exited` 中性；`unknown` 态 | 表驱动：awaiting/Stop/StopFailure/Esc/resolved/断线/重连/重启/未开 tab/后台任务/Elicitation |
| 5 | replay 抑制 | `task.data` 加可选 `replay` 标志（按 taskId）；空环 resize toggle 的重绘窗也抑制；客户端跳过 `noteBytes` | 1.5MB 回放夹具不误判 busy；其他任务实时输出不受影响 |
| 6 | 协议/兼容 | `serverCaps/serverVersions` 重连清理；`sync:protocol`；server 0.3.0 打包/钉版本；旧 server 降级本地-only；升级确认路径 | 新/旧 client-server 四象限；`build:server` + 首连升级/回滚演练 |

### 8.3 v2.3 交付（post-gate）

| # | 功能 | 做法 | 验收 |
|---|---|---|---|
| 1 | 状态过滤 | `ProjectSidebar`/`ProjectTree` 加 `all/needs-you/needs-terminal/working/failed`；过滤态扁平化、跨项目、按等待/活动排序 | 本地 p95 ≤300ms、远程 p95 ≤2s（20 次采样）；点击一次打开终端 |
| 2 | TabBar 信息卡 | 当前任务状态 chip + 浮层；字段见 §7.2；`gitStatus(projectId,cwd?)` 支持 worktree | 打开后 activeElement 仍是 xterm textarea；PTY cols/rows 不变；Esc 关闭后焦点回终端 |
| 3 | 命令面板 | `Ctrl+Shift+P`；在 xterm `attachCustomKeyEventHandler` 内拦截；上下文动作；无新依赖 | 打开面板时 PTY 未收到字节；方向键/Enter/Esc 全流程；IME 组合期不误触发 |
| 4 | 窗口标题 | 前缀状态表；设置项可关（防屏幕共享泄漏） | 1s 内更新；空闲回 `SSH Workbench` |
| 5 | 待办提醒 | TabBar chip 计数 + 标题；删除底部 `AnswerBanner`；保留手机已答 toast | 不遮挡终端；多条不堆高；点击 chip 进「需要你」过滤 |
| 6 | 任务级 diff | `gitPanel` state 加 `cwd?`；`openGitPanel(projectId,cwd?)`；GitFrame 用 `reviewState.cwd ?? gitPanel.cwd ?? project.dir`；共享任务标注 | worktree 任务只含本任务改动；共享任务标「项目工作区」 |
| 7 | 桌面审批上下文（可选） | 仅本地任务、仅桌面：main 从 `parsed.toolInput` 构造脱敏首行（≤200 字符），只把 preview 字符串发 renderer；原始 tool_input 不出 main、不落盘、不上手机 | 手机仍只工具名；远程任务不显示；安全评审 D11 |

### 8.4 v2.4 交付（任务上下文增强）

| # | 功能 | 做法 | 门/验收 |
|---|---|---|---|
| 1 | 事件摘要 | 信息卡「动态」显示最近 10 条 hook 事件（轮次开始/完成/等待/失败），无工具入参/输出 | 本地/远程都能显示；不新增内容出网 |
| 2 | PR 只读 | `gh`/`glab` 读当前分支 PR 状态/URL/checks；缺失隐藏 | 不创建/合并；运行中任务只读；无凭据时优雅降级 |
| 3 | 置顶 | `TaskRecord.pinned`；树/过滤排序 | 迁移默认 false；不改 PTY |
| 4 | diff 搜索/跳转 | DiffReview 面板内搜索、从变更行打开 Git 工作台 | 不重构 DiffReview；只加搜索/跳转 |

### 8.5 v2.5 交付（移动审批 1.0）

| # | 功能 | 做法 | 验收 |
|---|---|---|---|
| 1 | 快照作用域 token | 新 `/s/<token>` 绑定签发时 pending/task 集合；submit/cancel 校验 pendingId；stop 校验 task；900s | token A 不能 answer/cancel 作用域外 pending B；不能 stop 作用域外 task；新 pending 不进旧链接 |
| 2 | 收件箱分组 | 按任务分组；类型 badge；等待时长（server `createdAt`）；2s 轮询 | 不展示内容；分组/时长正确 |
| 3 | 深链 | 推送链接 `#p=<pendingId>`；定位/高亮 | 打开即到对应卡片 |
| 4 | 本地 pending 生命周期 | 桌面断线 server 取消 local-origin pending；重放按 origin 过滤 | 桌面断线后本地卡消失；手机提交 410；无幽灵卡 |
| 5 | 安全加固 | Host/Origin 动态 allowlist；限流键=token+CF-Connecting-IP；429+Retry-After；无内容 | 跨源 POST 拒绝；无效 token 洪水受限；抓包无内容 |

### 8.6 未来项（带可测触发条件，不承诺）

| 未来项 | 触发条件 | 前置 |
|---|---|---|
| 完整活动时间线（PostToolUse/转录） | 事件摘要连续 3 个真实会话无法回答「工具级发生了什么」，且 PostToolUse 延迟门通过 | hook 延迟实测、缓冲上限、远程 path；转录需白名单/路径校验 |
| 持久移动工作台/PWA | 稳定域名落地，且每周远程审批 ≥5 次 | named tunnel/Tailscale、DeviceTokenStore、作用域 token、CSP |
| Inspector 内嵌 diff/files | DiffReview props 化 ≤2 天，且用户明确要求同屏 diff | 新轻量只读面板 + 本地文件浏览 IPC |
| PR 创建/评审/watch | 用户明确要求，且任务 idle + 文件范围确认 | gh/glab 凭据、index lock 协调、审计 |
| 归档/snooze/settle | 侧栏出现真实「太长」诉求 | 持久状态、自动结算规则、撤销 |

> 非目标：PR 创建/评审、四权限 picker、浏览器/设备/工作流、guest links 仍不纳入本轮。

---

## 9. 技术方案

### 9.1 Phase 0：探针/去风险（2–3 天，不改产品）

只保留服务已承诺阶段的三组探针：

1. **Hook body**：抓 `UserPromptSubmit / Stop / StopFailure / PermissionRequest / PreToolUse / Elicitation` 的真实 body（本地+远程各一轮）；确认 `transcript_path` 是否存在/绝对路径/VM 路径、`tool_input` 形状、Stop 的 `background_tasks`。
2. **PostToolUse 延迟**：临时加 `PostToolUse/PostToolUseFailure` HTTP hook，分别测本地与远程的同步延迟、timeout 语义、失败是否拖慢工具调用；目标 p95 可接受（建议 <50ms，最坏 <1s）且失败可降级。**不要**顺带降低现有状态 hook 的 3s timeout。
3. **epoch/replay/断线复现**：
   - 客户端重启 → 远程 running 任务 → 触发 hook，确认是否被 epoch 丢弃；
   - `task.spawn` 是否可携带/保存 epoch；
   - `task.attach` 回放是否触发 `noteBytes` 误判 busy；
   - 桌面断线后 server 是否仍保留 local pending、手机提交是否返回 ok 但无效。

权限模式（D7 不采纳）、稳定域名（未来）、DiffReview 复用（未来）不在 Phase 0 范围。

产出：一页探针报告 + hook body/回放夹具；不通过的门直接砍掉对应阶段。

### 9.2 Phase 1：状态真实性修复（1.5–2 周）

#### 9.2.1 远程 epoch 权威来源

- `task.spawn` 请求新增 `hookEpoch`（客户端 `noteSpawn` 后的 epoch）；server registry 按 taskId 保存。
- server 每次收到 hook POST 时更新该任务的 `hookEpoch/lastEvent/lastEventAt`；只接受 epoch ≥ 当前值，旧 PTY 的迟到 hook 不回退。
- `task.list`/`task.attach` 回执返回 `hookEpoch / lastEvent / lastEventAt / lastActivityAt / activity`。
- 客户端认领远程任务时用回执播种 `TaskState.epoch`；若旧 server 无字段，adopt-first（接受首个 hook 的 epoch）并标记降级。
- `noteSpawn`/`resume` 清除 `lastEvent`（避免旧 StopFailure 残留）。
- 测试：客户端重启 → 认领远程 running → `PermissionRequest` → awaiting；Stop → idle；StopFailure → failed。

#### 9.2.2 pending 快照与本地生命周期

- 连接建立后 server 发 `answer.snapshot`（新帧，含 active pending 列表）；客户端**替换**本地 pending 集合，不是 merge——断线期间 resolved 的旧卡不会残留。
- 旧 server 无 `answer.snapshot` 时退回现有 `answer.pending` 增量；旧 client 忽略新帧（`isValidServerFrame` 丢弃），不崩。
- local-origin pending 记录 owner connection；连接关闭时 server 取消该连接的 local pending 并广播 `answer.resolved`，页面/桌面都移除。
- 重放按 origin 过滤：owner 不在线的 local pending 不再展示。
- 测试：断线期间 pending 重连可见；已 resolved 不残留；桌面断线后本地卡消失；手机提交返回 410。

#### 9.2.3 活动事件带时间/事件/后台标志

```ts
interface TaskActivityEvent {
  taskId: string
  activity: 'busy' | 'awaiting' | 'idle'
  /** epoch ms */
  at: number
  /** 最近一次 hook 事件名 */
  event?: 'UserPromptSubmit' | 'Stop' | 'StopFailure' | 'PermissionRequest' | 'PreToolUse' | 'Elicitation'
  /** Stop 上报的后台任务非空 */
  backgroundWork?: boolean
}
```

- `publish` 去重键从 `activity` 改为 `activity + event + backgroundWork`；`StopFailure` 即使 activity 仍 idle 也送达。
- `TaskState` 持久 `lastEvent/lastEventAt`；`noteSpawn`/`resume` 清除。
- renderer `activityMap` 改为 `{ activity, at, event, backgroundWork }`；`TaskStatusDot`/`statusVisualOf` 调用点改 `.activity`。
- `AnswerPendingView` 加可选 `createdAt`（server 权威；同步协议）；`AnswerPendingInfo` 只在本地记录 `receivedAt` 兜底。
- 显式任务：更新 `notify.test`/`task-activity.test`/`test-helpers` fixtures；`npm run sync:protocol`；typecheck/vitest 全绿。

#### 9.2.4 连接态与 replay 抑制

- 桶派生输入包含 `connectionStates`；`offline/reconnecting` 不显示 working。
- `task.data` 加可选 `replay: boolean`（按 taskId）；server 在 attach 回放时标记，空环 resize toggle 后的 500ms 重绘也标记；客户端跳过 `noteBytes`。
- 旧 client 忽略 `replay` 字段，仍可能短暂 busy（可接受降级）。
- 断线时清/标脏 activity；重连快照前显示「待同步」，不显示陈旧 busy。

#### 9.2.5 桶派生规则

```ts
type TaskBucket =
  | 'needs-you'       // 可作答 pending
  | 'needs-terminal'  // Elicitation 等只能回终端处理
  | 'failed'          // StopFailure
  | 'offline'         // 连接中断且无可作答 pending
  | 'working'         // busy 或 backgroundWork
  | 'idle'
  | 'unknown'         // 快照未到/旧 server
```

优先级（高→低）：

1. 可作答 `pending` → `needs-you`（即使连接离线也保留，附 offline badge）
2. `activity.event === 'Elicitation'` → `needs-terminal`
3. `activity.event === 'StopFailure'` → `failed`
4. `connection` 非 connected → `offline`
5. `activity.activity === 'busy' || activity.backgroundWork` → `working`
6. 快照未到 / 旧 server 无 activity → `unknown`
7. 其余 → `idle`

规则：

- `exited` 不再直接判 failed；只作为中性「已退出」badge。若将来要区分崩溃，先把 `exitCode` 持久化进 `TaskRecord`。
- `StopFailure` 在下一次 `UserPromptSubmit` 或 spawn/resume 时清除。
- 等待时长：pending 优先用 server `createdAt`；无则 `receivedAt`；未知显示「等待中」。
- `closed` 只用于 tab 外观；`TaskStatusDot` 增加 `ignoreTabOpen`（收件箱/项目树用真实 activity），补「关闭 tab 的 pending 任务在需要你中可见且非灰」用例。
- 标题/过滤/badge 使用同一张状态词表（§9.3.6）。

#### 9.2.6 测试

- 表驱动：awaiting / Stop / StopFailure / Esc / resolved / 断线 / 重连 / 重启 / 未开 tab / backgroundWork / Elicitation / exited。
- 远程：重启后 hook 驱动 awaiting/Stop；pending 快照替换不残留；attach 回放不误判 busy；本地 pending 断线消失。
- 现有 v2.2.7 测试全绿；新增 fixtures 与 `sync:protocol` 通过。

### 9.3 v2.3 UI

#### 9.3.1 状态过滤

- `ProjectSidebar` 增加 `statusFilter`，chips：全部/需要你/需回终端/进行中/异常；计数来自所有 scoped 任务；`需回终端` 仅在 >0 时显示。
- 过滤态：`ProjectTree` 切换为扁平任务列表（跨项目），行显示项目名；按等待/活动时间排序。
- 全部态：现有项目树 + 最近；搜索与过滤可叠加；过滤态隐藏最近。
- 行复用现有 `TaskRow`，加 `showProject`/`twoLine` props；不复制列表。
- 空态：`没有需要你的任务` / `没有进行中的任务`。

#### 9.3.2 TabBar 信息卡

- `TabBar` 右侧渲染当前任务状态 chip（仅 active task；虚拟 tab 时隐藏）。
- 点击/`Ctrl+Shift+E` 打开 `TaskInfoPopover`；`Esc` 仅在浮层内关闭；关闭 `focusActiveTerminal()`。
- 数据：`TaskRecord` + `projects/connections` + `gitStatus(projectId, cwd?)` + `listDiff(projectId, taskCwd)`；异步加载，失败显示 `—`。
- **`gitStatus` 需新增可选 cwd**（`gitRunnerFor(projectId, cwd?)`）；否则 worktree 任务的分支/ahead-behind 会显示项目根的值。
- 不做 `fit()`/resize；浮层 `position: absolute`，不改变终端宽度。
- 共享任务（无 worktree）标注「项目工作区（可能包含其他任务）」；改动数为项目级。

#### 9.3.3 命令面板

- `CommandPalette.tsx` + `commands.ts`；`{id,title,keywords,when,run}`。
- 快捷键 `Ctrl+Shift+P`（避免 `Ctrl+K` 与 readline kill-line 冲突）；`Ctrl+Shift+E` 信息卡。
- **终端焦点下必须在 xterm `attachCustomKeyEventHandler` 内拦截 Ctrl+Shift+P**（与 Ctrl+Shift+F 同模式），`preventDefault` 且 return false；窗口级监听只用于非终端焦点。否则 ^P 会先进入 PTY。
- 首批命令：跳任务/项目、新建任务、开设置、开 Git、开 SSH、开信息卡、停止/恢复、复制 sessionId/cwd/branch（走 v2.2.6 IPC 剪贴板桥）、打开 worktree、回电脑处理、下一处需要你。
- 上下文 `when`：远程无 worktree 时隐藏打开 worktree；回电脑处理需 pendingId；无 git 项目隐藏 branch/Git。
- 搜索任务名/项目/分支/sessionId；不搜消息内容。
- 关闭后焦点回终端；不做 document 级 Esc 关闭。

#### 9.3.4 窗口标题与待办提醒

- `document.title = prefix ? \`[${prefix}] ${task.name} · ${project.name} — SSH Workbench\` : 'SSH Workbench'`。
- 标题优先级与桶一致：需要你 > 需回终端 > 异常 > 离线 > 工作 > 空闲；离线但有 pending 显示「需要你（离线）」。
- **删除底部 AnswerBanner**：pending 计数放 TabBar chip + 标题；手机已答 `AnswerNoticeToast` 保留。这样不遮挡终端，也不需要「多条不堆高」。
- 设置项可关标题前缀（防屏幕共享/录屏泄漏任务名）。

#### 9.3.5 任务级 diff

- `openReview(projectId, cwd?)` 已支持 cwd；但右缘入口走 `openGitPanel(projectId)`，GitFrame 工作区模式固定 `project.dir`。
- **需把 cwd 纳入 `gitPanel` state**：`{ projectId, cwd? }`；`openGitPanel(projectId, cwd?)`；`GitFrame` 用 `reviewState?.cwd ?? gitPanel?.cwd ?? project.dir`；`loadStatus` 传 cwd。
- 右缘入口/信息卡「变更」传 `task.worktreePath ?? task.cwd`；共享任务用项目根并标注「项目工作区」。
- 改动数/文件列表来自 `listDiff(projectId, taskCwd)`；worktree 任务不再显示项目级数字。
- 测试：主工作区改 A、worktree 任务改 B 的仓库；worktree 卡片只显示 B。

#### 9.3.6 状态词表（统一 UI）

| 桶/事件 | 过滤 chip | 标题前缀 | 行 badge | 手机 |
|---|---|---|---|---|
| pending 可答 | 需要你 | 需要批准/等你回答 | 红点 + 等待时长 | 可答 |
| Elicitation | 需回终端 | 需回终端 | 橙点 + 「回终端」 | 不可答 |
| StopFailure | 异常 | 异常 | 红点 + 「失败」 | 不展示 |
| offline | 全部（badge） | 离线 | 灰点 + 服务器名 | 不展示 |
| busy/background | 进行中 | 工作中 | 黄点 + 最近活动 | 不展示 |
| unknown | 全部 | — | 灰点 + 「待同步」 | 不展示 |
| idle/exited | 全部 | — | 绿/灰点 | 不展示 |

### 9.4 v2.4 任务上下文增强（不承诺完整时间线）

- **事件摘要**：信息卡「动态」显示最近 10 条 hook 事件（轮次开始/完成/等待/失败），时间戳 + 事件名；不含 tool_input/tool_response/助手文本。本地/远程都来自 `hook.event`/activity，不新增协议。断线/重启后只保留 server 快照的 `lastEvent`，不虚构历史。
- **PR 只读**：`gh`/`glab` 读当前分支 PR 状态/URL/checks；缺失/未认证则隐藏。不创建/合并/评审。
- **置顶**：`TaskRecord.pinned`；树/过滤排序；迁移默认 false。
- **diff 搜索/跳转**：DiffReview 面板内搜索；从变更行打开 Git 工作台。
- **完整活动时间线（PostToolUse/转录）不在 v2.4**；触发条件见 §8.6。理由是远程任务需要 server 侧 buffer/协议，且桌面终端 scrollback 已覆盖大部分需求。

### 9.5 v2.5 移动审批收件箱 1.0

**范围**：扩展现有 `server/src/answer-page.ts`，新增快照作用域链接；不引入 PWA/设备长期 token。

- **链接形态**：新增 `GET /s/<token>`（收件箱，快照作用域）；`GET /a/<token>` 保留旧入口兼容（旧语义仍为页面会话级，建议逐步弃用）。`/s/` 的 token 绑定签发时可见的 `pendingIds` + `taskIds`，900s。每次推送/桌面「手机访问」生成新 token；旧链接不自动扩展。
- **授权**：
  - `GET /api/state?token=` 只返回该 token 作用域内的 pending；
  - `POST /api/answer|cancel` 必须 `pendingId ∈ scope`；
  - `POST /api/stop` 必须 `taskId ∈ scope`；
  - 新 pending 不自动进入旧链接；需要新推送/新链接。
- **页面**：按任务分组；类型 badge（权限/问题/计划）；等待时长（server `createdAt`）；深链 `#p=<pendingId>`；停止二次确认；空态。
- **本地 pending**：owner connection 断开时 server 取消并广播 resolved；页面移除；重放按 origin 过滤。
- **内容**：只任务名/项目/类型/等待时长/问题原文与选项；不展示助手摘要/文件/工具输出/用户消息/终端屏。
- **桌面入口**：信息卡/设置「手机访问」生成当前 `/s/` 链接（含作用域快照）；推送链接同源。
- **服务端**：
  - `stateView()` 增加 `createdAt`（内部 `Pending.createdAt` 已存在，需暴露）；`createdAt` 可加入 `AnswerPendingView` 可选字段（同步协议）。
  - Host/Origin 动态 allowlist：当前 `surfaceUrl` origin + 显式允许的 `127.0.0.1:<pagePort>`；跨源 POST 拒绝。
  - 限流键 =（token 或 `invalid`）+ `CF-Connecting-IP`；读 120/min、写 30/min；429 + `Retry-After`；页面指数退避。
  - CSP 保持 `unsafe-inline` 现状（页面内联）；token-in-URL、浏览器历史/Cloudflare 日志作为**已登记残余风险**，不宣称已消除。
  - 隧道只暴露 pagePort；pagePort=17717 时绑定失败不降级暴露。
- **安全验收**（必须逐项）：
  1. token A 不能 answer/cancel **作用域外** pending B；不能 stop 作用域外 task；settled token 不能访问新 pending。
  2. 桌面断线/重启后本地 pending 消失且不可提交；重放无幽灵卡。
  3. 跨源 POST 拒绝；隧道 URL 轮换后 allowlist 正确；无效 token 洪水受 IP 限流。
  4. 恶意 taskName/projectName/问题文本只走 `textContent`；DOM/抓包无 tool_input/助手摘要/文件/终端屏。
  5. 并发 submit、TTL 边界、resolved 广播竞态、双标签/429 退避。
  6. 旧 client + 新 server、旧 server + 新 client 行为不变。

### 9.6 未来：持久移动工作台/PWA 的前置条件（不承诺）

若要超越 v2.5 的快照链接，必须先满足：

1. **稳定 origin**：named Cloudflare tunnel（用户自有域名）或 Tailscale Serve；Quick Tunnel 的 `*.trycloudflare.com` 重启即变，PWA/设备 token/localStorage 不可持续。
2. **DeviceTokenStore**：持久化、哈希、scope（read/answer）、过期/撤销、last-used；独立于现有 per-pending/快照 token。
3. **路由作用域矩阵**：设备 read 不能 answer/stop；answer 只能读/答其授权任务；`/api/devices` 仅桌面/admin；**不能**沿用 D6 的「任一 active token 看全部」。
4. **Host/Origin/CSP/CSRF**：Host allowlist、Origin 校验、Secure/HttpOnly/SameSite cookie、CSRF token、SW 不缓存 API。
5. **内容级别**：受限投影只允许任务名/项目/状态/等待时长/问题原文；不含助手摘要/文件/工具输出/用户文本；完整投影需重新裁决 2.11。
6. **写能力分离**：提示词注入需重新裁决 2.2=A，桌面显式签发 operate token；本轮不合并任何注入代码路径。
7. **本地任务一致性**：server 侧任务模型 + TTL/心跳；桌面离线明确「本地任务不可用」，不缓存伪造。

**触发条件**：稳定域名落地，且每周远程审批实际 ≥5 次；否则不立项。在这些条件满足前，**不做 PWA、不做设备配对、不做手机任务列表**。

### 9.7 转录尾读研究备选（不承诺）

如果未来事件摘要/完整活动时间线不够，再评估转录：

- 路径确定性：`~/.claude/projects/<munge(cwd)>/<sessionId>.jsonl`；CWB 已有 `mungePath` 与 `session-import` 解析器（`src/main/session-import.ts:16-20,102`），可复用。
- 远程：hook body 不转发到客户端（server 只转 `taskId/event/epoch`），所以远程必须 server 侧尾读；不能依赖客户端捕获 `transcript_path`。
- 严格白名单：只读 `type: user/assistant/system` 的 `content` 块；跳过 `api-request*`、`file-history-*`、`queue-operation`、`atis-latch` 等；`user` 记录按块区分 `tool_result`；`thinking/tool_result` 默认不出。
- 路径校验：`realpath` 必须在 `~/.claude/projects/` 下、常规文件、拒符号链接逃逸；单文件/单行上限。
- 可靠性：`fs.stat` 1s 轮询为事实源，`fs.watch` 仅加速；offset > size 重置；处理半行；任务退出停 watcher；回填预算。
- 内存：每任务 500 事件 / 256 KiB；全局 4 MiB / 20 任务 LRU；不落盘、不日志。
- 投影：服务端按 principal 投影；受限投影不返回 tool_result/assistant 原文。

**触发条件**：事件摘要连续 3 个真实会话无法回答「工具级发生了什么」，且用户明确要求；否则不做。在这些条件满足前，**不以转录尾读作为活动时间线主路径**。

### 9.8 兼容与版本

- Phase 1 需要 server 0.3.0：
  - `task.spawn` 带 `hookEpoch`；registry 保存；
  - `task.list/attach` 返回 `hookEpoch/lastEvent/lastEventAt/lastActivityAt/activity`；
  - 连接建立发 `answer.snapshot`；`task.data` 可选 `replay`；
  - `serverCaps/serverVersions` 重连清理。
- v2.5 需要 server 0.3.1：`/s/<token>` 快照作用域、`createdAt`、Host/Origin/限流、本地 pending 生命周期。`answer.snapshot` 是 server→client 新帧，旧 client 由 `isValidServerFrame` 丢弃；**不要**假设存在 client capability 帧——new client 发的新 client→server 帧才需要先协商。
- 新帧：
  - 加入 `ServerFrame`/`ClientFrame`、`isValidServerFrame`、`decodeClientFrame`；
  - server→client 加法字段/帧对旧 client 安全丢弃；client→server 新帧必须先确认 server 能力；
  - 重连清 caps/version 缓存。
- 矩阵：新 server+旧 client / 旧 server+新 client / 无 capability / server 重启/回滚；旧 server 时远程收件箱降级为 live-only 或本地-only。
- 协议同步：`npm run sync:protocol`；`npm run build:server` 先行；server/package.json 与 installer 版本钉点按既有发布流程更新；首连升级需用户确认，失败保留旧版本可回滚。

---

## 10. 路线图与验收

| 阶段 | 周期 | 交付 | Go/No-Go |
|---|---|---|---|
| Phase 0 | 2–3 天 | hook body 夹具、PostToolUse 本地/远程延迟、epoch/replay/断线复现 | 任一关键假设不成立 → 调整后续范围 |
| Phase 1 | 1.5–2 周 | epoch 权威来源、pending 快照、activity `at/event/backgroundWork`、桶规则、replay 抑制、caps 清理、server 0.3.0 | 重启/重连/断线/旧端矩阵全过；否则 v2.3 只做本地状态 |
| v2.3 | 2–3 周 | 状态过滤、TabBar 信息卡、命令面板、窗口标题、任务级 diff、可选桌面审批上下文 | 本地 p95 ≤300ms / 远程 ≤2s；不打断终端；现有测试全绿 |
| v2.4 | 1–2 周 | 事件摘要、PR 只读、置顶、diff 搜索 | 事件摘要不新增内容出网；PR 无凭据降级 |
| v2.5 | 2–3 周 | 移动审批收件箱 1.0（快照作用域链接） | 安全验收逐项；抓包无内容；端到端 <2s |
| 未来 | 另立项 | 持久移动/PWA、完整活动时间线、Inspector 内嵌 diff、转录 | 见 §8.6 触发条件 |

> 周期是「全职专注的下限」，不含每版本 2–3 天发布/集成开销；建议整体加 25–40% buffer，不作为日历承诺。

### 10.1 v2.3 验收

- **收件箱延迟**：从 main 收到 hook/pending 快照到 renderer「需要你」计数递增，本地 p95 ≤300ms、远程 p95 ≤2s（20 次取样，固定夹具）。
- **过滤**：点击任务行一次打开终端；过滤态行显示项目名；「全部」回到项目树；Elicitation 不出现在「需要你」计数，显示「需回终端」。
- **信息卡**：显示分支/改动数/provider/sessionId；`Ctrl+Shift+E` 打开后 `document.activeElement` 仍是 xterm textarea；输入 `echo ok` 能到 PTY；打开前后 PTY cols/rows 不变；Esc 关闭后焦点回 xterm。
- **命令面板**：`Ctrl+Shift+P` 通过 xterm `attachCustomKeyEventHandler` 打开，PTY 未收到字节；方向键/Enter/Esc 完成首批命令；IME 组合期不误触发；`Ctrl+K` 仍是终端 kill-line。
- **窗口标题**：按 §9.3.6 状态表，1s 内等于预期前缀；空闲回 `SSH Workbench`；设置可关。
- **待办提醒**：无底部横幅；TabBar chip 计数正确；点击 chip 进入「需要你」过滤。
- **任务级 diff**：主工作区改 A、worktree 任务改 B 的仓库，worktree 卡只显示 B；共享任务显示项目级并标「项目工作区」。
- **类型/测试**：现有 vitest/typecheck/`sync:protocol` 全绿；新增纯函数、组件、fixture 测试。

### 10.2 v2.5 验收

- **作用域负向**：token A 不能 answer/cancel 作用域外 pending B；不能 stop 作用域外 task；settled token 不能访问新 pending；新 pending 不进旧链接。
- **本地 pending 生命周期**：桌面断线/重启/关任务窗口后，server 本地 pending 消失且页面不再显示；手机提交返回 410；重连无幽灵卡。
- **内容**：用 sentinel 埋入 tool_input/助手消息/文件内容/终端输出，断言 `/api/state`、HTML、POST 响应、server.log、客户端日志均不含 sentinel；DOM 只走 `textContent`。
- **token 语义**：无效 token `/api/state` 410；已终结 token 410；过期 token `/api/state` 200+expired，提交 410；不要混写。
- **网络/安全**：跨源 POST 拒绝；隧道 URL 轮换后 allowlist 正确；无效 token 洪水受 IP 限流；429+Retry-After；双标签/退避可用。
- **内容展示**：深链定位 pending；等待时长正确；类型 badge 正确；抓包无终端屏/助手摘要/文件/工具输出。
- **兼容**：旧 client+新 server、旧 server+新 client 行为不变；旧一次链接 `/a/` 仍可用。

---

## 11. 风险与对策

| 风险 | 影响 | 对策 |
|---|---|---|
| 远程 epoch 失配 | 收件箱错误/不更新 | Phase 1 先修；回归测试；失败则 v2.3 只做本地 |
| pending 快照不替换 | 断线后残留旧卡/漏审批 | `answer.snapshot` 替换语义；local origin 过滤；测试 |
| 本地 pending 断线成死卡 | 手机显示已答但无效 | owner connection 绑定；断线 cancel；提交 410；测试 |
| 状态误判 | 错误提醒 | pending > Elicitation > StopFailure > offline > working；`exited` 中性；`unknown` 态 |
| token 作用域过宽 | 链接泄漏暴露/可操作全部 pending | v2.5 快照作用域 `/s/`；submit/cancel/stop 校验 scope；负向测试 |
| 快捷键冲突 | 打断 TUI | `Ctrl+Shift+P` 在 xterm handler 拦截；`Ctrl+Shift+E`；Esc 仅浮层内 |
| 信息卡抢焦点 | 打字无反应 | 打开不抢焦点；关闭 `focusActiveTerminal()`；IME 测试 |
| 任务级 diff 误导 | 共享任务数字混入 | `gitPanel.cwd` + `gitStatus(projectId,cwd)`；共享任务标注项目级 |
| PostToolUse 阻塞（未来） | 工具调用变慢 | 只对新增 hook 短 timeout；Phase 0 本地/远程实测；失败降级；收益不足就砍 |
| 转录 schema 漂移（未来） | 时间线错/泄漏 | hooks 优先；转录不承诺；白名单/路径/上限 |
| Quick Tunnel 变域名 | PWA/配对失效 | 不做 PWA/持久 token；未来 named tunnel/Tailscale |
| 手机内容外泄 | 代码/密钥 | 只问题原文+选项；无摘要/文件/工具输出；900s；CSP/日志；token-in-URL 登记残余风险 |
| DiffReview 状态耦合 | 隐藏终端/回归 | 本轮不内嵌；未来 props 化或新面板 |
| server 升级失败 | 新 client 连旧 server 时远程状态不可信 | capability/版本门禁；旧 server 降级 live-only/本地-only；保留旧版本回滚 |
| 范围蔓延 | 交付失控 | §0.2/§7.4 非目标；§8.6 触发条件；阶段门；每阶段独立回滚 |
| T3 商标/trade dress | 法律风险 | 不复制品牌/图标/字体/截图/像素布局；如复用代码保留 MIT 声明；视觉独立 |
| 维护成本 | 小团队负担 | 不引重依赖；纯函数/小组件；capability 降级 |

---

## 12. 多轮评审记录

### R1（三视角独立评审，2026-11-27）

#### 产品/UX（26 项发现，摘要）

- **F1** 双列表会让侧栏过载 → 改为「现有项目树 + 状态过滤」，不另造列表。
- **F2** P0 声称纯读，但 `failed`/等待时长无数据源 → 状态事件补 `at/event`；`StopFailure` 单独映射。
- **F3** 收件箱行会显示灰色 `closed` → 独立派生，不复用 `visualStateOf` 的 tab 开合。
- **F6** 常驻 TaskHeader 永久吃掉终端行 → 删除；信息放 TabBar 浮层。
- **F7** `Ctrl+K`/全局 Esc 会打断 TUI → 改 `Ctrl+Shift+P`；Esc 仅浮层内。
- **F8** 抽屉抢焦点/宽度问题 → 默认关闭、覆盖、关闭还焦点；本轮不做永久栏。
- **F9** 「变更」不是任务级 → `openReview` 支持 cwd，但右缘走 GitPanel；需把 cwd 纳入 `gitPanel` state。
- **F10/F11** 命令面板应含上下文动作；底部横幅改为 TabBar 计数 + 标题，不逐条堆叠。
- **F13/F14/F15** L1 摘要与「不落盘」冲突；本地/远程混列表误导 → v2.5 只做审批收件箱，不做任务列表/摘要。
- **F16** 桌面活动时间线是二手信息 → 不纳入主路径；最多信息卡最近事件。
- **F17/F18** PR 创建/四权限 picker 与 TUI/运行中 agent 冲突 → 只读 PR；保留跳过权限。
- **F20** 审批卡只显示工具名是盲批 → 手机仍只工具名；**桌面仅本地任务**可选显示命令首行（D11），不上手机。
- **F23** 窗口标题状态前缀低成本 → 采纳。
- **F26** 吸收 T3 的行密度/文字+点状态；不吸收三栏/大卡片/圣诞树。

#### 架构（23 项发现，摘要）

- **F1（P0）** 远程任务客户端重启后 epoch 失配，hook 全丢 → Phase 1 同步 epoch/generation。
- **F2/F3** activity 无时间戳/事件名；断线不补发 hook/pending；attach 回放误判 busy → Phase 1。
- **F4/F5** Elicitation 不可作答；Stop/Esc/重启边界 → 明确状态表；Elicitation 标「需回终端」。
- **F6/F7** `transcript_path` 未验证；远程 hook body 不转发 → 若做转录，必须 server 侧解析。
- **F8/F9** JSONL 是内部格式、噪声/体量/敏感 → 不以尾读为主；白名单/上限/路径校验。
- **F10** hooks 优先于转录：`PostToolUse/PostToolUseFailure` 结构化；但需测同步延迟。
- **F11/F12/F13** capability/seq/generation/补拉缺原语；旧 server/新 client 兼容 → 未来远程时间线另立项。
- **F14/F15** DiffReview 全局单槽会隐藏终端；RemoteFilesPanel 只支持远程 → 本轮不内嵌。
- **F16/F17** 一次性 token 与设备 token/Quick Tunnel 冲突 → 不做 PWA/配对。
- **F19** 命令面板无依赖可行，但快捷键/焦点有坑 → `Ctrl+Shift+P`。
- **F20/F21** 权限模式与 CLI 不是一一对应；spawn/resume 改动中等 → 不纳入本轮。
- **F22** 原生通知/角标不是现成能力 → v2.3 不承诺；单列未来小项。

#### 安全/范围（20 项发现，摘要）

- **F1-F3（P0）** L1 内容扩权、持续上报、摘要落盘 → v2.5 不做摘要/文件/工具输出；不新增持续上报。
- **F4-F8** 内容级别/写能力混开关、长期 bearer、配对码、路由 scope、Host/Origin/CSP → 持久移动端前必须解决；本轮不做。
- **F9-F11** `transcript_path` 任意文件读、全局内存、客户端过滤可绕过 → 若做转录，server 侧路径校验/全局上限/服务端投影。
- **F12-F14** 第三方数据流、手机 token 存储、L2 闸门 → 本轮不扩内容；未来单独立项。
- **F15-F20** L1 摘要进行中不可得、限流、MIT/商标、范围、撤销缓存、设备审计 → 采纳：无摘要；视觉独立；范围收缩；设备审计未来。
- **总体**：可继续 v2.3；v2.4 前补路径/内存/日志；v2.5 前完成安全验收；P2/PWA 不在本轮。

### R1 后的主要修订

| v0.1 | v0.2 | 原因 |
|---|---|---|
| 常驻 TaskHeader | 删除，改 TabBar 信息浮层 | 终端垂直空间；UX F6 |
| 侧栏「需要你/进行中」第二套列表 | 现有树 + 过滤 chips | 避免重复；UX F1 |
| 三栏 Inspector + 内嵌 DiffReview | 本轮不做；只做信息浮层 + 任务级 diff | DiffReview 全局状态会隐藏终端；架构 F14 |
| 桌面「终端/活动」视图切换 | 不做；活动最多进信息卡 | 终端 scrollback 更真；UX F16 |
| 转录尾读为主路径 | hooks 优先；转录仅研究备选 | JSONL 内部/噪声/敏感；架构 F8-F10 |
| PWA + 设备配对 + 任务列表 | 移动审批收件箱 1.0（快照作用域链接） | Quick Tunnel/一次性 token 冲突；安全 F4-F8 |
| L1 助手摘要/改动文件数 | 不做；只任务名/项目/类型/等待/问题 | 内容红线/项目级误导；安全 F1-F3、UX F13-F14 |
| PR 创建 + 四权限 picker | PR 只读（可选）；保留跳过权限 | 运行中 agent/index lock；CLI 语义不一一对应 |
| 归档/snooze/settle | 只置顶 | PTY 生命周期不匹配 |
| `Ctrl+K` 命令面板 | `Ctrl+Shift+P` | readline kill-line |
| v2.3 零协议 | Phase 1 需要 server 0.3.0 小改 | 远程 epoch/pending 重放 |

### R2（交付一致性 + 事实/安全核对）

#### 交付/一致性（24 项发现，摘要）

- **BLOCKER**：
  - Phase 1 与 v2.3 边界不一致（「v2.3 不改协议」vs Phase 1 需 server 0.3.0）→ 拆表，v2.3 标注「UI 层不改协议，依赖 Phase 1」。
  - `deriveTaskBucket` 的 `awaiting` 会把 Elicitation 收进 needs-you → 增加 `needs-terminal` 桶并排除。
  - `failed` 用 `exited` 派生会把正常退出误报 → 改为 StopFailure-only。
  - v2.5 token 是页面会话级，任一 active token 可操作全部 pending/task → 改为 `/s/` 快照作用域 token。
- **IMPORTANT**：
  - epoch 来源未闭环 → `task.spawn` 带 `hookEpoch` + registry 保存。
  - activity 快照/等待时长/offline 优先级 → 快照必选、`createdAt`、pending 优先于 offline。
  - 置顶/命令动作/通知/手机命令预览归位 → 置顶 v2.4；命令动作 v2.3；通知不承诺；手机预览删除（D2/D11）。
  - 验收不可测（1s、横幅不遮挡、token 410）→ 改为可测指标与正确 token 语义。
  - `gitStatus` 无 cwd、GitPanel 无 cwd → 增加 `gitStatus(projectId,cwd?)`、`gitPanel.cwd`。
  - `TaskStatusDot` 的 `closed` 造成两套真相 → `ignoreTabOpen`。
  - `backgroundWork` 未入桶 → 加入 working/badge。
  - 底部横幅与终端冲突 → 删除横幅，计数进 TabBar/标题。
  - Phase 0 探针过多 → 只留 hook body/PostToolUse/epoch-replay。
  - Phase 1 估算偏小 → 1.5–2 周；补 caps 清理/协议同步/钉版本。
  - server 0.3.0 升级路径未写 → 加入首连升级/回滚/旧 server 降级。
  - replay 结束未定义 → `task.data.replay` + 空环 toggle 窗口。
  - `createdAt` 未暴露 → `stateView`/`AnswerPendingView` 可选字段。
  - 限流与 2s 轮询不匹配 → 120/min、429+Retry-After、页面退避。
  - 状态词表/命令 `when` 未统一 → §9.3.6 表。
  - 未来项缺触发条件 → §8.6 表。
  - 文档卫生/占位符/交叉引用 → 本轮清理。
  - 唯一值得加回项：桌面审批上下文（仅本地）→ D11 可选 v2.3。

#### 事实/安全（3 BLOCKER + 12 IMPORTANT + 9 NIT，摘要）

- **B1/B2/B3** 与上文交付 BLOCKER 相同：`exited` 假异常、本地 pending 断线死卡、token 作用域过宽。
- **IMPORTANT**：epoch 来源、快照替换语义、`lastEvent` 持久/清除、`activityMap` 类型改动影响 fixtures/`sync:protocol`、replay 按 taskId、等待时长 `createdAt`、Host/Origin/限流（CF-Connecting-IP）、不要全局降低现有 hook timeout、手机命令预览违反 2.11=A、GitPanel cwd 改动面、标题/bucket 优先级相反。
- **NIT**：回放 busy 是静态推断、RemoteFilesPanel 描述不精确、右缘入口走 GitPanel、`createdAt` 未暴露、`lastEvent` 清除、server 主动帧无 client capability、CSP/token-in-URL 残余风险。
- **结论**：v2.5 按 v0.2 验收不充分；补齐作用域负向、本地 pending 生命周期、Host/Origin/CSRF、XSS、隧道暴露面、并发/TTL、旧端兼容后才可过。

### R2 后的主要修订（v0.3）

| v0.2 | v0.3 | 原因 |
|---|---|---|
| v2.3 标「不改协议」但含 Phase 1 | 拆 Phase 1 前置 / v2.3 交付；v2.3 标「UI 层不改协议，依赖 Phase 1」 | R2-01/R2-15/R2-16 |
| `exited → failed` | 仅 StopFailure → failed；exited 中性 | R2-04/R2-B1 |
| awaiting 直接进 needs-you | 增加 `needs-terminal`；Elicitation 排除 | R2-02/R2-B3 |
| pending 重放 merge | `answer.snapshot` 替换 + local owner 生命周期 | R2-06/R2-B2 |
| 一次性 token 平铺 | `/s/` 快照作用域 token；submit/cancel/stop 校验 scope | R2-03/R2-B3 |
| 底部 AnswerBanner | 删除；TabBar 计数 + 标题 | R2-08/R2-12 |
| Phase 0 7 个探针 | 3 组探针（hook body/PostToolUse/epoch-replay） | R2-14 |
| Phase 1 1 周 | 1.5–2 周 + caps/协议/升级 | R2-15/R2-16 |
| v2.4 hook 时间线 | 降为事件摘要；完整时间线进未来触发 | R2-17/R2-B |
| 手机命令预览 | 删除；桌面-only 本地审批上下文 D11 | R2-13/R2-B |
| `gitStatus` 只按 project | 增加可选 cwd；GitPanel 带 cwd | R2-09/R2-B |
| 验收「1s/不遮挡/410」 | 改为可测指标与正确 token 语义 | R2-08/R2-B |

### R3（终稿自检）

- 已检查：**没有**把提示词注入、完整转录、助手摘要/文件/工具输出/终端屏作为本轮承诺；手机内容仍只有问题原文/选项/任务元数据。
- 已检查：常驻 TaskHeader、永久 Inspector/三栏、内嵌 DiffReview、PWA/设备配对、完整桌面活动时间线均不在本轮承诺。
- 已检查：Phase 1 六项前置、v2.3 七项交付、v2.5 五项验收、§8.6 未来触发条件一一对应；决策 D1–D12 覆盖所有分支。
- 已检查：T3 事实（commit/81k stars/四权限/五层移动/四类 diff/终端 scrollback）与 CWB 证据（epoch/pending/token/DiffReview/GitPanel/cwd）均有出处；静态推断均标注。
- 结论：**Phase 0 可立即开工；Phase 1 在探针结论后开工；v2.3 在 Phase 1 通过后开工；v2.5 在安全验收通过后开工。**

---

## 13. 待用户确认的决策

| 编号 | 决策 | 选项 | 建议 |
|---|---|---|---|
| D1 | 移动端形态 | 快照作用域审批收件箱 / 持久 Web 工作台 / PWA / 不做 | **快照作用域审批收件箱 1.0**；持久/PWA 后置 |
| D2 | 手机审批内容 | 仅工具名（现状）/ 脱敏命令预览 / 完整命令 | **仅工具名**；手机内容不扩权 |
| D3 | 手机提示词注入 | 继续不做（2.2=A）/ 配对设备逐次确认 | **继续不做** |
| D4 | 桌面布局 | 两栏 + TabBar 浮层 / 常驻第三栏 / 可切 | **两栏 + 浮层** |
| D5 | 活动可见性 | 不做 / 事件摘要 / 完整 hooks 时间线 / 转录 | **事件摘要（v2.4）**；完整时间线按触发条件 |
| D6 | PR 集成 | 不做 / 只读状态 / 状态+创建 / 完整评审 | **只读状态（可选）** |
| D7 | 权限模式 | 保留跳过权限 / 加 Plan / 四模式 picker | **保留跳过权限**；Plan 可后置 |
| D8 | 任务生命周期 | 只置顶 / 加归档 / snooze+settle | **只置顶** |
| D9 | Phase 1 范围 | 先修远程状态 / 只做本地状态 / 不做收件箱 | **先修远程状态**；否则收件箱不可信 |
| D10 | 未来持久移动端 | 稳定域名 + 设备 token / 不做 | **先不做**；有真实需求再立项 |
| D11 | 桌面审批上下文 | 不显示 / 仅本地任务显示工具名+命令首行 | **仅本地任务、仅桌面显示**；不上手机、不落盘 |
| D12 | v2.5 token 作用域 | 沿用 D6 平铺 / 快照作用域 `/s/` | **快照作用域**；submit/cancel/stop 校验 scope |

---

## 附录 A：T3 页面清单 → CWB 映射

| T3 页面/面板 | CWB 对应 | 建议 |
|---|---|---|
| Home / thread list | 项目树 + 最近 | 加状态过滤，保留项目树 |
| Thread / ChatView | 终端 tab | 加 TabBar 信息浮层，不改终端 |
| Composer | TUI 输入 | 不替换 |
| Right panel: Diff | Git 工作区 / DiffReview | 任务级 cwd；本轮不内嵌 |
| Right panel: Files | RemoteFilesPanel | 保持全屏；不内嵌 |
| Right panel: Terminal | TerminalPanel | 已是主区 |
| Right panel: PR/Issue | 无 | 可选只读 PR |
| Settings | SettingsDialog | 暂不加新分区；命令/信息卡设置进通用 |
| Command palette | 无 | v2.3 |
| Welcome/import | session-import | 暂不重做 |
| Mobile home/thread | answer page | v2.5 审批收件箱；不做任务工作台 |

## 附录 B：参考来源

- T3 Code 仓库：https://github.com/pingdotgg/t3code （commit `c5699927`）
- T3 用户文档：`docs/user/README.md`、`thread-sidebar.md`、`composer.md`、`permission-modes.md`、`diffs.md`、`source-control.md`、`remote-access.md`、`mobile-notifications.md`、`activity-log.md`
- T3 内部文档：`docs/internals/01_architecture.md`、`04_environment-auth.md`、`10_web-ui.md`、`11_mobile-layout.md`、`12_mobile-navigation.md`
- CWB 现有设计：`设计_推送扩展与手机答复.md`、`需求确认单_SSH远程客户端模式.md`
- CWB 关键实现：`src/main/task-activity.ts`、`src/main/remote-pty.ts`、`src/main/ipc.ts`、`src/main/pty-manager.ts`、`src/main/session-import.ts`、`src/renderer/src/store.ts`、`src/renderer/src/components/DiffReview.tsx`、`server/src/answer-page.ts`、`server/src/tunnel.ts`