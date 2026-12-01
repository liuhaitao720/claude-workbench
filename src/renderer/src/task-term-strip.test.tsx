// 第 2 步 W4：模型切换与上下文容量（确认单 4.1–4.4；design-r1 W4）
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

  it('模型切换主路线：浮层点选注入 /model（4.1）；档位行带模型名（2026-12-01 指令）', async () => {
    const api = installCwbMock({ projects: [pLocal], tasks: [makeTask({ id: 't1', projectId: 'pl', name: '一', status: 'running' })] })
    render(<App />)
    act(() => {
      useAppStore.setState({ activeTaskId: 't1', openTaskIds: ['t1'] })
    })
    fireEvent.click(await screen.findByTestId('model-btn'))
    // 档位行带具体模型名（无 provider 时内置表）
    expect(screen.getByTestId('model-slot-sonnet').textContent).toContain('claude-sonnet-5-5')
    fireEvent.click(screen.getByRole('menuitem', { name: /Sonnet/ }))
    expect(api.ptyWrite).toHaveBeenCalledWith('t1', '/model claude-sonnet-5-5\r')
  })

  it('探测下拉取代自由输入（2026-12-01 指令）：provider 档位映射优先；下拉选中注入/重启', async () => {
    const api = installCwbMock({ projects: [pLocal], tasks: [makeTask({ id: 't1', projectId: 'pl', name: '一', status: 'running' })] })
    vi.mocked(api.modelsDetectGet).mockResolvedValue({
      models: ['my-model-1', 'my-model-2'],
      slots: { opus: 'claude-opus-custom' }
    })
    render(<App />)
    act(() => {
      useAppStore.setState({ activeTaskId: 't1', openTaskIds: ['t1'] })
    })
    fireEvent.click(await screen.findByTestId('model-btn'))
    // provider slotModels 优先于内置表（探测异步到达，waitFor）
    await waitFor(() => expect(screen.getByTestId('model-slot-opus').textContent).toContain('claude-opus-custom'))
    const select = await screen.findByTestId('model-select')
    expect(select.querySelectorAll('option')).toHaveLength(2)
    fireEvent.change(select, { target: { value: 'my-model-2' } })
    fireEvent.click(within(screen.getByTestId('model-detect')).getByRole('button', { name: '模型' }))
    expect(api.ptyWrite).toHaveBeenCalledWith('t1', '/model my-model-2\r')
  })

  it('模型切换兜底路线：行内 ⟳ = 元数据改模型 + 停止 + resume 重启（4.1）', async () => {
    const api = installCwbMock({ projects: [pLocal], tasks: [makeTask({ id: 't1', projectId: 'pl', name: '一', status: 'running' })] })
    render(<App />)
    act(() => {
      useAppStore.setState({ activeTaskId: 't1', openTaskIds: ['t1'] })
    })
    fireEvent.click(await screen.findByTestId('model-btn'))
    fireEvent.click(screen.getAllByLabelText('以重启会话切换（--resume）')[0] as HTMLElement)
    await waitFor(() => expect(api.setTaskProvider).toHaveBeenCalledWith('t1', { model: 'claude-opus-5-5' }))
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

  it('固定模型优先于 slotModels（v1.4 语义，2026-12-01 验收修正）：四档全显 pinned 名', async () => {
    const api = installCwbMock({ projects: [pLocal], tasks: [makeTask({ id: 't1', projectId: 'pl', name: '一', status: 'running' })] })
    vi.mocked(api.modelsDetectGet).mockResolvedValue({
      models: ['pinned-x'],
      slots: { opus: 'pinned-x', sonnet: 'pinned-x', haiku: 'pinned-x', fable: 'pinned-x' }
    })
    render(<App />)
    act(() => {
      useAppStore.setState({ activeTaskId: 't1', openTaskIds: ['t1'] })
    })
    fireEvent.click(await screen.findByTestId('model-btn'))
    for (const slot of ['opus', 'sonnet', 'haiku', 'fable']) {
      await waitFor(() => expect(screen.getByTestId(`model-slot-${slot}`).textContent).toContain('pinned-x'))
    }
  })

  it('provider 生效且无档位映射：行=provider 模型名而非 CLI 默认档位（2026-12-01 验收）', async () => {
    const api = installCwbMock({ projects: [pLocal], tasks: [makeTask({ id: 't1', projectId: 'pl', name: '一', status: 'running' })] })
    vi.mocked(api.modelsDetectGet).mockResolvedValue({
      models: ['gateway-model-a', 'gateway-model-b'],
      slots: {},
      hasProvider: true,
      providerName: '网关'
    })
    render(<App />)
    act(() => {
      useAppStore.setState({ activeTaskId: 't1', openTaskIds: ['t1'] })
    })
    fireEvent.click(await screen.findByTestId('model-btn'))
    const rows = await screen.findByTestId('model-provider-rows')
    expect(rows.textContent).toContain('gateway-model-a')
    expect(rows.textContent).toContain('gateway-model-b')
    expect(rows.textContent).toContain('网关')
    expect(screen.queryByTestId('model-slot-opus')).toBeNull() // 不再显示 CLI 默认档位
    fireEvent.click(screen.getByRole('menuitem', { name: 'gateway-model-a' }))
    expect(api.ptyWrite).toHaveBeenCalledWith('t1', '/model gateway-model-a\r')
  })
})
