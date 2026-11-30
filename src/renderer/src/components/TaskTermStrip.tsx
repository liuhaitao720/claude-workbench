/**
 * 第 2 步 W4：任务终端上下文条（确认单 3.1 任务面 + 4.1–4.4）。
 * 左 = 任务 cwd；右 = 模型 ▾（切换：/model 注入主路线 4.1；每行 ⟳ = --resume 重启兜底路线）
 * + 占用条（百分比 + token 文字常驻，80% 变 warn 色但文字不变义，4.3）。
 * 远程任务占用显示「—」（4.2：随第 3 步 cwb-server 发版上车）。
 */
import { useEffect, useState } from 'react'
import type { TaskRecord } from '../../../shared/types'
import { useAppStore } from '../store'
import { useI18n } from '../i18n'
import { pushEscape } from '../hooks/escape-stack'
import { Icon } from './icons'

/** 4.4 内置模型窗口表：现行全系 200k；自由输入模型同按此回退 */
const MODEL_WINDOW = 200_000

const MODELS: Array<{
  id: string
  labelKey: 'term.model.opus' | 'term.model.sonnet' | 'term.model.haiku' | 'term.model.fable'
}> = [
  { id: 'opus', labelKey: 'term.model.opus' },
  { id: 'sonnet', labelKey: 'term.model.sonnet' },
  { id: 'haiku', labelKey: 'term.model.haiku' },
  { id: 'fable', labelKey: 'term.model.fable' }
]

export function TaskTermStrip({ task, remote }: { task: TaskRecord; remote: boolean }): React.JSX.Element {
  const tr = useI18n()
  const usage = useAppStore((s) => s.usageByTask[task.id])
  const fetchUsage = useAppStore((s) => s.fetchTaskUsage)
  const inject = useAppStore((s) => s.switchTaskModelInject)
  const restart = useAppStore((s) => s.switchTaskModelRestart)
  const [open, setOpen] = useState(false)
  const [free, setFree] = useState('')

  // 4.2：本机任务前台 2s 轮询；远程不轮询（显示「—」）
  useEffect(() => {
    if (remote) return
    void fetchUsage(task.id)
    const h = setInterval(() => void fetchUsage(task.id), 2000)
    return () => clearInterval(h)
  }, [task.id, remote, fetchUsage])

  useEffect(() => {
    if (!open) return
    return pushEscape(() => setOpen(false))
  }, [open])

  const tokens = usage?.tokens ?? null
  const pct = tokens === null ? null : Math.min(100, Math.round((tokens / MODEL_WINDOW) * 100))
  const modelLabel = usage?.model ?? task.model ?? tr('term.modelButton')

  return (
    <div className="ctxbar" data-testid="task-ctxbar">
      <span className="path" title={task.cwd}>
        {task.cwd}
      </span>
      <span style={{ position: 'relative', display: 'inline-flex' }}>
        <button
          type="button"
          className="ctx-btn"
          data-testid="model-btn"
          aria-haspopup="menu"
          aria-expanded={open}
          title={tr('term.modelTitle')}
          aria-label={tr('term.modelTitle')}
          onClick={() => setOpen((v) => !v)}
        >
          <Icon name="cpu" size={12} />
          {modelLabel}
          <Icon name="chevron-down" size={12} />
        </button>
        {open && (
          <div className="term-model-pop" role="menu" aria-label={tr('term.modelTitle')}>
            {MODELS.map((m) => (
              <div key={m.id} className="term-model-row">
                <button
                  type="button"
                  role="menuitem"
                  className="ctx-menu-item"
                  onClick={() => {
                    inject(task.id, m.id)
                    setOpen(false)
                  }}
                >
                  {tr(m.labelKey)}
                </button>
                <button
                  type="button"
                  className="btn-icon"
                  title={tr('term.modelRestart')}
                  aria-label={tr('term.modelRestart')}
                  onClick={() => {
                    void restart(task.id, m.id)
                    setOpen(false)
                  }}
                >
                  <Icon name="refresh" size={12} />
                </button>
              </div>
            ))}
            <div className="ctx-sep" />
            <div style={{ display: 'flex', gap: 6, padding: '4px 8px' }}>
              <input
                className="git-dialog-input"
                value={free}
                placeholder={tr('term.modelFree')}
                aria-label={tr('term.modelFree')}
                onChange={(e) => setFree(e.target.value)}
              />
              <button
                type="button"
                className="btn small"
                disabled={free.trim() === ''}
                onClick={() => {
                  inject(task.id, free.trim())
                  setFree('')
                  setOpen(false)
                }}
              >
                {tr('term.modelButton')}
              </button>
              <button
                type="button"
                className="btn small"
                disabled={free.trim() === ''}
                title={tr('term.modelRestart')}
                onClick={() => {
                  void restart(task.id, free.trim())
                  setFree('')
                  setOpen(false)
                }}
              >
                <Icon name="refresh" size={12} />
              </button>
            </div>
          </div>
        )}
      </span>
      {remote ? (
        <span className="occ-text" data-testid="usage-text">
          —
        </span>
      ) : (
        <>
          <span className={`occ${pct !== null && pct >= 80 ? ' hot' : ''}`} data-testid="usage-bar" aria-hidden="true">
            <i style={{ width: `${pct ?? 0}%` }} />
          </span>
          <span className="occ-text" data-testid="usage-text">
            {pct === null ? '—' : `${pct}% · ${Math.round((tokens ?? 0) / 1000)}k/${MODEL_WINDOW / 1000}k`}
          </span>
        </>
      )}
    </div>
  )
}
