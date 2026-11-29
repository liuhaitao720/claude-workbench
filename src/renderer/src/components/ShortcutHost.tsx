/**
 * v2.3.0 快捷键宿主（确认单 2.6 / 2.12 / 2.13；S7b）。挂在 App 里的一行，做两件事：
 *
 * - window 上的 keydown 冒泡监听调 dispatchPageShortcut（页面级分发）。终端里被白名单拦截的键
 *   已经 stopPropagation，到不了这里——同一次按键动作只触发一次（单次分发）；即使漏过来，
 *   页面级的规则①（目标在终端宿主内不分发）还会再挡一道。
 * - 按 store 的开合渲染命令面板与快捷键一览，各自包在 SurfaceBoundary 里（5.4：面板抛错只塌
 *   该面）。两个面板都自带 Esc 栈登记、portal 与各自的内部边界；互斥在注册表的动作里。
 *
 * 旧的页面级快捷键 effect（App.tsx / ProjectSidebar.tsx / SshServerSidebar.tsx）原样保留：
 * 五个既有条目受 store.pageShortcutsEnabled 门控，缺省 false——本宿主挂上后旧行为不变，
 * S8a 删除旧 effect 的同一改动里置 true。
 */

import { useEffect } from 'react'
import type { ReactElement } from 'react'
import { dispatchPageShortcut } from '../shortcuts'
import { useAppStore } from '../store'
import { CommandPalette } from './CommandPalette'
import { ShortcutSheet } from './ShortcutSheet'
import { SurfaceBoundary } from './ErrorBoundary'

export function ShortcutHost(): ReactElement {
  const paletteOpen = useAppStore((s) => s.paletteOpen)
  const sheetOpen = useAppStore((s) => s.shortcutSheetOpen)

  useEffect(() => {
    const onKey = (ev: KeyboardEvent): void => {
      if (dispatchPageShortcut(ev)) ev.preventDefault()
    }
    // 冒泡阶段：让终端宿主与输入框先处理——规则①②就是看事件目标落在哪
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  return (
    <>
      {paletteOpen && (
        <SurfaceBoundary>
          <CommandPalette />
        </SurfaceBoundary>
      )}
      {sheetOpen && (
        <SurfaceBoundary>
          <ShortcutSheet />
        </SurfaceBoundary>
      )}
    </>
  )
}
