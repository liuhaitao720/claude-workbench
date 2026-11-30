import { describe, expect, it } from 'vitest'
import type { ConnectionManager } from '../ssh/connection-manager'
import { DEFAULT_EVENT_FLAGS, normalizeEventFlags } from '../notify'
import { REMOTE_SERVER_EVENT_FLAGS, readRemoteNotifySettings, writeRemoteNotifyEvents } from '../remote-notify'

/**
 * 远程作用域的通知设置读写（v2.3.0 收口评审 V-3）：VM 上的 notify.json 缺 `events` 段时，
 * 补值口径必须是 cwb-server 自己的缺省——推送判定在服务端做。按客户端缺省补的话，设置页会把
 * 「每轮完成 / 本轮异常结束」显示为关，而未升级的 cwb-server 照常推送。
 * 占位数据：主机与路径一律用文档保留值。
 */

/** 占位 webhook（.example 顶级域，RFC 2606 保留） */
const HOOK = 'https://notify.example/hook'

/**
 * 连接替身：远端 $HOME=/home/probe；notify.json 存在内存里（null = 文件不存在）。
 * exec 只需应答两条命令：取 $HOME、建目录（输出 ok）。
 */
function fakeConn(initial: Record<string, unknown> | null): {
  mgr: ConnectionManager
  file: () => Record<string, unknown> | null
} {
  let text: string | null = initial === null ? null : JSON.stringify(initial)
  const sftp = {
    readFile: async (_path: string): Promise<Buffer> => {
      if (text === null) throw new Error('ENOENT')
      return Buffer.from(text, 'utf8')
    },
    writeFile: async (_path: string, data: string | Buffer): Promise<void> => {
      text = typeof data === 'string' ? data : data.toString('utf8')
    }
  }
  const mgr = {
    exec: async (_cid: string, cmd: string) =>
      cmd.startsWith('h=$(printf')
        ? { code: 0, stdout: '/home/probe\n', stderr: '' }
        : { code: 0, stdout: 'ok', stderr: '' },
    sftp: async () => sftp
  } as unknown as ConnectionManager
  return { mgr, file: () => (text === null ? null : (JSON.parse(text) as Record<string, unknown>)) }
}

const ALL_ON = { awaiting: true, stop: true, stopFailure: true, exit: true }

describe('远程作用域的事件开关读写按 cwb-server 缺省补缺键（收口评审 V-3）', () => {
  it('服务端缺省常量 = 四项全开（cwb-server 0.2.2 的 DEFAULT_EVENT_FLAGS），且不等于客户端缺省', () => {
    expect(REMOTE_SERVER_EVENT_FLAGS).toEqual(ALL_ON)
    expect(REMOTE_SERVER_EVENT_FLAGS).not.toEqual(DEFAULT_EVENT_FLAGS)
  })

  it('缺 events 段 → 显示为四项全开（服务端照推的就是这四项），不是客户端的新缺省', async () => {
    const { mgr } = fakeConn({ url: HOOK, enabled: true })
    const view = await readRemoteNotifySettings(mgr, 'c1')
    expect(view.events).toEqual(ALL_ON)
    expect(view.config).toMatchObject({ url: HOOK, enabled: true })
  })

  it('文件不存在 → 同样是服务端缺省', async () => {
    const { mgr } = fakeConn(null)
    expect((await readRemoteNotifySettings(mgr, 'c1')).events).toEqual(ALL_ON)
  })

  it('部分缺键 / 非布尔 → 缺的键按服务端缺省补；显式保存的布尔值不动', async () => {
    const { mgr } = fakeConn({ events: { awaiting: false, stop: 'yes' } })
    expect((await readRemoteNotifySettings(mgr, 'c1')).events).toEqual({
      awaiting: false,
      stop: true,
      stopFailure: true,
      exit: true
    })
    const saved = { awaiting: true, stop: false, stopFailure: false, exit: true }
    const second = fakeConn({ events: { ...saved } })
    expect((await readRemoteNotifySettings(second.mgr, 'c1')).events).toEqual(saved)
  })

  it('写入：缺 events 段时只改一项，其余按服务端缺省补齐——页面显示什么、写出去的就是什么；其它段保留', async () => {
    const { mgr, file } = fakeConn({ url: HOOK, enabled: true, answer: { enabled: false, ttlSec: 900 } })
    const next = await writeRemoteNotifyEvents(mgr, 'c1', { stop: false })
    expect(next).toEqual({ awaiting: true, stop: false, stopFailure: true, exit: true })
    expect(file()?.['events']).toEqual(next)
    expect(file()?.['url']).toBe(HOOK)
    expect(file()?.['answer']).toEqual({ enabled: false, ttlSec: 900 })
  })

  it('normalizeEventFlags 的缺省可注入；不传时仍是客户端缺省（本机路径不受影响）', () => {
    expect(normalizeEventFlags(undefined, ALL_ON)).toEqual(ALL_ON)
    expect(normalizeEventFlags({ stop: 'yes', exit: false }, ALL_ON)).toEqual({
      awaiting: true,
      stop: true,
      stopFailure: true,
      exit: false
    })
    expect(normalizeEventFlags(undefined)).toEqual(DEFAULT_EVENT_FLAGS)
  })
})
