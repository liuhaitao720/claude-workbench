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
