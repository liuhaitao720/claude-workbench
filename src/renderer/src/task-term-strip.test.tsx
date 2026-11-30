// 第 2 步 W4：模型切换与上下文容量（确认单 4.1–4.4；design-r1 W4）
import './test-setup'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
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

describe('第 2 步 W4 模型与上下文容量（确认单 4.1–4.4）', () => {
  it('本机任务前台：上下文条显 cwd + 占用「—」；快照回写后百分比+token 文字常驻（4.3）', async () => {
    installCwbMock({ projects: [pLocal], tasks: [makeTask({ id: 't1', projectId: 'pl', name: '一', status: 'running' })] })
    render(<App />)
    act(() => {
      useAppStore.setState({ activeTaskId: 't1', openTaskIds: ['t1'] })
    })
    const bar = await screen.findByTestId('task-ctxbar')
    expect(bar.textContent).toContain('D:\\proj-1')
    expect(screen.getByTestId('usage-text').textContent).toBe('—')
    act(() => {
      useAppStore.setState({ usageByTask: { t1: { tokens: 124_000, model: 'claude-sonnet' } } })
    })
    expect(screen.getByTestId('usage-text').textContent).toContain('62%')
    expect(screen.getByTestId('usage-text').textContent).toContain('124k/200k')
  })

  it('模型切换主路线：浮层点选注入 /model（4.1）', async () => {
    const api = installCwbMock({ projects: [pLocal], tasks: [makeTask({ id: 't1', projectId: 'pl', name: '一', status: 'running' })] })
    render(<App />)
    act(() => {
      useAppStore.setState({ activeTaskId: 't1', openTaskIds: ['t1'] })
    })
    fireEvent.click(await screen.findByTestId('model-btn'))
    fireEvent.click(screen.getByRole('menuitem', { name: 'Sonnet' }))
    expect(api.ptyWrite).toHaveBeenCalledWith('t1', '/model sonnet\r')
  })

  it('模型切换兜底路线：行内 ⟳ = 元数据改模型 + 停止 + resume 重启（4.1）', async () => {
    const api = installCwbMock({ projects: [pLocal], tasks: [makeTask({ id: 't1', projectId: 'pl', name: '一', status: 'running' })] })
    render(<App />)
    act(() => {
      useAppStore.setState({ activeTaskId: 't1', openTaskIds: ['t1'] })
    })
    fireEvent.click(await screen.findByTestId('model-btn'))
    fireEvent.click(screen.getAllByLabelText('以重启会话切换（--resume）')[0] as HTMLElement)
    await waitFor(() => expect(api.setTaskProvider).toHaveBeenCalledWith('t1', { model: 'opus' }))
  })

  it('远程任务：占用显「—」且不轮询（4.2 随第 3 步发版上车）', async () => {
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
})
