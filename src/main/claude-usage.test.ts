// 第 2 步 W4：上下文占用尾读（确认单 4.2；main 侧纯函数单测）
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  MODEL_WINDOW_TOKENS,
  readObservedModels,
  readUsageSnapshot,
  readWrittenFiles,
  readWrittenFilesWithTime,
  sessionFileFor
} from './claude-usage'

describe('第 2 步 W4 上下文占用读取（确认单 4.2）', () => {
  it('sessionFileFor 编码：非字母数字一律 -（与 ~/.claude/projects 实际命名一致）', () => {
    expect(sessionFileFor('/mnt/src/x.y', 's1')).toContain('-mnt-src-x-y')
  })

  it('逆扫取最近一条 usage：三输入项求和 + model；坏行跳过', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cwb-usage-'))
    const f = join(dir, 's.jsonl')
    const lines = [
      JSON.stringify({
        message: { id: 'msg-old', model: 'old', usage: { input_tokens: 1, cache_creation_input_tokens: 1, cache_read_input_tokens: 1 } }
      }),
      'not-json{{',
      JSON.stringify({
        message: { id: 'msg-2', model: 'claude-sonnet', usage: { input_tokens: 6, cache_creation_input_tokens: 100, cache_read_input_tokens: 200 } }
      })
    ]
    writeFileSync(f, lines.join('\n') + '\n')
    expect(readUsageSnapshot(f)).toEqual({ tokens: 306, model: 'claude-sonnet', sampleKey: 'msg-2' })
  })

  // 2026-12-02：同一请求按 apiBlockIndex 写多条 usage 相同的行——按 message.id 去重
  it('请求级采样键：同一 message.id 的不同行得到相同 sampleKey', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cwb-key-'))
    const f = join(dir, 's.jsonl')
    const line = (uuid: string, apiBlockIndex: number): string =>
      JSON.stringify({
        message: { id: 'msg-shared', usage: { input_tokens: 10, output_tokens: 1 } },
        uuid,
        apiBlockIndex,
        requestRef: 'req-1'
      })
    writeFileSync(f, [line('uuid-a', 0), line('uuid-b', 1)].join('\n') + '\n')
    expect(readUsageSnapshot(f)).toEqual({ tokens: 10, model: null, sampleKey: 'msg-shared' })
  })

  it('文件缺失 / 无 usage 行 → null（占用条显「—」）', () => {
    expect(readUsageSnapshot(join(tmpdir(), `nope-${Date.now()}.jsonl`))).toEqual({ tokens: null, model: null })
    const dir = mkdtempSync(join(tmpdir(), 'cwb-usage-'))
    const f = join(dir, 'empty.jsonl')
    writeFileSync(f, '{"no":"usage"}\n')
    expect(readUsageSnapshot(f)).toEqual({ tokens: null, model: null })
  })

  it('解析器可注入（P0 AgentAdapter 缝）：自定义解析替代默认口径', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cwb-usage-'))
    const f = join(dir, 's.jsonl')
    writeFileSync(f, JSON.stringify({ message: { model: 'x', usage: { input_tokens: 5 } } }) + '\n')
    expect(readUsageSnapshot(f, () => ({ tokens: 42, model: 'custom' }))).toEqual({
      tokens: 42,
      model: 'custom'
    })
  })

  it('窗口常量 200k（4.4 内置表回退值）', () => {
    expect(MODEL_WINDOW_TOKENS).toBe(200_000)
  })

  it('观测模型：claude 走 message.model；CodeBuddy 走 providerData.model/requestModelId', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cwb-models-'))
    const f = join(dir, 's.jsonl')
    writeFileSync(
      f,
      [
        JSON.stringify({ message: { model: 'claude-sonnet' } }),
        JSON.stringify({ type: 'function_call', providerData: { model: 'hy4flash' } }),
        JSON.stringify({ type: 'message', providerData: { requestModelId: 'glm-5.3' } })
      ].join('\n') + '\n'
    )
    expect(readObservedModels(f)).toEqual(['glm-5.3', 'hy4flash', 'claude-sonnet'])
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

  it('CodeBuddy：顶层 function_call.arguments.file_path（含转义 JSON）纳入会话写入', () => {
    const codebuddyLine = (name: string, filePath: string): string =>
      JSON.stringify({ type: 'function_call', name, arguments: JSON.stringify({ file_path: filePath }) })
    const f = mk([
      codebuddyLine('Write', '/p/cb.html'),
      codebuddyLine('Bash', '/p/skip.txt'),
      codebuddyLine('Edit', '/p/cb.html'),
      toolLine('Edit', '/p/claude.ts')
    ])
    expect(readWrittenFiles(f)).toEqual(['/p/claude.ts', '/p/cb.html'])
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

  it('会话写入带时间戳（供浮窗清空后判定「清空之后重新写出」）', () => {
    const f = mk([
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-12-03T05:00:00.000Z',
        message: { content: [{ type: 'tool_use', name: 'Write', input: { file_path: '/p/a.zip' } }] }
      }),
      JSON.stringify({
        type: 'function_call',
        name: 'Edit',
        timestamp: '2026-12-03T06:00:00.000Z',
        arguments: JSON.stringify({ file_path: '/p/b.md' })
      })
    ])
    expect(readWrittenFilesWithTime(f)).toEqual([
      { path: '/p/b.md', at: Date.parse('2026-12-03T06:00:00.000Z') },
      { path: '/p/a.zip', at: Date.parse('2026-12-03T05:00:00.000Z') }
    ])
  })

  it('坏行/半行跳过；文件缺失 → 空', () => {
    const f = mk(['not-json{{', toolLine('Write', '/p/ok.md')])
    expect(readWrittenFiles(f)).toEqual(['/p/ok.md'])
    expect(readWrittenFiles(join(tmpdir(), `nope-${Date.now()}.jsonl`))).toEqual([])
  })
})
