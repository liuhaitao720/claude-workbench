// R1 冷回放防护：陈旧会话恢复前的三选一确认
import './test-setup'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { installCwbMock, makeProject, makeTask } from './test-helpers'
import { useAppStore } from './store'
import { App } from './App'

const project = makeProject({ id: 'pl', name: '本地', dir: 'D:\\proj-1' })
const task = makeTask({ id: 't1', projectId: 'pl', name: '一', status: 'stopped' })

afterEach(() => {
  cleanup()
  useAppStore.setState({ tasks: [], activeTaskId: null, openTaskIds: [], coldResume: null })
})

function mount(api: ReturnType<typeof installCwbMock>): void {
  render(<App />)
  act(() => useAppStore.setState({ activeTaskId: 't1', openTaskIds: ['t1'] }))
  void api
}

describe('R1 冷回放防护', () => {
  it('陈旧会话：点恢复先弹确认，不直接 resume', async () => {
    const api = installCwbMock({ projects: [project], tasks: [task] })
    vi.mocked(api.resumeRiskCheck).mockResolvedValue({ stale: true, tokens: 820_000, idleMs: 8 * 60 * 60_000 })
    mount(api)
    // 恢复入口（侧栏菜单/单击）最终都汇入 resumeTaskFlow
    await useAppStore.getState().resumeTaskFlow('t1')

    await waitFor(() => expect(screen.getByTestId('cold-resume-dialog')).toBeDefined())
    expect(api.resumeTask).not.toHaveBeenCalled()
    expect(screen.getByTestId('cold-resume-dialog').textContent).toContain('820k')
  })

  it('「仍要恢复」：带 cold=true 恢复并登记宽限；「先交接」：不恢复旧任务', async () => {
    const api = installCwbMock({ projects: [project], tasks: [task] })
    vi.mocked(api.resumeRiskCheck).mockResolvedValue({ stale: true, tokens: 150_000, idleMs: 10 * 60_000 })
    mount(api)
    act(() => {
      useAppStore.setState({ coldResume: { taskId: 't1', stale: true, tokens: 150_000, idleMs: 600_000 } })
    })
    fireEvent.click(screen.getByTestId('cold-resume-anyway'))
    await waitFor(() => expect(api.resumeTask).toHaveBeenCalledWith('t1', true))
    expect(screen.queryByTestId('cold-resume-dialog')).toBeNull()

    act(() => {
      useAppStore.setState({ coldResume: { taskId: 't1', stale: true, tokens: 150_000, idleMs: 600_000 } })
    })
    fireEvent.click(screen.getByTestId('cold-handoff'))
    await waitFor(() => expect(api.handoffCreate).toHaveBeenCalledWith('t1'))
    expect(api.resumeTask).toHaveBeenCalledTimes(1)
  })

  it('非陈旧会话：恢复不被拦截', async () => {
    const api = installCwbMock({ projects: [project], tasks: [task] })
    vi.mocked(api.resumeRiskCheck).mockResolvedValue({ stale: false, tokens: 10_000, idleMs: 60_000 })
    await useAppStore.getState().resumeTaskFlow('t1')
    expect(api.resumeTask).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId('cold-resume-dialog')).toBeNull()
  })
})
