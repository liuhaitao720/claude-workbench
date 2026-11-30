/**
 * 第 2 步 W1 本机终端表面（确认单 2.1–2.3 / 3.1 / 3.2）：上下文条（shell 名 + cwd）+ TermHost；
 * exited 态覆盖层「已退出 (code)·Enter 重开」（3.2 状态矩阵）。数据经 subscribeTermLocalData 直写 xterm。
 */
import { useEffect, useRef } from 'react'
import { subscribeTermLocalData, useAppStore, type TermLocalRecord } from '../store'
import { useI18n } from '../i18n'
import { TermHost, type TermHostHandle } from './TermHost'

export function LocalTerminal({ record }: { record: TermLocalRecord }): React.JSX.Element {
  const tr = useI18n()
  const reopen = useAppStore((s) => s.reopenTermLocal)
  const hostRef = useRef<TermHostHandle | null>(null)

  useEffect(() => subscribeTermLocalData(record.id, (d) => hostRef.current?.write(d)), [record.id])

  const shellName = record.shell.split(/[\\/]/).pop() ?? record.shell

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
      <div className="ctxbar">
        <span className="mono">{shellName}</span>
        <span className="path" title={record.cwd}>
          {record.cwd}
        </span>
      </div>
      {record.status === 'exited' ? (
        <div
          className="term-exited"
          role="status"
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void reopen(record.id)
          }}
        >
          <p>{tr('term.exited', { code: String(record.exitCode ?? '?') })}</p>
        </div>
      ) : (
        <TermHost
          onInput={(d) => window.cwb.termLocalWrite(record.id, d)}
          onResize={(c, r) => window.cwb.termLocalResize(record.id, c, r)}
          handleRef={(h) => {
            hostRef.current = h
            h?.focus()
          }}
        />
      )}
    </div>
  )
}
