import { describe, expect, it } from 'vitest'
import { InputDraftTracker } from './input-draft'

describe('输入草稿追踪（自动压缩注入闸门的数据源）', () => {
  it('可见字符累加；提交（回车/换行）、Ctrl+C、单独 Esc 清空', () => {
    const t = new InputDraftTracker()
    expect(t.note('a', '需求')).toBe(2)
    expect(t.note('a', '补充')).toBe(4)
    expect(t.hasDraft('a')).toBe(true)
    expect(t.note('a', '\r')).toBe(0)
    expect(t.hasDraft('a')).toBe(false)

    expect(t.note('b', 'abc\ndef')).toBe(0) // 粘贴含换行 → 视为已提交
    expect(t.note('c', 'abc')).toBe(3)
    expect(t.note('c', '\x03')).toBe(0)
    expect(t.note('d', 'abc')).toBe(3)
    expect(t.note('d', '\x1b')).toBe(0)
  })

  it('退格减一且不为负；清空的输入框不再算草稿', () => {
    const t = new InputDraftTracker()
    t.note('a', 'hi')
    expect(t.note('a', '\x7f')).toBe(1)
    expect(t.note('a', '\x08')).toBe(0)
    expect(t.hasDraft('a')).toBe(false)
    expect(t.note('a', '\x7f\x7f')).toBe(0)
  })

  it('方向键与括号粘贴包装不算可见输入，也不误清已有草稿', () => {
    const t = new InputDraftTracker()
    t.note('a', '需求')
    expect(t.note('a', '\x1b[A')).toBe(2)
    expect(t.note('a', '\x1b[B')).toBe(2)
    expect(t.note('a', '\x1b[200~')).toBe(2)
    expect(t.hasDraft('a')).toBe(true)
    // 括号粘贴的内容本身要计入
    expect(t.note('a', '\x1b[200~pdf\x1b[201~')).toBe(5)
    expect(t.note('a', '\x1b[201~')).toBe(5)
  })

  it('任务间互不串扰；clear 丢弃残留（任务退出/恢复场景）', () => {
    const t = new InputDraftTracker()
    t.note('a', '甲')
    t.note('b', '乙')
    expect(t.hasDraft('a')).toBe(true)
    expect(t.note('b', '\r')).toBe(0)
    expect(t.hasDraft('a')).toBe(true)
    t.clear('a')
    expect(t.hasDraft('a')).toBe(false)
  })
})
