import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { translate, type Language } from '../../shared/i18n'
import { defaultDesktopNotifyFlags } from '../../shared/desktop-notify'
import type { AttentionKind, DesktopNotifyFlags, TaskAttentionEvent } from '../../shared/types'
import {
  createDesktopNotifier,
  type DesktopNotifyDeps,
  type NotifyHandle,
  type NotifyInput,
  type WindowStateProbe
} from '../desktop-notify'

/**
 * v2.3.0 桌面提醒通知器（确认单 1.12–1.31）。
 * fake timers + spy 工厂 + 可变 windowState 桩：事件到达后推进定时器走到「合并窗口到期」。
 * 文案断言一律取字典（translate），不手写常量——实现若硬编码中文，en 用例必红。
 */

/** 合并窗口 2 秒（确认单 1.24）——用例靠推进定时器走到「窗口到期」 */
const MERGE_MS = 2_000
/** 同任务限频 10 秒（确认单 1.3） */
const RATE_MS = 10_000
/** 失败提示的去重冷却（主进程无从得知 renderer 何时消化提示，按冷却近似「同一时间只留一条」） */
const FAILED_DEDUP_MS = 60_000
/** 被扫描的实现源码（用例目录的上一级；不依赖 cwd） */
const IMPL_SOURCE = fileURLToPath(new URL('../desktop-notify.ts', import.meta.url))
const T = 'task-1'
const T2 = 'task-2'
const ALL_KINDS: AttentionKind[] = [
  'permission',
  'question',
  'plan',
  'form',
  'stop',
  'stopFailure',
  'exit'
]

interface WinState {
  focused: boolean
  minimized: boolean
  visible: boolean
  fullScreen: boolean
}

interface FakeHandle extends NotifyHandle {
  shown: number
  /** 触发实例上已注册的事件回调（模拟系统通知被点击 / 系统报发送失败） */
  emit(event: 'click' | 'failed'): void
}

/** 通知实例替身：记 show 次数；showThrows 模拟 show() 抛错 */
function makeHandle(opts: { showThrows?: boolean } = {}): FakeHandle {
  const handlers: Record<'click' | 'failed', Array<() => void>> = { click: [], failed: [] }
  const handle: FakeHandle = {
    shown: 0,
    on: (event, cb) => {
      handlers[event].push(cb)
    },
    show: () => {
      if (opts.showThrows === true) throw new Error('boom')
      handle.shown += 1
    },
    emit: (event) => {
      for (const cb of [...handlers[event]]) cb()
    }
  }
  return handle
}

/** 一条注意力事件（at / firstAt 取伪时钟当前值；seq 缺省 1） */
function attention(taskId: string, kind: AttentionKind, seq = 1): TaskAttentionEvent {
  const at = Date.now()
  return { taskId, kind, at, firstAt: at, seq, questions: 1, episodeQuestions: seq }
}

/**
 * 标准夹具：工厂与窗口探针已注入、开关取缺省、T 为 running 且未挂起。
 * tweak 供个别用例在构造前改 / 删依赖（未注入路径）。
 */
function setup(tweak?: (deps: DesktopNotifyDeps) => void) {
  /** 工厂产出的通知实例（按产出顺序；用例取来触发 click / failed） */
  const handles: FakeHandle[] = []
  const factory = vi.fn((_input: NotifyInput): NotifyHandle => {
    const handle = makeHandle()
    handles.push(handle)
    return handle
  })
  const revealWindow = vi.fn()
  const onOpen = vi.fn()
  const onFailed = vi.fn()
  const log = vi.fn()
  /** 缺省 = 正常窗口、失焦（待答复与完成类都该发）；各格按需覆盖 */
  const s: WinState = { focused: false, minimized: false, visible: true, fullScreen: false }
  const windowState: WindowStateProbe = {
    isFocused: () => s.focused,
    isMinimized: () => s.minimized,
    isVisible: () => s.visible,
    isFullScreen: () => s.fullScreen,
    revealWindow
  }
  const flags: DesktopNotifyFlags = defaultDesktopNotifyFlags()
  const lang: { value: Language } = { value: 'zh' }
  const running = new Set<string>([T, T2])
  const held = new Set<string>()
  /** 活动态为 awaiting 的任务（与 running 分开置位：限频复核看的是它） */
  const awaiting = new Set<string>([T, T2])
  const meta: Record<string, { taskName: string; projectName: string }> = {
    [T]: { taskName: 'task one', projectName: 'proj' },
    [T2]: { taskName: 'task two', projectName: 'proj' }
  }
  const deps: DesktopNotifyDeps = {
    notificationFactory: factory,
    windowState,
    log,
    storedFlags: () => flags,
    language: () => lang.value,
    taskMetaOf: (id) => meta[id],
    isRunning: (id) => running.has(id),
    isHeld: (id) => held.has(id),
    isAwaiting: (id) => awaiting.has(id),
    onOpen,
    onFailed
  }
  tweak?.(deps)
  const notifier = createDesktopNotifier(deps)
  return {
    notifier,
    factory,
    handles,
    s,
    flags,
    lang,
    running,
    held,
    awaiting,
    revealWindow,
    onOpen,
    onFailed,
    log
  }
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

interface MatrixCell {
  name: string
  win: Partial<WinState>
  foreground: string | null
  sent: boolean
}

/** 1.21：仅当「有焦点 ∧ 未最小化 ∧ 可见 ∧ 前台任务=该任务」才静默；1.25：全屏一律不通知 */
const AWAITING_MATRIX: MatrixCell[] = [
  { name: '窗口失焦', win: { focused: false }, foreground: T, sent: true },
  { name: '最小化', win: { focused: true, minimized: true }, foreground: T, sent: true },
  {
    name: '不可见（隐藏到托盘）',
    win: { focused: true, minimized: false, visible: false },
    foreground: T,
    sent: true
  },
  { name: '前台是别的任务', win: { focused: true, minimized: false }, foreground: T2, sent: true },
  {
    name: '无前台任务（浮层遮挡 / Git·SSH 前台）',
    win: { focused: true, minimized: false },
    foreground: null,
    sent: true
  },
  {
    name: '有焦点 ∧ 未最小化 ∧ 可见 ∧ 前台=该任务',
    win: { focused: true, minimized: false },
    foreground: T,
    sent: false
  },
  { name: '全屏（即使失焦）', win: { focused: false, fullScreen: true }, foreground: T, sent: false },
  {
    name: '全屏（即使人在看别的任务）',
    win: { focused: true, minimized: false, fullScreen: true },
    foreground: T2,
    sent: false
  }
]

/** 1.22：完成类仅窗口失焦 / 最小化 / 隐藏时通知——不看前台是哪个任务 */
const COMPLETION_MATRIX: MatrixCell[] = [
  {
    name: '有焦点 ∧ 未最小化 ∧ 可见（前台是别的任务也静默）',
    win: { focused: true, minimized: false },
    foreground: T2,
    sent: false
  },
  {
    name: '有焦点 ∧ 未最小化 ∧ 可见（前台=该任务）',
    win: { focused: true, minimized: false },
    foreground: T,
    sent: false
  },
  { name: '窗口失焦', win: { focused: false }, foreground: T, sent: true },
  { name: '最小化', win: { focused: true, minimized: true }, foreground: T, sent: true },
  {
    name: '不可见（隐藏到托盘）',
    win: { focused: true, minimized: false, visible: false },
    foreground: T,
    sent: true
  },
  { name: '全屏（即使失焦）', win: { focused: false, fullScreen: true }, foreground: T, sent: false }
]

describe('抑制矩阵：待答复类（确认单 1.21 / 1.25）', () => {
  it.each(AWAITING_MATRIX)('待答复类：$name → 发=$sent', (cell) => {
    const { notifier, factory, s } = setup()
    Object.assign(s, cell.win)
    notifier.setForeground(cell.foreground)
    notifier.onAttention(attention(T, 'permission'))
    expect(factory).not.toHaveBeenCalled() // 2 秒合并窗口内先不发
    vi.advanceTimersByTime(MERGE_MS)
    expect(factory).toHaveBeenCalledTimes(cell.sent ? 1 : 0)
  })

  it('开关关闭（awaiting=false）→ 不发；对照：同一设置开关开 → 发', () => {
    const off = setup()
    off.flags.awaiting = false
    off.notifier.onAttention(attention(T, 'permission'))
    vi.advanceTimersByTime(MERGE_MS)
    expect(off.factory).not.toHaveBeenCalled()

    const on = setup()
    on.notifier.onAttention(attention(T, 'permission'))
    vi.advanceTimersByTime(MERGE_MS)
    expect(on.factory).toHaveBeenCalledTimes(1)
  })

  it('开关每次发送前现读：事件时开、合并窗口内关掉 → 不发', () => {
    const { notifier, factory, flags } = setup()
    notifier.onAttention(attention(T, 'permission'))
    flags.awaiting = false // 用户在 2 秒窗口里关了开关
    vi.advanceTimersByTime(MERGE_MS)
    expect(factory).not.toHaveBeenCalled()
  })

  it('挂起任务（手机应答挂起中）的待答复类事件 → 不发', () => {
    const { notifier, factory, held } = setup()
    held.add(T)
    notifier.onAttention(attention(T, 'permission'))
    vi.advanceTimersByTime(MERGE_MS)
    expect(factory).not.toHaveBeenCalled()
  })

  it('任务不是 running → 不发', () => {
    const { notifier, factory, running } = setup()
    running.delete(T)
    notifier.onAttention(attention(T, 'permission'))
    vi.advanceTimersByTime(MERGE_MS)
    expect(factory).not.toHaveBeenCalled()
  })
})

describe('完成类 stop / stopFailure / exit（确认单 1.17 / 1.22 / 1.25）', () => {
  it.each(COMPLETION_MATRIX)('完成类：$name → 发=$sent', (cell) => {
    const { notifier, factory, s, flags } = setup()
    flags.stop = true
    Object.assign(s, cell.win)
    notifier.setForeground(cell.foreground)
    notifier.onAttention(attention(T, 'stop'))
    // 完成类即时发送，不进合并窗口
    expect(factory).toHaveBeenCalledTimes(cell.sent ? 1 : 0)
    vi.advanceTimersByTime(MERGE_MS)
    expect(factory).toHaveBeenCalledTimes(cell.sent ? 1 : 0)
  })

  it('缺省开关（defaultDesktopNotifyFlags）：stopFailure 发、stop 与 exit 不发', () => {
    const { notifier, factory } = setup()
    notifier.onAttention(attention(T, 'stopFailure'))
    notifier.onAttention(attention(T, 'stop'))
    notifier.onAttention(attention(T, 'exit'))
    expect(factory).toHaveBeenCalledTimes(1)
    expect(factory.mock.calls[0]?.[0]?.title).toBe(translate('zh', 'notify.title.stopFailure'))
  })

  it.each(['stop', 'stopFailure', 'exit'] as const)(
    '完成类 %s：标题 notify.title.<kind>、正文种类 attention.kind.<kind>（失焦即时发送）',
    (kind) => {
      const { notifier, factory, flags } = setup()
      flags[kind] = true
      notifier.onAttention(attention(T, kind))
      expect(factory.mock.calls[0]?.[0]).toEqual({
        title: translate('zh', `notify.title.${kind}`),
        body: `task one · proj · ${translate('zh', `attention.kind.${kind}`)}`
      })
    }
  )
})

describe('文案（确认单 1.23；标题 notify.title.<类>，正文 = 任务名 · 项目名 · attention.kind.<kind>）', () => {
  // plan 没有独立文案键：与 question 共用 attention.kind.question（「提问或计划 / Question or plan」）
  it.each([
    ['permission', 'attention.kind.permission'],
    ['question', 'attention.kind.question'],
    ['plan', 'attention.kind.question'],
    ['form', 'attention.kind.form']
  ] as const)('待答复类 %s：zh 标题与种类文案 %s 取自字典', (kind, kindKey) => {
    const { notifier, factory } = setup()
    notifier.onAttention(attention(T, kind))
    vi.advanceTimersByTime(MERGE_MS)
    expect(factory).toHaveBeenCalledTimes(1)
    expect(factory.mock.calls[0]?.[0]).toEqual({
      title: translate('zh', 'notify.title.awaiting'),
      body: `task one · proj · ${translate('zh', kindKey)}`
    })
  })

  it('en：标题与正文取 en 字典', () => {
    const { notifier, factory, lang } = setup()
    lang.value = 'en'
    notifier.onAttention(attention(T, 'question'))
    vi.advanceTimersByTime(MERGE_MS)
    expect(factory.mock.calls[0]?.[0]).toEqual({
      title: translate('en', 'notify.title.awaiting'),
      body: `task one · proj · ${translate('en', 'attention.kind.question')}`
    })
  })

  it('文案在发送时取（不在构造时捕获）：事件后、窗口到期前切换语言 → 用新语言', () => {
    const { notifier, factory, lang } = setup()
    notifier.onAttention(attention(T, 'permission'))
    lang.value = 'en'
    vi.advanceTimersByTime(MERGE_MS)
    expect(factory.mock.calls[0]?.[0]?.title).toBe(translate('en', 'notify.title.awaiting'))
  })
})

describe('未注入即静默（构造期零 Electron API 触碰）', () => {
  it('未注入 notificationFactory → 任何种类的事件都不发、不排定时器；窗口探针一次不调；其余入口不抛', () => {
    const probe: WindowStateProbe = {
      isFocused: vi.fn(() => false),
      isMinimized: vi.fn(() => false),
      isVisible: vi.fn(() => true),
      isFullScreen: vi.fn(() => false),
      revealWindow: vi.fn()
    }
    const { notifier, flags } = setup((d) => {
      delete d.notificationFactory
      d.windowState = probe
    })
    flags.stop = true
    flags.exit = true
    for (const kind of ALL_KINDS) notifier.onAttention(attention(T, kind))
    expect(() => notifier.setForeground(T)).not.toThrow()
    expect(() => notifier.setForeground(null)).not.toThrow()
    expect(() => notifier.forgetTask(T)).not.toThrow()
    expect(vi.getTimerCount()).toBe(0)
    vi.advanceTimersByTime(MERGE_MS * 10)
    expect(vi.getTimerCount()).toBe(0)
    for (const spy of Object.values(probe)) expect(spy).not.toHaveBeenCalled()
  })

  it('未注入 windowState（判定不了全屏）→ 同样不发、不排定时器', () => {
    const { notifier, factory, flags } = setup((d) => {
      delete d.windowState
    })
    flags.stop = true
    for (const kind of ALL_KINDS) notifier.onAttention(attention(T, kind))
    vi.advanceTimersByTime(MERGE_MS * 10)
    expect(factory).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('构造期不触碰任何依赖（工厂与窗口探针一次都不调）', () => {
    const factory = vi.fn((): NotifyHandle => makeHandle())
    const probe: WindowStateProbe = {
      isFocused: vi.fn(() => false),
      isMinimized: vi.fn(() => false),
      isVisible: vi.fn(() => true),
      isFullScreen: vi.fn(() => false),
      revealWindow: vi.fn()
    }
    const fns = {
      log: vi.fn(),
      storedFlags: vi.fn(() => undefined),
      language: vi.fn(() => 'zh' as Language),
      taskMetaOf: vi.fn(() => undefined),
      isRunning: vi.fn(() => true),
      isHeld: vi.fn(() => false),
      isAwaiting: vi.fn(() => true),
      onOpen: vi.fn(),
      onFailed: vi.fn()
    }
    createDesktopNotifier({ notificationFactory: factory, windowState: probe, ...fns })
    for (const spy of [factory, ...Object.values(probe), ...Object.values(fns)]) {
      expect(spy).not.toHaveBeenCalled()
    }
  })
})

describe('2 秒合并（确认单 1.24）', () => {
  it('窗口内只有 1 个任务：满 2 秒前不发，满 2 秒发一条单任务通知', () => {
    const { notifier, factory } = setup()
    notifier.onAttention(attention(T, 'permission'))
    vi.advanceTimersByTime(MERGE_MS - 1)
    expect(factory).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(factory).toHaveBeenCalledTimes(1)
    expect(factory.mock.calls[0]?.[0]?.title).toBe(translate('zh', 'notify.title.awaiting'))
  })

  it('同一任务在窗口内连来两条待答复 → 仍算 1 个任务，只发一条（种类取最新一条事件）', () => {
    const { notifier, factory } = setup()
    notifier.onAttention(attention(T, 'permission', 1))
    vi.advanceTimersByTime(500)
    notifier.onAttention(attention(T, 'question', 2))
    vi.advanceTimersByTime(MERGE_MS)
    expect(factory).toHaveBeenCalledTimes(1)
    expect(factory.mock.calls[0]?.[0]?.body).toBe(
      `task one · proj · ${translate('zh', 'attention.kind.question')}`
    )
  })

  it('窗口内 2 个任务 → 一条合并通知（标题 notify.title.awaiting、正文 notify.merged {n}，取自字典）', () => {
    const { notifier, factory } = setup()
    notifier.onAttention(attention(T, 'permission'))
    vi.advanceTimersByTime(1_500)
    notifier.onAttention(attention(T2, 'question'))
    vi.advanceTimersByTime(MERGE_MS - 1_501) // t=1999：窗口锚在第一条事件上，尚未到期
    expect(factory).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1) // t=2000
    expect(factory).toHaveBeenCalledTimes(1)
    expect(factory.mock.calls[0]?.[0]).toEqual({
      title: translate('zh', 'notify.title.awaiting'),
      body: translate('zh', 'notify.merged', { n: 2 })
    })
  })

  it('en：合并通知文案取 en 字典（3 个任务）', () => {
    const { notifier, factory, lang, running, awaiting } = setup()
    lang.value = 'en'
    running.add('task-3')
    awaiting.add('task-3')
    for (const id of [T, T2, 'task-3']) notifier.onAttention(attention(id, 'form'))
    vi.advanceTimersByTime(MERGE_MS)
    expect(factory).toHaveBeenCalledTimes(1)
    expect(factory.mock.calls[0]?.[0]).toEqual({
      title: translate('en', 'notify.title.awaiting'),
      body: translate('en', 'notify.merged', { n: 3 })
    })
  })

  it('窗口关闭后才到的事件另开新窗口，不被上一个窗口拖走', () => {
    const { notifier, factory } = setup()
    notifier.onAttention(attention(T, 'permission'))
    vi.advanceTimersByTime(MERGE_MS)
    expect(factory).toHaveBeenCalledTimes(1)
    notifier.onAttention(attention(T2, 'permission'))
    expect(factory).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(MERGE_MS)
    expect(factory).toHaveBeenCalledTimes(2)
    expect(factory.mock.calls[1]?.[0]?.body).toBe(
      `task two · proj · ${translate('zh', 'attention.kind.permission')}`
    )
  })

  it('到期前复核：2 个任务里有一个在窗口内被挂起 → 只给另一个发单条', () => {
    const { notifier, factory, held } = setup()
    notifier.onAttention(attention(T, 'permission'))
    notifier.onAttention(attention(T2, 'question'))
    held.add(T2)
    vi.advanceTimersByTime(MERGE_MS)
    expect(factory).toHaveBeenCalledTimes(1)
    expect(factory.mock.calls[0]?.[0]?.body).toBe(
      `task one · proj · ${translate('zh', 'attention.kind.permission')}`
    )
  })

  it('到期前复核：窗口内已离开 awaiting（已不待答复）→ 不发', () => {
    const { notifier, factory, awaiting } = setup()
    notifier.onAttention(attention(T, 'permission'))
    awaiting.delete(T)
    vi.advanceTimersByTime(MERGE_MS)
    expect(factory).not.toHaveBeenCalled()
  })

  it('到期前复核：窗口内用户切到该任务（有焦点 ∧ 未最小化 ∧ 可见 ∧ 前台=该任务）→ 不发', () => {
    const { notifier, factory, s } = setup()
    notifier.onAttention(attention(T, 'permission'))
    s.focused = true
    notifier.setForeground(T)
    vi.advanceTimersByTime(MERGE_MS)
    expect(factory).not.toHaveBeenCalled()
  })

  it('到期前复核：窗口内进了全屏 → 不发', () => {
    const { notifier, factory, s } = setup()
    notifier.onAttention(attention(T, 'permission'))
    s.fullScreen = true
    vi.advanceTimersByTime(MERGE_MS)
    expect(factory).not.toHaveBeenCalled()
  })
})

describe('同任务 10 秒限频与尾随补发（确认单 1.3）', () => {
  /** 让 T 在 t=2000 收到一条待答复通知，作为限频的锚点 */
  function notifiedOnce() {
    const ctx = setup()
    ctx.notifier.onAttention(attention(T, 'permission', 1))
    vi.advanceTimersByTime(MERGE_MS)
    expect(ctx.factory).toHaveBeenCalledTimes(1)
    return ctx
  }

  it('窗口内不立即发：距上次通知不足 10 秒 → 压下，过完合并窗口的时点也不发', () => {
    const { notifier, factory } = notifiedOnce()
    vi.advanceTimersByTime(4_000) // t=6000
    notifier.onAttention(attention(T, 'permission', 2))
    vi.advanceTimersByTime(MERGE_MS + 1)
    expect(factory).toHaveBeenCalledTimes(1)
  })

  it('到期仍待答复 → 补发一条该任务的通知（恰在上次通知 + 10 秒；种类取被压下的那条）', () => {
    const { notifier, factory } = notifiedOnce()
    vi.advanceTimersByTime(4_000) // t=6000
    notifier.onAttention(attention(T, 'question', 2))
    vi.advanceTimersByTime(5_999) // t=11999
    expect(factory).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(1) // t=12000
    expect(factory).toHaveBeenCalledTimes(2)
    expect(factory.mock.calls[1]?.[0]?.body).toBe(
      `task one · proj · ${translate('zh', 'attention.kind.question')}`
    )
  })

  it('到期已不待答复 → 不补发，且不留定时器', () => {
    const { notifier, factory, awaiting } = notifiedOnce()
    vi.advanceTimersByTime(4_000)
    notifier.onAttention(attention(T, 'permission', 2))
    awaiting.delete(T)
    vi.advanceTimersByTime(RATE_MS * 3)
    expect(factory).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('到期时任务已不是 running / 已被挂起 → 同样不补发', () => {
    const stopped = notifiedOnce()
    vi.advanceTimersByTime(4_000)
    stopped.notifier.onAttention(attention(T, 'permission', 2))
    stopped.running.delete(T)
    vi.advanceTimersByTime(RATE_MS * 2)
    expect(stopped.factory).toHaveBeenCalledTimes(1)

    const suspended = notifiedOnce()
    vi.advanceTimersByTime(4_000)
    suspended.notifier.onAttention(attention(T, 'permission', 2))
    suspended.held.add(T)
    vi.advanceTimersByTime(RATE_MS * 2)
    expect(suspended.factory).toHaveBeenCalledTimes(1)
  })

  it('距上次通知恰满 10 秒 → 不算限频，照常进合并窗口', () => {
    const { notifier, factory } = notifiedOnce()
    vi.advanceTimersByTime(RATE_MS) // t=12000
    notifier.onAttention(attention(T, 'permission', 2))
    vi.advanceTimersByTime(MERGE_MS - 1)
    expect(factory).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(1)
    expect(factory).toHaveBeenCalledTimes(2)
  })

  it('合并通知也算通知过：合并批里的任务在随后 10 秒内的事件被限频并尾随补发', () => {
    const { notifier, factory } = setup()
    notifier.onAttention(attention(T, 'permission'))
    notifier.onAttention(attention(T2, 'permission'))
    vi.advanceTimersByTime(MERGE_MS) // t=2000：合并通知
    expect(factory.mock.calls[0]?.[0]?.body).toBe(translate('zh', 'notify.merged', { n: 2 }))
    vi.advanceTimersByTime(4_000) // t=6000
    notifier.onAttention(attention(T2, 'question', 2))
    vi.advanceTimersByTime(5_999)
    expect(factory).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(1) // t=12000
    expect(factory).toHaveBeenCalledTimes(2)
    expect(factory.mock.calls[1]?.[0]?.body).toBe(
      `task two · proj · ${translate('zh', 'attention.kind.question')}`
    )
  })

  it('限频期内连来多条事件只排一个尾随定时器；补发的种类取最新一条', () => {
    const { notifier, factory } = notifiedOnce()
    vi.advanceTimersByTime(1_000) // t=3000
    notifier.onAttention(attention(T, 'question', 2))
    expect(vi.getTimerCount()).toBe(1)
    vi.advanceTimersByTime(1_000) // t=4000
    notifier.onAttention(attention(T, 'form', 3))
    expect(vi.getTimerCount()).toBe(1)
    vi.advanceTimersByTime(RATE_MS) // t=14000（尾随时点 12000 已过）
    expect(factory).toHaveBeenCalledTimes(2)
    expect(factory.mock.calls[1]?.[0]?.body).toBe(
      `task one · proj · ${translate('zh', 'attention.kind.form')}`
    )
  })

  it('尾随补发时恰有合并窗口开着 → 并入该窗口（与其它任务合并成一条），不另起一条', () => {
    const { notifier, factory, running, awaiting } = setup()
    running.add('task-3')
    awaiting.add('task-3')
    notifier.onAttention(attention(T, 'permission'))
    vi.advanceTimersByTime(MERGE_MS) // t=2000：T 已通知
    vi.advanceTimersByTime(4_000) // t=6000：T 被限频 → 尾随时点 12000
    notifier.onAttention(attention(T, 'question', 2))
    vi.advanceTimersByTime(5_000) // t=11000：task-3 的事件开窗（到期 13000）
    notifier.onAttention(attention('task-3', 'permission'))
    vi.advanceTimersByTime(1_000) // t=12000：T 的尾随到期 → 并入开着的窗口
    expect(factory).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(1_000) // t=13000
    expect(factory).toHaveBeenCalledTimes(2)
    expect(factory.mock.calls[1]?.[0]).toEqual({
      title: translate('zh', 'notify.title.awaiting'),
      body: translate('zh', 'notify.merged', { n: 2 })
    })
  })

  it('完成类不补发也不限频：被聚焦抑制的 stop 不留尾随；完成类通知不占待答复的限频额度', () => {
    const { notifier, factory, s, flags } = setup()
    flags.stop = true
    s.focused = true
    notifier.onAttention(attention(T, 'stop')) // 聚焦可见 → 静默
    expect(vi.getTimerCount()).toBe(0)
    vi.advanceTimersByTime(RATE_MS * 2)
    expect(factory).not.toHaveBeenCalled()

    s.focused = false
    notifier.onAttention(attention(T, 'stop')) // 失焦 → 即时发一条完成通知
    expect(factory).toHaveBeenCalledTimes(1)
    notifier.onAttention(attention(T, 'permission')) // 紧随其后的待答复不受完成类限频
    vi.advanceTimersByTime(MERGE_MS)
    expect(factory).toHaveBeenCalledTimes(2)
    expect(factory.mock.calls[1]?.[0]?.title).toBe(translate('zh', 'notify.title.awaiting'))
  })
})

describe('点击通知 → 落点（确认单 1.26；装配点 A-4）', () => {
  /** 先记下顺序快照再断言：revealWindow 的调用序号必须小于 onOpen 的 */
  function expectRevealBeforeOpen(
    revealWindow: { mock: { invocationCallOrder: number[] } },
    onOpen: { mock: { invocationCallOrder: number[] } }
  ): void {
    const revealAt = revealWindow.mock.invocationCallOrder[0]
    const openAt = onOpen.mock.invocationCallOrder[0]
    expect(revealAt).toBeDefined()
    expect(openAt).toBeDefined()
    expect(openAt).toBeGreaterThan(revealAt ?? Number.MAX_SAFE_INTEGER)
  }

  it('单任务通知：先 revealWindow（显示并聚焦窗口），再 onOpen(taskId)', () => {
    const { notifier, handles, revealWindow, onOpen } = setup()
    notifier.onAttention(attention(T, 'permission'))
    vi.advanceTimersByTime(MERGE_MS)
    expect(handles[0]).toBeDefined()
    handles[0]?.emit('click')
    expect(revealWindow).toHaveBeenCalledTimes(1)
    expect(onOpen).toHaveBeenCalledTimes(1)
    expect(onOpen).toHaveBeenCalledWith(T)
    expectRevealBeforeOpen(revealWindow, onOpen)
  })

  it('合并通知：点击落收件箱 → revealWindow 后 onOpen(null)', () => {
    const { notifier, handles, revealWindow, onOpen } = setup()
    notifier.onAttention(attention(T, 'permission'))
    notifier.onAttention(attention(T2, 'question'))
    vi.advanceTimersByTime(MERGE_MS)
    expect(handles[0]).toBeDefined()
    handles[0]?.emit('click')
    expect(revealWindow).toHaveBeenCalledTimes(1)
    expect(onOpen).toHaveBeenCalledTimes(1)
    expect(onOpen).toHaveBeenCalledWith(null)
    expectRevealBeforeOpen(revealWindow, onOpen)
  })

  it('完成类通知：点击 → onOpen(taskId)（已退出的任务只切过去，由 renderer 裁决 1.27）', () => {
    const { notifier, handles, revealWindow, onOpen, flags } = setup()
    flags.exit = true
    notifier.onAttention(attention(T, 'exit'))
    expect(handles[0]).toBeDefined()
    handles[0]?.emit('click')
    expect(revealWindow).toHaveBeenCalledTimes(1)
    expect(onOpen).toHaveBeenCalledWith(T)
  })

  it('任务终结后 forgetTask：已弹出的通知仍可点击（落点回调不随清理失效）', () => {
    const { notifier, handles, onOpen } = setup()
    notifier.onAttention(attention(T, 'permission'))
    vi.advanceTimersByTime(MERGE_MS)
    notifier.forgetTask(T)
    expect(handles[0]).toBeDefined()
    expect(() => handles[0]?.emit('click')).not.toThrow()
    expect(onOpen).toHaveBeenCalledWith(T)
  })

  it('revealWindow 抛错：不外溢、仍落点、留一条元数据痕', () => {
    const { notifier, handles, revealWindow, onOpen, log } = setup()
    revealWindow.mockImplementation(() => {
      throw new Error('Object has been destroyed')
    })
    notifier.onAttention(attention(T, 'permission'))
    vi.advanceTimersByTime(MERGE_MS)
    expect(handles[0]).toBeDefined()
    expect(() => handles[0]?.emit('click')).not.toThrow()
    expect(onOpen).toHaveBeenCalledWith(T)
    expect(log).toHaveBeenCalledTimes(1)
  })

  it('onOpen 抛错：点击回调里不外溢', () => {
    const { notifier, handles, onOpen } = setup()
    onOpen.mockImplementation(() => {
      throw new Error('renderer gone')
    })
    notifier.onAttention(attention(T, 'permission'))
    vi.advanceTimersByTime(MERGE_MS)
    expect(handles[0]).toBeDefined()
    expect(() => handles[0]?.emit('click')).not.toThrow()
  })
})

describe('发送失败 → 应用内提示（确认单 1.31）', () => {
  it('通知实例报 failed → onFailed({ taskId, reason: "failed" }) + log 留元数据痕', () => {
    const { notifier, handles, onFailed, log } = setup()
    notifier.onAttention(attention(T, 'permission'))
    vi.advanceTimersByTime(MERGE_MS)
    expect(onFailed).not.toHaveBeenCalled()
    expect(log).not.toHaveBeenCalled()
    expect(handles[0]).toBeDefined()
    handles[0]?.emit('failed')
    expect(onFailed).toHaveBeenCalledTimes(1)
    expect(onFailed).toHaveBeenCalledWith({ taskId: T, reason: 'failed' })
    expect(log).toHaveBeenCalledTimes(1)
    expect(String(log.mock.calls[0]?.[0])).toContain('failed')
  })

  it('show() 抛错 → reason "show-threw"（完成类同样回落），不外溢', () => {
    const { notifier, onFailed, log, flags } = setup((d) => {
      d.notificationFactory = () => makeHandle({ showThrows: true })
    })
    flags.stop = true
    expect(() => notifier.onAttention(attention(T, 'stop'))).not.toThrow()
    expect(onFailed).toHaveBeenCalledTimes(1)
    expect(onFailed).toHaveBeenCalledWith({ taskId: T, reason: 'show-threw' })
    expect(log).toHaveBeenCalledTimes(1)
    expect(String(log.mock.calls[0]?.[0])).toContain('show-threw')
  })

  it('工厂（构造通知）抛错 → reason "create-threw"；定时器回调里不外溢', () => {
    const { notifier, onFailed, log } = setup((d) => {
      d.notificationFactory = () => {
        throw new Error('Notification is not supported')
      }
    })
    notifier.onAttention(attention(T, 'permission'))
    expect(() => vi.advanceTimersByTime(MERGE_MS)).not.toThrow()
    expect(onFailed).toHaveBeenCalledTimes(1)
    expect(onFailed).toHaveBeenCalledWith({ taskId: T, reason: 'create-threw' })
    expect(log).toHaveBeenCalledTimes(1)
  })

  it('合并通知失败 → taskId 为 null（落收件箱）', () => {
    const { notifier, handles, onFailed } = setup()
    notifier.onAttention(attention(T, 'permission'))
    notifier.onAttention(attention(T2, 'question'))
    vi.advanceTimersByTime(MERGE_MS)
    expect(handles[0]).toBeDefined()
    handles[0]?.emit('failed')
    expect(onFailed).toHaveBeenCalledWith({ taskId: null, reason: 'failed' })
  })

  it('去重：冷却期内的后续失败只留痕、不再补提示；冷却期过后才再提示', () => {
    const { notifier, onFailed, log, flags } = setup((d) => {
      d.notificationFactory = () => makeHandle({ showThrows: true })
    })
    flags.stop = true
    notifier.onAttention(attention(T, 'stop')) // 第 1 次：提示 + 留痕
    notifier.onAttention(attention(T2, 'stop')) // 冷却期内第 2 次：只留痕
    expect(onFailed).toHaveBeenCalledTimes(1)
    expect(log).toHaveBeenCalledTimes(2)

    vi.advanceTimersByTime(FAILED_DEDUP_MS - 1)
    notifier.onAttention(attention(T, 'stop'))
    expect(onFailed).toHaveBeenCalledTimes(1)
    expect(log).toHaveBeenCalledTimes(3)

    vi.advanceTimersByTime(1)
    notifier.onAttention(attention(T, 'stop'))
    expect(onFailed).toHaveBeenCalledTimes(2)
    expect(log).toHaveBeenCalledTimes(4)
  })

  it('未注入 onFailed / log：失败也不抛', () => {
    const { notifier } = setup((d) => {
      delete d.onFailed
      delete d.log
      d.notificationFactory = () => makeHandle({ showThrows: true })
    })
    notifier.onAttention(attention(T, 'permission'))
    expect(() => vi.advanceTimersByTime(MERGE_MS)).not.toThrow()
  })

  it('onFailed 抛错：failed 回调里不外溢', () => {
    const { notifier, handles, onFailed } = setup()
    onFailed.mockImplementation(() => {
      throw new Error('broadcast failed')
    })
    notifier.onAttention(attention(T, 'permission'))
    vi.advanceTimersByTime(MERGE_MS)
    expect(handles[0]).toBeDefined()
    expect(() => handles[0]?.emit('failed')).not.toThrow()
  })

  it('发送失败也按「已尝试通知」计：10 秒内同任务的后续待答复不反复打工厂，到期再试一次', () => {
    const factory = vi.fn((): NotifyHandle => makeHandle({ showThrows: true }))
    const { notifier } = setup((d) => {
      d.notificationFactory = factory
    })
    notifier.onAttention(attention(T, 'permission'))
    vi.advanceTimersByTime(MERGE_MS) // 尝试 1（失败）
    expect(factory).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(1_000)
    notifier.onAttention(attention(T, 'permission', 2)) // 距上次尝试 3 秒：限频
    vi.advanceTimersByTime(MERGE_MS)
    expect(factory).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(RATE_MS) // 到期仍待答复 → 再试一次
    expect(factory).toHaveBeenCalledTimes(2)
  })
})

describe('forgetTask：任务终结 / 删除时清理（不留定时器、不残留限频）', () => {
  it('清掉该任务未发的合并窗口：窗口里只剩它时连窗口定时器一起清', () => {
    const { notifier, factory } = setup()
    notifier.onAttention(attention(T, 'permission'))
    expect(vi.getTimerCount()).toBe(1)
    notifier.forgetTask(T)
    expect(vi.getTimerCount()).toBe(0)
    vi.advanceTimersByTime(MERGE_MS * 2)
    expect(factory).not.toHaveBeenCalled()
  })

  it('窗口里还有别的任务：窗口保留，另一个照发', () => {
    const { notifier, factory } = setup()
    notifier.onAttention(attention(T, 'permission'))
    notifier.onAttention(attention(T2, 'question'))
    notifier.forgetTask(T)
    expect(vi.getTimerCount()).toBe(1)
    vi.advanceTimersByTime(MERGE_MS)
    expect(factory).toHaveBeenCalledTimes(1)
    expect(factory.mock.calls[0]?.[0]?.body).toBe(
      `task two · proj · ${translate('zh', 'attention.kind.question')}`
    )
  })

  it('清掉该任务未触发的尾随补发定时器', () => {
    const { notifier, factory } = setup()
    notifier.onAttention(attention(T, 'permission'))
    vi.advanceTimersByTime(MERGE_MS) // 已通知 1 次
    vi.advanceTimersByTime(1_000)
    notifier.onAttention(attention(T, 'permission', 2)) // 限频 → 排尾随
    expect(vi.getTimerCount()).toBe(1)
    notifier.forgetTask(T)
    expect(vi.getTimerCount()).toBe(0)
    vi.advanceTimersByTime(RATE_MS * 3)
    expect(factory).toHaveBeenCalledTimes(1)
  })

  it('清掉限频锚点：forgetTask 之后同 id 的事件不再被 10 秒限频压住', () => {
    const { notifier, factory } = setup()
    notifier.onAttention(attention(T, 'permission'))
    vi.advanceTimersByTime(MERGE_MS)
    vi.advanceTimersByTime(1_000)
    notifier.forgetTask(T)
    notifier.onAttention(attention(T, 'permission', 2))
    vi.advanceTimersByTime(MERGE_MS) // 直接走合并窗口，没有尾随等待
    expect(factory).toHaveBeenCalledTimes(2)
  })

  it('未知任务 / 重复调用：不抛、无副作用', () => {
    const { notifier } = setup()
    expect(() => {
      notifier.forgetTask('nope')
      notifier.forgetTask('nope')
    }).not.toThrow()
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('通知器是尽力而为的旁路：依赖抛错不外溢到 hook 管线 / 定时器', () => {
  it('isRunning 抛错 → onAttention 不抛、不发、留痕', () => {
    const { notifier, factory, log } = setup((d) => {
      d.isRunning = () => {
        throw new Error('boom')
      }
    })
    expect(() => notifier.onAttention(attention(T, 'permission'))).not.toThrow()
    vi.advanceTimersByTime(MERGE_MS)
    expect(factory).not.toHaveBeenCalled()
    expect(log).toHaveBeenCalledTimes(1)
  })

  it('窗口探针在窗口到期时抛错（如窗口已销毁）→ 定时器回调里不外溢、不发、留痕', () => {
    const { notifier, factory, log } = setup((d) => {
      const inner = d.windowState
      if (inner === undefined) throw new Error('precondition: windowState injected')
      let calls = 0
      d.windowState = {
        ...inner,
        isFocused: () => {
          calls += 1
          if (calls > 1) throw new Error('Object has been destroyed')
          return false
        }
      }
    })
    notifier.onAttention(attention(T, 'permission'))
    expect(() => vi.advanceTimersByTime(MERGE_MS)).not.toThrow()
    expect(factory).not.toHaveBeenCalled()
    expect(log).toHaveBeenCalledTimes(1)
  })
})

describe('源码扫描（确认单 7.5 / 红线：文案必须经字典；不得 import electron）', () => {
  /** CJK 文字与全角标点（含扩展 A、兼容区）；正文分隔用的中点 U+00B7 不在其中 */
  const CJK = /[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/

  function parse(sourceText: string): ts.SourceFile {
    return ts.createSourceFile('desktop-notify.ts', sourceText, ts.ScriptTarget.Latest, true)
  }

  /** 含 CJK 的「字符串」：字符串字面量、无插值模板、带插值模板的静态段（注释不算） */
  function cjkStrings(sourceText: string): string[] {
    const hits: string[] = []
    const visit = (node: ts.Node): void => {
      if (ts.isStringLiteralLike(node)) {
        if (CJK.test(node.text)) hits.push(node.text)
      } else if (ts.isTemplateExpression(node)) {
        for (const quasi of [node.head, ...node.templateSpans.map((span) => span.literal)]) {
          if (CJK.test(quasi.text)) hits.push(quasi.text)
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(parse(sourceText))
    return hits
  }

  /** 源码引用的模块名：import / export-from / require(...) */
  function moduleSpecifiers(sourceText: string): string[] {
    const mods: string[] = []
    const visit = (node: ts.Node): void => {
      if (
        (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
        node.moduleSpecifier !== undefined &&
        ts.isStringLiteralLike(node.moduleSpecifier)
      ) {
        mods.push(node.moduleSpecifier.text)
      } else if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'require' &&
        node.arguments.length > 0 &&
        ts.isStringLiteralLike(node.arguments[0])
      ) {
        mods.push(node.arguments[0].text)
      }
      ts.forEachChild(node, visit)
    }
    visit(parse(sourceText))
    return mods
  }

  it('扫描器自检：字符串里的中文会被检出，注释里的中文不会；import 与 require 都能识别', () => {
    expect(cjkStrings('const a = "中文" // 注释里的中文不算')).toEqual(['中文'])
    expect(cjkStrings('// 只有注释中文\nconst b = `模板${x}静态中文`')).toEqual(['模板', '静态中文'])
    expect(cjkStrings("const c = 'ascii' /* 中文 */")).toEqual([])
    expect(moduleSpecifiers("import a from 'electron'\nconst b = require('electron')")).toEqual([
      'electron',
      'electron'
    ])
  })

  it('desktop-notify.ts 的字符串里没有 CJK（文案一律经 translate 取字典）', () => {
    expect(cjkStrings(readFileSync(IMPL_SOURCE, 'utf8'))).toEqual([])
  })

  it('desktop-notify.ts 不 import electron（构造期零 Electron API 触碰；适配由 main.ts 注入）', () => {
    const mods = moduleSpecifiers(readFileSync(IMPL_SOURCE, 'utf8'))
    expect(mods.some((m) => m === 'electron' || m.startsWith('electron/'))).toBe(false)
  })
})
