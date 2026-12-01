/**
 * 传输弹窗完整内容（FinalShell 式，v2.1.7 用户确认设计）：
 * 标题栏（清空已完成 / 关闭）+ 聚合进度 + 保存目录 + 传输表格（取消 / 重试）+ 空态。
 * 2026-12-01 所有者指令：交付清单浮窗点[下载]时直接弹出此完整浮窗——与「文件」浮窗
 * 并存的两个浮窗，不把内容合并进交付清单浮窗。
 */
import { useEffect, useState } from 'react'
import type { CSSProperties, RefObject } from 'react'
import type { TransferItem } from '../../../shared/types'
import { useI18n } from '../i18n'

/**
 * 传输浮窗定位纯函数（2026-12-01 修复：面板 display:none 时按钮 rect 全零，
 * 旧 align 把浮窗钉到左上角 (8,6)）。锚点可见=贴按钮右下；不可见（零矩形/未挂载）
 * =视口右下固定位（下载管理器惯例，可预测、不遮主操作区）。
 */
export function computeTransfersPos(
  rect: { right: number; bottom: number; width: number; height: number } | null,
  vw: number,
  vh: number
): { left: number; top: number; maxHeight: number } {
  const w = Math.min(360, vw - 16)
  const visible = rect !== null && rect.width > 0 && rect.height > 0
  const left = visible ? Math.max(8, Math.min(rect.right - w, vw - w - 8)) : Math.max(8, vw - w - 12)
  const top = visible ? Math.min(rect.bottom + 6, Math.max(8, vh - 96)) : Math.max(8, vh - 432)
  const maxHeight = Math.max(160, vh - top - 12)
  return { left, top, maxHeight }
}

function fmtSize(n: number): string {
  if (n < 1024) return `${n}B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)}MB`
  return `${(n / 1024 / 1024 / 1024).toFixed(1)}GB`
}

/** 完整传输浮窗内容——RemoteFilesPanel 按钮与 TaskTermStrip 交付清单共用 */
export function TransfersPopoverContent({
  connectionId,
  items,
  onClose,
  style,
  popRef
}: {
  connectionId: string
  items: TransferItem[]
  onClose: () => void
  style?: CSSProperties
  popRef?: RefObject<HTMLDivElement | null>
}): React.JSX.Element {
  const t = useI18n()
  const [saveDir, setSaveDir] = useState('')

  useEffect(() => {
    if (connectionId === '') return
    void window.cwb
      .getTransfersSaveDir(connectionId)
      .then((dir) => {
        if (dir !== '') setSaveDir(dir)
      })
      .catch(() => {})
  }, [connectionId])

  const openSaveDir = async (): Promise<void> => {
    if (saveDir === '') return
    await window.cwb.openLocalPath(saveDir).catch(() => undefined)
  }

  const active = items.filter((i) => i.status === 'active' || i.status === 'queued')
  const finished = items.filter((i) => i.status === 'done' || i.status === 'error' || i.status === 'canceled')
  const totalBytes = active.reduce((n, i) => n + i.totalBytes, 0)
  const doneBytes = active.reduce((n, i) => n + i.transferredBytes, 0)
  const pct = totalBytes > 0 ? Math.round((doneBytes / totalBytes) * 100) : 0
  const speed = (() => {
    let sum = 0
    for (const i of active) {
      if (i.status !== 'active') continue
      sum += i.transferredBytes
    }
    return sum > 0 ? fmtSize(Math.max(1, sum / 4)) + '/s≈' : ''
  })()

  const title =
    active.length > 0
      ? `${t('files.xferBtn')} · ${t('files.xferBtnActive', { n: String(active.length), pct: String(pct) })}${speed !== '' ? ` · ${speed}` : ''}`
      : items.length > 0
        ? `${t('files.xferBtn')}（${items.length}）`
        : t('files.xferBtn')
  return (
    <div
      ref={popRef}
      className="xfer-pop"
      style={style}
      role="dialog"
      aria-label={t('files.xferBtn')}
      title={title}
      data-testid="xfer-pop"
    >
      <div className="xfer-pop-head">
        <b>{t('files.xferBtn')}</b>
        <span className="xfer-pop-acts">
          {finished.length > 0 && (
            <button
              type="button"
              className="btn small"
              data-testid="btn-xfer-clear"
              onClick={() => void window.cwb.clearFinishedTransfers()}
            >
              {t('files.xferClear')}
            </button>
          )}
          <button
            type="button"
            className="btn small"
            aria-label={t('common.close')}
            onClick={onClose}
          >
            ×
          </button>
        </span>
      </div>
      {active.length > 0 && (
        <div className="xfer-pop-aggr">
          <div className="prog">
            <i style={{ width: `${pct}%` }} />
          </div>
          <span className="xfer-meta">
            {pct}%{speed !== '' ? ` · ${speed}` : ''} · {t('files.transfersActive', { n: String(active.length) })}
          </span>
        </div>
      )}
      <p
        className="xfer-savedir"
        data-testid="xfer-savedir"
        title={`${saveDir}（双击打开）`}
        onDoubleClick={() => void openSaveDir()}
      >
        {t('files.saveDirLabel')}:{' '}
        <span className="mono">{saveDir !== '' ? saveDir : t('files.defaultSaveDir')}</span>
        {saveDir !== '' && (
          <button
            type="button"
            className="btn small"
            style={{ marginLeft: 8 }}
            data-testid="btn-open-savedir"
            onClick={() => void openSaveDir()}
          >
            {t('files.openDirBtn')}
          </button>
        )}
      </p>
      <div className="xfer-pop-list" data-testid="xfer-table">
        {items.length === 0 ? (
          <p className="xfer-empty">{t('files.xferEmpty')}</p>
        ) : (
          <>
            <div className="xfer-head">
              <span> </span>
              <span>{t('files.xferColFile')}</span>
              <span>{t('files.xferColProgress')}</span>
              <span>{t('files.xferColStatus')}</span>
              <span> </span>
            </div>
            {items.map((i) => {
              const p = i.totalBytes > 0 ? Math.round((i.transferredBytes / i.totalBytes) * 100) : 0
              return (
                <div key={i.id} className="xfer-row" data-transfer-id={i.id}>
                  <span className="xfer-dir">{i.direction === 'upload' ? '⬆' : '⬇'}</span>
                  <span className="xfer-name" title={i.name}>
                    {i.name}
                  </span>
                  {i.status === 'active' || i.status === 'queued' ? (
                    <>
                      <div className="prog">
                        <i style={{ width: `${p}%` }} />
                      </div>
                      <span className="xfer-st">
                        {i.status === 'queued' ? t('files.xferQueued') : `${p}%`}
                      </span>
                      <button
                        type="button"
                        className="btn small danger"
                        onClick={() => void window.cwb.cancelTransfer(i.id)}
                      >
                        ×
                      </button>
                    </>
                  ) : (
                    <>
                      <span className="xfer-st" data-status={i.status}>
                        {i.status === 'done'
                          ? t('files.xferDone')
                          : i.status === 'canceled'
                            ? t('files.xferCanceled')
                            : (i.error ?? t('files.xferError'))}
                      </span>
                      {i.status === 'error' && (
                        <button
                          type="button"
                          className="btn small"
                          onClick={() => void window.cwb.retryTransfer(i.id)}
                        >
                          ↻
                        </button>
                      )}
                    </>
                  )}
                </div>
              )
            })}
          </>
        )}
      </div>
    </div>
  )
}
