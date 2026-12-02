import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AppSettings } from '../../shared/types'
import { AppSettingsStore } from '../settings-store'

/**
 * v0.9/v1.2.0 应用设置（userData/settings.json）：默认值、patch 合并落盘、
 * language 往返（main 侧托盘/退出确认文案语言的事实源）、onChange 旁路。
 */

describe('AppSettingsStore', () => {
  let dir: string
  let file: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cwb-settings-'))
    file = join(dir, 'settings.json')
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('文件缺失 → 默认值（托盘常驻 / 不自启 / 中文）', () => {
    const store = new AppSettingsStore(file)
    expect(store.get()).toEqual({ closeToTray: true, launchAtLogin: false, language: 'zh', autoUpdate: false })
  })

  it('patch 合并并落盘；再次 load 读回（含 language）', () => {
    const store = new AppSettingsStore(file)
    store.set({ language: 'en' })
    store.set({ launchAtLogin: true })
    const saved = JSON.parse(readFileSync(file, 'utf8')) as AppSettings
    expect(saved).toEqual({ closeToTray: true, launchAtLogin: true, language: 'en', autoUpdate: false })
    // 新实例（等价于重启）读回同一组值
    expect(new AppSettingsStore(file).get()).toEqual({
      closeToTray: true,
      launchAtLogin: true,
      language: 'en',
      autoUpdate: false
    })
  })

  it('损坏文件/非法 language → 回落默认（不抛）', () => {
    writeFileSync(file, '{ not json')
    expect(new AppSettingsStore(file).get().language).toBe('zh')
    writeFileSync(file, JSON.stringify({ language: 'fr', closeToTray: 'yes' }))
    expect(new AppSettingsStore(file).get()).toEqual({
      closeToTray: true,
      launchAtLogin: false,
      language: 'zh',
      autoUpdate: false
    })
  })

  it('onChange 旁路：每次 set 收到全量设置（托盘语言刷新用）', () => {
    const onChange = vi.fn()
    const store = new AppSettingsStore(file, onChange)
    store.set({ language: 'en' })
    expect(onChange).toHaveBeenCalledWith({ closeToTray: true, launchAtLogin: false, language: 'en', autoUpdate: false })
  })

  it('get() 返回副本（调用方改动不污染缓存）', () => {
    const store = new AppSettingsStore(file)
    const a = store.get()
    a.language = 'en'
    expect(store.get().language).toBe('zh')
  })
})

/**
 * v2.3.0 桌面提醒开关（契约 C-14）：白名单补键、写后读回、非法回缺省。
 * 关键约束——「缺省不落键」：文件没有该键时 get() 不得物化默认对象，否则上面 5 处
 * 精确 toEqual 的既有用例会红；缺省值由消费点经 defaultDesktopNotifyFlags() 兜底。
 */
describe('AppSettingsStore · v2.3.0 desktopNotify', () => {
  let dir: string
  let file: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cwb-settings-dn-'))
    file = join(dir, 'settings.json')
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('缺省不落键：文件无 desktopNotify 时 get() 不含该键', () => {
    const settings = new AppSettingsStore(file).get()
    expect('desktopNotify' in settings).toBe(false)
  })

  it('写后读回：set 携带 desktopNotify → 落盘 → 新实例读回同值', () => {
    const store = new AppSettingsStore(file)
    const flags = { awaiting: false, stop: true, stopFailure: false, exit: true }
    expect(store.set({ desktopNotify: flags }).desktopNotify).toEqual(flags)
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ desktopNotify: flags })
    expect(new AppSettingsStore(file).get().desktopNotify).toEqual(flags)
  })

  it('非法字段逐字段回缺省；非对象整体丢弃（不落键）', () => {
    writeFileSync(file, JSON.stringify({ desktopNotify: { awaiting: 'yes', stop: true } }))
    expect(new AppSettingsStore(file).get().desktopNotify).toEqual({
      awaiting: true,
      stop: true,
      stopFailure: true,
      exit: false
    })
    writeFileSync(file, JSON.stringify({ desktopNotify: 'garbage' }))
    expect('desktopNotify' in new AppSettingsStore(file).get()).toBe(false)
  })

  it('set 对 desktopNotify 归一：脏值不原样落盘', () => {
    const store = new AppSettingsStore(file)
    store.set({ desktopNotify: { awaiting: 1, stop: false, stopFailure: true } as never })
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({
      desktopNotify: { awaiting: true, stop: false, stopFailure: true, exit: false }
    })
  })
})

/** v2.4.0 上下文窗口配置：缺省不落键、写后读回、非法值归一为 200k */
describe('AppSettingsStore · contextWindowTokens', () => {
  let dir: string
  let file: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cwb-settings-window-'))
    file = join(dir, 'settings.json')
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  it('缺省不落键（既有精确 toEqual 用例不受影响）', () => {
    expect('contextWindowTokens' in new AppSettingsStore(file).get()).toBe(false)
  })

  it('写后读回：1M 窗口落盘并由新实例读回（等价重启）', () => {
    const store = new AppSettingsStore(file)
    expect(store.set({ contextWindowTokens: 1_000_000 }).contextWindowTokens).toBe(1_000_000)
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ contextWindowTokens: 1_000_000 })
    expect(new AppSettingsStore(file).get().contextWindowTokens).toBe(1_000_000)
  })

  it('非法值（越界/非数字）归一为缺省 200k，不原样落盘', () => {
    writeFileSync(file, JSON.stringify({ contextWindowTokens: 100 }))
    expect(new AppSettingsStore(file).get().contextWindowTokens).toBe(200_000)
    const store = new AppSettingsStore(file)
    store.set({ contextWindowTokens: -1 })
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ contextWindowTokens: 200_000 })
  })

  // v2.4.2「仅压缩不交接」：缺省不落键=false，非法值回缺省，合法值往返
  it('compactOnly 持久化：缺省 false；非法值忽略；true 重启可读回', () => {
    const store = new AppSettingsStore(file)
    expect(store.get().compactOnly).toBeUndefined()
    store.set({ compactOnly: true })
    expect(new AppSettingsStore(file).get().compactOnly).toBe(true)
    writeFileSync(file, JSON.stringify({ compactOnly: 'yes' }))
    expect(new AppSettingsStore(file).get().compactOnly).toBeUndefined()
  })
})