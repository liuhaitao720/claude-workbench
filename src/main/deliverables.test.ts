// 2026-12-01 所有者指令：交付清单解析（main 纯函数单测）
import { describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildRemoteFindCommand,
  filterDeliverableCandidates,
  lowerBoundMs,
  mergeDeliverables,
  parseDeliverables,
  parseRemoteFindOutput,
  scanLocalDeliverables,
  sortByMtimeDesc,
  toStoredFiles
} from './deliverables'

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
  it('auto 标记读回保留（重建清单时据此剔除旧自动项）', () => {
    expect(
      parseDeliverables(JSON.stringify({ files: [{ path: 'deploy/a.zip', auto: true, label: '包' }] }), '/p')
    ).toEqual([{ path: '/p/deploy/a.zip', label: '包', auto: true }])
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

// 2026-12-01 所有者指令：记录按时间倒序（最新生成在最上）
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

describe('lowerBoundMs', () => {
  it('ISO 时间解析；无效/缺失按 0', () => {
    expect(lowerBoundMs('2026-12-02T10:00:00Z')).toBe(Date.parse('2026-12-02T10:00:00Z'))
    expect(lowerBoundMs('bad-date')).toBe(0)
    expect(lowerBoundMs(undefined)).toBe(0)
  })
})

describe('filterDeliverableCandidates', () => {
  const bound = Date.parse('2026-01-01T00:00:00Z')
  it('扩展名白名单 + 时间窗 + 去重；PDM deploy/*.zip 无目录白名单也能命中', () => {
    expect(
      filterDeliverableCandidates(
        [
          { path: '/p/deploy/PDM-Install-1.0.5-partial.zip', mtimeMs: bound + 1000 },
          { path: '/p/docs/r.md', mtimeMs: bound + 2000 },
          { path: '/p/src/main.ts', mtimeMs: bound + 3000 },
          { path: '/p/.gitignore', mtimeMs: bound + 4000 },
          { path: '/p/old.pdf', mtimeMs: bound - 120_000 },
          { path: '/p/deploy/PDM-Install-1.0.5-partial.zip', mtimeMs: bound + 5000 }
        ],
        bound
      )
    ).toEqual([
      { path: '/p/deploy/PDM-Install-1.0.5-partial.zip', mtimeMs: bound + 1000 },
      { path: '/p/docs/r.md', mtimeMs: bound + 2000 }
    ])
  })
  it('bound=0 时只受扩展名白名单约束', () => {
    expect(filterDeliverableCandidates([{ path: '/p/a.zip', mtimeMs: 1 }], 0)).toEqual([
      { path: '/p/a.zip', mtimeMs: 1 }
    ])
  })
})

describe('mergeDeliverables', () => {
  it('剔除旧自动项、保留人工 label、追加自动项并按规范路径去重（人工优先）', () => {
    expect(
      mergeDeliverables(
        [
          { path: 'docs/manual.md', label: '手工' },
          { path: 'release/old.zip', auto: true }
        ],
        [
          { path: '/p/deploy/new.zip', auto: true },
          { path: '/p/docs/manual.md', auto: true }
        ],
        '/p',
        'posix'
      )
    ).toEqual([
      { path: 'docs/manual.md', label: '手工' },
      { path: '/p/deploy/new.zip', auto: true }
    ])
  })
})

describe('toStoredFiles', () => {
  it('cwd 内转相对路径；cwd 外保留绝对路径；label/auto 保留', () => {
    expect(
      toStoredFiles(
        [
          { path: '/p/deploy/a.zip', auto: true },
          { path: '/outside/b.pdf', label: '外部' }
        ],
        '/p',
        'posix'
      )
    ).toEqual([{ path: 'deploy/a.zip', auto: true }, { path: '/outside/b.pdf', label: '外部' }])
  })
})

describe('scanLocalDeliverables（泛型有界扫描）', () => {
  it('找到 deploy/*.zip；跳过源码、噪音目录、点目录与时间窗外的旧文件', () => {
    const root = mkdtempSync(join(tmpdir(), 'cwb-scan-'))
    try {
      mkdirSync(join(root, 'deploy'))
      mkdirSync(join(root, 'src'))
      mkdirSync(join(root, 'node_modules', 'pkg'), { recursive: true })
      mkdirSync(join(root, '.git'))
      const fresh = join(root, 'deploy', 'PDM-Install-1.0.5-partial.zip')
      const stale = join(root, 'deploy', 'old.pdf')
      writeFileSync(fresh, 'x')
      writeFileSync(stale, 'x')
      const past = new Date('2020-01-01T00:00:00Z')
      utimesSync(stale, past, past)
      writeFileSync(join(root, 'src', 'main.ts'), 'x')
      writeFileSync(join(root, 'node_modules', 'pkg', 'dist.zip'), 'x')
      writeFileSync(join(root, '.git', 'config.md'), 'x')

      const bound = Date.parse('2026-01-01T00:00:00Z')
      const found = scanLocalDeliverables(root, bound).map((f) => f.path)
      expect(found).toContain(fresh)
      expect(found).not.toContain(stale)
      expect(found.some((p) => p.includes('node_modules'))).toBe(false)
      expect(found.some((p) => p.includes(`${join(root, '.git')}`))).toBe(false)
      expect(found.some((p) => p.endsWith('main.ts'))).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('远程 find 命令与解析', () => {
  it('命令含深度上限、噪音 pruning 与扩展名子句', () => {
    const cmd = buildRemoteFindCommand('/mnt/src/pdm')
    expect(cmd).toContain("'/mnt/src/pdm'")
    expect(cmd).toContain('-maxdepth 4')
    expect(cmd).toContain("-name 'node_modules'")
    expect(cmd).toContain("-name '*.zip'")
    expect(cmd).toContain("-printf '%T@\\t%p\\0'")
  })
  it('NUL + tab 解析；坏行跳过', () => {
    expect(
      parseRemoteFindOutput(
        `1760000000.5\t/mnt/src/pdm/deploy/a.zip\u0000bad-line\u00001760000001\t/p/docs/r.md\u0000`
      )
    ).toEqual([
      { path: '/mnt/src/pdm/deploy/a.zip', mtimeMs: 1760000000.5 * 1000 },
      { path: '/p/docs/r.md', mtimeMs: 1760000001 * 1000 }
    ])
  })
})
