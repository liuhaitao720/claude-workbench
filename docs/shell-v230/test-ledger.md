# v2.3.0 既有测试对账台账（确认单 7.6）

> 用途：界面改版让一批既有测试的断言过时（它们钉的是旧结构）。本台账逐条登记「旧断言 → 新断言 → 依据的确认单条目」，保证每条改写可追溯，改的是过时的断言而不是「把测试改到绿」。
> 数据约定：全文使用占位数据，不含真实主机、账号、内网地址。

## 1. 基线集 B（环境型存量，不属对账范围）

提交 `711baf3` 之后全量实跑确定，与本批改动无关，本批不动：

| # | 用例 | 本机原因 |
|---|---|---|
| B-1 | `remote-assembly.test.ts` › A1 真实 spawn | `Cannot create process, error code: 193`（Linux 二进制） |
| B-2 | `remote-assembly.test.ts` › A3 forwardIn | `expected 'refused' to be 'hostKeyConfirm'`（本机无 sshd） |
| B-3 | `s5-remote.test.ts` › SkillsList 远程上下文 | 路径分隔符 / 平台差异 |
| B-4 | `server-installer.test.ts` › 产物与清单 | `tar -tzf …server-0.2.2.tgz` 失败 |

## 2. 预报段（各子任务返回的「实际红掉的既有用例」，原样收录）

| 文件 › 用例 | 断言位置 | 归属 | 新行为 / 改写方向 |
|---|---|---|---|
| `ssh-console.test.tsx` › v2.1.0 评审修复回归 › F3：零任务开 SSH → tab 栏仍渲染 | `:200`、`:207` `expect(document.querySelector('.tabbar')).toBeNull()` | S5（确认单 1.13） | 零 tab 时整栏不再早退，壳与胶囊区常驻。可改为断言「无 `[role="tab"]` 且 `attention-capsule` 存在」 |
| `tasks.test.tsx` › 任务行操作 › 单击任务行主区=开 tab；× 关闭并停止运行中任务…菜单无「打开」项 | `:226` `within(tab).getByText('GitProj-runner')` | S5（确认单 3.1） | 整串拆成 `.tab-proj`「GitProj」+ `.tab-sep2`「›」+ `.tab-task`「runner」；完整串在 `title` / `aria-label`。可改 `getByRole('tab', { name: 'GitProj-runner' })` |
| `tasks.test.tsx` › 项目树折叠 › 折叠与终端解耦…tab 不受影响 | `:320` 同上 | S5（确认单 3.1） | 同上 |
| `tasks.test.tsx` › 单任务跳过权限确认（v0.3.1）› ⋯ 菜单切换单任务开关 → setTaskSkipPermissions(id, on)；⚡ 徽标随状态 | `:381` / `:387` `getByRole('menuitem', { name: /跳过权限确认…/ })`；`:388` 期望点击后立即 `setTaskSkipPermissions('tk', true)` | S6b（确认单 4.24 / 4.26） | 角色变为 `menuitemcheckbox`（可用 `getByRole('menuitemcheckbox', { name })`）；开启先弹 `alertdialog`，需点「确认」才调用；关闭不弹 |
| （S7b） | — | 无 | 清单外既有测试一个未动；`ssh-console` F3 与 `tasks` 3 例经对照实验确认与其无关 |

任务书点名但当前仍绿、无需改写：`tasks.test.tsx:234–235`（菜单无「打开」项）。

## 3. 实跑差集（主控，静止点）

### 3.1 波 2 边界（2026-11-30）

命令 `npx vitest run`：**8 failed / 1232 passed / 12 skipped**（80 个测试文件）。

### 3.2 波 3 装配之后（2026-11-30）

命令 `npx vitest run`：**8 failed / 1284 passed / 12 skipped**（81 个测试文件）；`npm run typecheck` exit=0。与 3.1 逐条一致——装配（含页面级快捷键的原子切换）与 Esc 栈的传播修复没有带来新增失败。

### 3.3 待对账清单（两次实跑相同）

- 属基线集 B：B-1、B-2、B-3、B-4（4 条）
- 待对账：下列 4 条——与第 2 节预报逐条一致

| 文件 › 用例 |
|---|
| `ssh-console.test.tsx` › F3：零任务开 SSH → tab 栏仍渲染（可切可关）——主… |
| `tasks.test.tsx` › 任务行操作 › 单击任务行主区=开 tab；× 关闭并停止运行中任务… |
| `tasks.test.tsx` › 项目树折叠（v0.1.2 行为保持）› 折叠与终端解耦：折叠持有已开 tab 的项… |
| `tasks.test.tsx` › 单任务跳过权限确认（v0.3.1）› ⋯ 菜单切换单任务开关 → setTask… |

### 3.4 顺手项（非失败，改写时一并处理）

- `tasks.test.tsx:642` 附近的注释仍写「useNow 1s 自刷新」——状态点已改由共享时钟驱动（S6a），注释过时，行为不受影响。

## 4. 对账表（S8b 填写；波 3 装配后的新增差集由主控追加到第 3 节后再派）

**合计**：改写 4 条用例（与 3.3 待对账清单逐条一致），旧断言 7 处，归并 3 类；删除用例 0 条；改源码 0 处。「类型」取任务书的 ①选择器随 DOM 变 / ③行为按确认单变。行号为改写后的位置。

### 4.1 逐条登记（按测试文件分组）

| # | 文件 › 用例 › 位置 | 旧断言 | 新断言 | 类型 | 依据 | 新行为（一句话） |
|---|---|---|---|---|---|---|
| A-1 | `ssh-console.test.tsx` › v2.1.0 评审修复回归（F2/F3/F4）› F3：零任务开 SSH → tab 栏仍渲染（可切可关）… › `:202–204` | `expect(document.querySelector('.tabbar')).toBeNull()` | `.tabbar` 非 null；`document.querySelector('[role="tab"]')` 为 null；`screen.getByTestId('attention-capsule')` 存在 | ①③ | 1.13 | 零任务+无虚拟台时整栏不再早退：栏与右端胶囊区常驻，`tablist` 里没有 tab |
| A-2 | 同上 › `:212–214`（× 关掉最后一台之后） | 同上 | 同上 | ①③ | 1.13 | 关掉最后一台 SSH 台后回到同一形态（栏在、无 tab、胶囊区在） |
| B-1 | `tasks.test.tsx` › 任务行操作（S6-B）› 单击任务行主区=开 tab；× 关闭并停止运行中任务；菜单无「打开」项… › `:226–227`（含原 `:224` 的定位） | `const tab = await screen.findByRole('tab')`；`within(tab).getByText('GitProj-runner')` | `const tab = await screen.findByRole('tab', { name: 'GitProj-runner' })`；`tab.getAttribute('title')` 为 `'GitProj-runner'` | ① | 3.1 | 标题拆成 `.tab-proj` + `.tab-sep2`（aria-hidden）+ `.tab-task`，整串「项目名-任务名」不再是一个文本节点；完整串在可访问名称与 `title` 上 |
| B-2 | `tasks.test.tsx` › 项目树折叠（v0.1.2）› 折叠与终端解耦：折叠持有已开 tab 的项目，tab 不受影响 › `:322–323` | `within(screen.getByRole('tab')).getByText('GitProj-runner')` | `screen.getByRole('tab', { name: 'GitProj-runner' })`；`title` 为 `'GitProj-runner'` | ① | 3.1 | 同 B-1；用例语义不变（折叠后 tab 仍在、标题不变） |
| C-1 | `tasks.test.tsx` › 单任务跳过权限确认（v0.3.1）› ⋯ 菜单切换单任务开关 → setTaskSkipPermissions(id, on)；⚡ 徽标随状态 › `:384–386` | `getByRole('menuitem', { name: /跳过权限确认：开（点击关闭）/ })` | `getByRole('menuitemcheckbox', { name: /…开（点击关闭）/, checked: true })` | ① | 4.26 | 开关项角色变为 `menuitemcheckbox`，开 / 关由 `aria-checked` 播报 |
| C-2 | 同上 › `:392–394` | `getByRole('menuitem', { name: /跳过权限确认：关（点击开启）/ })` | `getByRole('menuitemcheckbox', { name: /…关（点击开启）/, checked: false })` | ① | 4.26 | 同 C-1 |
| C-3 | 同上 › `:395–398` | 点开关项后立即 `setTaskSkipPermissions('tk', true)` | 点开关项 → `getByRole('alertdialog')` 出现 → 点「确认」→ `setTaskSkipPermissions('tk', true)` | ③ | 4.24 | 关 → 开 是安全姿态变更（下次恢复以 `--dangerously-skip-permissions` 启动），先二次确认；开 → 关 不弹 |

### 4.2 追加的断言（不是替换；去留由主控裁决）

| 位置 | 追加的断言 | 为什么 | 能失败的证据（变异探针：临时改反 → 红 → 还原） |
|---|---|---|---|
| `tasks.test.tsx:396` | 点「确认」之前，`setTaskSkipPermissions` 未以 `('tk', true)` 被调用 | C-3 旧断言是「点了就调用」，新行为的要害恰是「没确认就不调用」。只补一步点击，验证的是框能点，不是门在 | 挪到点「确认」之后即红：`expected "vi.fn()" to not be called with arguments: [ 'tk', true ]` |
| `tasks.test.tsx:399` | 点「确认」后 ⚡ 徽标重新出现 | 用例名是「⚡ 徽标随状态」，旧用例只断言了「开 → 关 → 徽标消失」，另一半从未断言 | 改反即红：`expected <span …> to be null` |
| `ssh-console.test.tsx:203 / :213` | 「无 tab」用 `document.querySelector('[role="tab"]')` 为 null，不用 `queryByRole('tab')` | ByRole 查询默认跳过不可达元素；拿它做否定断言，tab 在但不可达时会假绿 | SSH 台开着时同一选择器非 null（`expected <div role="tab" …> to be null`）；A-2 改反亦红 |

### 4.3 顺手项（非失败）

- `tasks.test.tsx:642 → :653`：注释「useNow 1s 自刷新」更正为共享时钟 `useSharedClock`（1s tick）。`useNow` 已删除（`statusVisual.ts`）；状态点只在 running ∧ tab 已开 ∧ activityMap 无条目时订阅（`TaskStatusDot.tsx`）。依据 6.9。断言未动。

### 4.4 核对过、不需要改的同类项

- `tasks.test.tsx:236` 菜单无「打开」项：⋯ 菜单仍无；4.20 的「打开 / 切换到此任务」只在右键菜单，名称也不是整串「打开」。
- 两文件其余 `getByRole('menuitem', …)`：都是不带 `checked` 的普通项（新建任务 / 停止 / 恢复 / 删除 / 重命名 / 模型服务…），角色仍是 `menuitem`。
- 两文件其余 tab 标题查询（`ssh-console.test.tsx:64 / :73 / :501`、`tasks.test.tsx:678`）本来就按可访问名称查，照旧可用。
- 计时敏感用例（`tasks.test.tsx:705` 400ms 窗、`:729` 450ms 窗）：改写前后实跑均绿，未动。

### 4.5 S8b 自验收（2026-11-30）

- `npx vitest run src/renderer/src/tasks.test.tsx src/renderer/src/ssh-console.test.tsx`：改写前 `4 failed | 68 passed (72)`（红在 `ssh-console:200`、`tasks:226 / :320 / :381`）；改写后 `Test Files 2 passed (2)`、`Tests 72 passed (72)`，exit=0。
- `npx tsc --noEmit -p tsconfig.web.json`：exit=0，无输出。`tsconfig.web.json` 的 `include` 含 `src/renderer/**/*`，两个测试文件在门内。
- 全量 `npx vitest run` 未跑（按任务书留给主控静止点）。

## 5. 未对上项

- 预报 4 条 ↔ 实跑 4 条：完全一致。
- 「预报了但没红」：无。
- 「红了但没预报」：无。

## 6. 疑似源码缺陷（不该改测试而该改源码的）

无。三类逐条对照确认单与代码，都是「测试钉着被确认单推翻的旧行为」，不是新行为不对：

| 类 | 结论 |
|---|---|
| A（1.13） | 新行为与确认单一致（「零 tab 时胶囊区？A 仍然渲染」）。旧断言钉的「零任务 → tab 栏不渲染（原行为保留）」正是被推翻的那一条，没有保留价值 |
| B（3.1） | 两级标题下，完整串仍保留在 `title` 与 `aria-label`，悬停与读屏都拿得到项目名，没有信息丢失。结构本身（`.tab-proj` / `.tab-task`、同组只在首个显示项目名）已由 S5 的 `tabbar-shell.test.tsx` 钉住，本任务不重复 |
| C（4.24 / 4.26） | 开 → 关 不弹框、关 → 开 才弹，与确认单「开启时确认、关闭不确认」一致；确认框的初始焦点在「取消」、Esc / 取消不调用、焦点回到任务行等由 S6b 的 `context-menu-tree.test.tsx` 覆盖，本文件只保留「开关 → 调用；徽标随状态」这条主线 |
