# 终端面改版 · 测试改写台账（第 2 步，确认单 7.6 口径）

2026-11-30 · 分支 `feature/terminal-surface` · 基线口径：Linux 失败集=空集，零新增。

| 波 | 文件 | 改写内容 | 去向 |
|---|---|---|---|
| W1 | command-palette.test.tsx | 命令清单 3→5（term/sshterm）：分组顺序/`>` 过滤/白名单/↑↓环绕/End/Home/aria-selected 数组/SSH 视图清单/页脚结果数 6→8 | 改走新入口（命令真实存在），非删除 |
| W1 | context-menu-tree.test.tsx | 任务行菜单：本机任务新增「在终端中打开（任务目录）」；远程项更名同文案；⋯ 与右键同源断言扩至含终端项；新增本机点击=openTermLocal(任务目录) 断言 | 新增能力入断言 |
| W1 | shortcuts.test.ts | 组合键清单 +Ctrl+Shift+T；「终端聚焦时」pass 标签清单 +Ctrl+Shift+T（页面级不劫持，W5 probe 后定白名单归属） | 登记 |
| W2 | ssh-console.test.tsx | 定向开台入口 5 例：竖条（已纯化）→ 胶囊终端按钮（tab-term）；断言语义不变（就绪门/幕布/重开/换台/面板直达） | 改走新入口 |
| W2 | remote-files.test.tsx | openPanel 助手：竖条→胶囊终端（任务上下文定向）；其余 12 例断言不变 | 改走新入口 |
| W2 | diff-review.test.tsx | 「审查竖条入口」describe → 「Git 常驻入口（胶囊）」：btn-review-rail → tab-git；断言语义不变 | 改走新入口（竖条 Git 已移除） |
| W2 | tabbar-shell.test.tsx | SSH 前台胶囊断言：仅计数 → 终端图标按钮 + 计数（2.5/3.4） | 登记 |
| W3 | ssh-server-sidebar.test.tsx | 组计数 `×N` → `N·在线`（6.3） | 登记 |
| W4 | a11y.test.tsx | 新增 CTXBAR 两配对（cwd/占用文字，text-2 对 panel） | 新增 |
| W1–W4 | 新增文件 | term-local.test.tsx 6 例 / ssh-sidebar-collapse.test.tsx 2 例 / task-term-strip.test.tsx 4 例 / claude-usage.test.ts 4 例 | 新增覆盖 |

删除的用例：0（全部改写或新增，符合 7.6「受影响用例改走新入口而非删除」）。

## probe-keys 平台基线（W5）

- `docs/terminal-surface/probe-keys-baseline-linux.json`：Linux（Node 26 / Electron 44 / xvfb /
  ELECTRON_DISABLE_SANDBOX=1）实测基线。**verdict=fail 的 4 条 ref-diff 均系白名单键的设计内拦截**：
  Ctrl+K（开面板）/Ctrl+Tab/Ctrl+Shift+Tab/Ctrl+3（切 tab）——appAction 记录齐全、PTY 字节为空
  （TUI 不收字节=无副作用，恰为白名单设计目标）。ref 模型按 xterm 源码直通字节比对，不适用拦截键。
- ** Windows 基线差异（开放项，见 acceptance.md A-2）**：win 基线里同四键为「直通字节 + 无 app 动作」
  形状——与白名单设计相反。或为当次 Windows 测量焦点问题，或 Windows 真机白名单双生效缺失。
  未静默放过：列入 Windows 真机验收。
