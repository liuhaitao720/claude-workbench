/// <reference types="node" />
import './test-setup'
// CSS 契约断言走 node fs 直读（vitest 对 css 导入一律 no-op，见 context-menu.test.tsx 同款说明）
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { useState } from 'react'
import type { ReactElement, RefObject } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { ConfirmDialog } from './components/ConfirmDialog'
import type { ConfirmDialogProps } from './components/ConfirmDialog'
import { ProjectTree } from './components/ProjectTree'
import { escapeStackSize, resetEscapeStackForTest } from './hooks/escape-stack'
import { useAppStore } from './store'
import { installCwbMock, makeConnection, makeProject, makeTask } from './test-helpers'
import type { CwbApiMock } from './test-helpers'
import type { TaskRecord } from '../../shared/types'

/**
 * TaskRow 的渲染计数（memo 用例用）：每行恰好渲染一个 TaskStatusDot，包一层透明转发数它被调用了几次。
 * 平时不计数、纯转发（不影响其它用例）；只在 memo 用例里打开。vi.mock 会被提升到文件顶部，
 * 所以开关与计数器必须经 vi.hoisted 提供（与 command-palette.test 同款）。
 */
const dotRenders = vi.hoisted(() => ({ count: new Map<string, number>(), on: false }))
vi.mock('./components/TaskStatusDot', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./components/TaskStatusDot')>()
  return {
    ...actual,
    TaskStatusDot: (props: { task: TaskRecord }): ReactElement => {
      if (dotRenders.on) {
        dotRenders.count.set(props.task.id, (dotRenders.count.get(props.task.id) ?? 0) + 1)
      }
      return actual.TaskStatusDot(props)
    }
  }
})

/**
 * 右键菜单 + 二次确认（v2.3.0 确认单 4.20–4.24 / 4.26；效果图 design/workbench-shell-v1.html 第 4 页）。
 * 三块：通用 ConfirmDialog（4.24）→ 任务行右键（4.20 / 4.22 / 4.23 / 4.24）→ 项目行右键（4.21）。
 * 断言用原生匹配器（本仓库不引 jest-dom）。
 */

const here = dirname(fileURLToPath(import.meta.url))
/** 读样式表并剥掉注释——注释里引用的数值示例不算契约 */
const readCss = (rel: string): string =>
  readFileSync(join(here, rel), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
const confirmCss = readCss('styles/confirm-dialog.css')
const appCss = readCss('styles.css')
const paletteCss = readCss('styles/command-palette.css')
const rootTokens = /:root\s*\{([^}]*)\}/.exec(appCss)?.[1] ?? ''

/** 取某类选择器规则块里的 z-index；没写就是 NaN——后面的比较会响，不会静默变成 0 */
function zIndex(css: string, cls: string): number {
  const m = new RegExp(`\\${cls}\\s*\\{[^}]*z-index:\\s*(\\d+)`).exec(css)
  return Number(m?.[1])
}

const noop = (): void => {}

afterEach(() => {
  cleanup()
  resetEscapeStackForTest() // useEscapeClose 以挂载为单位入栈，不复位会串到后面的用例
  vi.restoreAllMocks()
})

// ── ConfirmDialog（通用二次确认，4.24）────────────────────────────────────

/** 挂对话框；外面放一个「打开前元素」，用来证明焦点确实被抢走、关闭后确实被还回去 */
function mountConfirm(over: Partial<ConfirmDialogProps> = {}) {
  const onConfirm = vi.fn()
  const onClose = vi.fn()
  render(
    <>
      <div tabIndex={-1} data-testid="opener">
        行
      </div>
      <ConfirmDialog title="标题 T" body="正文 B" onConfirm={onConfirm} onClose={onClose} {...over} />
    </>
  )
  const dlg = screen.getByRole('alertdialog')
  return {
    dlg,
    onConfirm,
    onClose,
    cancel: within(dlg).getByRole('button', { name: '取消' }),
    confirm: within(dlg).getByRole('button', { name: over.confirmLabel ?? '确认' })
  }
}

/** 宿主：按 open 挂 / 卸对话框——「关闭 = 卸载」是调用点的真实用法（ProjectTree 同款） */
function Host({ target }: { target?: RefObject<HTMLElement | null> }): ReactElement {
  const [open, setOpen] = useState(false)
  return (
    <>
      <div tabIndex={-1} ref={target as RefObject<HTMLDivElement | null> | undefined} data-testid="opener">
        行
      </div>
      {!open && (
        <button type="button" data-testid="open-btn" onClick={() => setOpen(true)}>
          open
        </button>
      )}
      {open && (
        <ConfirmDialog title="t" body="b" onClose={() => setOpen(false)} onConfirm={noop} returnFocusTo={target} />
      )}
    </>
  )
}

describe('ConfirmDialog：语义与外观', () => {
  it('role="alertdialog" + aria-modal；aria-labelledby 指向标题、aria-describedby 指向正文', () => {
    const { dlg } = mountConfirm()
    expect(dlg.getAttribute('aria-modal')).toBe('true')
    const titleId = dlg.getAttribute('aria-labelledby')
    expect(titleId).not.toBeNull()
    expect(document.getElementById(titleId ?? '')?.textContent).toBe('标题 T')
    const bodyId = dlg.getAttribute('aria-describedby')
    expect(document.getElementById(bodyId ?? '')?.textContent).toBe('正文 B')
    // 标题与正文都在对话框里（不是指到外头的同名元素）
    expect(within(dlg).getByText('标题 T')).toBeDefined()
    expect(within(dlg).getByText('正文 B')).toBeDefined()
  })

  it('按钮：「取消」在前、「确认」在后；缺省确认走危险样式，取消是普通按钮', () => {
    const { dlg, cancel, confirm } = mountConfirm()
    const buttons = within(dlg).getAllByRole('button')
    expect(buttons).toHaveLength(2)
    expect(buttons[0]).toBe(cancel)
    expect(buttons[1]).toBe(confirm)
    expect(cancel.className).toBe('btn')
    expect(confirm.className).toBe('btn danger')
  })

  it('danger=false → 确认用 primary 样式；confirmLabel 可自定义（缺省 common.confirm）', () => {
    const a = mountConfirm({ danger: false, confirmLabel: '删除' })
    const aConfirm = within(a.dlg).getByRole('button', { name: '删除' })
    expect(aConfirm.className).toBe('btn primary')
    cleanup()
    const b = mountConfirm()
    expect(within(b.dlg).getByRole('button', { name: '确认' }).className).toBe('btn danger')
  })
})

describe('ConfirmDialog：焦点', () => {
  it('打开时初始焦点落「取消」（默认动作）——是从别的元素真移过来的', () => {
    render(<Host />)
    const opener = screen.getByTestId('opener')
    opener.focus()
    expect(document.activeElement).toBe(opener)
    fireEvent.click(screen.getByTestId('open-btn'))
    const cancel = within(screen.getByRole('alertdialog')).getByRole('button', { name: '取消' })
    expect(document.activeElement).toBe(cancel)
  })

  it('Tab / Shift+Tab 在对话框内循环；两端的中间方向不拦截', () => {
    const { cancel, confirm } = mountConfirm()
    confirm.focus()
    fireEvent.keyDown(confirm, { key: 'Tab' })
    expect(document.activeElement).toBe(cancel) // 末 → 首

    fireEvent.keyDown(cancel, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(confirm) // 首 → 末

    // 反方向（首按 Tab、末按 Shift+Tab）交给浏览器默认行为：焦点在首/末、按键方向朝对话框内。
    // jsdom 不实现 Tab 的焦点迁移，所以「不拦截 + 焦点不动」正是预期；若这里被 preventDefault，
    // 键盘用户会被卡在取消按钮上到不了确认。真实键盘事件的目标就是聚焦元素——先聚焦再按键
    cancel.focus()
    const fwd = createEvent.keyDown(cancel, { key: 'Tab' })
    fireEvent(cancel, fwd)
    expect(fwd.defaultPrevented).toBe(false)
    expect(document.activeElement).toBe(cancel)
    confirm.focus()
    const back = createEvent.keyDown(confirm, { key: 'Tab', shiftKey: true })
    fireEvent(confirm, back)
    expect(back.defaultPrevented).toBe(false)
    expect(document.activeElement).toBe(confirm)
  })

  it('关闭后焦点回到 returnFocusTo 指向的元素；Esc 栈随之清空', () => {
    const target = { current: null as HTMLElement | null }
    render(<Host target={target} />)
    const opener = screen.getByTestId('opener')
    opener.focus()
    fireEvent.click(screen.getByTestId('open-btn'))
    expect(document.activeElement).not.toBe(opener) // 对话框确实抢走了焦点
    expect(escapeStackSize()).toBe(1)

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(escapeStackSize()).toBe(0)
    expect(document.activeElement).toBe(opener)
  })

  it('未给 returnFocusTo：焦点回到挂载时的活动元素', () => {
    render(<Host />)
    const opener = screen.getByTestId('opener')
    opener.focus()
    fireEvent.click(screen.getByTestId('open-btn'))
    expect(document.activeElement).not.toBe(opener)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(document.activeElement).toBe(opener)
  })

  it('打开前的元素已不在文档里：关闭不抛错，也不把焦点塞给游离节点', () => {
    // 非 React 管理的节点：直接从 DOM 摘掉不会和 React 的卸载打架（与 command-palette.test 同款）
    const stray = document.createElement('div')
    stray.tabIndex = -1
    document.body.appendChild(stray)
    stray.focus()
    const onClose = vi.fn()
    const { unmount } = render(
      <ConfirmDialog title="t" body="b" onClose={onClose} onConfirm={noop} returnFocusTo={{ current: stray }} />
    )
    expect(document.activeElement).not.toBe(stray) // 对话框确实抢走了焦点
    stray.remove()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1) // Esc 仍然可用
    expect(() => unmount()).not.toThrow() // 宿主从外部关
    expect(document.activeElement).toBe(document.body)
  })
})

describe('ConfirmDialog：关闭与确认', () => {
  it('Esc（经 useEscapeClose）= 取消：只调 onClose，不调 onConfirm；随后点「确认」确实能触发（否定断言的阳性对照）', () => {
    const { confirm, onConfirm, onClose } = mountConfirm()
    expect(escapeStackSize()).toBe(1)
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onConfirm).not.toHaveBeenCalled()

    fireEvent.click(confirm)
    expect(onConfirm).toHaveBeenCalledTimes(1)
  })

  it('点「确认」：先 onClose 再 onConfirm（动作可以接着开下一个浮层）', () => {
    const { confirm, onConfirm, onClose } = mountConfirm()
    fireEvent.click(confirm)
    expect(onConfirm).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onClose.mock.invocationCallOrder[0]).toBeLessThan(onConfirm.mock.invocationCallOrder[0])
  })

  it('点「取消」只调 onClose；点遮罩空白关闭；点对话框盒内不关闭', () => {
    const { dlg, cancel, onConfirm, onClose } = mountConfirm()
    fireEvent.click(cancel)
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onConfirm).not.toHaveBeenCalled()

    fireEvent.mouseDown(dlg)
    expect(onClose).toHaveBeenCalledTimes(1) // 盒内按下不算关闭
    fireEvent.mouseDown(dlg.parentElement as HTMLElement)
    expect(onClose).toHaveBeenCalledTimes(2) // 遮罩空白才算
  })

  it('对话框内容抛错：只塌对话框盒（出「重试」），遮罩与 Esc 仍可用', () => {
    // React 会把被边界捕获的错误打到 console.error——与 error-boundary.test 同样静音
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const onClose = vi.fn()
    // 对象不是合法的 React 子节点 → 对话框盒在渲染期抛错
    render(<ConfirmDialog title={{} as unknown as string} body="b" onClose={onClose} onConfirm={noop} />)
    expect(screen.queryByRole('alertdialog')).toBeNull()
    const fallback = screen.getByTestId('surface-boundary')
    // 塌在遮罩里（侧栏 / 浮层变体，不是终端变体）：遮罩还在，层级与关闭路径都没丢
    expect(fallback.className).toBe('boundary-fallback')
    expect(fallback.parentElement?.className).toBe('dialog-overlay confirm-overlay')
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)
    // 「重试」= 重挂载对话框盒：错误复现就再次降级，不会白屏
    fireEvent.click(within(fallback).getByRole('button', { name: '重试' }))
    expect(screen.getByTestId('surface-boundary')).toBeDefined()
  })
})

describe('confirm-dialog.css 契约（fs 直读）', () => {
  it('层级照 C-13：与既有对话框遮罩（300）同级，高于右键菜单（200）、收件箱（160）与命令面板（230 / 240）', () => {
    const z = zIndex(confirmCss, '.confirm-overlay')
    expect(z).toBe(300)
    expect(z).toBe(zIndex(appCss, '.dialog-overlay'))
    expect(z).toBeGreaterThan(zIndex(appCss, '.ctx-menu'))
    expect(z).toBeGreaterThan(zIndex(paletteCss, '.cpal-scrim'))
    expect(z).toBeGreaterThan(zIndex(paletteCss, '.cpal-slot'))
    expect(z).toBeGreaterThan(160) // 收件箱浮层（C-13 定值；样式归 S5，不读它的文件）
    expect(z).toBeLessThan(zIndex(appCss, '.sftp-overlay'))

    // 样式与 DOM 对得上：遮罩元素确实带这个类——否则上面的层级断言与界面无关
    const { dlg } = mountConfirm()
    expect(dlg.parentElement?.className).toBe('dialog-overlay confirm-overlay')
    // 外观沿用既有对话框类，不另起一套
    expect(dlg.className).toBe('dialog confirm-dialog')
  })

  it('颜色只用 :root 既有令牌，不写死；字号 ≥ 12px（6.3）', () => {
    expect(confirmCss).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/)
    const used = [...confirmCss.matchAll(/var\((--[\w-]+)/g)].map((m) => m[1])
    expect(used.length).toBeGreaterThan(0)
    for (const name of used) expect(rootTokens, name).toMatch(new RegExp(`${name}\\s*:`))
    const sizes = [...confirmCss.matchAll(/font-size:\s*(\d+(?:\.\d+)?)px/g)].map((m) => Number(m[1]))
    expect(sizes.length).toBeGreaterThan(0)
    for (const px of sizes) expect(px).toBeGreaterThanOrEqual(12)
  })
})

// ── 树：右键菜单（直接挂 ProjectTree——不经过 App，测试不受并行的 TabBar / App 改动影响）──

const pLocal = makeProject({ id: 'pl', name: 'LocalProj', dir: 'D:\\local', isGit: false })
/** 远程项目的目录与任务的 cwd 刻意不同：用来分辨「定向到任务目录」还是「定向到项目目录」 */
const pRemote = makeProject({ id: 'pr', name: 'RemoteProj', dir: '/home/dev/app', connectionId: 'c1' })
const c1 = makeConnection({ id: 'c1', name: 'UBUNTU-VM', host: '192.0.2.128', user: 'dev' })
const TERM_ITEM = '在终端中打开（任务目录）'
const OPEN_ITEM = '打开 / 切换到此任务'

let api: CwbApiMock

/** 每个用例前复位本文件触达的字段（store 是模块级单例，setState 只做浅合并；照 command-palette.test）。
 *  注意：openTaskAutoResume 带 2 秒节流表（模块级、跨用例存活）——断言 resumeTask 的用例各用自己的任务 id。 */
beforeEach(() => {
  resetEscapeStackForTest()
  api = installCwbMock()
  useAppStore.setState({
    projects: [pLocal],
    tasks: [],
    connections: [],
    connectionStates: {},
    selectedProjectId: null,
    openTaskIds: [],
    activeTaskId: null,
    activityMap: {},
    recentTaskIds: [],
    reviewActive: false,
    gitActive: false,
    sshConsoleCid: null,
    sshActive: false,
    sshSessionDead: false,
    sshOpenCids: [],
    sshDeadCids: [],
    sshFollowDir: null
  })
})

function renderTree(): void {
  render(<ProjectTree query="" onNewTask={noop} />)
}

/** 按观测锚取任务行 / 项目行；取不到直接判负（不把 null 传下去变成别处的错） */
function taskRow(id: string): HTMLElement {
  const el = document.querySelector(`li[data-task-id="${id}"]`)
  expect(el).not.toBeNull()
  return el as HTMLElement
}
function projectNode(id: string): HTMLElement {
  const el = document.querySelector(`li[data-project-id="${id}"]`)
  expect(el).not.toBeNull()
  return el as HTMLElement
}

/** 右键某处 → 返回浮层菜单 */
function contextMenuOn(el: HTMLElement): HTMLElement {
  fireEvent.contextMenu(el, { clientX: 120, clientY: 240 })
  return screen.getByRole('menu')
}

/** 点行 ⋯ → 返回菜单 */
function moreMenuOf(row: HTMLElement, label: string): HTMLElement {
  fireEvent.click(within(row).getByRole('button', { name: label }))
  return screen.getByRole('menu')
}

/** 菜单条目文案（文档顺序；分隔线记为 '-'）。按类名取而不按 role——开关项是 menuitemcheckbox */
function entries(menu: HTMLElement): string[] {
  return Array.from(menu.children).map((c) =>
    c.classList.contains('ctx-menu-sep') ? '-' : (c.textContent ?? '')
  )
}

async function closeMenu(): Promise<void> {
  fireEvent.keyDown(document.body, { key: 'Escape' })
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
}

describe('任务行 agent CLI 徽标（2026-12-01：左侧任务栏区分 claude / codebuddy）', () => {
  it('缺省 claude 显示 claude；codebuddy 任务显示 codebuddy，完整名进 aria-label/title', () => {
    useAppStore.setState({
      tasks: [
        makeTask({ id: 'ta', projectId: 'pl', name: 'A' }),
        makeTask({ id: 'tb', projectId: 'pl', name: 'B', agentId: 'codebuddy' })
      ]
    })
    renderTree()
    const a = within(taskRow('ta')).getByTestId('task-agent-badge')
    const b = within(taskRow('tb')).getByTestId('task-agent-badge')
    expect(a.querySelector('svg path')?.getAttribute('fill')).toBe('#d97757')
    expect(b.getAttribute('data-agent')).toBe('codebuddy')
    expect(b.querySelector('svg path')?.getAttribute('fill')).toBe('#00BC90')
    expect(b.getAttribute('aria-label')).toContain('codebuddy')
    expect(b.getAttribute('title')).toContain('codebuddy')
  })
})

describe('任务行右键菜单（4.20 / 4.22 / 4.23）', () => {
  it('右键任务行出菜单；首项「打开 / 切换到此任务」，其余项与 ⋯ 菜单逐项一致（数量与文案）', async () => {
    useAppStore.setState({
      tasks: [makeTask({ id: 't1', projectId: 'pl', name: '本地任务', status: 'running' })]
    })
    renderTree()
    const more = entries(moreMenuOf(taskRow('t1'), '任务操作'))
    await closeMenu()

    const menu = contextMenuOn(taskRow('t1'))
    const ctx = entries(menu)
    expect(ctx[0]).toBe(OPEN_ITEM)
    expect(ctx.slice(1)).toEqual(more)
    expect(ctx).toHaveLength(more.length + 1) // 恰多一项
    expect(within(menu).getByRole('menuitem', { name: OPEN_ITEM })).toBeDefined()
    // ⋯ 菜单自己没有「打开」（v0.5① 口径不变：与单击行重复的那一项只在右键里给键盘用户）
    expect(more).not.toContain(OPEN_ITEM)
  })

  it('「打开 / 切换到此任务」：未开 tab → 与单击行主区同一动作（开 tab + 自动恢复）', async () => {
    useAppStore.setState({
      tasks: [
        makeTask({ id: 't2a', projectId: 'pl', name: '甲', status: 'stopped' }),
        makeTask({ id: 't2b', projectId: 'pl', name: '乙', status: 'stopped' })
      ]
    })
    renderTree()
    // 右键菜单入口
    const menu = contextMenuOn(taskRow('t2a'))
    fireEvent.click(within(menu).getByRole('menuitem', { name: OPEN_ITEM }))
    await waitFor(() => expect(useAppStore.getState().openTaskIds).toEqual(['t2a']))
    expect(useAppStore.getState().activeTaskId).toBe('t2a')
    await waitFor(() => expect(api.resumeTask).toHaveBeenCalledWith('t2a')) // stopped → 自动恢复

    // 单击行主区（既有入口）对另一条任务：终态同形
    fireEvent.click(taskRow('t2b').querySelector('.task-main') as HTMLElement)
    await waitFor(() => expect(useAppStore.getState().openTaskIds).toEqual(['t2a', 't2b']))
    expect(useAppStore.getState().activeTaskId).toBe('t2b')
    await waitFor(() => expect(api.resumeTask).toHaveBeenCalledWith('t2b'))
    await act(async () => {}) // 冲掉 resumeTaskFlow 的异步收尾
  })

  it('「打开 / 切换到此任务」：tab 已开 → 只切过去（不重复开、不再触发恢复）', async () => {
    useAppStore.setState({
      tasks: [
        makeTask({ id: 't2c', projectId: 'pl', name: '丙', status: 'stopped' }),
        makeTask({ id: 't2d', projectId: 'pl', name: '丁', status: 'stopped' })
      ],
      openTaskIds: ['t2c', 't2d'],
      activeTaskId: 't2d'
    })
    renderTree()
    const menu = contextMenuOn(taskRow('t2c'))
    fireEvent.click(within(menu).getByRole('menuitem', { name: OPEN_ITEM }))
    expect(useAppStore.getState().activeTaskId).toBe('t2c')
    expect(useAppStore.getState().openTaskIds).toEqual(['t2c', 't2d'])
    // 已开的 tab 不自动恢复：t2c 是本用例专用的 id，节流表里没有它——走了 openTaskAutoResume 就会被调到
    expect(api.resumeTask).not.toHaveBeenCalled()
  })

  it('远程项目的任务多出「在 SSH 终端中打开（任务目录）」，点击 = 定向开台（带任务目录）；本机任务没有该项', async () => {
    useAppStore.setState({
      projects: [pLocal, pRemote],
      connections: [c1],
      tasks: [
        makeTask({ id: 't3l', projectId: 'pl', name: '本机', status: 'running' }),
        makeTask({ id: 't3r', projectId: 'pr', name: '远程', status: 'running', cwd: '/home/dev/app/.worktrees/x' })
      ]
    })
    renderTree()
    // 第 2 步 W1：本机任务也有终端项（本机终端进任务目录；⋯ 与右键同源，4.20 口径不变）
    const local = entries(contextMenuOn(taskRow('t3l')))
    expect(local).toEqual([
      OPEN_ITEM,
      '停止',
      '重命名',
      '模型服务…',
      '跳过权限确认：关（点击开启）',
      '-',
      TERM_ITEM,
      '复制 sessionId',
      '-',
      '删除'
    ])
    await closeMenu()

    // 远程任务：恰多一项，按效果图放在分隔线之后、「复制 sessionId」之前
    const menu = contextMenuOn(taskRow('t3r'))
    expect(entries(menu)).toEqual([
      OPEN_ITEM,
      '停止',
      '重命名',
      '模型服务…',
      '跳过权限确认：关（点击开启）',
      '-',
      TERM_ITEM,
      '复制 sessionId',
      '-',
      '删除'
    ])
    fireEvent.click(within(menu).getByRole('menuitem', { name: TERM_ITEM }))
    await waitFor(() => expect(api.openSshShell).toHaveBeenCalledWith('c1'))
    expect(useAppStore.getState().sshConsoleCid).toBe('c1')
    expect(useAppStore.getState().sshActive).toBe(true)
    // 「定向」：跟随目录 = 任务目录（不是项目目录 /home/dev/app），来源为显式
    expect(useAppStore.getState().sshFollowDir).toMatchObject({
      connectionId: 'c1',
      path: '/home/dev/app/.worktrees/x',
      source: 'explicit'
    })
    await act(async () => {}) // 冲掉 openSshConsole 的异步收尾
    // 本机任务点击 = 开本机终端（任务目录；worktree 优先，此处无 worktree 取 cwd 缺省）
    const lmenu2 = contextMenuOn(taskRow('t3l'))
    fireEvent.click(within(lmenu2).getByRole('menuitem', { name: TERM_ITEM }))
    await waitFor(() => expect(api.termLocalOpen).toHaveBeenCalledWith('D:\\proj-1'))
    expect(useAppStore.getState().activeTermLocalId).toBe('tl-mock')
  })

  it('INPUT 上的 contextmenu 不拦截（4.23）：重命名输入框里右键保留系统文本菜单；行的其它区域照常弹菜单', () => {
    useAppStore.setState({
      tasks: [makeTask({ id: 't4', projectId: 'pl', name: '待改名', status: 'stopped' })]
    })
    renderTree()
    const row = taskRow('t4')
    fireEvent.doubleClick(row.querySelector('.task-main') as HTMLElement) // 进重命名
    const input = within(row).getByDisplayValue('待改名')
    expect(input.tagName).toBe('INPUT')

    const ev = createEvent.contextMenu(input)
    fireEvent(input, ev)
    expect(ev.defaultPrevented).toBe(false) // 没拦截 → 系统文本菜单（粘贴可用）
    expect(screen.queryByRole('menu')).toBeNull()
    expect(within(row).queryByDisplayValue('待改名')).not.toBeNull()

    // 阳性对照：同一行、输入框之外右键 → 出菜单（所以上面不是「这行根本右键不出菜单」）
    expect(entries(contextMenuOn(row))[0]).toBe(OPEN_ITEM)
  })

  it('危险项在分隔线下方（4.22）：「删除」排最后、其前紧邻分隔线，分隔线之上没有危险项；打开时不预选任何项', () => {
    useAppStore.setState({
      tasks: [makeTask({ id: 't5', projectId: 'pl', name: '危险位', status: 'running' })]
    })
    renderTree()
    const menu = contextMenuOn(taskRow('t5'))
    const items = Array.from(menu.querySelectorAll<HTMLElement>('.ctx-menu-item'))
    const danger = items.filter((el) => el.classList.contains('danger'))
    expect(danger.map((el) => el.textContent)).toEqual(['删除'])
    const seps = within(menu).getAllByRole('separator')
    expect(seps.length).toBeGreaterThan(0)
    const lastSep = seps[seps.length - 1]
    expect(items[items.length - 1]).toBe(danger[0])
    expect(lastSep.compareDocumentPosition(danger[0]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    const above = items.filter(
      (el) => lastSep.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_PRECEDING
    )
    expect(above.length).toBeGreaterThan(0)
    for (const el of above) expect(el.classList.contains('danger')).toBe(false)

    // 不预选：焦点没被挪进菜单，首项也没有被标成选中
    expect(menu.contains(document.activeElement)).toBe(false)
    for (const el of items) expect(el.getAttribute('aria-selected')).toBeNull()
  })

  it('与 ⋯ 菜单同树互斥：⋯ 开着时右键另一行 → 换开；右键开着时点另一行 ⋯ → 换开；同一时刻只有一个 menu', () => {
    useAppStore.setState({
      tasks: [
        makeTask({ id: 't6a', projectId: 'pl', name: '互斥甲', status: 'running' }),
        makeTask({ id: 't6b', projectId: 'pl', name: '互斥乙', status: 'running' })
      ]
    })
    renderTree()
    moreMenuOf(taskRow('t6a'), '任务操作')
    expect(within(screen.getByRole('menu')).getByRole('menuitem', { name: '停止' })).toBeDefined()

    contextMenuOn(taskRow('t6b'))
    expect(screen.getAllByRole('menu')).toHaveLength(1)
    expect(within(screen.getByRole('menu')).getByRole('menuitem', { name: OPEN_ITEM })).toBeDefined()
    // ⋯ 按钮的 aria-expanded 跟着菜单态走——菜单开着时按钮常显（styles.css 的 F9）靠它
    expect(within(taskRow('t6b')).getByRole('button', { name: '任务操作' }).getAttribute('aria-expanded')).toBe('true')
    expect(within(taskRow('t6a')).getByRole('button', { name: '任务操作' }).getAttribute('aria-expanded')).toBe('false')

    fireEvent.click(within(taskRow('t6a')).getByRole('button', { name: '任务操作' }))
    expect(screen.getAllByRole('menu')).toHaveLength(1)
    expect(screen.queryByRole('menuitem', { name: OPEN_ITEM })).toBeNull() // 现在开的是 ⋯ 菜单
  })
})

describe('开启「跳过权限确认」二次确认（4.24；范围 OA-8：仅任务行菜单的开关切换）', () => {
  it('关 → 开：先弹 alertdialog（标题 / 正文取 menu.skipConfirm*），初始焦点在「取消」；Esc 关闭、未调用 setTaskSkipPermissions、焦点回到任务行', async () => {
    useAppStore.setState({
      tasks: [makeTask({ id: 't7', projectId: 'pl', name: '待开', status: 'stopped' })]
    })
    renderTree()
    const row = taskRow('t7')
    const menu = contextMenuOn(row)
    const toggle = within(menu).getByRole('menuitemcheckbox')
    expect(toggle.textContent).toBe('跳过权限确认：关（点击开启）')
    expect(toggle.getAttribute('aria-checked')).toBe('false')

    fireEvent.click(toggle)
    const dlg = await screen.findByRole('alertdialog')
    expect(screen.queryByRole('menu')).toBeNull() // 先关菜单再开对话框
    expect(document.getElementById(dlg.getAttribute('aria-labelledby') ?? '')?.textContent).toBe(
      '开启「跳过权限确认」？'
    )
    expect(document.getElementById(dlg.getAttribute('aria-describedby') ?? '')?.textContent).toBe(
      '下次恢复任务将以 --dangerously-skip-permissions 启动，所有工具调用不再询问。确定开启？'
    )
    const cancel = within(dlg).getByRole('button', { name: '取消' })
    expect(document.activeElement).toBe(cancel)
    expect(within(dlg).getByRole('button', { name: '确认' }).className).toBe('btn danger')

    fireEvent.keyDown(document, { key: 'Escape' }) // Esc = 取消
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(api.setTaskSkipPermissions).not.toHaveBeenCalled()
    expect(useAppStore.getState().tasks[0].skipPermissions).toBeUndefined()
    expect(escapeStackSize()).toBe(0)
    // 焦点回到打开它的任务行：落在行主按钮上（恒在文档里的真实控件）。不是 ⋯——菜单已卸载、
    // 鼠标也离开了行，⋯ 在真机上是 display:none，focus 是空操作
    expect(document.activeElement).toBe(row.querySelector('.task-main'))
    // 行本身不靠 tabindex 承接焦点：带 tabindex 的元素鼠标一点就获焦，点行内空白会让 ⋯ 常显
    expect(row.hasAttribute('tabindex')).toBe(false)
  })

  it('点「取消」不调用；点「确认」→ setTaskSkipPermissions(id, true)', async () => {
    useAppStore.setState({
      tasks: [makeTask({ id: 't8', projectId: 'pl', name: '确认路径', status: 'stopped' })]
    })
    renderTree()
    fireEvent.click(within(contextMenuOn(taskRow('t8'))).getByRole('menuitemcheckbox'))
    let dlg = await screen.findByRole('alertdialog')
    fireEvent.click(within(dlg).getByRole('button', { name: '取消' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(api.setTaskSkipPermissions).not.toHaveBeenCalled()

    fireEvent.click(within(contextMenuOn(taskRow('t8'))).getByRole('menuitemcheckbox'))
    dlg = await screen.findByRole('alertdialog')
    fireEvent.click(within(dlg).getByRole('button', { name: '确认' }))
    await waitFor(() => expect(api.setTaskSkipPermissions).toHaveBeenCalledWith('t8', true))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(escapeStackSize()).toBe(0)
  })

  it('⋯ 菜单里的开关是同一个项：同样二次确认', async () => {
    useAppStore.setState({
      tasks: [makeTask({ id: 't8b', projectId: 'pl', name: '菜单入口', status: 'stopped' })]
    })
    renderTree()
    fireEvent.click(within(moreMenuOf(taskRow('t8b'), '任务操作')).getByRole('menuitemcheckbox'))
    const dlg = await screen.findByRole('alertdialog')
    expect(within(dlg).getByRole('button', { name: '取消' })).toBeDefined()
    expect(api.setTaskSkipPermissions).not.toHaveBeenCalled()
  })

  it('开 → 关：不弹确认框，直接 setTaskSkipPermissions(id, false)；开关项显示已勾选', async () => {
    useAppStore.setState({
      tasks: [makeTask({ id: 't9', projectId: 'pl', name: '已开', status: 'stopped', skipPermissions: true })]
    })
    renderTree()
    const menu = contextMenuOn(taskRow('t9'))
    const toggle = within(menu).getByRole('menuitemcheckbox')
    expect(toggle.textContent).toBe('跳过权限确认：开（点击关闭）')
    expect(toggle.getAttribute('aria-checked')).toBe('true')
    fireEvent.click(toggle)
    await waitFor(() => expect(api.setTaskSkipPermissions).toHaveBeenCalledWith('t9', false))
    expect(screen.queryByRole('alertdialog')).toBeNull() // 关闭不确认（阳性对照：开关动作本身已发生）
  })
})

describe('TaskRow memo：菜单开合不重渲整棵树', () => {
  it('右键 / ⋯ 开合菜单只重渲菜单所属的那一行；别的任务行不重渲', async () => {
    useAppStore.setState({
      tasks: [
        makeTask({ id: 'm1', projectId: 'pl', name: '计数甲', status: 'stopped' }),
        makeTask({ id: 'm2', projectId: 'pl', name: '计数乙', status: 'stopped' })
      ]
    })
    dotRenders.count.clear()
    dotRenders.on = true
    try {
      renderTree()
      const counts = (): [number, number] => [
        dotRenders.count.get('m1') ?? 0,
        dotRenders.count.get('m2') ?? 0
      ]
      const atMount = counts()
      expect(atMount[0]).toBeGreaterThan(0) // 计数器确实在数
      expect(atMount[1]).toBeGreaterThan(0)

      // 阳性对照：换一条任务记录（内容相同的新对象）→ 那一行重渲。没有这一步，
      // 下面「乙不重渲」可能只是计数器根本没接上
      act(() => {
        useAppStore.setState({
          tasks: useAppStore.getState().tasks.map((x) => (x.id === 'm1' ? { ...x } : x))
        })
      })
      const afterUpdate = counts()
      expect(afterUpdate[0]).toBe(atMount[0] + 1)
      expect(afterUpdate[1]).toBe(atMount[1])

      // 右键甲行开菜单：菜单态属于甲 → 甲重渲一次；乙的 props 没变 → 跳过
      contextMenuOn(taskRow('m1'))
      expect(counts()).toEqual([afterUpdate[0] + 1, afterUpdate[1]])
      await closeMenu()
      expect(counts()).toEqual([afterUpdate[0] + 2, afterUpdate[1]])

      // ⋯ 开乙行：同理只有乙
      moreMenuOf(taskRow('m2'), '任务操作')
      expect(counts()).toEqual([afterUpdate[0] + 2, afterUpdate[1] + 1])
      await closeMenu()
      expect(counts()).toEqual([afterUpdate[0] + 2, afterUpdate[1] + 2])
    } finally {
      dotRenders.on = false
    }
  })
})

describe('项目行右键菜单（4.21 / 4.22 / 4.23）', () => {
  function projectMain(id: string): HTMLElement {
    return projectNode(id).querySelector('.project-node-main') as HTMLElement
  }

  it('项目行右键 = 项目 ⋯ 的项集（数量与文案逐项一致）；菜单可用：点「重命名」进行内编辑', async () => {
    useAppStore.setState({ projects: [pLocal, pRemote], connections: [c1] })
    renderTree()
    const more = entries(moreMenuOf(projectNode('pr'), '项目操作'))
    await closeMenu()

    // 在项目名上右键（冒泡到行）：出的是同一个项目菜单
    const menu = contextMenuOn(projectNode('pr').querySelector('.project-main') as HTMLElement)
    expect(entries(menu)).toEqual(more)
    // 阳性对照：项集确实是这个（远程 git 项目的条件项都在），不是两边都空着的「一致」
    expect(more).toEqual(['新建任务', 'Git 管理…', '在 SSH 终端中打开', '重命名', '-', '移除'])

    fireEvent.click(within(menu).getByRole('menuitem', { name: '重命名' }))
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
    expect(within(projectNode('pr')).getByDisplayValue('RemoteProj').tagName).toBe('INPUT')
  })

  it('本机项目：没有「在 SSH 终端中打开」，项集同样与 ⋯ 一致', async () => {
    useAppStore.setState({ projects: [pLocal] })
    renderTree()
    const more = entries(moreMenuOf(projectNode('pl'), '项目操作'))
    await closeMenu()
    expect(more).toEqual(['新建任务', '重命名', '-', '移除'])
    expect(entries(contextMenuOn(projectMain('pl')))).toEqual(more)
  })

  it('INPUT 上的 contextmenu 不拦截（4.23）：项目重命名输入框里右键保留系统文本菜单', () => {
    useAppStore.setState({ projects: [pLocal] })
    renderTree()
    const node = projectNode('pl')
    fireEvent.doubleClick(node.querySelector('.project-main') as HTMLElement) // 进重命名
    const input = within(node).getByDisplayValue('LocalProj')
    expect(input.tagName).toBe('INPUT')

    const ev = createEvent.contextMenu(input)
    fireEvent(input, ev)
    expect(ev.defaultPrevented).toBe(false)
    expect(screen.queryByRole('menu')).toBeNull()
    expect(within(node).queryByDisplayValue('LocalProj')).not.toBeNull()
  })

  it('危险项「移除」排最后、在分隔线下方（4.22）；打开时不预选任何项', () => {
    useAppStore.setState({ projects: [pLocal, pRemote], connections: [c1] })
    renderTree()
    const menu = contextMenuOn(projectMain('pr'))
    const items = Array.from(menu.querySelectorAll<HTMLElement>('.ctx-menu-item'))
    const danger = items.filter((el) => el.classList.contains('danger'))
    expect(danger.map((el) => el.textContent)).toEqual(['移除'])
    expect(items[items.length - 1]).toBe(danger[0])
    const seps = within(menu).getAllByRole('separator')
    expect(seps.length).toBeGreaterThan(0)
    expect(seps[seps.length - 1].compareDocumentPosition(danger[0]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(menu.contains(document.activeElement)).toBe(false)
  })

  it('与 ⋯ 菜单、任务行菜单共用同树互斥：同一时刻只有一个 menu；⋯ 的 aria-expanded 跟着菜单态', () => {
    useAppStore.setState({
      projects: [pLocal],
      tasks: [makeTask({ id: 'tp', projectId: 'pl', name: '行间互斥', status: 'running' })]
    })
    renderTree()
    moreMenuOf(projectNode('pl'), '项目操作')
    contextMenuOn(taskRow('tp')) // 项目 ⋯ 开着时右键其下的任务行 → 换开
    expect(screen.getAllByRole('menu')).toHaveLength(1)
    expect(screen.getByRole('menuitem', { name: OPEN_ITEM })).toBeDefined()

    contextMenuOn(projectMain('pl')) // 任务行菜单开着时右键项目行 → 换开
    expect(screen.getAllByRole('menu')).toHaveLength(1)
    expect(screen.getByRole('menuitem', { name: '新建任务' })).toBeDefined()
    expect(screen.queryByRole('menuitem', { name: OPEN_ITEM })).toBeNull()
    expect(within(projectNode('pl')).getByRole('button', { name: '项目操作' }).getAttribute('aria-expanded')).toBe('true')
  })
})
