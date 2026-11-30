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
})
