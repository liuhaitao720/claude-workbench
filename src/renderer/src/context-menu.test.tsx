/// <reference types="node" />
import './test-setup'
// css 契约断言走 node fs 直读（vitest 对 css 导入一律 no-op，见 theme.test.tsx 同款说明）
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRef } from 'react'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { MENU_WIDTH, SidebarMenu } from './components/SidebarMenu'
import type { MenuItemDef } from './components/SidebarMenu'
import { pushEscape, resetEscapeStackForTest } from './hooks/escape-stack'

/**
 * SidebarMenu 菜单契约（v2.3.0 确认单 4.20–4.22 / 4.26）：
 * 分隔线 / 禁用 / 勾选 / 图标 / 提示 + 宽度与定位一致 + Esc 栈让位（2.12）。
 */

const here = dirname(fileURLToPath(import.meta.url))
/** 读样式表并剥掉注释——注释里引用的色值示例不算「写死颜色」 */
const readCss = (rel: string): string =>
  readFileSync(join(here, rel), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
const menuCss = readCss('styles/context-menu.css')
const rootTokens = /:root\s*\{([^}]*)\}/.exec(readCss('styles.css'))?.[1] ?? ''

const noop = (): void => {}

/** 挂菜单：给固定锚点（定位确定、不依赖 ref 矩形），返回菜单根与 onClose spy */
function mount(items: MenuItemDef[], anchor: { x: number; y: number } = { x: 10, y: 10 }) {
  const onClose = vi.fn()
  render(
    <SidebarMenu
      triggerRef={createRef<HTMLButtonElement>()}
      items={items}
      onClose={onClose}
      anchor={anchor}
    />
  )
  const menu = screen.getByRole('menu')
  return { menu, onClose }
}

beforeEach(() => resetEscapeStackForTest())
afterEach(() => {
  cleanup()
  resetEscapeStackForTest() // pushEscape 会挂 document 监听，不复位会串到后面的用例
})

describe('条目与分隔线', () => {
  it('条目有 role="menuitem"；菜单根 role="menu"', () => {
    const { menu } = mount([
      { label: '新建任务', onClick: noop },
      { label: '重命名', onClick: noop },
      { label: '删除', onClick: noop, danger: true }
    ])
    const items = within(menu).getAllByRole('menuitem')
    expect(items).toHaveLength(3)
    for (const it of items) expect(it.tagName).toBe('BUTTON')
    expect(within(menu).getByRole('menuitem', { name: '删除' }).className).toBe('ctx-menu-item danger')
  })

  it("'-' 渲染为 role=\"separator\" 且不是 menuitem；相邻 / 首尾的分隔线各自渲染", () => {
    const { menu } = mount([
      '-',
      { label: '打开', onClick: noop },
      '-',
      { label: '删除', onClick: noop, danger: true },
      '-'
    ])
    const seps = within(menu).getAllByRole('separator')
    expect(seps).toHaveLength(3)
    for (const s of seps) expect(s.getAttribute('role')).not.toBe('menuitem')
    const items = within(menu).getAllByRole('menuitem')
    expect(items).toHaveLength(2)
    // 4.22：危险项在分隔线下方
    expect(items[1].textContent).toBe('删除')
    expect(seps[1].compareDocumentPosition(items[1]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })
})

describe('禁用 / 勾选 / 图标 / 提示', () => {
  it('disabled：aria-disabled="true"、点击不触发 onClick、菜单不关；兄弟可用项照常触发', () => {
    const onDisabled = vi.fn()
    const onEnabled = vi.fn()
    const { menu, onClose } = mount([
      { label: '粘贴', onClick: onDisabled, disabled: true },
      { label: '复制', onClick: onEnabled }
    ])
    const disabled = within(menu).getByRole('menuitem', { name: '粘贴' })
    const enabled = within(menu).getByRole('menuitem', { name: '复制' })
    expect(disabled.getAttribute('aria-disabled')).toBe('true')
    expect(disabled.hasAttribute('disabled')).toBe(false) // 不用原生 disabled：仍可聚焦、读屏可发现
    expect(enabled.getAttribute('aria-disabled')).toBeNull()

    fireEvent.click(disabled)
    expect(onDisabled).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByRole('menu')).toBeDefined() // 菜单还开着（同原生菜单）

    fireEvent.click(enabled)
    expect(onEnabled).toHaveBeenCalledTimes(1) // 点击确实能到达处理器——上面的「不触发」不是假绿
  })

  it('checked：左侧图标槽出现对勾；未勾选（checked: false）显示自己的图标', () => {
    const { menu } = mount([
      { label: '跳过权限确认', onClick: noop, checked: true },
      { label: '删除', onClick: noop, checked: false, icon: 'trash' }
    ])
    // 两个条目都给了 checked → 都是开关项（menuitemcheckbox，见下一条用例）
    const [on, off] = within(menu).getAllByRole('menuitemcheckbox')
    expect(on.querySelector('.ctx-menu-icon svg')?.getAttribute('data-icon')).toBe('check')
    expect(off.querySelector('.ctx-menu-icon svg')?.getAttribute('data-icon')).toBe('trash')
  })

  it('checked 与 icon 同给时对勾优先：槽内只有一个图标且是对勾', () => {
    const { menu } = mount([{ label: 'x', onClick: noop, checked: true, icon: 'shield' }])
    const slot = within(menu).getAllByRole('menuitemcheckbox')[0].querySelector('.ctx-menu-icon')
    expect(slot?.querySelectorAll('svg')).toHaveLength(1)
    expect(slot?.querySelector('svg')?.getAttribute('data-icon')).toBe('check')
  })

  it('开关态读屏可感知：给了 checked 的条目是 menuitemcheckbox 且 aria-checked 跟随；没给 checked 的保持 menuitem、不带 aria-checked', () => {
    const onOff = vi.fn()
    const { menu } = mount([
      { label: '开', onClick: noop, checked: true },
      { label: '关', onClick: onOff, checked: false },
      { label: '普通', onClick: noop }
    ])
    // 两种角色各取各的、互不混入——读屏据此播报「已勾选 / 未勾选」
    const toggles = within(menu).getAllByRole('menuitemcheckbox')
    expect(toggles.map((el) => el.textContent)).toEqual(['开', '关'])
    expect(toggles[0].getAttribute('aria-checked')).toBe('true')
    expect(toggles[1].getAttribute('aria-checked')).toBe('false') // 显式 false 也要落到属性上
    expect(within(menu).getAllByRole('menuitem').map((el) => el.textContent)).toEqual(['普通'])
    const plain = within(menu).getByRole('menuitem', { name: '普通' })
    expect(plain.getAttribute('aria-checked')).toBeNull()
    expect(within(menu).queryByRole('menuitemcheckbox', { name: '普通' })).toBeNull()
    // 开关项照样按名称精确可取、点击照常触发——上面的角色断言不是靠「条目没渲染出来」蒙对的
    fireEvent.click(within(menu).getByRole('menuitemcheckbox', { name: '关' }))
    expect(onOff).toHaveBeenCalledTimes(1)
  })

  it('hint：文本存在；aria-hidden——不进 menuitem 的可访问名称', () => {
    const { menu } = mount([{ label: '打开', onClick: noop, hint: 'Ctrl+K' }])
    const item = within(menu).getByRole('menuitem', { name: '打开' }) // 精确名称仍可用
    const hint = within(item).getByText('Ctrl+K')
    expect(hint.className).toBe('ctx-menu-hint')
    expect(hint.getAttribute('aria-hidden')).toBe('true')
  })

  it('icon：渲染出 svg（内联图标集），不进可访问名称', () => {
    const { menu } = mount([{ label: '复制', onClick: noop, icon: 'copy' }])
    const item = within(menu).getByRole('menuitem', { name: '复制' })
    const svg = item.querySelector('.ctx-menu-icon svg')
    expect(svg).toBeInstanceOf(SVGSVGElement)
    expect(svg?.getAttribute('data-icon')).toBe('copy')
    expect(svg?.getAttribute('aria-hidden')).toBe('true')
  })

  it('图标槽固定宽度：每个条目都有槽，无图标 / 未勾选的槽为空——文字起点一致', () => {
    const { menu } = mount([
      { label: '有图标', onClick: noop, icon: 'copy' },
      { label: '无图标', onClick: noop }
    ])
    const [a, b] = within(menu).getAllByRole('menuitem')
    expect(a.querySelector('.ctx-menu-icon')).not.toBeNull()
    const emptySlot = b.querySelector('.ctx-menu-icon')
    expect(emptySlot).not.toBeNull()
    expect(emptySlot?.children.length).toBe(0)
    expect(b.textContent).toBe('无图标')
    expect(menuCss).toMatch(/\.ctx-menu-icon\s*\{[^}]*flex:\s*0 0 16px/)
  })
})

describe('宽度与定位', () => {
  it('MENU_WIDTH === 200，且 context-menu.css 的 .ctx-menu min-width 与之一致', () => {
    expect(MENU_WIDTH).toBe(200)
    const body = /\.ctx-menu\s*\{([^}]*)\}/.exec(menuCss)?.[1]
    expect(body).toBeDefined()
    const minWidth = Number(/min-width:\s*(\d+)px/.exec(body ?? '')?.[1])
    expect(minWidth).toBe(MENU_WIDTH)
  })

  it('定位按 MENU_WIDTH 收边：右缘锚点不溢出视口；下缘放不下则翻到锚点上方', () => {
    const anchor = { x: window.innerWidth - 10, y: window.innerHeight - 10 }
    const { menu } = mount([{ label: 'a', onClick: noop }], anchor)
    expect(menu.style.left).toBe(`${window.innerWidth - MENU_WIDTH - 4}px`)
    const top = Number.parseInt(menu.style.top, 10)
    expect(top).toBeLessThan(anchor.y)
    expect(top).toBeGreaterThanOrEqual(8)
  })
})

describe('点击与 Esc', () => {
  it('点击可用项：先关菜单再执行动作（动作可能开重命名 / 对话框）', () => {
    const onClick = vi.fn()
    const { menu, onClose } = mount([{ label: '重命名', onClick }])
    fireEvent.click(within(menu).getByRole('menuitem', { name: '重命名' }))
    expect(onClick).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onClose.mock.invocationCallOrder[0]).toBeLessThan(onClick.mock.invocationCallOrder[0])
  })

  it('Esc（Esc 栈为空）：关闭菜单', () => {
    const { onClose } = mount([{ label: 'a', onClick: noop }])
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('Esc 双层：栈顶浮层消费 Esc、菜单让位；出栈后 Esc 才关菜单', () => {
    const { onClose } = mount([{ label: 'a', onClick: noop }])
    const topClose = vi.fn()
    const pop = pushEscape(topClose) // 模拟栈顶浮层（如命令面板，经 useEscapeClose 入栈）
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(topClose).toHaveBeenCalledTimes(1)
    expect(onClose).not.toHaveBeenCalled()
    expect(screen.getByRole('menu')).toBeDefined() // 菜单还在

    pop() // 栈顶关闭并出栈
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(topClose).toHaveBeenCalledTimes(1) // 一次 Esc 只关最上层
  })
})

describe('context-menu.css 红线（fs 直读）', () => {
  it('颜色只用 :root 既有令牌，不写死', () => {
    expect(menuCss).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/)
    const used = [...menuCss.matchAll(/var\((--[\w-]+)/g)].map((m) => m[1])
    expect(used.length).toBeGreaterThan(0)
    for (const name of used) expect(rootTokens, name).toMatch(new RegExp(`${name}\\s*:`))
  })

  it('字号 ≥ 12px（6.3）', () => {
    const sizes = [...menuCss.matchAll(/font-size:\s*(\d+(?:\.\d+)?)px/g)].map((m) => Number(m[1]))
    expect(sizes.length).toBeGreaterThan(0)
    for (const px of sizes) expect(px).toBeGreaterThanOrEqual(12)
  })

  it('禁用态有独立规则：悬停不高亮', () => {
    expect(menuCss).toMatch(/\.ctx-menu-item\[aria-disabled='true'\]:hover\s*\{[^}]*background:\s*none/)
  })
})
