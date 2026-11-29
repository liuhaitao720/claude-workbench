import { Component, type ErrorInfo, type ReactElement, type ReactNode } from 'react'
import { useI18n } from '../i18n'
import { Icon } from './icons'

/**
 * v2.3.0 错误边界（确认单 5.4；契约 C-11）。此前 renderer 没有任何错误边界——
 * 任一子组件抛错会让 React 卸载整棵树，界面直接白屏且没有「重新加载」入口。
 *
 * - `SurfaceBoundary`：包住侧栏 / TabBar / 浮层等各个面，子组件抛错只降级本面；
 * - `variant="terminal"`：终端区变体，文案改为「界面出错 / 重新加载」。
 * 「重试」与「重新加载」都是 React 级重挂载（清错误态让子树重新渲染），
 * 不做整页 reload——活动态只在内存，整页刷新会丢。
 */

function errorMessage(error: Error): string {
  const text = error instanceof Error ? error.message : String(error)
  return text.length > 200 ? `${text.slice(0, 200)}…` : text
}

interface FallbackProps {
  variant: 'surface' | 'terminal'
  message: string
  onRetry: () => void
  /** 浮层类槽位：崩了之后把开合状态复位（否则设置弹窗崩了就关不掉） */
  onDismiss?: () => void
}

function BoundaryFallback({ variant, message, onRetry, onDismiss }: FallbackProps): ReactElement {
  const t = useI18n()
  const isTerminal = variant === 'terminal'
  return (
    <div
      className={isTerminal ? 'boundary-fallback boundary-terminal' : 'boundary-fallback'}
      role="alert"
      data-testid={isTerminal ? 'surface-boundary-terminal' : 'surface-boundary'}
    >
      <Icon name="warn" size={18} />
      <div className="boundary-text">
        <strong>{t(isTerminal ? 'error.terminalTitle' : 'error.surfaceTitle')}</strong>
        {message !== '' ? <span className="boundary-message">{message}</span> : null}
      </div>
      {onDismiss !== undefined ? (
        <button type="button" className="btn small" onClick={onDismiss} data-testid="boundary-dismiss">
          {t('common.close')}
        </button>
      ) : null}
      <button type="button" className="btn small" onClick={onRetry} data-testid="boundary-retry">
        {t(isTerminal ? 'common.reload' : 'common.retry')}
      </button>
    </div>
  )
}

export interface SurfaceBoundaryProps {
  children: ReactNode
  /** 缺省 'surface'（侧栏 / TabBar / 浮层）；'terminal' 为主区终端变体 */
  variant?: 'surface' | 'terminal'
  /** 该键变化时清除错误态（如活动任务切换后，旧任务的错误不再压住新任务） */
  resetKey?: unknown
  /**
   * 可选的「关闭」入口：浮层类槽位传入（把开合状态复位）。不传则降级面只有「重试」
   */
  dismiss?: () => void
}

interface BoundaryState {
  error: Error | null
}

export class SurfaceBoundary extends Component<SurfaceBoundaryProps, BoundaryState> {
  state: BoundaryState = { error: null }

  static getDerivedStateFromError(error: Error): BoundaryState {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    // 只记元数据（错误名与出错组件位置），不带业务数据（1.35）；完整堆栈由 React 自身打印
    const where = info.componentStack?.split('\n')[1]?.trim() ?? ''
    console.error(`[cwb] surface boundary: ${error?.name ?? 'Error'} ${where}`)
  }

  componentDidUpdate(prev: SurfaceBoundaryProps): void {
    if (this.state.error !== null && !Object.is(prev.resetKey, this.props.resetKey)) {
      this.setState({ error: null })
    }
  }

  private retry = (): void => {
    this.setState({ error: null })
  }

  render(): ReactNode {
    if (this.state.error !== null) {
      return (
        <BoundaryFallback
          variant={this.props.variant ?? 'surface'}
          message={errorMessage(this.state.error)}
          onRetry={this.retry}
          onDismiss={this.props.dismiss}
        />
      )
    }
    return this.props.children
  }
}
