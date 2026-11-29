import { inflateSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { PLACEHOLDER_ICON_DATA_URL, TRAY_BADGE_SIZE, pickTrayIcon } from '../tray-badge'

/**
 * v2.3.0 两态托盘角标（确认单 1.32 / OA-2）：角标图由纯函数在模块加载时生成（PNG 内嵌源码，
 * 不新增资源文件、不改打包配置）。像素断言走测试自带的独立 PNG 解码器（逐 chunk 复核 CRC →
 * inflate → 去滤波），期望值写死为「具体坐标上的具体颜色」——不拿模块自己的像素矩阵当期望值，
 * 取色或编码错了这里会红。
 */

const DATA_URL_PREFIX = 'data:image/png;base64,'

/** 圆面红（同 renderer `--dot-await`）与感叹号白 */
const RED = [0xf8, 0x51, 0x49, 0xff]
const WHITE = [0xff, 0xff, 0xff, 0xff]

interface Ihdr {
  width: number
  height: number
  bitDepth: number
  colorType: number
  interlace: number
}

interface DecodedPng {
  ihdr: Ihdr
  chunkTypes: string[]
  /** [r, g, b, a]（0–255） */
  pixel(x: number, y: number): number[]
}

/** PNG 规范的 CRC-32（测试侧独立实现，用来复核每个 chunk 的 CRC） */
function crc32(bytes: Uint8Array): number {
  let value = 0xffffffff
  for (const byte of bytes) {
    value ^= byte
    for (let k = 0; k < 8; k++) value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
  }
  return (value ^ 0xffffffff) >>> 0
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c
}

/** 独立解码 `data:image/png;base64,` URL（仅支持 8 位 RGBA、非隔行——本模块与占位图的规格） */
function decodeDataUrl(dataUrl: string): DecodedPng {
  expect(dataUrl.startsWith(DATA_URL_PREFIX)).toBe(true)
  const png = Buffer.from(dataUrl.slice(DATA_URL_PREFIX.length), 'base64')
  // PNG 签名：89 50 4E 47 0D 0A 1A 0A
  expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

  const chunkTypes: string[] = []
  let ihdr: Ihdr | null = null
  const idat: Buffer[] = []
  for (let offset = 8; offset < png.length; ) {
    const length = png.readUInt32BE(offset)
    const type = png.subarray(offset + 4, offset + 8).toString('ascii')
    const data = png.subarray(offset + 8, offset + 8 + length)
    // 每个 chunk 的 CRC 覆盖 type + data
    expect(crc32(png.subarray(offset + 4, offset + 8 + length))).toBe(png.readUInt32BE(offset + 8 + length))
    chunkTypes.push(type)
    if (type === 'IHDR') {
      ihdr = {
        width: data.readUInt32BE(0),
        height: data.readUInt32BE(4),
        bitDepth: data[8],
        colorType: data[9],
        interlace: data[12]
      }
    } else if (type === 'IDAT') {
      idat.push(data)
    }
    offset += 12 + length
  }
  if (ihdr === null) throw new Error('IHDR chunk missing')

  const { width, height } = ihdr
  const bytesPerPixel = 4
  const stride = width * bytesPerPixel
  const raw = inflateSync(Buffer.concat(idat))
  // 每行 = 1 字节滤波类型 + width*4 字节像素
  expect(raw.length).toBe((stride + 1) * height)
  const pixels = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]
    for (let i = 0; i < stride; i++) {
      const a = i >= bytesPerPixel ? pixels[y * stride + i - bytesPerPixel] : 0
      const b = y > 0 ? pixels[(y - 1) * stride + i] : 0
      const c = i >= bytesPerPixel && y > 0 ? pixels[(y - 1) * stride + i - bytesPerPixel] : 0
      const v = raw[y * (stride + 1) + 1 + i]
      const unfiltered =
        filter === 0
          ? v
          : filter === 1
            ? v + a
            : filter === 2
              ? v + b
              : filter === 3
                ? v + ((a + b) >> 1)
                : v + paeth(a, b, c)
      pixels[y * stride + i] = unfiltered & 255
    }
  }
  return {
    ihdr,
    chunkTypes,
    pixel: (x, y) => [...pixels.subarray((y * width + x) * bytesPerPixel, (y * width + x) * bytesPerPixel + 4)]
  }
}

describe('pickTrayIcon（两态取图）', () => {
  it('awaiting === 0（及负数 / NaN）→ 既有占位图', () => {
    expect(pickTrayIcon(0)).toBe(PLACEHOLDER_ICON_DATA_URL)
    expect(pickTrayIcon(-1)).toBe(PLACEHOLDER_ICON_DATA_URL)
    expect(pickTrayIcon(Number.NaN)).toBe(PLACEHOLDER_ICON_DATA_URL)
  })

  it('awaiting > 0 → 角标图：PNG data URL，与占位图不同，且与具体数值无关（两态而非数字角标）', () => {
    const badge = pickTrayIcon(1)
    expect(badge.startsWith(DATA_URL_PREFIX)).toBe(true)
    expect(badge).not.toBe(PLACEHOLDER_ICON_DATA_URL)
    expect(pickTrayIcon(2)).toBe(badge)
    expect(pickTrayIcon(99)).toBe(badge)
  })

  it('awaiting > 0 与 === 0 是两张不同的图：占位图四角不透明，角标图四角透明', () => {
    const placeholder = decodeDataUrl(pickTrayIcon(0))
    const badge = decodeDataUrl(pickTrayIcon(1))
    expect(placeholder.pixel(0, 0)[3]).toBe(255)
    for (const [x, y] of [
      [0, 0],
      [TRAY_BADGE_SIZE - 1, 0],
      [0, TRAY_BADGE_SIZE - 1],
      [TRAY_BADGE_SIZE - 1, TRAY_BADGE_SIZE - 1]
    ]) {
      expect(badge.pixel(x, y)).toEqual([0, 0, 0, 0])
    }
  })
})

describe('角标图（像素级）', () => {
  // 惰性 + 记忆：解码失败只红对应的用例（不在 describe 收集期抛出）
  let cache: DecodedPng | null = null
  const badge = (): DecodedPng => (cache ??= decodeDataUrl(pickTrayIcon(1)))

  it('PNG 签名 + IHDR：32x32、8 位 RGBA、非隔行——与既有占位图同规格同尺寸', () => {
    const placeholder = decodeDataUrl(PLACEHOLDER_ICON_DATA_URL)
    expect(badge().ihdr).toEqual({
      width: TRAY_BADGE_SIZE,
      height: TRAY_BADGE_SIZE,
      bitDepth: 8,
      colorType: 6,
      interlace: 0
    })
    // 尺寸与既有占位图一致
    expect(placeholder.ihdr.width).toBe(TRAY_BADGE_SIZE)
    expect(placeholder.ihdr.height).toBe(TRAY_BADGE_SIZE)
    expect(badge().chunkTypes[0]).toBe('IHDR')
    expect(badge().chunkTypes.at(-1)).toBe('IEND')
    expect(badge().chunkTypes).toContain('IDAT')
  })

  it('圆面是纯色不透明红（感叹号之外的圆内像素）', () => {
    // (cx, cy) = (16, 16)，半径 14：这些点都在圆内且不在感叹号上
    for (const [x, y] of [
      [8, 16],
      [24, 16],
      [16, 3],
      [16, 28],
      [10, 10],
      [21, 21],
      [16, 20] // 竖条与圆点之间的空隙
    ]) {
      expect(badge().pixel(x, y), `(${x}, ${y})`).toEqual(RED)
    }
  })

  it('感叹号是纯色不透明白：竖条 4x12 + 圆点 4x4', () => {
    for (const [x, y] of [
      [14, 6], // 竖条左上
      [16, 8],
      [15, 12],
      [16, 16],
      [17, 17], // 竖条右下
      [14, 22], // 圆点左上
      [16, 23],
      [17, 25] // 圆点右下
    ]) {
      expect(badge().pixel(x, y), `(${x}, ${y})`).toEqual(WHITE)
    }
  })

  it('圆边抗锯齿：边缘像素半透明且颜色仍是圆面红（不是黑边）', () => {
    for (const [x, y] of [
      [11, 2],
      [20, 2],
      [11, 29],
      [20, 29]
    ]) {
      const [r, g, b, a] = badge().pixel(x, y)
      expect([r, g, b], `(${x}, ${y}) rgb`).toEqual([0xf8, 0x51, 0x49])
      expect(a, `(${x}, ${y}) alpha`).toBeGreaterThan(0)
      expect(a, `(${x}, ${y}) alpha`).toBeLessThan(255)
    }
  })

  it('整图只有两种颜色：每个非透明像素不是圆面红就是白（无杂色、无黑边）', () => {
    const sameRgb = (p: number[], c: number[]): boolean => p[0] === c[0] && p[1] === c[1] && p[2] === c[2]
    const offenders: string[] = []
    let opaque = 0
    let white = 0
    for (let y = 0; y < TRAY_BADGE_SIZE; y++) {
      for (let x = 0; x < TRAY_BADGE_SIZE; x++) {
        const p = badge().pixel(x, y)
        if (p[3] === 0) continue
        if (p[3] === 255) opaque++
        if (sameRgb(p, WHITE)) white++
        if (!sameRgb(p, RED) && !sameRgb(p, WHITE)) offenders.push(`(${x}, ${y})=${p.join(',')}`)
      }
    }
    expect(offenders).toEqual([])
    // 圆面有实打实的面积（不是只剩一圈边）；感叹号 4x12 + 4x4 = 64 个白点
    expect(opaque).toBeGreaterThan(500)
    expect(white).toBe(64)
  })
})
