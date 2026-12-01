# v2.3.2 发布说明（模型切换修正）

2026-12-01 · 分支 `feature/terminal-surface` · 确认单 v2.10 备注（4.4 作用域澄清）

## 修正内容

1. **provider 生效且未配档位映射时，浮层四行改为 provider 模型清单**——行名即模型名
   （点击=/model 注入；⟳=--resume 重启兜底）；仅在无 provider 时才显示 CLI 内置档位名；
   配了 slotModels 的 provider 仍显示「档位 · 映射模型名」
2. **模型配置与任务同侧**（所有者原话「切换模型应该是对应的SSH服务器或者本地配置的provider」）：
   远程任务读 VM 侧 `~/.cwb/providers.json` 并以 **VM 视角**探测 `/v1/models`
   （与会话 spawn 注入链 `resolveRemoteProviderEnv` 同源）；本机任务读本机注册表；
   provider 预设为空时自动探测（10 分钟缓存，失败静默）

## 验证

typecheck 0 错；全量 1358 过 / 0 失败 / 8 跳过（基线零新增）；新增 provider 模式用例
（行=provider 模型名、点击注入、不再显示档位名）。

## 已知限制

- 远程任务不读客户端会话历史观测（jsonl 在 VM 侧）——远程下拉=VM provider 预设/探测 ∪ 缺省/固定模型
- 其余同 v2.3.1（docs/release-v2.3.1.md §4）

## 追加修正（2026-12-01 所有者反馈，同线并入）

1. **传输浮窗定位**（原话「点交付物浮窗中的下载，下载浮窗显示在左上角，不合理」）：下载传输浮窗
   改为锚定触发按钮下方；触发按钮矩形不可见（面板 `display:none` 零矩形）时回退右下角；
   视口最小边距 8px、高度自适应。根因=零矩形被当作 (0,0) 锚点。
2. **复制成功提示**（原话「点复制路径，复制成功应该有个能自动隐藏的提示信息」）：远程行
   [复制路径]后上下文条内联「已复制」（`role=status`、aria-live=polite），2s 自动隐藏。
3. **本次会话写入**（原话「我现在同时进行的一个开发任务……但文件浮窗中无记录」）：「文件」浮层
   数据源由「仅 `.cwb/deliverables.json` 清单」修订为 **清单 ∪ 本次会话写入**——读会话 jsonl 中
   Write/Edit/MultiEdit/NotebookEdit 的 `file_path`（本机直读；远程经 exec 在 VM 提取），
   与清单去重、最新在前、≤30、`existsSync` 守门；浮层第二节「本次会话写入」，行动作同清单。

验证：typecheck 0 错；全量 1373 过 / 0 失败 / 8 跳过（基线零新增；新增用例=readWrittenFiles ×2、
会话写入浮层 ×2、复制提示 ×1、传输浮窗定位 ×4）。
