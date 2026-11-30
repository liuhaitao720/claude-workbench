/// <reference types="node" />
import './test-setup'
// jsdom 不加载样式表（vitest 对 css 导入一律 no-op）：本文件的全部断言都是「node fs 读 CSS 源文本 → 解析 → 断言」，
// 不走 getComputedStyle（theme.test.tsx 同款说明）；不渲染组件。
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/**
 * v2.3.0 视觉与无障碍收口（确认单 6.3 字号下限 / 6.5 焦点可见 / 6.8 对比度；S8c）。
 *
 * - 焦点（6.5）：styles.css 有一条全局 :focus-visible 规则（排除终端宿主及其内部）；
 *   新样式文件里不再有压掉焦点环的 outline 写法。
 * - 字号（6.3）：新样式文件里每一条字号 ≥ 12px。纯装饰角标可以到 10–11px，但目前一处都没有——
 *   日后要加，先在「字号」一节里逐个点名并写明理由，不要放宽下面的断言。
 * - 对比度（6.8）：解析 :root 与 [data-theme='light'] 两套令牌，对新组件真实使用的「前景 / 背景」算 WCAG 对比度。
 *   清单只记「哪个文件的哪条规则的哪个属性」，令牌在断言时从 CSS 里读——清单与样式脱节即红。
 *   口径：正文 4.5:1 是底线（plan.md S8c）。禁用态是非活动控件，按 WCAG 1.4.3 的例外不设 4.5，只保 3:1。
 *   图标 / 焦点环 / 状态点属非文本：6.8 条目没有明示 3:1，这里按 3:1 守住；已知的缺口（都要动 :root 的
 *   全局令牌才能补，已报主控）在 DOT_GAPS 里逐个点名，并钉住「不再变差」。
 */

const here = dirname(fileURLToPath(import.meta.url))

// ── 解析：规则 / 声明 / 令牌 ──────────────────────────────────────────────

/** 被检文件清单（钉死）：短名 → 相对本文件的路径 */
const FILES = {
  base: 'styles.css',
  tabbar: 'styles/tabbar-shell.css',
  menu: 'styles/context-menu.css',
  shapes: 'styles/status-shapes.css',
  confirm: 'styles/confirm-dialog.css',
  palette: 'styles/command-palette.css',
  sheet: 'styles/shortcut-sheet.css',
  shell: 'styles/shell.css'
} as const
type FileKey = keyof typeof FILES
/** v2.3.0 新增的样式文件：字号与 outline 红线只对它们生效（styles.css 的存量按 6.4 本期不动） */
const NEW_FILES: readonly FileKey[] = ['tabbar', 'menu', 'shapes', 'confirm', 'palette', 'sheet', 'shell']

interface Rule {
  /** 整条选择器文本（已 trim） */
  selector: string
  /** 所在 at-rule 的前缀；顶层规则为空串 */
  at: string
  /** 声明块内容（不含花括号） */
  body: string
  /** 在剥掉注释的源文本里的起始下标——比较源码先后用 */
  index: number
}

/**
 * 按花括号配对切出每条规则；at-rule（@media / @container / @keyframes）块内的规则带前缀递归，
 * 这样容器查询里的 `.tab-proj { display: none }` 不会被当成顶层规则取到。
 */
function parseRules(css: string, at = '', baseIndex = 0): Rule[] {
  const out: Rule[] = []
  let i = 0
  while (i < css.length) {
    const open = css.indexOf('{', i)
    if (open < 0) break
    const selector = css.slice(i, open).trim()
    let depth = 1
    let j = open + 1
    for (; j < css.length && depth > 0; j++) {
      if (css[j] === '{') depth++
      else if (css[j] === '}') depth--
    }
    const body = css.slice(open + 1, j - 1)
    if (selector.startsWith('@')) out.push(...parseRules(body, `${at}${selector} => `, baseIndex + open + 1))
    else out.push({ selector, at, body, index: baseIndex + i })
    i = j
  }
  return out
}

const ruleCache = new Map<FileKey, Rule[]>()
/** 剥掉注释后解析（注释里引用的色值、阈值示例都不算规则本体） */
function rules(file: FileKey): Rule[] {
  let out = ruleCache.get(file)
  if (out === undefined) {
    out = parseRules(readFileSync(join(here, FILES[file]), 'utf8').replace(/\/\*[\s\S]*?\*\//g, ''))
    ruleCache.set(file, out)
  }
  return out
}

function declsOf(body: string): Map<string, string> {
  const map = new Map<string, string>()
  for (const d of body.split(';')) {
    const k = d.indexOf(':')
    if (k >= 0) map.set(d.slice(0, k).trim(), d.slice(k + 1).trim())
  }
  return map
}

/**
 * 某个选择器（作为选择器列表里精确的一项）命中的全部顶层规则，按源码顺序合并声明——后面的覆盖前面的。
 * 只看顶层规则：@media / @container 里的覆盖不参与「常态」取值。找不到返回 null。
 */
function declarations(file: FileKey, selector: string): Map<string, string> | null {
  const hits = rules(file).filter((r) => r.at === '' && (r.selector === selector || r.selector.split(',').some((s) => s.trim() === selector)))
  if (hits.length === 0) return null
  const map = new Map<string, string>()
  for (const r of hits) for (const [k, v] of declsOf(r.body)) map.set(k, v)
  return map
}

type Theme = 'dark' | 'light'
/** 两套令牌表：深色取 :root；浅色是 :root 叠加 [data-theme='light'] 的重定义 */
function tokens(theme: Theme): Map<string, string> {
  const dark = declarations('base', ':root')
  expect(dark, 'styles.css 里找不到 :root 令牌块').not.toBeNull()
  if (theme === 'dark') return dark!
  const light = declarations('base', "[data-theme='light']")
  expect(light, "styles.css 里找不到 [data-theme='light'] 令牌块").not.toBeNull()
  return new Map([...dark!, ...light!])
}

type Rgb = readonly [number, number, number]
const HEX = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i
/** 十六进制色 → RGB。三位写法（深色 --text-max 是 #fff）按位展开 */
function hexToRgb(hex: string): Rgb {
  const m = HEX.exec(hex)
  expect(m, `不是不透明十六进制色（rgba 令牌算不了对比度）：${hex}`).not.toBeNull()
  const h = m![1].length === 3 ? m![1].split('').map((c) => c + c).join('') : m![1]
  const n = parseInt(h, 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}

/** CSS 值 → RGB：只认「单个 var(--token)」或十六进制字面量；令牌按主题解析 */
function colorOf(value: string, theme: Theme): Rgb {
  const names = [...value.matchAll(/var\((--[\w-]+)\)/g)].map((m) => m[1])
  expect(names.length, `只认单个 var() 或十六进制字面量：${value}`).toBeLessThanOrEqual(1)
  if (names.length === 0) return hexToRgb(value)
  const raw = tokens(theme).get(names[0])
  expect(raw, `令牌 ${names[0]} 不在 ${theme} 的令牌表里`).toBeTruthy()
  return hexToRgb(raw!)
}

/** WCAG 2.x 相对亮度（<https://www.w3.org/TR/WCAG22/#dfn-relative-luminance>） */
function luminance([r, g, b]: Rgb): number {
  const channel = (c: number): number => {
    const s = c / 255
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
}
/** WCAG 对比度（<https://www.w3.org/TR/WCAG22/#dfn-contrast-ratio>）：1–21 */
function contrast(fg: Rgb, bg: Rgb): number {
  const a = luminance(fg)
  const b = luminance(bg)
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
}

/** 一处「前景 / 背景」的出处：文件、选择器、属性（缺省 color） */
type Ref = readonly [file: FileKey, selector: string, prop?: string]
/** 读取 Ref 指向的颜色；解析不到即红——不让清单引用一个不存在的规则 */
function resolve(ref: Ref, theme: Theme): Rgb {
  const [file, selector, prop = 'color'] = ref
  const decls = declarations(file, selector)
  expect(decls, `清单引用的选择器在 ${FILES[file]} 里找不到：${selector}`).not.toBeNull()
  const value = decls!.get(prop)
  expect(value, `${FILES[file]} 的 ${selector} 没有声明 ${prop}`).toBeTruthy()
  return colorOf(value!, theme)
}

// ── 焦点（6.5）──────────────────────────────────────────────────────────

/** 「把外框压掉」的声明：outline 简写 / width / style / color 四种写法都算 */
function suppressesOutline(prop: string, value: string): boolean {
  if (prop === 'outline-color') return /\btransparent\b/.test(value)
  if (prop === 'outline-style') return /^(none|0)$/i.test(value)
  if (prop === 'outline-width') return /^0(\.0+)?(px|pt|em|rem)?$/.test(value)
  if (prop !== 'outline') return false
  // 简写按空白拆开逐段看：`2px solid var(--accent)` 不算，`none` / `0` / `0px` 算
  return value.split(/\s+/).some((part) => /^(none|0(\.0+)?(px|pt|em|rem)?)$/.test(part))
}

interface Suppression {
  file: FileKey
  selector: string
  declaration: string
}
function outlineSuppressions(file: FileKey): Suppression[] {
  const out: Suppression[] = []
  for (const r of rules(file)) {
    for (const [prop, value] of declsOf(r.body)) {
      if (suppressesOutline(prop, value)) out.push({ file, selector: r.selector, declaration: `${prop}: ${value}` })
    }
  }
  return out
}

/** 以 :focus-visible 起头的顶层规则 = 全局焦点规则（既有 .seg-tab:focus-visible 这类带类名的不算） */
function globalFocusRule(): Rule | null {
  const hits = rules('base').filter((r) => r.at === '' && r.selector.startsWith(':focus-visible'))
  expect(hits.length, 'styles.css 里以 :focus-visible 起头的全局规则应当恰好一条').toBe(1)
  return hits[0] ?? null
}

/**
 * styles.css 里既有的「无条件 outline: none」（特异性 (0,1,0)，各有自己的焦点样式：边框变色或 .focused 内环）。
 * 全局规则必须排在它们前面——同特异性时后声明的获胜，否则这些控件会叠出双环。
 */
const EXISTING_SUPPRESSIONS: readonly string[] = ['.term-search-input', '.diff-files', '.diff-view']

describe('焦点可见（6.5）：一条全局 :focus-visible 规则，终端宿主排除', () => {
  it('styles.css 有全局规则：外框 ≥ 2px、颜色取令牌且两套主题都解析得出', () => {
    const rule = globalFocusRule()
    expect(rule, '没找到全局 :focus-visible 规则').not.toBeNull()
    const decls = declsOf(rule!.body)
    const outline = decls.get('outline')
    expect(outline, '全局规则要声明 outline 简写（粗细 / 线型 / 颜色）').toBeTruthy()
    const m = /^(\d+(?:\.\d+)?)px\s+[a-z-]+\s+var\((--[\w-]+)\)$/.exec(outline!)
    expect(m, `outline 写法认不出：${outline}`).not.toBeNull()
    expect(Number(m![1]), '外框粗细').toBeGreaterThanOrEqual(2)
    for (const theme of ['dark', 'light'] as const) {
      // 两套主题都解析得出颜色（令牌缺失会在这里抛出）；够不够看得见另见下面的「焦点环颜色对主表面」
      colorOf(`var(${m![2]})`, theme)
    }
    expect(decls.get('outline-offset'), '要显式声明 outline-offset').toBeTruthy()
  })

  it('排除两个终端宿主及其内部（xterm 自己表达焦点，不叠双环）；排除写在 :where() 里，规则特异性只有 (0,1,0)', () => {
    const rule = globalFocusRule()
    expect(rule, '没找到全局 :focus-visible 规则').not.toBeNull()
    const m = /^:focus-visible\s*:not\(\s*:where\(([^()]*)\)\s*\)$/.exec(rule!.selector)
    expect(m, `选择器应形如 :focus-visible:not(:where(…))，实际：${rule!.selector}`).not.toBeNull()
    const excluded = m![1].split(',').map((s) => s.trim())
    for (const s of ['.term-host', '.term-host *', '.ssh-term-host', '.ssh-term-host *']) {
      expect(excluded, `排除清单缺 ${s}`).toContain(s)
    }
  })

  it('全局规则排在既有的逐件 outline: none 之前（同特异性时后者仍胜出，既有控件的焦点样式不被压掉）', () => {
    const rule = globalFocusRule()
    expect(rule, '没找到全局 :focus-visible 规则').not.toBeNull()
    for (const selector of EXISTING_SUPPRESSIONS) {
      const target = rules('base').find((r) => r.at === '' && r.selector.split(',').some((s) => s.trim() === selector))
      expect(target, `既有的 outline 写法清单要跟着 styles.css 更新：找不到 ${selector}`).toBeTruthy()
      expect(
        [...declsOf(target!.body)].some(([p, v]) => suppressesOutline(p, v)),
        `${selector} 应当仍是「去掉外框」的写法（否则把它从清单里拿掉）`
      ).toBe(true)
      expect(rule!.index, `全局规则要写在 ${selector} 之前`).toBeLessThan(target!.index)
    }
  })

  it('新样式文件里没有压掉焦点环的 outline 写法（要有等价的 :focus-visible 样式才能加，并在本用例点名）', () => {
    const found = NEW_FILES.flatMap((f) => outlineSuppressions(f))
    expect(found, '新样式文件里出现 outline: none / 0').toEqual([])
  })

  it('贴着滚动容器边缘的可聚焦面：tab 与收件箱列表的焦点环内缩，四边都画得出来', () => {
    for (const [file, selector] of [
      ['tabbar', '.tabbar-tabs .tab:focus-visible'],
      ['tabbar', '.inbox-list:focus-visible']
    ] as const) {
      const decls = declarations(file, selector)
      expect(decls, `${FILES[file]} 里找不到 ${selector}`).not.toBeNull()
      const offset = Number(/^-(\d+(?:\.\d+)?)px$/.exec(decls!.get('outline-offset') ?? '')?.[1])
      expect(offset, `${selector} 的 outline-offset 应为负值（内缩）`).toBeGreaterThan(0)
      expect(offset, `${selector} 内缩不超过 4px`).toBeLessThanOrEqual(4)
    }
  })

  it('红线：没有任何规则针对终端宿主及其内部（.term-host / .ssh-term-host / .xterm）声明 outline', () => {
    const hits: string[] = []
    for (const file of Object.keys(FILES) as FileKey[]) {
      for (const r of rules(file)) {
        // 摘掉 :not(…) 分组再看：里面都是「不匹配」的排除项——全局规则正是在那里「不」匹配终端宿主，不算针对它
        if (!/\.term-host|\.ssh-term-host|\.xterm/.test(withoutNot(r.selector))) continue
        for (const prop of declsOf(r.body).keys()) {
          if (/^outline(-|$)/.test(prop)) hits.push(`${FILES[file]}: ${r.selector} { ${prop} }`)
        }
      }
    }
    expect(hits).toEqual([])
  })
})

/** 摘掉选择器里全部 :not(…) 分组（可嵌套，如 :not(:where(…))）——它们只做排除，不选中外框落在谁身上 */
function withoutNot(selector: string): string {
  let out = ''
  let depth = 0
  for (let i = 0; i < selector.length; i++) {
    if (depth === 0 && selector.startsWith(':not(', i)) {
      depth = 1
      i += 3 // 跳过 ":not"；下一轮的 i++ 越过 "("
      continue
    }
    const ch = selector[i]
    if (depth > 0) {
      if (ch === '(') depth++
      else if (ch === ')') depth--
    } else {
      out += ch
    }
  }
  return out
}

// ── 字号（6.3）──────────────────────────────────────────────────────────

const FONT_SIZE = /^(\d+(?:\.\d+)?)px$/

describe('字号（6.3）：新样式文件里每一条 ≥ 12px，零例外', () => {
  it('所有 font-size 都是 ≥ 12px 的 px 写法；没有 font 简写，也没有 rem / em / % 这类判不出数值的写法', () => {
    const bad: string[] = []
    let count = 0
    for (const file of NEW_FILES) {
      for (const r of rules(file)) {
        for (const [prop, value] of declsOf(r.body)) {
          if (prop === 'font') bad.push(`${FILES[file]}: ${r.selector} { font: ${value} }（简写里可能藏着小字号）`)
          if (!prop.startsWith('font-size')) continue
          count++
          const px = FONT_SIZE.exec(value)
          if (px === null) bad.push(`${FILES[file]}: ${r.selector} { font-size: ${value} }（不是 Npx）`)
          else if (Number(px[1]) < 12) bad.push(`${FILES[file]}: ${r.selector} { font-size: ${value} }`)
        }
      }
    }
    expect(count, '一条 font-size 都没扫到——解析器失效了').toBeGreaterThan(0)
    expect(bad).toEqual([])
  })

  it('新组件复用的既有文字类（styles.css）字号 ≥ 12px', () => {
    for (const selector of ['.ctx-menu-item', '.btn.small', '.dialog-hint', '.tab-close']) {
      const decls = declarations('base', selector)
      expect(decls, `styles.css 里找不到 ${selector}`).not.toBeNull()
      const px = FONT_SIZE.exec(decls!.get('font-size') ?? '')
      expect(px, `${selector} 的 font-size 应为 Npx`).not.toBeNull()
      expect(Number(px![1]), selector).toBeGreaterThanOrEqual(12)
    }
  })
})

// ── 对比度（6.8）────────────────────────────────────────────────────────

type Kind = 'text' | 'inactive' | 'icon' | 'decorative' | 'ring' | 'dot'
const FLOOR: Record<Kind, number> = { text: 4.5, inactive: 3, icon: 3, decorative: 3, ring: 3, dot: 3 }
interface Pair {
  where: string
  fg: Ref
  bg: Ref
  kind: Kind
  /** 浅色主题专属的前景出处（覆盖深色的取法） */
  fgLight?: Ref
}
const P = (kind: Kind, where: string, fg: Ref, bg: Ref, fgLight?: Ref): Pair => ({ where, fg, bg, kind, fgLight })
const col = (file: FileKey, selector: string): Ref => [file, selector, 'color']
const back = (file: FileKey, selector: string): Ref => [file, selector, 'background']

/** 各表面（背景出处）。S = styles.css 的既有类 */
const S: FileKey = 'base'
const TAB = col(S, '.tab') // .tab-close 的「×」没有自己的 color，继承 .tab
const PANEL = back(S, '.tabbar')
const TAB_ACTIVE = back(S, '.tab.active')
const CAP = back('tabbar', '.tab-cap')
const INBOX = back('tabbar', '.inbox')
const INBOX_SEL = back('tabbar', ".inbox-row[aria-selected='true']")
const PAL = back('palette', '.cpal-slot')
const PAL_SEL = back('palette', ".cpal-item[aria-selected='true']")
const SHEET = back('sheet', '.ssheet-slot')
const MENU = back(S, '.ctx-menu')
const MENU_HOVER = back(S, '.ctx-menu-item:hover')
const MENU_DANGER_HOVER = back(S, '.ctx-menu-item.danger:hover')
const DIALOG = back(S, '.dialog')
const TERM = back(S, '.terminal-panel')
const FALLBACK_SIDE = back('shell', '.app > .boundary-fallback')
const FALLBACK_MAIN = back('shell', '.main-workspace > .boundary-fallback')
const FALLBACK_FLOAT = back('shell', '.shell-overlays > .boundary-fallback')

/** 悬停行里的菜单提示：普通行底 --bg-sel、危险行底 --danger-bg，提示色都提一档 */
const MENU_HINT_HOVER = ".ctx-menu-item:not([aria-disabled='true']):hover .ctx-menu-hint"

/**
 * 新组件实际使用的「前景 / 背景」清单。每一行都对应 DOM 里真实的嵌套（前景所在的元素叠在背景所在的元素上），
 * 包括悬停 / 选中 / 待答复这些状态——不要只列好看的几对。
 */
const PAIRS: readonly Pair[] = [
  // 任务 tab（两级标题 / 待答复）
  P('text', 'TAB 项目名（非活动）', col('tabbar', '.tab-proj'), PANEL),
  // 第 2 步 W4：任务终端上下文条（text-2 对 panel，深浅 11.4 / 6.9）
  P('text', 'CTXBAR cwd / shell 名（终端面）', col(S, '.ctxbar .path'), back(S, '.ctxbar')),
  P('text', 'CTXBAR 占用文字（4.3 文字常驻）', col(S, '.occ-text'), back(S, '.ctxbar')),
  P('text', 'TAB 项目名（活动）', col('tabbar', '.tab-proj'), TAB_ACTIVE),
  P('text', 'TAB 项目名（待答复）', col('tabbar', '.tab-proj'), PANEL), // 2026-11-30 二轮：待答复不垫红底，底=栏底
  P('text', 'TAB 任务名（非活动）', col('tabbar', '.tab-task'), PANEL),
  P('text', 'TAB 任务名（活动）', col('tabbar', '.tab.task-tab.active .tab-task'), TAB_ACTIVE),
  P('text', 'TAB 任务名（待答复、非活动）', col('tabbar', '.tab-task'), PANEL),
  P('text', 'TAB 任务名（待答复、活动）', col('tabbar', '.tab.task-tab.active .tab-task'), TAB_ACTIVE),
  P('text', 'TAB「待答复」文字', col('tabbar', '.tab-await-label'), PANEL),
  P('text', 'TAB「待答复」文字（活动）', col('tabbar', '.tab.task-tab.active .tab-await-label'), TAB_ACTIVE),
  P('decorative', 'TAB 项目与任务名的分隔「›」（aria-hidden，纯装饰）', col('tabbar', '.tab-sep2'), PANEL),
  P('decorative', 'TAB 分隔「›」（活动）', col('tabbar', '.tab-sep2'), TAB_ACTIVE),
  P('decorative', 'TAB 分隔「›」（待答复）', col('tabbar', '.tab-sep2'), PANEL),
  P('icon', 'TAB 关闭「×」（图标型字形；非活动，继承 .tab）', TAB, PANEL),
  P('icon', 'TAB 关闭「×」（活动）', col(S, '.tab.active'), TAB_ACTIVE),
  P('icon', 'TAB 关闭「×」（待答复）', TAB, PANEL),
  // 胶囊区
  P('text', 'CAP 按钮（Git / 待处理）', col('tabbar', '.tab-cap-btn'), CAP),
  P('text', 'CAP 按钮悬停', col('tabbar', '.tab-cap-btn:hover'), back('tabbar', '.tab-cap-btn:hover')),
  P('inactive', 'CAP 按钮禁用', col('tabbar', ".tab-cap-btn[aria-disabled='true']"), CAP),
  P('text', 'CAP 待处理有计数', col('tabbar', '.tab-cap-attn.has-pending'), back('tabbar', '.tab-cap-attn.has-pending')),
  P('text', 'CAP 连接状态（已连接）', col('tabbar', '.tab-cap-conn'), CAP),
  P('text', 'CAP 连接状态（连接中 / 重连中）', col('tabbar', ".tab-cap-conn[data-state='connecting']"), back('tabbar', ".tab-cap-conn[data-state='connecting']")),
  P('text', 'CAP 连接状态（断连）', col('tabbar', ".tab-cap-conn[data-state='offline']"), back('tabbar', ".tab-cap-conn[data-state='offline']")),
  // 待处理收件箱
  P('text', 'INBOX 标题', col('tabbar', '.inbox-head'), INBOX),
  P('text', 'INBOX 计数', col('tabbar', '.inbox-count'), INBOX),
  P('text', 'INBOX 任务名', col('tabbar', '.inbox-name'), INBOX),
  P('text', 'INBOX 任务名（悬停 / 选中）', col('tabbar', '.inbox-name'), INBOX_SEL),
  P('text', 'INBOX 项目 / 种类', col('tabbar', '.inbox-kind'), INBOX),
  P('text', 'INBOX 项目 / 种类（悬停 / 选中）', col('tabbar', ".inbox-row[aria-selected='true'] .inbox-kind"), INBOX_SEL),
  P('text', 'INBOX「已等」', col('tabbar', '.inbox-wait'), INBOX),
  P('text', 'INBOX「已等」（悬停 / 选中）', col('tabbar', ".inbox-row[aria-selected='true'] .inbox-wait"), INBOX_SEL),
  P('text', 'INBOX 空态', col('tabbar', '.inbox-empty'), INBOX),
  P('text', 'INBOX 页脚', col('tabbar', '.inbox-foot'), INBOX),
  P('icon', 'INBOX 标题图标', col('tabbar', '.inbox-head svg'), INBOX),
  // 命令面板
  P('text', 'CPAL 输入文字', col('palette', '.cpal-q'), PAL),
  P('text', 'CPAL 占位文字', col('palette', '.cpal-q::placeholder'), PAL),
  P('icon', 'CPAL 搜索图标', col('palette', '.cpal-input'), PAL),
  P('text', 'CPAL 空结果标题', col('palette', '.cpal-empty-title'), PAL),
  P('text', 'CPAL 空结果提示', col('palette', '.cpal-empty-hint'), PAL),
  P('text', 'CPAL 分组标题', col('palette', '.cpal-group'), PAL),
  P('text', 'CPAL 条目主文案', col('palette', '.cpal-item'), PAL),
  P('text', 'CPAL 条目副文案 / 提示 / 图标', col('palette', '.cpal-path'), PAL),
  P('text', 'CPAL 条目主文案（当前项）', col('palette', ".cpal-item[aria-selected='true']"), PAL_SEL),
  P('text', 'CPAL 副文案 / 提示（当前项）', col('palette', ".cpal-item[aria-selected='true'] .cpal-path"), PAL_SEL),
  P('icon', 'CPAL 图标（当前项）', col('palette', ".cpal-item[aria-selected='true'] .cpal-icon"), PAL_SEL),
  P('inactive', 'CPAL 禁用条目', col('palette', ".cpal-item[aria-disabled='true']"), PAL),
  P('inactive', 'CPAL 禁用条目的副文案', col('palette', ".cpal-item[aria-disabled='true'] .cpal-path"), PAL),
  P('text', 'CPAL 页脚', col('palette', '.cpal-foot'), PAL),
  // 快捷键一览
  P('text', 'SHEET 标题', col('sheet', '.ssheet-title'), SHEET),
  P('icon', 'SHEET 标题图标', col('sheet', '.ssheet-head'), SHEET),
  P('text', 'SHEET 表头', col('sheet', '.ssheet-keys th'), SHEET),
  P('text', 'SHEET 单元格', col('sheet', '.ssheet-keys td'), SHEET),
  P('text', 'SHEET 键帽', col('sheet', '.ssheet-keys kbd'), back('sheet', '.ssheet-keys kbd')),
  P('text', 'SHEET 键帽之间的「+」（读屏会念 plus，是文本）', col('sheet', '.ssheet-plus'), SHEET),
  P('text', 'SHEET「终端内」标签', col('sheet', '.ssheet-tag'), SHEET),
  P('text', 'SHEET「生效」标签', col('sheet', ".ssheet-tag[data-tag='active']"), SHEET),
  P('text', 'SHEET「不劫持」标签', col('sheet', ".ssheet-tag[data-tag='pass']"), SHEET),
  // 右键菜单
  P('text', 'MENU 条目', col(S, '.ctx-menu-item'), MENU),
  P('text', 'MENU 条目悬停', col(S, '.ctx-menu-item:hover'), MENU_HOVER),
  P('text', 'MENU 危险项', col(S, '.ctx-menu-item.danger'), MENU),
  P('text', 'MENU 危险项悬停', col(S, '.ctx-menu-item.danger:hover'), MENU_DANGER_HOVER),
  P('text', 'MENU 提示（快捷键）', col('menu', '.ctx-menu-hint'), MENU),
  P('text', 'MENU 提示（悬停行里）', col('menu', MENU_HINT_HOVER), MENU_HOVER),
  P('text', 'MENU 提示（悬停的危险行里）', col('menu', MENU_HINT_HOVER), MENU_DANGER_HOVER),
  P('inactive', 'MENU 禁用条目', col('menu', ".ctx-menu-item[aria-disabled='true']"), MENU),
  // 二次确认对话框
  P('text', 'CONFIRM 标题（复用 .dialog-title）', col(S, '.dialog-title'), DIALOG),
  P('text', 'CONFIRM 正文', col('confirm', '.confirm-body'), DIALOG),
  // 按钮（既有类，新组件都在用：确认框 / 引导卡 / 降级面 / 提示）
  P('text', 'BTN .btn', col(S, '.btn'), back(S, '.btn')),
  P('text', 'BTN .btn 悬停', col(S, '.btn'), back(S, '.btn:hover')),
  P('text', 'BTN .btn.primary', col(S, '.btn'), back(S, '.btn.primary'), col(S, "[data-theme='light'] .btn.primary")),
  P('text', 'BTN .btn.danger', col(S, '.btn'), back(S, '.btn.danger'), col(S, "[data-theme='light'] .btn.danger")),
  // 错误边界降级面
  P('text', 'FALLBACK 标题行（侧栏槽）', col(S, '.boundary-fallback'), FALLBACK_SIDE),
  P('text', 'FALLBACK 标题行（主区槽）', col(S, '.boundary-fallback'), FALLBACK_MAIN),
  P('text', 'FALLBACK 标题行（浮层槽）', col(S, '.boundary-fallback'), FALLBACK_FLOAT),
  P('text', 'FALLBACK 标题行（命令面板 / 一览的槽）', col(S, '.boundary-fallback'), PAL),
  P('text', 'FALLBACK 错误信息（侧栏槽）', col(S, '.boundary-message'), FALLBACK_SIDE),
  P('text', 'FALLBACK 错误信息（主区槽）', col(S, '.boundary-message'), FALLBACK_MAIN),
  P('text', 'FALLBACK 错误信息（浮层槽）', col(S, '.boundary-message'), FALLBACK_FLOAT),
  P('text', 'FALLBACK 错误信息（面板 / 一览的槽）', col(S, '.boundary-message'), PAL),
  // 零项目引导卡（铺在终端面板的 --bg-input 之上）
  P('text', 'GUIDE 说明', col('shell', '.empty-guide-card'), TERM),
  P('text', 'GUIDE 标题', col('shell', '.empty-guide-title'), TERM),
  P('icon', 'GUIDE 图标', col('shell', '.empty-guide-icon'), TERM),
  // 右下角提示（ToastHost 里的既有提示）
  P('text', 'TOAST 文字', col(S, '.review-hint-toast'), back(S, '.review-hint-toast'))
]

/** 状态点：胶囊区的连接状态圆点 + 待答复圆面落在各个表面上（圆面自带底色，背景是它所在的那一行） */
const DOT_PAIRS: readonly Pair[] = [
  P('dot', 'CAP 圆点（默认）', back('tabbar', '.tab-cap-dot'), CAP),
  P('dot', 'CAP 圆点 已连接', back('tabbar', ".tab-cap-conn[data-state='connected'] .tab-cap-dot"), CAP),
  P('dot', 'CAP 圆点 连接中', back('tabbar', ".tab-cap-conn[data-state='connecting'] .tab-cap-dot"), back('tabbar', ".tab-cap-conn[data-state='connecting']")),
  P('dot', 'CAP 圆点 断连（空心环）', ['tabbar', ".tab-cap-conn[data-state='offline'] .tab-cap-dot", 'border'], back('tabbar', ".tab-cap-conn[data-state='offline']")),
  P('dot', 'DOT 待答复圆面 / 侧栏', back(S, ".status-dot[data-visual='awaiting']"), back(S, '.sidebar')),
  P('dot', 'DOT 待答复圆面 / 悬停行', back(S, ".status-dot[data-visual='awaiting']"), back(S, '.task-row:hover')),
  P('dot', 'DOT 待答复圆面 / 活动行', back(S, ".status-dot[data-visual='awaiting']"), back(S, '.task-row.active')),
  P('dot', 'DOT 待答复圆面 / 活动 tab', back(S, ".status-dot[data-visual='awaiting']"), TAB_ACTIVE),
  P('dot', 'DOT 待答复圆面 / 待答复 tab', back(S, ".status-dot[data-visual='awaiting']"), PANEL),
  P('dot', 'DOT 待答复圆面 / 浮层', back(S, ".status-dot[data-visual='awaiting']"), INBOX),
  P('dot', 'DOT 待答复圆面 / 选中行', back(S, ".status-dot[data-visual='awaiting']"), INBOX_SEL),
  // 感叹号是区分待答复形状的图形（圆面是它直接的底）
  P('icon', 'DOT 待答复感叹号 / 圆面', col('shapes', '.status-dot-mark'), back(S, ".status-dot[data-visual='awaiting']"))
]

/**
 * 已知的非文本缺口（不足 3:1）：都是 :root 的全局令牌取值所限，改不了新形状自己——已报主控裁决。
 * floor 是现在的实测值（向下取一位小数）：只许变好，不许再变差；哪天补上了（≥ 3），把它从这里删掉。
 */
const DOT_GAPS: readonly { where: string; theme: Theme; floor: number; why: string }[] = [
  { where: 'CAP 圆点 已连接', theme: 'light', floor: 2.9, why: '浅色 --ok-dot 对 --bg-app' },
  { where: 'CAP 圆点 连接中', theme: 'light', floor: 2.8, why: '浅色 --dot-busy 对 --warn-bg' },
  { where: 'CAP 圆点 断连（空心环）', theme: 'dark', floor: 2.6, why: '深色 --dot-gray 对 --bg-sel' },
  { where: 'CAP 圆点 断连（空心环）', theme: 'light', floor: 2.5, why: '浅色 --dot-gray 对 --bg-sel' },
  { where: 'DOT 待答复圆面 / 悬停行', theme: 'light', floor: 2.9, why: '浅色 --dot-await 对 --bg-hover（S6a 报备项）' },
  { where: 'DOT 待答复圆面 / 活动行', theme: 'light', floor: 2.9, why: '浅色 --dot-await 对 --bg-active-row（S6a 报备项）' },
  { where: 'DOT 待答复圆面 / 选中行', theme: 'light', floor: 2.8, why: '浅色 --dot-await 对 --bg-sel' },
  { where: 'DOT 待答复圆面 / 活动 tab', theme: 'light', floor: 2.8, why: '浅色 --dot-await 对 --bg-sel（2026-11-30 活动底 --bg-app→--bg-sel，与选中行同组合；待答复另有红条/文字/形内白感叹号三个冗余通道）' }
]

describe('对比度（6.8）：解析两套令牌，按真实的前景 / 背景出处实测', () => {
  it('量具自检：黑白 21:1；#767676 对白底 4.54:1（AA 临界灰）；三位十六进制按位展开', () => {
    expect(contrast([0, 0, 0], [255, 255, 255])).toBeCloseTo(21, 1)
    expect(contrast(hexToRgb('#767676'), hexToRgb('#ffffff'))).toBeCloseTo(4.54, 2)
    expect(hexToRgb('#fff')).toEqual([255, 255, 255])
  })

  it(`正文 ${PAIRS.filter((p) => p.kind === 'text').length} 对：深浅两套都 ≥ 4.5:1`, () => {
    const bad = checkPairs(PAIRS.filter((p) => p.kind === 'text'))
    expect(bad).toEqual([])
  })

  it('一览的三个「终端聚焦时」标签不垫自己的底色：同色系的字与底在浅色下到不了 4.5（实测 4.41 / 4.37），底色取面板', () => {
    for (const selector of ['.ssheet-tag', ".ssheet-tag[data-tag='active']", ".ssheet-tag[data-tag='pass']"]) {
      const decls = declarations('sheet', selector)
      expect(decls, `shortcut-sheet.css 里找不到 ${selector}`).not.toBeNull()
      expect([...decls!.keys()].filter((p) => /^background/.test(p)), `${selector} 不应声明 background`).toEqual([])
    }
  })

  it('非文本：禁用态 / 图标 / 装饰 ≥ 3:1', () => {
    const bad = checkPairs(PAIRS.filter((p) => p.kind === 'inactive' || p.kind === 'icon' || p.kind === 'decorative'))
    expect(bad).toEqual([])
  })

  it('焦点环颜色对主表面 ≥ 3:1（深浅都可辨）', () => {
    const rule = globalFocusRule()
    expect(rule, '没找到全局 :focus-visible 规则').not.toBeNull()
    const ring: Ref = ['base', rule!.selector, 'outline']
    const surfaces: [string, Ref][] = [
      ['--bg-panel（侧栏 / tab 栏）', back(S, '.sidebar')],
      ['--bg-app（胶囊区）', CAP],
      ['--bg-dialog（对话框 / 浮层）', DIALOG],
      ['--bg-input（主区）', TERM]
    ]
    const bad: string[] = []
    for (const theme of ['dark', 'light'] as const) {
      for (const [name, surface] of surfaces) {
        const ratio = contrast(resolve(ring, theme), resolve(surface, theme))
        if (ratio < FLOOR.ring) bad.push(`${theme} | 焦点环对 ${name} = ${ratio.toFixed(2)}（要 ≥ ${FLOOR.ring}）`)
      }
    }
    expect(bad).toEqual([])
  })

  it(`状态点：≥ 3:1；已知的 ${DOT_GAPS.length} 处缺口逐个点名，钉住不再变差`, () => {
    collected.length = 0
    const bad: string[] = []
    for (const pair of DOT_PAIRS) {
      for (const theme of ['dark', 'light'] as const) {
        const ratio = measure(pair, theme)
        if (ratio === null) continue
        const gap = DOT_GAPS.find((g) => g.where === pair.where && g.theme === theme)
        if (gap === undefined) {
          if (ratio < FLOOR.dot) bad.push(`${theme} | ${pair.where} = ${ratio.toFixed(2)}（要 ≥ ${FLOOR.dot}；要登记缺口就加进 DOT_GAPS）`)
        } else {
          if (ratio < gap.floor) bad.push(`${theme} | ${pair.where} = ${ratio.toFixed(2)}，比登记时的 ${gap.floor} 更差了`)
          if (ratio >= FLOOR.dot) bad.push(`${theme} | ${pair.where} = ${ratio.toFixed(2)} 已 ≥ ${FLOOR.dot}：把它从 DOT_GAPS 删掉`)
        }
      }
    }
    for (const gap of DOT_GAPS) {
      if (!DOT_PAIRS.some((p) => p.where === gap.where)) bad.push(`DOT_GAPS 里的「${gap.where}」在状态点清单里对不上`)
    }
    expect([...bad, ...collected]).toEqual([])
  })
})

/** 逐对实测；不达标的收集成一行一条，一次看全（出处解析不了也算一行，不让它盖住后面的结果） */
function checkPairs(pairs: readonly Pair[]): string[] {
  collected.length = 0
  const bad: string[] = []
  for (const pair of pairs) {
    for (const theme of ['dark', 'light'] as const) {
      const ratio = measure(pair, theme)
      if (ratio === null) continue
      if (ratio < FLOOR[pair.kind]) {
        bad.push(`${theme} | ${pair.where} = ${ratio.toFixed(2)}（要 ≥ ${FLOOR[pair.kind]}）`)
      }
    }
  }
  return [...bad, ...collected]
}

/** measure() 收集到的出处解析失败；调用方用它之前先清空、用完并入自己的失败清单 */
const collected: string[] = []

/** 一对在某个主题下的对比度；出处解析不了时把断言给出的原因收集起来，返回 null */
function measure(pair: Pair, theme: Theme): number | null {
  try {
    return contrast(resolve(pair.fgLight ?? pair.fg, theme), resolve(pair.bg, theme))
  } catch (err) {
    collected.push(`${theme} | ${pair.where} | 出处解析不了：${(err as Error).message}`)
    return null
  }
}

// ── 上游交接：错误边界降级面的基础样式 / .empty-hint ─────────────────────

describe('错误边界降级面（5.4）：styles.css 给 .boundary-fallback 基础外观', () => {
  it('.boundary-fallback / .boundary-text / .boundary-message 都有规则；颜色只取令牌，错误信息字号 ≥ 12px', () => {
    const fallback = declarations('base', '.boundary-fallback')
    expect(fallback, 'styles.css 里找不到 .boundary-fallback').not.toBeNull()
    expect(fallback!.get('color')).toMatch(/^var\(--[\w-]+\)$/)
    expect(fallback!.get('background')).toMatch(/^var\(--[\w-]+\)$/)
    expect(declarations('base', '.boundary-text'), 'styles.css 里找不到 .boundary-text').not.toBeNull()
    const message = declarations('base', '.boundary-message')
    expect(message, 'styles.css 里找不到 .boundary-message').not.toBeNull()
    expect(message!.get('color')).toMatch(/^var\(--[\w-]+\)$/)
    const px = FONT_SIZE.exec(message!.get('font-size') ?? '')
    expect(px, '.boundary-message 的 font-size 应为 Npx').not.toBeNull()
    expect(Number(px![1])).toBeGreaterThanOrEqual(12)
  })

  it('浮层槽位规则同时覆盖 .shell-overlays 下与直接落在 body 下的降级面（收件箱把边界作为 portal 根挂在 body 下）', () => {
    const hit = rules('shell').find(
      (r) => r.at === '' && r.selector.split(',').map((s) => s.trim()).includes('body > .boundary-fallback')
    )
    expect(hit, 'shell.css 里没有覆盖 body > .boundary-fallback 的规则').toBeTruthy()
    expect(hit!.selector.split(',').map((s) => s.trim())).toContain('.shell-overlays > .boundary-fallback')
    expect(declsOf(hit!.body).get('position')).toBe('fixed')
  })

  it('流内的两个槽位（侧栏 / 主区）去掉基础样式的圆角——贴边的整块面不能缺角', () => {
    expect(declarations('shell', '.app > .boundary-fallback')?.get('border-radius')).toBe('0')
    expect(declarations('shell', '.main-workspace > .boundary-fallback')?.get('border-radius')).toBe('0')
  })
})

describe('上游交接：.empty-hint 已无人使用，规则删除', () => {
  /** 整类名匹配（不带 g——带 g 的正则用 .test() 会记 lastIndex，隔一次才匹配）：不误伤 .cpal-empty-hint / .ssh-view-empty-hint */
  const EMPTY_HINT = /(^|[^\w-])\.empty-hint(?![\w-])/
  const CLASS = /(^|[^\w-])empty-hint(?![\w-])/

  it('被检样式文件里没有 .empty-hint 规则', () => {
    const hits: string[] = []
    for (const file of Object.keys(FILES) as FileKey[]) {
      for (const r of rules(file)) {
        if (EMPTY_HINT.test(`${r.selector} `)) hits.push(`${FILES[file]}: ${r.selector}`)
      }
    }
    expect(hits).toEqual([])
  })

  it('渲染层源码（非测试的 .tsx）里没有元素再用这个类名', () => {
    const hits: string[] = []
    for (const file of rendererSources(here)) {
      // 先剥块注释：TerminalPanel.tsx 有一句历史注释提到它，不是引用
      const src = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
      if (CLASS.test(src)) hits.push(file)
    }
    expect(hits).toEqual([])
  })
})

/** 递归列出渲染层的 .tsx 源文件（不含测试） */
function rendererSources(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) out.push(...rendererSources(full))
    else if (name.endsWith('.tsx') && !name.endsWith('.test.tsx')) out.push(full)
  }
  return out
}
