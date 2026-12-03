/**
 * 第 2 步 W4（确认单 4.2/4.3/4.4）：本机任务上下文占用读取。
 * 数据源 = claude 会话 jsonl 的最近一条 usage（input + cache_creation + cache_read ≈ 上下文占用）；
 * 尾读（最多 512KB）+ 逆扫，不整文件解析。远程任务不经此路（随第 3 步 cwb-server 发版，本期显示「—」）。
 */
import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import type { AgentUsageSnapshot } from '../shared/types'
import { usageSampleKey } from '../shared/usage-sample-key'

/** claude 会话目录编码：非字母数字一律 '-'（与 ~/.claude/projects 实际命名一致） */
export function sessionFileFor(cwd: string, sessionId: string): string {
  const enc = cwd.replace(/[^a-zA-Z0-9]/g, '-')
  return join(homedir(), '.claude', 'projects', enc, `${sessionId}.jsonl`)
}

export interface ClaudeUsageSnapshot {
  /** 最近一轮上下文占用 token 数（三输入项之和）；无数据 null */
  tokens: number | null
  /** 最近一轮所用模型名；无数据 null */
  model: string | null
}

const TAIL_BYTES = 512 * 1024

/**
 * 单行 jsonl → 用量快照（纯函数；与 readUsageSnapshot 旧逐行逻辑等价）。
 * 抽出供 AgentAdapter.parseUsageLine 委托——claude 适配器不复制解析口径。
 */
export function parseClaudeUsageLine(line: string): AgentUsageSnapshot | null {
  if (line === '' || !line.includes('"usage"')) return null
  try {
    const o = JSON.parse(line) as {
      requestRef?: string
      uuid?: string
      message?: {
        id?: string
        model?: string
        usage?: {
          input_tokens?: number
          cache_creation_input_tokens?: number
          cache_read_input_tokens?: number
        }
      }
    }
    const u = o.message?.usage
    if (u === undefined) return null
    const tokens =
      (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0)
    // 同一 message.id 会按 apiBlockIndex 写多条 usage 完全相同的行——按 msgId 去重
    return {
      tokens,
      model: o.message?.model ?? null,
      sampleKey: usageSampleKey(line, o.message?.id, o.requestRef, o.uuid)
    }
  } catch {
    // 半行/坏行跳过继续逆扫
    return null
  }
}

export function readUsageSnapshot(
  file: string,
  parseLine: (line: string) => AgentUsageSnapshot | null = parseClaudeUsageLine
): AgentUsageSnapshot {
  if (!existsSync(file)) return { tokens: null, model: null }
  const size = statSync(file).size
  if (size <= 0) return { tokens: null, model: null }
  const len = Math.min(size, TAIL_BYTES)
  const buf = Buffer.alloc(len)
  const fd = openSync(file, 'r')
  try {
    readSync(fd, buf, 0, len, size - len)
  } finally {
    closeSync(fd)
  }
  const lines = buf.toString('utf8').split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const snap = parseLine(lines[i] ?? '')
    if (snap !== null) return snap
  }
  return { tokens: null, model: null }
}

/** 4.4 内置模型窗口表：现行全系 200k；自由输入模型同按此回退 */
export const MODEL_WINDOW_TOKENS = 200_000

/**
 * 会话历史观测到的模型名（2026-12-01 所有者指令：下拉列「探测到的全部模型」的来源之一）：
 * 尾读逆扫收集 message.model 去重（保最近序），上限 20 个。
 */
export function readObservedModels(file: string): string[] {
  if (!existsSync(file)) return []
  const size = statSync(file).size
  if (size <= 0) return []
  const len = Math.min(size, TAIL_BYTES)
  const buf = Buffer.alloc(len)
  const fd = openSync(file, 'r')
  try {
    readSync(fd, buf, 0, len, size - len)
  } finally {
    closeSync(fd)
  }
  const out: string[] = []
  const lines = buf.toString('utf8').split('\n')
  for (let i = lines.length - 1; i >= 0 && out.length < 20; i--) {
    const line = lines[i] ?? ''
    if (line === '' || (!line.includes('"model"') && !line.includes('"requestModelId"'))) continue
    try {
      const o = JSON.parse(line) as {
        message?: { model?: string }
        providerData?: { model?: string; requestModelId?: string }
      }
      // CodeBuddy 实测：模型在 providerData.model / requestModelId，message.model 无此字段；
      // claude 仍走 message.model（无 providerData），逐字节不变。
      const m = o.message?.model ?? o.providerData?.model ?? o.providerData?.requestModelId
      if (typeof m === 'string' && m !== '' && !out.includes(m)) out.push(m)
    } catch {
      continue
    }
  }
  return out
}

/** 写类工具（文件落盘/覆盖）——会话写入追踪口径（交付浮窗第二数据源） */
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])

/**
 * 2026-12-01 所有者反馈：本次会话写入的文件路径（最新在前、去重、≤30）。
 * 数据源=jsonl 内 assistant 消息 content 中的 tool_use（name ∈ 写类工具）的 input.file_path；
 * CodeBuddy 实测为顶层 type=function_call + name + arguments(JSON 字符串) 的 file_path。
 * 清单（.cwb/deliverables.json）是人工约定；代理只输出文件而未维护清单时以本函数兜底展示。
 * 同样尾读 512KB + 逆扫——运行中任务最近写入必然在尾部；半行/坏行跳过。
 */
/** 2026-12-03：会话写入记录（路径 + jsonl 里的时间戳，用于浮窗「清空后写入的才显示」） */
export interface WrittenFile {
  path: string
  at: number
}

export function readWrittenFilesWithTime(file: string): WrittenFile[] {
  if (!existsSync(file)) return []
  const size = statSync(file).size
  if (size <= 0) return []
  const len = Math.min(size, TAIL_BYTES)
  const buf = Buffer.alloc(len)
  const fd = openSync(file, 'r')
  try {
    readSync(fd, buf, 0, len, size - len)
  } finally {
    closeSync(fd)
  }
  const out: WrittenFile[] = []
  const seen = new Set<string>()
  const lines = buf.toString('utf8').split('\n')
  const add = (p: unknown, ts: unknown): void => {
    if (typeof p !== 'string' || p === '' || seen.has(p)) return
    seen.add(p)
    // Claude 用 ISO 字符串；CodeBuddy 用毫秒整数（2026-12-03 实测）
    const parsed = typeof ts === 'number' ? ts : typeof ts === 'string' ? Date.parse(ts) : NaN
    out.push({ path: p, at: Number.isFinite(parsed) ? parsed : 0 })
  }
  for (let i = lines.length - 1; i >= 0 && out.length < 30; i--) {
    const line = lines[i] ?? ''
    // CodeBuddy 的 arguments 是转义 JSON（文本里是 \"file_path\"），故只匹配字段名本身
    if (line === '' || !line.includes('file_path')) continue
    try {
      const o = JSON.parse(line) as {
        type?: string
        name?: string
        timestamp?: unknown
        arguments?: string
        message?: { content?: Array<{ type?: string; name?: string; input?: { file_path?: unknown } }> }
      }
      for (const c of o.message?.content ?? []) {
        if (c?.type !== 'tool_use' || typeof c.name !== 'string' || !WRITE_TOOLS.has(c.name)) continue
        add(c.input?.file_path, o.timestamp)
      }
      // CodeBuddy：{"type":"function_call","name":"Edit","arguments":"{\"file_path\": ...}"}
      if (
        o.type === 'function_call' &&
        typeof o.name === 'string' &&
        WRITE_TOOLS.has(o.name) &&
        typeof o.arguments === 'string'
      ) {
        const a = JSON.parse(o.arguments) as { file_path?: unknown }
        add(a.file_path, o.timestamp)
      }
    } catch {
      continue
    }
  }
  return out
}

export function readWrittenFiles(file: string): string[] {
  return readWrittenFilesWithTime(file).map((w) => w.path)
}

/**
 * T1 交接材料：尾读会话 jsonl，取最近 N 条用户消息纯文本（最新在前）。
 * 用于 handoff.md 的「近期诉求」段——让续接任务无需扫描整个 jsonl 也能接上上下文。
 */
export function readRecentUserTexts(file: string, max = 12): string[] {
  if (!existsSync(file)) return []
  const size = statSync(file).size
  if (size <= 0) return []
  const len = Math.min(size, TAIL_BYTES)
  const buf = Buffer.alloc(len)
  const fd = openSync(file, 'r')
  try {
    readSync(fd, buf, 0, len, size - len)
  } finally {
    closeSync(fd)
  }
  const out: string[] = []
  const lines = buf.toString('utf8').split('\n')
  for (let i = lines.length - 1; i >= 0 && out.length < max; i--) {
    const line = lines[i] ?? ''
    if (line === '' || !line.includes('"user"')) continue
    try {
      const o = JSON.parse(line) as {
        type?: string
        message?: { content?: unknown }
      }
      if (o.type !== 'user') continue
      const c = o.message?.content
      const text =
        typeof c === 'string'
          ? c
          : Array.isArray(c)
            ? c
                .map((x) => (typeof x === 'object' && x !== null && 'text' in x ? String((x as { text: unknown }).text) : ''))
                .filter((s) => s !== '')
                .join(' ')
            : ''
      if (text !== '' && !out.includes(text)) out.push(text.slice(0, 2000))
    } catch {
      continue
    }
  }
  return out
}

/** 4.4 内置候选（/model 别名）；自由输入兜底在 UI 层 */
export const MODEL_ALIASES: ReadonlyArray<{ id: string; labelKey: 'opus' | 'sonnet' | 'haiku' | 'fable' }> = [
  { id: 'opus', labelKey: 'opus' },
  { id: 'sonnet', labelKey: 'sonnet' },
  { id: 'haiku', labelKey: 'haiku' },
  { id: 'fable', labelKey: 'fable' }
]
