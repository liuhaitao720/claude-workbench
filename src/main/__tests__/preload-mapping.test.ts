import { describe, expect, it, vi } from 'vitest'
import { EVENT_CHANNELS, IpcChannels, SEND_CHANNELS } from '../../shared/ipc-channels'
import type { CWBApi, NotifyFailedEvent, NotifyOpenEvent, TaskAttentionEvent } from '../../shared/types'

/**
 * v2.3.0 preload 桥接映射（契约 C-3）：新增的 3 个事件订阅与 1 个 send 方法
 * 必须绑定到正确的通道常量、走正确的 ipcRenderer 种类（事件=on + 返回 disposer；上报=send）。
 * 照 ipc.test.ts 的注册集断言，这里守 preload 侧「通道 / 种类 / 退订」三者不被手滑接错。
 * 放在 src/main/__tests__ 下：同时受 vitest main 域 include 与 tsconfig.node.json typecheck 覆盖。
 */

const h = vi.hoisted(() => ({
  exposed: [] as Array<[string, unknown]>,
  onCalls: [] as Array<[string, unknown]>,
  removed: [] as Array<[string, unknown]>,
  sent: [] as Array<[string, unknown[]]>,
  invoked: [] as Array<[string, unknown[]]>
}))

vi.mock('electron', () => ({
  contextBridge: {
    exposeInMainWorld: (name: string, api: unknown): void => {
      h.exposed.push([name, api])
    }
  },
  ipcRenderer: {
    invoke: (channel: string, ...args: unknown[]): void => {
      h.invoked.push([channel, args])
    },
    on: (channel: string, listener: unknown): unknown => {
      h.onCalls.push([channel, listener])
      return undefined
    },
    removeListener: (channel: string, listener: unknown): void => {
      h.removed.push([channel, listener])
    },
    send: (channel: string, ...args: unknown[]): void => {
      h.sent.push([channel, args])
    }
  },
  webUtils: {}
}))

async function loadApi(): Promise<CWBApi> {
  vi.resetModules()
  h.exposed.length = 0
  h.onCalls.length = 0
  h.removed.length = 0
  h.sent.length = 0
  h.invoked.length = 0
  await import('../../preload/index')
  const entry = h.exposed.find(([name]) => name === 'cwb')
  if (entry === undefined) throw new Error('preload 未 expose cwb')
  return entry[1] as CWBApi
}

describe('v2.3.0 preload 映射：通道落位', () => {
  it('ReportForeground 属 SEND 面；三个新事件属 EVENT 面', () => {
    expect(SEND_CHANNELS).toContain(IpcChannels.ReportForeground)
    expect(EVENT_CHANNELS).toContain(IpcChannels.TaskAttention)
    expect(EVENT_CHANNELS).toContain(IpcChannels.NotifyOpen)
    expect(EVENT_CHANNELS).toContain(IpcChannels.NotifyFailed)
  })
})

describe('v2.3.0 preload 映射：reportForeground', () => {
  it('走 send，参数原样透传（含 null）', async () => {
    const api = await loadApi()
    api.reportForeground('t1')
    api.reportForeground(null)
    expect(h.sent).toEqual([
      [IpcChannels.ReportForeground, ['t1']],
      [IpcChannels.ReportForeground, [null]]
    ])
    expect(h.invoked).toEqual([])
  })
})

describe('v2.3.0 preload 映射：事件订阅与退订', () => {
  it('onTaskAttention：on 到 TaskAttention、回调收到载荷、disposer 移除同一监听', async () => {
    const api = await loadApi()
    const cb = vi.fn()
    const dispose = api.onTaskAttention(cb)
    const [channel, listener] = h.onCalls.at(-1) ?? []
    expect(channel).toBe(IpcChannels.TaskAttention)
    expect(typeof dispose).toBe('function')
    const ev: TaskAttentionEvent = {
      taskId: 't1',
      kind: 'permission',
      at: 1,
      firstAt: 1,
      seq: 1,
      questions: 1,
      episodeQuestions: 1
    }
    ;(listener as (_e: unknown, e: TaskAttentionEvent) => void)(undefined, ev)
    expect(cb).toHaveBeenCalledTimes(1)
    expect(cb).toHaveBeenCalledWith(ev)
    dispose()
    expect(h.removed).toEqual([[IpcChannels.TaskAttention, listener]])
  })

  it('onNotifyOpen：on 到 NotifyOpen', async () => {
    const api = await loadApi()
    const cb = vi.fn()
    const dispose = api.onNotifyOpen(cb)
    const [channel, listener] = h.onCalls.at(-1) ?? []
    expect(channel).toBe(IpcChannels.NotifyOpen)
    const ev: NotifyOpenEvent = { taskId: null }
    ;(listener as (_e: unknown, e: NotifyOpenEvent) => void)(undefined, ev)
    expect(cb).toHaveBeenCalledWith(ev)
    dispose()
    expect(h.removed).toEqual([[IpcChannels.NotifyOpen, listener]])
  })

  it('onNotifyFailed：on 到 NotifyFailed', async () => {
    const api = await loadApi()
    const cb = vi.fn()
    const dispose = api.onNotifyFailed(cb)
    const [channel, listener] = h.onCalls.at(-1) ?? []
    expect(channel).toBe(IpcChannels.NotifyFailed)
    const ev: NotifyFailedEvent = { taskId: 't1', reason: 'failed' }
    ;(listener as (_e: unknown, e: NotifyFailedEvent) => void)(undefined, ev)
    expect(cb).toHaveBeenCalledWith(ev)
    dispose()
    expect(h.removed).toEqual([[IpcChannels.NotifyFailed, listener]])
  })
})
