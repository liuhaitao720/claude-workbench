// 第 2 步 W4：上下文占用尾读（确认单 4.2；main 侧纯函数单测）
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { MODEL_WINDOW_TOKENS, readUsageSnapshot, readWrittenFiles, sessionFileFor } from './claude-usage'

describe('第 2 步 W4 上下文占用读取（确认单 4.2）', () => {
  it('sessionFileFor 编码：非字母数字一律 -（与 ~/.claude/projects 实际命名一致）', () => {
    expect(sessionFileFor('/mnt/src/x.y', 's1')).toContain('-mnt-src-x-y')
  })

  it('逆扫取最近一条 usage：三输入项求和 + model；坏行跳过', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cwb-usage-'))
    const f = join(dir, 's.jsonl')
    const lines = [
      JSON.stringify({
        message: { model: 'old', usage: { input_tokens: 1, cache_creation_input_tokens: 1, cache_read_input_tokens: 1 } }
      }),
      'not-json{{',
      JSON.stringify({
        message: { model: 'claude-sonnet', usage: { input_tokens: 6, cache_creation_input_tokens: 100, cache_read_input_tokens: 200 } }
      })
    ]
    writeFileSync(f, lines.join('\n') + '\n')
    expect(readUsageSnapshot(f)).toEqual({ tokens: 306, model: 'claude-sonnet' })
  })

  it('文件缺失 / 无 usage 行 → null（占用条显「—」）', () => {
    expect(readUsageSnapshot(join(tmpdir(), `nope-${Date.now()}.jsonl`))).toEqual({ tokens: null, model: null })
    const dir = mkdtempSync(join(tmpdir(), 'cwb-usage-'))
    const f = join(dir, 'empty.jsonl')
    writeFileSync(f, '{"no":"usage"}\n')
    expect(readUsageSnapshot(f)).toEqual({ tokens: null, model: null })
  })

  it('窗口常量 200k（4.4 内置表回退值）', () => {
    expect(MODEL_WINDOW_TOKENS).toBe(200_000)
  })
})

// 2026-12-01 所有者反馈：交付浮窗第二数据源=会话写入（写类工具 file_path）
describe('会话写入追踪（readWrittenFiles）', () => {
  const mk = (lines: string[]): string => {
    const dir = mkdtempSync(join(tmpdir(), 'cwb-writes-'))
    const f = join(dir, 's.jsonl')
    writeFileSync(f, lines.join('\n') + '\n')
    return f
  }
  const toolLine = (name: string, filePath: string): string =>
    JSON.stringify({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', name, input: { file_path: filePath } }] }
    })

  it('Write/Edit/MultiEdit/NotebookEdit 收集；Read 等非写类排除；最新在前、去重', () => {
    const f = mk([
      toolLine('Write', '/p/a.html'),
      toolLine('Read', '/p/skip.txt'),
      toolLine('Edit', '/p/a.html'), // 覆盖同文件：仅保留最新一条
      toolLine('NotebookEdit', '/p/n.ipynb'),
      toolLine('MultiEdit', '/p/b.ts')
    ])
    expect(readWrittenFiles(f)).toEqual(['/p/b.ts', '/p/n.ipynb', '/p/a.html'])
  })

  it('坏行/半行跳过；文件缺失 → 空', () => {
    const f = mk(['not-json{{', toolLine('Write', '/p/ok.md')])
    expect(readWrittenFiles(f)).toEqual(['/p/ok.md'])
    expect(readWrittenFiles(join(tmpdir(), `nope-${Date.now()}.jsonl`))).toEqual([])
  })
})
