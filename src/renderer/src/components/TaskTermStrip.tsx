/**
 * 第 2 步 W4：任务终端上下文条（确认单 3.1 任务面 + 4.1–4.4；v2.4 改写：2026-12-01 所有者指令）。
 * 左 = 任务 cwd；右 = 模型 ▾ + 占用条（百分比 + token 文字常驻，80% 变 warn 色但文字不变义，4.3）。
 * 模型浮层（4.4 v2.4）：档位四行**带具体模型名**（provider slotModels 优先，缺省内置表）；
 * 「探测到的模型」下拉（provider 预设/探测 ∪ 会话历史观测，ModelsDetectGet）取代自由输入；
 * 每档/下拉值双路线：点击=/model 注入热切换（4.1 主），行内 ⟳=--resume 重启兜底。
 * 远程任务占用显「—」（4.2 随第 3 步发版），模型切换对远程任务不经此条（远程 TUI 自行 /model）。
 */
import { useEffect, useState } from 'react'
import type { ModelsDetectResult, TaskRecord } from '../../../shared/types'
import { useAppStore } from '../store'
import { useI18n } from '../i18n'
import { pushEscape } from '../hooks/escape-stack'
import { Icon } from './icons'

/** 4.4 内置模型窗口表：现行全系 200k */
const MODEL_WINDOW = 200_000

/** 内置档位模型名（官方 CLI 无 provider 时的显示与注入值；与 Claude 5 系模型 ID 对齐） */
const BUILTIN_SLOT_MODELS: Record<'opus' | 'sonnet' | 'haiku' | 'fable', string> = {
  opus: 'claude-opus-5-5',
  sonnet: 'claude-sonnet-5-5',
  haiku: 'claude-haiku-5-5',
  fable: 'claude-fable-5-2'
}

const SLOTS: Array<{ id: keyof typeof BUILTIN_SLOT_MODELS; labelKey: 'term.model.opus' | 'term.model.sonnet' | 'term.model.haiku' | 'term.model.fable' }> = [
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
  const [detect, setDetect] = useState<ModelsDetectResult | null>(null)
  const [sel, setSel] = useState('')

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

  // 浮层开时拉探测结果（provider 预设/探测 ∪ 会话观测 + 档位映射）
  useEffect(() => {
    if (!open) return
    let alive = true
    void window.cwb.modelsDetectGet(task.id).then((r) => {
      if (alive) {
        setDetect(r)
        setSel((cur) => (cur === '' ? (r.models[0] ?? '') : cur))
      }
    })
    return () => {
      alive = false
    }
  }, [open, task.id])

  const tokens = usage?.tokens ?? null
  const pct = tokens === null ? null : Math.min(100, Math.round((tokens / MODEL_WINDOW) * 100))
  const modelLabel = usage?.model ?? task.model ?? tr('term.modelButton')
  const slotName = (id: keyof typeof BUILTIN_SLOT_MODELS): string => detect?.slots[id] ?? BUILTIN_SLOT_MODELS[id]
  // 2026-12-01 验收（owner：四档须显 provider 配置的模型名，而非 CLI 默认档位名）：
  // provider 生效且未配 slotModels 时——行=provider 模型清单（注入/重启双按钮）；无 provider 才回内置档位
  const providerMode =
    detect !== null &&
    detect.hasProvider === true &&
    detect.models.length > 0 &&
    SLOTS.every((x) => detect.slots[x.id] === undefined)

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
            {providerMode && detect !== null ? (
              <div className="term-model-rows" data-testid="model-provider-rows">
                <span className="term-model-detect-label">
                  {tr('term.modelDetected')}
                  {detect.providerName !== undefined ? ` · ${detect.providerName}` : ''}
                </span>
                {detect.models.map((m) => (
                  <div key={m} className="term-model-row">
                    <button
                      type="button"
                      role="menuitem"
                      className="ctx-menu-item mono"
                      onClick={() => {
                        inject(task.id, m)
                        setOpen(false)
                      }}
                    >
                      {m}
                    </button>
                    <button
                      type="button"
                      className="btn-icon"
                      title={tr('term.modelRestart')}
                      aria-label={tr('term.modelRestart')}
                      onClick={() => {
                        void restart(task.id, m)
                        setOpen(false)
                      }}
                    >
                      <Icon name="refresh" size={12} />
                    </button>
                  </div>
                ))}
              </div>
            ) : (
            SLOTS.map((m) => (
              <div key={m.id} className="term-model-row">
                <button
                  type="button"
                  role="menuitem"
                  className="ctx-menu-item"
                  data-testid={`model-slot-${m.id}`}
                  onClick={() => {
                    inject(task.id, slotName(m.id))
                    setOpen(false)
                  }}
                >
                  {tr(m.labelKey)}
                  {/* 2026-12-01 所有者指令：档位后带模型名 */}
                  <span className="mono" style={{ marginLeft: 'auto', color: 'var(--text-4)', fontSize: 11 }}>
                    {slotName(m.id)}
                  </span>
                </button>
                <button
                  type="button"
                  className="btn-icon"
                  title={tr('term.modelRestart')}
                  aria-label={tr('term.modelRestart')}
                  onClick={() => {
                    void restart(task.id, slotName(m.id))
                    setOpen(false)
                  }}
                >
                  <Icon name="refresh" size={12} />
                </button>
              </div>
            )))}
            {!providerMode && (
            <>
            <div className="ctx-sep" />
            <div className="term-model-detect" data-testid="model-detect">
              <span className="term-model-detect-label">{tr('term.modelDetected')}</span>
              {detect !== null && detect.models.length > 0 ? (
                <div style={{ display: 'flex', gap: 6, padding: '4px 8px' }}>
                  <select
                    className="git-dialog-input"
                    data-testid="model-select"
                    value={sel}
                    aria-label={tr('term.modelDetected')}
                    onChange={(e) => setSel(e.target.value)}
                  >
                    {detect.models.map((m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="btn small"
                    disabled={sel === ''}
                    onClick={() => {
                      inject(task.id, sel)
                      setOpen(false)
                    }}
                  >
                    {tr('term.modelButton')}
                  </button>
                  <button
                    type="button"
                    className="btn small"
                    disabled={sel === ''}
                    title={tr('term.modelRestart')}
                    onClick={() => {
                      void restart(task.id, sel)
                      setOpen(false)
                    }}
                  >
                    <Icon name="refresh" size={12} />
                  </button>
                </div>
              ) : (
                <span className="term-model-detect-empty">{tr('term.modelNone')}</span>
              )}
            </div>
            </>
            )}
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
