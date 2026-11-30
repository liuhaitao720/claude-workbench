// 第 2 步 W1/W2 本机终端与纯 SSH 无副作用（确认单 2.1–2.6 / 6.5；design-r1 W1/W2）
import './test-setup'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TermLocalExitEvent } from '../../shared/types'
import { installCwbMock, makeConnection, makeProject, makeTask } from './test-helpers'
import { useAppStore } from './store'
import { App } from './App'

const pLocal = makeProject({ id: 'pl', name: '本地', dir: 'D:\\proj-1' })
const pRemote = makeProject({ id: 'pr', name: '远程', dir: '/home/dev/app', connectionId: 'c1' })
const conn1 = makeConnection({ id: 'c1', name: 'VM-Dev' })
const tLocal = makeTask({ id: 't1', projectId: 'pl', name: '一', status: 'running' })
const tRemote = makeTask({ id: 'tr', projectId: 'pr', name: '远程活', status: 'running', cwd: '/home/dev/app/x' })

afterEach(() => {
  cleanup()
  // store 为模块单例：用例间复位终端/SSH/前台切片，防串台
  useAppStore.setState({
    termLocals: [],
    activeTermLocalId: null,
    sshActive: false,
    sshConsoleCid: null,
    sshOpenCids: [],
    sshFollowDir: null,
    sshSessionDead: false,
    sshDeadCids: [],
    gitPanel: null,
    gitActive: false,
    reviewActive: false,
    activeTaskId: null
  })
})

async function openLocalViaCapsule(api: ReturnType<typeof installCwbMock>): Promise<void> {
  render(<App />)
  await act(async () => {})
  act(() => {
    useAppStore.setState({ activeTaskId: 't1', openTaskIds: ['t1'] })
  })
  fireEvent.click(screen.getByTestId('tab-term'))
  await waitFor(() => expect(api.termLocalOpen).toHaveBeenCalledWith('D:\\proj-1'))
}

describe('第 2 步 W1 本机终端（确认单 2.1–2.6）', () => {
  it('胶囊本机打开：termLocalOpen(项目目录) + 记录 + 前台 + 两级名 tab；再点单实例不重开（2.3）', async () => {
    const api = installCwbMock({ projects: [pLocal], tasks: [tLocal] })
    await openLocalViaCapsule(api)
    expect(useAppStore.getState().activeTermLocalId).toBe('tl-mock')
    const tab = screen.getByTestId('term-tab')
    expect(tab.textContent).toContain('本地')
    expect(tab.textContent).toContain('终端')
    fireEvent.click(screen.getByTestId('tab-term'))
    expect(vi.mocked(api.termLocalOpen).mock.calls).toHaveLength(1)
  })

  it('关闭确认（2.6）：running 关闭先弹窗；取消不关；确认杀进程并移除记录', async () => {
    const api = installCwbMock({ projects: [pLocal], tasks: [tLocal] })
    await openLocalViaCapsule(api)
    fireEvent.click(within(screen.getByTestId('term-tab')).getByRole('button', { name: '关闭 tab' }))
    const dlg = await screen.findByRole('dialog', { name: '关闭终端？' })
    fireEvent.click(within(dlg).getByRole('button', { name: '取消' }))
    expect(useAppStore.getState().termLocals).toHaveLength(1)
    fireEvent.click(within(screen.getByTestId('term-tab')).getByRole('button', { name: '关闭 tab' }))
    const dlg2 = await screen.findByRole('dialog', { name: '关闭终端？' })
    fireEvent.click(within(dlg2).getByRole('button', { name: '关闭并终止进程' }))
    await waitFor(() => expect(useAppStore.getState().termLocals).toHaveLength(0))
    expect(api.termLocalClose).toHaveBeenCalledWith('tl-mock')
  })

  it('退出态（3.2）：exit 事件留 tab 显示「已退出·Enter 重开」；Enter 重开再 spawn', async () => {
    const api = installCwbMock({ projects: [pLocal], tasks: [tLocal] })
    await openLocalViaCapsule(api)
    const emitExit = vi.mocked(api.onTermLocalExit).mock.calls[0]?.[0]
    expect(emitExit).toBeDefined()
    act(() => emitExit!({ id: 'tl-mock', exitCode: 0 } satisfies TermLocalExitEvent))
    const overlay = await screen.findByRole('status')
    expect(overlay.textContent).toContain('已退出 (0)')
    fireEvent.keyDown(overlay, { key: 'Enter' })
    await waitFor(() => expect(vi.mocked(api.termLocalOpen).mock.calls).toHaveLength(2))
  })
})

describe('第 2 步 W2 纯 SSH 无副作用与上下文终端（确认单 6.5 / 2.5）', () => {
  it('竖条=纯 SSH：远程任务在前台点竖条也不带 cd 注入（sshFollowDir 恒 null）', async () => {
    const api = installCwbMock({ projects: [pRemote], tasks: [tRemote], connections: [conn1] })
    render(<App />)
    await act(async () => {})
    fireEvent.click(screen.getByTestId('btn-ssh-rail'))
    await waitFor(() => expect(api.openSshShell).toHaveBeenCalledWith('c1'))
    expect(useAppStore.getState().sshFollowDir).toBeNull()
  })

  it('胶囊远程前台任务=上下文 SSH 终端：保留 cd 注入（sshFollowDir=任务目录 explicit）', async () => {
    const api = installCwbMock({ projects: [pRemote], tasks: [tRemote], connections: [conn1] })
    render(<App />)
    await act(async () => {})
    act(() => {
      useAppStore.setState({ activeTaskId: 'tr', openTaskIds: ['tr'] })
    })
    fireEvent.click(screen.getByTestId('tab-term'))
    await waitFor(() => expect(api.openSshShell).toHaveBeenCalledWith('c1'))
    // 定向 cd 的跟随目录在就绪门揭幕时落地（提示符拍到达）——就绪门订阅晚于首拍，轮询内补发
    const emit = vi.mocked(api.onSshData).mock.calls[0]?.[0]
    expect(emit).toBeDefined()
    await waitFor(() => {
      act(() => emit!({ connectionId: 'c1', data: '\r\ndev@vm:~$ ' }))
      expect(useAppStore.getState().sshFollowDir).toMatchObject({
        connectionId: 'c1',
        path: '/home/dev/app/x',
        source: 'explicit'
      })
    })
  })

  it('胶囊 SSH 前台=当前连接纯 SSH（2.5）：再点不注入目录', async () => {
    const api = installCwbMock({ projects: [pRemote], tasks: [tRemote], connections: [conn1] })
    render(<App />)
    await act(async () => {})
    fireEvent.click(screen.getByTestId('btn-ssh-rail'))
    await waitFor(() => expect(useAppStore.getState().sshActive).toBe(true))
    fireEvent.click(screen.getByTestId('tab-term'))
    await act(async () => {})
    expect(useAppStore.getState().sshFollowDir).toBeNull()
    expect(api.openSshShell).toHaveBeenCalledWith('c1')
  })
})
