import './test-setup'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { translate } from '../../shared/i18n'
import { CommandPalette } from './components/CommandPalette'
import { ShortcutSheet } from './components/ShortcutSheet'
import { escapeStackSize, resetEscapeStackForTest } from './hooks/escape-stack'
import { TERMINAL_TAG_KEY, dispatchTerminalShortcut, sheetRows } from './shortcuts'
import { useAppStore } from './store'
import { installCwbMock } from './test-helpers'

/**
 * S7b（v2.3.0）：「快捷键一览」——角色与标签 / 三种标签 / Esc 关闭并还原焦点 / 与命令面板互斥
 * （确认单 2.12 / 2.13）。文案一律读字典比对（不手写期望串）；断言用原生匹配器。
 */

const t = (key: Parameters<typeof translate>[1]): string => translate('zh', key)

/** 「打开一览前焦点所在」的替身：挂在 body 上并聚焦的按钮 */
function mountFocusedTrigger(): HTMLButtonElement {
  const trigger = document.createElement('button')
  trigger.setAttribute('data-sheet-trigger', '')
  document.body.appendChild(trigger)
  trigger.focus()
  return trigger
}

const key = (init: KeyboardEventInit): KeyboardEvent => new KeyboardEvent('keydown', init)

beforeEach(() => {
  installCwbMock()
  useAppStore.setState({ paletteOpen: false, shortcutSheetOpen: false, overlayDepth: 0 })
})
afterEach(() => {
  cleanup()
  resetEscapeStackForTest()
})

describe('ShortcutSheet（快捷键一览）', () => {
  it('受 shortcutSheetOpen 控制：关闭时不渲染、不入 Esc 栈；打开后角色 / 可访问名称 / 测试锚齐备，焦点移入', () => {
    render(<ShortcutSheet />)
    expect(screen.queryByTestId('shortcut-sheet')).toBeNull()
    expect(escapeStackSize()).toBe(0)

    act(() => useAppStore.setState({ shortcutSheetOpen: true }))

    const dialog = screen.getByTestId('shortcut-sheet')
    expect(dialog.getAttribute('role')).toBe('dialog')
    expect(dialog.getAttribute('aria-label')).toBe(t('sheet.title'))
    expect(escapeStackSize()).toBe(1) // 经 useEscapeClose 入栈——overlayDepth 据此成立
    expect(dialog.contains(document.activeElement)).toBe(true) // 打开即焦点移入

    act(() => useAppStore.setState({ shortcutSheetOpen: false }))
    expect(screen.queryByTestId('shortcut-sheet')).toBeNull()
    expect(escapeStackSize()).toBe(0) // 关闭后栈里不留幽灵记录
  })

  it('三列：快捷键 / 功能 / 终端聚焦时；行与注册表数据逐行一致，三种标签各有出现', () => {
    useAppStore.setState({ shortcutSheetOpen: true })
    render(<ShortcutSheet />)

    const table = within(screen.getByTestId('shortcut-sheet')).getByRole('table')
    expect(within(table).getAllByRole('columnheader').map((h) => h.textContent)).toEqual([
      t('sheet.colKey'),
      t('sheet.colAction'),
      t('sheet.colTerminal')
    ])

    const rows = within(table).getAllByRole('row').slice(1)
    const data = sheetRows()
    expect(rows).toHaveLength(data.length)
    expect(rows.map((r) => r.getAttribute('data-shortcut-id'))).toEqual(data.map((r) => r.key))
    for (let i = 0; i < data.length; i++) {
      const row = data[i]
      const cells = within(rows[i]).getAllByRole('cell')
      expect(cells).toHaveLength(3)
      expect(cells[0].textContent).toBe(row.combo) // 键帽拼起来 = 注册表的 combo
      expect(cells[1].textContent).toBe(t(row.labelKey)) // 功能文案取自字典
      const tag = cells[2].querySelector('.ssheet-tag')
      expect(tag?.getAttribute('data-tag')).toBe(row.tag)
      expect(tag?.textContent).toBe(t(TERMINAL_TAG_KEY[row.tag]))
    }

    // 末行说明（成句文案）：表外的组合键在终端聚焦时不劫持（交给终端里的程序）
    const rest = rows.find((r) => r.getAttribute('data-shortcut-id') === 'others')
    expect(rest).toBeDefined()
    expect(within(rest!).getAllByRole('cell').map((c) => c.textContent)).toEqual([
      '…',
      t('sheet.passHint'),
      t('sheet.tagPass')
    ])

    // 三种标签各有出现
    for (const tag of ['active', 'pass', 'internal'] as const) {
      expect(table.querySelectorAll(`.ssheet-tag[data-tag="${tag}"]`).length).toBeGreaterThan(0)
    }
    // 默认停用的退路键不进一览（显示的话也不能标成「生效」）
    expect(table.textContent).not.toContain('Ctrl+Shift+P')
  })

  it('Esc 经 Esc 栈关闭，焦点还原到打开前的元素', () => {
    render(<ShortcutSheet />)
    const trigger = mountFocusedTrigger()
    expect(document.activeElement).toBe(trigger)
    act(() => useAppStore.setState({ shortcutSheetOpen: true }))
    expect(document.activeElement).not.toBe(trigger) // 焦点确实移进来了——下面的「还原」才是真动作

    fireEvent.keyDown(document, { key: 'Escape' })

    expect(useAppStore.getState().shortcutSheetOpen).toBe(false)
    expect(screen.queryByTestId('shortcut-sheet')).toBeNull()
    expect(document.activeElement).toBe(trigger)
    expect(escapeStackSize()).toBe(0)
  })

  it('打开前的元素已不在文档里：关闭不抛错，也不把焦点塞给游离节点', () => {
    render(<ShortcutSheet />)
    const trigger = mountFocusedTrigger()
    act(() => useAppStore.setState({ shortcutSheetOpen: true }))
    trigger.remove()
    expect(() => fireEvent.keyDown(document, { key: 'Escape' })).not.toThrow()
    expect(useAppStore.getState().shortcutSheetOpen).toBe(false)
    expect(document.activeElement).toBe(document.body)
  })

  it('关闭按钮与遮罩都能关；Tab 不把焦点带出一览', () => {
    render(<ShortcutSheet />)
    const trigger = mountFocusedTrigger()
    act(() => useAppStore.setState({ shortcutSheetOpen: true }))
    const dialog = () => screen.getByTestId('shortcut-sheet')
    const closeButton = () => within(dialog()).getByRole('button', { name: t('common.close') })

    // 一览里只有关闭按钮一个可聚焦控件：Tab 拦下（preventDefault）并留在面板里。
    // jsdom 不实现 Tab 的默认焦点导航——只看 activeElement 是假绿，必须同时看事件有没有被取消
    closeButton().focus()
    expect(fireEvent.keyDown(closeButton(), { key: 'Tab' })).toBe(false)
    expect(document.activeElement).toBe(closeButton())
    expect(useAppStore.getState().shortcutSheetOpen).toBe(true)

    fireEvent.click(closeButton())
    expect(useAppStore.getState().shortcutSheetOpen).toBe(false)
    expect(document.activeElement).toBe(trigger)

    act(() => useAppStore.setState({ shortcutSheetOpen: true }))
    const scrim = document.querySelector('.ssheet-scrim')
    if (scrim === null) throw new Error('shortcut sheet has no scrim')
    fireEvent.mouseDown(scrim)
    expect(useAppStore.getState().shortcutSheetOpen).toBe(false)
    expect(document.activeElement).toBe(trigger)
  })

  it('输入法组合期的 Esc 不当作关闭（Esc 栈的既定口径）', () => {
    render(<ShortcutSheet />)
    act(() => useAppStore.setState({ shortcutSheetOpen: true }))
    fireEvent.keyDown(document, { key: 'Escape', isComposing: true })
    expect(useAppStore.getState().shortcutSheetOpen).toBe(true)
  })
})

describe('与命令面板互斥（打开一个先关另一个；同一时刻只存在一个）', () => {
  it('一览开着时打开命令面板 → 一览关；命令面板开着时打开一览 → 面板关；Esc 栈深度始终为 1', () => {
    render(
      <>
        <CommandPalette />
        <ShortcutSheet />
      </>
    )
    act(() => useAppStore.setState({ shortcutSheetOpen: true }))
    expect(screen.getByTestId('shortcut-sheet')).toBeDefined()
    expect(escapeStackSize()).toBe(1)

    act(() => {
      dispatchTerminalShortcut(key({ key: 'k', code: 'KeyK', ctrlKey: true }))
    })
    expect(screen.queryByTestId('shortcut-sheet')).toBeNull()
    expect(screen.getByTestId('command-palette')).toBeDefined()
    expect(escapeStackSize()).toBe(1)

    act(() => {
      dispatchTerminalShortcut(key({ key: '/', code: 'Slash', ctrlKey: true }))
    })
    expect(screen.queryByTestId('command-palette')).toBeNull()
    expect(screen.getByTestId('shortcut-sheet')).toBeDefined()
    expect(escapeStackSize()).toBe(1)

    // Esc 只关最上层的一览；先前的命令面板已被互斥关掉，不会被一起带出来
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByTestId('shortcut-sheet')).toBeNull()
    expect(screen.queryByTestId('command-palette')).toBeNull()
    expect(escapeStackSize()).toBe(0)
  })

  it('命令面板里执行「快捷键一览」→ 一览挂载；一览关闭后焦点回到真正的原点（不是面板里那个输入框）', () => {
    render(
      <>
        <CommandPalette />
        <ShortcutSheet />
      </>
    )
    const trigger = mountFocusedTrigger()
    act(() => useAppStore.setState({ paletteOpen: true }))
    fireEvent.change(screen.getByRole('combobox'), { target: { value: '>' } })
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'End' })
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter' })

    expect(useAppStore.getState().paletteOpen).toBe(false)
    const dialog = screen.getByTestId('shortcut-sheet')
    expect(dialog.contains(document.activeElement)).toBe(true)

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByTestId('shortcut-sheet')).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })
})
