import { deflateSync } from 'node:zlib'

/**
 * v2.3.0 两态托盘图标（确认单 1.32；OA-2 的取值：角标图以 PNG 内嵌源码——不新增资源文件、
 * 不改打包配置）。纯模块，不 import electron：像素可被单测直接断言。
 *
 * - `pickTrayIcon(awaiting)`：awaiting > 0 → 红点角标图（红圆面 + 白色感叹号，与 renderer 的
 *   待答复形状同义）；否则 → 既有占位图。两态而非数字角标（数字需要多套 DPI 图标）。
 * - 角标图在模块加载时由纯函数生成：像素矩阵 → PNG（8 位 RGBA、非隔行、每行 filter 0）。
 * - 尺寸与既有占位图一致（32x32）。Windows 通知区图标在 100% / 150% / 200% 缩放下约为
 *   16 / 24 / 32 逻辑像素：32px 源图在 200% 下 1:1 显示，其余由 shell 缩小；没有提供 @2x
 *   表示，更高缩放下的清晰度留待实机验证（确认单 §10 #8）。
 * - 不用 `app.setBadgeCount`：仅 macOS 生效，超出本单平台范围。
 */

export const TRAY_BADGE_SIZE = 32

/**
 * 32x32 占位图标（base64 内嵌，深底+中央亮块的最小可辨识图样）——正式图标后续替换。
 * 走 data URL 形式避免引入资源文件与打包配置改动。v0.5⑥ 起在 tray.ts；v2.3.0 因为
 * `pickTrayIcon(0)` 要返回它而挪到这里（tray.ts 仍拿它当图标链的末位回退）。
 */
export const PLACEHOLDER_ICON_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAOklEQVR4nO3OMQ0AIAwAsOlCAgbQPjXDBGGQ9OjfmCOrUwgIPBvIVUcJCAgICAgICAj8F7hFQKA9sAFuo7i3xTxl/gAAAABJRU5ErkJggg=='

/** 圆面红（= renderer 的 `--dot-await`）与感叹号白 */
const BADGE_RED = [0xf8, 0x51, 0x49] as const
const BADGE_WHITE = [0xff, 0xff, 0xff] as const

/** 每个像素边的子采样数：圆边抗锯齿 = 落在圆内的子样本占比（16 级 alpha） */
const SUPERSAMPLE = 4

/**
 * 感叹号：竖条 x∈[14,18) y∈[6,18)，圆点 x∈[14,18) y∈[22,26)（32px 坐标）。
 * 边缘全部落在偶数像素上——100% 缩放下被 shell 2:1 缩成 16px 时仍是整像素（2x6 竖条 + 2x2 圆点）。
 */
function onExclamationMark(x: number, y: number): boolean {
  if (x < 14 || x >= 18) return false
  return (y >= 6 && y < 18) || (y >= 22 && y < 26)
}

/** 角标图像素（RGBA，行优先）：圆心在图中央、直径 28（四周留 2px 透明边） */
function renderBadgeRgba(): Uint8Array {
  const size = TRAY_BADGE_SIZE
  const center = size / 2
  const radius = size / 2 - 2
  const rgba = new Uint8Array(size * size * 4)
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let covered = 0
      for (let sy = 0; sy < SUPERSAMPLE; sy++) {
        for (let sx = 0; sx < SUPERSAMPLE; sx++) {
          const dx = x + (sx + 0.5) / SUPERSAMPLE - center
          const dy = y + (sy + 0.5) / SUPERSAMPLE - center
          if (dx * dx + dy * dy <= radius * radius) covered += 1
        }
      }
      if (covered === 0) continue // 圆外：保持全透明
      const [r, g, b] = onExclamationMark(x, y) ? BADGE_WHITE : BADGE_RED
      const i = (y * size + x) * 4
      rgba[i] = r
      rgba[i + 1] = g
      rgba[i + 2] = b
      rgba[i + 3] = Math.round((covered / (SUPERSAMPLE * SUPERSAMPLE)) * 255)
    }
  }
  return rgba
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/** CRC-32 查找表（PNG 规范多项式 0xedb88320） */
const CRC_TABLE = new Uint32Array(256).map((_, n) => {
  let value = n
  for (let k = 0; k < 8; k++) value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
  return value >>> 0
})

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

/** 单个 chunk：长度(4) + 类型(4) + 数据 + CRC(4)；CRC 覆盖类型与数据 */
function pngChunk(type: string, data: Buffer): Buffer {
  const chunk = Buffer.alloc(12 + data.length)
  chunk.writeUInt32BE(data.length, 0)
  chunk.write(type, 4, 4, 'ascii')
  data.copy(chunk, 8)
  chunk.writeUInt32BE(crc32(chunk.subarray(4, 8 + data.length)), 8 + data.length)
  return chunk
}

/** 正方形 8 位 RGBA 像素矩阵 → PNG（每行前置 filter 0，整体 zlib 压缩） */
function encodePngRgba(size: number, rgba: Uint8Array): Buffer {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8 // 位深
  ihdr[9] = 6 // 颜色类型：RGBA
  // ihdr[10..12] = 0：压缩 / 滤波方法 / 非隔行
  const stride = size * 4
  const raw = Buffer.alloc((stride + 1) * size) // 滤波类型字节缺省即 0（None）
  for (let y = 0; y < size; y++) {
    Buffer.from(rgba.buffer, rgba.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1)
  }
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0))
  ])
}

const BADGE_ICON_DATA_URL = `data:image/png;base64,${encodePngRgba(TRAY_BADGE_SIZE, renderBadgeRgba()).toString('base64')}`

/** 两态取图：awaiting > 0 → 红点角标图；否则 → 既有占位图 */
export function pickTrayIcon(awaiting: number): string {
  return awaiting > 0 ? BADGE_ICON_DATA_URL : PLACEHOLDER_ICON_DATA_URL
}
