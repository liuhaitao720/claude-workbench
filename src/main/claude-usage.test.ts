// 第 2 步 W4：上下文占用尾读（确认单 4.2；main 侧纯函数单测）
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { MODEL_WINDOW_TOKENS, readUsageSnapshot, sessionFileFor } from './claude-usage'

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
