import './test-setup'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { CwbApiMock } from './test-helpers'
import type { AppSettings } from '../../shared/types'
import { App } from './App'
import { installCwbMock, makeProject } from './test-helpers'
import { useAppStore } from './store'

/**
 * v1.4.2：关于并入设置中心（用户指令「合并关于和设置这 2 个弹窗」）。
 * 独立 AboutDialog 下线——应用身份信息成为设置中心左栏末项「关于」分类。
 * v1.2.2：侧栏 ⓘ 入口删除（用户指令「版本后面只保留 Skills 和设置」）——
 * 「关于」现在唯一入口是设置左栏；「应用更新」也并进同一分类（身份+更新同页）。
 */

const project = makeProject({ id: 'pa', name: 'AboutProj' })

beforeEach(() => {
  useAppStore.setState({
    projects: [],
    tasks: [],
    selectedProjectId: null,
    openTaskIds: [],
    activeTaskId: null,
    skillsOpen: false,
    settingsOpen: false,
    uiSettings: {}
  })
})
afterEach(() => {
  vi.restoreAllMocks()
  cleanup()
})

async function renderApp(appSettings?: Partial<AppSettings>): Promise<CwbApiMock> {
  const api = installCwbMock({ projects: [project], appSettings })
  render(<App />)
  await waitFor(() => expect(document.querySelector('li[data-project-id="pa"]')).toBeDefined())
  return api
}

/** 经设置弹窗进「关于」分类（v1.2.2 起无 ⓘ 直达入口） */
async function openAbout(): Promise<ReturnType<typeof within>> {
  fireEvent.click(screen.getByRole('button', { name: '设置' }))
  const dialog = await screen.findByRole('dialog', { name: '设置' })
  const s = within(dialog)
  fireEvent.click(s.getByRole('button', { name: /^关于/ }))
  return s
}

describe('关于并入设置中心（v1.2.2：侧栏只留 Skills / 设置）', () => {
  it('侧栏头部只剩设置一个图标按钮（v2.0.1 Skills 按用户指令移除；无关于入口）', async () => {
    await renderApp()
    const header = document.querySelector('.sidebar-header') as HTMLElement
    const group = header.querySelector('.sidebar-icon-group') as HTMLElement
    const buttons = Array.from(group.querySelectorAll('button')) as HTMLElement[]
    expect(buttons.map((b) => b.dataset.icon)).toEqual(['settings']) // v2.0.1：skills 移除
    // SVG 真实渲染（常用线型图标：拼图 / 齿轮）
    expect(buttons[0]!.querySelector('svg')).not.toBeNull() // ⚙ 内联 SVG
    expect(screen.queryByRole('button', { name: /关于 SSH Workbench/ })).toBeNull()
  })

  it('折叠态 rail 底部同样没有 ⓘ（v2.0.1 起只剩 ⚙）', async () => {
    await renderApp()
    fireEvent.keyDown(window, { key: 'b', ctrlKey: true }) // 折叠走 Ctrl+B
    const rail = document.querySelector('.sidebar-rail') as HTMLElement
    expect(within(rail).queryByTitle(/关于/)).toBeNull()
    expect(within(rail).queryByTitle('Skills 管理')).toBeNull() // v2.0.1：skills 移除
    expect(within(rail).getByTitle('设置')).toBeDefined()
  })

  it('设置左栏「关于」分类：应用名 / 版本 / 作者 / MIT + 应用更新区，且是唯一弹窗', async () => {
    await renderApp()
    const s = await openAbout()
    expect(s.getByRole('button', { name: /^关于/ }).getAttribute('aria-current')).toBe('true')
    expect(s.getByText('SSH Workbench')).toBeDefined()
    expect(s.getByText(/版本 v2\.4\.1/)).toBeDefined()
    expect(s.getByText('作者 Liu Haitao')).toBeDefined()
    expect(s.getByText('MIT')).toBeDefined() // 许可证链接锚点
    // v1.2.2：应用更新并进来（左栏不再有单独的「应用更新」导航项）
    expect(s.getByText('应用更新')).toBeDefined() // 内容区的分组小标题
    expect(s.getByRole('button', { name: '检查更新' })).toBeDefined()
    expect(s.getByRole('checkbox', { name: '有新版本时自动升级' })).toBeDefined()
    expect(s.queryByRole('button', { name: /^应用更新/ })).toBeNull() // 左栏导航项已合并
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
  })

  it('关于页版本号后用链接打开随版本发布的内置使用帮助', async () => {
    await renderApp()
    const s = await openAbout()
    fireEvent.click(s.getByRole('button', { name: '使用帮助' }))
    const help = await screen.findByRole('dialog', { name: '使用帮助' })
    expect(within(help).getByText(/测试内容/)).toBeDefined()
    fireEvent.click(within(help).getByRole('button', { name: '关闭' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '使用帮助' })).toBeNull())
  })

  it('侧栏显示 v2.1.1 纯文本版本号（不可点）', async () => {
    await renderApp()
    expect(document.querySelector('.version-text')?.textContent).toContain('v2.4.1')
    expect(screen.queryByRole('button', { name: /^v1\./ })).toBeNull()
  })

  it('⚙ 从「外观」进；左栏可按分类切换（关于 ↔ 外观 同一弹窗）', async () => {
    await renderApp()
    fireEvent.click(screen.getByRole('button', { name: '设置' }))
    const dialog = await screen.findByRole('dialog', { name: '设置' })
    const s = within(dialog)
    expect(s.getByRole('button', { name: /^通用/ }).getAttribute('aria-current')).toBe('true')

    fireEvent.click(s.getByRole('button', { name: /^关于/ }))
    expect(s.getByText(/版本 v2\.4\.1/)).toBeDefined()
    expect(s.getByRole('button', { name: /^关于/ }).getAttribute('aria-current')).toBe('true')

    fireEvent.click(s.getByRole('button', { name: /^通用/ }))
    expect(s.queryByText(/版本 v2\.4\.1/)).toBeNull() // 关于分类内容随切换卸载
    expect(s.getByRole('radiogroup', { name: '界面主题' })).toBeDefined()
  })

  it('关闭按钮收掉整个设置弹窗（关于页不再有「打开设置」这种内部跳转）', async () => {
    await renderApp()
    const s = await openAbout()
    expect(s.queryByRole('button', { name: '打开设置' })).toBeNull()
    fireEvent.click(s.getByRole('button', { name: '关闭' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '设置' })).toBeNull())
  })
})