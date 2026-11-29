import type { DesktopNotifyFlags } from './types'

/**
 * v2.3.0 桌面提醒开关的单一事实源（确认单 1.17=A）。
 *
 * 与 webhook 推送的 `NotifyEventFlags` 相互独立（推送缺省自 v2.3.0 起为 等待答复开、进程退出开、
 * 每轮完成关、异常结束关）：桌面提醒是「人在电脑前、但在看别的任务」时的补位通道——
 * 完成类每轮都弹很吵，默认关；待答复与异常结束默认开。
 * `types.ts` 保持纯类型模块，故本函数放在这里；main（settings-store）与 renderer 共用。
 */

const FLAGS_KEYS = ['awaiting', 'stop', 'stopFailure', 'exit'] as const

export function defaultDesktopNotifyFlags(): DesktopNotifyFlags {
  return { awaiting: true, stop: false, stopFailure: true, exit: false }
}

/**
 * 把已存值与缺省值合并：逐字段取布尔，缺失或非法的字段回缺省。
 * 存储语义是「缺省不落键」，所以消费点一律经此取值，不直接读可选字段。
 */
export function resolveDesktopNotifyFlags(stored: unknown): DesktopNotifyFlags {
  const base = defaultDesktopNotifyFlags()
  if (typeof stored !== 'object' || stored === null) return base
  const rec = stored as Record<string, unknown>
  const out: DesktopNotifyFlags = { ...base }
  for (const key of FLAGS_KEYS) {
    if (typeof rec[key] === 'boolean') out[key] = rec[key] as boolean
  }
  return out
}

/** 已存值是否可解析出至少一个合法开关（非对象整体丢弃；部分非法字段由 resolve 回缺省） */
export function isDesktopNotifyFlagsLike(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}
