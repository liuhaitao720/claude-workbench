// 第 2 步 W4+ 任务终端上下文条（确认单 4.1–4.4；v2.11 简化：当前模型显示 + 「切换」按钮 + 探测模型直选）
import './test-setup'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { installCwbMock, makeConnection, makeProject, makeTask } from './test-helpers'
import { useAppStore } from './store'
import { App } from './App'

const pLocal = makeProject({ id: 'pl', name: '本地', dir: 'D:\\proj-1' })
const pRemote = makeProject({ id: 'pr', name: '远程', dir: '/home/dev/app', connectionId: 'c1' })
const conn1 = makeConnection({ id: 'c1', name: 'VM-Dev' })

afterEach(() => {
  cleanup()
  useAppStore.setState({
    usageByTask: {},
    activeTaskId: null,
    openTaskIds: [],
    tasks: [],
    termLocals: [],
    activeTermLocalId: null,
    sshActive: false,
    sshConsoleCid: null,
    gitActive: false,
    gitPanel: null,
    reviewActive: false
  })
})

function mountLocalTask(): ReturnType<typeof installCwbMock> {
  const api = installCwbMock({ projects: [pLocal], tasks: [makeTask({ id: 't1', projectId: 'pl', name: '一', status: 'running' })] })
  render(<App />)
  act(() => {
    useAppStore.setState({ activeTaskId: 't1', openTaskIds: ['t1'] })
  })
  return api
}

describe('第 2 步 W4+ 任务终端上下文条（确认单 4.1–4.4；v2.11 简化）', () => {
  it('上下文条：cwd + 当前使用的模型（初始「—」，快照回写后显实测模型）+ 占用百分比与 token 文字', async () => {
    mountLocalTask()
    const bar = await screen.findByTestId('task-ctxbar')
    expect(bar.textContent).toContain('D:\\proj-1')
    expect(screen.getByTestId('current-model').textContent).toBe('—')
    expect(screen.getByTestId('usage-text').textContent).toBe('—')
    act(() => {
      useAppStore.setState({ usageByTask: { t1: { tokens: 124_000, model: 'claude-sonnet' } } })
    })
    expect(screen.getByTestId('current-model').textContent).toBe('claude-sonnet')
    expect(screen.getByTestId('usage-text').textContent).toContain('62%')
    expect(screen.getByTestId('usage-text').textContent).toContain('124k/200k')
  })

  it('当前模型缺实测时回退任务固定模型', async () => {
    installCwbMock({
      projects: [pLocal],
      tasks: [makeTask({ id: 't1', projectId: 'pl', name: '一', status: 'running', model: 'pinned-model' })]
    })
    render(<App />)
    act(() => {
      useAppStore.setState({ activeTaskId: 't1', openTaskIds: ['t1'] })
    })
    await screen.findByTestId('task-ctxbar')
    expect(screen.getByTestId('current-model').textContent).toBe('pinned-model')
  })

  it('「切换」按钮 + 探测模型直选：行名=模型名，点击注入 /model；⟳=重启路线；档位别名行不出现', async () => {
    const api = mountLocalTask()
    vi.mocked(api.modelsDetectGet).mockResolvedValue({
      models: ['gateway-model-a', 'gateway-model-b'],
      slots: {},
      hasProvider: true,
      providerName: '网关',
      remote: false
    })
    const btn = await screen.findByTestId('model-btn')
    expect(btn.textContent).toContain('切换')
    fireEvent.click(btn)
    const rows = await screen.findByTestId('model-provider-rows')
    expect(rows.textContent).toContain('gateway-model-a')
    expect(rows.textContent).toContain('gateway-model-b')
    expect(rows.textContent).toContain('网关')
    expect(screen.queryByTestId('model-slot-opus')).toBeNull()
    fireEvent.click(within(rows).getByRole('menuitem', { name: 'gateway-model-a' }))
    expect(api.ptyWrite).toHaveBeenCalledWith('t1', '/model gateway-model-a\r')
    // 重启路线
    fireEvent.click(screen.getByTestId('model-btn'))
    const rows2 = await screen.findByTestId('model-provider-rows')
    fireEvent.click(within(rows2).getAllByLabelText('以重启会话切换（--resume）')[1] as HTMLElement)
    await waitFor(() => expect(api.setTaskProvider).toHaveBeenCalledWith('t1', { model: 'gateway-model-b' }))
  })

  it('无探测结果：浮层给设置中心探测引导', async () => {
    mountLocalTask()
    fireEvent.click(await screen.findByTestId('model-btn'))
    const rows = await screen.findByTestId('model-provider-rows')
    expect(rows.textContent).toContain('无探测结果')
  })

  it('远程任务：占用显「—」且不轮询（4.2 随第 3 步发版）', async () => {
    const api = installCwbMock({
      projects: [pRemote],
      tasks: [makeTask({ id: 'tr', projectId: 'pr', name: '远', status: 'running' })],
      connections: [conn1]
    })
    render(<App />)
    act(() => {
      useAppStore.setState({ activeTaskId: 'tr', openTaskIds: ['tr'] })
    })
    await screen.findByTestId('task-ctxbar')
    expect(screen.getByTestId('usage-text').textContent).toBe('—')
    expect(api.taskUsageGet).not.toHaveBeenCalled()
  })

describe('交付清单浮层（2026-12-01 所有者指令：本机打开/目录；远程定位/下载/复制）', () => {
  it('本机：行=交付物+动作；打开/目录走 openLocalPath；底部打开项目目录', async () => {
    const api = mountLocalTask()
    vi.mocked(api.deliverablesGet).mockResolvedValue({
      files: [{ path: '/proj-x/dist/app.zip', label: 'zip' }],
      remote: false
    })
    fireEvent.click(await screen.findByTestId('files-btn'))
    await waitFor(() => expect(screen.getByTestId('deliverable-row').textContent).toContain('app.zip'))
    fireEvent.click(screen.getByRole('button', { name: '打开' }))
    expect(api.openLocalPath).toHaveBeenCalledWith('/proj-x/dist/app.zip')
    fireEvent.click(screen.getByRole('button', { name: '目录' }))
    expect(api.openLocalPath).toHaveBeenCalledWith('/proj-x/dist')
    fireEvent.click(screen.getByRole('button', { name: '打开项目目录' }))
    expect(api.openLocalPath).toHaveBeenCalledWith('D:\\proj-1')
  })

  it('远程：定位=定向开台到目录；下载=downloadRemoteFile；复制=剪贴板桥', async () => {
    const api = installCwbMock({
      projects: [pRemote],
      tasks: [makeTask({ id: 'tr', projectId: 'pr', name: '远', status: 'running' })],
      connections: [conn1]
    })
    vi.mocked(api.deliverablesGet).mockResolvedValue({
      files: [{ path: '/home/dev/app/release/a.zip' }],
      remote: true
    })
    render(<App />)
    act(() => {
      useAppStore.setState({ activeTaskId: 'tr', openTaskIds: ['tr'] })
    })
    fireEvent.click(await screen.findByTestId('files-btn'))
    await waitFor(() => expect(screen.getByTestId('deliverable-row')).toBeDefined())
    // 先验下载/复制（定位会切 SSH 前台，任务浮层随之卸载——最后验）
    fireEvent.click(screen.getByRole('button', { name: '下载' }))
    expect(api.downloadRemoteFile).toHaveBeenCalledWith('c1', '/home/dev/app/release/a.zip', 'a.zip')
    fireEvent.click(screen.getByRole('button', { name: '复制路径' }))
    expect(api.clipboardWriteText).toHaveBeenCalledWith('/home/dev/app/release/a.zip')
    fireEvent.click(screen.getByRole('button', { name: '定位' }))
    expect(useAppStore.getState().sshFollowDir).toMatchObject({
      connectionId: 'c1',
      path: '/home/dev/app/release'
    })
  })

  it('空清单：显示约定引导', async () => {
    const api = mountLocalTask()
    vi.mocked(api.deliverablesGet).mockResolvedValue({ files: [], remote: false })
    fireEvent.click(await screen.findByTestId('files-btn'))
    await waitFor(() => expect(screen.getByText(/deliverables\.json/)).toBeDefined())
  })
})

})
