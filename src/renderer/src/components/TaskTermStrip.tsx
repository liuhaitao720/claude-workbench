/**
 * 第 2 步 W4+ 任务终端上下文条（确认单 3.1 任务面 + 4.1–4.4；v2.11 简化，2026-12-01 所有者指令）：
 * 左 = 任务 cwd；右 = **当前使用的模型**（mono 文本，省略号+title 全名）+ 「切换」动作按钮（动词标签）
 * + 占用条（百分比 + token 文字常驻，80% 变 warn 色但文字不变义，4.3）。
 * 浮层（简化后）= 探测到的模型清单：行名即模型名，点击=/model 注入热切换（4.1 主），
 * 行内 ⟳=--resume 重启兜底。档位别名行取消（provider 场景下 CLI 默认档位名无意义）。
 * 模型配置与任务同侧：远程任务由 main 读 VM 侧 providers.json 并以 VM 视角探测（ModelsDetectGet）。
 */
import { useEffect, useState } from 'react'
import type { DeliverablesResult, ModelsDetectResult, TaskRecord } from '../../../shared/types'
import { useAppStore } from '../store'
import { useI18n } from '../i18n'
import { pushEscape } from '../hooks/escape-stack'
import { Icon } from './icons'

/** 4.4 内置模型窗口表：现行全系 200k */
const MODEL_WINDOW = 200_000

export function TaskTermStrip({ task, remote }: { task: TaskRecord; remote: boolean }): React.JSX.Element {
  const tr = useI18n()
  const usage = useAppStore((s) => s.usageByTask[task.id])
  const fetchUsage = useAppStore((s) => s.fetchTaskUsage)
  const inject = useAppStore((s) => s.switchTaskModelInject)
  const restart = useAppStore((s) => s.switchTaskModelRestart)
  const [open, setOpen] = useState(false)
  const [detect, setDetect] = useState<ModelsDetectResult | null>(null)
  const [filesOpen, setFilesOpen] = useState(false)
  const [files, setFiles] = useState<DeliverablesResult | null>(null)
  const taskCid = useAppStore((s) => s.projects.find((p) => p.id === task.projectId)?.connectionId)

  // 4.2：本机任务前台 2s 轮询；远程不轮询（显示「—」——jsonl 在 VM 侧，随第 3 步发版）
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

  // 浮层开时拉探测结果（provider 预设/探测 ∪ 历史 ∪ 缺省/固定模型）
  useEffect(() => {
    if (!open) return
    let alive = true
    void window.cwb.modelsDetectGet(task.id).then((r) => {
      if (alive) setDetect(r)
    })
    return () => {
      alive = false
    }
  }, [open, task.id])

  // 2026-12-01 所有者指令：交付清单浮层（.cwb/deliverables.json；本机 fs / 远程 SFTP）
  useEffect(() => {
    if (!filesOpen) return
    let alive = true
    void window.cwb.deliverablesGet(task.id).then((r) => {
      if (alive) setFiles(r)
    })
    return () => {
      alive = false
    }
  }, [filesOpen, task.id])

  useEffect(() => {
    if (!filesOpen) return
    return pushEscape(() => setFilesOpen(false))
  }, [filesOpen])

  const tokens = usage?.tokens ?? null
  const pct = tokens === null ? null : Math.min(100, Math.round((tokens / MODEL_WINDOW) * 100))
  /** 路径辅助（posix/win 双分隔符） */
  const dirOf = (p: string): string => {
    const i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'))
    return i > 0 ? p.slice(0, i) : p
  }
  const baseOf = (p: string): string => {
    const i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'))
    return i >= 0 ? p.slice(i + 1) : p
  }
  const openLocal = (target: string): void => {
    void window.cwb.openLocalPath(target)
  }
  const locateRemote = (target: string): void => {
    if (taskCid === undefined) return
    // 复用定向开台链：文件面板导航到文件所在目录（显式跟随）
    void useAppStore.getState().openSshConsole(taskCid, dirOf(target))
  }
  const downloadRemote = (target: string): void => {
    if (taskCid === undefined) return
    void window.cwb.downloadRemoteFile(taskCid, target, baseOf(target))
  }

  // 当前使用的模型：会话实测（jsonl）优先 → 任务固定模型 → 「—」
  const currentModel = usage?.model ?? (task.model !== undefined && task.model !== '' ? task.model : '—')

  return (
    <div className="ctxbar" data-testid="task-ctxbar">
      <span className="path" title={task.cwd}>
        {task.cwd}
      </span>
      {/* 当前使用的模型（值文本，非按钮；省略号 + title 全名） */}
      <span className="ctxbar-model mono" data-testid="current-model" title={currentModel}>
        {currentModel}
      </span>
      {/* 2026-12-01 所有者指令：「文件」= 交付清单浮层（本机打开文件/目录；远程定位/下载/复制） */}
      <span style={{ position: 'relative', display: 'inline-flex' }}>
        <button
          type="button"
          className="ctx-btn"
          data-testid="files-btn"
          aria-haspopup="dialog"
          aria-expanded={filesOpen}
          title={tr('term.filesTitle')}
          aria-label={tr('term.filesTitle')}
          onClick={() => setFilesOpen((v) => !v)}
        >
          <Icon name="folder" size={12} />
          {tr('term.filesButton')}
          <Icon name="chevron-down" size={12} />
        </button>
        {filesOpen && (
          <div className="term-files-pop" role="dialog" aria-label={tr('term.filesTitle')}>
            <span className="term-files-head">{tr('term.filesTitle')}</span>
            {files !== null && files.files.length > 0 ? (
              files.files.map((f) => (
                <div key={f.path} className="term-files-row" data-testid="deliverable-row">
                  <span className="term-files-path mono" title={f.path}>
                    {f.label !== undefined ? `${f.label} · ${f.path}` : f.path}
                  </span>
                  <span className="term-files-acts">
                    {files.remote === true ? (
                      <>
                        <button type="button" className="btn small" onClick={() => locateRemote(f.path)}>
                          {tr('term.fileLocate')}
                        </button>
                        <button type="button" className="btn small" onClick={() => downloadRemote(f.path)}>
                          {tr('term.fileDownload')}
                        </button>
                        <button
                          type="button"
                          className="btn small"
                          onClick={() => void window.cwb.clipboardWriteText(f.path)}
                        >
                          {tr('term.fileCopyPath')}
                        </button>
                      </>
                    ) : (
                      <>
                        <button type="button" className="btn small" onClick={() => openLocal(f.path)}>
                          {tr('term.fileOpen')}
                        </button>
                        <button type="button" className="btn small" onClick={() => openLocal(dirOf(f.path))}>
                          {tr('term.fileOpenDir')}
                        </button>
                      </>
                    )}
                  </span>
                </div>
              ))
            ) : (
              <span className="term-files-empty">{files === null ? '…' : tr('term.filesEmpty')}</span>
            )}
            {files?.remote !== true && (
              <div className="term-files-foot">
                <button type="button" className="btn small" onClick={() => openLocal(task.cwd)}>
                  {tr('term.openProjectDir')}
                </button>
              </div>
            )}
          </div>
        )}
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
          {tr('term.modelSwitch')}
          <Icon name="chevron-down" size={12} />
        </button>
        {open && (
          <div className="term-model-pop" role="menu" aria-label={tr('term.modelTitle')}>
            <div className="term-model-rows" data-testid="model-provider-rows">
              <span className="term-model-detect-label">
                {tr('term.modelDetected')}
                {detect?.providerName !== undefined ? ` · ${detect.providerName}` : ''}
                {detect?.remote === true ? tr('term.modelRemoteTag') : ''}
              </span>
              {detect !== null && detect.models.length > 0 ? (
                detect.models.map((m) => (
                  <div key={m} className="term-model-row">
                    <button
                      type="button"
                      role="menuitem"
                      className="ctx-menu-item mono"
                      title={m}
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
                ))
              ) : (
                <span className="term-model-detect-empty">{tr('term.modelNone')}</span>
              )}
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