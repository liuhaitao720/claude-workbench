import './test-setup'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import { clockBucketCount, useSharedClock } from './hooks/use-shared-clock'

/**
 * v2.3.0 共享时钟（确认单 6.9）：同间隔的订阅者共用一个定时器，
 * 最后一个退订时定时器清掉——取代每行一个 setInterval。
 * 版本号是不透明的（桶在同文件用例间复用），所以一律断言相对变化。
 */

function Tick({ id, intervalMs }: { id: string; intervalMs: number }): React.JSX.Element {
  const tick = useSharedClock(intervalMs)
  return <span data-testid={id}>{tick}</span>
}

function read(id: string): number {
  return Number.parseInt(document.querySelector(`[data-testid="${id}"]`)?.textContent ?? '-1', 10)
}

describe('useSharedClock', () => {
  let setIntervalSpy: ReturnType<typeof vi.spyOn>
  let clearIntervalSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    vi.useFakeTimers()
    setIntervalSpy = vi.spyOn(globalThis, 'setInterval')
    clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval')
  })
  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('同间隔的两个订阅者共用一个定时器，并一起递增', () => {
    render(
      <>
        <Tick id="a" intervalMs={1000} />
        <Tick id="b" intervalMs={1000} />
      </>
    )
    expect(setIntervalSpy).toHaveBeenCalledTimes(1)
    expect(clockBucketCount()).toBe(1)
    const v0 = read('a')
    expect(read('b')).toBe(v0)
    act(() => vi.advanceTimersByTime(1000))
    expect(read('a')).toBe(v0 + 1)
    expect(read('b')).toBe(v0 + 1)
    act(() => vi.advanceTimersByTime(1000))
    expect(read('a')).toBe(v0 + 2)
    expect(read('b')).toBe(v0 + 2)
  })

  it('最后一个订阅者卸载 → 定时器清掉；再挂载则新建定时器', () => {
    const { unmount } = render(<Tick id="a" intervalMs={1000} />)
    expect(clockBucketCount()).toBe(1)
    unmount()
    expect(clearIntervalSpy).toHaveBeenCalledTimes(1)
    expect(clockBucketCount()).toBe(0)
    render(<Tick id="b" intervalMs={1000} />)
    expect(setIntervalSpy).toHaveBeenCalledTimes(2)
    expect(clockBucketCount()).toBe(1)
  })

  it('不同间隔各自成桶，互不影响', () => {
    render(
      <>
        <Tick id="slow" intervalMs={1000} />
        <Tick id="fast" intervalMs={500} />
      </>
    )
    expect(setIntervalSpy).toHaveBeenCalledTimes(2)
    expect(clockBucketCount()).toBe(2)
    const slow0 = read('slow')
    const fast0 = read('fast')
    act(() => vi.advanceTimersByTime(500))
    expect(read('fast')).toBe(fast0 + 1)
    expect(read('slow')).toBe(slow0)
    act(() => vi.advanceTimersByTime(500))
    expect(read('fast')).toBe(fast0 + 2)
    expect(read('slow')).toBe(slow0 + 1)
  })
})
