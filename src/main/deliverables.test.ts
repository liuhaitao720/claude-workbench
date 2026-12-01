// 2026-12-01 所有者指令：交付清单解析（main 纯函数单测）
import { describe, expect, it } from 'vitest'
import { parseDeliverables } from './deliverables'

describe('交付清单解析（.cwb/deliverables.json，宽容格式）', () => {
  it('字符串数组 + 相对/绝对混合：相对按任务 cwd 解析', () => {
    const out = parseDeliverables(JSON.stringify(['release/a.zip', '/abs/b.deb', '  ']), '/proj/x')
    expect(out).toEqual([{ path: '/proj/x/release/a.zip' }, { path: '/abs/b.deb' }])
  })
  it('对象格式 { files: [{ path, label }] } 保留 label；空标签丢弃', () => {
    const out = parseDeliverables(
      JSON.stringify({ files: [{ path: 'docs/r.md', label: 'release notes' }, { path: 'a', label: '' }] }),
      '/p'
    )
    expect(out).toEqual([{ path: '/p/docs/r.md', label: 'release notes' }, { path: '/p/a' }])
  })
  it('远程 POSIX 口径（Windows 宿主修复）：相对路径拼成 / 分隔、绝对路径原样', () => {
    const out = parseDeliverables(
      JSON.stringify(['release/SSH Workbench-2.3.2-win.zip', './docs/r.md', '/abs/b.deb']),
      '/mnt/src/x/',
      'posix'
    )
    expect(out.map((f) => f.path)).toEqual([
      '/mnt/src/x/release/SSH Workbench-2.3.2-win.zip',
      '/mnt/src/x/docs/r.md',
      '/abs/b.deb'
    ])
  })
  it('坏 JSON / 非数组 / 无 path 条目 → 安全返回', () => {
    expect(parseDeliverables('not-json{{', '/p')).toEqual([])
    expect(parseDeliverables(JSON.stringify({ x: 1 }), '/p')).toEqual([])
    expect(parseDeliverables(JSON.stringify([{ label: 'x' }, 42, null]), '/p')).toEqual([])
  })
})