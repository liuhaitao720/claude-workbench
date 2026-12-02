/**
 * 请求级采样键（2026-12-02）：用量来自 2s 轮询尾读，同一请求会在 jsonl 里写多条带 usage 的记录
 * （Claude 同一 message.id 按 apiBlockIndex 拆分；CodeBuddy 同一 messageId 多步）。
 * 若按日志行观察，同一请求会被反复喂入 TokenGovernor，污染基线并重复触发压缩/交接。
 * 故按 msgId 语义去重：优先取解析后的 id 字段，缺失时对原始行做 FNV-1a 短哈希兜底。
 */
export function usageSampleKey(line: string, ...ids: Array<unknown>): string {
  for (const id of ids) {
    if (typeof id === 'string' && id !== '') return id
  }
  let h = 2166136261
  for (let i = 0; i < line.length; i++) {
    h ^= line.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return `hash:${(h >>> 0).toString(36)}`
}
