// P1 CodeBuddy CLI 适配器：参数/env/会话/用量按本机 v2.188.0 实测口径
import { describe, expect, it } from 'vitest'
import {
  CODEBUDDY_SESSION_MARKERS,
  buildCodebuddyEnv
} from './codebuddy-env'
import {
  codebuddyAdapter,
  isCodebuddyCliToken,
  parseCodebuddyUsageLine,
  sessionFileForCodebuddy
} from './codebuddy'
import { getAdapter } from './registry'
import { runSelfCheck } from '../ssh/self-check'

describe('P1 codebuddy 适配器', () => {
  it('spawn 参数：新会话=--session-id，恢复=--resume；无 -n；-y/--settings/--model', () => {
    expect(codebuddyAdapter.buildArgs({ sessionId: 't1', name: '任务名' })).toEqual([
      '--session-id', 't1'
    ])
    expect(
      codebuddyAdapter.buildArgs({
        sessionId: 't1',
        name: '任务名',
        resume: true,
        skipPermissions: true,
        settingsPath: '/s.json',
        model: 'glm-5.3'
      })
    ).toEqual([
      '--resume', 't1', '--model', 'glm-5.3', '-y', '--settings', '/s.json'
    ])
    // 名只落工作台元数据，不注入 CLI（CodeBuddy 无 -n）
    expect(JSON.stringify(codebuddyAdapter.buildArgs({ sessionId: 'x', name: '名字' }))).not.toContain('名字')
  })

  it('env：平台 Auth——剥离继承的 CODEBUDDY_* 会话标记，忽略 providerEnv', () => {
    const prev = process.env['CODEBUDDY_SESSION_ID']
    process.env['CODEBUDDY_SESSION_ID'] = 'parent-session'
    try {
      const env = codebuddyAdapter.buildEnv({ ANTHROPIC_API_KEY: 'sk-should-not-leak' })
      expect(env['CODEBUDDY_SESSION_ID']).toBeUndefined()
      expect(env['ANTHROPIC_API_KEY']).toBeUndefined()
      expect(env['TERM']).toBe('xterm-256color')
      expect(env['COLORTERM']).toBe('truecolor')
    } finally {
      if (prev === undefined) delete process.env['CODEBUDDY_SESSION_ID']
      else process.env['CODEBUDDY_SESSION_ID'] = prev
    }
    expect(CODEBUDDY_SESSION_MARKERS).toContain('CODEBUDDY_AUTH_TOKEN')
    expect(buildCodebuddyEnv()['CODEBUDDY_SESSION_ID']).toBeUndefined()
  })

  it('会话文件在 ~/.codebuddy/projects（与 claude 同编码口径）', () => {
    // CodeBuddy 实测目录无前导 '-'（与 claude 不同）：/mnt/src/x.y → mnt-src-x-y
    expect(sessionFileForCodebuddy('/mnt/src/x.y', 's1')).toContain('.codebuddy/projects/mnt-src-x-y/s1.jsonl')
    expect(codebuddyAdapter.sessionFile('/mnt/src/x.y', 's1')).toBe(sessionFileForCodebuddy('/mnt/src/x.y', 's1'))
  })

  it('用量解析：input_tokens 已含缓存（不重复相加），模型取 providerData', () => {
    const line = JSON.stringify({
      type: 'function_call',
      message: { usage: { input_tokens: 27543, output_tokens: 319, cache_read_input_tokens: 25792 } },
      providerData: { model: 'hy4-flash-free', requestModelId: 'hy4flash-free', messageId: 'cb-msg-1' }
    })
    expect(codebuddyAdapter.parseUsageLine(line)).toEqual({
      tokens: 27543,
      model: 'hy4-flash-free',
      sampleKey: 'cb-msg-1',
      requestTokens: 1751,
      outputTokens: 319,
      cacheReadTokens: 25792,
      cacheWriteTokens: 0
    })
    // 非 usage 条目/坏行/未知 type 均 null
    expect(parseCodebuddyUsageLine('{"type":"user","message":{"content":"x"}}')).toBeNull()
    expect(parseCodebuddyUsageLine('bad{{')).toBeNull()
    expect(
      parseCodebuddyUsageLine(JSON.stringify({ type: 'queue-operation', message: { usage: { input_tokens: 5 } } }))
    ).toBeNull()
  })

  // 2026-12-02：同一 messageId 的多条日志（不同 stepSeq/id）只观察一次
  it('请求级采样键：同一 providerData.messageId 得到相同 sampleKey', () => {
    const line = (entryId: string, stepSeq: number): string =>
      JSON.stringify({
        type: 'function_call',
        id: entryId,
        message: { usage: { input_tokens: 100, output_tokens: 5 } },
        providerData: { messageId: 'cb-shared', conversationRequestId: 'conv-1', stepSeq }
      })
    const a = parseCodebuddyUsageLine(line('entry-a', 1))
    const b = parseCodebuddyUsageLine(line('entry-b', 2))
    expect(a?.sampleKey).toBe('cb-shared')
    expect(b?.sampleKey).toBe('cb-shared')
  })

  it('模型切换/压缩/自检/白名单保持 CodeBuddy 口径', () => {
    expect(codebuddyAdapter.modelSwitchCommand('glm-5.3')).toBe('/model glm-5.3\r')
    expect(codebuddyAdapter.compactCommand('保留决策')).toBe('/compact 保留决策\r')
    expect(codebuddyAdapter.autoCompact()).toBe(true)
    expect(codebuddyAdapter.sessionIdFlag()).toBe('--session-id')
    expect(codebuddyAdapter.selfCheckId()).toBe('codebuddy')
    expect(codebuddyAdapter.remoteBin()).toBe('codebuddy')
    expect(codebuddyAdapter.envDenylist()).toContain('CODEBUDDY_AUTH_TOKEN')
    expect(isCodebuddyCliToken('C:\\npm\\codebuddy.cmd')).toBe(true)
    expect(codebuddyAdapter.validateCliCommand(['codebuddy', 'plugin', 'list'])).toBe(true)
    expect(codebuddyAdapter.validateCliCommand(['codebuddy'])).toBe(false)
    expect(codebuddyAdapter.validateCliCommand(['claude', 'plugin'])).toBe(false)
  })

  it('远程自检：codebuddy 项按需开启、非阻断，缺省清单不变', async () => {
    const exec = async (cmd: string) => {
      if (cmd.includes('command -v claude')) return { code: 0, stdout: '2.1.321\n', stderr: '' }
      if (cmd.includes('command -v node')) return { code: 0, stdout: 'v22\n', stderr: '' }
      if (cmd.includes('command -v codebuddy')) return { code: 0, stdout: '2.188.0\n', stderr: '' }
      return { code: 1, stdout: '', stderr: '' }
    }
    const base = await runSelfCheck(exec)
    expect(base.map((i) => i.id)).toEqual(['sshd', 'claude', 'node', 'server'])
    const withCb = await runSelfCheck(exec, { agents: ['codebuddy'] })
    expect(withCb.find((i) => i.id === 'codebuddy')).toMatchObject({ status: 'ok' })
  })

  it('注册表可直接取 codebuddy；claude 仍为缺省', () => {
    expect(getAdapter('codebuddy')).toBe(codebuddyAdapter)
    expect(getAdapter()).not.toBe(codebuddyAdapter)
  })
})
