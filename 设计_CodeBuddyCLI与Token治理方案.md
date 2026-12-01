# 设计：CodeBuddy CLI 集成与 Token 治理

> 日期：2026-12-01 · 状态：方案定稿，待实现 · 前置基线：分支 `feature/terminal-surface`，测试 1381 通过 / 8 跳过
>
> 本文件合并两份需求设计：① 支持 CodeBuddy CLI（兼顾现有功能兼容与未来其他 agent CLI 集成）；② AI 请求的 Token 治理（自动压缩 + 上下文切换交接）。两者正交：前者是 agent 抽象层，后者是跨 agent 的用量治理模块。

## 0. 已确认决策

| # | 决策 | 来源 |
|---|---|---|
| 1 | 远程 VM 必须支持 CodeBuddy CLI | 所有者确认 |
| 2 | CodeBuddy 配置**只走平台 Auth**（不提供 API Key / 企业域名配置入口） | 所有者确认 |
| 3 | 费率不自建单价表、不算金额——只显示 CodeBuddy 切换模型时自带的**计算系数（倍率）** | 所有者确认 |
| 4 | 单任务上下文过大时**自动压缩**；压缩后仍明显高于常规请求平均 token 消耗时，**提示切换上下文并进行交接** | 所有者新增需求 |
| 5 | 现有 claude 行为零变化（回归基线=现有全量测试），新 agent 通过适配器接入 | 设计原则 |

## 1. 现状约束（为什么要抽象）

“agent CLI” 事实上等于 `claude`，散落在多处硬编码：

| 关注点 | 现状 | 代码位置 |
|---|---|---|
| 可执行解析 / spawn | `resolveClaudeCommand()` / `spawnClaude()`；win 走 `cmd.exe /c` 包装 | `src/main/pty-manager.ts:112,197` |
| 远程执行 | `claudeBin` 缺省裸名 `claude`，VM 侧 server 按登录 PATH 解析 | `src/main/remote-pty.ts:118` |
| Provider 注入 | 只产 `ANTHROPIC_*` 四件套 + 四档映射 | `src/main/ipc.ts:1643` |
| 会话 / 用量 | 固定读 `~/.claude/projects/<munged>/*.jsonl`，尾部 512KB 逆扫 | `src/main/claude-usage.ts:13`、`src/main/session-import.ts:107` |
| 模型切换 | `/model <id>\r` 注入 PTY | `src/renderer/src/components/TaskTermStrip.tsx` |
| Hooks | per-task `--settings <path>` + 127.0.0.1 回调 | `src/main/ipc.ts:600,1119` |
| 命令白名单 | `validateClaudeCommand()` 只认 `claude` 子命令 | `src/main/cli-runner.ts:91` |
| 自检 | `SelfCheckItemId = 'sshd' \| 'claude' \| 'node' \| 'server'` | `src/main/ssh/self-check.ts:11` |
| 上下文窗口 | `MODEL_WINDOW = 200_000` 写死 | `src/renderer/src/components/TaskTermStrip.tsx:17` |
| 用量 DTO | `TaskUsageSnapshot { tokens, model }`，前台任务 2s 轮询 | `src/shared/types.ts:348`、`src/renderer/src/store.ts:1957` |

## 2. CodeBuddy CLI 调研事实（本机实测 v2.188.0）

- 命令 `codebuddy`（别名 `cbc`）；支持 `--model`、`--resume`、`--session-id <uuid>`、`--settings <file|json>`、`-y/--dangerously-skip-permissions`，参数形态与 claude 接近。
- **登录**：首次启动交互式选择国内站 / 国际站 / 企业域名 / iOA，浏览器 OAuth；凭据与会话在 `~/.codebuddy/`（`projects/`、`sessions/`、`settings.json`）。无 login 子命令，登录只能在 TUI 内完成。
- **模型配置**：`~/.codebuddy/models.json` + `<workspace>/.codebuddy/models.json`，OpenAI Chat 协议（URL 一般以 `/chat/completions` 结尾），`apiKey` 支持 `${ENV}`；环境变量 `CODEBUDDY_API_KEY` / `CODEBUDDY_AUTH_TOKEN` / `CODEBUDDY_BASE_URL` / `CODEBUDDY_MODEL`。`CODEBUDDY_BASE_URL` 只覆盖产品 Chat 协议，不兼容 Anthropic 协议——现有 `ANTHROPIC_*` 注入不可复用。
- **场景模型**：`default / lite / reasoning`（`/model:lite`、`/model:reasoning`、`relatedModels`），不是 claude 的 Sonnet/Opus/Fable/Haiku 四档。
- **Hooks 事件**：`PreToolUse / PostToolUse / Notification / UserPromptSubmit / Stop / SubagentStop / PreCompact / PostCompact / SessionStart / SessionEnd`；没有 `PermissionRequest`，权限走 `PreToolUse`。
- **费率**：`/model` 面板按「模型 / 费率 / 思考强度」三列展示，费率为两位小数倍率（如 `0x`、`1.00x`），由云端下发、随版本更新（release notes 多次记载“计费系数更新”）。
- **成本观测**：`/cost` 按模型分组输出用量；statusline JSON 含 `model.display_name`、`model.id`、`cost.total_cost_usd` 等字段。本设计不采集金额，只复用倍率展示。
- **自动压缩**：自带异步压缩；`/compact <指令>` 可用（见成本管理文档）。
- **环境变量串号风险**：从 CodeBuddy 会话内启动子进程会继承 `CODEBUDDY_SESSION_ID / CODEBUDDY_AUTH_TOKEN / CODEBUDDY_SERVICE_PROXY_URL / CODEBUDDY_CURRENT_MODEL_ID` 等；本机实测用全新 `CODEBUDDY_CONFIG_DIR` 启动仍直接进入已登录 TUI。spawn 前必须清洗，类比现有 `PROVIDER_ENV_KEYS` 清洗（`src/main/pty-manager.ts:85`）。

## 3. 总体架构：AgentAdapter 抽象层

新增 `src/main/agents/`（类型放 `src/shared/types.ts`）：

```ts
interface AgentAdapter {
  id: string                          // 'claude' | 'codebuddy' | ...
  displayName: string
  // 进程
  resolveBin(): Promise<string>       // win .cmd 包装由公共层处理
  buildArgs(ctx: SpawnCtx): string[]  // --resume / --session-id / --settings / --model / -y
  buildEnv(ctx: ModelCtx): Record<string, string>  // 凭据/端点/模型，按协议分派
  envDenylist(): string[]             // claude=ANTHROPIC_*；codebuddy=CODEBUDDY_* 会话标记
  sessionIdFlag(): string             // codebuddy 用 --session-id
  // 会话与用量
  sessionFile(cwd, sessionId): string
  parseUsageLine(line): UsageSnapshot   // tokens/model/window/requestTokens/output/cache…
  // 模型
  listModels(ctx): Promise<ModelInfo[]> // id/name/window/rate/source
  modelSwitchCommand(model): string     // claude: /model <id>\r；codebuddy: /model\r（原生面板）
  autoCompact(): boolean
  compactCommand(instruction): string   // /compact <instruction>\r
  // hooks
  buildHooksConfig(bridgeUrl): unknown
  // 登录
  detectLogin(): Promise<LoginState>    // logged-in / need-login / quota-exhausted / unknown
  // 自检与工具命令
  selfCheckId(): string
  validateCliCommand(tokens: string[]): boolean
}
```

`registry.get(id)` 统一注册；所有消费方（pty-manager、ipc、remote-pty、session-import、usage、cli-runner、self-check）改为注入 adapter，不再直接写 `claude`。新增 agent = 新增一个适配器文件 + 注册，不改业务流程。

## 4. 兼容性策略

- **数据模型**：`TaskRecord.agentId?: string` 缺省 `'claude'`，旧任务零迁移；`ProviderConfig.protocol?: 'anthropic' | 'openai-chat'` 缺省 `anthropic`；`slotModels` 四档保留给 claude，codebuddy 使用三场景。
- **P0 门禁**：先只抽接口 + claude 适配器，行为逐字节不变，现有 1381 条测试全绿才继续。
- **会话映射**：codebuddy spawn 带 `--session-id <taskId 派生的 uuid>`，会话文件可确定定位，优于扫目录。
- **远程**：VM 侧 server 的 `claudeBin` 泛化为按 agent 解析；provider env 下发按协议分派；自检项按 adapter 扩展。

## 5. 远程 VM 登录（只走平台 Auth）

**主路径**
1. 在 VM 上开一次性「登录任务」（`agentId=codebuddy`），spawn `codebuddy`，不注入任何凭据。
2. 用户在 Windows 客户端终端 tab 里看到原生登录菜单，选国内站/国际站/企业域名/iOA，CLI 打印授权 URL（可能含 device code）。
3. 用户在本地浏览器完成认证，CLI 轮询成功，凭据落 VM 的 `~/.codebuddy/`；App 全程不接触令牌。

**待实测项**：授权回调是否依赖 CLI 所在机器的 localhost。CodeBuddy 启动会绑 `127.0.0.1:<随机端口>` 的 Web UI（本机实测到）；若登录也走 localhost redirect，需加 SSH 反向端口转发（`ssh -R`），否则 PTY 直连即可。列为 P2 首个验证用例。

**登录态与提示**：`detectLogin()` 在 VM 侧经 server exec 检查凭据标记 + 轻量模型目录探测；结果 `logged-in / need-login / quota-exhausted / unknown`，未知不误判；UI 提供「重新登录」按钮重开一次性 PTY；401/429 明确提示额度耗尽，不静默重试。

**隔离**：本机与 VM 凭据互不共享；claude 用 `~/.claude/`、codebuddy 用 `~/.codebuddy/`；`CODEBUDDY_CONFIG_DIR` 仅用于任务级临时配置，不用于隔离登录（会丢凭据）。不做 API Key / 企业域名配置入口（已确认）。

## 6. 模型切换与费率展示

- codebuddy 任务「切换」按钮注入 `/model\r`，打开 **CodeBuddy 原生模型面板**——模型列表、倍率、思考强度由 CodeBuddy 自己渲染，天然一致、零维护。远程任务同样走 PTY。
- 可选增强：若要在自建浮层并排显示倍率，只能从 `/model` 面板 PTY 输出做 best-effort 解析（三列对齐、两位小数倍率）；解析不到就隐藏该列，**绝不猜数值**。
- 上下文条仍显示 token / 窗口，窗口未知显示「—」；费用与占用解耦，不自研单价表、不算金额。

## 7. Token 治理（TokenGovernor）

### 7.1 数据层

- 扩展 `TaskUsageSnapshot`：`window`、`requestTokens`（本轮输入）、`outputTokens`、`cacheRead/cacheWrite`、样本序号、`compactedAt`；由 `AgentAdapter.parseUsageLine()` 按 agent 解析。
- **常规基线** `baselineAvg`：最近 N 个（默认 10）非压缩请求的输入 token 滚动平均，按模型维度，持久化到任务目录 `.cwb/token-stats.json`；样本不足 N 时只做自动压缩，不判交接。

### 7.2 自动压缩

- 触发：`tokens / window ≥ 0.75`（可配）且距上次压缩 > 5 分钟且任务有活动。
- 动作：`ptyWrite(taskId, compactCommand(instruction))`，instruction 要求保留：目标、已完成/未完成、关键决策、改动文件、下一步。Claude 与 CodeBuddy 均支持带指令的 `/compact`；远程经 server PTY 通道下发。
- 防抖：置「压缩中」标志；观测到 token 骤降视为成功并重置；未下降不重复触发。`autoCompact()` 为 true 的 agent 由 governor 统一触发，避免双重压缩。

### 7.3 交接判定

- 压缩后同时满足：`postCompactTokens > K × baselineAvg`（K 默认 2.0）且 `postCompactTokens / window > 0.4`，并连续 2 个采样周期成立 → 推送 `HandoffSuggest` 事件（main→renderer）。
- 辅助条件：两次压缩间隔 < 5 分钟（压缩后立刻又涨）也判为需要交接。
- 节流：每任务 10 分钟一次；用户点「稍后」后 30 分钟不再提示。

### 7.4 交接动作

1. main 生成 `.cwb/handoff.md`（`.cwb/` 已 gitignore）：任务元数据 + 会话 jsonl 近期摘要 + `git status/diff --stat` + 当前模型/用量 + 未完成项。
2. `createTask()` 创建续接任务（沿用 project/isolation/provider/model），`TaskRecord` 增加 `handoffFrom?: string` 指向旧任务。
3. 打开新任务 tab，待 PTY ready 后注入首条消息：「请阅读 `.cwb/handoff.md` 接续开发（来自任务 X 的交接）」。
4. 旧任务不自动停止、保留可回看；新任务显示「接续自 X」徽标。

### 7.5 UI

复用 `ToastHost`（与 `ReviewHintToast` 同族）新增 `HandoffToast`：「上下文仍然偏高」+ `postCompact / baseline` + [切换并交接] [稍后] [仅压缩]。占用条超阈值时变色提示。

### 7.6 兼容与风险

- 远程任务：usage 走 VM jsonl 尾读、`/compact` 经 ptyWrite、handoff.md 写在 VM 任务目录、新任务同 cwd 可读。
- 基线口径：当前与基线同用 `input + cache_creation + cache_read`，避免缓存命中造成误判。
- 阈值可配置（0.75 / K=2.0 / N=10 / 冷却 5 分钟），暂用上述默认值。

## 8. Hooks / 会话 / 用量归一化

- `AgentAdapter.buildHooksConfig()` 各自生成 settings；`PreToolUse / Notification / Stop` 等事件归一化为内部事件后进入现有 `AnswerBridge`（`src/main/answer-bridge.ts`）与通知链路，避免两套接收端。
- 会话写入追踪（`readWrittenFiles`）、审查提示（`ReviewHint`，10 分钟/项目节流）等既有机制保持不变，仅把文件路径与解析函数改为 adapter 提供。

## 9. 分阶段实施

| 阶段 | 内容 | 完成判据 |
|---|---|---|
| P0 | AgentAdapter 抽象层 + claude 适配器，行为不变 | 1381 测试全绿，git diff 仅结构改动 |
| P1 | 本地 codebuddy：spawn/env/usage/模型切换/hooks/会话导入 | 本地任务可跑通完整开发闭环 |
| P2 | 远程 codebuddy：envDenylist/bin 按 agent 下发、自检项（按需、非阻断）、VM 侧用量尾读 | 已完成：远程任务可起 codebuddy，占用条显示 VM 用量；claude 远程逐字节不变（1394 测试） |
| P2-待验证 | 授权回调是否依赖 VM localhost；若是需 SSH 反向转发。登录入口暂用远程 SSH 终端手动运行 `codebuddy`（平台 Auth），专属入口与回调验证待真机环境补齐 | Windows 客户端连 VM 完成 OAuth 登录 |
| P3 | 设置中心 UI：选 agent、登录状态、原生模型切换入口 | 已完成：设置中心新增「Agent CLI」分类（默认 agent 单选持久化 + 平台 Auth 说明 + 远程终端入口 + 原生 /model 费率入口）；新建任务对话框读取默认 agent |
| P3-设计 | ui-ux-pro-max 定向检索未命中强相关条目（仅通用表单反馈/激活态），按 Quick Reference §1/§5/§8 落地：fieldset/legend 分组、可见 label、状态文字+check 图标不只靠颜色、8px 节奏、语义色 token、role=status 播报 | — |
| T1 | TokenGovernor：基线、自动压缩、交接判定、handoff.md 续接任务与 Toast | 已完成：main 侧采样驱动治理（本机/远程用量读取）、自动 /compact、压缩后仍高连续 2 采样弹 HandoffToast、三个动作（交接/稍后/仅压缩）、续接任务继承配置并注入首条消息；11 条 T1 测试 |
| T1-设计 | ui-ux-pro-max Quick Reference §1/§2/§6/§8：toast 4s 自动收起、aria-live polite 不抢焦点、warn 图标+文字不只靠颜色、tabular mono 数值、单一主操作、8px 节奏与语义色 token | — |

## 10. 验收要点

- 旧 claude 任务：日志、模型切换、用量、hooks 行为与改造前逐字节一致（全量测试 + 真机冒烟）。
- 新增 codebuddy 任务：本地/远程均可创建、恢复、切换模型（原生面板含倍率）、会话与交付物可见。
- 远程登录：凭据只在 VM `~/.codebuddy/`，App 无落盘令牌；未登录/额度耗尽有明确提示。
- Token 治理：上下文达阈值自动压缩；压缩后仍高时提示交接；交接后新任务能续接，旧任务保留；阈值与节流生效。
- 未来第三个 agent（如 Gemini CLI / Codex）：只需新增适配器 + 注册，不改业务流程。
