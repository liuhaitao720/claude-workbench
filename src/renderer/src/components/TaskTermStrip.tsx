/**
 * 第 2 步 W4+ 任务终端上下文条（确认单 3.1 任务面 + 4.1–4.4；v2.11 简化，2026-12-01 所有者指令）：
 * 左 = 任务 cwd；右 = **当前使用的模型**（mono 文本，省略号+title 全名）+ 「切换」动作按钮（动词标签）
 * + 占用条（百分比 + token 文字常驻，80% 变 warn 色但文字不变义，4.3）。
 * 浮层（简化后）= 探测到的模型清单：行名即模型名，点击=/model 注入热切换（4.1 主），
 * 行内 ⟳=--resume 重启兜底。档位别名行取消（provider 场景下 CLI 默认档位名无意义）。
 * 模型配置与任务同侧：远程任务由 main 读 VM 侧 providers.json 并以 VM 视角探测（ModelsDetectGet）。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type {
  DeliverablesResult,
  ModelsDetectResult,
  TaskRecord,
  TaskUsageSnapshot,
  TransferItem
} from '../../../shared/types'
import { DEFAULT_CONTEXT_WINDOW_TOKENS } from '../../../shared/context-window'
import { isDeliverableFile } from '../../../shared/deliverable-files'
import { useAppStore } from '../store'
import { useI18n } from '../i18n'
import { pushEscape } from '../hooks/escape-stack'
import { Icon } from './icons'
import { computeTransfersPos, TransfersPopoverContent } from './TransfersPopover'

/**
 * 2026-12-01 所有者反馈「2 个弹窗显示位置有点怪，没有整体排列」：
 * 完整传输浮窗贴「文件」浮窗侧边、顶部对齐（左侧优先，空间不足则右侧）；
 * 文件浮窗不可测时回退右下角（download manager 惯例）。
 */
export function computeXferPosBesideFiles(
  filesRect: { left: number; top: number; right: number; height: number } | null,
  vw: number,
  vh: number
): { left: number; top: number; maxHeight: number } {
  const w = Math.min(360, vw - 16)
  if (filesRect === null || filesRect.right - filesRect.left <= 0) {
    return computeTransfersPos(null, vw, vh)
  }
  const leftBeside = filesRect.left - w - 8
  const left = leftBeside >= 8 ? leftBeside : Math.min(filesRect.right + 8, vw - w - 8)
  const top = Math.max(8, Math.min(filesRect.top, vh - 96))
  const maxHeight = Math.max(240, Math.min(filesRect.height, vh - top - 12))
  return { left, top: Math.max(8, top), maxHeight: Math.min(maxHeight, vh - Math.max(8, top) - 12) }
}

/**
 * CodeBuddy 积分余额（2026-12-01 官方文档核实）：CLI 无余额命令、无公开 API；
 * 余额只在官网个人主页「套餐与用量」可见（docs/ide/Account/usage）。
 * 故 App 不解析 PTY、不读取账号令牌，只提供官网入口，数值留「—」不猜。
 */
const CODEBUDDY_USAGE_URL = 'https://www.codebuddy.cn/home/'

/** 4 档（2026-12-01 恢复）：行内容=provider 配置 slotModels；标签用 i18n 档位名 */
const SLOTS: Array<{
  id: 'opus' | 'sonnet' | 'haiku' | 'fable'
  labelKey: 'term.model.opus' | 'term.model.sonnet' | 'term.model.haiku' | 'term.model.fable'
}> = [
  { id: 'opus', labelKey: 'term.model.opus' },
  { id: 'sonnet', labelKey: 'term.model.sonnet' },
  { id: 'haiku', labelKey: 'term.model.haiku' },
  { id: 'fable', labelKey: 'term.model.fable' }
]

/**
 * 2026-12-01 所有者反馈「点清空记录，交付物列表还是一样没有清空」：
 * 「清空记录」清的是浮层里的**全部**记录——交付清单 + 本次会话写入 + 传输记录。
 * 清理时间点与当时可见的路径持久化到 localStorage，重开浮窗/重启应用都不再显示旧记录；
 * 清理之后新写入（mtime 晚于时间点）的文件仍会出现。
 */
const FILES_CLEARED_KEY = 'cwb-files-cleared-v1'
interface ClearedFilesState {
  /** 2026-12-03：只记录清空时间点；文件是否在清空之后被写出由修改时间决定 */
  at: number
}
function readClearedFiles(taskId: string): ClearedFilesState {
  try {
    const raw = window.localStorage.getItem(FILES_CLEARED_KEY)
    const map = (raw === null ? {} : JSON.parse(raw)) as Record<string, ClearedFilesState>
    const hit = map[taskId]
    if (hit !== undefined && typeof hit.at === 'number') return { at: hit.at }
  } catch {
    /* localStorage 不可用/坏数据——按未清空处理 */
  }
  return { at: 0 }
}
/** R2：收工压缩提示的本地静默（确认/忽略后 30 分钟内不再出现） */
const WRAPUP_DISMISS_KEY = 'cwb-wrapup-dismiss-v1'
function readWrapupDismiss(taskId: string): number {
  try {
    const raw = window.localStorage.getItem(WRAPUP_DISMISS_KEY)
    const map = (raw === null ? {} : JSON.parse(raw)) as Record<string, number>
    return typeof map[taskId] === 'number' ? map[taskId]! : 0
  } catch {
    return 0
  }
}
function writeWrapupDismiss(taskId: string, at: number): void {
  try {
    const raw = window.localStorage.getItem(WRAPUP_DISMISS_KEY)
    const map = (raw === null ? {} : JSON.parse(raw)) as Record<string, number>
    map[taskId] = at
    window.localStorage.setItem(WRAPUP_DISMISS_KEY, JSON.stringify(map))
  } catch {
    /* 静默降级：本次会话内 state 仍生效 */
  }
}

function writeClearedFiles(taskId: string, state: ClearedFilesState): void {
  try {
    const raw = window.localStorage.getItem(FILES_CLEARED_KEY)
    const map = (raw === null ? {} : JSON.parse(raw)) as Record<string, ClearedFilesState>
    map[taskId] = state
    window.localStorage.setItem(FILES_CLEARED_KEY, JSON.stringify(map))
  } catch {
    /* 静默降级：本次会话内仍由组件 state 生效 */
  }
}

/** 撤销「清空记录」：删除本任务的清理标记，下次刷新即恢复显示旧交付物 */
function resetClearedFiles(taskId: string): void {
  try {
    const raw = window.localStorage.getItem(FILES_CLEARED_KEY)
    if (raw === null) return
    const map = JSON.parse(raw) as Record<string, ClearedFilesState>
    delete map[taskId]
    window.localStorage.setItem(FILES_CLEARED_KEY, JSON.stringify(map))
  } catch {
    /* 静默降级 */
  }
}

export function TaskTermStrip({ task, remote }: { task: TaskRecord; remote: boolean }): React.JSX.Element {
  const tr = useI18n()
  const localUsage = useAppStore((s) => s.usageByTask[task.id])
  const contextWindow =
    useAppStore((s) => s.uiSettings.contextWindowTokens) ?? DEFAULT_CONTEXT_WINDOW_TOKENS
  const fetchUsage = useAppStore((s) => s.fetchTaskUsage)
  const inject = useAppStore((s) => s.switchTaskModelInject)
  const restart = useAppStore((s) => s.switchTaskModelRestart)
  const [open, setOpen] = useState(false)
  const [detect, setDetect] = useState<ModelsDetectResult | null>(null)
  const [filesOpen, setFilesOpen] = useState(false)
  const [wrapupAt, setWrapupAt] = useState(() => readWrapupDismiss(task.id))
  const [files, setFiles] = useState<DeliverablesResult | null>(null)
  const [sel, setSel] = useState('')
  const [copiedAt, setCopiedAt] = useState(0)
  // 稳定回调：2s 轮询重渲染不得重置「已复制」自动隐藏定时器
  const hideCopied = useCallback(() => setCopiedAt(0), [])
  // 2026-12-01 所有者指令：浮层内嵌传输进度/结果（任务 tab 未挂文件面板时也能看到）
  const [xfer, setXfer] = useState<TransferItem[]>([])
  /** P2：远程任务用量（VM jsonl 尾读；本地任务仍用 store 的 2s 轮询） */
  const [remoteUsage, setRemoteUsage] = useState<TaskUsageSnapshot | null>(null)
  // 2026-12-01 所有者指令：点[下载]直接弹出完整传输弹窗（与文件浮窗并存，不合并）
  const [xferPopOpen, setXferPopOpen] = useState(false)
  const [xferPopPos, setXferPopPos] = useState(() =>
    computeTransfersPos(null, window.innerWidth, window.innerHeight)
  )
  const xferPopRef = useRef<HTMLDivElement>(null)
  const filesPopRef = useRef<HTMLDivElement>(null)
  const taskCid = useAppStore((s) => s.projects.find((p) => p.id === task.projectId)?.connectionId)
  // 2026-12-03：任务活动态（onTaskActivity → store.activityMap）。打包常由代理在任务里
  // 完成，busy→idle 迁移即产物落盘时机——浮窗开着时据此自动重拉交付物。
  const activity = useAppStore((s) => s.activityMap[task.id])
  const usage = remote ? remoteUsage : localUsage

  // 4.2：本机任务前台 2s 轮询；P2 远程任务经 VM jsonl 尾读同样 2s 轮询
  useEffect(() => {
    if (remote) return
    void fetchUsage(task.id)
    const h = setInterval(() => void fetchUsage(task.id), 2000)
    return () => clearInterval(h)
  }, [task.id, remote, fetchUsage])

  useEffect(() => {
    if (!remote || taskCid === undefined || taskCid === '') return
    let alive = true
    const tick = (): void => {
      void window.cwb
        .remoteTaskUsageGet(taskCid, task.cwd, task.sessionId, task.agentId, task.id)
        .then((snap) => {
          if (alive) setRemoteUsage(snap)
        })
        .catch(() => {
          /* 读失败保留旧值（占用条不闪） */
        })
    }
    tick()
    const h = setInterval(tick, 2000)
    return () => {
      alive = false
      clearInterval(h)
    }
  }, [remote, taskCid, task.cwd, task.sessionId, task.agentId])

  useEffect(() => {
    if (!open) return
    return pushEscape(() => setOpen(false))
  }, [open])

  // 浮层开时拉探测结果（provider 预设/探测 ∪ 历史 ∪ 缺省/固定模型）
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

  // 2026-12-01 所有者反馈：点击下载后浮层内直接显示该连接的传输进度与结果
  useEffect(() => {
    if (!filesOpen) return
    let alive = true
    void window.cwb.listTransfers().then((r) => {
      if (alive) setXfer(r)
    })
    const off = window.cwb.onTransfersProgress((items) => setXfer(items))
    return () => {
      alive = false
      off()
    }
  }, [filesOpen])

  // 完整传输弹窗：与「文件」浮窗整体排列（侧边+顶部对齐）；点击外部/Esc 收起
  useEffect(() => {
    if (!xferPopOpen) return
    const align = (): void => {
      const r = filesPopRef.current?.getBoundingClientRect() ?? null
      setXferPopPos(
        computeXferPosBesideFiles(
          r === null ? null : { left: r.left, top: r.top, right: r.right, height: r.height },
          window.innerWidth,
          window.innerHeight
        )
      )
    }
    align()
    const onDown = (ev: MouseEvent): void => {
      if (xferPopRef.current?.contains(ev.target as Node) !== true) setXferPopOpen(false)
    }
    const onKey = (ev: KeyboardEvent): void => {
      if (ev.key === 'Escape') setXferPopOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    window.addEventListener('resize', align)
    window.addEventListener('scroll', align, true)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
      window.removeEventListener('resize', align)
      window.removeEventListener('scroll', align, true)
    }
  }, [xferPopOpen, files])

  const tokens = usage?.tokens ?? null
  const pct = tokens === null ? null : Math.min(100, Math.round((tokens / contextWindow) * 100))
  // R2：空闲且上下文 ≥40% 窗口时提醒收工压缩；确认/忽略后静默 30 分钟
  const showWrapup =
    usage?.idle === true && pct !== null && pct >= 40 && Date.now() - wrapupAt > 30 * 60_000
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
    // 2026-12-01 所有者指令：点[下载]直接弹出完整传输弹窗（与文件浮窗并存，两个浮窗）
    setXferPopOpen(true)
    // 2026-12-01 所有者反馈：不等传输事件——落单的 TransferItem 直接进「传输记录」节；
    // 启动失败/无连接也留一条失败记录（否则用户点下载看不到任何反馈）
    const failRow = (msg: string): void =>
      setXfer((prev) => [
        {
          id: `xfer-err-${Date.now()}`,
          direction: 'download',
          name: baseOf(target),
          status: 'error',
          transferredBytes: 0,
          totalBytes: 0,
          error: msg
        },
        ...prev
      ])
    if (taskCid === undefined) {
      failRow(tr('files.xferError'))
      return
    }
    void window.cwb
      .downloadRemoteFile(taskCid, target, baseOf(target))
      .then((it) => {
        if (it === null) {
          failRow(tr('files.xferError'))
          return
        }
        setXfer((prev) => (prev.some((x) => x.id === it.id) ? prev : [it, ...prev]))
      })
      .catch(() => failRow(tr('files.xferError')))
  }
  /** 交付/会话写入共用行（本机开文件/开目录；远程定位/下载/复制路径） */
  const fileRow = (path: string, label: string | undefined, testId: string): React.JSX.Element => (
    <div key={path} className="term-files-row" data-testid={testId}>
      {/* 2026-12-01 所有者指令：首列仅显文件名（不看长路径），悬停 title 显完整路径 */}
      <span className="term-files-path mono" title={path}>
        {label !== undefined ? `${label} · ${baseOf(path)}` : baseOf(path)}
      </span>
      <span className="term-files-acts">
        {files?.remote === true ? (
          <>
            <button type="button" className="btn small" onClick={() => locateRemote(path)}>
              {tr('term.fileLocate')}
            </button>
            <button type="button" className="btn small" onClick={() => downloadRemote(path)}>
              {tr('term.fileDownload')}
            </button>
            <button
              type="button"
              className="btn small"
              onClick={() => {
                void window.cwb.clipboardWriteText(path)
                setCopiedAt(Date.now())
              }}
            >
              {tr('term.fileCopyPath')}
            </button>
          </>
        ) : (
          <>
            <button type="button" className="btn small" onClick={() => openLocal(path)}>
              {tr('term.fileOpen')}
            </button>
            <button type="button" className="btn small" onClick={() => openLocal(dirOf(path))}>
              {tr('term.fileOpenDir')}
            </button>
          </>
        )}
      </span>
    </div>
  )
  // 2026-12-02 所有者指令：浮窗只展示输出类交付物（设计文档/打包文件）；源码与辅助脚本不展示。
  // 两条数据源（清单 manifest + 会话写入兜底）同口径过滤，本机/远程一致。
  const deliverableFiles = (files?.files ?? []).filter((f) => isDeliverableFile(f.path))
  const deliverableWrites = (files?.sessionWrites ?? []).filter((p) => isDeliverableFile(p))
  const hasRawFiles =
    (files?.files?.length ?? 0) > 0 || (files?.sessionWrites?.length ?? 0) > 0
  // 2026-12-01 所有者反馈：交付清单/会话写入都要被「清空记录」过滤（mtime 晚于清理时间的才可见）
  const cleared = readClearedFiles(task.id)
  // 浮窗打开期间可能刚完成打包——提供刷新入口重新拉取（无需关开浮窗）
  const reloadFiles = async (): Promise<void> => {
    try {
      setFiles(await window.cwb.deliverablesGet(task.id))
    } catch {
      /* 拉取失败保留上一次结果 */
    }
  }
  // 窗口重新获得焦点时重拉一次：打包动作常在主进程/外部终端完成，
  // 浮窗可能是在打包前打开的（旧构建里数据不更新，看起来「依然没有」）。
  useEffect(() => {
    if (!filesOpen) return
    const onFocus = (): void => {
      void reloadFiles()
    }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [filesOpen, task.id])

  // 2026-12-03 所有者指令：任务 busy→idle（Stop/收工）时重拉交付物——打包在代理
  // 任务里完成、浮窗一直开着且焦点未离开时，也能自动看到新产物。只在迁移沿触发，
  // 避免 idle 期间的重复推送造成反复拉取。
  const prevActivityRef = useRef(activity)
  useEffect(() => {
    const prev = prevActivityRef.current
    prevActivityRef.current = activity
    if (filesOpen && activity === 'idle' && prev !== 'idle') void reloadFiles()
  }, [filesOpen, activity, task.id])

  // 2026-12-03 兜底：idle 只在任务 Stop 时到达，打包常在其中途（或外部进程）完成，
  // 浮窗开着时看不到新产物。打开期间低频轮询（5s）——DeliverablesGet 自身做了
  // 扫描上限与失败降级，轮询只更新浮窗数据、不触碰其他 UI 状态。
  useEffect(() => {
    if (!filesOpen) return
    const h = setInterval(() => void reloadFiles(), 5_000)
    return () => clearInterval(h)
  }, [filesOpen, task.id])

  // 2026-12-03 所有者裁决：清空状态只记时间点；文件在清空之后有修改（会话写入日志
  // 时间戳优先、文件系统 mtime 兜底）就显示——同名文件被重新输出同样会被识别为新文件。
  const modifiedOf = (path: string, mtimeMs?: number): number =>
    Math.max(mtimeMs ?? 0, files?.modifiedAt?.[path] ?? 0)
  const isClearedHidden = (path: string, mtimeMs?: number): boolean =>
    cleared.at > 0 && modifiedOf(path, mtimeMs) <= cleared.at
  const visibleFiles = deliverableFiles.filter((f) => !isClearedHidden(f.path, f.mtimeMs))
  // 代理未维护清单时，会话写入的文件也要可见（与清单去重、且同样受清空过滤）
  const swRows = deliverableWrites.filter(
    (p) => !isClearedHidden(p) && !visibleFiles.some((f) => f.path === p)
  )

  // 4 档=provider 配置 slotModels 原样加载（缺失的档不渲染）；当前值=会话实测→任务固定→空
  const slotEntries = SLOTS.map((x) => ({ ...x, name: detect?.slots?.[x.id] })).filter(
    (x): x is (typeof SLOTS)[number] & { name: string } => x.name !== undefined
  )
  const currentRaw = usage?.model ?? (task.model !== undefined && task.model !== '' ? task.model : '')
  const matchedSlot = SLOTS.find((x) => currentRaw !== '' && detect?.slots?.[x.id] === currentRaw)
  const currentDisplay =
    matchedSlot !== undefined
      ? `${tr(matchedSlot.labelKey)} · ${currentRaw}`
      : currentRaw !== ''
        ? currentRaw
        : '—'

  return (
    <>
    <div className="ctxbar" data-testid="task-ctxbar">
      <span className="path" title={task.cwd}>
        {task.cwd}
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
          <div className="term-files-pop" ref={filesPopRef} role="dialog" aria-label={tr('term.filesTitle')}>
            {/* 2026-12-01 所有者指令：标题栏右侧「清空记录」——清掉已结束的传输记录（进行中保留） */}
            <div className="term-files-headbar">
              <span className="term-files-head">{tr('term.filesTitle')}</span>
              <button
                type="button"
                className="btn small"
                data-testid="refresh-files"
                onClick={() => void reloadFiles()}
              >
                {tr('term.filesRefresh')}
              </button>
              {/* 2026-12-02：「清空记录」后若又有新文件，空态不再出现，撤销入口会消失——常驻标题栏 */}
              {cleared.at > 0 && (
                <button
                  type="button"
                  className="btn small"
                  data-testid="undo-clear-files-header"
                  onClick={() => {
                    resetClearedFiles(task.id)
                    void reloadFiles()
                  }}
                >
                  {tr('term.filesUndoClear')}
                </button>
              )}
              {/* 2026-12-01 所有者反馈「依然没有清空记录的按钮」：按钮常显，不再依赖当前是否有记录 */}
              <button
                type="button"
                className="btn small"
                data-testid="clear-records"
                onClick={() => {
                  // 清空浮层全部记录：交付清单 + 会话写入 + 已结束的传输记录（进行中/排队保留）
                  writeClearedFiles(task.id, { at: Date.now() })
                  setFiles((prev) =>
                    prev === null ? null : { ...prev, files: [], sessionWrites: [] }
                  )
                  setXfer((prev) =>
                    prev.filter((i) => i.status === 'active' || i.status === 'queued')
                  )
                  void window.cwb.clearFinishedTransfers()
                }}
              >
                {tr('term.clearRecords')}
              </button>
            </div>
            {files === null && <span className="term-files-empty">…</span>}
            {files !== null && visibleFiles.length === 0 && swRows.length === 0 && (
              <span className="term-files-empty">
                {cleared.at > 0 ? (
                  <>
                    {tr('term.filesClearedHint')}{' '}
                    <button
                      type="button"
                      className="btn small"
                      data-testid="undo-clear-files"
                      onClick={() => {
                        resetClearedFiles(task.id)
                        void reloadFiles()
                      }}
                    >
                      {tr('term.filesUndoClear')}
                    </button>
                  </>
                ) : hasRawFiles ? (
                  tr('term.filesFiltered', {
                    files: files?.files?.length ?? 0,
                    writes: files?.sessionWrites?.length ?? 0,
                    cwd: task.cwd
                  })
                ) : (
                  tr('term.filesEmpty', { cwd: task.cwd })
                )}
              </span>
            )}
            {visibleFiles.map((f) => fileRow(f.path, f.label, 'deliverable-row'))}
            {swRows.length > 0 && (
              <>
                <span className="term-files-head" data-testid="session-writes-head">
                  {tr('term.sessionWrites')}
                </span>
                {swRows.map((p) => fileRow(p, undefined, 'session-write-row'))}
              </>
            )}
            {/* 2026-12-01 所有者指令：下载/上传进度与结果直接显示在文件浮窗下方 */}
            {xfer.length > 0 && (
              <>
                <span className="term-files-head" data-testid="xfer-head">
                  {tr('files.xferBtn')}
                </span>
                {[...xfer]
                  .sort((a, b) => {
                    const rank = (x: TransferItem): number =>
                      x.status === 'active' || x.status === 'queued' ? 1 : 0
                    return rank(b) - rank(a) || (b.finishedAt ?? 0) - (a.finishedAt ?? 0)
                  })
                  .slice(0, 5)
                  .map((i) => {
                    const p = i.totalBytes > 0 ? Math.round((i.transferredBytes / i.totalBytes) * 100) : 0
                    return (
                      <div key={i.id} className="term-files-row" data-testid="xfer-row">
                        <span className="term-files-path mono" title={i.name}>
                          {i.direction === 'upload' ? '⬆' : '⬇'} {i.name}
                        </span>
                        <span className="term-files-acts">
                          {i.status === 'active' || i.status === 'queued' ? (
                            <>
                              <span className="occ" aria-hidden="true">
                                <i style={{ width: `${p}%` }} />
                              </span>
                              <span className="xfer-st">
                                {i.status === 'queued' ? tr('files.xferQueued') : `${p}%`}
                              </span>
                            </>
                          ) : (
                            <span className="xfer-st" data-status={i.status}>
                              {i.status === 'done'
                                ? tr('files.xferDone')
                                : i.status === 'canceled'
                                  ? tr('files.xferCanceled')
                                  : (i.error ?? tr('files.xferError'))}
                            </span>
                          )}
                        </span>
                      </div>
                    )
                  })}
              </>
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
      {showWrapup && (
        <button
          type="button"
          className="ctx-btn wrapup-btn"
          data-testid="wrapup-compact-btn"
          title={tr('term.wrapupTip')}
          aria-label={tr('term.wrapupTip')}
          onClick={() => {
            void window.cwb.wrapupCompact(task.id)
            const at = Date.now()
            setWrapupAt(at)
            writeWrapupDismiss(task.id, at)
          }}
        >
          <Icon name="refresh" size={12} />
          {tr('term.wrapupCompact')}
        </button>
      )}
      <span style={{ position: 'relative', display: 'inline-flex', gap: 6 }}>
        {/* 2026-12-01 所有者指令：按钮名=当前模型；当前值显示在按钮之后；
            4 档直接加载 provider 配置的 slotModels；下拉手动切换按钮=「切换」 */}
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
          {task.agentId === 'codebuddy' ? tr('term.modelSwitch') : tr('term.modelCurrentBtn')}
          <Icon name="chevron-down" size={12} />
        </button>
        {/* 2026-12-01 所有者指令：CodeBuddy 无法可靠查询费率/当前模型——隐藏这两项，
            只保留「切换」按钮与弹窗内的原生 /model 面板入口；claude 行为不变。 */}
        {task.agentId !== 'codebuddy' && (
          <span className="ctxbar-model mono" data-testid="current-model" title={currentRaw !== '' ? currentRaw : undefined}>
            {currentDisplay}
          </span>
        )}
        {open && (
          <div className="term-model-pop" role="menu" aria-label={tr('term.modelTitle')}>
            {slotEntries.length > 0 && (
              <>
                {slotEntries.map((m) => (
                  <div key={m.id} className="term-model-row">
                    <button
                      type="button"
                      role="menuitem"
                      className="ctx-menu-item"
                      data-testid={`model-slot-${m.id}`}
                      onClick={() => {
                        inject(task.id, m.name)
                        setOpen(false)
                      }}
                    >
                      {tr(m.labelKey)}
                      <span className="mono" style={{ marginLeft: 'auto', color: 'var(--text-4)', fontSize: 11 }}>
                        {m.name}
                      </span>
                    </button>
                    <button
                      type="button"
                      className="btn-icon"
                      title={tr('term.modelRestart')}
                      aria-label={tr('term.modelRestart')}
                      onClick={() => {
                        void restart(task.id, m.name)
                        setOpen(false)
                      }}
                    >
                      <Icon name="refresh" size={12} />
                    </button>
                  </div>
                ))}
                <div className="ctx-sep" />
              </>
            )}
            {detect !== null && detect.models.length > 0 ? (
              <div className="term-model-detect" data-testid="model-detect">
                <span className="term-model-detect-label">
                  {tr('term.modelDetected')}
                  {detect.providerName !== undefined ? ` · ${detect.providerName}` : ''}
                </span>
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
                    {tr('term.modelSwitch')}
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
              </div>
            ) : slotEntries.length === 0 ? (
              <span className="term-model-detect-empty">{tr('term.modelNone')}</span>
            ) : null}
            {task.agentId === 'codebuddy' && (
              <>
                <div className="ctx-sep" />
                {/* CodeBuddy 原生 /model 面板：模型/倍率/思考强度由 CLI 自己渲染，天然一致 */}
                <button
                  type="button"
                  role="menuitem"
                  className="ctx-menu-item"
                  data-testid="model-native-panel"
                  onClick={() => {
                    void window.cwb.ptyWrite(task.id, '/model\r')
                    setOpen(false)
                  }}
                >
                  {tr('term.modelNativePanel')}
                </button>
                {/* 积分余额：官方文档只有官网入口（CLI 无命令、无公开 API），App 不碰令牌也不猜数值 */}
                <div className="term-credit-row" data-testid="credit-balance">
                  <span className="term-model-detect-label">{tr('term.creditBalance')}</span>
                  <span className="term-credit-value mono" data-testid="credit-value">
                    —
                  </span>
                  <button
                    type="button"
                    className="btn small"
                    data-testid="credit-open-btn"
                    title={tr('term.creditOpenTip')}
                    aria-label={tr('term.creditOpenTip')}
                    onClick={() => void window.cwb.openExternal(CODEBUDDY_USAGE_URL)}
                  >
                    {tr('term.creditOpen')}
                  </button>
                </div>
                <span className="term-credit-hint">{tr('term.creditHint')}</span>
              </>
            )}
          </div>
        )}
      </span>
      {/* 2026-12-01 所有者指令：复制成功自动隐藏提示（aria-live 礼貌级、不抢焦点） */}
      {copiedAt > 0 && <CopiedHint at={copiedAt} onDone={hideCopied} label={tr('term.copied')} />}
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
            {pct === null
              ? '—'
              : `${pct}% · ${Math.round((tokens ?? 0) / 1000)}k/${Math.round(contextWindow / 1000)}k`}
          </span>
        </>
      )}
    </div>
      {/* 2026-12-01 所有者指令：完整传输弹窗——与文件浮窗并存的第二个浮窗，点[下载]即弹出 */}
      {xferPopOpen &&
        createPortal(
          <TransfersPopoverContent
            connectionId={taskCid ?? ''}
            items={xfer}
            onClose={() => setXferPopOpen(false)}
            popRef={xferPopRef}
            style={{ left: xferPopPos.left, top: xferPopPos.top, maxHeight: xferPopPos.maxHeight }}
          />,
          document.body
        )}
    </>
  )
}
/** 复制成功提示：2s 自动隐藏（skill §8 toast-dismiss 3-5s 下限取 2s 的轻量内联变体） */
function CopiedHint({ at, onDone, label }: { at: number; onDone: () => void; label: string }): React.JSX.Element {
  useEffect(() => {
    const h = setTimeout(onDone, 2000)
    return () => clearTimeout(h)
  }, [at, onDone])
  return (
    <span className="ctx-copied" role="status" aria-live="polite" data-testid="copied-hint">
      {label}
    </span>
  )
}
