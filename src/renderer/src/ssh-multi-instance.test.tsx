// 第 2 步 W6：同连接多实例 SSH 终端（2026-12-01 所有者指令：tab 栏复制连接开新台）
import './test-setup'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { installCwbMock, makeConnection } from './test-helpers'
import { useAppStore } from './store'
import { App } from './App'

const conn1 = makeConnection({ id: 'c1', name: 'VM-Dev' })

afterEach(cleanup)

describe('第 2 步 W6 同连接多实例（2026-12-01 所有者指令）', () => {
  it('复制连接开新实例：sid=c1#2 独立 tab 两级名；首实例不受影响', async () => {
    const api = installCwbMock({ connections: [conn1] })
    vi.mocked(api.openSshShell)
      .mockResolvedValueOnce({ ok: true, sid: 'c1' })
      .mockResolvedValueOnce({ ok: true, sid: 'c1#2' })
    render(<App />)
    await act(async () => {})
    await act(async () => {
      await useAppStore.getState().openSshConsole('c1')
    })
    expect(useAppStore.getState().sshOpenCids).toEqual(['c1'])
    // tab 右键 → 复制连接开新终端
    const tab = screen.getByTestId('ssh-tab')
    fireEvent.contextMenu(tab)
    fireEvent.click(await screen.findByText('复制连接开新终端'))
    await waitFor(() => expect(useAppStore.getState().sshOpenCids).toEqual(['c1', 'c1#2']))
    expect(useAppStore.getState().sshConsoleCid).toBe('c1#2')
    expect(api.openSshShell).toHaveBeenNthCalledWith(2, 'c1')
    // 第二实例 tab 两级名：连接名 › 终端 2
    const dup = screen
      .getAllByRole('tab')
      .find((t) => t.getAttribute('data-connection-id') === 'c1#2')
    expect(dup?.textContent).toContain('VM-Dev')
    expect(dup?.textContent).toContain('终端 2')
  })

  it('关重复实例只断该实例 shell：首实例 tab 与状态保留', async () => {
    const api = installCwbMock({ connections: [conn1] })
    vi.mocked(api.openSshShell)
      .mockResolvedValueOnce({ ok: true, sid: 'c1' })
      .mockResolvedValueOnce({ ok: true, sid: 'c1#2' })
    render(<App />)
    await act(async () => {})
    await act(async () => {
      await useAppStore.getState().openSshConsole('c1')
    })
    await act(async () => {
      await useAppStore.getState().duplicateSshConsole('c1')
    })
    expect(useAppStore.getState().sshOpenCids).toEqual(['c1', 'c1#2'])
    const dup = screen
      .getAllByRole('tab')
      .find((t) => t.getAttribute('data-connection-id') === 'c1#2')
    expect(dup).toBeDefined()
    fireEvent.click(within(dup as HTMLElement).getByText('×'))
    await waitFor(() => expect(useAppStore.getState().sshOpenCids).toEqual(['c1']))
    expect(api.closeSshShell).toHaveBeenCalledWith('c1#2')
    expect(useAppStore.getState().sshConsoleCid).toBe('c1') // 关的是当前台→切回剩余台
  })
})
