import './test-setup'
import type { ReactElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { ShortcutHost } from './components/ShortcutHost'
import { TerminalPanel, terminalCache } from './components/TerminalPanel'
import { SshConsoleView } from './components/SshConsoleView'
import { resetEscapeStackForTest } from './hooks/escape-stack'
import { initListeners, useAppStore } from './store'
import { installCwbMock, makeConnection, makeProject, makeTask } from './test-helpers'
import type { CwbApiMock } from './test-helpers'

/**
 * S7b（v2.3.0）：终端内拦截——向真实 xterm 的隐藏文本域派发 keydown，经 attachCustomKeyEventHandler
 * 里查注册表的那一处拦截（确认单 2.1 / 2.2）。
 *
 * 字节断言的两条纪律（否则「PTY 没有收到字节」可能是假绿）：
 * - xterm 生成字节靠 ev.keyCode（jsdom 合成事件缺省为 0 → 什么都不发），所以凡断言字节的用例都带 keyCode；
 * - 同一份夹具里放一条阳性对照（表外键照常送到 PTY），证明 xterm → PTY 这条管道是通的。
 */
const project = makeProject({ id: 'pt', name: 'TermProj' })
const IDS = ['t1', 't2', 't3']
const tasks = IDS.map((id) => makeTask({ id, projectId: 'pt', name: id, status: 'running' }))

beforeEach(() => {
  useAppStore.setState({
    projects: [project],
    tasks,
    openTaskIds: [...IDS],
    activeTaskId: 't1',
    paletteOpen: false,
    shortcutSheetOpen: false,
    overlayDepth: 0,
    searchOpen: false,
    // SSH 一族也要复位：统一 tab 序列含 SSH 虚拟 tab，上一条用例的残留会改变 Ctrl+Tab 的落点
    gitPanel: null,
    gitActive: false,
    reviewState: null,
    reviewActive: false,
    connections: [],
    connectionStates: {},
    sshActive: false,
    sshConsoleCid: null,
    sshOpenCids: [],
    sshDeadCids: [],
    sshSessionDead: false,
    sshBootVeiling: [],
    sshBootOkCids: []
  })
})
afterEach(() => {
  cleanup()
  resetEscapeStackForTest()
  for (const t of terminalCache.values()) t.dispose()
  terminalCache.clear()
})

/**
 * 只挂终端面板（不经 App——不依赖并行子任务正在改的 TabBar）：3 个任务 tab，t1 在前台。
 * extra 与面板同级一并挂上（宿主的单次分发用例用）。
 */
async function mountPanel(extra?: ReactElement): Promise<CwbApiMock> {
  const api = installCwbMock({ projects: [project], tasks })
  render(
    <>
      <TerminalPanel />
      {extra}
    </>
  )
  await waitFor(() => {
    for (const id of IDS) expect(terminalCache.get(id)).toBeDefined()
  })
  return api
}

function textareaOf(id: string): HTMLTextAreaElement {
  const ta = terminalCache.get(id)?.textarea
  if (!ta) throw new Error(`no xterm textarea for ${id}`)
  return ta
}

/** 向 xterm 的隐藏文本域派发 keydown（可取消、会冒泡）并返回事件——事后读 defaultPrevented */
function press(el: Element, init: KeyboardEventInit): KeyboardEvent {
  const ev = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
  act(() => {
    el.dispatchEvent(ev)
  })
  return ev
}

const activeTaskId = (): string | null => useAppStore.getState().activeTaskId

describe('任务终端（TerminalPanel）：白名单键在 xterm 自定义按键处理器里被拦截', () => {
  it('Ctrl+Tab → 切到下一个 tab（活动任务变了），PTY 没有收到字节；事件被取消且不再冒泡到 window', async () => {
    const api = await mountPanel()
    const ta = textareaOf('t1')
    ta.focus()
    const windowSpy = vi.fn()
    window.addEventListener('keydown', windowSpy)
    expect(activeTaskId()).toBe('t1')

    const ev = press(ta, { key: 'Tab', code: 'Tab', ctrlKey: true, keyCode: 9 })

    expect(activeTaskId()).toBe('t2')
    expect(api.ptyWrite).not.toHaveBeenCalled() // 没有 \t 送进终端里的程序
    expect(ev.defaultPrevented).toBe(true) // 显式 preventDefault（xterm 丢弃处理器的返回值）
    expect(windowSpy).not.toHaveBeenCalled() // 显式 stopPropagation：窗口级监听收不到被消费的键
    window.removeEventListener('keydown', windowSpy)
  })

  it('对照：表外键（Ctrl+N）照常送到 PTY——证明上面「没有字节」不是因为管道不通', async () => {
    const api = await mountPanel()
    const ta = textareaOf('t1')
    ta.focus()
    press(ta, { key: 'n', code: 'KeyN', ctrlKey: true, keyCode: 78 })
    await waitFor(() => expect(api.ptyWrite).toHaveBeenCalledWith('t1', '\x0e'))
    expect(activeTaskId()).toBe('t1')
  })

  it('Ctrl+3 → 第 3 个 tab（白名单：不向 TUI 发 ESC）；Ctrl+Shift+Tab → 上一个；Ctrl+9 越界不变', async () => {
    const api = await mountPanel()
    press(textareaOf('t1'), { key: '3', code: 'Digit3', ctrlKey: true, keyCode: 51 })
    expect(activeTaskId()).toBe('t3')
    expect(api.ptyWrite).not.toHaveBeenCalled() // 没有 \x1b 送进终端里的程序

    press(textareaOf('t3'), { key: 'Tab', code: 'Tab', ctrlKey: true, shiftKey: true, keyCode: 9 })
    expect(activeTaskId()).toBe('t2')
    press(textareaOf('t2'), { key: '9', code: 'Digit9', ctrlKey: true, keyCode: 57 })
    expect(activeTaskId()).toBe('t2') // 只有 3 个 tab
    expect(api.ptyWrite).not.toHaveBeenCalled()
  })

  it('Ctrl+K → 打开命令面板、Ctrl+/ → 打开快捷键一览：都不向 PTY 送字节，且两者互斥', async () => {
    const api = await mountPanel()
    const ta = textareaOf('t1')
    ta.focus()
    press(ta, { key: 'k', code: 'KeyK', ctrlKey: true, keyCode: 75 })
    expect(useAppStore.getState().paletteOpen).toBe(true)
    expect(api.ptyWrite).not.toHaveBeenCalled() // 没有 \x0b 送进终端里的程序

    press(ta, { key: '/', code: 'Slash', ctrlKey: true, keyCode: 191 })
    expect(useAppStore.getState().paletteOpen).toBe(false)
    expect(useAppStore.getState().shortcutSheetOpen).toBe(true)
    expect(api.ptyWrite).not.toHaveBeenCalled()
  })

  it('有浮层打开（overlayDepth > 0）时 Ctrl+K 不拦：命令面板不再叠一层，键照常交给终端里的程序', async () => {
    const api = await mountPanel()
    useAppStore.setState({ overlayDepth: 1 })
    const ta = textareaOf('t1')
    ta.focus()
    press(ta, { key: 'k', code: 'KeyK', ctrlKey: true, keyCode: 75 })
    expect(useAppStore.getState().paletteOpen).toBe(false)
    await waitFor(() => expect(api.ptyWrite).toHaveBeenCalledWith('t1', '\x0b'))
  })

  it('输入法组合期不拦（isComposing）、退路键 Ctrl+Shift+P 默认停用——命令面板都不打开', async () => {
    const api = await mountPanel()
    const ta = textareaOf('t1')
    ta.focus()
    press(ta, { key: 'k', code: 'KeyK', ctrlKey: true, keyCode: 75, isComposing: true })
    expect(useAppStore.getState().paletteOpen).toBe(false)
    // 组合中的键原样交给终端里的程序
    await waitFor(() => expect(api.ptyWrite).toHaveBeenCalledWith('t1', '\x0b'))
    vi.mocked(api.ptyWrite).mockClear()

    press(ta, { key: 'P', code: 'KeyP', ctrlKey: true, shiftKey: true, keyCode: 80 })
    expect(useAppStore.getState().paletteOpen).toBe(false)
    expect(api.ptyWrite).not.toHaveBeenCalled() // Ctrl+Shift+P 本就不产生字节
  })
})

describe('纯 SSH 终端（SshConsoleView）：与任务终端共用同一张白名单', () => {
  /** 一台已连接的 SSH 终端在前台（任务 tab t1..t3 开着） */
  async function mountSsh(): Promise<CwbApiMock> {
    const conn = makeConnection({ id: 'c1', name: 'VM-Dev', kind: 'ssh' })
    const api = installCwbMock({ projects: [project], tasks, connections: [conn] })
    useAppStore.setState({
      connections: [conn],
      connectionStates: { c1: { state: 'connected' } },
      sshOpenCids: ['c1'],
      sshConsoleCid: 'c1',
      sshDeadCids: [],
      sshSessionDead: false,
      sshBootVeiling: [],
      sshBootOkCids: [],
      sshActive: true
    })
    render(<SshConsoleView connectionId="c1" />)
    await waitFor(() => expect(document.querySelector('.ssh-term-host textarea')).not.toBeNull())
    return api
  }

  const sshTextarea = (): HTMLTextAreaElement =>
    document.querySelector('.ssh-term-host textarea') as HTMLTextAreaElement

  it('Ctrl+Tab → 切到统一序列里的下一个 tab（SSH 在任务之后 → 环绕到第 1 个任务），shell 没有收到字节', async () => {
    const api = await mountSsh()
    const ta = sshTextarea()
    ta.focus()
    const windowSpy = vi.fn()
    window.addEventListener('keydown', windowSpy)

    const ev = press(ta, { key: 'Tab', code: 'Tab', ctrlKey: true, keyCode: 9 })

    expect(useAppStore.getState().sshActive).toBe(false)
    expect(activeTaskId()).toBe('t1')
    expect(api.writeSshShell).not.toHaveBeenCalled() // 没有 \t 送进远端 shell
    expect(ev.defaultPrevented).toBe(true)
    expect(windowSpy).not.toHaveBeenCalled()
    window.removeEventListener('keydown', windowSpy)
  })

  it('对照：表外键（Ctrl+N）照常送到 shell——管道是通的', async () => {
    const api = await mountSsh()
    const ta = sshTextarea()
    ta.focus()
    press(ta, { key: 'n', code: 'KeyN', ctrlKey: true, keyCode: 78 })
    await waitFor(() => expect(api.writeSshShell).toHaveBeenCalledWith('c1', '\x0e'))
    expect(useAppStore.getState().sshActive).toBe(true)
  })

  it('Ctrl+K → 打开命令面板，shell 没有收到字节', async () => {
    const api = await mountSsh()
    const ta = sshTextarea()
    ta.focus()
    press(ta, { key: 'k', code: 'KeyK', ctrlKey: true, keyCode: 75 })
    expect(useAppStore.getState().paletteOpen).toBe(true)
    expect(api.writeSshShell).not.toHaveBeenCalled() // 没有 \x0b 送进远端 shell
  })
})

const CTRL_K: KeyboardEventInit = { key: 'k', code: 'KeyK', ctrlKey: true, keyCode: 75 }
const CTRL_SLASH: KeyboardEventInit = { key: '/', code: 'Slash', ctrlKey: true, keyCode: 191 }

describe('快捷键宿主（ShortcutHost）：单次分发与页面级分发', () => {
  it('单次分发：同时挂真实 TerminalPanel 与宿主时，白名单键的动作恰被触发一次', async () => {
    const api = await mountPanel(<ShortcutHost />)
    const ta = textareaOf('t1')
    ta.focus()
    // 把 store 动作换成计数包装（内部仍调原动作）——分发了两次这里会看到 2
    const realCycleTab = useAppStore.getState().cycleTab
    const cycleTab = vi.fn((dir: 1 | -1) => realCycleTab(dir))
    act(() => useAppStore.setState({ cycleTab }))
    try {
      press(ta, { key: 'Tab', code: 'Tab', ctrlKey: true, keyCode: 9 })
      expect(cycleTab).toHaveBeenCalledTimes(1)
      expect(cycleTab).toHaveBeenCalledWith(1)
      expect(activeTaskId()).toBe('t2') // 分发两次的话会落到 t3
      expect(api.ptyWrite).not.toHaveBeenCalled()
    } finally {
      act(() => useAppStore.setState({ cycleTab: realCycleTab }))
    }
  })

  it('单次分发（开浮层的键）：终端里 Ctrl+K → 宿主渲染出恰好一个命令面板；Esc 关闭后焦点回到终端', async () => {
    const api = await mountPanel(<ShortcutHost />)
    const ta = textareaOf('t1')
    ta.focus()
    press(ta, CTRL_K)
    expect(screen.getAllByTestId('command-palette')).toHaveLength(1)
    expect(api.ptyWrite).not.toHaveBeenCalled()

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByTestId('command-palette')).toBeNull()
    expect(useAppStore.getState().paletteOpen).toBe(false)
    expect(document.activeElement).toBe(ta) // 面板记到的「打开前元素」是终端
  })

  it('页面级分发经宿主的 window 监听：焦点在终端之外时 Ctrl+K / Ctrl+/ 打开对应浮层并取消事件；有浮层时不分发；卸载后不再分发', () => {
    installCwbMock()
    const { unmount } = render(<ShortcutHost />)
    const pressOnPage = (init: KeyboardEventInit): KeyboardEvent => {
      const ev = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init })
      act(() => {
        document.body.dispatchEvent(ev)
      })
      return ev
    }

    expect(pressOnPage(CTRL_K).defaultPrevented).toBe(true)
    expect(screen.getAllByTestId('command-palette')).toHaveLength(1)
    expect(pressOnPage(CTRL_SLASH).defaultPrevented).toBe(true) // 互斥：面板换成一览
    expect(screen.queryByTestId('command-palette')).toBeNull()
    expect(screen.getAllByTestId('shortcut-sheet')).toHaveLength(1)

    // 有浮层打开（规则③）：不分发、不取消事件
    act(() => useAppStore.setState({ paletteOpen: false, shortcutSheetOpen: false, overlayDepth: 1 }))
    expect(pressOnPage(CTRL_K).defaultPrevented).toBe(false)
    expect(useAppStore.getState().paletteOpen).toBe(false)

    act(() => useAppStore.setState({ overlayDepth: 0 }))
    unmount()
    pressOnPage(CTRL_K)
    expect(useAppStore.getState().paletteOpen).toBe(false) // 监听已摘
  })

  it('装配链路（initListeners 维护 overlayDepth）：面板入 Esc 栈 → overlayDepth=1 → 终端上再按 Ctrl+/ 不叠一层；Esc 关闭后归 0、焦点回到终端', async () => {
    const api = await mountPanel(<ShortcutHost />)
    // 真实装配里 overlayDepth 由 initListeners 订阅 Esc 栈得出（App 挂载时调）；这里手动接上同一订阅
    const dispose = initListeners()
    try {
      const ta = textareaOf('t1')
      ta.focus()
      expect(useAppStore.getState().overlayDepth).toBe(0)

      press(ta, CTRL_K)
      await screen.findByTestId('command-palette')
      expect(useAppStore.getState().overlayDepth).toBe(1)

      // 面板开着时在终端上再按 Ctrl+/：规则③——不再叠一层，键原样放行（事件未被取消）
      const ev = press(ta, CTRL_SLASH)
      expect(ev.defaultPrevented).toBe(false)
      expect(useAppStore.getState().shortcutSheetOpen).toBe(false)
      expect(api.ptyWrite).not.toHaveBeenCalled() // Ctrl+/ 本就不产生字节；这里只看开合与事件

      fireEvent.keyDown(document, { key: 'Escape' })
      await waitFor(() => expect(screen.queryByTestId('command-palette')).toBeNull())
      expect(useAppStore.getState().overlayDepth).toBe(0)
      expect(document.activeElement).toBe(ta)
    } finally {
      dispose()
    }
  })
})
