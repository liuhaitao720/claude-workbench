/**
 * P3 设置中心「Agent CLI」分类：默认 agent、平台 Auth 登录说明、原生模型面板入口。
 * 设计口径（ui-ux-pro-max Quick Reference §1/§5/§8）：
 * - 单选卡片有可见 label + 描述，fieldset/legend 分组，选中态不只靠颜色（check 图标 + 文字）
 * - 登录/费率是说明性状态，用 role=status 播报，不用单独的彩色圆点承载语义
 * - 8px 间距节奏、语义色 token、与现有设置页同一视觉语言；无 emoji 图标
 */
import { useAppStore } from '../store'
import { useI18n } from '../i18n'
import { Icon } from './icons'
import type { IconName } from './icons'

const AGENTS: ReadonlyArray<{
  id: 'claude' | 'codebuddy'
  name: string
  descKey: 'settings.agentClaudeDesc' | 'settings.agentCodebuddyDesc'
  icon: IconName
}> = [
  { id: 'claude', name: 'Claude Code', descKey: 'settings.agentClaudeDesc', icon: 'terminal' },
  { id: 'codebuddy', name: 'CodeBuddy Code', descKey: 'settings.agentCodebuddyDesc', icon: 'cpu' }
]

export function AgentSettings({
  isLocalScope,
  connectionId
}: {
  isLocalScope: boolean
  connectionId?: string
}): React.JSX.Element {
  const t = useI18n()
  const defaultAgentId = useAppStore((s) => s.uiSettings.defaultAgentId) ?? 'claude'
  const setDefaultAgent = useAppStore((s) => s.setDefaultAgent)
  const openSshConsole = useAppStore((s) => s.openSshConsole)

  return (
    <div className="dialog-section">
      <p className="section-title">{t('settings.sectionAgents')}</p>
      <p className="hint-small">{t('settings.agentsIntro')}</p>

      <fieldset className="agent-picker">
        <legend className="form-subtitle">{t('settings.agentDefaultTitle')}</legend>
        {AGENTS.map((agent) => {
          const active = defaultAgentId === agent.id
          return (
            <label key={agent.id} className={`agent-card${active ? ' active' : ''}`}>
              <input
                type="radio"
                name="default-agent"
                value={agent.id}
                checked={active}
                onChange={() => void setDefaultAgent(agent.id)}
              />
              <span className="agent-card-icon" aria-hidden="true">
                <Icon name={agent.icon} size={16} />
              </span>
              <span className="agent-card-body">
                <span className="agent-card-name">{agent.name}</span>
                <span className="agent-card-desc">{t(agent.descKey)}</span>
              </span>
              <span className="agent-card-state">
                {active ? (
                  <>
                    <Icon name="check" size={12} aria-hidden="true" />
                    {t('settings.agentIsDefault')}
                  </>
                ) : (
                  t('settings.agentSetDefault')
                )}
              </span>
            </label>
          )
        })}
      </fieldset>

      <div className="agent-info" role="status">
        <p className="form-subtitle">{t('settings.agentLoginTitle')}</p>
        <p className="hint-small">{t('settings.agentLoginPlatform')}</p>
        <p className="hint-small">
          {isLocalScope ? t('settings.agentLoginLocal') : t('settings.agentLoginRemote')}
        </p>
        {!isLocalScope && connectionId !== undefined && connectionId !== '' && (
          <button
            type="button"
            className="btn small"
            onClick={() => void openSshConsole(connectionId)}
          >
            {t('settings.agentOpenTerminal')}
          </button>
        )}
      </div>

      <div className="agent-info" role="status">
        <p className="form-subtitle">{t('settings.agentModelTitle')}</p>
        <p className="hint-small">{t('settings.agentModelHint')}</p>
      </div>
    </div>
  )
}
