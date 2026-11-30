/**
 * 第 2 步 W1 关闭确认（确认单 2.6）：终端内有存活子进程时关闭 tab 先确认，列 pid/shell/cwd。
 * Esc 走全局 Esc 栈（v2.3.0 契约）；取消=dismiss；确认=closeTermLocal。
 */
import { useEffect, useState } from 'react'
import type { TermLocalSession } from '../../../shared/types'
import { useAppStore, type TermLocalRecord } from '../store'
import { useI18n } from '../i18n'
import { pushEscape } from '../hooks/escape-stack'

export function CloseTerminalDialog({ record, onDismiss }: { record: TermLocalRecord; onDismiss: () => void }): React.JSX.Element {
  const tr = useI18n()
  const close = useAppStore((s) => s.closeTermLocal)
  const [session, setSession] = useState<TermLocalSession | null>(null)

  useEffect(() => {
    void window.cwb.termLocalList().then((list) => {
      setSession(list.find((x) => x.id === record.id) ?? null)
    })
  }, [record.id])

  useEffect(() => pushEscape(onDismiss), [onDismiss])

  return (
    <div className="term-dialog-overlay" role="dialog" aria-label={tr('term.closeTitle')}>
      <div className="term-dialog-card">
        <p style={{ margin: 0, color: 'var(--text-max)', fontWeight: 600 }}>{tr('term.closeTitle')}</p>
        <p style={{ margin: 0 }} className="mono">
          {session !== null ? `pid ${session.pid} · ${session.shell} · ${session.cwd}` : record.cwd}
        </p>
        <p style={{ margin: 0, color: 'var(--text-2)', fontSize: 12 }}>{tr('term.closeBody')}</p>
        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <button type="button" className="btn" onClick={onDismiss}>
            {tr('common.cancel')}
          </button>
          <button
            type="button"
            className="btn primary"
            onClick={() => {
              void close(record.id).then(onDismiss)
            }}
          >
            {tr('term.closeKill')}
          </button>
        </div>
      </div>
    </div>
  )
}
