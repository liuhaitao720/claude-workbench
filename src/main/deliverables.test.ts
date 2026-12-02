// 2026-12-01 所有者指令：交付清单解析（main 纯函数单测）
import { describe, expect, it } from 'vitest'
import { join } from 'node:path'
import { discoverOutputArtifacts, parseDeliverables, sortByMtimeDesc } from './deliverables'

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
// 2026-12-01 所有者指令：浮窗记录按时间倒序（最新生成在最上）
describe('sortByMtimeDesc', () => {
  it('mtime 倒序；未知（0）排最后；等值保持原序', () => {
    const items = [
      { id: 'a', m: 5 },
      { id: 'b', m: 0 },
      { id: 'c', m: 9 },
      { id: 'd', m: 5 }
    ]
    expect(sortByMtimeDesc(items, (x) => x.m).map((x) => x.id)).toEqual(['c', 'a', 'd', 'b'])
  })
})

// 2026-12-02：Bash/electron-builder 产出的打包件不经 Write/Edit → 自动发现构建输出
describe('discoverOutputArtifacts', () => {
  const entries = {
    release: [
      { name: 'SSH Workbench-2.4.1-win.zip', isDir: false },
      { name: 'ssh-workbench_2.4.1_amd64.deb', isDir: false },
      { name: 'SSH Workbench-2.4.1.AppImage', isDir: false },
      { name: 'linux-unpacked', isDir: true },
      { name: 'build-log.txt', isDir: true }
    ],
    dist: [{ name: 'bundle.js', isDir: false }, { name: '设计稿.html', isDir: false }],
    src: [{ name: 'main.ts', isDir: false }],
    docs: [{ name: '使用帮助.md', isDir: false }]
  }

  it('仅收常见输出目录顶层的交付物；源码/子目录/非输出目录忽略', () => {
    expect(discoverOutputArtifacts('/proj/x', 'posix', entries)).toEqual([
      { path: '/proj/x/release/SSH Workbench-2.4.1-win.zip' },
      { path: '/proj/x/release/ssh-workbench_2.4.1_amd64.deb' },
      { path: '/proj/x/release/SSH Workbench-2.4.1.AppImage' },
      { path: '/proj/x/dist/设计稿.html' }
    ])
  })

  it('platform 口径在 Windows 宿主用反斜杠拼接（本机任务）', () => {
    const out = discoverOutputArtifacts('D:\\proj\\x', 'platform', { release: [{ name: 'a.zip', isDir: false }] })
    expect(out).toEqual([{ path: join('D:\\proj\\x', 'release', 'a.zip') }])
  })

  it('目录缺失/空清单安全返回空', () => {
    expect(discoverOutputArtifacts('/p', 'posix', {})).toEqual([])
    expect(discoverOutputArtifacts('/p', 'posix', { release: [] })).toEqual([])
  })
})
