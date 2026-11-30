/**
 * 第 2 步 W1：xterm 宿主（新终端面共用；TerminalPanel/SshConsoleView 的迁移记插件化台账，design-r1）。
 * 职责：Terminal 实例 + fit/unicode11 + 主题联动（termFollowsTheme）+ ResizeObserver + 键入外送；
 * 数据写入由调用方经 handleRef.write（宿主不绑 IPC，保持 provider 中立，7.1）。
 */
import { useEffect, useRef } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import { terminalThemeFor, type EffectiveTheme } from '../theme'
import { useAppStore } from '../store'

export interface TermHostHandle {
  write: (data: string) => void
  focus: () => void
}

interface TermHostProps {
  onInput: (data: string) => void
  onResize: (cols: number, rows: number) => void
  handleRef?: (h: TermHostHandle | null) => void
}

function currentTerminalTheme(): EffectiveTheme {
  const s = useAppStore.getState()
  return s.termFollowsTheme ? s.effectiveTheme : 'dark'
}

function applyTermTheme(term: Terminal, el: HTMLElement): void {
  const t = terminalThemeFor(currentTerminalTheme())
  term.options.theme = t
  if (t.background !== undefined && t.foreground !== undefined) {
    el.style.setProperty('--cwb-term-bg', t.background)
    el.style.setProperty('--cwb-term-fg', t.foreground)
  }
}

export function TermHost(props: TermHostProps): React.JSX.Element {
  const divRef = useRef<HTMLDivElement | null>(null)
  const inputRef = useRef(props.onInput)
  inputRef.current = props.onInput
  const resizeRef = useRef(props.onResize)
  resizeRef.current = props.onResize
  const handleRefRef = useRef(props.handleRef)
  handleRefRef.current = props.handleRef
  const effectiveTheme = useAppStore((s) => s.effectiveTheme)
  const termFollowsTheme = useAppStore((s) => s.termFollowsTheme)
  const termRef = useRef<Terminal | null>(null)

  useEffect(() => {
    const el = divRef.current
    if (el === null) return
    const term = new Terminal({ cursorBlink: true, fontSize: 13, scrollback: 5000, allowProposedApi: true })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.loadAddon(new Unicode11Addon())
    term.open(el)
    applyTermTheme(term, el)
    try {
      fit.fit()
    } catch {
      /* 首帧尺寸未定 */
    }
    term.onData((d) => inputRef.current(d))
    const ro = new ResizeObserver(() => {
      try {
        fit.fit()
      } catch {
        return
      }
      resizeRef.current(term.cols, term.rows)
    })
    ro.observe(el)
    termRef.current = term
    handleRefRef.current?.({ write: (d) => term.write(d), focus: () => term.focus() })
    return () => {
      ro.disconnect()
      term.dispose()
      termRef.current = null
      handleRefRef.current?.(null)
    }
  }, [])

  useEffect(() => {
    const el = divRef.current
    const term = termRef.current
    if (el === null || term === null) return
    applyTermTheme(term, el)
  }, [effectiveTheme, termFollowsTheme])

  return <div ref={divRef} className="term-host" />
}
