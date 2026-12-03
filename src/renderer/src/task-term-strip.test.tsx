// 第 2 步 W4+ 任务终端上下文条（确认单 4.1–4.4；v2.11 简化：当前模型显示 + 「切换」按钮 + 探测模型直选）
import './test-setup'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { installCwbMock, makeConnection, makeProject, makeTask } from './test-helpers'
import { useAppStore } from './store'
import { App } from './App'
import { computeXferPosBesideFiles } from './components/TaskTermStrip'

const pLocal = makeProject({ id: 'pl', name: '本地', dir: 'D:\\proj-1' })
const pRemote = makeProject({ id: 'pr', name: '远程', dir: '/home/dev/app', connectionId: 'c1' })
const conn1 = makeConnection({ id: 'c1', name: 'VM-Dev' })

afterEach(() => {
  cleanup()
  window.localStorage.removeItem('cwb-files-cleared-v1')
  useAppStore.setState({
    usageByTask: {},
    uiSettings: {},
    activeTaskId: null,
    openTaskIds: [],
    tasks: [],
    termLocals: [],
    activeTermLocalId: null,
    sshActive: false,
    sshConsoleCid: null,
    gitActive: false,
    gitPanel: null,
    reviewActive: false
  })
})

function mountLocalTask(): ReturnType<typeof installCwbMock> {
  const api = installCwbMock({ projects: [pLocal], tasks: [makeTask({ id: 't1', projectId: 'pl', name: '一', status: 'running' })] })
  render(<App />)
  act(() => {
    useAppStore.setState({ activeTaskId: 't1', openTaskIds: ['t1'] })
  })
  return api
}

describe('第 2 步 W4+ 任务终端上下文条（确认单 4.1–4.4；v2.11 简化）', () => {
  it('上下文条：cwd + 当前使用的模型（初始「—」，快照回写后显实测模型）+ 占用百分比与 token 文字', async () => {
    mountLocalTask()
    const bar = await screen.findByTestId('task-ctxbar')
    expect(bar.textContent).toContain('D:\\proj-1')
    expect(screen.getByTestId('current-model').textContent).toBe('—')
    expect(screen.getByTestId('usage-text').textContent).toBe('—')
    act(() => {
      useAppStore.setState({ usageByTask: { t1: { tokens: 124_000, model: 'claude-sonnet' } } })
    })
    expect(screen.getByTestId('current-model').textContent).toBe('claude-sonnet')
    expect(screen.getByTestId('usage-text').textContent).toContain('62%')
    expect(screen.getByTestId('usage-text').textContent).toContain('124k/200k')
  })

  it('占用条按配置的窗口计算：1M 窗口下 124k 显示 12% 且分母为 1000k', async () => {
    installCwbMock({
      projects: [pLocal],
      tasks: [makeTask({ id: 't1', projectId: 'pl', name: '一', status: 'running' })],
      appSettings: { contextWindowTokens: 1_000_000 }
    })
    render(<App />)
    act(() => {
      useAppStore.setState({ activeTaskId: 't1', openTaskIds: ['t1'] })
    })
    await screen.findByTestId('task-ctxbar')
    await waitFor(() => expect(useAppStore.getState().uiSettings.contextWindowTokens).toBe(1_000_000))
    act(() => {
      useAppStore.setState({
        usageByTask: { t1: { tokens: 124_000, model: 'claude-sonnet' } }
      })
    })
    expect(await screen.findByTestId('usage-text')).toBeDefined()
    expect(screen.getByTestId('usage-text').textContent).toContain('124k/1000k')
    expect(screen.getByTestId('usage-text').textContent).toContain('12%')
  })

  it('当前模型缺实测时回退任务固定模型', async () => {
    installCwbMock({
      projects: [pLocal],
      tasks: [makeTask({ id: 't1', projectId: 'pl', name: '一', status: 'running', model: 'pinned-model' })]
    })
    render(<App />)
    act(() => {
      useAppStore.setState({ activeTaskId: 't1', openTaskIds: ['t1'] })
    })
    await screen.findByTestId('task-ctxbar')
    expect(screen.getByTestId('current-model').textContent).toBe('pinned-model')
  })

  it('当前模型按钮+值在按钮后；4 档=provider 配置 slotModels；下拉手动切换按钮=「切换」（2026-12-01 指令）', async () => {
    const api = mountLocalTask()
    vi.mocked(api.modelsDetectGet).mockResolvedValue({
      models: ['gateway-model-a', 'gateway-model-b'],
      slots: { opus: 'cfg-opus-1', sonnet: 'cfg-sonnet-1' },
      hasProvider: true,
      providerName: '网关'
    })
    const btn = await screen.findByTestId('model-btn')
    expect(btn.textContent).toContain('当前模型')
    // 当前值显示在按钮之后
    expect(btn.nextElementSibling?.getAttribute('data-testid')).toBe('current-model')
    fireEvent.click(btn)
    await waitFor(() => expect(api.modelsDetectGet).toHaveBeenCalled())
    // 4 档=provider 配置值（未配的档不渲染）
    await waitFor(() => expect(screen.getByTestId('model-slot-opus').textContent).toContain('cfg-opus-1'))
    expect(screen.getByTestId('model-slot-sonnet').textContent).toContain('cfg-sonnet-1')
    expect(screen.queryByTestId('model-slot-haiku')).toBeNull()
    fireEvent.click(screen.getByRole('menuitem', { name: /Opus/ }))
    expect(api.ptyWrite).toHaveBeenCalledWith('t1', '/model cfg-opus-1\r')
    // 下拉手动切换：按钮名=「切换」
    fireEvent.click(await screen.findByTestId('model-btn'))
    const select = await screen.findByTestId('model-select')
    fireEvent.change(select, { target: { value: 'gateway-model-b' } })
    fireEvent.click(within(screen.getByTestId('model-detect')).getByRole('button', { name: '切换' }))
    expect(api.ptyWrite).toHaveBeenCalledWith('t1', '/model gateway-model-b\r')
  })

  it('当前值匹配套装档位：显示「档位 · 模型名」', async () => {
    const api = mountLocalTask()
    // 轮询会回写 usage——让 usage 探针同值返回，防覆盖
    vi.mocked(api.taskUsageGet).mockResolvedValue({ tokens: 10, model: 'cfg-sonnet-1' })
    vi.mocked(api.modelsDetectGet).mockResolvedValue({
      models: [],
      slots: { sonnet: 'cfg-sonnet-1' },
      hasProvider: true
    })
    act(() => {
      useAppStore.setState({ usageByTask: { t1: { tokens: 10, model: 'cfg-sonnet-1' } } })
    })
    fireEvent.click(await screen.findByTestId('model-btn'))
    await waitFor(() => expect(screen.getByTestId('current-model').textContent).toContain('cfg-sonnet-1'))
  })

  it('无探测结果且无档位：浮层给设置中心探测引导', async () => {
    mountLocalTask()
    fireEvent.click(await screen.findByTestId('model-btn'))
    expect(await screen.findByText(/无探测结果/)).toBeDefined()
  })

  it('远程任务：占用显「—」且不轮询（4.2 随第 3 步发版）', async () => {
    const api = installCwbMock({
      projects: [pRemote],
      tasks: [makeTask({ id: 'tr', projectId: 'pr', name: '远', status: 'running' })],
      connections: [conn1]
    })
    render(<App />)
    act(() => {
      useAppStore.setState({ activeTaskId: 'tr', openTaskIds: ['tr'] })
    })
    await screen.findByTestId('task-ctxbar')
    expect(screen.getByTestId('usage-text').textContent).toBe('—')
    expect(api.taskUsageGet).not.toHaveBeenCalled()
  })

describe('交付清单浮层（2026-12-01 所有者指令：本机打开/目录；远程定位/下载/复制）', () => {
  it('本机：行=交付物+动作；打开/目录走 openLocalPath；底部打开项目目录', async () => {
    const api = mountLocalTask()
    vi.mocked(api.deliverablesGet).mockResolvedValue({
      files: [{ path: '/proj-x/dist/app.zip', label: 'zip' }],
      remote: false
    })
    fireEvent.click(await screen.findByTestId('files-btn'))
    await waitFor(() => expect(screen.getByTestId('deliverable-row').textContent).toContain('app.zip'))
    fireEvent.click(screen.getByRole('button', { name: '打开' }))
    expect(api.openLocalPath).toHaveBeenCalledWith('/proj-x/dist/app.zip')
    fireEvent.click(screen.getByRole('button', { name: '目录' }))
    expect(api.openLocalPath).toHaveBeenCalledWith('/proj-x/dist')
    fireEvent.click(screen.getByRole('button', { name: '打开项目目录' }))
    expect(api.openLocalPath).toHaveBeenCalledWith('D:\\proj-1')
  })

  it('远程：定位=定向开台到目录；下载=downloadRemoteFile；复制=剪贴板桥', async () => {
    const api = installCwbMock({
      projects: [pRemote],
      tasks: [makeTask({ id: 'tr', projectId: 'pr', name: '远', status: 'running' })],
      connections: [conn1]
    })
    vi.mocked(api.deliverablesGet).mockResolvedValue({
      files: [{ path: '/home/dev/app/release/a.zip' }],
      remote: true
    })
    render(<App />)
    act(() => {
      useAppStore.setState({ activeTaskId: 'tr', openTaskIds: ['tr'] })
    })
    fireEvent.click(await screen.findByTestId('files-btn'))
    await waitFor(() => expect(screen.getByTestId('deliverable-row')).toBeDefined())
    // 先验下载/复制（定位会切 SSH 前台，任务浮层随之卸载——最后验）
    fireEvent.click(screen.getByRole('button', { name: '下载' }))
    expect(api.downloadRemoteFile).toHaveBeenCalledWith('c1', '/home/dev/app/release/a.zip', 'a.zip')
    fireEvent.click(screen.getByRole('button', { name: '复制路径' }))
    expect(api.clipboardWriteText).toHaveBeenCalledWith('/home/dev/app/release/a.zip')
    fireEvent.click(screen.getByRole('button', { name: '定位' }))
    expect(useAppStore.getState().sshFollowDir).toMatchObject({
      connectionId: 'c1',
      path: '/home/dev/app/release'
    })
  })

  it('空清单：显示约定引导', async () => {
    const api = mountLocalTask()
    vi.mocked(api.deliverablesGet).mockResolvedValue({ files: [], remote: false })
    fireEvent.click(await screen.findByTestId('files-btn'))
    await waitFor(() => expect(screen.getByText(/deliverables\.json/)).toBeDefined())
  })

  // 2026-12-02 所有者指令：交付浮窗只展示设计文档/打包文件，源码与辅助脚本一律不展示
  it('过滤源码与辅助脚本：清单和会话写入都只留下设计文档/打包文件', async () => {
    const api = mountLocalTask()
    vi.mocked(api.deliverablesGet).mockResolvedValue({
      files: [
        { path: 'D:\\proj-1\\docs\\方案.md' },
        { path: 'D:\\proj-1\\dist\\app.zip' },
        { path: 'D:\\proj-1\\src\\main.ts' }
      ],
      remote: false,
      sessionWrites: [
        'D:\\proj-1\\design\\preview.html',
        'D:\\proj-1\\tools\\build.sh',
        'D:\\proj-1\\package.json'
      ]
    })
    fireEvent.click(await screen.findByTestId('files-btn'))
    await waitFor(() => expect(screen.getAllByTestId('deliverable-row')).toHaveLength(2))
    expect(screen.getAllByTestId('session-write-row')).toHaveLength(1)
    expect(screen.getByTestId('session-write-row').textContent).toContain('preview.html')
    expect(screen.queryByText(/main\.ts/)).toBeNull()
    expect(screen.queryByText(/build\.sh/)).toBeNull()
    expect(screen.queryByText(/package\.json/)).toBeNull()
  })

  it('清单全是源码时显示过滤提示，而非误报「无交付清单」', async () => {
    const api = mountLocalTask()
    vi.mocked(api.deliverablesGet).mockResolvedValue({
      files: [{ path: 'D:\\proj-1\\src\\main.ts' }],
      remote: false
    })
    fireEvent.click(await screen.findByTestId('files-btn'))
    await waitFor(() => expect(screen.getByText(/仅显示设计文档与打包文件/)).toBeDefined())
    expect(screen.queryByTestId('deliverable-row')).toBeNull()
  })

  // 2026-12-01 所有者反馈：代理只输出文件、未维护清单时，会话写入的文件也要可见
  it('会话写入：清单为空时列出本次会话写入的文件（本机打开动作）', async () => {
    const api = mountLocalTask()
    vi.mocked(api.deliverablesGet).mockResolvedValue({
      files: [],
      remote: false,
      sessionWrites: ['D:\\proj-1\\docs\\design\\accesscode-seed-flow-zh.html']
    })
    fireEvent.click(await screen.findByTestId('files-btn'))
    await waitFor(() => expect(screen.getByTestId('session-writes-head')).toBeDefined())
    // 2026-12-01 所有者反馈：首列仅显文件名，完整路径走 title
    const row = screen.getByTestId('session-write-row')
    expect(row.querySelector('.term-files-path')?.textContent).toBe('accesscode-seed-flow-zh.html')
    expect(row.querySelector('.term-files-path')?.getAttribute('title')).toBe(
      'D:\\proj-1\\docs\\design\\accesscode-seed-flow-zh.html'
    )
    fireEvent.click(screen.getByRole('button', { name: '打开' }))
    expect(api.openLocalPath).toHaveBeenCalledWith(
      'D:\\proj-1\\docs\\design\\accesscode-seed-flow-zh.html'
    )
  })

  it('会话写入：与清单重复的路径不重复显示', async () => {
    const api = mountLocalTask()
    vi.mocked(api.deliverablesGet).mockResolvedValue({
      files: [{ path: 'D:\\proj-1\\dist\\app.zip' }],
      remote: false,
      sessionWrites: ['D:\\proj-1\\dist\\app.zip', 'D:\\proj-1\\docs\\new.md']
    })
    fireEvent.click(await screen.findByTestId('files-btn'))
    await waitFor(() => expect(screen.getByTestId('session-write-row')).toBeDefined())
    const swRows = screen.getAllByTestId('session-write-row')
    expect(swRows).toHaveLength(1)
    expect(swRows[0]!.textContent).toContain('new.md')
  })

  it('复制路径：出现「已复制」提示并在 2s 后自动隐藏', async () => {
    const api = installCwbMock({
      projects: [pRemote],
      tasks: [makeTask({ id: 'tr', projectId: 'pr', name: '远', status: 'running' })],
      connections: [conn1]
    })
    vi.mocked(api.deliverablesGet).mockResolvedValue({
      files: [{ path: '/home/dev/app/release/a.zip' }],
      remote: true
    })
    render(<App />)
    act(() => {
      useAppStore.setState({ activeTaskId: 'tr', openTaskIds: ['tr'] })
    })
    fireEvent.click(await screen.findByTestId('files-btn'))
    await waitFor(() => expect(screen.getByTestId('deliverable-row')).toBeDefined())
    fireEvent.click(screen.getByRole('button', { name: '复制路径' }))
    expect(await screen.findByTestId('copied-hint')).toBeDefined()
    expect(screen.getByTestId('copied-hint').textContent).toBe('已复制')
    await waitFor(() => expect(screen.queryByTestId('copied-hint')).toBeNull(), { timeout: 4000 })
  })

  // 2026-12-01 所有者反馈：点下载后进度/结果直接显示在文件浮层下方
  it('下载进度与结果：浮层内显示传输行（进行中 %、完成后「完成」）', async () => {
    const api = installCwbMock({
      projects: [pRemote],
      tasks: [makeTask({ id: 'tr', projectId: 'pr', name: '远', status: 'running' })],
      connections: [conn1]
    })
    vi.mocked(api.deliverablesGet).mockResolvedValue({
      files: [{ path: '/home/dev/app/release/a.zip' }],
      remote: true
    })
    // 落单返回与后续进度事件同 id（去重后只一行）
    vi.mocked(api.downloadRemoteFile).mockResolvedValue({
      id: 't1',
      direction: 'download',
      name: 'a.zip',
      status: 'queued',
      transferredBytes: 0,
      totalBytes: 100
    })
    render(<App />)
    act(() => {
      useAppStore.setState({ activeTaskId: 'tr', openTaskIds: ['tr'] })
    })
    fireEvent.click(await screen.findByTestId('files-btn'))
    await waitFor(() => expect(screen.getByTestId('deliverable-row')).toBeDefined())
    fireEvent.click(screen.getByRole('button', { name: '下载' }))
    act(() => {
      api.transfersProgressCallbacks.forEach((cb) =>
        cb([
          { id: 't1', direction: 'download', name: 'a.zip', status: 'active', transferredBytes: 50, totalBytes: 100 }
        ])
      )
    })
    await waitFor(() => expect(screen.getByTestId('xfer-row')).toBeDefined())
    expect(screen.getByTestId('xfer-row').textContent).toContain('50%')
    act(() => {
      api.transfersProgressCallbacks.forEach((cb) =>
        cb([
          { id: 't1', direction: 'download', name: 'a.zip', status: 'done', transferredBytes: 100, totalBytes: 100 }
        ])
      )
    })
    await waitFor(() => expect(screen.getByTestId('xfer-row').textContent).toContain('完成'))
    // 2026-12-01 所有者指令：标题栏「清空记录」——清后不再显示之前的记录
    fireEvent.click(screen.getByTestId('clear-records'))
    expect(api.clearFinishedTransfers).toHaveBeenCalled()
    act(() => {
      api.transfersProgressCallbacks.forEach((cb) => cb([]))
    })
    await waitFor(() => expect(screen.queryByTestId('xfer-row')).toBeNull())
  })

  it('「清空记录」按钮常显：无传输记录时也可见（所有者反馈）', async () => {
    const api = mountLocalTask()
    vi.mocked(api.deliverablesGet).mockResolvedValue({ files: [], remote: false })
    fireEvent.click(await screen.findByTestId('files-btn'))
    await waitFor(() => expect(screen.getByTestId('clear-records')).toBeDefined())
    expect(screen.getByTestId('clear-records').textContent).toBe('清空记录')
  })

  // 2026-12-01 所有者反馈：「点清空记录，交付物列表还是一样没有清空，没有任何变化」
  it('「清空记录」清空交付物列表：点后即空，重开浮窗仍不显示旧记录', async () => {
    const api = installCwbMock({
      projects: [pLocal],
      tasks: [makeTask({ id: 't1', projectId: 'pl', name: '一', status: 'running' })]
    })
    vi.mocked(api.deliverablesGet).mockResolvedValue({
      files: [
        { path: 'D:\\proj-1\\release\\a.zip', mtimeMs: 1_000_000 },
        { path: 'D:\\proj-1\\release\\b.md', mtimeMs: 1_000_000 }
      ],
      sessionWrites: ['D:\\proj-1\\docs\\c.md'],
      remote: false
    })
    render(<App />)
    act(() => useAppStore.setState({ activeTaskId: 't1', openTaskIds: ['t1'] }))
    fireEvent.click(await screen.findByTestId('files-btn'))
    await waitFor(() => expect(screen.getAllByTestId('deliverable-row')).toHaveLength(2))
    expect(screen.getByTestId('session-write-row')).toBeDefined()

    fireEvent.click(screen.getByTestId('clear-records'))
    expect(api.clearFinishedTransfers).toHaveBeenCalled()
    expect(screen.queryByTestId('deliverable-row')).toBeNull()
    expect(screen.queryByTestId('session-write-row')).toBeNull()

    // 重开浮窗：主进程仍返回旧清单，但清理点之前的记录被过滤
    fireEvent.click(screen.getByTestId('files-btn'))
    fireEvent.click(screen.getByTestId('files-btn'))
    await waitFor(() => expect(api.deliverablesGet).toHaveBeenCalledTimes(2))
    expect(screen.queryByTestId('deliverable-row')).toBeNull()
    expect(screen.queryByTestId('session-write-row')).toBeNull()
  })

  // 2026-12-03 裁决：清空只记时间点——修改时间早于清空点的文件即使首次出现也不显示。
  it('清空后首次出现但修改时间早于清理点的文件不显示', async () => {
    const api = installCwbMock({
      projects: [pLocal],
      tasks: [makeTask({ id: 't1', projectId: 'pl', name: '一', status: 'running' })]
    })
    vi.mocked(api.deliverablesGet).mockResolvedValueOnce({
      files: [{ path: 'D:\\proj-1\\release\\old.zip', mtimeMs: 1_000_000 }],
      sessionWrites: [],
      remote: false
    })
    render(<App />)
    act(() => useAppStore.setState({ activeTaskId: 't1', openTaskIds: ['t1'] }))
    fireEvent.click(await screen.findByTestId('files-btn'))
    await waitFor(() => expect(screen.getByTestId('deliverable-row')).toBeDefined())
    // 清空时列表里只有 old.zip
    fireEvent.click(screen.getByTestId('clear-records'))
    expect(screen.queryByTestId('deliverable-row')).toBeNull()

    // 重开：首次出现但修改时间早于清空点的文件不显示
    vi.mocked(api.deliverablesGet).mockResolvedValueOnce({
      files: [{ path: 'D:\\proj-1\\release\\newly-discovered.zip', mtimeMs: 900_000 }],
      sessionWrites: [],
      remote: false
    })
    fireEvent.click(screen.getByTestId('files-btn'))
    fireEvent.click(screen.getByTestId('files-btn'))
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.queryByTestId('deliverable-row')).toBeNull()
  })

  it('清空后新生成的文件（mtime 晚于清理点）仍可见', async () => {
    const api = installCwbMock({
      projects: [pLocal],
      tasks: [makeTask({ id: 't1', projectId: 'pl', name: '一', status: 'running' })]
    })
    vi.mocked(api.deliverablesGet).mockResolvedValueOnce({
      files: [{ path: 'D:\\proj-1\\release\\old.zip', mtimeMs: 1_000_000 }],
      sessionWrites: [],
      remote: false
    })
    render(<App />)
    act(() => useAppStore.setState({ activeTaskId: 't1', openTaskIds: ['t1'] }))
    fireEvent.click(await screen.findByTestId('files-btn'))
    await waitFor(() => expect(screen.getByTestId('deliverable-row')).toBeDefined())
    fireEvent.click(screen.getByTestId('clear-records'))
    expect(screen.queryByTestId('deliverable-row')).toBeNull()

    vi.mocked(api.deliverablesGet).mockResolvedValueOnce({
      files: [{ path: 'D:\\proj-1\\release\\new.zip', mtimeMs: Date.now() + 60_000 }],
      sessionWrites: [],
      remote: false
    })
    fireEvent.click(screen.getByTestId('files-btn'))
    fireEvent.click(screen.getByTestId('files-btn'))
    await waitFor(() => expect(screen.getByTestId('deliverable-row')).toBeDefined())
    expect(screen.getByTestId('deliverable-row').textContent).toContain('new.zip')
  })

  // 2026-12-03 用户反馈：清空后重新输出「相同文件名」的文件不显示——
  // 会话写入日志里的修改时间晚于清空点即视为新文件（文件系统 mtime 可能被复制保留旧值）。
  it('清空后同名文件被重新写出（会话日志时间晚于清空点）仍可见', async () => {
    const api = installCwbMock({
      projects: [pLocal],
      tasks: [makeTask({ id: 't1', projectId: 'pl', name: '一', status: 'running' })]
    })
    vi.mocked(api.deliverablesGet).mockResolvedValueOnce({
      files: [{ path: 'D:\\proj-1\\release\\app.zip', mtimeMs: 1_000_000 }],
      sessionWrites: [],
      remote: false
    })
    render(<App />)
    act(() => useAppStore.setState({ activeTaskId: 't1', openTaskIds: ['t1'] }))
    fireEvent.click(await screen.findByTestId('files-btn'))
    await waitFor(() => expect(screen.getAllByTestId('deliverable-row')).toHaveLength(1))
    fireEvent.click(screen.getByTestId('clear-records'))
    expect(screen.queryByTestId('deliverable-row')).toBeNull()

    // 同名文件重新写出：mtime 保留旧值，但会话日志里有清空后的新修改时间
    vi.mocked(api.deliverablesGet).mockResolvedValueOnce({
      files: [{ path: 'D:\\proj-1\\release\\app.zip', mtimeMs: 900_000 }],
      sessionWrites: [],
      modifiedAt: { 'D:\\proj-1\\release\\app.zip': Date.now() + 60_000 },
      remote: false
    })
    fireEvent.click(screen.getByTestId('files-btn'))
    fireEvent.click(screen.getByTestId('files-btn'))
    await waitFor(() => expect(screen.getByTestId('deliverable-row')).toBeDefined())
    expect(screen.getByTestId('deliverable-row').textContent).toContain('app.zip')
  })

  it('清空后同名文件 mtime 未变（同一个旧文件）仍保持隐藏', async () => {
    const api = installCwbMock({
      projects: [pLocal],
      tasks: [makeTask({ id: 't1', projectId: 'pl', name: '一', status: 'running' })]
    })
    vi.mocked(api.deliverablesGet).mockResolvedValue({
      files: [{ path: 'D:\\proj-1\\release\\app.zip', mtimeMs: 1_000_000 }],
      sessionWrites: [],
      remote: false
    })
    render(<App />)
    act(() => useAppStore.setState({ activeTaskId: 't1', openTaskIds: ['t1'] }))
    fireEvent.click(await screen.findByTestId('files-btn'))
    await waitFor(() => expect(screen.getByTestId('deliverable-row')).toBeDefined())
    fireEvent.click(screen.getByTestId('clear-records'))
    fireEvent.click(screen.getByTestId('files-btn'))
    fireEvent.click(screen.getByTestId('files-btn'))
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.queryByTestId('deliverable-row')).toBeNull()
  })

  // 2026-12-01 所有者反馈：未开过下载记录浮窗时，点[下载]也必须看到记录
  it('点击[下载]即出现记录（不依赖传输弹窗/进度事件）', async () => {
    const api = installCwbMock({
      projects: [pRemote],
      tasks: [makeTask({ id: 'tr', projectId: 'pr', name: '远', status: 'running' })],
      connections: [conn1]
    })
    vi.mocked(api.deliverablesGet).mockResolvedValue({
      files: [{ path: '/home/dev/app/release/a.zip' }],
      remote: true
    })
    vi.mocked(api.downloadRemoteFile).mockResolvedValue({
      id: 't9',
      direction: 'download',
      name: 'a.zip',
      status: 'queued',
      transferredBytes: 0,
      totalBytes: 100
    })
    render(<App />)
    act(() => {
      useAppStore.setState({ activeTaskId: 'tr', openTaskIds: ['tr'] })
    })
    fireEvent.click(await screen.findByTestId('files-btn'))
    await waitFor(() => expect(screen.getByTestId('deliverable-row')).toBeDefined())
    fireEvent.click(screen.getByRole('button', { name: '下载' }))
    // 2026-12-01 所有者指令：点[下载]弹出完整传输浮窗（两个浮窗，不合并）
    await waitFor(() => expect(screen.getByTestId('xfer-pop')).toBeDefined())
    expect(screen.getByTestId('xfer-table')).toBeDefined()
    expect(screen.getByTestId('xfer-savedir')).toBeDefined()
    await waitFor(() => expect(screen.getAllByTestId('xfer-row').length).toBeGreaterThan(0))
    expect(screen.getAllByTestId('xfer-row')[0].textContent).toContain('排队中')
    // 关闭完整浮窗后文件浮窗仍在
    fireEvent.click(within(screen.getByTestId('xfer-pop')).getByRole('button', { name: '关闭' }))
    await waitFor(() => expect(screen.queryByTestId('xfer-pop')).toBeNull())
    expect(screen.getByTestId('files-btn')).toBeDefined()
  })

  // 2026-12-01 所有者反馈「2 个弹窗显示位置有点怪，没有整体排列」
  it('完整传输浮窗贴文件浮窗侧边、顶部对齐（左侧优先，空间不足则右侧）', () => {
    const left = computeXferPosBesideFiles(
      { left: 1400, top: 220, right: 1820, height: 360 },
      1920,
      1080
    )
    expect(left.left).toBe(1400 - 360 - 8)
    expect(left.top).toBe(220)

    const right = computeXferPosBesideFiles(
      { left: 20, top: 220, right: 440, height: 360 },
      1920,
      1080
    )
    expect(right.left).toBe(448)
    expect(right.top).toBe(220)

    const fallback = computeXferPosBesideFiles(null, 1920, 1080)
    expect(fallback.top).toBeGreaterThan(500)
  })

  it('CodeBuddy 任务弹窗：原生模型面板 + 积分余额行，官网入口打开用量页（不注入 /status、不解析 PTY）', async () => {
    const api = installCwbMock({
      projects: [pLocal],
      tasks: [makeTask({ id: 'cb1', projectId: 'pl', name: 'CB', agentId: 'codebuddy', status: 'running' })]
    })
    vi.mocked(api.modelsDetectGet).mockResolvedValue({ models: ['hy4flash'], slots: {}, hasProvider: false })
    render(<App />)
    act(() => {
      useAppStore.setState({ activeTaskId: 'cb1', openTaskIds: ['cb1'] })
    })
    fireEvent.click(await screen.findByTestId('model-btn'))
    expect(await screen.findByTestId('model-native-panel')).toBeDefined()
    // CodeBuddy：费率与当前模型不再显示；按钮文案改动词「切换」
    expect(screen.queryByTestId('model-rate-btn')).toBeNull()
    expect(screen.queryByTestId('current-model')).toBeNull()
    expect(screen.getByTestId('model-btn').textContent).toContain('切换')
    expect(screen.getByTestId('model-btn').textContent).not.toContain('当前模型')
    expect(screen.getByTestId('credit-value').textContent).toBe('—')
    fireEvent.click(screen.getByTestId('credit-open-btn'))
    expect(api.openExternal).toHaveBeenCalledWith('https://www.codebuddy.cn/home/')
    expect(api.ptyWrite).not.toHaveBeenCalledWith('cb1', '/status\r')
  })

  it('CodeBuddy 任务文件浮窗：会话写入可见（交付清单为空时也有内容）', async () => {
    const api = installCwbMock({
      projects: [pLocal],
      tasks: [makeTask({ id: 'cb2', projectId: 'pl', name: 'CB2', agentId: 'codebuddy', status: 'running' })]
    })
    vi.mocked(api.deliverablesGet).mockResolvedValue({ files: [], sessionWrites: ['/p/codebuddy-out.md'] })
    render(<App />)
    act(() => {
      useAppStore.setState({ activeTaskId: 'cb2', openTaskIds: ['cb2'] })
    })
    fireEvent.click(await screen.findByTestId('files-btn'))
    await waitFor(() => expect(screen.getByTestId('session-write-row')).toBeDefined())
    expect(screen.getByTestId('session-write-row').textContent).toContain('codebuddy-out.md')
  })

  // R2：任务条收工压缩提示（空闲且 ≥40% 窗口；确认后静默 30 分钟）
  it('收工前压缩：空闲且占用 50% 时显示，点击注入并静默', async () => {
    window.localStorage.removeItem('cwb-wrapup-dismiss-v1')
    const api = mountLocalTask()
    vi.mocked(api.taskUsageGet).mockResolvedValue({ tokens: 100_000, model: 'm', idle: true })
    await waitFor(() => expect(screen.getByTestId('wrapup-compact-btn')).toBeDefined())
    fireEvent.click(screen.getByTestId('wrapup-compact-btn'))
    expect(api.wrapupCompact).toHaveBeenCalledWith('t1')
    expect(screen.queryByTestId('wrapup-compact-btn')).toBeNull()
  })

  it('忙碌或低占用时不显示收工压缩', async () => {
    window.localStorage.removeItem('cwb-wrapup-dismiss-v1')
    const api = mountLocalTask()
    vi.mocked(api.taskUsageGet).mockResolvedValue({ tokens: 100_000, model: 'm', idle: false })
    await waitFor(() => expect(screen.getByTestId('usage-text').textContent).toContain('50%'))
    expect(screen.queryByTestId('wrapup-compact-btn')).toBeNull()
  })

  it('下载启动失败（主进程返回 null）：留失败记录', async () => {
    const api = installCwbMock({
      projects: [pRemote],
      tasks: [makeTask({ id: 'tr', projectId: 'pr', name: '远', status: 'running' })],
      connections: [conn1]
    })
    vi.mocked(api.deliverablesGet).mockResolvedValue({
      files: [{ path: '/home/dev/app/release/a.zip' }],
      remote: true
    })
    vi.mocked(api.downloadRemoteFile).mockResolvedValue(null)
    render(<App />)
    act(() => {
      useAppStore.setState({ activeTaskId: 'tr', openTaskIds: ['tr'] })
    })
    fireEvent.click(await screen.findByTestId('files-btn'))
    await waitFor(() => expect(screen.getByTestId('deliverable-row')).toBeDefined())
    fireEvent.click(screen.getByRole('button', { name: '下载' }))
    await waitFor(() => expect(screen.getByTestId('xfer-pop')).toBeDefined())
    await waitFor(() =>
      expect(screen.getAllByTestId('xfer-row')[0].textContent).toContain('失败')
    )
  })
})

})

// 2026-12-02：浮窗无记录时给出刷新与撤销清空入口
describe('交付物浮窗：刷新与撤销清空', () => {
  it('任务 busy→idle 时自动重拉交付物（浮窗常开、焦点未离开也能看到新产物）', async () => {
    const api = installCwbMock({
      projects: [pLocal],
      tasks: [makeTask({ id: 't1', projectId: 'pl', name: '一', status: 'running' })]
    })
    vi.mocked(api.deliverablesGet)
      .mockResolvedValueOnce({ files: [], sessionWrites: [], remote: false })
      .mockResolvedValueOnce({
        files: [{ path: 'D:\\proj-1\\release\\new.zip', mtimeMs: Date.now() }],
        sessionWrites: [],
        remote: false
      })
    render(<App />)
    act(() => useAppStore.setState({ activeTaskId: 't1', openTaskIds: ['t1'] }))
    fireEvent.click(await screen.findByTestId('files-btn'))
    await waitFor(() => expect(api.deliverablesGet).toHaveBeenCalledTimes(1))

    // 代理在任务里完成打包：busy 结束后 Stop 广播 idle
    act(() => {
      for (const cb of api.activityCallbacks) cb({ taskId: 't1', activity: 'busy' })
    })
    act(() => {
      for (const cb of api.activityCallbacks) cb({ taskId: 't1', activity: 'idle' })
    })
    await waitFor(() => expect(api.deliverablesGet).toHaveBeenCalledTimes(2))
    expect(screen.getByTestId('deliverable-row').textContent).toContain('new.zip')
  })

  it('浮窗打开期间低频轮询自动重拉（打包中途、无 idle 事件也能看到新文件）', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const api = installCwbMock({
        projects: [pLocal],
        tasks: [makeTask({ id: 't1', projectId: 'pl', name: '一', status: 'running' })]
      })
      vi.mocked(api.deliverablesGet)
        .mockResolvedValueOnce({ files: [], sessionWrites: [], remote: false })
        .mockResolvedValueOnce({
          files: [{ path: 'D:\\proj-1\\release\\mid-build.zip', mtimeMs: Date.now() }],
          sessionWrites: [],
          remote: false
        })
      render(<App />)
      act(() => useAppStore.setState({ activeTaskId: 't1', openTaskIds: ['t1'] }))
      fireEvent.click(await screen.findByTestId('files-btn'))
      await act(async () => {
        await Promise.resolve()
      })
      expect(api.deliverablesGet).toHaveBeenCalledTimes(1)
      expect(screen.queryByTestId('deliverable-row')).toBeNull()

      // 打包在任务 busy 期间完成，没有 idle 事件——5s 轮询应把新文件带出来
      act(() => {
        vi.advanceTimersByTime(5_000)
      })
      await act(async () => {
        await Promise.resolve()
      })
      expect(api.deliverablesGet).toHaveBeenCalledTimes(2)
      expect(screen.getByTestId('deliverable-row').textContent).toContain('mid-build.zip')
    } finally {
      vi.useRealTimers()
    }
  })

  it('刷新按钮重新拉取交付物（不必关开浮窗）', async () => {
    const api = installCwbMock({
      projects: [pLocal],
      tasks: [makeTask({ id: 't1', projectId: 'pl', name: '一', status: 'running' })]
    })
    vi.mocked(api.deliverablesGet).mockResolvedValueOnce({ files: [], sessionWrites: [], remote: false })
    render(<App />)
    act(() => useAppStore.setState({ activeTaskId: 't1', openTaskIds: ['t1'] }))
    fireEvent.click(await screen.findByTestId('files-btn'))
    await waitFor(() => expect(screen.getByTestId('refresh-files')).toBeDefined())
    vi.mocked(api.deliverablesGet).mockResolvedValueOnce({
      files: [{ path: 'D:\\proj-1\\release\\new.zip', mtimeMs: Date.now() }],
      sessionWrites: [],
      remote: false
    })
    fireEvent.click(screen.getByTestId('refresh-files'))
    await waitFor(() => expect(screen.getByTestId('deliverable-row')).toBeDefined())
    expect(screen.getByTestId('deliverable-row').textContent).toContain('new.zip')
  })

  it('清空后显示「撤销清空」，点击恢复旧记录', async () => {
    const api = installCwbMock({
      projects: [pLocal],
      tasks: [makeTask({ id: 't1', projectId: 'pl', name: '一', status: 'running' })]
    })
    vi.mocked(api.deliverablesGet).mockResolvedValue({
      files: [{ path: 'D:\\proj-1\\release\\a.zip', mtimeMs: 1_000_000 }],
      sessionWrites: [],
      remote: false
    })
    render(<App />)
    act(() => useAppStore.setState({ activeTaskId: 't1', openTaskIds: ['t1'] }))
    fireEvent.click(await screen.findByTestId('files-btn'))
    await waitFor(() => expect(screen.getByTestId('deliverable-row')).toBeDefined())
    fireEvent.click(screen.getByTestId('clear-records'))
    await waitFor(() => expect(screen.getByTestId('undo-clear-files')).toBeDefined())
    fireEvent.click(screen.getByTestId('undo-clear-files'))
    await waitFor(() => expect(screen.getByTestId('deliverable-row')).toBeDefined())
    expect(screen.getByTestId('deliverable-row').textContent).toContain('a.zip')
  })

  it('清空后又有新文件时，「撤销清空」仍在标题栏可达并恢复旧交付物', async () => {
    const api = installCwbMock({
      projects: [pLocal],
      tasks: [makeTask({ id: 't1', projectId: 'pl', name: '一', status: 'running' })]
    })
    const oldFile = { path: 'D:\\\\proj-1\\\\release\\\\old.zip', mtimeMs: 1_000_000 }
    const newFile = { path: 'D:\\\\proj-1\\\\release\\\\new.zip', mtimeMs: Date.now() + 60_000 }
    let current: typeof oldFile[] = [oldFile]
    vi.mocked(api.deliverablesGet).mockImplementation(async () => ({
      files: current,
      sessionWrites: [],
      remote: false
    }))
    render(<App />)
    act(() => useAppStore.setState({ activeTaskId: 't1', openTaskIds: ['t1'] }))
    fireEvent.click(await screen.findByTestId('files-btn'))
    await waitFor(() => expect(screen.getByTestId('deliverable-row').textContent).toContain('old.zip'))
    fireEvent.click(screen.getByTestId('clear-records'))
    await waitFor(() => expect(screen.getByTestId('undo-clear-files-header')).toBeDefined())
    // 清空后出现新文件：空态消失，但标题栏撤销入口仍必须可达
    current = [newFile]
    fireEvent.click(screen.getByTestId('refresh-files'))
    await waitFor(() => expect(screen.getByTestId('deliverable-row').textContent).toContain('new.zip'))
    expect(screen.getByTestId('undo-clear-files-header')).toBeDefined()
    current = [oldFile, newFile]
    fireEvent.click(screen.getByTestId('undo-clear-files-header'))
    await waitFor(() => expect(screen.getAllByTestId('deliverable-row')).toHaveLength(2))
    expect(screen.getAllByTestId('deliverable-row').some((r) => r.textContent?.includes('old.zip'))).toBe(true)
  })
})
