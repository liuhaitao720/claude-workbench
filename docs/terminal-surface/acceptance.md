# 终端面改版 · 真机验收清单（第 2 步收口）

2026-11-30 · 分支 `feature/terminal-surface` · 验证包：release/（win zip / AppImage / deb，含 W1–W4）

## A. 必须在真机确认（自动化覆盖不到）

1. **本机终端**：胶囊/右键/palette/Ctrl+Shift+T 四入口开本地 shell 进项目目录；$SHELL 生效
   （Linux）／Windows 回退 PowerShell；退出后「已退出 (code)·Enter 重开」；子进程存活关闭确认列 pid。
2. **Windows 白名单形状**（probe 开放项 A-2）：Windows 真机按 Ctrl+K / Ctrl+Tab / Ctrl+3——
   期望「app 动作生效且 TUI 不收字节」（Linux 实测形状）；若 TUI 同时收到字节（win 基线形状），
   记缺陷回炉（xterm customKeyEventHandler 的平台分支）。
3. **Ctrl+Shift+T 实测**（确认单 1.4）：页面焦点（终端未聚焦）按 Ctrl+Shift+T 开本机终端；
   终端聚焦时不生效（页面级键，与 Ctrl+Shift+D 同先例）。冲突实测=TUI 自身是否占用 Ctrl+Shift+T
   （占用则未来白名单化须退候选键）；若要终端聚焦也可用，须先 probe 再升白名单（scope both）。
4. **/model 注入格式**（确认单 4.1/4.4 v2.4/v2.7）：浮层档位行带模型名——固定模型（任务 model 或 provider
   defaultModel，非 auto 模式）优先于 slotModels，皆无时内置表；下拉=provider 预设 ∪ 自动探测
   （预设空时走 /v1/models，含代理出口）∪ 会话历史 ∪ 缺省/固定模型。点选后 TUI 是否热切换成功；
   失败时行内 ⟳ 重启路线（stop+resume）会话是否续上、模型是否生效。占用数字与 TUI 内 /context 对照（±5%）。
5. **无 claude CLI 降级**（2026-12-01 所有者反馈修复）：卸/缺 claude 的机器开旧本机任务——终端应显
   「[cwb] spawn 失败 …」错误文字且任务置退出（可恢复），不再黑屏悬 running；本机终端/SSH 不受影响。
6. **跟随目录标题栏**（2026-12-01 所有者指令）：远程文件面板标题栏显当前跟随目录（无则「—」）+
   跟随开关；SSH 控制台工具条不再有此开关；开关写回 store、OSC 7 跟随语义不变。
7. **纯 SSH 无副作用**（6.5）：竖条/SSH 视图/palette 开纯 SSH——首行无 cd、无 server 安装弹窗；
   上下文终端（胶囊/右键远程）首行 cd 任务目录依旧。
8. **侧栏目录折叠**（6.1–6.4）：caret 折叠/展开、合拢计数可见、折叠态重启保留、未分组恒最后。
9. **tab 序列与焦点**（2.4 / R-1 口径）：Ctrl+Tab 环绕含本机终端 tab；从终端切回任务终端焦点直落。
10. **浅色主题**：上下文条/占用条/模型浮层/折叠节头双主题对比度目视（a11y 已钉数值）。
11. **v2.3.0 既有验收项回归**：docs/release-v2.3.0.md §9 九条（本轮改动触碰 tab/胶囊/竖条/侧栏）。
12. **SSH 视图返回入口**（2026-12-01 所有者验收修复，v2.6 放置裁决）：零任务/零 Git 前台进 SSH 视图后，
    胶囊区首颗「返回项目」（folder+文字）回开发视图——SSH shell 不断、控制台 tab 保留；零任务时引导卡
    承接开项目；Ctrl+Shift+S 键盘途径保留；SSH 侧栏头部无此按钮（侧栏纯度 4.3）。

## B. 已知限制（登记，不阻塞）

- 远程任务上下文占用显「—」（4.2，随第 3 步 cwb-server 0.3.0 发版上车）。
- 模型窗口表内置 200k（4.4）；自由输入模型同按 200k 估算百分比。
- TermHost 为新宿主；TerminalPanel/SshConsoleView 的 xterm 宿主迁移记插件化台账（7.2），本期不动。
- 壳层改版（v2.4.0 范围）的活动栏在 SSH 视图按第一步单 4.4 只显示 SSH+设置——届时返回入口仍依赖
  胶囊区「返回项目」；若活动栏接管主导航，6.7 与 4.4 须一并复议（防陷阱复发）。
