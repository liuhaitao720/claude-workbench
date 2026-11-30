/**
 * 第 2 步 W1：本机终端后端（确认单 2.1/2.2/2.6；design-r1 W1；7.2 term.local 命名空间）。
 * - shell 解析（2.1）：posix = `$SHELL`（缺省回退 /bin/bash）带 `-l`；win32 = powershell.exe。
 * - cwd 由调用方传入（= 项目目录，2.2）；不碰 claude / cwb-server / 任务上下文（6.5 同族约束）。
 * - 回收（2.6）：posix 先负 pid 杀进程组、失败回退单杀（pty-manager 先例）；win 走 pty.kill。
 * - 会话表供关闭确认列存活进程（2.6「列存活进程数」）。
 */
import { spawn as ptySpawn, type IPty } from 'node-pty'
import type { TermLocalSession } from '../shared/types'

export type { TermLocalSession }

export interface TermLocalEvents {
  onData: (id: string, data: string) => void
  onExit: (id: string, exitCode: number) => void
}

/** 2.1：$SHELL 回退 bash -l；Windows 回退 PowerShell（确认单 2.1 备注） */
export function resolveLocalShell(): { file: string; args: string[] } {
  if (process.platform === 'win32') return { file: 'powershell.exe', args: [] }
  const envShell = (process.env.SHELL ?? '').trim()
  const file = envShell !== '' ? envShell : '/bin/bash'
  return { file, args: ['-l'] }
}

let seq = 0

export class TermLocalManager {
  private readonly sessions = new Map<string, { pty: IPty; session: TermLocalSession }>()

  constructor(private readonly events: TermLocalEvents) {}

  open(cwd: string): TermLocalSession {
    const { file, args } = resolveLocalShell()
    seq += 1
    const id = `tl-${seq}-${Date.now().toString(36)}`
    const pty = ptySpawn(file, args, {
      cwd,
      cols: 80,
      rows: 24,
      name: 'xterm-256color',
      env: process.env as Record<string, string>
    })
    const session: TermLocalSession = { id, pid: pty.pid, shell: file, cwd, alive: true, exitCode: null }
    this.sessions.set(id, { pty, session })
    pty.onData((data) => {
      if (session.alive) this.events.onData(id, data)
    })
    pty.onExit(({ exitCode }) => {
      session.alive = false
      session.exitCode = exitCode
      this.events.onExit(id, exitCode)
    })
    return { ...session }
  }

  write(id: string, data: string): void {
    const entry = this.sessions.get(id)
    if (entry !== undefined && entry.session.alive) entry.pty.write(data)
  }

  resize(id: string, cols: number, rows: number): void {
    const entry = this.sessions.get(id)
    if (entry === undefined || !entry.session.alive) return
    try {
      entry.pty.resize(Math.max(1, Math.floor(cols)), Math.max(1, Math.floor(rows)))
    } catch {
      /* 关窗竞态吞掉 */
    }
  }

  close(id: string): void {
    const entry = this.sessions.get(id)
    if (entry === undefined) return
    this.sessions.delete(id)
    if (!entry.session.alive) return
    try {
      if (process.platform === 'win32') entry.pty.kill()
      else process.kill(-entry.pty.pid, 'SIGKILL')
    } catch {
      try {
        entry.pty.kill()
      } catch {
        /* 已死 */
      }
    }
  }

  list(): TermLocalSession[] {
    return [...this.sessions.values()].map((e) => ({ ...e.session }))
  }

  closeAll(): void {
    for (const id of [...this.sessions.keys()]) this.close(id)
  }
}
