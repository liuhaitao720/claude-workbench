# v2.3.1 发布说明（终端面改版收口）

2026-12-01 · 分支 `feature/terminal-surface` · 确认单《需求确认单_终端面改版.md》v2.9（门禁已解除）
· 收口评审 `docs/terminal-surface/review-ledger.md`（主控四轮换视角；子代理限额，明示不等价于独立实例）

## 1. 范围

第 2 步「除手机应答外的终端面需求」全量（W1–W6）+ v2.3.0 真机验收修正三条：

- W1 本机终端（系统 shell 进项目目录；胶囊/右键/面板/Ctrl+Shift+T 四入口；关闭确认；退出重开）
- W2 SSH 终端统一（竖条纯 SSH 化、竖条 Git 移除、右键更名、纯 SSH 无副作用断言）
- W3 SSH 侧栏分组（目录）折叠（持久、计数、未分组最后）
- W4 模型切换（/model 注入主、--resume 重启兜底）+ 上下文容量（jsonl 尾读、2s 轮询、远程「—」）
- W5 收口件（probe Linux 基线、a11y 配对、测试台账）
- W6 同连接多实例（tab 右键复制连接；实例 sid 首实例=cid 全兼容）
- 验收修正：活动 tab 区分度、Stash/远程弹窗关闭、Git 入口任务上下文优先、跟随目录迁面板标题栏、
  SSH 视图「返回项目」胶囊、无 claude 优雅降级、provider 探测回退链

**壳层改版（活动栏/右缘移除/右面板/侧栏分区）不在本版**——独立 v2.4.0（确认单 5.2 v2.9 改写）。
**手机应答（第 3 步）暂停**：自建中转裁决与 R1–R8 冻结在案。

## 2. 验证

- 门禁：typecheck 0 错；全量 vitest **1357 过 / 0 失败 / 8 跳过**（Linux 基线=空集，零新增）
- 测试改写台账：`docs/terminal-surface/test-ledger.md`（删除用例 0）
- probe-keys：Linux 基线 `docs/terminal-surface/probe-keys-baseline-linux.json`（4 条 ref-diff=白名单
  设计内拦截，已注明）；Windows 基线形状差异列真机裁决（acceptance A-2）
- 收口评审：四视角 14 核验点全过、4 开放项登记（review-ledger.md）

## 3. 真机验收

`docs/terminal-surface/acceptance.md` 13 条 + v2.3.0 §9 九条回归。重点：Windows PowerShell 回退、
白名单形状裁决、/model 注入与 /context 对照、多实例互不串、无 claude 降级文案。

## 4. 已知限制

- 远程任务上下文占用「—」（随第 3 步 cwb-server 0.3.0）
- 连接切换下拉指连接不指实例（实例走 tab）；死台重开 scrollback 丢失（新会话语义）
- 模型窗口表内置 200k；TermHost/SshConsoleView/TerminalPanel 宿主统一记插件化台账（7.2）

## 5. 版本线

应用 2.3.1；cwb-server 0.2.2 不变（第 3 步 0.3.0 暂停）。
