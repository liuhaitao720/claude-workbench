/**
 * 文件浮窗交付物白名单（2026-12-02 所有者指令）：
 * 只展示「输出的设计类文档 + 打包/归档文件」，源码与辅助脚本一律不进浮窗。
 * 用白名单而非黑名单——新增源码类型不会意外漏进交付列表。
 * 纯字符串判定，posix / Windows 路径通用，主进程与渲染进程均可复用。
 */

/** 设计类文档（含可视化设计稿与常见的图文交付格式） */
const DESIGN_DOC_EXTENSIONS = new Set([
  'md',
  'markdown',
  'txt',
  'html',
  'htm',
  'pdf',
  'doc',
  'docx',
  'ppt',
  'pptx',
  'xls',
  'xlsx',
  'rtf',
  'png',
  'jpg',
  'jpeg',
  'gif',
  'webp',
  'bmp',
  'avif',
  'svg',
  'fig',
  'sketch',
  'xd',
  'drawio'
])

/** 打包/归档与安装包 */
const PACKAGE_EXTENSIONS = new Set([
  'zip',
  'tar',
  'gz',
  'tgz',
  'bz2',
  'xz',
  'zst',
  '7z',
  'rar',
  'dmg',
  'pkg',
  'deb',
  'rpm',
  'appimage',
  'exe',
  'msi'
])

/** 远程 find 生成 -name 子句用；与上面两个 Set 同源，避免 JS 与 shell 口径漂移 */
export const DELIVERABLE_EXTENSIONS: readonly string[] = [
  ...new Set([...DESIGN_DOC_EXTENSIONS, ...PACKAGE_EXTENSIONS])
].sort()

/** 明显的代理/项目辅助文档，虽是 .md 但不属交付物 */
const HELPER_DOC_NAMES = new Set(['claude.md', 'codebuddy.md', 'agents.md'])

function fileNameOf(path: string): string {
  const i = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  return i >= 0 ? path.slice(i + 1) : path
}

/**
 * 是否是可展示的交付物。
 * - 多后缀（如 a.tar.gz）按最后一段判定 → gz 命中打包。
 * - 无后缀 / 点开头（如 .gitignore）一律不展示。
 * - 白名单不含 ts/js/py/sh/css/json/yaml 等源码与脚本类型。
 */
export function isDeliverableFile(path: string): boolean {
  if (typeof path !== 'string' || path === '') return false
  const name = fileNameOf(path)
  if (HELPER_DOC_NAMES.has(name.toLowerCase())) return false
  const dot = name.lastIndexOf('.')
  if (dot <= 0) return false
  const ext = name.slice(dot + 1)
  const lower = ext.toLowerCase()
  return DESIGN_DOC_EXTENSIONS.has(lower) || PACKAGE_EXTENSIONS.has(lower)
}
