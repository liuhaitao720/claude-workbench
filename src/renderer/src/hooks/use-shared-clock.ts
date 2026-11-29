import { useSyncExternalStore } from 'react'

/**
 * v2.3.0 共享时钟（确认单 6.9；契约 C-10）。
 *
 * 此前每个 TaskStatusDot 自带一个 1 秒 setInterval——任务一多，定时器数量随行数线性增长。
 * 这里按间隔时长分桶：同间隔的全部订阅者共用一个定时器，最后一个订阅者退订时定时器清掉
 * （桶本身保留，再次订阅时复用——订阅函数必须是稳定引用，否则 React 每次重渲染都会
 * 退订再订阅，把桶拆掉重建）。返回值是随每次 tick 递增的版本号：
 *   const tick = useSharedClock(1000)   // tick 变化即触发重渲染
 * 消费点仍应按需订阅（例如仅 running 且没有活动态条目时才订阅）——
 * 用条件渲染两个组件（一个订阅、一个不订阅）来切换，而不是条件调用 hook。
 */

type Unsubscribe = () => void

interface ClockBucket {
  intervalMs: number
  version: number
  timer: ReturnType<typeof setInterval> | null
  listeners: Set<() => void>
  /** 稳定引用：随桶创建一次，供 useSyncExternalStore 复用 */
  subscribe: (cb: () => void) => Unsubscribe
}

const buckets = new Map<number, ClockBucket>()

function fire(bucket: ClockBucket): void {
  bucket.version += 1
  for (const listener of bucket.listeners) listener()
}

function bucketFor(intervalMs: number): ClockBucket {
  let bucket = buckets.get(intervalMs)
  if (bucket === undefined) {
    bucket = { intervalMs, version: 0, timer: null, listeners: new Set(), subscribe: () => () => {} }
    const b = bucket
    b.subscribe = (cb: () => void): Unsubscribe => {
      b.listeners.add(cb)
      if (b.timer === null) b.timer = setInterval(() => fire(b), b.intervalMs)
      return () => {
        b.listeners.delete(cb)
        if (b.listeners.size === 0 && b.timer !== null) {
          clearInterval(b.timer)
          b.timer = null
        }
      }
    }
    buckets.set(intervalMs, bucket)
  }
  return bucket
}

/** 当前存活（有订阅者、定时器在跑）的定时器桶数（诊断 / 测试用） */
export function clockBucketCount(): number {
  let n = 0
  for (const bucket of buckets.values()) {
    if (bucket.timer !== null) n += 1
  }
  return n
}

export function useSharedClock(intervalMs: number): number {
  const bucket = bucketFor(intervalMs)
  return useSyncExternalStore(bucket.subscribe, () => bucket.version, () => 0)
}
