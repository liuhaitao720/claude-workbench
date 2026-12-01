/**
 * Agent 适配器注册表（P0）：消费方按 task.agentId 取适配器；缺省 claude。
 * P0 只注册 claude（行为等价），P1 在此注册 codebuddy，未来 agent 同法接入。
 */
import type { AgentAdapter, AgentId } from '../../shared/types'
import { claudeAdapter } from './claude'
import { codebuddyAdapter } from './codebuddy'

export const DEFAULT_AGENT_ID = 'claude'

const adapters = new Map<AgentId, AgentAdapter>([
  [claudeAdapter.id, claudeAdapter],
  [codebuddyAdapter.id, codebuddyAdapter]
])

/** 注册/覆盖适配器（P1 codebuddy 接入点） */
export function registerAdapter(adapter: AgentAdapter): void {
  adapters.set(adapter.id, adapter)
}

/** 取适配器；未知 id 回退 claude（旧任务无 agentId 字段时行为不变） */
export function getAdapter(id?: AgentId): AgentAdapter {
  return (id !== undefined && adapters.get(id)) || adapters.get(DEFAULT_AGENT_ID)!
}

/** 已注册 id 列表（设置中心/自检展示用） */
export function listAgentIds(): AgentId[] {
  return [...adapters.keys()]
}
