/// <reference types="node" />
import './test-setup'
// css 契约断言走 node fs 直读（vitest 对 css 导入一律 no-op，见 theme.test.tsx 同款说明）
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render } from '@testing-library/react'
import type { TaskRecord } from '../../shared/types'
import { TaskStatusDot } from './components/TaskStatusDot'
import { clockBucketCount } from './hooks/use-shared-clock'
import { emitTaskData, useAppStore } from './store'
import { makeTask } from './test-helpers'

/**
 * TaskStatusDot（v2.3.0 确认单 6.9 共享时钟 / 1.16 待答复穿透 closed / 4.27 待答复形状）。
 * 决策与订阅两层：外层判断视觉是否依赖字节兜底（running ∧ tab 已开 ∧ 无活动态），
 * 依赖才渲染订阅 useSharedClock 的内层；否则渲染静态形状、不起定时器。
 * 版本号不透明（桶在同文件用例间复用），一律断言定时器调用次数与可观测的视觉态。
 */

const here = dirname(fileURLToPath(import.meta.url))
/** 读样式表并剥掉注释——注释里引用的色值示例不算「写死颜色」 */
const readCss = (rel: string): string =>
  readFileSync(join(here, rel), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
const shapesCss = readCss('styles/status-shapes.css')
const rootTokens = /:root\s*\{([^}]*)\}/.exec(readCss('styles.css'))?.[1] ?? ''

let seq = 0
function mk(status: 'running' | 'stopped' | 'exited' = 'running'): TaskRecord {
  seq += 1
  return makeTask({ id: `d-${seq}`, projectId: 'p-d', name: `t${seq}`, status })
}

/** 每个状态点包一层宿主：模式切换会重建 .status-dot 节点，所以一律按宿主现查、不持旧引用 */
function host(id: string, task: TaskRecord): React.JSX.Element {
  return (
    <span key={id} data-host={id}>
      <TaskStatusDot task={task} />
    </span>
  )
}
function dot(id: string): HTMLElement | null {
  return document.querySelector(`[data-host="${id}"] .status-dot`)
}
function visual(id: string): string | null | undefined {
  return dot(id)?.getAttribute('data-visual')
}

let setIntervalSpy: ReturnType<typeof vi.spyOn>
let clearIntervalSpy: ReturnType<typeof vi.spyOn>

beforeEach(() => {
  // 先冻结定时器再 spy：顺序反了 spy 会被假定时器实现覆盖，断言恒为 0（shared-clock.test 同序）
  vi.useFakeTimers()
  setIntervalSpy = vi.spyOn(globalThis, 'setInterval')
  clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval')
  useAppStore.setState({
    projects: [],
    tasks: [],
    openTaskIds: [],
    activityMap: {},
    connectionStates: {}
  })
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('共享时钟（6.9）：只有依赖字节兜底的行才订阅', () => {
  it('N 行 running、无活动态、tab 已开 → setInterval 恰被调一次；tick 后各行都重算视觉态', () => {
    const rows = [mk(), mk(), mk()]
    for (const r of rows) emitTaskData({ taskId: r.id, data: 'working' })
    useAppStore.setState({ openTaskIds: rows.map((r) => r.id) })
    render(<>{rows.map((r) => host(r.id, r))}</>)
    expect(setIntervalSpy).toHaveBeenCalledTimes(1)
    expect(clockBucketCount()).toBe(1)
    for (const r of rows) expect(visual(r.id)).toBe('busy') // 刚有输出，4s 窗口内

    // 「各行都重渲染」的外部可观测点 = 视觉态随字节窗口到期迁移（黄 → 绿）：
    // 任何一行没跟着 tick 重算，都会停在 busy
    act(() => vi.advanceTimersByTime(3_000))
    for (const r of rows) expect(visual(r.id)).toBe('busy')
    act(() => vi.advanceTimersByTime(2_000))
    for (const r of rows) expect(visual(r.id)).toBe('idle')
    expect(setIntervalSpy).toHaveBeenCalledTimes(1) // 始终是同一个定时器
  })

  it('有 awaiting 活动态的行 → 静态待答复形状（12px 圆 + 感叹号标记），不额外起定时器', () => {
    const w1 = mk()
    const w2 = mk()
    // 1.16 场景：tab 未打开（重启后 tab 集合为空）而任务在等答复
    useAppStore.setState({
      openTaskIds: [],
      activityMap: { [w1.id]: 'awaiting', [w2.id]: 'awaiting' }
    })
    render(
      <>
        {host(w1.id, w1)}
        {host(w2.id, w2)}
      </>
    )
    expect(setIntervalSpy).not.toHaveBeenCalled()
    expect(clockBucketCount()).toBe(0)
    for (const w of [w1, w2]) {
      expect(visual(w.id)).toBe('awaiting')
      const el = dot(w.id)
      expect(el?.getAttribute('data-status')).toBe('running')
      expect(el?.getAttribute('title')).toBe('等待答复（权限/选项确认）')
      const mark = el?.querySelector('.status-dot-mark')
      expect(mark).not.toBeNull()
      expect(mark).toBeInstanceOf(SVGSVGElement)
      expect(mark?.getAttribute('aria-hidden')).toBe('true') // 可访问名称仍由 title 提供
    }
    // 没有定时器可走：时间推进后状态照旧
    act(() => vi.advanceTimersByTime(10_000))
    expect(setIntervalSpy).not.toHaveBeenCalled()
    expect(visual(w1.id)).toBe('awaiting')
  })

  it('混合：2 行走字节兜底 + 2 行 awaiting → 仍只有一个定时器，静态行不订阅', () => {
    const t1 = mk()
    const t2 = mk()
    const a1 = mk()
    const a2 = mk()
    useAppStore.setState({
      openTaskIds: [t1.id, t2.id],
      activityMap: { [a1.id]: 'awaiting', [a2.id]: 'awaiting' }
    })
    render(
      <>
        {host(t1.id, t1)}
        {host(t2.id, t2)}
        {host(a1.id, a1)}
        {host(a2.id, a2)}
      </>
    )
    expect(setIntervalSpy).toHaveBeenCalledTimes(1)
    expect(clockBucketCount()).toBe(1)
    expect(visual(a1.id)).toBe('awaiting')
    expect(visual(a2.id)).toBe('awaiting')
    expect(visual(t1.id)).toBe('idle')
  })

  it('tab 未打开的 running 行视觉恒为 closed、不读字节表 → 不订阅（否则重启后全部 running 行都每秒重渲）', () => {
    const r = mk()
    emitTaskData({ taskId: r.id, data: 'working' })
    useAppStore.setState({ openTaskIds: [] })
    render(host(r.id, r))
    expect(setIntervalSpy).not.toHaveBeenCalled()
    expect(visual(r.id)).toBe('closed')
  })

  it('全部卸载 → clearInterval 被调、定时器桶清空', () => {
    const r = mk()
    useAppStore.setState({ openTaskIds: [r.id] })
    const { unmount } = render(host(r.id, r))
    expect(clockBucketCount()).toBe(1)
    unmount()
    expect(clearIntervalSpy).toHaveBeenCalledTimes(1)
    expect(clockBucketCount()).toBe(0)
  })

  it('字节兜底 → 活动态：退订（最后一个订阅者离开时定时器清掉）；活动态清除 → 重新订阅', () => {
    const r = mk()
    useAppStore.setState({ openTaskIds: [r.id] })
    const { unmount } = render(host(r.id, r))
    expect(setIntervalSpy).toHaveBeenCalledTimes(1)
    act(() => useAppStore.setState({ activityMap: { [r.id]: 'busy' } }))
    expect(visual(r.id)).toBe('busy')
    expect(clearIntervalSpy).toHaveBeenCalledTimes(1)
    expect(clockBucketCount()).toBe(0)
    act(() => useAppStore.setState({ activityMap: {} }))
    expect(setIntervalSpy).toHaveBeenCalledTimes(2)
    expect(clockBucketCount()).toBe(1)
    unmount()
  })
})

describe('状态点本身的 data-visual / data-status 与改造前一致', () => {
  const cases: Array<{
    name: string
    status: 'running' | 'stopped' | 'exited'
    activity?: 'busy' | 'awaiting' | 'idle'
    tabOpen: boolean
    expected: string
  }> = [
    { name: 'running · 无活动态 · tab 未开 → closed', status: 'running', tabOpen: false, expected: 'closed' },
    { name: 'running · 无活动态 · tab 已开 · 无字节 → idle', status: 'running', tabOpen: true, expected: 'idle' },
    { name: 'running · busy · tab 已开 → busy', status: 'running', activity: 'busy', tabOpen: true, expected: 'busy' },
    { name: 'running · idle · tab 已开 → idle', status: 'running', activity: 'idle', tabOpen: true, expected: 'idle' },
    { name: 'running · busy · tab 未开 → closed', status: 'running', activity: 'busy', tabOpen: false, expected: 'closed' },
    { name: 'stopped · tab 已开 → stopped', status: 'stopped', tabOpen: true, expected: 'stopped' },
    { name: 'stopped · tab 未开 → closed', status: 'stopped', tabOpen: false, expected: 'closed' },
    { name: 'exited · tab 未开 → exited', status: 'exited', tabOpen: false, expected: 'exited' },
    { name: 'exited · tab 已开 → exited', status: 'exited', tabOpen: true, expected: 'exited' },
    { name: 'running · awaiting · tab 未开 → awaiting（1.16 新增）', status: 'running', activity: 'awaiting', tabOpen: false, expected: 'awaiting' },
    { name: 'running · awaiting · tab 已开 → awaiting', status: 'running', activity: 'awaiting', tabOpen: true, expected: 'awaiting' }
  ]

  it.each(cases)('$name', ({ status, activity, tabOpen, expected }) => {
    const r = mk(status)
    useAppStore.setState({
      openTaskIds: tabOpen ? [r.id] : [],
      activityMap: activity !== undefined ? { [r.id]: activity } : {}
    })
    render(host(r.id, r))
    expect(visual(r.id)).toBe(expected)
    const el = dot(r.id)
    expect(el?.getAttribute('data-status')).toBe(status)
    // 只有 awaiting 带感叹号标记；其它形状无子节点（样式全在 styles.css 的既有规则里）
    const mark = el?.querySelector('.status-dot-mark')
    if (expected === 'awaiting') expect(mark).not.toBeNull()
    else expect(mark).toBeNull()
  })
})

describe('status-shapes.css 红线（fs 直读）', () => {
  it('.status-dot[data-visual=awaiting] 是 12px 圆，感叹号标记有独立样式类', () => {
    const body = /\.status-dot\[data-visual='awaiting'\]\s*\{([^}]*)\}/.exec(shapesCss)?.[1]
    expect(body).toBeDefined()
    expect(body).toMatch(/width:\s*12px/)
    expect(body).toMatch(/height:\s*12px/)
    expect(body).toMatch(/min-width:\s*12px/)
    expect(shapesCss).toMatch(/\.status-dot-mark\s*\{/)
  })

  it('待答复形状无动画（4.28：形状保证不依赖颜色与动效）', () => {
    expect(shapesCss).not.toMatch(/animation\s*:|transition\s*:|@keyframes/)
  })

  it('颜色只用 :root 既有令牌，不写死', () => {
    expect(shapesCss).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/)
    const used = [...shapesCss.matchAll(/var\((--[\w-]+)/g)].map((m) => m[1])
    expect(used.length).toBeGreaterThan(0)
    for (const name of used) expect(rootTokens, name).toMatch(new RegExp(`${name}\\s*:`))
  })

  it('字号 ≥ 12px（6.3）', () => {
    for (const [, px] of shapesCss.matchAll(/font-size:\s*(\d+(?:\.\d+)?)px/g)) {
      expect(Number(px)).toBeGreaterThanOrEqual(12)
    }
  })
})
