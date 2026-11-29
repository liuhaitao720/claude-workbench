import { app, dialog, Menu, nativeImage, Tray, type BrowserWindow } from 'electron'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { translate, type Language } from '../shared/i18n'
import { mainLanguage } from './language'
import { PLACEHOLDER_ICON_DATA_URL, pickTrayIcon } from './tray-badge'

/**
 * v0.5⑥ 防误关闭：关窗默认最小化到托盘（close preventDefault + hide，任务 PTY
 * 后台续跑）；托盘右键菜单（显示/退出——运行中任务先 confirm）；托盘左键/双击
 * 还原；tooltip 实时显示运行任务数（组合根经 onTaskUpdate 旁路刷新——同 onPtyData
 * 先例）；before-quit dispose。
 *
 * v1.2.0 双语：文案取 language（组合根传 AppSettings.language，随设置变更刷新菜单）。
 *
 * v2.3.0 待答复计数（确认单 1.32 / 1.33）：有待答复时 tooltip 换 tray.tooltipAwaiting、
 * 菜单首项显示「待答复 N · 运行中 M」（点击 = 显示窗口后开收件箱）、图标换两态红点角标
 * （tray-badge.ts）。running 与 awaiting 两个计数各走各的 setter、共用同一个 rebuild——
 * 此前 setRunningCount 把 tooltip 整体写回「N 个任务运行中」，任何一次任务记录变更都会把
 * 待答复数打回去。
 */

export function trayTooltip(running: number, language: Language = 'zh'): string {
  return translate(language, 'tray.tooltip', { count: running })
}

/**
 * 关窗→托盘：拦截 close（preventDefault + hide）。isQuitting 为真（托盘退出/
 * app.quit 路径）时不拦截，放行真关闭。对所有窗口生效（activate 重建的窗口同样接上）。
 */
export function attachCloseToTray(
  win: BrowserWindow,
  isQuitting: () => boolean,
  shouldTray: () => boolean = () => true
): void {
  win.on('close', (event) => {
    if (isQuitting()) return
    if (!shouldTray()) return // v0.9⑧：设置=直接退出 → 放行真关闭
    event.preventDefault()
    win.hide()
  })
}

/**
 * v2.3.0（确认单 1.34）托盘不可用时的窗口标题：有待答复 → `(N) 基础标题`，否则原样。
 * 标题在任务栏与 Alt+Tab 可见，是托盘之外成本最低的兜底面；只含计数（1.35：不带主机 / 用户名）。
 */
export function titleWithPrefix(base: string, awaiting: number, trayAvailable: boolean): string {
  return !trayAvailable && awaiting > 0 ? `(${awaiting}) ${base}` : base
}

/**
 * v2.3.0 关窗是否走托盘：托盘句柄存在 **且** 设置=托盘常驻。句柄为空时恒为 false——
 * 存量缺陷：托盘创建失败后关窗仍走「隐藏」，窗口消失、进程常驻、无法从托盘找回。
 */
export function shouldCloseToTray(opts: { trayAvailable: boolean; closeToTray: boolean }): boolean {
  return opts.trayAvailable && opts.closeToTray
}

export interface TrayHandle {
  /** 运行任务数变化 → 刷新 tooltip / 菜单（待答复数保留——两个计数各管各的） */
  setRunningCount(n: number): void
  /** v2.3.0 待答复任务数变化 → 刷新 tooltip / 菜单首项 / 两态图标（运行数保留） */
  setAwaitingCount(n: number): void
  /** v1.2.0：界面语言变更 → 重建菜单与 tooltip */
  setLanguage(language: Language): void
  destroy(): void
}

export interface TrayOptions {
  win: BrowserWindow
  /** 当前运行任务数（退出确认与 tooltip 的真值源；组合根传 tasks 快照统计） */
  runningCount: () => number
  /** 当前界面语言（缺省读 main 进程级 mainLanguage()） */
  language?: () => Language
  /** v1.4.1 真退出触发点回执（组合根传 crashLog.markOrigin——before-quit 取证区分退出来源） */
  markQuitOrigin?: () => void
  /**
   * v2.3.0 菜单首项（待答复 N · 运行中 M）点击：显示窗口之后回调——组合根传
   * `broadcastNotifyOpen(null)` 让 renderer 落到收件箱（装配点 A-6）。未传则只显示窗口。
   */
  onOpenInbox?: () => void
}

/** 创建托盘（图标+右键菜单+左键/双击还原）；返回 tooltip 刷新与销毁句柄 */
/** v0.5.1：托盘与文件管理器图标一致——优先打包资源 icon.png，回退 exe 图标，末位占位 */
async function resolveTrayIcon(): Promise<Electron.NativeImage> {
  const resIcon = join(process.resourcesPath ?? '', 'icon.png')
  if (process.resourcesPath && existsSync(resIcon)) {
    const img = nativeImage.createFromPath(resIcon)
    if (!img.isEmpty()) return img
  }
  // dev 环境 getFileIcon(electron.exe) 实测挂起（v0.5.2 smoke 卡死根因）——仅打包态调用，且 3s 超时兜底
  if (app.isPackaged) {
    try {
      const exeIcon = await Promise.race([
        app.getFileIcon(process.execPath, { size: 'small' }),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 3_000))
      ])
      if (exeIcon && !exeIcon.isEmpty()) return exeIcon
    } catch {
      // 回退占位
    }
  }
  return nativeImage.createFromDataURL(PLACEHOLDER_ICON_DATA_URL)
}

export async function setupTray(opts: TrayOptions): Promise<TrayHandle> {
  // 常态图标（v0.5.1 图标链：打包资源 icon.png → exe 图标 → 末位占位）；两态角标见 applyIcon
  const normalIcon = await resolveTrayIcon()
  const tray = new Tray(normalIcon)
  let language: Language = opts.language?.() ?? mainLanguage()
  const t = (key: Parameters<typeof translate>[1], params?: Record<string, string | number>): string =>
    translate(language, key, params)
  const show = (): void => {
    const win = opts.win
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
  }
  /**
   * 退出流程：有运行任务先 confirm（误点保护）；取消则不退出。
   * v1.4.1 修复「托盘退出无反应」：关窗驻留托盘时 win 已 hide——模态确认框挂在隐藏窗口上
   * 在 Wayland/GNOME 不映射（用户看不到框，await 永不落定，app.quit 永不执行）。
   * 窗口不可见/已销毁时改用无父对话框（始终独立成窗）。
   */
  const requestQuit = async (): Promise<void> => {
    const running = opts.runningCount()
    if (running > 0) {
      const box = {
        type: 'warning' as const,
        buttons: [t('quit.confirm'), t('quit.cancel')],
        defaultId: 1,
        cancelId: 1,
        message: t('quit.message', { count: running }),
        detail: t('quit.detail')
      }
      const parentUsable = !opts.win.isDestroyed() && opts.win.isVisible()
      const choice = await (parentUsable
        ? dialog.showMessageBox(opts.win, box)
        : dialog.showMessageBox(box))
      if (choice.response !== 0) return
    }
    opts.markQuitOrigin?.()
    app.quit()
  }
  /**
   * 计数单一真值源（v2.3.0）：running 与 awaiting 各自只被自己的 setter 改写，rebuild 同时
   * 读两者。running 来自组合根的 runningCount（任务记录变更时推送）；awaiting 初值 0，由
   * 组合根在托盘建成后的 setAwaitingCount 补种（建成前到达的变化先缓存在组合根）。
   */
  let running = opts.runningCount()
  let awaiting = 0
  /** 角标态的图标（首次进入待答复态时才向 Electron 要） */
  let alertIcon: Electron.NativeImage | null = null
  /** 托盘此刻显示的图（同态不重复 setImage） */
  let shownIcon: Electron.NativeImage = normalIcon
  /**
   * 两态图标（确认单 1.32）：pickTrayIcon 给出该状态的图。占位态仍显示 normalIcon——打包态
   * 它是真实图标（icon.png / exe 图标），不能因为回到常态就退化成占位图；开发态两者相同。
   */
  const applyIcon = (): void => {
    const url = pickTrayIcon(awaiting)
    let next: Electron.NativeImage
    if (url === PLACEHOLDER_ICON_DATA_URL) {
      next = normalIcon
    } else {
      if (alertIcon === null) alertIcon = nativeImage.createFromDataURL(url)
      next = alertIcon
    }
    if (next === shownIcon) return
    shownIcon = next
    tray.setImage(next)
  }
  /** 菜单 / tooltip / 图标同源重建（语言切换、计数变化时整体刷新，避免半中半英或计数错位） */
  const rebuild = (): void => {
    const template: Electron.MenuItemConstructorOptions[] = []
    if (awaiting > 0) {
      // 菜单首项：待答复 N · 运行中 M——点击 = 显示窗口，然后通知组合根打开收件箱
      template.push({
        label: t('tray.attention', { awaiting, running }),
        click: () => {
          show()
          opts.onOpenInbox?.()
        }
      })
    }
    template.push(
      { label: t('tray.show'), click: () => show() },
      { type: 'separator' },
      { label: t('tray.quit'), click: () => void requestQuit() }
    )
    tray.setContextMenu(Menu.buildFromTemplate(template))
    tray.setToolTip(
      awaiting > 0 ? t('tray.tooltipAwaiting', { running, awaiting }) : trayTooltip(running, language)
    )
    applyIcon()
  }
  rebuild()
  tray.on('click', show)
  tray.on('double-click', show)
  return {
    setRunningCount(n: number): void {
      if (n === running) return // 同值不重建
      running = n
      rebuild()
    },
    setAwaitingCount(n: number): void {
      if (n === awaiting) return // 同值不重建
      awaiting = n
      rebuild()
    },
    setLanguage(next: Language): void {
      if (next === language) return
      language = next
      rebuild()
    },
    destroy(): void {
      tray.destroy()
    }
  }
}
