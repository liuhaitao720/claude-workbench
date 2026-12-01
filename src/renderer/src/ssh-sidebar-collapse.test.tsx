// 第 2 步 W3：SSH 侧栏分组（目录）折叠（确认单 6.1–6.4；design-r1 W3）
import './test-setup'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { installCwbMock, makeConnection } from './test-helpers'
import { useAppStore } from './store'
import { App } from './App'

const c1 = makeConnection({ id: 'c1', name: '甲一', group: 'prod' })
const c2 = makeConnection({ id: 'c2', name: '甲二', group: 'prod' })
const c3 = makeConnection({ id: 'c3', name: '乙一', group: '' })

afterEach(cleanup)

describe('第 2 步 W3 SSH 侧栏分组（目录）折叠（确认单 6.1–6.4）', () => {
  it('节头 caret 折叠：合拢藏连接行、计数仍可见；折叠态持久化到 settings（6.1/6.2/6.3）', async () => {
    const api = installCwbMock({ connections: [c1, c2, c3] })
    render(<App />)
    await act(async () => {})
    act(() => {
      useAppStore.setState({ sshActive: true, connectionStates: { c1: { state: 'connected' } } })
    })
    const head = await screen.findByTestId('ssh-group-prod')
    expect(head.textContent).toContain('2·1') // 连接数·在线数（6.3）
    expect(head.getAttribute('aria-expanded')).toBe('true')
    const groupBox = head.closest('.ssh-srv-group') as HTMLElement
    expect(groupBox.querySelector('.ssh-srv-list')).not.toBeNull()
    fireEvent.click(head)
    expect(head.getAttribute('aria-expanded')).toBe('false')
    expect(head.textContent).toContain('2·1') // 合拢仍可见（6.3）
    expect(groupBox.querySelector('.ssh-srv-list')).toBeNull() // 行卸载（6.1）
    await waitFor(() => expect(api.setAppSettings).toHaveBeenCalledWith({ sshGroupCollapsed: { prod: true } }))
    fireEvent.click(head)
    expect(head.getAttribute('aria-expanded')).toBe('true')
    expect(groupBox.querySelector('.ssh-srv-list')).not.toBeNull()
    await waitFor(() => expect(api.setAppSettings).toHaveBeenCalledWith({ sshGroupCollapsed: { prod: false } }))
  })

  it('未分组节恒排最后且同样可折叠（6.4）', async () => {
    const api = installCwbMock({ connections: [c3, c1] })
    render(<App />)
    await act(async () => {})
    act(() => {
      useAppStore.setState({ sshActive: true })
    })
    const heads = await screen.findAllByTestId(/^ssh-group-/)
    expect(heads.map((h) => h.getAttribute('data-testid'))).toEqual(['ssh-group-prod', 'ssh-group-default'])
    const def = heads[1] as HTMLElement
    const defBox = def.closest('.ssh-srv-group') as HTMLElement
    expect(defBox.querySelector('.ssh-srv-list')).not.toBeNull()
    fireEvent.click(def)
    expect(def.getAttribute('aria-expanded')).toBe('false')
    expect(defBox.querySelector('.ssh-srv-list')).toBeNull()
    await waitFor(() => expect(api.setAppSettings).toHaveBeenCalledWith({ sshGroupCollapsed: { '': true } }))
  })

  it('SSH 视图可见返回途径（2026-12-01 所有者验收 + ui-ux 裁决入胶囊区）：「返回项目」只换前台、不断 shell、保留控制台 tab；侧栏保持纯服务器列表', async () => {
    installCwbMock({ connections: [c1] })
    render(<App />)
    await act(async () => {})
    act(() => {
      useAppStore.setState({ sshActive: true, sshConsoleCid: 'c1', sshOpenCids: ['c1'] })
    })
    const back = await screen.findByTestId('tab-projects')
    expect(back.textContent).toContain('返回项目')
    // 4.3 侧栏纯度：返回入口不在 SSH 侧栏头部
    expect(screen.queryByTestId('ssh-back-to-projects')).toBeNull()
    fireEvent.click(back)
    const s = useAppStore.getState()
    expect(s.sshActive).toBe(false)
    expect(s.sshOpenCids).toEqual(['c1']) // 控制台保留、shell 不断
    expect(s.sshConsoleCid).toBe('c1')
    // 回开发视图后胶囊不再渲染返回入口（无冗余）
    expect(screen.queryByTestId('tab-projects')).toBeNull()
  })
})
