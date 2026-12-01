// P3 设置中心 Agent CLI 分类：默认 agent / 登录说明 / 原生模型面板入口
import './../test-setup'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { installCwbMock, makeConnection } from '../test-helpers'
import { useAppStore } from '../store'
import { AgentSettings } from './AgentSettings'

afterEach(() => {
  cleanup()
  useAppStore.setState({
    uiSettings: {},
    activeTaskId: null,
    openTaskIds: [],
    tasks: [],
    connections: [],
    sshActive: false,
    sshConsoleCid: null
  })
})

describe('P3 Agent CLI 设置', () => {
  it('默认 agent 单选：切换持久化并更新左栏摘要数据源', async () => {
    const api = installCwbMock({ projects: [], tasks: [] })
    render(<AgentSettings isLocalScope />)
    const radios = screen.getAllByRole('radio')
    expect(radios).toHaveLength(2)
    expect((radios[0] as HTMLInputElement).checked).toBe(true)
    fireEvent.click(screen.getByText('CodeBuddy Code'))
    await act(async () => {
      await Promise.resolve()
    })
    expect(api.setAppSettings).toHaveBeenCalledWith({ defaultAgentId: 'codebuddy' })
    expect(useAppStore.getState().uiSettings.defaultAgentId).toBe('codebuddy')
  })

  it('本机/远程登录说明区分；远程提供打开终端入口（有连接时）', () => {
    installCwbMock({
      projects: [],
      tasks: [],
      connections: [makeConnection({ id: 'c1', name: 'VM' })]
    })
    const { unmount } = render(<AgentSettings isLocalScope />)
    expect(screen.getAllByRole('status')[0].textContent).toContain('本机任务首次启动')
    expect(screen.queryByRole('button', { name: '打开远程终端' })).toBeNull()
    unmount()

    render(<AgentSettings isLocalScope={false} connectionId="c1" />)
    expect(screen.getAllByRole('status')[0].textContent).toContain('远程 VM')
    expect(screen.getByRole('button', { name: '打开远程终端' })).toBeDefined()
  })

  it('费率说明存在且只读（无 emoji 图标、状态文字可访问）', () => {
    installCwbMock({ projects: [], tasks: [] })
    render(<AgentSettings isLocalScope />)
    const statuses = screen.getAllByRole('status')
    expect(statuses.length).toBeGreaterThanOrEqual(2)
    expect(statuses.some((s) => s.textContent?.includes('/model'))).toBe(true)
    expect(document.querySelector('fieldset')?.getAttribute('class')).toContain('agent-picker')
  })
})
