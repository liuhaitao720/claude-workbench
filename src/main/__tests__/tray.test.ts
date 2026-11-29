import { describe, expect, it, vi } from 'vitest'
import type { BrowserWindow } from 'electron'
import { translate } from '../../shared/i18n'
import { PLACEHOLDER_ICON_DATA_URL, pickTrayIcon } from '../tray-badge'

/**
 * v0.5⑥ 托盘/关窗最小化单测：vi.mock electron（Tray/Menu/dialog/app/nativeImage
 * 记录型桩）+ 假窗口，断言 close→hide、isQuitting 流转、退出确认路径、tooltip 刷新。
 */

const h = vi.hoisted(() => {
  return {
    trayInstances: [] as Array<{
      setToolTipCalls: string[]
      contextMenu: unknown
      /** 图像序列（v2.3.0 两态图标）：首项 = 构造时传入的图标，其后为每次 setImage */
      images: unknown[]
      clickCbs: Array<(...a: unknown[]) => void>
      doubleClickCbs: Array<(...a: unknown[]) => void>
      destroyed: boolean
    }>,
    menuTemplates: [] as Array<Array<Record<string, unknown>>>,
    quitCalls: 0,
    dialogResponse: 0,
    dialogCalls: [] as Array<{ message: string; detail: string }>
  }
})

vi.mock('electron', () => ({
  app: { quit: () => void (h.quitCalls += 1) },
  dialog: {
    // v1.4.1 兼容两种签名：带父窗口 (win, opts) 与无父 (opts)——隐藏窗口走无父路径
    showMessageBox: vi.fn(async (a: unknown, b?: unknown) => {
      const opts = (b ?? a) as { message: string; detail: string }
      h.dialogCalls.push({ message: opts.message, detail: opts.detail })
      return { response: h.dialogResponse }
    })
  },
  Menu: {
    buildFromTemplate: (template: Array<Record<string, unknown>>) => {
      h.menuTemplates.push(template)
      return { template }
    }
  },
  // 返回带 dataUrl 标记的对象：用例据此断言托盘此刻显示的是哪一张图（两态图标）
  nativeImage: { createFromDataURL: vi.fn((dataUrl: string) => ({ width: 32, height: 32, dataUrl })) },
  Tray: class {
    readonly setToolTipCalls: string[] = []
    contextMenu: unknown = null
    readonly images: unknown[] = []
    readonly clickCbs: Array<(...a: unknown[]) => void> = []
    readonly doubleClickCbs: Array<(...a: unknown[]) => void> = []
    destroyed = false
    constructor(image: unknown) {
      h.trayInstances.push(this)
      this.images.push(image)
    }
    setContextMenu(menu: unknown): void {
      this.contextMenu = menu
    }
    setToolTip(text: string): void {
      this.setToolTipCalls.push(text)
    }
    setImage(image: unknown): void {
      this.images.push(image)
    }
    on(event: string, cb: (...a: unknown[]) => void): this {
      if (event === 'click') this.clickCbs.push(cb)
      if (event === 'double-click') this.doubleClickCbs.push(cb)
      return this
    }
    destroy(): void {
      this.destroyed = true
    }
  }
}))

import {
  attachCloseToTray,
  setupTray,
  shouldCloseToTray,
  titleWithPrefix,
  trayTooltip
} from '../tray'

/** 假窗口（记录 on/close/hide/show，可手动派发事件；缺省可见、未销毁） */
function fakeWindow(
  overrides: { visible?: boolean; minimized?: boolean; calls?: string[] } = {}
): {
  win: BrowserWindow
  events: Map<string, Array<(e: { preventDefault: () => void }) => void>>
  hidden: () => number
  shown: () => number
} {
  const events = new Map<string, Array<(e: { preventDefault: () => void }) => void>>()
  let hidden = 0
  let shown = 0
  const win = {
    on: (event: string, cb: (e: { preventDefault: () => void }) => void) => {
      const list = events.get(event) ?? []
      list.push(cb)
      events.set(event, list)
    },
    hide: () => void (hidden += 1),
    show: () => void ((shown += 1), overrides.calls?.push('show')),
    focus: () => overrides.calls?.push('focus'),
    isMinimized: () => overrides.minimized ?? false,
    restore: () => overrides.calls?.push('restore'),
    isDestroyed: () => false,
    isVisible: () => overrides.visible ?? true
  } as unknown as BrowserWindow
  return { win, events, hidden: () => hidden, shown: () => shown }
}

function fireClose(events: Map<string, Array<(e: { preventDefault: () => void }) => void>>): {
  prevented: boolean
} {
  let prevented = false
  ;(events.get('close') ?? []).forEach((cb) => cb({ preventDefault: () => void (prevented = true) }))
  return { prevented }
}

/** 从托盘右键菜单模板中取菜单项 click */
function menuItem(label: string): Record<string, unknown> {
  const template = h.menuTemplates.at(-1) ?? []
  const item = template.find((i) => i['label'] === label)
  if (!item) throw new Error(`menu item not found: ${label}（模板：${JSON.stringify(template.map((i) => i['label']))}）`)
  return item
}

describe('attachCloseToTray（close→hide；isQuitting 放行真关闭）', () => {
  it('普通关闭：preventDefault + win.hide（窗口不销毁，任务 PTY 后台续跑）', () => {
    const { win, events, hidden } = fakeWindow()
    attachCloseToTray(win, () => false)
    const r = fireClose(events)
    expect(r.prevented).toBe(true)
    expect(hidden()).toBe(1)
  })

  it('isQuitting=true：不拦截不隐藏（真退出路径放行）', async () => {
    const { win, events, hidden } = fakeWindow()
    attachCloseToTray(win, () => true)
    const r = fireClose(events)
    expect(r.prevented).toBe(false)
    expect(hidden()).toBe(0)
  })
})

describe('setupTray（菜单/还原/退出确认/tooltip）', () => {
  it('托盘创建：图标链 + 右键菜单（显示/退出）+ 左键/双击还原 + 初始 tooltip', async () => {
    const { win, shown } = fakeWindow()
    const handle = await setupTray({ win, runningCount: () => 2 })
    const tray = h.trayInstances.at(-1)
    expect(tray).toBeDefined()
    expect(tray?.contextMenu).toBeDefined()
    expect(h.menuTemplates.at(-1)?.map((i) => i['label'])).toEqual([
      '显示 SSH Workbench',
      undefined, // separator 无 label
      '退出（结束所有任务）'
    ])
    expect(tray?.setToolTipCalls).toEqual([trayTooltip(2)])

    tray?.clickCbs[0]?.()
    tray?.doubleClickCbs[0]?.()
    expect(shown()).toBe(2)

    handle.setRunningCount(5)
    expect(tray?.setToolTipCalls.at(-1)).toBe(trayTooltip(5))

    handle.destroy()
    expect(tray?.destroyed).toBe(true)
  })

  it('tooltip 文案：SSH Workbench（N 个任务运行中）', () => {
    expect(trayTooltip(0)).toBe('SSH Workbench（0 个任务运行中）')
    expect(trayTooltip(3)).toBe('SSH Workbench（3 个任务运行中）')
  })

  it('退出：无运行任务 → 直接 app.quit（无确认框）', async () => {
    const { win } = fakeWindow()
    await setupTray({ win, runningCount: () => 0 })
    const before = h.quitCalls
    const click = menuItem('退出（结束所有任务）')['click'] as () => void
    click()
    expect(h.quitCalls).toBe(before + 1)
    expect(h.dialogCalls.length).toBe(0)
  })

  it('退出：有运行任务 → 先 confirm；取消则不退出、确认则 app.quit', async () => {
    const { win } = fakeWindow()
    await setupTray({ win, runningCount: () => 2 })
    const click = menuItem('退出（结束所有任务）')['click'] as () => void
    const before = h.quitCalls
    const dialogBefore = h.dialogCalls.length

    h.dialogResponse = 1 // 取消
    click()
    await vi.waitFor(() => expect(h.dialogCalls.length).toBe(dialogBefore + 1))
    expect(h.dialogCalls.at(-1)?.message).toContain('2 个任务在运行')
    // response=1 取消 → 不 quit（等一拍微任务确保 dialog promise 已决）
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(h.quitCalls).toBe(before)

    h.dialogResponse = 0 // 确认退出
    click()
    await vi.waitFor(() => expect(h.quitCalls).toBe(before + 1))
  })

  // v1.4.1 修复「托盘退出无反应」：窗口隐藏驻留托盘时确认框挂隐藏父窗在 Wayland 不映射
  it('退出：窗口隐藏（关窗驻留）→ 无父对话框 + markQuitOrigin 回执；确认后照样退出', async () => {
    const origins: string[] = []
    const { win } = fakeWindow({ visible: false })
    await setupTray({ win, runningCount: () => 1, markQuitOrigin: () => origins.push('tray-quit') })
    const click = menuItem('退出（结束所有任务）')['click'] as () => void
    const before = h.quitCalls
    const dialogBefore = h.dialogCalls.length

    h.dialogResponse = 1 // 取消 → 不退出、不记 origin
    click()
    await vi.waitFor(() => expect(h.dialogCalls.length).toBe(dialogBefore + 1))
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(h.quitCalls).toBe(before)
    expect(origins).toEqual([])

    h.dialogResponse = 0 // 确认 → app.quit + origin 回执
    click()
    await vi.waitFor(() => expect(h.quitCalls).toBe(before + 1))
    expect(origins).toEqual(['tray-quit'])
  })

  it('「显示」菜单项 → 还原窗口', async () => {
    const { win, shown } = fakeWindow()
    await setupTray({ win, runningCount: () => 0 })
    const click = menuItem('显示 SSH Workbench')['click'] as () => void
    click()
    expect(shown()).toBe(1)
  })

  // ── v1.2.0 双语托盘 ─────────────────────────────────────────
  it('language=en：菜单/tooltip 英文；setLanguage 切换后重建菜单与提示', async () => {
    const { win } = fakeWindow()
    const handle = await setupTray({ win, runningCount: () => 3, language: () => 'en' })
    const tray = h.trayInstances.at(-1)
    expect(h.menuTemplates.at(-1)?.map((i) => i['label'])).toEqual([
      'Show SSH Workbench',
      undefined,
      'Quit (ends all tasks)'
    ])
    expect(tray?.setToolTipCalls.at(-1)).toBe('SSH Workbench (3 task(s) running)')

    handle.setRunningCount(4)
    expect(tray?.setToolTipCalls.at(-1)).toBe('SSH Workbench (4 task(s) running)')

    // 切回中文 → 菜单与 tooltip 同源重建（tooltip 保留当前计数）
    handle.setLanguage('zh')
    expect(h.menuTemplates.at(-1)?.map((i) => i['label'])).toEqual([
      '显示 SSH Workbench',
      undefined,
      '退出（结束所有任务）'
    ])
    expect(tray?.setToolTipCalls.at(-1)).toBe('SSH Workbench（4 个任务运行中）')

    // 同语言重复设置是 no-op（不重建菜单）
    const menus = h.menuTemplates.length
    handle.setLanguage('zh')
    expect(h.menuTemplates).toHaveLength(menus)
  })

  it('language=en：退出确认框按钮/正文英文，计数仍来自 runningCount', async () => {
    const { win } = fakeWindow()
    await setupTray({ win, runningCount: () => 2, language: () => 'en' })
    const click = menuItem('Quit (ends all tasks)')['click'] as () => void
    const dialogBefore = h.dialogCalls.length
    h.dialogResponse = 1
    click()
    await vi.waitFor(() => expect(h.dialogCalls.length).toBe(dialogBefore + 1))
    expect(h.dialogCalls.at(-1)?.message).toBe('2 task(s) still running')
    expect(h.dialogCalls.at(-1)?.detail).toContain('Quit anyway?')
  })
})

// ── v2.3.0 托盘待答复计数 / 两态图标 / 菜单首项（确认单 1.32 / 1.33；装配点 A-5 / A-6）──
describe('setupTray：待答复计数与两态图标', () => {
  /** 最近一次建的托盘此刻显示的图（images 末项）的 data URL */
  const shownIconUrl = (): unknown =>
    (h.trayInstances.at(-1)?.images.at(-1) as { dataUrl?: string } | undefined)?.dataUrl

  /** 最近一次建的托盘实例（未建即判红） */
  const lastTray = () => {
    const tray = h.trayInstances.at(-1)
    if (!tray) throw new Error('tray not created')
    return tray
  }

  const clickItem = (label: string): void => void (menuItem(label)['click'] as () => void)()

  it('setAwaitingCount(2)：tooltip = tray.tooltipAwaiting、菜单首项 = tray.attention、图标换成角标图', async () => {
    const { win } = fakeWindow()
    const handle = await setupTray({ win, runningCount: () => 1 })
    const tray = lastTray()
    // 初态：无待答复 → 占位图（开发态的常态图标）+ 既有 tooltip
    expect(shownIconUrl()).toBe(PLACEHOLDER_ICON_DATA_URL)
    expect(tray.setToolTipCalls.at(-1)).toBe(trayTooltip(1))

    handle.setAwaitingCount(2)
    expect(tray.setToolTipCalls.at(-1)).toBe(translate('zh', 'tray.tooltipAwaiting', { running: 1, awaiting: 2 }))
    expect(tray.setToolTipCalls.at(-1)).toContain('2 个待答复')
    const template = h.menuTemplates.at(-1) ?? []
    expect(template[0]?.['label']).toBe(translate('zh', 'tray.attention', { awaiting: 2, running: 1 }))
    expect(template.map((i) => i['label'])).toEqual([
      translate('zh', 'tray.attention', { awaiting: 2, running: 1 }),
      '显示 SSH Workbench',
      undefined, // separator
      '退出（结束所有任务）'
    ])
    // 两态图标：常态 → 角标图
    expect(shownIconUrl()).toBe(pickTrayIcon(1))
    expect(shownIconUrl()).not.toBe(PLACEHOLDER_ICON_DATA_URL)
  })

  it('点击菜单首项：还原 / 显示 / 聚焦窗口，然后才调 onOpenInbox', async () => {
    const calls: string[] = []
    const { win } = fakeWindow({ minimized: true, calls })
    const onOpenInbox = vi.fn(() => void calls.push('inbox'))
    const handle = await setupTray({ win, runningCount: () => 0, onOpenInbox })
    handle.setAwaitingCount(2)

    clickItem(translate('zh', 'tray.attention', { awaiting: 2, running: 0 }))
    expect(calls).toEqual(['restore', 'show', 'focus', 'inbox'])
    expect(onOpenInbox).toHaveBeenCalledTimes(1)
  })

  it('未注入 onOpenInbox：点击首项只显示窗口，不抛错', async () => {
    const calls: string[] = []
    const { win } = fakeWindow({ calls })
    const handle = await setupTray({ win, runningCount: () => 0 })
    handle.setAwaitingCount(1)
    expect(() => clickItem(translate('zh', 'tray.attention', { awaiting: 1, running: 0 }))).not.toThrow()
    expect(calls).toEqual(['show', 'focus'])
  })

  it('setRunningCount(5) 不清空待答复数：tooltip 仍是 tray.tooltipAwaiting（running 刷新为 5），首项文案同步', async () => {
    const { win } = fakeWindow()
    const handle = await setupTray({ win, runningCount: () => 1 })
    const tray = lastTray()
    handle.setAwaitingCount(2)
    const images = tray.images.length

    handle.setRunningCount(5)
    expect(tray.setToolTipCalls.at(-1)).toBe(translate('zh', 'tray.tooltipAwaiting', { running: 5, awaiting: 2 }))
    expect(h.menuTemplates.at(-1)?.[0]?.['label']).toBe(translate('zh', 'tray.attention', { awaiting: 2, running: 5 }))
    expect(tray.images).toHaveLength(images) // 同态：不重复换图
  })

  it('setAwaitingCount(0)：恢复既有 tooltip 键与菜单（首项消失），图标回到常态', async () => {
    const { win } = fakeWindow()
    const handle = await setupTray({ win, runningCount: () => 1 })
    const tray = lastTray()
    handle.setAwaitingCount(2)
    handle.setRunningCount(5)

    handle.setAwaitingCount(0)
    expect(tray.setToolTipCalls.at(-1)).toBe(trayTooltip(5))
    expect(tray.setToolTipCalls.at(-1)).toBe(translate('zh', 'tray.tooltip', { count: 5 }))
    expect(h.menuTemplates.at(-1)?.map((i) => i['label'])).toEqual([
      '显示 SSH Workbench',
      undefined, // separator
      '退出（结束所有任务）'
    ])
    expect(shownIconUrl()).toBe(PLACEHOLDER_ICON_DATA_URL)
  })

  it('同值不 rebuild：菜单 / tooltip 调用数不变；值变但同态（2→3）只刷文案、不重复 setImage', async () => {
    const { win } = fakeWindow()
    const handle = await setupTray({ win, runningCount: () => 1 })
    const tray = lastTray()
    const menus = h.menuTemplates.length
    const tips = tray.setToolTipCalls.length
    const images = tray.images.length

    handle.setAwaitingCount(0) // 同初值
    handle.setRunningCount(1) // 同初值
    expect(h.menuTemplates).toHaveLength(menus)
    expect(tray.setToolTipCalls).toHaveLength(tips)
    expect(tray.images).toHaveLength(images)

    handle.setAwaitingCount(2)
    expect(h.menuTemplates).toHaveLength(menus + 1)
    expect(tray.setToolTipCalls).toHaveLength(tips + 1)
    expect(tray.images).toHaveLength(images + 1) // 常态 → 角标

    handle.setAwaitingCount(3)
    expect(h.menuTemplates).toHaveLength(menus + 2)
    expect(tray.setToolTipCalls).toHaveLength(tips + 2)
    expect(tray.setToolTipCalls.at(-1)).toBe(translate('zh', 'tray.tooltipAwaiting', { running: 1, awaiting: 3 }))
    expect(tray.images).toHaveLength(images + 1) // 仍是角标态：不重复 setImage
  })

  it('language=en：awaiting 态 tooltip / 首项取英文键；setLanguage 重建后待答复数保留', async () => {
    const { win } = fakeWindow()
    const handle = await setupTray({ win, runningCount: () => 2, language: () => 'en' })
    const tray = lastTray()
    handle.setAwaitingCount(1)
    expect(tray.setToolTipCalls.at(-1)).toBe('SSH Workbench (2 running, 1 awaiting)')
    expect(h.menuTemplates.at(-1)?.[0]?.['label']).toBe('1 awaiting · 2 running')

    handle.setLanguage('zh')
    expect(tray.setToolTipCalls.at(-1)).toBe(translate('zh', 'tray.tooltipAwaiting', { running: 2, awaiting: 1 }))
    expect(h.menuTemplates.at(-1)?.[0]?.['label']).toBe(translate('zh', 'tray.attention', { awaiting: 1, running: 2 }))
  })
})

// ── v2.3.0 托盘不可用时的两条纯规则（确认单 1.34）─────────────────────
describe('titleWithPrefix（1.34：托盘不可用时以窗口标题前缀兜底——标题在任务栏与 Alt+Tab 可见）', () => {
  it('托盘不可用且有待答复 → `(N) 基础标题`', () => {
    expect(titleWithPrefix('SSH Workbench', 1, false)).toBe('(1) SSH Workbench')
    expect(titleWithPrefix('SSH Workbench', 12, false)).toBe('(12) SSH Workbench')
  })

  it('托盘可用 → 原样（角标与 tooltip 已承担提示，标题不加前缀）', () => {
    expect(titleWithPrefix('SSH Workbench', 3, true)).toBe('SSH Workbench')
  })

  it('托盘不可用但没有待答复 → 原样', () => {
    expect(titleWithPrefix('SSH Workbench', 0, false)).toBe('SSH Workbench')
    expect(titleWithPrefix('SSH Workbench', -1, false)).toBe('SSH Workbench')
  })
})

describe('shouldCloseToTray（存量缺陷：托盘创建失败后关窗仍走隐藏 → 窗口消失、进程常驻、无法找回）', () => {
  it('托盘可用 + 设置=托盘常驻 → 走托盘（既有行为）', () => {
    expect(shouldCloseToTray({ trayAvailable: true, closeToTray: true })).toBe(true)
  })

  it('设置=直接退出 → 不走托盘（v0.9⑧ 既有行为）', () => {
    expect(shouldCloseToTray({ trayAvailable: true, closeToTray: false })).toBe(false)
  })

  it('托盘不可用：即使设置=托盘常驻也恒为 false', () => {
    expect(shouldCloseToTray({ trayAvailable: false, closeToTray: true })).toBe(false)
    expect(shouldCloseToTray({ trayAvailable: false, closeToTray: false })).toBe(false)
  })

  it('托盘不可用时关窗不走托盘：attachCloseToTray 接上该规则 → 不 preventDefault、不隐藏（放行真关闭）', () => {
    const { win, events, hidden } = fakeWindow()
    attachCloseToTray(
      win,
      () => false,
      () => shouldCloseToTray({ trayAvailable: false, closeToTray: true })
    )
    const r = fireClose(events)
    expect(r.prevented).toBe(false)
    expect(hidden()).toBe(0)
  })
})
