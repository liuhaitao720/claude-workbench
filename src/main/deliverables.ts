/**
 * 2026-12-01 所有者指令：交付清单约定（任务目录 `.cwb/deliverables.json`）。
 * 格式宽容：`string[]` | `{ files: Array<string | { path, label? }> }`；
 * 相对路径按任务 cwd 解析。由代理/流程在收口时维护（本文件只读）。
 */
import { isAbsolute, join } from 'node:path'

export interface DeliverableItem {
  path: string
  label?: string
}

/**
 * 路径解析口径（2026-12-01 修复）：远程任务的清单在 VM（POSIX）——不得用宿主 node:path
 * （Windows 主进程会把 `/mnt/x` 判为非绝对并拼成反斜杠路径 → SFTP 全部「找不到文件」）。
 * mode='posix' 用纯字符串规则；'platform' 仅本机任务使用。
 */
function resolvePath(p: string, cwd: string, mode: 'posix' | 'platform'): string {
  if (mode === 'posix') {
    const abs = p.startsWith('/')
    const rel = p.replace(/^\.\/+/, '')
    return abs ? p : `${cwd.replace(/\/+$/, '')}/${rel}`
  }
  return isAbsolute(p) ? p : join(cwd, p)
}

export function parseDeliverables(
  text: string,
  cwd: string,
  mode: 'posix' | 'platform' = 'platform'
): DeliverableItem[] {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return []
  }
  const list: unknown[] = Array.isArray(raw)
    ? raw
    : typeof raw === 'object' && raw !== null && Array.isArray((raw as { files?: unknown }).files)
      ? ((raw as { files: unknown[] }).files)
      : []
  const out: DeliverableItem[] = []
  for (const entry of list) {
    let p: string | undefined
    let label: string | undefined
    if (typeof entry === 'string') {
      p = entry
    } else if (typeof entry === 'object' && entry !== null) {
      const o = entry as { path?: unknown; label?: unknown }
      p = typeof o.path === 'string' ? o.path : undefined
      label = typeof o.label === 'string' && o.label !== '' ? o.label : undefined
    }
    if (p === undefined || p.trim() === '') continue
    const abs = resolvePath(p.trim(), cwd, mode)
    out.push(label !== undefined ? { path: abs, label } : { path: abs })
  }
  return out
}