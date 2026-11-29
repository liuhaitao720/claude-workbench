import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  startTaskActivityServer,
  type TaskActivityHandle,
  type TaskActivityOptions
} from '../task-activity'
import type { TaskActivityEvent, TaskAttentionEvent } from '../../shared/types'

/**
 * S7 task-activity 单测：真 http server（127.0.0.1:0）+ 真 settings 文件落盘。
 * 时间经 opts.now 注入（可变 clock 对象手动推进），时间窗断言无需真实等待。
 */

let settingsDir: string
let clockNow: number
let events: TaskActivityEvent[]
let hookEvents: Array<[string, string]>
let handle: TaskActivityHandle

beforeEach(async () => {
  settingsDir = mkdtempSync(join(tmpdir(), 'cwb-task-activity-'))
  clockNow = 1_000_000
  events = []
  hookEvents = []
  handle = startTaskActivityServer({
    settingsDir,
    onActivity: (e) => events.push(e),
    onHookEvent: (taskId, event) => hookEvents.push([taskId, event]),
    now: () => clockNow
  })
  await handle.ready() // 端口确定后再开测（构造急启动的确定性收口）
})

afterEach(() => {
  handle.dispose()
  rmSync(settingsDir, { recursive: true, force: true })
})

const advance = (ms: number): void => {
  clockNow += ms
}

/** 依当前 epoch/taskId 构造 hook URL 并 POST（真实 http 往返） */
async function postHook(event: string, taskId: string, epoch: number, body = '{}'): Promise<Response> {
  const url = `http://127.0.0.1:${handle.port}/hook/${event}?e=${epoch}&t=${encodeURIComponent(taskId)}`
  return fetch(url, { method: 'POST', body })
}

function settingsUrl(event: string, settingsPath: string): string {
  const parsed: { hooks: Record<string, Array<{ hooks: Array<{ url: string }> }>> } = JSON.parse(
    readFileSync(settingsPath, 'utf8')
  )
  return parsed.hooks[event]?.[0]?.hooks[0]?.url as string
}

describe('server 与 settings 注入', () => {
  it('ready 后端口确定（>0）；非 POST 405、未知路径 404、已知事件一律 200 空体', async () => {
    await handle.ready()
    expect(handle.port).toBeGreaterThan(0)
    expect((await fetch(`http://127.0.0.1:${handle.port}/hook/Stop?e=1&t=x`, { method: 'GET' })).status).toBe(405)
    expect((await fetch(`http://127.0.0.1:${handle.port}/nope`, { method: 'POST' })).status).toBe(404)
    expect((await postHook('UserPromptSubmit', 'unknown-task', 1)).status).toBe(200)
  })

  it('buildSettings：原子写 6 事件 hooks 文件（URL 含端口/epoch/taskId；PreToolUse 带 matcher；可作答 3600s / 其余 3s）', async () => {
    handle.noteSpawn('t1')
    const path = await handle.buildSettings('t1')
    expect(path).toBe(join(settingsDir, 't1.json'))
    expect(existsSync(path)).toBe(true)
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as {
      hooks: Record<string, Array<{ matcher?: string; hooks: Array<{ type: string; url: string; timeout: number }> }>>
    }
    expect(Object.keys(parsed.hooks).sort()).toEqual(
      ['Elicitation', 'PermissionRequest', 'PreToolUse', 'Stop', 'StopFailure', 'UserPromptSubmit'].sort()
    )
    for (const [event, group] of Object.entries(parsed.hooks)) {
      const entry = group[0]?.hooks[0]
      expect(entry?.type, event).toBe('http')
      // v2.2.0：可作答 hook（手机答复）挂起等待 3600s，其余保持 3s 旁路超时
      const answerable = event === 'PermissionRequest' || event === 'PreToolUse'
      expect(entry?.timeout, event).toBe(answerable ? 3600 : 3)
      expect(entry?.url).toContain(`/hook/${event}?e=1&t=t1`)
    }
    expect(parsed.hooks.PreToolUse?.[0]?.matcher).toBe('AskUserQuestion|ExitPlanMode')
    expect(settingsUrl('UserPromptSubmit', path)).toContain(`127.0.0.1:${handle.port}`)
    // 原子写不留 tmp 残留
    expect(readdirSync(settingsDir).some((f) => f.endsWith('.tmp'))).toBe(false)
  })

  it('同 taskId resume 复用同一路径（重写内容捕获新 epoch）', async () => {
    handle.noteSpawn('t1')
    const p1 = await handle.buildSettings('t1')
    handle.noteSpawn('t1')
    const p2 = await handle.buildSettings('t1')
    expect(p2).toBe(p1)
    expect(settingsUrl('Stop', p2)).toContain('e=2')
  })
})

describe('hook 事件 → 状态转换（真实 POST）', () => {
  it('UserPromptSubmit→busy；Stop/StopFailure→idle；PermissionRequest/PreToolUse/Elicitation→awaiting', async () => {
    handle.noteSpawn('t1')
    const cases: ReadonlyArray<[string, TaskActivityEvent['activity']]> = [
      ['UserPromptSubmit', 'busy'],
      ['PermissionRequest', 'awaiting'],
      ['PreToolUse', 'awaiting'],
      ['Elicitation', 'awaiting'],
      ['Stop', 'idle'],
      ['StopFailure', 'idle']
    ]
    for (const [event, want] of cases) {
      const res = await postHook(event, 't1', 1)
      expect(res.status, event).toBe(200)
      expect(handle.current('t1'), event).toBe(want)
      advance(10)
    }
    // 广播流只含值变化（同值 hook 去抖不播，见下一用例）
    expect(events).toEqual([
      { taskId: 't1', activity: 'idle' },
      { taskId: 't1', activity: 'busy' },
      { taskId: 't1', activity: 'awaiting' },
      { taskId: 't1', activity: 'idle' }
    ])
    expect(handle.current('t1')).toBe('idle')
  })

  it('epoch 不匹配（旧 PTY 迟到 hook）→ 忽略；URL 缺 e/t → 忽略；未知事件名 → 忽略', async () => {
    handle.noteSpawn('t1') // epoch 1
    handle.noteSpawn('t1') // epoch 2（resume）
    expect((await postHook('UserPromptSubmit', 't1', 1)).status).toBe(200) // 旧 epoch
    expect((await fetch(`http://127.0.0.1:${handle.port}/hook/UserPromptSubmit?t=t1`, { method: 'POST', body: '{}' })).status).toBe(200) // 缺 e
    expect((await fetch(`http://127.0.0.1:${handle.port}/hook/UserPromptSubmit?e=2`, { method: 'POST', body: '{}' })).status).toBe(200) // 缺 t
    expect((await postHook('SubagentStop', 't1', 2)).status).toBe(200) // 未配置事件名
    expect(events).toEqual([{ taskId: 't1', activity: 'idle' }])
    expect(handle.current('t1')).toBe('idle')

    // 当前 epoch 正常采纳
    await postHook('UserPromptSubmit', 't1', 2)
    expect(handle.current('t1')).toBe('busy')
  })

  it('onHookEvent（2.0.2 排序 touch 信号）：采纳的 hook 外送 (taskId,event)；旧 epoch/未知任务不出', async () => {
    handle.noteSpawn('t1') // epoch 1
    await postHook('UserPromptSubmit', 't1', 1)
    await postHook('Stop', 't1', 1)
    await postHook('UserPromptSubmit', 't1', 99) // 旧/错 epoch → 不出
    expect(hookEvents).toEqual([
      ['t1', 'UserPromptSubmit'],
      ['t1', 'Stop']
    ])
  })

  it('Stop payload background_tasks/session_crons 非空 → 记录标志但 activity 仍 idle', async () => {
    handle.noteSpawn('t1')
    await postHook('UserPromptSubmit', 't1', 1)
    expect(handle.current('t1')).toBe('busy')
    await postHook('Stop', 't1', 1, JSON.stringify({ background_tasks: [{ id: 'b' }], session_crons: [] }))
    expect(handle.current('t1')).toBe('idle')
    expect(handle.backgroundWork('t1')).toBe(true)

    // 空 payload → 标志复位
    await postHook('UserPromptSubmit', 't1', 1)
    await postHook('Stop', 't1', 1, JSON.stringify({ background_tasks: [], session_crons: [] }))
    expect(handle.backgroundWork('t1')).toBe(false)
  })

  it('去抖：同值 hook 事件不重复广播', async () => {
    handle.noteSpawn('t1')
    await postHook('UserPromptSubmit', 't1', 1)
    advance(100)
    await postHook('UserPromptSubmit', 't1', 1) // 同值 busy
    expect(events).toEqual([
      { taskId: 't1', activity: 'idle' },
      { taskId: 't1', activity: 'busy' }
    ])
  })
})

describe('本地合成与字节兜底', () => {
  it('noteSpawn：本地合成 idle（绿）广播；随后 8s 内的字节不翻案（就绪窗）', async () => {
    handle.noteSpawn('t1')
    expect(events).toEqual([{ taskId: 't1', activity: 'idle' }])
    advance(1_000)
    handle.noteBytes('t1') // claude banner 输出
    advance(2_000)
    handle.tick()
    expect(handle.current('t1')).toBe('idle') // LOCAL_FRESH_MS(8s) 内本地合成优先
    expect(events).toHaveLength(1)
  })

  it('字节兜底：就绪窗过后活跃字节→busy（经 tick 广播）；静默超 4s→idle', async () => {
    handle.noteSpawn('t1')
    advance(9_000) // 本地合成过期
    handle.noteBytes('t1')
    handle.tick()
    expect(handle.current('t1')).toBe('busy')
    expect(events.at(-1)).toEqual({ taskId: 't1', activity: 'busy' })

    advance(4_001) // 字节静默超窗
    handle.tick()
    expect(handle.current('t1')).toBe('idle')
    expect(events.at(-1)).toEqual({ taskId: 't1', activity: 'idle' })
  })

  it('hook 新鲜窗：Stop(idle) 后 15s 内的尾部输出字节不翻案；窗外活跃字节→busy', async () => {
    handle.noteSpawn('t1')
    await postHook('Stop', 't1', 1)
    advance(3_000)
    handle.noteBytes('t1') // 回合完成后的尾部渲染
    handle.tick()
    expect(handle.current('t1')).toBe('idle') // HOOK_FRESH_MS(15s) 内 hook 裁决优先

    advance(12_001) // 距 Stop 已 15s+，hook 裁决过期
    handle.noteBytes('t1') // 字节活跃（claude 仍在输出）
    handle.tick()
    expect(handle.current('t1')).toBe('busy')
  })

  it('本地 Esc：busy → 合成 idle；非 busy（idle/awaiting）不动作；方向键等多字节序列不走此路径', async () => {
    handle.noteSpawn('t1')
    await postHook('UserPromptSubmit', 't1', 1)
    expect(handle.current('t1')).toBe('busy')
    handle.onEsc('t1')
    expect(handle.current('t1')).toBe('idle')
    expect(events.at(-1)).toEqual({ taskId: 't1', activity: 'idle' })

    handle.onEsc('t1') // 已 idle：无新广播
    expect(events.filter((e) => e.activity === 'idle')).toHaveLength(2) // spawn + esc

    await postHook('PermissionRequest', 't1', 1)
    expect(handle.current('t1')).toBe('awaiting')
    handle.onEsc('t1') // awaiting：Esc 不合成（spec 仅 busy）
    expect(handle.current('t1')).toBe('awaiting')
    expect(handle.onEsc.bind(handle, 'no-such')).not.toThrow()
  })

  it('awaiting 粘滞：静默不降级（tick/时间推进后仍红）；宽限后新字节→busy；宽限内字节视为重绘噪音', async () => {
    handle.noteSpawn('t1')
    await postHook('PermissionRequest', 't1', 1) // awaiting 落定于 T0
    advance(500)
    handle.noteBytes('t1') // 宽限内（<1s）：对话框重绘不解除粘滞
    expect(handle.current('t1')).toBe('awaiting')

    advance(60_000) // 长静默
    handle.tick()
    expect(handle.current('t1')).toBe('awaiting') // 粘滞：字节兜底永不翻 awaiting

    handle.noteBytes('t1') // 宽限早过 → claude 恢复输出 → busy
    expect(handle.current('t1')).toBe('busy')
    expect(events.at(-1)).toEqual({ taskId: 't1', activity: 'busy' })
  })
})

describe('生命周期', () => {
  it('forget：删 settings 文件与内存态（current→undefined；迟到 hook 忽略）', async () => {
    handle.noteSpawn('t1')
    const path = await handle.buildSettings('t1')
    expect(existsSync(path)).toBe(true)
    handle.forget('t1')
    expect(existsSync(path)).toBe(false)
    expect(handle.current('t1')).toBeUndefined()
    expect((await postHook('UserPromptSubmit', 't1', 1)).status).toBe(200) // 无状态 → 忽略
    expect(events).toEqual([{ taskId: 't1', activity: 'idle' }])
  })

  it('cleanupOrphans：不在 keep 集内的 *.json 与 *.json.tmp 删除，保留集不动', () => {
    const live = join(settingsDir, 'live.json')
    const dead = join(settingsDir, 'dead.json')
    const tmpLeftover = join(settingsDir, 'crash.json.tmp')
    const unrelated = join(settingsDir, 'notes.txt')
    writeFileSync(live, '{}')
    writeFileSync(dead, '{}')
    writeFileSync(tmpLeftover, '{}')
    writeFileSync(unrelated, 'x')
    handle.cleanupOrphans(['live'])
    expect(existsSync(live)).toBe(true)
    expect(existsSync(dead)).toBe(false)
    expect(existsSync(tmpLeftover)).toBe(false)
    expect(existsSync(unrelated)).toBe(true) // 只扫 cwb settings 文件
  })

  it('dispose：端口关闭（后续连接拒绝）、定时器停', async () => {
    handle.noteSpawn('t1')
    await handle.buildSettings('t1')
    const port = handle.port
    handle.dispose()
    await expect(fetch(`http://127.0.0.1:${port}/hook/Stop?e=1&t=t1`, { method: 'POST' })).rejects.toThrow()
    const before = events.length
    advance(10_000)
    handle.tick() // 手动 tick 仍可用（幂等），但 interval 已停
    expect(events.length).toBeGreaterThanOrEqual(before)
  })
})

describe('v0.4.2 输入回显抑制（键入后 2s 内的 PTY 字节=TUI 重绘，不点亮 busy）', () => {
  it('打字场景：noteUserInput 后即时字节 → 保持 idle；持续打字（输入+字节交替）始终 idle', () => {
    handle.noteSpawn('t-echo')
    handle.noteUserInput('t-echo')
    handle.noteBytes('t-echo') // 键入 0ms 后的重绘字节
    handle.tick()
    expect(handle.current('t-echo')).toBe('idle')

    for (let i = 0; i < 5; i++) {
      advance(300)
      handle.noteUserInput('t-echo')
      handle.noteBytes('t-echo')
      handle.tick()
      expect(handle.current('t-echo')).toBe('idle') // 连续打字全程绿
    }
  })

  it('真实输出：字节晚于最后按键 >2s → busy；静默超窗回落 idle', () => {
    handle.noteSpawn('t-real')
    handle.noteUserInput('t-real') // t0 键入（如 Enter）
    advance(8_500) // 同时越过本地合成 8s 就绪窗与 2s 回显窗，claude 仍在输出
    handle.noteBytes('t-real')
    handle.tick()
    expect(handle.current('t-real')).toBe('busy')
    advance(4_500) // 输出停止超 4s 窗
    handle.tick()
    expect(handle.current('t-real')).toBe('idle')
  })

  it('awaiting 粘滞尊重回显抑制：答复框内打字（回显字节）不解粘；真实输出（>2s 离键）才转 busy', async () => {
    handle.noteSpawn('t-red')
    await postHook('PermissionRequest', 't-red', 1)
    expect(handle.current('t-red')).toBe('awaiting')

    advance(6_000) // 超过 5s 解粘宽限
    handle.noteUserInput('t-red') // 用户在答复框打字
    handle.noteBytes('t-red') // 每键重绘字节（回显）
    handle.tick()
    expect(handle.current('t-red')).toBe('awaiting') // 不被击键误解除

    advance(2_500) // 用户提交后 claude 真实输出
    handle.noteBytes('t-red')
    handle.tick()
    expect(handle.current('t-red')).toBe('busy')
  })
})

describe('v0.4.5 busy 滞回（防切换 tab 等瞬态翻转闪绿）', () => {
  it('字节窗刚过期但 1.5s 内确认过 busy → 保持；确认超 1.5s 后才降 idle', () => {
    handle.noteSpawn('t-hyst')
    advance(9_000) // 越过本地合成 8s 窗
    handle.noteUserInput('t-hyst')
    advance(2_100) // 越过回显抑制窗
    handle.noteBytes('t-hyst')
    handle.tick()
    expect(handle.current('t-hyst')).toBe('busy')

    advance(3_800) // 字节窗仍新鲜（3800<4000），持续确认 busy
    handle.tick()
    expect(handle.current('t-hyst')).toBe('busy')

    advance(300) // 字节窗刚过期（4100>4000），但 300ms < 1.5s 滞回 → 保持 busy（不闪绿）
    handle.tick()
    expect(handle.current('t-hyst')).toBe('busy')

    advance(1_300) // 距最后确认 1600ms > 1.5s → 正常降 idle
    handle.tick()
    expect(handle.current('t-hyst')).toBe('idle')
  })
})

describe('v2.2.0 本地任务手机答复：hook 延迟响应（onPending）', () => {
  /** 等待「挂起已登记」——onPending 被调用即 HTTP 响应被推迟 */
  function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
    let resolve!: (v: T) => void
    const promise = new Promise<T>((r) => {
      resolve = r
    })
    return { promise, resolve }
  }

  it('可作答事件：onPending 返回决策 JSON → 200 application/json；其 body 原样透传', async () => {
    const seen: Array<{ taskId: string; event: string; body: string }> = []
    const gate = deferred<Record<string, unknown> | null>()
    const h = startTaskActivityServer({
      settingsDir,
      now: () => clockNow,
      onPending: (req) => {
        seen.push(req)
        return gate.promise
      }
    })
    await h.ready()
    try {
      h.noteSpawn('t-l1')
      const body = JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls' } })
      const p = fetch(`http://127.0.0.1:${h.port}/hook/PermissionRequest?e=1&t=t-l1`, {
        method: 'POST',
        body
      })
      // 响应必须等 onPending 落定（延迟成立）
      const settled = await Promise.race([p.then(() => 'done'), new Promise((r) => setTimeout(() => r('pending'), 50))])
      expect(settled).toBe('pending')
      expect(seen).toEqual([{ taskId: 't-l1', event: 'PermissionRequest', body }])
      expect(h.current('t-l1')).toBe('awaiting') // activity 照旧裁决

      const decision = {
        hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } }
      }
      gate.resolve(decision)
      const res = await p
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toContain('application/json')
      expect(await res.json()).toEqual(decision)
    } finally {
      h.dispose()
    }
  })

  it('onPending 返回 null / 抛错 → 200 空体（回落 TUI，不卡 claude）', async () => {
    const h = startTaskActivityServer({
      settingsDir,
      now: () => clockNow,
      onPending: (req) => {
        if (req.event === 'PreToolUse') throw new Error('boom')
        return null
      }
    })
    await h.ready()
    try {
      h.noteSpawn('t-l2')
      const a = await fetch(`http://127.0.0.1:${h.port}/hook/PermissionRequest?e=1&t=t-l2`, {
        method: 'POST',
        body: '{}'
      })
      expect(a.status).toBe(200)
      expect(await a.text()).toBe('')
      const b = await fetch(`http://127.0.0.1:${h.port}/hook/PreToolUse?e=1&t=t-l2`, {
        method: 'POST',
        body: '{}'
      })
      expect(b.status).toBe(200)
      expect(await b.text()).toBe('')
    } finally {
      h.dispose()
    }
  })

  it('非可作答事件/被丢弃 hook 不走 onPending（立即 200）；未配置 onPending 时行为不变', async () => {
    const calls: string[] = []
    const h = startTaskActivityServer({
      settingsDir,
      now: () => clockNow,
      onPending: (req) => {
        calls.push(req.event)
        return null
      }
    })
    await h.ready()
    try {
      h.noteSpawn('t-l3') // epoch 1
      await fetch(`http://127.0.0.1:${h.port}/hook/Elicitation?e=1&t=t-l3`, { method: 'POST', body: '{}' })
      await fetch(`http://127.0.0.1:${h.port}/hook/Stop?e=1&t=t-l3`, { method: 'POST', body: '{}' })
      // 旧 epoch（被丢弃）的可作答 hook 不挂起
      await fetch(`http://127.0.0.1:${h.port}/hook/PermissionRequest?e=0&t=t-l3`, { method: 'POST', body: '{}' })
      expect(calls).toEqual([])
    } finally {
      h.dispose()
    }
    // 全局 handle（无 onPending）：立即 200 空体
    handle.noteSpawn('t-l4')
    const res = await postHook('PermissionRequest', 't-l4', 1)
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('')
  })
})

/** v2.3.0 用例：在夹具默认项上追加选项另起接收端（调用方负责 dispose） */
async function startWith(extra: Partial<TaskActivityOptions>): Promise<TaskActivityHandle> {
  const h = startTaskActivityServer({
    settingsDir,
    onActivity: (e) => events.push(e),
    onHookEvent: (taskId, event) => hookEvents.push([taskId, event]),
    now: () => clockNow,
    ...extra
  })
  await h.ready()
  return h
}

/** 对指定接收端 POST hook（postHook 的多实例变体） */
async function postTo(
  h: TaskActivityHandle,
  event: string,
  taskId: string,
  epoch: number,
  body = '{}'
): Promise<Response> {
  return fetch(`http://127.0.0.1:${h.port}/hook/${event}?e=${epoch}&t=${encodeURIComponent(taskId)}`, {
    method: 'POST',
    body
  })
}

describe('v2.3.0 世代认领（确认单 1.1：重启 / 重连后被认领的保活任务重新同步世代）', () => {
  it('重启后（新实例、无状态）：未提供 canAdopt → hook 照旧丢弃；可认领 → 采纳 hook 的 epoch，此后同世代 hook 正常', async () => {
    // 旧行为保持：无状态任务（且无认领口）的 hook 一律忽略——本地任务重启即归一 stopped，
    // 旧 PTY 已死，不存在需要认领的 hook
    expect((await postHook('PermissionRequest', 'remote-1', 7)).status).toBe(200)
    expect(handle.current('remote-1')).toBeUndefined()
    expect(events).toEqual([])

    const h = await startWith({ canAdopt: (taskId) => taskId === 'remote-1' })
    try {
      await postTo(h, 'PermissionRequest', 'remote-1', 7)
      expect(h.current('remote-1')).toBe('awaiting')
      expect(events).toEqual([{ taskId: 'remote-1', activity: 'awaiting' }])
      // 认领后同世代 hook 正常采纳（活动态照常外送）
      await postTo(h, 'Stop', 'remote-1', 7)
      expect(h.current('remote-1')).toBe('idle')
      expect(hookEvents).toEqual([
        ['remote-1', 'PermissionRequest'],
        ['remote-1', 'Stop']
      ])
    } finally {
      h.dispose()
    }
  })

  it('负向：不可认领（canAdopt=false）仍丢弃——不建状态、不外送；canAdopt 收到的是 hook 的 taskId', async () => {
    const asked: string[] = []
    const h = await startWith({
      canAdopt: (taskId) => {
        asked.push(taskId)
        return false
      }
    })
    try {
      await postTo(h, 'PermissionRequest', 'remote-2', 7)
      expect(h.current('remote-2')).toBeUndefined()
      expect(events).toEqual([])
      expect(hookEvents).toEqual([])
      expect(asked).toEqual(['remote-2'])
    } finally {
      h.dispose()
    }
  })

  it('负向：采纳后异代 hook 仍丢弃（世代校验对已认领任务照常生效）', async () => {
    const h = await startWith({ canAdopt: () => true })
    try {
      await postTo(h, 'PermissionRequest', 'remote-3', 7)
      expect(h.current('remote-3')).toBe('awaiting')

      // 迟到 / 旧世代（更早一代与更晚一代都不认）：不改裁决、不外送
      await postTo(h, 'UserPromptSubmit', 'remote-3', 8)
      await postTo(h, 'UserPromptSubmit', 'remote-3', 6)
      expect(h.current('remote-3')).toBe('awaiting')
      expect(events).toEqual([{ taskId: 'remote-3', activity: 'awaiting' }])
      expect(hookEvents).toEqual([['remote-3', 'PermissionRequest']])

      // 当前（被采纳的）世代照常
      await postTo(h, 'Stop', 'remote-3', 7)
      expect(h.current('remote-3')).toBe('idle')
    } finally {
      h.dispose()
    }
  })

  it('状态已存在但 epoch 仍为 0（buildSettings 先于 noteSpawn）：可认领时采纳，且后续 settings 捕获被采纳的世代；不可认领维持原判定', async () => {
    // 全局夹具（无 canAdopt）：epoch 0 的状态只接受 e=0，其余照旧丢弃
    await handle.buildSettings('t-zero')
    await postHook('UserPromptSubmit', 't-zero', 3)
    expect(handle.current('t-zero')).toBe('idle')
    expect(events).toEqual([])

    const h = await startWith({ canAdopt: () => true })
    try {
      await h.buildSettings('t-zero')
      await postTo(h, 'UserPromptSubmit', 't-zero', 3)
      expect(h.current('t-zero')).toBe('busy')
      // 重新同步后 settings 重写捕获被采纳的世代（之后的 resume 自此递增）
      const path = await h.buildSettings('t-zero')
      expect(settingsUrl('Stop', path)).toContain('e=3')
    } finally {
      h.dispose()
    }
  })

  it('负向：非整数 / 空 / 0 的 epoch 不触发认领（即便 canAdopt 为真）', async () => {
    const h = await startWith({ canAdopt: () => true })
    try {
      for (const query of ['e=abc', 'e=1.5', 'e=']) {
        const res = await fetch(`http://127.0.0.1:${h.port}/hook/PermissionRequest?${query}&t=remote-4`, {
          method: 'POST',
          body: '{}'
        })
        expect(res.status).toBe(200)
      }
      expect(h.current('remote-4')).toBeUndefined()
      expect(events).toEqual([])
      // 合法正整数世代仍可认领
      await postTo(h, 'PermissionRequest', 'remote-4', 4)
      expect(h.current('remote-4')).toBe('awaiting')
    } finally {
      h.dispose()
    }
  })

  it('v2.3.0 markGenerationPending（恢复后再挂）：noteSpawn 后复位世代 → 旧进程世代的 hook 经既有 canAdopt 被采纳（活动态变红）；canAdopt=false 仍丢弃；采纳后异代照旧丢弃', async () => {
    const h = await startWith({ canAdopt: (taskId) => taskId === 't-reattach' })
    try {
      h.noteSpawn('t-reattach') // resume 入口的 noteSpawn：世代自增到 1
      h.markGenerationPending('t-reattach') // 回传 attached：世代复位待认领
      const before = events.length
      // 旧进程沿用启动时 settings 里的世代（7）——与本次 noteSpawn 自增出的 1 无关
      await postTo(h, 'PermissionRequest', 't-reattach', 7)
      expect(h.current('t-reattach')).toBe('awaiting')
      expect(events.slice(before)).toEqual([{ taskId: 't-reattach', activity: 'awaiting' }])
      expect(hookEvents).toEqual([['t-reattach', 'PermissionRequest']])
      // 采纳后异代（含本次 resume 自增出的世代）照旧丢弃——世代校验不受影响
      await postTo(h, 'Stop', 't-reattach', 1)
      await postTo(h, 'Stop', 't-reattach', 8)
      expect(h.current('t-reattach')).toBe('awaiting')
      expect(events.slice(before)).toHaveLength(1)
      expect(hookEvents).toHaveLength(1)
      // 之后的 settings 重写捕获被采纳的世代（下次 resume 自此递增）
      expect(settingsUrl('Stop', await h.buildSettings('t-reattach'))).toContain('e=7')

      // 认领口不放行（组合根判定任务不在跑）→ 复位也不采纳：活动态不变、不外送
      h.noteSpawn('t-dead')
      h.markGenerationPending('t-dead')
      await postTo(h, 'PermissionRequest', 't-dead', 7)
      expect(h.current('t-dead')).toBe('idle')
      expect(hookEvents).toHaveLength(1)

      // 状态缺失（未知任务）：无事可做，不建状态
      h.markGenerationPending('ghost')
      expect(h.current('ghost')).toBeUndefined()
    } finally {
      h.dispose()
    }
  })

  it('v2.3.0 markGenerationPending 清掉本段 awaiting 计数：此后被采纳的待答复另起一段（seq 从 1 起、firstAt 为新时刻、episodeQuestions 重新累计）；不改活动态', async () => {
    const attention: TaskAttentionEvent[] = []
    const h = await startWith({ canAdopt: () => true, onAttention: (e) => attention.push(e) })
    try {
      h.noteSpawn('t1')
      await postTo(h, 'PermissionRequest', 't1', 1) // 本段已有 seq=1；活动态进 awaiting（粘滞）
      expect(attention.at(-1)?.seq).toBe(1)

      h.markGenerationPending('t1') // 活动态仍停在 awaiting——只清本段计数
      advance(2_000)
      const tNext = clockNow
      await postTo(h, 'Elicitation', 't1', 7) // 复位后被采纳的第一条待答复
      expect(attention.at(-1)).toEqual({
        taskId: 't1',
        kind: 'form',
        at: tNext,
        firstAt: tNext,
        seq: 1,
        questions: 1,
        episodeQuestions: 1
      })
      expect(h.current('t1')).toBe('awaiting') // 活动态未被复位入口改动
    } finally {
      h.dispose()
    }
  })
})

describe('v2.3.0 hook 级注意力事件（确认单 1.2 / 1.5 / 1.6 / 1.18）', () => {
  /** 带注意力捕获的接收端 */
  async function startAttention(): Promise<{ h: TaskActivityHandle; attention: TaskAttentionEvent[] }> {
    const attention: TaskAttentionEvent[] = []
    const h = await startWith({ onAttention: (e) => attention.push(e) })
    return { h, attention }
  }

  it('事件 → 种类：PermissionRequest=permission；PreToolUse 按 tool_name 分 plan / question（回放空体=question）；Elicitation=form；Stop / StopFailure；UserPromptSubmit / SubagentStop 不发', async () => {
    const { h, attention } = await startAttention()
    try {
      h.noteSpawn('t1')
      expect(attention).toEqual([]) // noteSpawn 的活动态广播不是注意力事件

      await postTo(h, 'PermissionRequest', 't1', 1, JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls' } }))
      await postTo(h, 'PreToolUse', 't1', 1, JSON.stringify({ tool_name: 'ExitPlanMode', tool_input: { plan: 'x' } }))
      await postTo(
        h,
        'PreToolUse',
        't1',
        1,
        JSON.stringify({ tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'a' }, { question: 'b' }] } })
      )
      await postTo(h, 'PreToolUse', 't1', 1) // 远程任务的回放 body 是 {}（取不到 tool_name）
      await postTo(h, 'Elicitation', 't1', 1)
      await postTo(h, 'Stop', 't1', 1)
      await postTo(h, 'StopFailure', 't1', 1)
      await postTo(h, 'UserPromptSubmit', 't1', 1)
      await postTo(h, 'SubagentStop', 't1', 1)
      expect(attention.map((e) => e.kind)).toEqual(['permission', 'plan', 'question', 'question', 'form', 'stop', 'stopFailure'])
      expect(attention.every((e) => e.taskId === 't1')).toBe(true)
    } finally {
      h.dispose()
    }
  })

  it('本段 awaiting：firstAt 取本段最早、seq 递增、questions 取 tool_input.questions 长度（取不到=1）、episodeQuestions 累计；同值活动态不重复广播', async () => {
    const { h, attention } = await startAttention()
    try {
      const t0 = clockNow
      h.noteSpawn('t1')
      await postTo(h, 'PermissionRequest', 't1', 1)
      advance(1_000)
      await postTo(
        h,
        'PreToolUse',
        't1',
        1,
        JSON.stringify({
          tool_name: 'AskUserQuestion',
          tool_input: { questions: [{ question: 'a' }, { question: 'b' }, { question: 'c' }] }
        })
      )
      expect(attention).toEqual([
        { taskId: 't1', kind: 'permission', at: t0, firstAt: t0, seq: 1, questions: 1, episodeQuestions: 1 },
        { taskId: 't1', kind: 'question', at: t0 + 1_000, firstAt: t0, seq: 2, questions: 3, episodeQuestions: 4 }
      ])
      // 粘滞期内第二个待答复：活动态不重复广播（既有去抖保持），注意力事件照发
      expect(events.filter((e) => e.activity === 'awaiting')).toHaveLength(1)
    } finally {
      h.dispose()
    }
  })

  it('离开 awaiting 归零（字节解粘）：下一段 firstAt 是新时刻、seq 从 1 起、episodeQuestions 重新累计', async () => {
    const { h, attention } = await startAttention()
    try {
      h.noteSpawn('t1')
      await postTo(h, 'PermissionRequest', 't1', 1)
      await postTo(h, 'Elicitation', 't1', 1)
      expect(attention.at(-1)?.seq).toBe(2)

      advance(6_000)
      h.noteBytes('t1') // 宽限后新字节 → 解粘转 busy（活动态真正离开 awaiting）
      expect(h.current('t1')).toBe('busy')

      advance(2_000)
      const t1 = clockNow
      await postTo(h, 'PermissionRequest', 't1', 1)
      expect(attention).toHaveLength(3)
      expect(attention.at(-1)).toEqual({
        taskId: 't1',
        kind: 'permission',
        at: t1,
        firstAt: t1,
        seq: 1,
        questions: 1,
        episodeQuestions: 1
      })
    } finally {
      h.dispose()
    }
  })

  it('stop / stopFailure：firstAt=at、seq=1、questions=0、episodeQuestions=0；不写入本段状态（下一段 awaiting 不继承它的 firstAt）', async () => {
    const { h, attention } = await startAttention()
    try {
      h.noteSpawn('t1')
      const tStop = clockNow
      await postTo(h, 'Stop', 't1', 1)
      expect(attention).toEqual([
        { taskId: 't1', kind: 'stop', at: tStop, firstAt: tStop, seq: 1, questions: 0, episodeQuestions: 0 }
      ])

      advance(5_000)
      const tFail = clockNow
      await postTo(h, 'StopFailure', 't1', 1)
      expect(attention.at(-1)).toEqual({
        taskId: 't1',
        kind: 'stopFailure',
        at: tFail,
        firstAt: tFail,
        seq: 1,
        questions: 0,
        episodeQuestions: 0
      })

      advance(5_000)
      const tAwait = clockNow
      await postTo(h, 'PermissionRequest', 't1', 1)
      expect(attention.at(-1)).toEqual({
        taskId: 't1',
        kind: 'permission',
        at: tAwait,
        firstAt: tAwait,
        seq: 1,
        questions: 1,
        episodeQuestions: 1
      })
    } finally {
      h.dispose()
    }
  })

  it('noteSpawn（resume 新进程）重置本段：新世代的第一条待答复 seq 从 1 起、firstAt 为新时刻', async () => {
    const { h, attention } = await startAttention()
    try {
      h.noteSpawn('t1')
      await postTo(h, 'PermissionRequest', 't1', 1)
      expect(attention.at(-1)?.seq).toBe(1)

      advance(3_000)
      h.noteSpawn('t1') // resume：epoch 2 + 本地合成 idle（离开 awaiting）
      advance(2_000)
      const tResume = clockNow
      await postTo(h, 'Elicitation', 't1', 2)
      expect(attention).toHaveLength(2)
      expect(attention.at(-1)).toEqual({
        taskId: 't1',
        kind: 'form',
        at: tResume,
        firstAt: tResume,
        seq: 1,
        questions: 1,
        episodeQuestions: 1
      })
    } finally {
      h.dispose()
    }
  })

  it('被丢弃的 hook 不发注意力事件（旧 epoch / 未知任务）；forget 后随状态一并失效', async () => {
    const { h, attention } = await startAttention()
    try {
      h.noteSpawn('t1') // epoch 1
      await postTo(h, 'PermissionRequest', 't1', 99) // 旧 epoch
      await postTo(h, 'Stop', 'ghost', 1) // 未知任务
      expect(attention).toEqual([])

      await postTo(h, 'PermissionRequest', 't1', 1)
      expect(attention).toHaveLength(1)
      h.forget('t1')
      await postTo(h, 'Stop', 't1', 1)
      expect(attention).toHaveLength(1)
    } finally {
      h.dispose()
    }
  })

  it('注意力事件在该 hook 更新活动态之后发出（下游先收活动态广播，再收注意力事件）', async () => {
    const log: string[] = []
    const h = await startWith({
      onActivity: (e) => log.push(`activity:${e.taskId}:${e.activity}`),
      onAttention: (e) => log.push(`attention:${e.taskId}:${e.kind}`)
    })
    try {
      h.noteSpawn('t1')
      await postTo(h, 'PermissionRequest', 't1', 1)
      expect(log).toEqual(['activity:t1:idle', 'activity:t1:awaiting', 'attention:t1:permission'])
    } finally {
      h.dispose()
    }
  })
})
