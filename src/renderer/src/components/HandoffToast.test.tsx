// T1 上下文交接提示：状态文案 + 三个动作 + 单一主操作
import './../test-setup'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { installCwbMock } from '../test-helpers'
import { useAppStore } from '../store'
import { HandoffToast } from './HandoffToast'

afterEach(() => {
  cleanup()
  useAppStore.setState({
    handoffSuggest: null,
    tasks: [],
    projects: [],
    openTaskIds: [],
    activeTaskId: null
  })
})

const hint = {
  taskId: 't1',
  tokens: 90_000,
  baseline: 1_000,
  ratio: 90,
  reason: 'still-high' as const
}

describe('T1 HandoffToast', () => {
  it('显示倍率与基线（不只靠颜色），主操作+两个次级动作', () => {
    installCwbMock({ projects: [], tasks: [] })
    useAppStore.setState({ handoffSuggest: hint })
    render(<HandoffToast />)
    expect(screen.getByTestId('handoff-toast').getAttribute('role')).toBe('status')
    expect(screen.getByText('上下文仍然偏高')).toBeDefined()
    expect(screen.getByTestId('handoff-toast').textContent).toContain('90')
    const primary = screen.getByTestId('handoff-create')
    expect(primary.className).toContain('primary')
    expect(screen.getByTestId('handoff-snooze').className).not.toContain('primary')
    expect(screen.getByTestId('handoff-compact')).toBeDefined()
  })

  it('「切换并交接」调用 main 动作并清除提示', async () => {
    const api = installCwbMock({ projects: [], tasks: [] })
    useAppStore.setState({ handoffSuggest: hint })
    render(<HandoffToast />)
    fireEvent.click(screen.getByTestId('handoff-create'))
    await act(async () => {
      await Promise.resolve()
    })
    expect(api.handoffCreate).toHaveBeenCalledWith('t1')
    expect(useAppStore.getState().handoffSuggest).toBeNull()
  })

  it('「稍后」走 snooze 并清除提示', async () => {
    const api = installCwbMock({ projects: [], tasks: [] })
    useAppStore.setState({ handoffSuggest: hint })
    render(<HandoffToast />)
    fireEvent.click(screen.getByTestId('handoff-snooze'))
    await act(async () => {
      await Promise.resolve()
    })
    expect(api.handoffSnooze).toHaveBeenCalledWith('t1')
    expect(useAppStore.getState().handoffSuggest).toBeNull()
  })

  it('「仅压缩」走 compactNow 并清除提示', async () => {
    const api = installCwbMock({ projects: [], tasks: [] })
    useAppStore.setState({ handoffSuggest: hint })
    render(<HandoffToast />)
    fireEvent.click(screen.getByTestId('handoff-compact'))
    await act(async () => {
      await Promise.resolve()
    })
    expect(api.handoffCompactNow).toHaveBeenCalledWith('t1')
    expect(useAppStore.getState().handoffSuggest).toBeNull()
  })

  it('频繁压缩原因显示专属文案，不展示倍率数值', () => {
    installCwbMock({ projects: [], tasks: [] })
    useAppStore.setState({ handoffSuggest: { ...hint, reason: 'frequent-compaction' } })
    render(<HandoffToast />)
    expect(screen.getByTestId('handoff-toast').textContent).toContain('压缩过于频繁')
    expect(screen.getByTestId('handoff-toast').textContent).not.toContain('基线')
  })
})
