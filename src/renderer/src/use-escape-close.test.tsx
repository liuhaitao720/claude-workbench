import './test-setup'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render } from '@testing-library/react'
import {
  escapeStackSize,
  pushEscape,
  resetEscapeStackForTest,
  subscribeEscapeStack
} from './hooks/escape-stack'
import { useEscapeClose } from './hooks/useEscapeClose'

/**
 * v2.3.0 Esc 栈（确认单 2.12：Esc 只关最上层）。
 * 旧实现是每个 useEscapeClose 各挂一个 document 监听，多层同开会一起关。
 */

function Layer({
  name,
  onClose,
  label
}: {
  name: string
  onClose: () => void
  label?: string
}) {
  useEscapeClose(onClose)
  return <div data-testid={name}>{label ?? name}</div>
}

function pressEscape(init: KeyboardEventInit = {}): void {
  fireEvent.keyDown(document, { key: 'Escape', ...init })
}

/** 常驻挂载、按 active 决定是否入栈的调用形态（HostKeyConfirmDialog） */
function Gated({ active, onClose }: { active: boolean; onClose: () => void }) {
  useEscapeClose(onClose, active)
  return <div data-testid="gated" />
}

describe('useEscapeClose · Esc 栈', () => {
  beforeEach(() => resetEscapeStackForTest())
  afterEach(() => {
    cleanup()
    resetEscapeStackForTest()
    vi.restoreAllMocks()
  })

  it('单层：Esc 关闭；卸载后 Esc 不再触发', () => {
    const onClose = vi.fn()
    const { unmount } = render(<Layer name="a" onClose={onClose} />)
    pressEscape()
    expect(onClose).toHaveBeenCalledTimes(1)
    unmount()
    pressEscape()
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(escapeStackSize()).toBe(0)
  })

  it('两层同开：一次 Esc 只关最上层；再按一次才关下一层', () => {
    const closeBottom = vi.fn()
    const closeTop = vi.fn()
    const { rerender } = render(<Layer name="bottom" onClose={closeBottom} />)
    rerender(
      <>
        <Layer name="bottom" onClose={closeBottom} />
        <Layer name="top" onClose={closeTop} />
      </>
    )
    expect(escapeStackSize()).toBe(2)
    pressEscape()
    expect(closeTop).toHaveBeenCalledTimes(1)
    expect(closeBottom).not.toHaveBeenCalled()
    // 模拟顶层关闭后卸载
    rerender(<Layer name="bottom" onClose={closeBottom} />)
    pressEscape()
    expect(closeBottom).toHaveBeenCalledTimes(1)
  })

  it('下层重渲染（内联回调）不改栈序：仍是上层先关，且关闭的是最新回调', () => {
    const closeBottom = vi.fn()
    const latestTop = vi.fn()
    const staleTop = vi.fn()
    const { rerender } = render(
      <>
        <Layer name="bottom" onClose={() => closeBottom()} label="v1" />
        <Layer name="top" onClose={staleTop} />
      </>
    )
    // 下层重渲染（内联回调每次都是新函数）
    rerender(
      <>
        <Layer name="bottom" onClose={() => closeBottom()} label="v2" />
        <Layer name="top" onClose={latestTop} />
      </>
    )
    pressEscape()
    expect(latestTop).toHaveBeenCalledTimes(1)
    expect(staleTop).not.toHaveBeenCalled()
    expect(closeBottom).not.toHaveBeenCalled()
  })

  it('输入法组合期的 Esc 不当作关闭', () => {
    const onClose = vi.fn()
    render(<Layer name="a" onClose={onClose} />)
    pressEscape({ isComposing: true })
    pressEscape({ keyCode: 229 })
    expect(onClose).not.toHaveBeenCalled()
    pressEscape()
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('非 Esc 键不触发', () => {
    const onClose = vi.fn()
    render(<Layer name="a" onClose={onClose} />)
    fireEvent.keyDown(document, { key: 'Enter' })
    fireEvent.keyDown(document, { key: 'a' })
    expect(onClose).not.toHaveBeenCalled()
  })

  it('active=false 时不在栈里；active 翻转即入栈 / 出栈（常驻挂载的 HostKeyConfirmDialog 用）', () => {
    const onClose = vi.fn()
    const { rerender } = render(<Gated active={false} onClose={onClose} />)
    expect(escapeStackSize()).toBe(0)
    pressEscape()
    expect(onClose).not.toHaveBeenCalled()
    rerender(<Gated active onClose={onClose} />)
    expect(escapeStackSize()).toBe(1)
    pressEscape()
    expect(onClose).toHaveBeenCalledTimes(1)
    rerender(<Gated active={false} onClose={onClose} />)
    expect(escapeStackSize()).toBe(0)
  })
})

describe('escape-stack 模块 API（栈外监听 / store 消费）', () => {
  beforeEach(() => resetEscapeStackForTest())
  afterEach(() => resetEscapeStackForTest())

  it('栈空时 Esc 无动作、不抛错', () => {
    expect(() => pressEscape()).not.toThrow()
    expect(escapeStackSize()).toBe(0)
  })

  it('栈顶消费 Esc 时截断传播：document 与 window 上的其它监听一律收不到', () => {
    // 真实浏览器会在每个监听回调之间跑微任务（React 的同步刷新也在其中）：面板卸载出栈
    // 可能发生在两个监听之间，后到的「自己看栈深再让位」的监听看到的是空栈，会再关一层。
    // 所以不能靠别人让位——栈顶消费了就把事件截断在这里
    const onDocument = vi.fn()
    const onWindow = vi.fn()
    document.addEventListener('keydown', onDocument)
    window.addEventListener('keydown', onWindow)
    try {
      const top = vi.fn()
      const pop = pushEscape(top)
      pressEscape()
      expect(top).toHaveBeenCalledTimes(1)
      expect(onDocument).not.toHaveBeenCalled()
      expect(onWindow).not.toHaveBeenCalled()
      // 对照：栈空时事件照常传播
      pop()
      pressEscape()
      expect(onDocument).toHaveBeenCalledTimes(1)
      expect(onWindow).toHaveBeenCalledTimes(1)
    } finally {
      document.removeEventListener('keydown', onDocument)
      window.removeEventListener('keydown', onWindow)
    }
  })

  it('subscribeEscapeStack：入栈与出栈都通知，退订后不再通知', () => {
    const listener = vi.fn()
    const unsubscribe = subscribeEscapeStack(listener)
    const pop = pushEscape(() => {})
    expect(listener).toHaveBeenLastCalledWith()
    expect(escapeStackSize()).toBe(1)
    pop()
    expect(escapeStackSize()).toBe(0)
    const callsAfterPop = listener.mock.calls.length
    unsubscribe()
    pushEscape(() => {})
    expect(listener.mock.calls.length).toBe(callsAfterPop)
  })

  it('pushEscape 返回的出栈函数幂等；Esc 只调栈顶', () => {
    const first = vi.fn()
    const top = vi.fn()
    const popFirst = pushEscape(first)
    const popTop = pushEscape(top)
    pressEscape()
    expect(top).toHaveBeenCalledTimes(1)
    expect(first).not.toHaveBeenCalled()
    popTop()
    popTop()
    popFirst()
    expect(escapeStackSize()).toBe(0)
  })
})
