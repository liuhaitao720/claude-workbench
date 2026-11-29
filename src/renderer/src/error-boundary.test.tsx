import './test-setup'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { SurfaceBoundary } from './components/ErrorBoundary'

/**
 * v2.3.0 错误边界（确认单 5.4）：此前 renderer 没有任何边界，任一子组件抛错整棵树被卸载。
 * 「重试」/「重新加载」= React 级重挂载，不做整页 reload。
 * 断言用原生匹配器（本仓库不引 jest-dom）。
 */

let shouldThrow = false

function Bomb({ label }: { label: string }): React.JSX.Element {
  if (shouldThrow) throw new Error('boom in panel')
  return <div data-testid={label}>{label}</div>
}

function byId(id: string): HTMLElement | null {
  return document.querySelector(`[data-testid="${id}"]`)
}

function expectPresent(id: string): void {
  expect(byId(id)).not.toBeNull()
}

function expectAbsent(id: string): void {
  expect(byId(id)).toBeNull()
}

describe('SurfaceBoundary', () => {
  beforeEach(() => {
    shouldThrow = false
    // React 会把被捕获的错误打到 console.error——测试里静音，避免淹没输出
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('子组件抛错 → 本面降级显示「此面板出错」+「重试」；兄弟面不受影响', () => {
    shouldThrow = true
    render(
      <>
        <SurfaceBoundary>
          <Bomb label="inside" />
        </SurfaceBoundary>
        <div data-testid="sibling">ok</div>
      </>
    )
    expectPresent('surface-boundary')
    expect(screen.getByText('此面板出错')).toBeTruthy()
    expect(byId('boundary-retry')?.textContent).toBe('重试')
    expect(screen.getByText('boom in panel')).toBeTruthy()
    expectPresent('sibling')
    expectAbsent('inside')
  })

  it('点「重试」后子树重新渲染：故障消失则恢复内容，仍故障则继续降级', () => {
    shouldThrow = true
    render(
      <SurfaceBoundary>
        <Bomb label="inside" />
      </SurfaceBoundary>
    )
    fireEvent.click(byId('boundary-retry') as HTMLButtonElement)
    expectPresent('surface-boundary')
    shouldThrow = false
    fireEvent.click(byId('boundary-retry') as HTMLButtonElement)
    expectPresent('inside')
    expectAbsent('surface-boundary')
  })

  it('终端区变体：「界面出错」+「重新加载」', () => {
    shouldThrow = true
    render(
      <SurfaceBoundary variant="terminal">
        <Bomb label="inside" />
      </SurfaceBoundary>
    )
    expectPresent('surface-boundary-terminal')
    expect(screen.getByText('界面出错')).toBeTruthy()
    expect(byId('boundary-retry')?.textContent).toBe('重新加载')
  })

  it('resetKey 变化时清除错误态（活动任务切换后旧错误不再压住新任务）', () => {
    shouldThrow = true
    const { rerender } = render(
      <SurfaceBoundary resetKey="task-a">
        <Bomb label="inside" />
      </SurfaceBoundary>
    )
    expectPresent('surface-boundary')
    shouldThrow = false
    rerender(
      <SurfaceBoundary resetKey="task-b">
        <Bomb label="inside" />
      </SurfaceBoundary>
    )
    expectPresent('inside')
  })

  it('无错误时原样渲染子树', () => {
    render(
      <SurfaceBoundary>
        <Bomb label="inside" />
      </SurfaceBoundary>
    )
    expectPresent('inside')
    expectAbsent('surface-boundary')
  })

  it('传 dismiss：降级面多一个「关闭」入口（浮层崩了才能把开合状态复位）；不传则没有', () => {
    shouldThrow = true
    const dismiss = vi.fn()
    const { rerender } = render(
      <SurfaceBoundary dismiss={dismiss}>
        <Bomb label="inside" />
      </SurfaceBoundary>
    )
    const closeBtn = byId('boundary-dismiss')
    expect(closeBtn).not.toBeNull()
    expect(closeBtn?.textContent).toBe('关闭')
    fireEvent.click(closeBtn as HTMLButtonElement)
    expect(dismiss).toHaveBeenCalledTimes(1)
    expect(byId('boundary-retry')).not.toBeNull() // 「重试」仍在
    rerender(
      <SurfaceBoundary>
        <Bomb label="inside" />
      </SurfaceBoundary>
    )
    expectAbsent('boundary-dismiss')
  })
})
