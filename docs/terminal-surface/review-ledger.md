# 终端面改版 · 收口评审台账（第 2 步，2026-12-01）

评审方式：**主控分四轮换视角**（正确性/并发、安全/副作用、a11y/i18n/视觉、测试/基线纪律）。
子代理模型用量限额至 2026-12-06 18:32（账号级）——**本评审不等价于独立实例**，向所有者明示。
范围：`feature/terminal-surface` 自 d7005b4（v2.3.0 顶端）至 bf9aefa（W6）的全部代码提交
（e2cfad2/95614d5/3381745/759c01c/6efd15c/d0cf377/48de0da/bf9aefa）。

## 核验点（先红后绿口径：每点附证据）

| # | 视角 | 核验点 | 结论 |
|---|---|---|---|
| V-1 | ① | sid 重构兼容：首实例 sid=cid；SshData/SshClosed 缺 sid 回退 connectionId；ssh-console 22 例零改动过 | 过 |
| V-2 | ① | 死台重开 wantSid：死 shell 已离 main map → allocSid 必落原槽；reopen 分支不 remap 的前提成立 | 过 |
| V-3 | ① | duplicate 与死首实例并发：alloc 回 cid → newSid 已在列 → 退化为「复活首台」，不双台 | 过（语义登记） |
| V-4 | ① | TermHost：handleRef 经 ref 间接、effect 不重跑；重开随 record.id 重订阅；卸载 dispose | 过 |
| V-5 | ① | usage 轮询：仅本机前台任务 2s、卸载清；远程不轮询（测试钉住） | 过 |
| V-6 | ① | spawn 失败三路（绝对路径 existsSync / where-which 空 / catch）→ 合成字节流 + onExit(127)；win cmd 包装自带报错 | 过（main 契约测试） |
| V-7 | ② | 纯 SSH 无副作用：rail/palette/SSH 视图三入口 openSshConsole(cid) 无 dir；断言级测试（follow 恒 null、无 needInstall） | 过 |
| V-8 | ② | /model 注入面：自由输入已撤；注入值源=provider 配置/会话观测/内置表（本机可信源）；\r 结尾=TUI 提交 | 过（真机项 A-4） |
| V-9 | ② | 合成错误文本仅本地路径/原因，无凭据 | 过 |
| V-10 | ③ | 新组件对比度：ctxbar 两配对入 a11y（text-2/panel 双主题过）；占用 80% 变色不变义；浮层 menu/menuitem 角色、select aria-label、组头 aria-expanded、返回胶囊图标+文字 | 过 |
| V-11 | ③ | i18n 双语齐：term.* / ssh.dupTab / ssh.tabInstance / ssh.backToProjects | 过 |
| V-12 | ③ | 双主题真机目视 | 开放（验收第 10 条） |
| V-13 | ④ | 台账：删除用例 0、改写全走新入口；全量 1357 过 / 0 失败 / 8 跳过=Linux 基线零新增 | 过 |
| V-14 | ④ | probe：Ctrl+Shift+T 页面级（终端聚焦不劫持）；Linux 基线已测入库；白名单升格待真机 | 过（开放项登记） |

## 开放项（不阻塞收口）

- O-1 连接切换下拉指向连接（档案）不指实例；实例切换走 tab——已知限制，登记 acceptance B。
- O-2 死台重开 scrollback 丢失（新会话语义）——已知限制，登记 acceptance B。
- O-3 Windows 真机：PowerShell 回退、A-2 白名单形状、probe 复测——acceptance 第 1/2/3 条。
- O-4 本评审为主控轮换视角，不等价于独立实例（子代理限额至 12-06）。

## 裁决

无 CONFIRMED 缺陷需修；四开放项入 acceptance/已知限制。收口通过 → 版本 2.3.1（所有者指令）。
