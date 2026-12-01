// P0 AgentAdapter 行为等价：claude 适配器必须逐字节委托既有函数
import { describe, expect, it } from 'vitest'
import { parseClaudeUsageLine, sessionFileFor } from '../claude-usage'
import { isClaudeCliToken } from '../cli-runner'
import {
  buildClaudeEnv,
  buildNewSessionArgs,
  buildResumeArgs,
  PROVIDER_ENV_KEYS,
  resolveClaudeCommand
} from '../pty-manager'
import { claudeAdapter } from './claude'
import { DEFAULT_AGENT_ID, getAdapter, listAgentIds, registerAdapter } from './registry'

describe('P0 AgentAdapter / claude 适配器（行为等价）', () => {
  it('resolveBin / buildEnv / envDenylist 与既有函数同源', async () => {
    expect(await claudeAdapter.resolveBin()).toBe(await resolveClaudeCommand())
    expect(claudeAdapter.envDenylist()).toBe(PROVIDER_ENV_KEYS)
    expect(claudeAdapter.buildEnv({ ANTHROPIC_MODEL: 'm' }).ANTHROPIC_MODEL).toBe('m')
    expect(claudeAdapter.buildEnv()).toEqual(buildClaudeEnv())
  })

  it('buildArgs：新会话/恢复会话参数与既有构造函数一致', () => {
    expect(claudeAdapter.buildArgs({ sessionId: 's1', name: '任务' })).toEqual(
      buildNewSessionArgs('s1', '任务')
    )
    expect(
      claudeAdapter.buildArgs({
        sessionId: 's1',
        name: '任务',
        resume: true,
        skipPermissions: true,
        settingsPath: '/tmp/s.json'
      })
    ).toEqual(buildResumeArgs('s1', '任务', { skipPermissions: true, settingsPath: '/tmp/s.json' }))
  })

  it('会话文件与用量解析委托既有口径', () => {
    expect(claudeAdapter.sessionFile('/mnt/src/x.y', 's1')).toBe(sessionFileFor('/mnt/src/x.y', 's1'))
    const line = JSON.stringify({
      message: { model: 'm1', usage: { input_tokens: 6, cache_creation_input_tokens: 100, cache_read_input_tokens: 200 } }
    })
    expect(claudeAdapter.parseUsageLine(line)).toEqual(parseClaudeUsageLine(line))
    expect(claudeAdapter.parseUsageLine('bad{{')).toBeNull()
  })

  it('注入指令/自检/白名单保持现状', () => {
    expect(claudeAdapter.modelSwitchCommand('glm-5')).toBe('/model glm-5\r')
    expect(claudeAdapter.compactCommand('保留决策')).toBe('/compact 保留决策\r')
    expect(claudeAdapter.autoCompact()).toBe(false)
    expect(claudeAdapter.sessionIdFlag()).toBe('--session-id')
    expect(claudeAdapter.selfCheckId()).toBe('claude')
    expect(claudeAdapter.remoteBin()).toBe('claude')
    expect(claudeAdapter.validateCliCommand(['claude', 'plugin'])).toBe(true)
    expect(claudeAdapter.validateCliCommand(['/usr/bin/claude', 'mcp'])).toBe(true)
    expect(isClaudeCliToken('other')).toBe(false)
    expect(claudeAdapter.validateCliCommand([])).toBe(false)
  })

  it('注册表：缺省 claude、未知 id 回退、可注册新 agent', () => {
    expect(DEFAULT_AGENT_ID).toBe('claude')
    expect(getAdapter()).toBe(claudeAdapter)
    expect(getAdapter('unknown-agent')).toBe(claudeAdapter)
    expect(listAgentIds()).toContain('claude')

    const fake = { ...claudeAdapter, id: 'fake-agent', displayName: 'Fake' }
    registerAdapter(fake)
    expect(getAdapter('fake-agent')).toBe(fake)
    expect(getAdapter()).toBe(claudeAdapter)
  })
})
