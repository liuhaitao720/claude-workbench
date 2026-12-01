/**
 * 第 2 步 W4（确认单 4.2/4.3/4.4）：本机任务上下文占用读取。
 * 数据源 = claude 会话 jsonl 的最近一条 usage（input + cache_creation + cache_read ≈ 上下文占用）；
 * 尾读（最多 512KB）+ 逆扫，不整文件解析。远程任务不经此路（随第 3 步 cwb-server 发版，本期显示「—」）。
 */
import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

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

export function readUsageSnapshot(file: string): ClaudeUsageSnapshot {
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
    const line = lines[i] ?? ''
    if (line === '' || !line.includes('"usage"')) continue
    try {
      const o = JSON.parse(line) as {
        message?: {
          model?: string
          usage?: {
            input_tokens?: number
            cache_creation_input_tokens?: number
            cache_read_input_tokens?: number
          }
        }
      }
      const u = o.message?.usage
      if (u === undefined) continue
      const tokens =
        (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0)
      return { tokens, model: o.message?.model ?? null }
    } catch {
      // 半行/坏行跳过继续逆扫
      continue
    }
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
    if (line === '' || !line.includes('"model"')) continue
    try {
      const o = JSON.parse(line) as { message?: { model?: string } }
      const m = o.message?.model
      if (typeof m === 'string' && m !== '' && !out.includes(m)) out.push(m)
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
