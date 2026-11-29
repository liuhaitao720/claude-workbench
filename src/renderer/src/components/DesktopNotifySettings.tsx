import { useI18n } from '../i18n'
import { useAppStore } from '../store'
import { resolveDesktopNotifyFlags } from '../../../shared/desktop-notify'

/**
 * v2.3.0 设置页「桌面提醒」开关区（确认单 1.17=A / 1.19=A / 1.20=A）。
 *
 * - 四个独立开关 awaiting / stopFailure / stop / exit，与 webhook 推送事件开关互不影响
 *   （推送「不在场才发」，桌面提醒「在场看别处也发」——两条通道不共用门控）；
 * - 本机设置：存本机 settings.json，经 store.setDesktopNotify 与当前值合并后整组写回。
 *   所以由 SettingsDialog 挂在远程作用域 LockedGate 之外——推送配置因远程离线被锁时，
 *   这里照常可操作；
 * - 取值一律经 resolveDesktopNotifyFlags：存储语义「缺省不落键」，且 loadSidebarPrefs
 *   完成前 uiSettings.desktopNotify 为 undefined（直接读字段会崩）；
 * - role="group" + aria-label（照 ProjectSidebar 作用域 chips 先例）：同页推送事件开关与本组
 *   有同名项（zh「等待答复」、en「Turn failed」），读屏进入这组时先报组名才分得清。
 *   不用 <fieldset>/<legend>：其 UA 缺省边框 / 内边距需要样式复位，而本块不改 styles.css；
 * - isLocalScope=false（远程 / 新建作用域）时标题追加「· 本机」：页面标题标的是 VM，
 *   而本块存的始终是本机 settings.json。组名不随后缀变。
 */
export function DesktopNotifySettings({ isLocalScope }: { isLocalScope: boolean }) {
  const t = useI18n()
  const stored = useAppStore((s) => s.uiSettings.desktopNotify)
  const setDesktopNotify = useAppStore((s) => s.setDesktopNotify)
  const flags = resolveDesktopNotifyFlags(stored)

  return (
    <div
      className="dialog-section"
      role="group"
      aria-label={t('settings.desktop.title')}
      data-testid="desktop-notify"
    >
      <p className="form-subtitle">
        {t('settings.desktop.title')}
        {!isLocalScope && <span className="scope-suffix">{t('settings.scopeSuffixLocal')}</span>}
      </p>
      {(
        [
          ['awaiting', 'settings.desktop.awaiting'],
          ['stopFailure', 'settings.desktop.stopFailure'],
          ['stop', 'settings.desktop.stop'],
          ['exit', 'settings.desktop.exit']
        ] as const
      ).map(([key, label]) => (
        <label key={key} className="dialog-check">
          <input
            type="checkbox"
            checked={flags[key]}
            onChange={(e) => setDesktopNotify({ [key]: e.target.checked })}
          />
          {t(label)}
        </label>
      ))}
      <p className="hint-small">{t('settings.desktop.hint')}</p>
    </div>
  )
}
