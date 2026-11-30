/**
 * v2.3.0 S9 键位拦截探针（--probe-keys）：常量 + 纯函数。
 *
 * 用途：给终端快捷键拦截（后续子任务）提供 L3 比对手段——在真实 Electron + 真实 node-pty 里逐键
 * 记录「送入 PTY 的字节」与「应用动作的精确终态」。判定逻辑全部在本文件（可单测）；
 * main.ts 的 runProbeKeys 只做编排与 I/O（sendInputEvent / executeJavaScript / 轮询 sink），
 * tools/probe-keys.mjs（runner）不含任何判定。
 *
 * 两种模式（evaluateProbeKeys 的 baseline 参数区分）：
 * - 基线模式（无 baseline）：只断言「有无字节」与 xterm 6.0.0 源码推得的期望表一致。
 *   不断言精确字节值——字节会经操作系统的终端层（Windows 是 ConPTY）转换，精确值以实测为准；
 *   实测值与对照值相等的键写进 meta.notes（ref-match），不相等不判失败、只进 ref-diff 供人工核对。
 * - 复跑模式（有 baseline）：白名单键（拦截落地后）必须不再有字节；其余键与 baseline 完全一致。
 *   appAction 断言经 expectActions 传入（buildProbeExpectActions：只比期望对象里列出的字段），不传不断言。
 *   每键之后由编排复位（PROBE_RESET_OVERLAYS_JS）——Ctrl+K / Ctrl+/ 会打开浮层，不关则下一键不是
 *   从干净状态出发。
 *
 * 结果 JSON 形状（app 经 stdout 标记行 PROBE-KEYS-RESULT 交给 runner，runner 落到 --out）：
 *   { keys: [{ key, ptyBytesHex, appAction, activeTabTestId }], verdict, failures: string[], meta }
 * 只含键名、十六进制字节、动作终态、平台、时间——不含任务内容、主机、账号。
 */

// ── 键清单与期望 ──────────────────────────────────────────────────────

/** Electron webContents.sendInputEvent 的修饰键名（InputEvent.modifiers 的子集——探针只用这三种） */
export type ProbeModifier = 'control' | 'shift' | 'alt'

export interface ProbeKeyDef {
  /** 键名（结果 JSON 里的 key） */
  readonly key: string
  /** Electron webContents.sendInputEvent 的 keyCode（须是合法 Accelerator 键码） */
  readonly keyCode: string
  /** Electron webContents.sendInputEvent 的 modifiers */
  readonly modifiers: readonly ProbeModifier[]
  /** xterm 6.0.0 源码推得：是否向 PTY 写字节 */
  readonly expectBytes: boolean
  /** 源码推得的对照值（小写十六进制、空格分隔；''=无字节）。只进 notes，不作断言值 */
  readonly referenceHex: string
}

/**
 * 探针键清单：期望表共 14 行，末行「Ctrl+Shift+D / Ctrl+Shift+S / Ctrl+Shift+F」是三键合并的写法，
 * 展开为 3 条 → 16 键。顺序即按键顺序（既有应用动作的 Ctrl+Shift+F 开面板内搜索会抢焦点，故排最后）。
 */
export const PROBE_KEYS: readonly ProbeKeyDef[] = [
  { key: 'Ctrl+K', keyCode: 'K', modifiers: ['control'], expectBytes: true, referenceHex: '0b' },
  { key: 'Ctrl+Shift+P', keyCode: 'P', modifiers: ['control', 'shift'], expectBytes: false, referenceHex: '' },
  { key: 'Ctrl+Tab', keyCode: 'Tab', modifiers: ['control'], expectBytes: true, referenceHex: '09' },
  { key: 'Ctrl+Shift+Tab', keyCode: 'Tab', modifiers: ['control', 'shift'], expectBytes: true, referenceHex: '1b 5b 5a' },
  { key: 'Ctrl+1', keyCode: '1', modifiers: ['control'], expectBytes: false, referenceHex: '' },
  { key: 'Ctrl+3', keyCode: '3', modifiers: ['control'], expectBytes: true, referenceHex: '1b' },
  { key: 'Ctrl+9', keyCode: '9', modifiers: ['control'], expectBytes: false, referenceHex: '' },
  { key: 'Ctrl+/', keyCode: '/', modifiers: ['control'], expectBytes: false, referenceHex: '' },
  { key: 'Alt+W', keyCode: 'W', modifiers: ['alt'], expectBytes: true, referenceHex: '1b 77' },
  { key: 'Ctrl+W', keyCode: 'W', modifiers: ['control'], expectBytes: true, referenceHex: '17' },
  { key: 'Ctrl+B', keyCode: 'B', modifiers: ['control'], expectBytes: true, referenceHex: '02' },
  { key: 'Ctrl+N', keyCode: 'N', modifiers: ['control'], expectBytes: true, referenceHex: '0e' },
  { key: 'Ctrl+F', keyCode: 'F', modifiers: ['control'], expectBytes: true, referenceHex: '06' },
  { key: 'Ctrl+Shift+D', keyCode: 'D', modifiers: ['control', 'shift'], expectBytes: false, referenceHex: '' },
  { key: 'Ctrl+Shift+S', keyCode: 'S', modifiers: ['control', 'shift'], expectBytes: false, referenceHex: '' },
  { key: 'Ctrl+Shift+F', keyCode: 'F', modifiers: ['control', 'shift'], expectBytes: false, referenceHex: '' }
]

/**
 * 复跑模式白名单（确认单 2.1 / 2.6 / 2.13 的拦截候选键）：拦截落地后这些键必须不再向 PTY 写字节。
 * 它们的 appAction 断言见 buildProbeExpectActions。
 */
export const PROBE_INTERCEPT_WHITELIST: readonly string[] = [
  'Ctrl+K',
  'Ctrl+Tab',
  'Ctrl+Shift+Tab',
  'Ctrl+1',
  'Ctrl+3',
  'Ctrl+9',
  'Ctrl+/',
  'Ctrl+Shift+P'
]

const PROBE_KEY_NAMES: ReadonlySet<string> = new Set(PROBE_KEYS.map((k) => k.key))

/** 结果 JSON 的 stdout 标记行前缀（app 与 runner 各持有一份字面量——runner 是纯 JS，不能 import 本文件） */
export const PROBE_KEYS_RESULT_PREFIX = 'PROBE-KEYS-RESULT '

// ── 结果类型 ──────────────────────────────────────────────────────────

/**
 * 应用动作的精确终态（store 可观测状态的 DOM 投影）。四个必填字段 gitActive / reviewActive / sshActive /
 * activeTaskId 之外多记五项：openTaskIds（关 tab 类动作只有它能看到）、searchOpen（Ctrl+Shift+F 的既有
 * 动作）、paletteOpen / sheetOpen（v2.3.0 S7b：Ctrl+K / Ctrl+/ 拦截落地后的动作终态）、termFocused
 * （「焦点是否丢失」——确认单 §10 实测项 1 的第三件事）。
 */
export interface ProbeAppAction {
  gitActive: boolean
  reviewActive: boolean
  sshActive: boolean
  activeTaskId: string | null
  /** 已打开任务 tab 的任务 id（显示顺序） */
  openTaskIds: string[]
  /** 面板内搜索浮层是否开着 */
  searchOpen: boolean
  /** 命令面板是否开着（按 data-testid="command-palette" 是否存在判断） */
  paletteOpen: boolean
  /** 快捷键一览是否开着（按 data-testid="shortcut-sheet" 是否存在判断） */
  sheetOpen: boolean
  /** 活跃终端的 xterm 文本域是否持有键盘焦点 */
  termFocused: boolean
}

export interface ProbeKeyResult {
  key: string
  /** 该键期间送入 PTY 的字节（小写十六进制、空格分隔；''=无字节）。已剥离 xterm 焦点上报 */
  ptyBytesHex: string
  appAction: ProbeAppAction
  /** 观测锚：[role="tab"][aria-selected="true"] 的 data-task-id（选中的是 Git/SSH 虚拟 tab 时为 null） */
  activeTabTestId: string | null
}

/** 合成 keydown 事件样本（sendInputEvent 合成的事件可能不带 code——供后续子任务参考） */
export interface ProbeKeyEventSample {
  key: string
  code: string
  ctrlKey: boolean
  shiftKey: boolean
  altKey: boolean
  metaKey: boolean
  /** 事件目标元素标签（TEXTAREA=xterm 隐藏文本域，即键确实落在终端上） */
  target: string | null
  /** 派发完成后 defaultPrevented 的取值（null=尚未回读） */
  defaultPrevented: boolean | null
}

export interface ProbeKeysMeta {
  platform: string
  /** ISO 时间 */
  at: string
  notes: string[]
  /** 每键合成 keydown 事件样本；缺省=未采样（不做事后核对） */
  keyEvents?: Readonly<Record<string, ProbeKeyEventSample>>
  /** 出现过半截回显（未以换行结尾）的键——非空即判失败，不得静默当作无字节 */
  partialEchoes?: readonly string[]
}

export interface ProbeKeysResult {
  keys: ProbeKeyResult[]
  verdict: 'pass' | 'fail'
  failures: string[]
  meta: ProbeKeysMeta
  /** 桥接往返的观测（v2.3.0 S7b；复跑模式才有——基线模式不做） */
  bridge?: ProbeBridgeResult
}

/**
 * 桥接往返（装配点 A-11；复跑模式编排末尾）的观测结果：不经 mock 的真实链路
 * hook → main → preload → renderer → tab 栏「待处理」胶囊。
 */
export interface ProbeBridgeResult {
  /** 权限请求 POST 的 HTTP 状态；请求本身没发成（超时 / 连接被拒）为 null */
  httpStatus: number | null
  /** [data-testid="attention-capsule"] 的文本；页面上没有这个元素为 null */
  capsuleText: string | null
}

/** 复跑模式的比对基线（--compare 文件；探针结果 JSON 或其子集） */
export interface ProbeKeysBaseline {
  keys: ReadonlyArray<{ key: string; ptyBytesHex: string }>
}

export interface ProbeEvaluation {
  verdict: 'pass' | 'fail'
  failures: string[]
}

// ── 回显增量 → 字节 ───────────────────────────────────────────────────

/** 回显程序的完整一行：HEX:<十六进制> + 换行（ConPTY 输出侧 \n→\r\n，裸 PTY 为 \n） */
const ECHO_LINE_RE = /HEX:([0-9a-fA-F]*)\r?\n/g
/**
 * xterm 焦点上报：ConPTY 启动序列里的 ?1004h 开启 sendFocus，终端聚焦 / 失焦时各写一次 ESC [ I / ESC [ O。
 * 它们不是按键字节（ConPTY 会吞掉；裸 PTY 会透传到回显程序）——一律剥离。
 */
const FOCUS_REPORT_HEX: readonly string[] = ['1b5b49', '1b5b4f']

/**
 * 从某键窗口内 sink 的输出增量里取出「送入 PTY 的字节」。
 * - 只认完整的 HEX 行：半截回显（未以换行结尾）不取值，计入 partial 交由调用方判失败；
 * - ConPTY 的 ANSI / 重绘 / 标题噪声一律忽略；
 * - 多行按出现顺序拼接，统一小写并按字节对加空格（HEX:1b5b5a → "1b 5b 5a"）。
 */
export function extractProbeHex(delta: string): { hex: string; partial: number } {
  let raw = ''
  const rest = delta.replace(ECHO_LINE_RE, (_m, hex: string) => {
    raw += hex
    return ''
  })
  raw = raw.toLowerCase()
  for (const seq of FOCUS_REPORT_HEX) raw = raw.split(seq).join('')
  return { hex: formatProbeHex(raw), partial: (rest.match(/HEX:/g) ?? []).length }
}

/** 连续十六进制 → 小写、字节对空格分隔（"1b5b5a" → "1b 5b 5a"；奇数长度的尾字符丢弃） */
export function formatProbeHex(raw: string): string {
  return raw.toLowerCase().match(/.{2}/g)?.join(' ') ?? ''
}

// ── 判定 ──────────────────────────────────────────────────────────────

const json = (v: unknown): string => JSON.stringify(v)

/**
 * 判定一次探针运行（基线模式 / 复跑模式由 baseline 是否给出决定；两种模式都做结构检查）：
 * - 空结果、缺键、未知键、重复键、半截回显 → fail；
 * - meta.keyEvents 存在时逐键核对合成 keydown 事件确在终端 textarea 上被观察到 → 否则 fail
 *   （防「键根本没到页面」被读成无字节）；
 * - expectActions（可选）：逐键比对 appAction——只比期望对象里出现的字段（buildProbeExpectActions 给出复跑用的整表）；
 * - bridge（可选）：桥接往返的观测与判定（evaluateProbeBridge）——复跑模式必须做并记录，基线模式不做。
 */
export function evaluateProbeKeys(
  result: ProbeKeysResult,
  baseline?: ProbeKeysBaseline | null,
  expectActions?: Readonly<Record<string, Partial<ProbeAppAction>>>
): ProbeEvaluation {
  const failures: string[] = []
  const keys = result.keys
  if (!Array.isArray(keys) || keys.length === 0) {
    return { verdict: 'fail', failures: ['no key results (empty probe run)'] }
  }

  const byKey = new Map<string, ProbeKeyResult>()
  for (const entry of keys) {
    if (byKey.has(entry.key)) failures.push(`duplicate key result: ${entry.key}`)
    byKey.set(entry.key, entry)
    if (!PROBE_KEY_NAMES.has(entry.key)) failures.push(`unknown key in result: ${entry.key}`)
  }

  const baseByKey = new Map((baseline?.keys ?? []).map((k) => [k.key, k]))
  for (const def of PROBE_KEYS) {
    const entry = byKey.get(def.key)
    if (entry === undefined) {
      failures.push(`missing key result: ${def.key}`)
      continue
    }
    const hasBytes = entry.ptyBytesHex !== ''
    if (baseline === undefined || baseline === null) {
      if (hasBytes !== def.expectBytes) {
        failures.push(`${def.key}: expected ${def.expectBytes ? 'bytes' : 'no bytes'}, got ${json(entry.ptyBytesHex)}`)
      }
    } else if (PROBE_INTERCEPT_WHITELIST.includes(def.key)) {
      if (hasBytes) {
        failures.push(`${def.key}: whitelist key must not reach the PTY after interception, got ${json(entry.ptyBytesHex)}`)
      }
    } else {
      const base = baseByKey.get(def.key)
      if (base === undefined) failures.push(`${def.key}: baseline has no entry for this key`)
      else if (entry.ptyBytesHex !== base.ptyBytesHex) {
        failures.push(`${def.key}: ptyBytesHex differs from baseline (${json(base.ptyBytesHex)} → ${json(entry.ptyBytesHex)})`)
      }
    }
  }

  if (expectActions !== undefined) {
    for (const [key, expected] of Object.entries(expectActions)) {
      const entry = byKey.get(key)
      if (entry === undefined) {
        failures.push(`expectActions: no result for key ${key}`)
        continue
      }
      // 展开成普通对象再按字段名取值（interface 没有隐式索引签名，不能直接断言成 Record）
      const actual: Record<string, unknown> = { ...entry.appAction }
      for (const [field, want] of Object.entries(expected)) {
        if (json(actual[field]) !== json(want)) {
          failures.push(`${key}: appAction.${field} expected ${json(want)}, got ${json(actual[field])}`)
        }
      }
    }
  }

  if (result.meta.keyEvents !== undefined) {
    for (const def of PROBE_KEYS) {
      const sample = result.meta.keyEvents[def.key]
      if (sample === undefined) failures.push(`keydown not observed on page: ${def.key}`)
      else if (sample.target !== 'TEXTAREA') {
        failures.push(`keydown target is not terminal textarea: ${def.key} (${String(sample.target)})`)
      }
    }
  }
  for (const key of result.meta.partialEchoes ?? []) failures.push(`partial echo line (unterminated) for ${key}`)

  // 桥接往返（装配点 A-11）：复跑模式必须做并记录；基线模式不做（记了照判）
  const bridge = result.bridge ?? null
  if (baseline !== undefined && baseline !== null && bridge === null) {
    failures.push('bridge round trip not recorded (required in compare mode)')
  }
  failures.push(...evaluateProbeBridge(bridge))

  return { verdict: failures.length === 0 ? 'pass' : 'fail', failures }
}

/**
 * 桥接往返的请求（纯数据；main.ts 只负责发）：向本机活动服务 POST 一条权限请求。
 * 世代取 1——新建任务后 noteSpawn 把世代推到 1（与 buildSettings 写进 settings 的 URL 同值）；
 * 任务 id 经 encodeURIComponent（同一写法）。
 */
export function buildProbeBridgeRequest(
  activityPort: number,
  taskId: string
): { url: string; init: { method: 'POST'; headers: Record<string, string>; body: string } } {
  return {
    url: `http://127.0.0.1:${activityPort}/hook/PermissionRequest?e=1&t=${encodeURIComponent(taskId)}`,
    init: {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls' } })
    }
  }
}

/**
 * 胶囊文本里的待答复条数（首个整数）：TabBar 胶囊是「数字 + 空格 + 标签」，SSH 视图 / 窄窗口下
 * 只剩数字。没有数字或没有元素为 null。编排的轮询也用它判「到了没有」。
 */
export function probeCapsuleCount(capsuleText: string | null): number | null {
  if (capsuleText === null) return null
  const match = /\d+/.exec(capsuleText)
  return match === null ? null : Number(match[0])
}

/**
 * 桥接往返的判定：POST 必须成功（HTTP 200），且胶囊显示恰 1 条待答复（本探针只挂起这一条）。
 * 返回失败信息（空 = 通过）。bridge 为 null = 没做，本函数不判——「是否必须做」由
 * evaluateProbeKeys 按模式判。
 */
export function evaluateProbeBridge(bridge: ProbeBridgeResult | null): string[] {
  if (bridge === null) return []
  const failures: string[] = []
  if (bridge.httpStatus === null) {
    failures.push('bridge: PermissionRequest POST was not completed (timeout / connection refused)')
  } else if (bridge.httpStatus !== 200) {
    failures.push(`bridge: PermissionRequest POST returned HTTP ${bridge.httpStatus} (expected 200)`)
  }
  if (bridge.capsuleText === null) {
    failures.push('bridge: attention capsule not found on page')
  } else {
    const count = probeCapsuleCount(bridge.capsuleText)
    if (count === null) {
      failures.push(`bridge: attention capsule shows no count, text ${json(bridge.capsuleText)}`)
    } else if (count !== 1) {
      failures.push(
        `bridge: attention capsule shows ${count} pending (expected 1), text ${json(bridge.capsuleText)}`
      )
    }
  }
  return failures
}

/**
 * 复跑模式的 appAction 期望表（v2.3.0 S7b）：白名单键拦截落地后各键应有的动作终态。运行期任务 id
 * 直接取 tasks[i].id（openTaskIds 的顺序 = 统一 tab 序列里任务 tab 的顺序）。
 *
 * 切 tab 的期望按 PROBE_KEYS 的按键顺序逐键推演——每条期望都是「前面各键都正确」之后的状态：
 * - Ctrl+Tab → 当前位置的下一个；Ctrl+Shift+Tab → 回到原任务（均与 store.cycleTab 同口径：
 *   推断不出当前位置时向后从 0 起；不足 2 个 tab 时 cycleTab 不动作，不写这两条）；
 * - Ctrl+1 / Ctrl+3 / Ctrl+9 → 对应序号的任务；任务数不足时 jumpToTab 不动作，停在上一步。
 * 每条期望只列关心的字段（evaluateProbeKeys 只比期望对象里出现的字段）。
 */
export function buildProbeExpectActions(
  taskIds: readonly string[],
  activeTaskId: string | null
): Readonly<Record<string, Partial<ProbeAppAction>>> {
  const expect: Record<string, Partial<ProbeAppAction>> = {}
  expect['Ctrl+K'] = { paletteOpen: true }
  expect['Ctrl+/'] = { sheetOpen: true }
  // 退路键默认停用（D-4）：不得把命令面板打开
  expect['Ctrl+Shift+P'] = { paletteOpen: false }

  const n = taskIds.length
  const start = activeTaskId === null ? -1 : taskIds.indexOf(activeTaskId)
  // 推得出的当前任务 id；推不出（null）时不为后面的键写期望
  let cursor: string | null = start >= 0 ? taskIds[start] ?? null : null
  if (n >= 2) {
    const next = start < 0 ? 0 : (start + 1) % n
    cursor = taskIds[next] ?? null
    expect['Ctrl+Tab'] = { activeTaskId: cursor }
    cursor = taskIds[(next - 1 + n) % n] ?? null
    expect['Ctrl+Shift+Tab'] = { activeTaskId: cursor }
  }
  const jumps: ReadonlyArray<readonly [string, number]> = [
    ['Ctrl+1', 0],
    ['Ctrl+3', 2],
    ['Ctrl+9', 8]
  ]
  for (const [key, index] of jumps) {
    if (index < n) cursor = taskIds[index] ?? null
    // 越界：jumpToTab 不动作，停在上一步
    if (cursor !== null) expect[key] = { activeTaskId: cursor }
  }
  return expect
}

// ── 对照值 notes / baseline 解析 ──────────────────────────────────────

/**
 * 实测值 vs xterm 源码推得的对照值——只报告不判定：相等的首条 ref-match 列全，不等的逐键 ref-diff
 * （写明对照值与实测值，便于「哪些键不同、实测是什么」一眼可见）。
 */
export function buildProbeReferenceNotes(result: Pick<ProbeKeysResult, 'keys'>): string[] {
  const byKey = new Map(result.keys.map((k) => [k.key, k]))
  const matched: string[] = []
  const notes: string[] = []
  for (const def of PROBE_KEYS) {
    const entry = byKey.get(def.key)
    if (entry === undefined) continue
    if (entry.ptyBytesHex === def.referenceHex) matched.push(def.key)
    else notes.push(`ref-diff: ${def.key} (xterm source says ${json(def.referenceHex)}, measured ${json(entry.ptyBytesHex)})`)
  }
  if (matched.length > 0) notes.unshift(`ref-match: ${matched.join(', ')}`)
  return notes
}

/** PROBE_READ_STATE_JS 的返回形状：appAction 的全部字段 + 观测锚 */
export type ProbePageState = ProbeAppAction & { activeTabTestId: string | null }

/**
 * 一键前后应用状态的变化字段（field=新值；含观测锚 activeTabTestId）——只进 notes，让读基线的人一眼
 * 看出哪些键触发了应用动作；是否合规的判定留给 expectActions。
 */
export function diffProbeAppAction(before: ProbePageState, after: ProbePageState): string[] {
  const out: string[] = []
  for (const field of Object.keys(after) as (keyof ProbePageState)[]) {
    if (json(after[field]) !== json(before[field])) out.push(`${field}=${json(after[field])}`)
  }
  return out
}

/** --compare 文件解析与形状校验（只保留比对要用的 keys[].key / ptyBytesHex） */
export function parseProbeKeysBaseline(text: string): { ok: true; baseline: ProbeKeysBaseline } | { ok: false; error: string } {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (err) {
    return { ok: false, error: `not JSON: ${err instanceof Error ? err.message : String(err)}` }
  }
  if (typeof parsed !== 'object' || parsed === null) return { ok: false, error: 'top-level value is not an object' }
  const keys = (parsed as { keys?: unknown }).keys
  if (!Array.isArray(keys) || keys.length === 0) return { ok: false, error: 'keys must be a non-empty array' }
  const out: { key: string; ptyBytesHex: string }[] = []
  for (const k of keys) {
    if (
      typeof k !== 'object' ||
      k === null ||
      typeof (k as { key?: unknown }).key !== 'string' ||
      typeof (k as { ptyBytesHex?: unknown }).ptyBytesHex !== 'string'
    ) {
      return { ok: false, error: `invalid keys[] entry: ${json(k)}` }
    }
    out.push({ key: (k as { key: string }).key, ptyBytesHex: (k as { ptyBytesHex: string }).ptyBytesHex })
  }
  return { ok: true, baseline: { keys: out } }
}

/**
 * 收口截图的前置校验（v2.3.0 收口评审 V-7）。截图会把占位项目的目录路径拍进画面，而这个
 * 目录跟着 userData 走——所以出图有两个前提，缺一即拒绝（返回理由；null = 放行）：
 * ① userData 必须是显式注入的隔离目录（CWB_USER_DATA）。不设的话探针跑在用户真实的数据
 *    目录上：截图里是真实项目，还会在那里留下 probe-keys-project 项目记录；
 * ② 目录路径不含用户目录段（Windows 的 `<盘>:\Users\<账号>\…`、Linux 的 `/home/<账号>/…`、
 *    macOS 的 `/Users/<账号>/…`）。系统临时目录默认就在那里，账号名会跟着进入库的图片
 *    （确认单 7.8）——出图时把 TEMP / TMP 指到不含用户目录的路径。
 */
export function probeShotsRefusal(
  shotsDir: string | undefined,
  userDataEnv: string | undefined,
  userDataPath: string
): string | null {
  if (shotsDir === undefined || shotsDir === '') return null
  if (userDataEnv === undefined || userDataEnv === '') {
    return 'CWB_PROBE_SHOTS is set but CWB_USER_DATA is not — screenshots must run in an isolated data directory (refusing to capture real projects)'
  }
  if (USER_PROFILE_SEGMENT.test(userDataPath)) {
    return 'CWB_PROBE_SHOTS: the data directory is inside a user profile directory, so the account name would end up in the screenshots — set TEMP / TMP to a directory outside the user profile (e.g. a dedicated directory at the drive root)'
  }
  return null
}

/** 用户目录段：`…/Users/<账号>/…`、`…/home/<账号>/…`（大小写不敏感；路径分隔符两种都认） */
const USER_PROFILE_SEGMENT = /[\\/](?:Users|home)[\\/][^\\/]+(?:[\\/]|$)/i

// ── 渲染进程观测脚本（webContents.executeJavaScript 的主世界 IIFE；ES5 写法对齐既有探针）────
//
// appAction 为什么走 DOM 投影：store（zustand）没有挂到 window 上，清单内没有直读缝。以下字段由渲染
// 条件逐值等价推出——
// - activeTaskId：TerminalPanel 只按 t.id === activeTaskId 落 .term-host-active，且 .terminal-hosts 的
//   子元素顺序 = TabBar 任务 tab 顺序（同源于 openTaskIds 过滤 tasks）→ 活跃 host 的序号即活跃任务 tab；
// - gitActive / reviewActive：GitPanel 的 mode = reviewActive ? 'worktree' : 'history'，二者互斥
//   （openReview / activateReview 落 gitActive=false，openGitPanel / activateGit 落 reviewActive=false）；
// - sshActive：SSH 虚拟 tab 的 aria-selected 即 sshActive（v2.1.6 每连接一个 tab）。
// - paletteOpen / sheetOpen：两个面板都经 portal 挂 document.body 且带固定 data-testid，直接按存在与否读（S7b）。

/** 终端挂载就绪度：.terminal-hosts 下的终端数 + 活跃终端的 xterm 文本域是否已挂上（返回 JSON 字符串） */
export const PROBE_READY_JS = `(function () {
  return JSON.stringify({
    hosts: document.querySelectorAll('.terminal-hosts > .term-host').length,
    activeTextarea: !!document.querySelector('.term-host-active textarea')
  })
})()`

/** 读 store 可观测状态的 DOM 投影 + 观测锚（返回 JSON 字符串） */
export const PROBE_READ_STATE_JS = `(function () {
  var q = function (s) { return document.querySelector(s) }
  var qa = function (s) { return Array.prototype.slice.call(document.querySelectorAll(s)) }
  var tabs = qa('[role="tab"][data-task-id]')
  var tabIds = tabs.map(function (t) { return t.getAttribute('data-task-id') })
  var selected = q('[role="tab"][aria-selected="true"]')
  var hosts = qa('.terminal-hosts > .term-host')
  var activeIdx = -1
  for (var i = 0; i < hosts.length; i++) {
    if (hosts[i].classList.contains('term-host-active')) { activeIdx = i; break }
  }
  var frame = q('[data-testid="git-frame"]')
  var reviewActive = !!(frame && frame.querySelector('[data-testid="git-mode-worktree"][aria-selected="true"]'))
  var ta = q('.term-host-active textarea')
  return JSON.stringify({
    gitActive: !!frame && !reviewActive,
    reviewActive: reviewActive,
    sshActive: !!q('[data-testid="ssh-tab"][aria-selected="true"]'),
    activeTaskId: activeIdx >= 0 && tabIds[activeIdx] !== undefined ? tabIds[activeIdx] : null,
    openTaskIds: tabIds,
    searchOpen: !!q('.terminal-hosts [role="search"]'),
    paletteOpen: !!q('[data-testid="command-palette"]'),
    sheetOpen: !!q('[data-testid="shortcut-sheet"]'),
    termFocused: !!(ta && document.activeElement === ta),
    activeTabTestId: selected && selected.hasAttribute('data-task-id') ? selected.getAttribute('data-task-id') : null
  })
})()`

/**
 * 挂一次性的窗口捕获 keydown 监听并清空上一条样本（幂等：重复调用只清空）。
 * 捕获阶段先于 xterm 的目标处理器拿到事件；defaultPrevented 在派发完成后（setTimeout 0）回读补记。
 */
export const PROBE_ARM_KEYDOWN_JS = `(function () {
  var g = window
  if (!g.__probeKeysArmed) {
    g.__probeKeysArmed = true
    window.addEventListener(
      'keydown',
      function (e) {
        var rec = {
          key: e.key,
          code: e.code,
          ctrlKey: e.ctrlKey,
          shiftKey: e.shiftKey,
          altKey: e.altKey,
          metaKey: e.metaKey,
          target: e.target && e.target.tagName ? String(e.target.tagName) : null,
          defaultPrevented: null
        }
        g.__probeKeysLastKey = rec
        window.setTimeout(function () { rec.defaultPrevented = e.defaultPrevented }, 0)
      },
      true
    )
  }
  g.__probeKeysLastKey = null
  return 'ARMED'
})()`

/** 读最近一条合成 keydown 样本（JSON 字符串；无事件为 'null'） */
export const PROBE_READ_KEYDOWN_JS = `(function () {
  return JSON.stringify(window.__probeKeysLastKey === undefined ? null : window.__probeKeysLastKey)
})()`

/** 把键盘焦点收回活跃终端的 xterm 文本域；返回 FOCUSED / FOCUS-FAILED / NO-TEXTAREA */
export const PROBE_FOCUS_TERMINAL_JS = `(function () {
  var ta = document.querySelector('.term-host-active textarea')
  if (!ta) return 'NO-TEXTAREA'
  ta.focus()
  return document.activeElement === ta ? 'FOCUSED' : 'FOCUS-FAILED'
})()`

/**
 * 每键之后的复位（v2.3.0 S7b）：关掉命令面板 / 快捷键一览 / 面板内搜索，返回关了哪些（JSON 字符串数组）。
 * 拦截落地后 Ctrl+K / Ctrl+/ 会打开浮层——不关，下一键会因「有浮层打开」规则不被拦截、字节漏进 PTY。
 * - 命令面板 / 快捷键一览走 Esc 栈（document 级监听，不依赖焦点在哪）：Esc 派发给 document；
 * - 面板内搜索不在 Esc 栈里（Esc 由搜索框自己的 onKeyDown 处理）：Esc 直接派发给搜索框。
 * 关闭是 React 状态更新、异步生效——调用方随后用 PROBE_READ_STATE_JS 确认，再把焦点收回终端。
 */
export const PROBE_RESET_OVERLAYS_JS = `(function () {
  var closed = []
  var esc = function (target) {
    target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
  }
  if (document.querySelector('[data-testid="command-palette"]')) { esc(document); closed.push('palette') }
  if (document.querySelector('[data-testid="shortcut-sheet"]')) { esc(document); closed.push('sheet') }
  var search = document.querySelector('.terminal-hosts [role="search"]')
  if (search) { esc(search.querySelector('input') || search); closed.push('search') }
  return JSON.stringify(closed)
})()`

/** 读 tab 栏「待处理」胶囊的文本（JSON 字符串；页面上没有这个元素为 'null'）——桥接往返的页面侧观测 */
export const PROBE_READ_CAPSULE_JS = `(function () {
  var el = document.querySelector('[data-testid="attention-capsule"]')
  return JSON.stringify(el ? String(el.textContent || '') : null)
})()`
