/**
 * 2026-12-01 所有者指令：交付清单约定（任务目录 `.cwb/deliverables.json`）。
 * 格式宽容：`string[]` | `{ files: Array<string | { path, label?, auto? }> }`；
 * 相对路径按任务 cwd 解析。
 *
 * 2026-12-03：清单改由工作台在打开浮窗时自动重建（泛型扫描 + 扩展名白名单），
 * 不再枚举构建目录名。人工条目（label）保留，自动条目标 `auto:true` 便于下次剔除。
 */
import { readdirSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import { DELIVERABLE_EXTENSIONS, isDeliverableFile } from '../shared/deliverable-files'
import type { DeliverableItem } from '../shared/types'

export type { DeliverableItem } from '../shared/types'

/** 扫描候选文件（带 mtime，供时间窗过滤与倒序） */
export interface ScannedFile {
  path: string
  mtimeMs: number
}

/** 有界扫描：深度/文件数/目录项数上限，防止大仓库把浮窗拖死 */
export const SCAN_MAX_DEPTH = 4
export const SCAN_MAX_FILES = 5000
export const SCAN_MAX_ENTRIES = 20_000
/** 明显不是交付物的噪音目录（点目录统一跳过，这里补非点名的） */
export const SCAN_SKIP_DIRS = new Set([
  'node_modules',
  'vendor',
  'coverage',
  '__pycache__',
  'linux-unpacked',
  'win-unpacked',
  'mac-unpacked',
  'dist-unpacked',
  'artifacts-unpacked'
])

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
    let auto = false
    if (typeof entry === 'string') {
      p = entry
    } else if (typeof entry === 'object' && entry !== null) {
      const o = entry as { path?: unknown; label?: unknown; auto?: unknown }
      p = typeof o.path === 'string' ? o.path : undefined
      label = typeof o.label === 'string' && o.label !== '' ? o.label : undefined
      auto = o.auto === true
    }
    if (p === undefined || p.trim() === '') continue
    const abs = resolvePath(p.trim(), cwd, mode)
    const item: DeliverableItem = { path: abs }
    if (label !== undefined) item.label = label
    if (auto) item.auto = true
    out.push(item)
  }
  return out
}

/**
 * 2026-12-01 所有者指令：文件浮窗记录按时间倒序（最新生成在最上）。
 * mtime 未知（0）保持相对原序、排在已知项之后（稳定排序保证原序不被打乱）。
 */
export function sortByMtimeDesc<T>(items: T[], mtimeOf: (t: T) => number): T[] {
  return [...items].sort((a, b) => mtimeOf(b) - mtimeOf(a))
}

/** 任务创建时间 → 扫描时间下界；解析失败/缺失按 0（只受扩展名白名单与扫描上限约束） */
export function lowerBoundMs(createdAt?: string): number {
  if (typeof createdAt !== 'string') return 0
  const t = Date.parse(createdAt)
  return Number.isFinite(t) ? t : 0
}

/** 扩展名白名单 + 时间窗 + 去重；60s 容差吸收导入任务的时钟偏差 */
export function filterDeliverableCandidates(
  files: readonly ScannedFile[],
  boundMs: number
): ScannedFile[] {
  const cutoff = boundMs > 0 ? boundMs - 60_000 : 0
  const seen = new Set<string>()
  const out: ScannedFile[] = []
  for (const f of files) {
    if (!isDeliverableFile(f.path)) continue
    if (f.mtimeMs < cutoff) continue
    if (seen.has(f.path)) continue
    seen.add(f.path)
    out.push(f)
  }
  return out
}

/**
 * 重建清单：剔除旧自动项（它们会被本次扫描刷新），保留全部人工项（含 label、
 * 不受时间窗限制），再追加本次发现的自动项；按规范化路径去重，人工优先。
 */
export function mergeDeliverables(
  existing: readonly DeliverableItem[],
  discovered: readonly DeliverableItem[],
  cwd: string,
  mode: 'posix' | 'platform'
): DeliverableItem[] {
  const seen = new Set<string>()
  const out: DeliverableItem[] = []
  for (const item of existing) {
    if (item.auto === true) continue
    const key = resolvePath(item.path, cwd, mode)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(item)
  }
  for (const item of discovered) {
    const key = resolvePath(item.path, cwd, mode)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(item)
  }
  return out
}

/** 绝对路径写回清单：cwd 内转相对路径，cwd 外保留绝对路径；label/auto 原样保留 */
export function toStoredFiles(
  items: readonly DeliverableItem[],
  cwd: string,
  mode: 'posix' | 'platform'
): DeliverableItem[] {
  const root = cwd.replace(/\/+$/, '')
  return items.map((item) => {
    const abs = resolvePath(item.path, cwd, mode)
    let stored = abs
    if (mode === 'posix') {
      if (abs.startsWith(`${root}/`)) stored = abs.slice(root.length + 1)
    } else {
      try {
        const rel = relative(cwd, abs)
        if (rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)) stored = rel.split(sep).join('/')
      } catch {
        // 跨盘符等异常：保留绝对路径
      }
    }
    const out: DeliverableItem = { path: stored }
    if (item.label !== undefined) out.label = item.label
    if (item.auto === true) out.auto = true
    return out
  })
}

/** 本机泛型扫描：不枚举目录名，跳过点目录/噪音目录，深度与数量双上限 */
export function scanLocalDeliverables(cwd: string, boundMs: number): ScannedFile[] {
  const out: ScannedFile[] = []
  const cutoff = boundMs > 0 ? boundMs - 60_000 : 0
  const stack: Array<{ dir: string; depth: number }> = [{ dir: cwd, depth: 0 }]
  let processed = 0
  while (stack.length > 0 && out.length < SCAN_MAX_FILES && processed < SCAN_MAX_ENTRIES) {
    const cur = stack.pop()!
    let entries
    try {
      entries = readdirSync(cur.dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of entries) {
      if (processed++ >= SCAN_MAX_ENTRIES) break
      if (e.name.startsWith('.')) continue
      const full = join(cur.dir, e.name)
      if (e.isDirectory()) {
        if (cur.depth < SCAN_MAX_DEPTH && !SCAN_SKIP_DIRS.has(e.name.toLowerCase())) {
          stack.push({ dir: full, depth: cur.depth + 1 })
        }
        continue
      }
      if (!e.isFile() || !isDeliverableFile(e.name)) continue
      try {
        const mtimeMs = statSync(full).mtimeMs
        if (mtimeMs >= cutoff) out.push({ path: full, mtimeMs })
      } catch {
        // 文件在扫描期间被删除/不可读：跳过
      }
    }
  }
  return out
}

function shellQuotePosix(s: string): string {
  return `'${s.replace(/'/g, "'\\''")}'`
}

/** 远程一次性 find：只列扩展名白名单文件，NUL 分隔兼容空格/换行，输出量封顶 */
export function buildRemoteFindCommand(cwd: string): string {
  const prunes = [...SCAN_SKIP_DIRS].map((d) => `-name '${d}'`).join(' -o ')
  const names = DELIVERABLE_EXTENSIONS.map((ext) => `-name '*.${ext}'`).join(' -o ')
  return (
    `find ${shellQuotePosix(cwd)} -maxdepth ${SCAN_MAX_DEPTH} ` +
    `\\( ${prunes} \\) -prune -o -type f \\( ${names} \\) ` +
    `-printf '%T@\\t%p\\0' | head -c 524288`
  )
}

export function parseRemoteFindOutput(stdout: string): ScannedFile[] {
  const out: ScannedFile[] = []
  for (const rec of stdout.split('\0')) {
    if (rec === '') continue
    const tab = rec.indexOf('\t')
    if (tab <= 0) continue
    const sec = Number(rec.slice(0, tab))
    const p = rec.slice(tab + 1)
    // find 输出的是绝对路径；非绝对路径多为 head -c 截断的半条记录，直接丢弃
    if (!p.startsWith('/') || !Number.isFinite(sec)) continue
    out.push({ path: p, mtimeMs: sec * 1000 })
    if (out.length >= SCAN_MAX_FILES) break
  }
  return out
}
