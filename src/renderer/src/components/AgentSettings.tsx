/**
 * v2.4.1 设置中心「Agent 配置」：总览 / Claude / CodeBuddy 三标签。
 * - 总览：默认 Agent、上下文窗口（全局项）
 * - Claude：CLI 入口 + 模型服务入口（仅 Claude 任务使用）
 * - CodeBuddy：平台 Auth 账号、按作用域的安装、模型费率与积分入口
 * 设计口径：可见 label + 常驻 helper、状态文字不只靠颜色、破坏性操作需确认。
 */
import { useEffect, useRef, useState } from 'react'
import { useAppStore } from '../store'
import { useI18n } from '../i18n'
import { Icon } from './icons'
import { CliOutputView } from './CliOutputView'
import type { IconName } from './icons'
import {
  DEFAULT_CONTEXT_WINDOW_TOKENS,
  MAX_CONTEXT_WINDOW_TOKENS,
  MIN_CONTEXT_WINDOW_TOKENS
} from '../../../shared/context-window'
import type { SettingsSectionId } from '../store'
import type { ProviderConfig, ProviderRegistryState } from '../../../shared/types'

const AGENTS: ReadonlyArray<{
  id: 'claude' | 'codebuddy'
  name: string
  descKey: 'settings.agentClaudeDesc' | 'settings.agentCodebuddyDesc'
  icon: IconName
}> = [
  { id: 'claude', name: 'Claude Code', descKey: 'settings.agentClaudeDesc', icon: 'terminal' },
  { id: 'codebuddy', name: 'CodeBuddy Code', descKey: 'settings.agentCodebuddyDesc', icon: 'cpu' }
]

type AgentTab = 'overview' | 'claude' | 'codebuddy'
const TABS: ReadonlyArray<{ id: AgentTab; labelKey: 'settings.agentTabOverview' | 'settings.agentTabClaude' | 'settings.agentTabCodebuddy' }> = [
  { id: 'overview', labelKey: 'settings.agentTabOverview' },
  { id: 'claude', labelKey: 'settings.agentTabClaude' },
  { id: 'codebuddy', labelKey: 'settings.agentTabCodebuddy' }
]

const CREDITS_URL = 'https://www.codebuddy.cn/home/'
const INSTALL_CMD = 'npm install -g @tencent-ai/codebuddy-code'

export function AgentSettings({
  isLocalScope,
  connectionId,
  onOpenSection,
  providerState,
  onProviderEdit,
  onProviderAdd,
  onDetectModels
}: {
  isLocalScope: boolean
  connectionId?: string
  onOpenSection: (id: SettingsSectionId) => void
  providerState?: ProviderRegistryState
  onProviderEdit?: (p: ProviderConfig) => void
  onProviderAdd?: () => void
  onDetectModels?: () => void
}): React.JSX.Element {
  const t = useI18n()
  const openCodebuddyAccountShell = useAppStore((s) => s.openCodebuddyAccountShell)
  const cancelCodebuddyAccountShell = useAppStore((s) => s.cancelCodebuddyAccountShell)
  const [tab, setTab] = useState<AgentTab>('overview')
  const [accountMsg, setAccountMsg] = useState('')
  const [windowsClosed, setWindowsClosed] = useState(false)
  const [localOs, setLocalOs] = useState<'Windows' | 'Ubuntu' | 'macOS'>(
    () => (window.cwb.platform === 'win32' ? 'Windows' : window.cwb.platform === 'linux' ? 'Ubuntu' : 'macOS')
  )
  const [accountCmdId, setAccountCmdId] = useState<string | null>(null)
  const [accountError, setAccountError] = useState('')
  const accountCmdRef = useRef<string | null>(null)
  const [remoteAccountMsg, setRemoteAccountMsg] = useState('')
  const [remoteAccountError, setRemoteAccountError] = useState('')
  const remoteAccountSidRef = useRef<string | null>(null)
  const [installCmdId, setInstallCmdId] = useState<string | null>(null)
  const [installError, setInstallError] = useState('')
  const installCmdRef = useRef<string | null>(null)
  useEffect(
    () => () => {
      const accountId = accountCmdRef.current
      if (accountId !== null) void window.cwb.killCliCommand(accountId)
      const id = installCmdRef.current
      if (id !== null) void window.cwb.killCliCommand(id)
      const remoteSid = remoteAccountSidRef.current
      if (remoteSid !== null) cancelCodebuddyAccountShell(remoteSid)
    },
    []
  )

  const defaultAgentId = useAppStore((s) => s.uiSettings.defaultAgentId) ?? 'claude'
  const setDefaultAgent = useAppStore((s) => s.setDefaultAgent)
  const contextWindowTokens =
    useAppStore((s) => s.uiSettings.contextWindowTokens) ?? DEFAULT_CONTEXT_WINDOW_TOKENS
  const setContextWindowTokens = useAppStore((s) => s.setContextWindowTokens)
  const compactOnly = useAppStore((s) => s.uiSettings.compactOnly) ?? false
  const setCompactOnly = useAppStore((s) => s.setCompactOnly)
  const openSshConsole = useAppStore((s) => s.openSshConsole)
  const [windowDraft, setWindowDraft] = useState(String(contextWindowTokens))
  const [windowMsg, setWindowMsg] = useState('')
  useEffect(() => setWindowDraft(String(contextWindowTokens)), [contextWindowTokens])

  const commitWindow = (): void => {
    const n = Number(windowDraft)
    if (Number.isFinite(n) && n >= MIN_CONTEXT_WINDOW_TOKENS && n <= MAX_CONTEXT_WINDOW_TOKENS) {
      void setContextWindowTokens(Math.round(n))
      setWindowMsg(t('settings.windowSaved', { value: Math.round(n).toLocaleString() }))
    } else {
      setWindowDraft(String(contextWindowTokens))
      setWindowMsg(t('settings.windowInvalid'))
    }
  }

  // 设计稿口径：用户勾选「已关闭所有 CodeBuddy 任务窗口」即放闸。
  // 仍检测到打开的任务窗口时只提醒，不额外阻断——否则在 CodeBuddy 任务中永远无法切换账号。
  const codebuddyTaskOpen = useAppStore((s) =>
    s.openTaskIds.some((id) => s.tasks.find((task) => task.id === id)?.agentId === 'codebuddy')
  )
  const gateReady = windowsClosed

  /** v2.4.2：一次性运行 codebuddy /login 或 /logout（隐藏 CLI，不写任务终端） */
  const startAccountCommand = async (command: '/login' | '/logout'): Promise<void> => {
    if (!gateReady) return
    if (command === '/logout' && !window.confirm(t('settings.agentLogoutConfirm'))) return
    try {
      const r = await window.cwb.codebuddyAccountCommand(command)
      accountCmdRef.current = r.commandId
      setAccountCmdId(r.commandId)
      setAccountError('')
      setAccountMsg(command === '/login' ? t('settings.agentAccountStarted') : t('settings.agentLogoutStarted'))
    } catch (err) {
      setAccountError(err instanceof Error ? err.message : String(err))
    }
  }

  /**
   * 2026-12-03：远程账号切换——/login 是需方向键选择的 TUI，远程 exec 无 stdin，
   * 必须打开交互式 SSH 终端并注入命令；本机那条只读 CliOutputView 路径不适用。
   */
  const startRemoteAccountCommand = async (command: '/login' | '/logout'): Promise<void> => {
    if (!gateReady || connectionId === undefined || connectionId === '') return
    if (command === '/logout' && !window.confirm(t('settings.agentLogoutConfirm'))) return
    setRemoteAccountError('')
    try {
      const r = await openCodebuddyAccountShell(connectionId, command)
      if (!r.ok) {
        setRemoteAccountError(r.error ?? t('settings.agentRemoteAccountFailed'))
        return
      }
      remoteAccountSidRef.current = r.sid ?? null
      setRemoteAccountMsg(
        command === '/login'
          ? t('settings.agentRemoteSwitchStarted')
          : t('settings.agentRemoteLogoutStarted')
      )
    } catch (err) {
      setRemoteAccountError(err instanceof Error ? err.message : String(err))
    }
  }

  /** v2.4.2：远程安装 CodeBuddy——复用 claude CLI 的 SSH 通道，输出回投 cli-output */
  const installRemote = async (): Promise<void> => {
    if (connectionId === undefined || connectionId === '') return
    try {
      const r = await window.cwb.installCodebuddyCli(connectionId)
      installCmdRef.current = r.commandId
      setInstallCmdId(r.commandId)
      setInstallError('')
    } catch (err) {
      setInstallError(err instanceof Error ? err.message : String(err))
    }
  }

  const copyInstall = (): void => {
    void navigator.clipboard?.writeText(INSTALL_CMD)
    setAccountMsg(t('settings.agentCopyCommand'))
  }

  return (
    <div className="dialog-section">
      <p className="section-title">{t('settings.sectionAgents')}</p>
      <p className="hint-small">{t('settings.agentsIntro')}</p>

      <div className="seg-tabs agent-tabs" role="tablist" aria-label={t('settings.sectionAgents')}>
        {TABS.map((item, index) => (
          <button
            key={item.id}
            id={`agent-tab-${item.id}`}
            type="button"
            role="tab"
            aria-selected={tab === item.id}
            aria-controls={`agent-panel-${item.id}`}
            tabIndex={tab === item.id ? 0 : -1}
            className={tab === item.id ? 'seg-tab active' : 'seg-tab'}
            onClick={() => setTab(item.id)}
            onKeyDown={(e) => {
              if (!['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(e.key)) return
              e.preventDefault()
              const next = e.key === 'ArrowRight' ? (index + 1) % TABS.length
                : e.key === 'ArrowLeft' ? (index - 1 + TABS.length) % TABS.length
                : e.key === 'Home' ? 0 : TABS.length - 1
              setTab(TABS[next]!.id)
              document.getElementById(`agent-tab-${TABS[next]!.id}`)?.focus()
            }}
          >
            {t(item.labelKey)}
          </button>
        ))}
      </div>

      {tab === 'overview' && (
        <div role="tabpanel" id="agent-panel-overview" aria-labelledby="agent-tab-overview">
          <>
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

          <div className="agent-info">
            <p className="form-subtitle">{t('settings.contextWindowTitle')}</p>
            <p className="hint-small">{t('settings.contextWindowHint')}</p>
            <div className="form-row">
              <label className="form-label" htmlFor="context-window-tokens">
                {t('settings.contextWindowLabel')}
              </label>
              <div className="form-control">
                <input
                  id="context-window-tokens"
                  className="settings-num"
                  type="number"
                  min={MIN_CONTEXT_WINDOW_TOKENS}
                  max={MAX_CONTEXT_WINDOW_TOKENS}
                  step={1000}
                  value={windowDraft}
                  onChange={(e) => setWindowDraft(e.target.value)}
                  onBlur={commitWindow}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') e.currentTarget.blur()
                  }}
                />
                <span className="hint-inline">token</span>
              </div>
            </div>
            <p className="hint-small" role="status" aria-live="polite">{windowMsg}</p>
            <label className="check-line" htmlFor="compact-only">
              <input
                id="compact-only"
                type="checkbox"
                checked={compactOnly}
                onChange={(e) => void setCompactOnly(e.target.checked)}
              />
              <span>
                {t('settings.compactOnlyLabel')}
                <span className="hint-inline">{t('settings.compactOnlyHint')}</span>
              </span>
            </label>
            <details>
              <summary className="token-rules-summary">{t('about.tokenRulesTitle')}</summary>
              <pre className="token-rules-pre">
                {t('about.tokenRules', { window: Math.round(contextWindowTokens / 1000) })}
              </pre>
            </details>
          </div>
          </>
        </div>
      )}

      {tab === 'claude' && (
        <div role="tabpanel" id="agent-panel-claude" aria-labelledby="agent-tab-claude">
          <>
          <div className="agent-info" role="status">
            <div className="card-head">
              <p className="form-subtitle">{t('settings.agentCliTitle')}</p>
              <span className="pill">{t('settings.agentClaudeInstalled')}</span>
            </div>
            <p className="hint-small">{t('settings.agentLoginPlatform')}</p>
            <div className="kv-info">
              <span>{t('settings.agentClaudePath')}</span><span className="mono">claude</span>
              <span>{t('settings.agentClaudeLogin')}</span><span>{t('settings.agentLoginPlatform')}</span>
            </div>
            <button type="button" className="btn small" onClick={() => onOpenSection('cli')}>
              {t('settings.agentOpenCli')}
            </button>
          </div>
          <div className="agent-info" role="status">
            <div className="card-head">
              <p className="form-subtitle">{t('settings.agentProvidersTitle')}</p>
              <span className="pill neutral">{t('settings.agentProvidersOnlyClaude')}</span>
            </div>
            <p className="hint-small">{t('settings.agentProvidersHint')}</p>
            {(providerState?.providers ?? []).map((p) => (
              <div className="provider-row" key={p.id}>
                <span className="name">{p.name}</span>
                <span className="meta mono">{p.baseUrl}</span>
                {providerState?.defaultProviderId === p.id && <span className="badge yes">{t('settings.providerDefaultTag')}</span>}
                <span className="spacer" />
                <button type="button" className="btn small" onClick={() => onProviderEdit?.(p)}>
                  {t('common.edit')}
                </button>
              </div>
            ))}
            <div className="dialog-actions">
              <button type="button" className="btn small" onClick={() => onProviderAdd?.()}>
                {t('settings.providerAdd')}
              </button>
              <button type="button" className="btn small" onClick={() => onDetectModels?.()}>
                {t('settings.providerDetect')}
              </button>
            </div>
          </div>
          </>
        </div>
      )}

      {tab === 'codebuddy' && (
        <div role="tabpanel" id="agent-panel-codebuddy" aria-labelledby="agent-tab-codebuddy">
          <>
          <div className="agent-info" role="status">
            <p className="form-subtitle">{t('settings.agentLoginTitle')}</p>
            <p className="hint-small">{t('settings.agentLoginPlatform')}</p>
            <p className="hint-small">
              {isLocalScope ? t('settings.agentLoginLocal') : t('settings.agentLoginRemote')}
            </p>
            {!isLocalScope && connectionId !== undefined && connectionId !== '' && (
              <button type="button" className="btn small" onClick={() => void openSshConsole(connectionId)}>
                {t('settings.agentOpenTerminal')}
              </button>
            )}
          </div>

          {isLocalScope ? (
            <>
              <div className="agent-info" role="status">
                <p className="form-subtitle">{t('settings.agentAccountTitle')}</p>
                <p className="hint-small">{t('settings.agentAccountHint')}</p>
                <label className="dialog-check">
                  <input
                    type="checkbox"
                    checked={windowsClosed}
                    onChange={(e) => setWindowsClosed(e.target.checked)}
                  />
                  {t('settings.agentWindowsClosed')}
                </label>
                <p className="hint-small">{gateReady ? t('settings.agentAccountReady') : t('settings.agentAccountBlocked')}</p>
                {codebuddyTaskOpen && (
                  <p className="hint-small" role="status">{t('settings.agentAccountTaskOpenWarn')}</p>
                )}
                <div className="dialog-actions">
                  <button
                    type="button"
                    className="btn small"
                    disabled={!gateReady}
                    onClick={() => void startAccountCommand('/login')}
                  >
                    {t('settings.agentSwitchAccount')}
                  </button>
                  <button
                    type="button"
                    className="btn small danger"
                    disabled={!gateReady}
                    onClick={() => void startAccountCommand('/logout')}
                  >
                    {t('settings.agentLogout')}
                  </button>
                </div>
                {accountMsg !== '' && (
                  <p className="hint-small" role="status">
                    {accountMsg}
                  </p>
                )}
                <CliOutputView
                  commandId={accountCmdId}
                  exitHint={t('settings.agentAccountExitHint')}
                />
                {accountError !== '' && <p className="hint-small" role="status">{accountError}</p>}
              </div>

              <div className="agent-info">
                <p className="form-subtitle">{t('settings.agentLocalInstall')}</p>
                <div className="form-row">
                  <label className="form-label" htmlFor="cb-local-os">{t('settings.agentLocalOs')}</label>
                  <select id="cb-local-os" value={localOs} onChange={(e) => setLocalOs(e.target.value as typeof localOs)}>
                    <option value="Windows">Windows</option>
                    <option value="Ubuntu">Ubuntu</option>
                    <option value="macOS">macOS</option>
                  </select>
                </div>
                <p className="hint-small mono">{INSTALL_CMD}</p>
                {localOs !== 'Windows' && <p className="hint-small mono">sudo {INSTALL_CMD}</p>}
                <button type="button" className="btn small" onClick={copyInstall}>
                  {t('settings.agentCopyCommand')}
                </button>
              </div>
            </>
          ) : (
            <>
              <div className="agent-info" role="status">
                <p className="form-subtitle">{t('settings.agentAccountTitle')}</p>
                <p className="hint-small">{t('settings.agentRemoteAccountHint')}</p>
                <label className="dialog-check">
                  <input
                    type="checkbox"
                    checked={windowsClosed}
                    onChange={(e) => setWindowsClosed(e.target.checked)}
                  />
                  {t('settings.agentWindowsClosed')}
                </label>
                <p className="hint-small">
                  {gateReady ? t('settings.agentRemoteAccountReady') : t('settings.agentAccountBlocked')}
                </p>
                {codebuddyTaskOpen && (
                  <p className="hint-small" role="status">{t('settings.agentAccountTaskOpenWarn')}</p>
                )}
                <div className="dialog-actions">
                  <button
                    type="button"
                    className="btn small"
                    disabled={!gateReady || connectionId === undefined || connectionId === ''}
                    onClick={() => void startRemoteAccountCommand('/login')}
                  >
                    {t('settings.agentSwitchAccount')}
                  </button>
                  <button
                    type="button"
                    className="btn small danger"
                    disabled={!gateReady || connectionId === undefined || connectionId === ''}
                    onClick={() => void startRemoteAccountCommand('/logout')}
                  >
                    {t('settings.agentLogout')}
                  </button>
                </div>
                {remoteAccountMsg !== '' && <p className="hint-small" role="status">{remoteAccountMsg}</p>}
                {remoteAccountError !== '' && <p className="hint-small" role="status">{remoteAccountError}</p>}
              </div>

              <div className="agent-info" role="status">
                <p className="form-subtitle">{t('settings.agentRemoteInstall')}</p>
                <p className="hint-small">{t('settings.agentRemoteInstallHint')}</p>
                {connectionId !== undefined && connectionId !== '' && (
                  <div className="dialog-actions">
                    <button type="button" className="btn primary small" onClick={() => void installRemote()}>
                      {t('settings.agentInstallRemote')}
                    </button>
                  </div>
                )}
                <CliOutputView
                  commandId={installCmdId}
                  exitHint={t('settings.agentInstallExitHint')}
                />
                {installError !== '' && <p className="hint-small" role="status">{installError}</p>}
              </div>
            </>
          )}

          <div className="agent-info" role="status">
            <p className="form-subtitle">{t('settings.agentModelCredit')}</p>
            <div className="agent-info-hint">
              <span className="hint-small">{t('settings.agentModelCmd')}</span>
              <code className="mono">/model</code>
            </div>
            <p className="hint-small">
              {t('settings.agentModelCreditHint')}{' '}
              <button
                type="button"
                className="help-link"
                onClick={() => void window.cwb.openExternal(CREDITS_URL)}
              >
                {t('settings.agentOpenCredits')}
              </button>
            </p>
          </div>
          </>
        </div>
      )}
    </div>
  )
}
