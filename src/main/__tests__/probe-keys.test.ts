// @vitest-environment jsdom
// 说明：本文件属 main 域，但观测脚本是跑在渲染进程 DOM 上的 JS 字符串——文件级切到 jsdom，
// 用照真实标记（TabBar / TerminalPanel / GitPanel 的 role、aria-selected、data-testid、类名）搭的最小 DOM 验证
// 脚本本身（选择器 / 序号映射 / 事件样本）；纯函数用例与 DOM 无关。
import { describe, expect, it } from 'vitest'
import {
  PROBE_ARM_KEYDOWN_JS,
  PROBE_INTERCEPT_WHITELIST,
  PROBE_KEYS,
  PROBE_READ_CAPSULE_JS,
  PROBE_READ_KEYDOWN_JS,
  PROBE_READ_STATE_JS,
  PROBE_READY_JS,
  PROBE_RESET_OVERLAYS_JS,
  buildProbeExpectActions,
  buildProbeReferenceNotes,
  buildProbeBridgeRequest,
  diffProbeAppAction,
  evaluateProbeBridge,
  evaluateProbeKeys,
  extractProbeHex,
  parseProbeKeysBaseline,
  probeCapsuleCount,
  probeShotsRefusal,
  type ProbeAppAction,
  type ProbeBridgeResult,
  type ProbeKeyDef,
  type ProbeKeyResult,
  type ProbeKeysResult,
  type ProbePageState
} from '../probe-keys'

// ── 夹具 ──────────────────────────────────────────────────────────────

const ACTION: ProbeAppAction = {
  gitActive: false,
  reviewActive: false,
  sshActive: false,
  activeTaskId: 't1',
  openTaskIds: ['t1', 't2', 't3'],
  searchOpen: false,
  paletteOpen: false,
  sheetOpen: false,
  termFocused: true
}

const entry = (def: ProbeKeyDef, ptyBytesHex: string): ProbeKeyResult => ({
  key: def.key,
  ptyBytesHex,
  appAction: ACTION,
  activeTabTestId: 't1'
})

const makeResult = (bytesOf: (def: ProbeKeyDef) => string): ProbeKeysResult => ({
  keys: PROBE_KEYS.map((def) => entry(def, bytesOf(def))),
  verdict: 'fail',
  failures: [],
  meta: { platform: 'win32', at: '2026-11-29T00:00:00.000Z', notes: [] }
})

/** 把某一键的字节改掉，其余不动 */
const withKey = (base: ProbeKeysResult, key: string, hex: string): ProbeKeysResult => ({
  ...base,
  keys: base.keys.map((k) => (k.key === key ? { ...k, ptyBytesHex: hex } : k))
})

const defOf = (key: string): ProbeKeyDef => {
  const def = PROBE_KEYS.find((k) => k.key === key)
  if (def === undefined) throw new Error(`no such probe key: ${key}`)
  return def
}

/** 与 xterm 源码推得的期望逐键一致的结果（基线模式的「应有」形态） */
const tableConsistent = makeResult((def) => def.referenceHex)

const baselineOf = (r: ProbeKeysResult) => ({
  keys: r.keys.map((k) => ({ key: k.key, ptyBytesHex: k.ptyBytesHex }))
})

/** 桥接往返（装配点 A-11）的通过态观测——复跑模式的夹具都带上：缺了它复跑模式判 fail */
const BRIDGE_OK: ProbeBridgeResult = { httpStatus: 200, capsuleText: '1 待处理' }

// ── 常量 ──────────────────────────────────────────────────────────────

describe('PROBE_KEYS（键清单常量）', () => {
  it('16 键 = 期望表 14 行，末行「Ctrl+Shift+D / S / F」三键合并展开为 3 条；键名唯一', () => {
    expect(PROBE_KEYS).toHaveLength(16)
    expect(new Set(PROBE_KEYS.map((k) => k.key)).size).toBe(16)
    expect(PROBE_KEYS.map((k) => k.key)).toEqual([
      'Ctrl+K', 'Ctrl+Shift+P', 'Ctrl+Tab', 'Ctrl+Shift+Tab', 'Ctrl+1', 'Ctrl+3', 'Ctrl+9', 'Ctrl+/',
      'Alt+W', 'Ctrl+W', 'Ctrl+B', 'Ctrl+N', 'Ctrl+F', 'Ctrl+Shift+D', 'Ctrl+Shift+S', 'Ctrl+Shift+F'
    ])
  })

  it('每键带 keyCode + 非空 modifiers；expectBytes 与对照值自洽（有字节 ⇔ 对照值非空）', () => {
    for (const def of PROBE_KEYS) {
      expect(def.keyCode).not.toBe('')
      expect(def.modifiers.length).toBeGreaterThan(0)
      expect(def.referenceHex !== '').toBe(def.expectBytes)
    }
  })

  it('逐键期望与 xterm 6.0.0 源码推得的对照表一致（任务书表；对照值只进 notes，不作断言值）', () => {
    expect(PROBE_KEYS.map((k) => [k.key, k.keyCode, k.modifiers, k.expectBytes, k.referenceHex])).toEqual([
      ['Ctrl+K', 'K', ['control'], true, '0b'],
      ['Ctrl+Shift+P', 'P', ['control', 'shift'], false, ''],
      ['Ctrl+Tab', 'Tab', ['control'], true, '09'],
      ['Ctrl+Shift+Tab', 'Tab', ['control', 'shift'], true, '1b 5b 5a'],
      ['Ctrl+1', '1', ['control'], false, ''],
      ['Ctrl+3', '3', ['control'], true, '1b'],
      ['Ctrl+9', '9', ['control'], false, ''],
      ['Ctrl+/', '/', ['control'], false, ''],
      ['Alt+W', 'W', ['alt'], true, '1b 77'],
      ['Ctrl+W', 'W', ['control'], true, '17'],
      ['Ctrl+B', 'B', ['control'], true, '02'],
      ['Ctrl+N', 'N', ['control'], true, '0e'],
      ['Ctrl+F', 'F', ['control'], true, '06'],
      ['Ctrl+Shift+D', 'D', ['control', 'shift'], false, ''],
      ['Ctrl+Shift+S', 'S', ['control', 'shift'], false, ''],
      ['Ctrl+Shift+F', 'F', ['control', 'shift'], false, '']
    ])
  })

  it('复跑白名单 = 8 个拦截候选键，全部在清单内且含「当前有字节」的键（拦截后必须变空）', () => {
    expect([...PROBE_INTERCEPT_WHITELIST]).toEqual([
      'Ctrl+K', 'Ctrl+Tab', 'Ctrl+Shift+Tab', 'Ctrl+1', 'Ctrl+3', 'Ctrl+9', 'Ctrl+/', 'Ctrl+Shift+P'
    ])
    for (const key of PROBE_INTERCEPT_WHITELIST) expect(defOf(key).key).toBe(key)
    expect(PROBE_INTERCEPT_WHITELIST.filter((k) => defOf(k).expectBytes)).toEqual([
      'Ctrl+K', 'Ctrl+Tab', 'Ctrl+Shift+Tab', 'Ctrl+3'
    ])
  })
})

// ── extractProbeHex ───────────────────────────────────────────────────

describe('extractProbeHex（sink 增量 → 该键送入 PTY 的字节）', () => {
  it('只取完整的 HEX 行（CRLF / LF 均可），多行按序拼接为小写、字节对空格分隔', () => {
    expect(extractProbeHex('HEX:0b\r\n')).toEqual({ hex: '0b', partial: 0 })
    expect(extractProbeHex('HEX:1b5b5a\n')).toEqual({ hex: '1b 5b 5a', partial: 0 })
    expect(extractProbeHex('HEX:1B\nHEX:5b\r\nHEX:5A\r\n')).toEqual({ hex: '1b 5b 5a', partial: 0 })
  })

  it('ConPTY 的 ANSI / 重绘 / 标题噪声不影响取值', () => {
    const delta =
      '\x1b[?25l\x1b[2J\x1b[m\x1b[HHEX:78\r\n\x1b]0;C:\\Windows\\cmd.exe\x07\x1b[?25h' +
      '\x1b[?25l\x1b[H\x1b[K\r\n\x1b[K\r\n\x1b[8;1H\x1b[?25h'
    expect(extractProbeHex(delta)).toEqual({ hex: '78', partial: 0 })
  })

  it('半截回显（未换行）不取值并计数——不得被当成「无字节」', () => {
    expect(extractProbeHex('HEX:0')).toEqual({ hex: '', partial: 1 })
    expect(extractProbeHex('HEX:1b5b\r\nHEX:')).toEqual({ hex: '1b 5b', partial: 1 })
  })

  it('无回显 → 空串、partial=0（空增量亦然）', () => {
    expect(extractProbeHex('')).toEqual({ hex: '', partial: 0 })
    expect(extractProbeHex('\x1b[?9001h\x1b[?1004h')).toEqual({ hex: '', partial: 0 })
  })

  it('剥离 xterm 焦点上报（ESC [ I / ESC [ O）：裸 PTY 上它们会透传到回显程序，但不属于按键字节', () => {
    expect(extractProbeHex('HEX:1b5b4f\r\n')).toEqual({ hex: '', partial: 0 })
    expect(extractProbeHex('HEX:1b5b49\r\nHEX:0b\r\n')).toEqual({ hex: '0b', partial: 0 })
    expect(extractProbeHex('HEX:1b5b5a\r\n')).toEqual({ hex: '1b 5b 5a', partial: 0 }) // 相似序列不受影响
  })
})

// ── evaluateProbeKeys：基线模式 ───────────────────────────────────────

describe('evaluateProbeKeys 基线模式（无 baseline：只断言有无字节）', () => {
  it('有字节键非空 → 通过（Ctrl+K=0b、Ctrl+Tab=09；实测值不要求等于对照值）', () => {
    const r = withKey(withKey(tableConsistent, 'Ctrl+Tab', '1b 5b 5a'), 'Ctrl+K', '0b 0b')
    expect(evaluateProbeKeys(r)).toEqual({ verdict: 'pass', failures: [] })
  })

  it('无字节键为空 → 通过（Ctrl+1、Ctrl+Shift+P）', () => {
    expect(evaluateProbeKeys(tableConsistent)).toEqual({ verdict: 'pass', failures: [] })
  })

  it('有字节键为空 → fail（Ctrl+K、Alt+W 各一例）', () => {
    for (const key of ['Ctrl+K', 'Alt+W']) {
      const v = evaluateProbeKeys(withKey(tableConsistent, key, ''))
      expect(v.verdict).toBe('fail')
      expect(v.failures).toEqual([`${key}: expected bytes, got ""`])
    }
  })

  it('无字节键出现字节 → fail（Ctrl+1、Ctrl+Shift+P 各一例）', () => {
    for (const key of ['Ctrl+1', 'Ctrl+Shift+P']) {
      const v = evaluateProbeKeys(withKey(tableConsistent, key, '1b'))
      expect(v.verdict).toBe('fail')
      expect(v.failures).toEqual([`${key}: expected no bytes, got "1b"`])
    }
  })

  it('空结果 → fail', () => {
    expect(evaluateProbeKeys({ ...tableConsistent, keys: [] })).toEqual({
      verdict: 'fail',
      failures: ['no key results (empty probe run)']
    })
  })

  it('缺键 / 未知键 / 重复键 → fail', () => {
    const missing = { ...tableConsistent, keys: tableConsistent.keys.filter((k) => k.key !== 'Ctrl+3') }
    expect(evaluateProbeKeys(missing).failures).toEqual(['missing key result: Ctrl+3'])

    const unknown = { ...tableConsistent, keys: [...tableConsistent.keys, { ...entry(defOf('Ctrl+K'), ''), key: 'Ctrl+Q' }] }
    expect(evaluateProbeKeys(unknown).failures).toEqual(['unknown key in result: Ctrl+Q'])

    const dup = { ...tableConsistent, keys: [...tableConsistent.keys, tableConsistent.keys[0]!] }
    expect(evaluateProbeKeys(dup).failures).toEqual(['duplicate key result: Ctrl+K'])
  })
})

// ── evaluateProbeKeys：复跑模式 ───────────────────────────────────────

describe('evaluateProbeKeys 复跑模式（有 baseline：白名单必须为空，其余与 baseline 完全一致）', () => {
  const baseline = baselineOf(tableConsistent)

  /** 拦截落地后的应有形态：白名单键清空，其余照 baseline；桥接往返通过 */
  const intercepted: ProbeKeysResult = {
    ...makeResult((def) => (PROBE_INTERCEPT_WHITELIST.includes(def.key) ? '' : def.referenceHex)),
    bridge: BRIDGE_OK
  }

  it('全部一致 → pass', () => {
    expect(evaluateProbeKeys(intercepted, baseline)).toEqual({ verdict: 'pass', failures: [] })
  })

  it('白名单键有字节 → fail（Ctrl+K、Ctrl+Tab 各一例；即使等于 baseline 也 fail）', () => {
    for (const key of ['Ctrl+K', 'Ctrl+Tab']) {
      const v = evaluateProbeKeys(withKey(intercepted, key, defOf(key).referenceHex), baseline)
      expect(v.verdict).toBe('fail')
      expect(v.failures).toEqual([expect.stringContaining(`${key}: whitelist key must not reach the PTY`)])
    }
  })

  it('非白名单键与 baseline 不一致 → fail（Alt+W 值变、Ctrl+F 变空）', () => {
    const changed = evaluateProbeKeys(withKey(intercepted, 'Alt+W', '1b 78'), baseline)
    expect(changed.verdict).toBe('fail')
    expect(changed.failures).toEqual([expect.stringContaining('Alt+W: ptyBytesHex differs from baseline')])

    const emptied = evaluateProbeKeys(withKey(intercepted, 'Ctrl+F', ''), baseline)
    expect(emptied.verdict).toBe('fail')
    expect(emptied.failures).toEqual([expect.stringContaining('("06" → "")')])
  })

  it('空结果 → fail', () => {
    expect(evaluateProbeKeys({ ...intercepted, keys: [] }, baseline)).toEqual({
      verdict: 'fail',
      failures: ['no key results (empty probe run)']
    })
  })

  it('baseline 缺该键 → fail（无从比对）', () => {
    const v = evaluateProbeKeys(intercepted, { keys: baseline.keys.filter((k) => k.key !== 'Ctrl+W') })
    expect(v.verdict).toBe('fail')
    expect(v.failures).toEqual(['Ctrl+W: baseline has no entry for this key'])
  })

  it('expectActions：传入时逐键比对（只比期望对象里出现的字段）；不传则完全不断言 appAction', () => {
    const moved = {
      ...intercepted,
      keys: intercepted.keys.map((k) => (k.key === 'Ctrl+1' ? { ...k, appAction: { ...ACTION, activeTaskId: 't2' } } : k))
    }
    // 不传：appAction 任意都不影响结论
    expect(evaluateProbeKeys(moved, baseline).verdict).toBe('pass')
    // 传入且一致 → pass（只给关心的字段即可）
    expect(evaluateProbeKeys(moved, baseline, { 'Ctrl+1': { activeTaskId: 't2' } })).toEqual({ verdict: 'pass', failures: [] })
    // 传入但不一致 → fail，失败信息点名字段
    const v = evaluateProbeKeys(moved, baseline, { 'Ctrl+1': { activeTaskId: 't3' }, 'Ctrl+3': { openTaskIds: ['t1'] } })
    expect(v.verdict).toBe('fail')
    expect(v.failures).toEqual([
      'Ctrl+1: appAction.activeTaskId expected "t3", got "t2"',
      'Ctrl+3: appAction.openTaskIds expected ["t1"], got ["t1","t2","t3"]'
    ])
    // 期望表里出现结果没有的键 → fail
    expect(evaluateProbeKeys(intercepted, baseline, { 'Ctrl+Q': { activeTaskId: null } }).failures).toEqual([
      'expectActions: no result for key Ctrl+Q'
    ])
  })

  it('meta.keyEvents 存在时做结构检查：键事件未到达页面 / 不在终端 textarea 上 → fail', () => {
    const sample = {
      key: 'k', code: 'KeyK', ctrlKey: true, shiftKey: false, altKey: false, metaKey: false, target: 'TEXTAREA', defaultPrevented: true
    }
    const keyEvents = Object.fromEntries(PROBE_KEYS.map((d) => [d.key, sample]))
    const full = { ...intercepted, meta: { ...intercepted.meta, keyEvents } }
    expect(evaluateProbeKeys(full, baseline).verdict).toBe('pass')

    const missing = {
      ...full,
      meta: { ...full.meta, keyEvents: Object.fromEntries(Object.entries(keyEvents).filter(([k]) => k !== 'Ctrl+3')) }
    }
    expect(evaluateProbeKeys(missing, baseline).failures).toEqual(['keydown not observed on page: Ctrl+3'])

    const offTarget = {
      ...full,
      meta: { ...full.meta, keyEvents: { ...keyEvents, 'Ctrl+9': { ...sample, target: 'DIV' } } }
    }
    expect(evaluateProbeKeys(offTarget, baseline).failures).toEqual(['keydown target is not terminal textarea: Ctrl+9 (DIV)'])
  })

  it('meta.partialEchoes 非空 → fail（半截回显不得静默当作无字节）', () => {
    const v = evaluateProbeKeys({ ...intercepted, meta: { ...intercepted.meta, partialEchoes: ['Ctrl+3'] } }, baseline)
    expect(v.verdict).toBe('fail')
    expect(v.failures).toEqual(['partial echo line (unterminated) for Ctrl+3'])
  })
})

// ── appAction 期望表（v2.3.0 S7b「追加」2）─────────────────────────────

describe('buildProbeExpectActions（复跑模式的 appAction 期望表）', () => {
  it('3 个任务、第 3 个在前台：Ctrl+Tab → 下一个、Ctrl+Shift+Tab → 回到原任务、Ctrl+1 / Ctrl+3 → 对应序号、Ctrl+9 越界不变；另含两条开浮层的键与默认停用的退路键', () => {
    expect(buildProbeExpectActions(['t1', 't2', 't3'], 't3')).toEqual({
      'Ctrl+K': { paletteOpen: true },
      'Ctrl+/': { sheetOpen: true },
      'Ctrl+Shift+P': { paletteOpen: false },
      'Ctrl+Tab': { activeTaskId: 't1' },
      'Ctrl+Shift+Tab': { activeTaskId: 't3' },
      'Ctrl+1': { activeTaskId: 't1' },
      'Ctrl+3': { activeTaskId: 't3' },
      'Ctrl+9': { activeTaskId: 't3' }
    })
  })

  it('期望值随起始前台任务变：从第 1 个任务在前台出发', () => {
    expect(buildProbeExpectActions(['t1', 't2', 't3'], 't1')).toMatchObject({
      'Ctrl+Tab': { activeTaskId: 't2' },
      'Ctrl+Shift+Tab': { activeTaskId: 't1' },
      'Ctrl+1': { activeTaskId: 't1' },
      'Ctrl+3': { activeTaskId: 't3' },
      'Ctrl+9': { activeTaskId: 't3' }
    })
  })

  it('推不出当前任务（null 或不在清单里）：Ctrl+Tab 从第 1 个起（与 store.cycleTab 同口径）', () => {
    expect(buildProbeExpectActions(['t1', 't2', 't3'], null)).toMatchObject({
      'Ctrl+Tab': { activeTaskId: 't1' },
      'Ctrl+Shift+Tab': { activeTaskId: 't3' }
    })
    expect(buildProbeExpectActions(['t1', 't2', 't3'], 'ghost')).toMatchObject({
      'Ctrl+Tab': { activeTaskId: 't1' }
    })
  })

  it('任务数不足：跳到不存在的序号停在上一步；不足 2 个不写切 tab 的期望；零任务只剩三条开合期望', () => {
    const two = buildProbeExpectActions(['t1', 't2'], 't2')
    expect(two['Ctrl+Tab']).toEqual({ activeTaskId: 't1' })
    expect(two['Ctrl+Shift+Tab']).toEqual({ activeTaskId: 't2' })
    expect(two['Ctrl+1']).toEqual({ activeTaskId: 't1' })
    expect(two['Ctrl+3']).toEqual({ activeTaskId: 't1' }) // 越界：停在上一步（Ctrl+1 的结果）
    expect(two['Ctrl+9']).toEqual({ activeTaskId: 't1' })

    const one = buildProbeExpectActions(['t1'], 't1')
    expect(one['Ctrl+Tab']).toBeUndefined() // 只有一个 tab：cycleTab 不动作，无从判定
    expect(one['Ctrl+Shift+Tab']).toBeUndefined()
    expect(one['Ctrl+1']).toEqual({ activeTaskId: 't1' })
    expect(one['Ctrl+3']).toEqual({ activeTaskId: 't1' })

    const zero = buildProbeExpectActions([], null)
    expect(Object.keys(zero).sort()).toEqual(['Ctrl+/', 'Ctrl+K', 'Ctrl+Shift+P'])
  })

  it('每条期望只列关心的字段（evaluateProbeKeys 只比期望对象里出现的字段）', () => {
    for (const expected of Object.values(buildProbeExpectActions(['t1', 't2', 't3'], 't3'))) {
      expect(Object.keys(expected)).toHaveLength(1)
    }
  })
})

describe('evaluateProbeKeys × buildProbeExpectActions（拦截落地后的应有形态）', () => {
  const baseline = baselineOf(tableConsistent)
  const intercepted: ProbeKeysResult = {
    ...makeResult((def) =>
      PROBE_INTERCEPT_WHITELIST.includes(def.key) ? '' : def.referenceHex
    ),
    bridge: BRIDGE_OK
  }
  /** 把逐键动作盖到「拦截落地后」的结果上 */
  const apply = (actions: Readonly<Record<string, Partial<ProbeAppAction>>>): ProbeKeysResult => ({
    ...intercepted,
    keys: intercepted.keys.map((k) => {
      const over = actions[k.key]
      return over === undefined ? k : { ...k, appAction: { ...k.appAction, ...over } }
    })
  })

  it('字节与基线一致、动作与期望表一致 → pass', () => {
    const expected = buildProbeExpectActions(['t1', 't2', 't3'], 't3')
    expect(evaluateProbeKeys(apply(expected), baseline, expected)).toEqual({ verdict: 'pass', failures: [] })
  })

  it('切 tab 的动作不对 → fail（五条切 tab 期望逐条可判定，失败信息点名键与字段）', () => {
    const expected = buildProbeExpectActions(['t1', 't2', 't3'], 't3')
    for (const key of ['Ctrl+Tab', 'Ctrl+Shift+Tab', 'Ctrl+1', 'Ctrl+3', 'Ctrl+9']) {
      const v = evaluateProbeKeys(apply({ ...expected, [key]: { activeTaskId: 'wrong' } }), baseline, expected)
      expect(v.verdict, key).toBe('fail')
      expect(v.failures, key).toEqual([expect.stringContaining(`${key}: appAction.activeTaskId expected`)])
    }
  })

  it('命令面板 / 一览没打开，或退路键把面板打开了 → fail', () => {
    const expected = buildProbeExpectActions(['t1', 't2', 't3'], 't3')
    const noPalette = evaluateProbeKeys(apply({ ...expected, 'Ctrl+K': { paletteOpen: false } }), baseline, expected)
    expect(noPalette.failures).toEqual(['Ctrl+K: appAction.paletteOpen expected true, got false'])
    const noSheet = evaluateProbeKeys(apply({ ...expected, 'Ctrl+/': { sheetOpen: false } }), baseline, expected)
    expect(noSheet.failures).toEqual(['Ctrl+/: appAction.sheetOpen expected true, got false'])
    const fallbackArmed = evaluateProbeKeys(
      apply({ ...expected, 'Ctrl+Shift+P': { paletteOpen: true } }),
      baseline,
      expected
    )
    expect(fallbackArmed.verdict).toBe('fail')
  })

  it('字节先于动作：白名单键漏字节时，即使动作全对也 fail', () => {
    const expected = buildProbeExpectActions(['t1', 't2', 't3'], 't3')
    const leaked = withKey(apply(expected), 'Ctrl+K', '0b')
    const v = evaluateProbeKeys(leaked, baseline, expected)
    expect(v.verdict).toBe('fail')
    expect(v.failures).toEqual([expect.stringContaining('Ctrl+K: whitelist key must not reach the PTY')])
  })
})

// ── 桥接往返（装配点 A-11；复跑模式）────────────────────────────────────

describe('桥接往返：纯函数（请求构造 / 胶囊计数 / 判定）', () => {
  it('buildProbeBridgeRequest：POST 到本机活动服务的 PermissionRequest——世代 1、任务 id 进 query、体是一条权限请求', () => {
    const { url, init } = buildProbeBridgeRequest(51234, 'task-1')
    expect(url).toBe('http://127.0.0.1:51234/hook/PermissionRequest?e=1&t=task-1')
    expect(init.method).toBe('POST')
    expect(init.headers).toEqual({ 'content-type': 'application/json' })
    expect(JSON.parse(init.body)).toEqual({ tool_name: 'Bash', tool_input: { command: 'ls' } })
    // 任务 id 经 encodeURIComponent（与 buildSettings 写进 settings 的 URL 同一写法）
    expect(buildProbeBridgeRequest(1, 'a b&c').url).toBe(
      'http://127.0.0.1:1/hook/PermissionRequest?e=1&t=a%20b%26c'
    )
  })

  it('probeCapsuleCount：胶囊文本里的待答复条数（首个整数）；没有数字或没有元素为 null', () => {
    expect(probeCapsuleCount('1 待处理')).toBe(1)
    expect(probeCapsuleCount('1 pending')).toBe(1)
    expect(probeCapsuleCount('1')).toBe(1) // SSH 视图 / 窄窗口下只剩数字
    expect(probeCapsuleCount('0 待处理')).toBe(0)
    expect(probeCapsuleCount('10 待处理')).toBe(10) // 「包含 1」不够严：10 不是 1
    expect(probeCapsuleCount('待处理')).toBeNull()
    expect(probeCapsuleCount('')).toBeNull()
    expect(probeCapsuleCount(null)).toBeNull()
  })

  it('evaluateProbeBridge：POST 成功且胶囊恰为 1 条 → 通过；其余逐条可判定，失败信息点明原因', () => {
    expect(evaluateProbeBridge({ httpStatus: 200, capsuleText: '1 待处理' })).toEqual([])
    expect(evaluateProbeBridge({ httpStatus: 200, capsuleText: '1 pending' })).toEqual([])
    expect(evaluateProbeBridge({ httpStatus: 500, capsuleText: '1 待处理' })).toEqual([
      'bridge: PermissionRequest POST returned HTTP 500 (expected 200)'
    ])
    expect(evaluateProbeBridge({ httpStatus: null, capsuleText: null })).toEqual([
      'bridge: PermissionRequest POST was not completed (timeout / connection refused)',
      'bridge: attention capsule not found on page'
    ])
    expect(evaluateProbeBridge({ httpStatus: 200, capsuleText: null })).toEqual([
      'bridge: attention capsule not found on page'
    ])
    expect(evaluateProbeBridge({ httpStatus: 200, capsuleText: '0 待处理' })).toEqual([
      'bridge: attention capsule shows 0 pending (expected 1), text "0 待处理"'
    ])
    expect(evaluateProbeBridge({ httpStatus: 200, capsuleText: '10 待处理' })).toEqual([
      'bridge: attention capsule shows 10 pending (expected 1), text "10 待处理"'
    ])
    expect(evaluateProbeBridge({ httpStatus: 200, capsuleText: '待处理' })).toEqual([
      'bridge: attention capsule shows no count, text "待处理"'
    ])
    // 没做桥接往返：本函数不判——「是否必须做」由 evaluateProbeKeys 按模式判
    expect(evaluateProbeBridge(null)).toEqual([])
  })
})

describe('evaluateProbeKeys × 桥接往返（结果合并：复跑结论 = 键位比对 + 桥接往返）', () => {
  const baseline = baselineOf(tableConsistent)
  /** 键位比对全对、但没记录桥接往返的结果 */
  const keysOk = makeResult((def) =>
    PROBE_INTERCEPT_WHITELIST.includes(def.key) ? '' : def.referenceHex
  )

  it('复跑模式必须做并记录桥接往返：没记 → fail；记了且通过 → pass', () => {
    const missing = evaluateProbeKeys(keysOk, baseline)
    expect(missing.verdict).toBe('fail')
    expect(missing.failures).toEqual(['bridge round trip not recorded (required in compare mode)'])
    expect(evaluateProbeKeys({ ...keysOk, bridge: BRIDGE_OK }, baseline)).toEqual({
      verdict: 'pass',
      failures: []
    })
  })

  it('桥接往返与键位失败并存，两段都列进 failures（互不掩盖）', () => {
    const v = evaluateProbeKeys(
      { ...withKey(keysOk, 'Ctrl+K', '0b'), bridge: { httpStatus: 200, capsuleText: '0 待处理' } },
      baseline
    )
    expect(v.verdict).toBe('fail')
    expect(v.failures).toEqual([
      expect.stringContaining('Ctrl+K: whitelist key must not reach the PTY'),
      expect.stringContaining('bridge: attention capsule shows 0 pending')
    ])
  })

  it('基线模式不做桥接往返：没记不判；记了照判', () => {
    expect(evaluateProbeKeys(tableConsistent)).toEqual({ verdict: 'pass', failures: [] })
    expect(
      evaluateProbeKeys({ ...tableConsistent, bridge: { httpStatus: 200, capsuleText: '0 待处理' } }).verdict
    ).toBe('fail')
    expect(evaluateProbeKeys({ ...tableConsistent, bridge: BRIDGE_OK })).toEqual({
      verdict: 'pass',
      failures: []
    })
  })

  it('结果 JSON 带 bridge 字段（只比基线的 keys[].key / ptyBytesHex，旧基线文件照常可读）', () => {
    const parsed = parseProbeKeysBaseline(
      JSON.stringify({ ...keysOk, bridge: BRIDGE_OK, verdict: 'pass', failures: [] })
    )
    expect(parsed.ok).toBe(true)
  })
})

// ── notes / baseline 解析 ────────────────────────────────────────────

describe('buildProbeReferenceNotes（实测 vs xterm 源码对照值：只报告不判定）', () => {
  it('相等的键列进 ref-match；不相等的逐键写 ref-diff（含对照值与实测值）', () => {
    const r = withKey(withKey(tableConsistent, 'Ctrl+Tab', '1b 5b 5a'), 'Ctrl+K', '0b 0b')
    const notes = buildProbeReferenceNotes(r)
    const matched = PROBE_KEYS.map((k) => k.key).filter((k) => k !== 'Ctrl+Tab' && k !== 'Ctrl+K')
    expect(notes).toEqual([
      `ref-match: ${matched.join(', ')}`,
      'ref-diff: Ctrl+K (xterm source says "0b", measured "0b 0b")',
      'ref-diff: Ctrl+Tab (xterm source says "09", measured "1b 5b 5a")'
    ])
  })

  it('全部相等只有一条 ref-match；缺键的结果不产生条目（不抛错）', () => {
    const full = buildProbeReferenceNotes(tableConsistent)
    expect(full).toHaveLength(1)
    expect(full[0]).toBe(`ref-match: ${PROBE_KEYS.map((k) => k.key).join(', ')}`)
    const partial = { ...tableConsistent, keys: tableConsistent.keys.slice(0, 5) }
    expect(buildProbeReferenceNotes(partial)).toEqual([`ref-match: ${tableConsistent.keys.slice(0, 5).map((k) => k.key).join(', ')}`])
  })
})

describe('diffProbeAppAction（一键前后的状态变化：只进 notes，不作判定）', () => {
  const before: ProbePageState = { ...ACTION, activeTabTestId: 't1' }

  it('无变化 → []；只列变化的字段并给出新值（含观测锚 activeTabTestId）', () => {
    expect(diffProbeAppAction(before, { ...before })).toEqual([])
    const after: ProbePageState = {
      ...before,
      activeTaskId: 't2',
      activeTabTestId: 't2',
      openTaskIds: ['t1', 't3'],
      termFocused: false,
      gitActive: true
    }
    expect(diffProbeAppAction(before, after)).toEqual([
      'gitActive=true',
      'activeTaskId="t2"',
      'openTaskIds=["t1","t3"]',
      'termFocused=false',
      'activeTabTestId="t2"'
    ])
  })
})

describe('parseProbeKeysBaseline（--compare 文件 → 可比对的 baseline）', () => {
  it('合法 JSON（探针结果）→ ok，只保留 keys[].key / ptyBytesHex', () => {
    const p = parseProbeKeysBaseline(JSON.stringify({ ...tableConsistent, verdict: 'pass', failures: [] }))
    expect(p.ok).toBe(true)
    if (p.ok) expect(p.baseline.keys).toEqual(baselineOf(tableConsistent).keys)
  })

  it('非 JSON / 顶层非对象 / keys 非数组或为空 / 条目缺字段 → ok=false', () => {
    expect(parseProbeKeysBaseline('{oops').ok).toBe(false)
    expect(parseProbeKeysBaseline('[1]').ok).toBe(false)
    expect(parseProbeKeysBaseline('{"keys":"x"}').ok).toBe(false)
    expect(parseProbeKeysBaseline('{"keys":[]}').ok).toBe(false)
    expect(parseProbeKeysBaseline('{"keys":[{"key":"Ctrl+K"}]}').ok).toBe(false)
    const bad = parseProbeKeysBaseline('{"keys":[{"key":"Ctrl+K","ptyBytesHex":"0b"},{"key":1,"ptyBytesHex":""}]}')
    expect(bad).toEqual({ ok: false, error: 'invalid keys[] entry: {"key":1,"ptyBytesHex":""}' })
  })
})

describe('probeShotsRefusal（收口截图的前置校验：只在隔离且不含用户目录的数据目录里出图）', () => {
  const NEUTRAL = process.platform === 'win32' ? 'D:\\cwb-probe-tmp\\cwb-probe-keys-abc' : '/tmp/cwb-probe-tmp/cwb-probe-keys-abc'
  // 占位：账号名用文档保留值，不是真实用户名
  const PROFILE =
    process.platform === 'win32'
      ? 'C:\\Users\\example-user\\AppData\\Local\\Temp\\cwb-probe-keys-abc'
      : '/home/example-user/tmp/cwb-probe-keys-abc'

  it('没要求截图 → 一律放行（与数据目录在哪无关）', () => {
    expect(probeShotsRefusal(undefined, undefined, PROFILE)).toBeNull()
    expect(probeShotsRefusal('', undefined, PROFILE)).toBeNull()
  })

  it('要求截图但没注入 CWB_USER_DATA → 拒绝：那是在用户真实的数据目录上出图', () => {
    const reason = probeShotsRefusal('design/x', undefined, PROFILE)
    expect(reason).not.toBeNull()
    expect(reason).toContain('CWB_USER_DATA')
    expect(probeShotsRefusal('design/x', '', PROFILE)).toContain('CWB_USER_DATA')
  })

  it('数据目录在用户目录下（Windows 的 Users 段 / Linux 的 home 段 / macOS 的 Users 段）→ 拒绝：账号名会进图', () => {
    expect(probeShotsRefusal('design/x', PROFILE, PROFILE)).toContain('TEMP')
    expect(probeShotsRefusal('design/x', '/home/example-user/x', '/home/example-user/x')).toContain('TEMP')
    expect(probeShotsRefusal('design/x', '/Users/example-user/x', '/Users/example-user/x')).toContain('TEMP')
  })

  it('注入了隔离目录且路径不含用户目录段 → 放行（仓库目录、盘根下的专门目录都行）', () => {
    expect(probeShotsRefusal('design/x', NEUTRAL, NEUTRAL)).toBeNull()
    const inRepo = process.platform === 'win32' ? 'D:\\work\\app\\deploy\\.probe-tmp\\cwb-probe-keys-abc' : '/srv/work/app/deploy/.probe-tmp/cwb-probe-keys-abc'
    expect(probeShotsRefusal('design/x', inRepo, inRepo)).toBeNull()
  })
})

// ── 观测脚本（跑在渲染进程 DOM 上的 JS 字符串）────────────────────────

/** tsconfig.node.json 无 DOM lib——这里只声明脚本与夹具用到的最小结构面 */
interface DomKeyEvent {
  key: string
  target: unknown
  preventDefault(): void
}
interface DomElement {
  tagName: string
  classList: { contains(cls: string): boolean }
  focus(): void
  dispatchEvent(e: unknown): boolean
  addEventListener(type: string, listener: (e: DomKeyEvent) => void): void
  querySelector(sel: string): DomElement | null
}
interface DomDocument {
  body: { innerHTML: string; insertAdjacentHTML(position: string, html: string): void }
  querySelector(sel: string): DomElement | null
  activeElement: DomElement | null
  dispatchEvent(e: unknown): boolean
  addEventListener(type: string, listener: (e: DomKeyEvent) => void): void
  removeEventListener(type: string, listener: (e: DomKeyEvent) => void): void
}
const doc = (globalThis as unknown as { document?: DomDocument }).document

/** 执行一段 IIFE 表达式脚本（与 webContents.executeJavaScript 同语义：取其返回值） */
const runScript = (script: string): unknown => new Function(`return (${script})`)()

interface Fixture {
  /** .term-host-active 落在第几个 term-host（-1=无） */
  activeHost?: number
  /** 选中的 tab：任务 tab 序号，或 'git' / 'ssh' / null */
  selected?: number | 'git' | 'ssh' | null
  gitMode?: 'worktree' | 'history' | null
  sshTab?: boolean
  search?: boolean
  focusTerminal?: boolean
}

/** 照 TabBar / TerminalPanel / GitPanel 的真实标记搭最小 DOM（role、aria-selected、data-testid、类名） */
function mount(f: Fixture): void {
  if (doc === undefined) throw new Error('no document')
  const taskTab = (i: number): string =>
    `<div role="tab" aria-selected="${f.selected === i}" class="tab${f.selected === i ? ' active' : ''}" data-task-id="t${i + 1}"><span class="tab-name">p-k${i + 1}</span></div>`
  const host = (i: number): string =>
    `<div class="term-host${f.activeHost === i ? ' term-host-active' : ''}"><div class="xterm"><textarea class="xterm-helper-textarea"></textarea></div></div>`
  const gitTab =
    f.gitMode === null || f.gitMode === undefined
      ? ''
      : `<div role="tab" aria-selected="${f.selected === 'git'}" class="tab review-tab" data-testid="git-tab"><span class="tab-name">Git</span></div>`
  const sshTab = f.sshTab
    ? `<div role="tab" aria-selected="${f.selected === 'ssh'}" class="tab ssh-tab" data-testid="ssh-tab" data-connection-id="c1"><span class="tab-name">SSH</span></div>`
    : ''
  const frame =
    f.gitMode === null || f.gitMode === undefined
      ? ''
      : `<div class="git-frame" data-testid="git-frame"><button type="button" data-testid="git-mode-worktree" aria-selected="${f.gitMode === 'worktree'}" class="git-mode-btn"></button><button type="button" data-testid="git-mode-history" aria-selected="${f.gitMode === 'history'}" class="git-mode-btn"></button></div>`
  const search = f.search ? '<div class="term-search" role="search"><input class="term-search-input" /></div>' : ''
  doc.body.innerHTML =
    `<div class="app"><div class="tabbar" role="tablist">${[0, 1, 2].map(taskTab).join('')}${gitTab}${sshTab}</div>` +
    `<div class="terminal-panel"><div class="terminal-hosts">${[0, 1, 2].map(host).join('')}${search}</div>${frame}</div></div>`
  if (f.focusTerminal) doc.querySelector('.term-host-active textarea')?.focus()
}

describe.skipIf(doc === undefined)('观测脚本（executeJavaScript 字符串；jsdom）', () => {
  it('PROBE_READY_JS：终端数 + 活跃终端的 xterm 文本域是否已挂上', () => {
    mount({ activeHost: 1, selected: 1 })
    expect(runScript(PROBE_READY_JS)).toBe(JSON.stringify({ hosts: 3, activeTextarea: true }))
    mount({ activeHost: -1, selected: null })
    expect(runScript(PROBE_READY_JS)).toBe(JSON.stringify({ hosts: 3, activeTextarea: false }))
  })

  it('PROBE_READ_STATE_JS：终端前台态——四必填字段 + 观测锚 + tab 序列 + 焦点 + 两个浮层的开合', () => {
    mount({ activeHost: 1, selected: 1, focusTerminal: true })
    // v2.3.0 S7b：新增 paletteOpen / sheetOpen（按 data-testid 是否存在判断）——本例无浮层，皆为 false
    expect(runScript(PROBE_READ_STATE_JS)).toBe(
      JSON.stringify({
        gitActive: false,
        reviewActive: false,
        sshActive: false,
        activeTaskId: 't2',
        openTaskIds: ['t1', 't2', 't3'],
        searchOpen: false,
        paletteOpen: false,
        sheetOpen: false,
        termFocused: true,
        activeTabTestId: 't2'
      })
    )
  })

  it('PROBE_READ_STATE_JS：命令面板 / 快捷键一览按 data-testid 读出开合（拦截落地后 Ctrl+K / Ctrl+/ 的动作终态）', () => {
    mount({ activeHost: 0, selected: 0, focusTerminal: true })
    expect(JSON.parse(String(runScript(PROBE_READ_STATE_JS)))).toMatchObject({
      paletteOpen: false,
      sheetOpen: false
    })
    mount({ activeHost: 0, selected: 0, search: true })
    if (doc === undefined) throw new Error('no document')
    doc.body.insertAdjacentHTML(
      'beforeend',
      '<div role="dialog" data-testid="command-palette"></div><div role="dialog" data-testid="shortcut-sheet"></div>'
    )
    expect(JSON.parse(String(runScript(PROBE_READ_STATE_JS)))).toMatchObject({
      paletteOpen: true,
      sheetOpen: true,
      searchOpen: true // 既有字段不受影响
    })
  })

  it('PROBE_READ_STATE_JS：activeTaskId 走 term-host-active 序号——虚拟 tab 前台时仍读得到；无活跃 host 为 null', () => {
    mount({ activeHost: 0, selected: 'git', gitMode: 'history' })
    expect(JSON.parse(String(runScript(PROBE_READ_STATE_JS)))).toMatchObject({
      gitActive: true,
      reviewActive: false,
      sshActive: false,
      activeTaskId: 't1',
      activeTabTestId: null
    })
    mount({ activeHost: 2, selected: 'git', gitMode: 'worktree' })
    expect(JSON.parse(String(runScript(PROBE_READ_STATE_JS)))).toMatchObject({
      gitActive: false,
      reviewActive: true,
      sshActive: false,
      activeTaskId: 't3',
      activeTabTestId: null
    })
    mount({ activeHost: -1, selected: null })
    expect(JSON.parse(String(runScript(PROBE_READ_STATE_JS)))).toMatchObject({
      activeTaskId: null,
      activeTabTestId: null,
      termFocused: false
    })
  })

  it('PROBE_READ_STATE_JS：SSH tab 选中 → sshActive；焦点不在终端 / 搜索浮层开着照实读出', () => {
    mount({ activeHost: 0, selected: 'ssh', sshTab: true, search: true })
    expect(JSON.parse(String(runScript(PROBE_READ_STATE_JS)))).toMatchObject({
      sshActive: true,
      gitActive: false,
      searchOpen: true,
      termFocused: false,
      activeTaskId: 't1',
      activeTabTestId: null
    })
  })

  it('keydown 样本：窗口捕获监听记下合成事件的 key / code / 修饰键 / 目标，并在派发完成后补记 defaultPrevented', async () => {
    mount({ activeHost: 0, selected: 0, focusTerminal: true })
    expect(runScript(PROBE_ARM_KEYDOWN_JS)).toBe('ARMED')
    const textarea = doc?.querySelector('.term-host-active textarea')
    if (textarea === undefined || textarea === null) throw new Error('no textarea')
    textarea.addEventListener('keydown', (e) => e.preventDefault())

    const KeyboardEventCtor = (globalThis as unknown as { KeyboardEvent: new (type: string, init: object) => unknown })
      .KeyboardEvent
    textarea.dispatchEvent(
      new KeyboardEventCtor('keydown', {
        key: 'k',
        code: 'KeyK',
        ctrlKey: true,
        shiftKey: false,
        altKey: false,
        metaKey: false,
        bubbles: true,
        cancelable: true
      })
    )
    // 捕获阶段读不到 preventDefault（目标处理器尚未跑）——先为 null
    expect(JSON.parse(String(runScript(PROBE_READ_KEYDOWN_JS)))).toMatchObject({
      key: 'k',
      code: 'KeyK',
      ctrlKey: true,
      target: 'TEXTAREA',
      defaultPrevented: null
    })
    await new Promise((r) => setTimeout(r, 0))
    expect(JSON.parse(String(runScript(PROBE_READ_KEYDOWN_JS)))).toEqual({
      key: 'k',
      code: 'KeyK',
      ctrlKey: true,
      shiftKey: false,
      altKey: false,
      metaKey: false,
      target: 'TEXTAREA',
      defaultPrevented: true
    })

    // 重新 arm 清空上一条；没有新事件时读到 null
    expect(runScript(PROBE_ARM_KEYDOWN_JS)).toBe('ARMED')
    expect(runScript(PROBE_READ_KEYDOWN_JS)).toBe('null')
  })

  it('PROBE_RESET_OVERLAYS_JS：关掉命令面板 / 快捷键一览 / 面板内搜索并回报关了哪些；Esc 派发给各自正确的目标', () => {
    if (doc === undefined) throw new Error('no document')
    mount({ activeHost: 0, selected: 0, search: true })
    doc.body.insertAdjacentHTML(
      'beforeend',
      '<div role="dialog" data-testid="command-palette"></div><div role="dialog" data-testid="shortcut-sheet"></div>'
    )
    const targets: string[] = []
    const listener = (e: DomKeyEvent): void => {
      const target = e.target as { className?: string } | null
      targets.push(`${e.key}@${target === doc ? 'document' : String(target?.className ?? '')}`)
    }
    doc.addEventListener('keydown', listener)
    try {
      expect(JSON.parse(String(runScript(PROBE_RESET_OVERLAYS_JS)))).toEqual(['palette', 'sheet', 'search'])
      // 命令面板 / 一览：Esc 派发给 document（Esc 栈的监听挂在 document 上，不依赖焦点在哪）；
      // 面板内搜索：不在 Esc 栈里，Esc 直接派发给搜索框（它自己的 onKeyDown 处理）
      expect(targets).toEqual(['Escape@document', 'Escape@document', 'Escape@term-search-input'])
    } finally {
      doc.removeEventListener('keydown', listener)
    }
  })

  it('PROBE_RESET_OVERLAYS_JS：只开着搜索但没有输入框 → Esc 落在搜索容器上；没有浮层时什么都不做', () => {
    if (doc === undefined) throw new Error('no document')
    doc.body.innerHTML = '<div class="terminal-hosts"><div class="term-search" role="search"></div></div>'
    expect(JSON.parse(String(runScript(PROBE_RESET_OVERLAYS_JS)))).toEqual(['search'])

    mount({ activeHost: 0, selected: 0 })
    expect(JSON.parse(String(runScript(PROBE_RESET_OVERLAYS_JS)))).toEqual([])
  })

  it('PROBE_READ_CAPSULE_JS：读 attention-capsule 的文本（数字 + 空格 + 标签）；页面上没有这个元素为 null', () => {
    if (doc === undefined) throw new Error('no document')
    mount({ activeHost: 0, selected: 0 })
    expect(runScript(PROBE_READ_CAPSULE_JS)).toBe('null')
    // 照 TabBar 胶囊区的真实标记搭：按钮内是「数字」+ 空格 + 标签
    doc.body.insertAdjacentHTML(
      'beforeend',
      '<button type="button" data-testid="attention-capsule"><span class="tab-cap-n">1</span> <span class="tab-cap-label">待处理</span></button>'
    )
    expect(JSON.parse(String(runScript(PROBE_READ_CAPSULE_JS)))).toBe('1 待处理')
  })
})
