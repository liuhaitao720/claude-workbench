// 第 2 步 W5+（2026-12-01 所有者验收反馈）：spawn 失败优雅降级契约
// （无 claude CLI 时开旧本机任务：终端可见错误字节流 + 任务走既有终态链路，不再黑屏悬 running）
import { tmpdir } from 'node:os'
import { describe, expect, it, vi } from 'vitest'
import { PtyManager } from './pty-manager'

describe('spawn 失败优雅降级（posix：execvp 同步抛错路径）', () => {
  // Windows 走 cmd.exe /c 包装，不存在同步抛错路径（cmd 自身报错文本+退出码即降级），故跳过
  it.skipIf(process.platform === 'win32')('可执行不存在：合成错误字节流 + onExit(127)，不抛、不留 PTY', () => {
    const onData = vi.fn()
    const onExit = vi.fn()
    const mgr = new PtyManager({ onData, onExit })
    expect(() => mgr.spawn('t1', '/nonexistent/cwb-nope-bin', [], tmpdir())).not.toThrow()
    expect(onData).toHaveBeenCalledTimes(1)
    expect(String((onData.mock.calls[0] as [{ data: string }])[0].data)).toContain('spawn failed')
    expect(onExit).toHaveBeenCalledWith('t1', 127)
    expect(mgr.isRunning('t1')).toBe(false)
  })
})
