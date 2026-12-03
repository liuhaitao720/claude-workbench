import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { HANDLE_CHANNELS, IpcChannels, SEND_CHANNELS } from '../../shared/ipc-channels'
import type { AnswerPendingView } from '../../shared/answer-decision'
import type { ClientFrame } from '../../shared/remote-protocol'
import type {
  ConnectionStateChangedEvent,
  NotifyConfig,
  ProjectRecord,
  ProviderConfig,
  ProviderRegistryState,
  SkillInfo,
  TaskActivityEvent,
  TaskAttentionEvent,
  TaskRecord
} from '../../shared/types'

const execFileAsync = promisify(execFile)

/** vi.mock 工厂被提升到 import 之前，共享状态必须放 vi.hoisted */
const h = vi.hoisted(() => {
  return {
    tempDir: '',
    ctx: null as import('../ipc').AppContext | null,
    handleCalls: [] as Array<[string, (...args: unknown[]) => unknown]>,
    onCalls: [] as Array<[string, (...args: unknown[]) => unknown]>,
    sent: [] as Array<{ channel: string; payload: unknown }>,
    dialogResult: { canceled: false, filePaths: [] as string[] },
    openExternalCalls: [] as string[],
    ptyInstances: [] as Array<{
      spawnCalls: Array<{ taskId: string; args: string[]; cwd: string; providerEnv?: Record<string, string> }>
      writes: Array<{ taskId: string; data: string }>
      resizes: Array<{ taskId: string; cols: number; rows: number }>
      callbacks: { onData: (e: { taskId: string; data: string }) => void; onExit: (taskId: string) => void }
      kill: (taskId: string) => void
      isRunning: (taskId: string) => boolean
    }>
  }
})

vi.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (s: string) => Buffer.from(`enc:${s}`),
    decryptString: (b: Buffer) => b.toString().replace(/^enc:/, '')
  },
  app: {
    getPath: (_name: string) => h.tempDir,
    getVersion: () => '1.1.0-test',
    isPackaged: false,
    quit: vi.fn()
  },
  dialog: { showOpenDialog: vi.fn(async () => h.dialogResult) },
  shell: {
    openExternal: vi.fn(async (url: string) => {
      h.openExternalCalls.push(url)
    })
  },
  BrowserWindow: {
    getAllWindows: () => [
      { webContents: { send: (channel: string, payload: unknown) => h.sent.push({ channel, payload }) } }
    ]
  },
  ipcMain: {
    handle: (channel: string, fn: (...args: unknown[]) => unknown) => {
      h.handleCalls.push([channel, fn])
    },
    on: (channel: string, fn: (...args: unknown[]) => unknown) => {
      h.onCalls.push([channel, fn])
    }
  }
}))

vi.mock('../pty-manager', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../pty-manager')>()
  class FakePtyManager {
    readonly spawnCalls: Array<{
      taskId: string
      args: string[]
      cwd: string
      providerEnv?: Record<string, string>
    }> = []
    readonly writes: Array<{ taskId: string; data: string }> = []
    readonly resizes: Array<{ taskId: string; cols: number; rows: number }> = []
    readonly runningIds = new Set<string>()
    constructor(
      readonly callbacks: {
        onData: (e: { taskId: string; data: string }) => void
        onExit: (taskId: string) => void
      }
    ) {
      h.ptyInstances.push(this)
    }
    async spawnClaude(
      taskId: string,
      args: string[],
      cwd: string,
      providerEnv?: Record<string, string>
    ): Promise<void> {
      // v1.4：条件记录 providerEnv（未指定时不落键——既有 toEqual 断言零改动）
      this.spawnCalls.push({ taskId, args, cwd, ...(providerEnv !== undefined ? { providerEnv } : {}) })
      this.runningIds.add(taskId)
    }
    write(taskId: string, data: string): void {
      this.writes.push({ taskId, data })
    }
    resize(taskId: string, cols: number, rows: number): void {
      this.resizes.push({ taskId, cols, rows })
    }
    kill(taskId: string): void {
      if (this.runningIds.delete(taskId)) this.callbacks.onExit(taskId)
    }
    isRunning(taskId: string): boolean {
      return this.runningIds.has(taskId)
    }
    forget(_taskId: string): void {
      // v0.1.2 尺寸记忆清理（真实现见 pty-manager；替身无需状态）
    }
  }
  return { ...actual, PtyManager: FakePtyManager }
})

import { createAppContext, isSafeExternalUrl, registerIpcHandlers, type AppContext } from '../ipc'
import { inputDraft } from '../input-draft'
import { RemotePtyHub, RemotePtyManager } from '../remote-pty'
import type { ConnectionManager } from '../ssh/connection-manager'
import { CliRunner } from '../cli-runner'
import type { DesktopNotifyDeps, NotifyHandle, NotifyInput, WindowStateProbe } from '../desktop-notify'
import { translate } from '../../shared/i18n'

async function invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
  const entry = h.handleCalls.find(([c]) => c === channel)
  if (!entry) throw new Error(`no handler registered for ${channel}`)
  return entry[1](undefined, ...args) as Promise<T>
}

function fire(channel: string, ...args: unknown[]): void {
  const entry = h.onCalls.find(([c]) => c === channel)
  if (!entry) throw new Error(`no listener registered for ${channel}`)
  entry[1](undefined, ...args)
}

function taskUpdates(): TaskRecord[] {
  return h.sent.filter((e) => e.channel === IpcChannels.TaskUpdate).map((e) => e.payload as TaskRecord)
}

/** v3.2 cwb:event:task-activity 广播流 */
function activityEvents(): TaskActivityEvent[] {
  return h.sent
    .filter((e) => e.channel === IpcChannels.TaskActivity)
    .map((e) => e.payload as TaskActivityEvent)
}

/** 测试注入缝：hooks settings 目录指向 temp（防污染真实 %LOCALAPPDATA%） */
function settingsDir(): string {
  return join(h.tempDir, 'cwb-settings')
}

function settingsPathOf(taskId: string): string {
  return join(settingsDir(), `${taskId}.json`)
}

function currentPty(): (typeof h.ptyInstances)[number] {
  const pty = h.ptyInstances[h.ptyInstances.length - 1]
  if (!pty) throw new Error('no PtyManager instance')
  return pty
}

async function initRepoWithCommit(dir: string): Promise<void> {
  await execFileAsync('git', ['-C', dir, 'init'])
  await execFileAsync('git', [
    '-C',
    dir,
    '-c',
    'user.name=CWB Test',
    '-c',
    'user.email=cwb-test@example.invalid',
    'commit',
    '--allow-empty',
    '-m',
    'init'
  ])
}

describe('registerIpcHandlers（electron mock：记录型 ipcMain + 广播窗口）', () => {
  beforeEach(() => {
    h.tempDir = mkdtempSync(join(tmpdir(), 'cwb-ipc-'))
    process.env['CWB_HOOK_SETTINGS_DIR'] = settingsDir()
    // v0.5③ skills 用户级根注入缝（防扫描真实 ~/.claude/skills）
    process.env['CWB_SKILLS_USER_ROOT'] = join(h.tempDir, 'skills-user')
    // v1.2.0 skill 市场根注入缝（防读真实 ~/.claude/plugins）
    process.env['CWB_SKILL_MARKET_HOME'] = join(h.tempDir, 'market-home')
    h.handleCalls.length = 0
    h.onCalls.length = 0
    h.sent.length = 0
    h.ptyInstances.length = 0
    h.dialogResult = { canceled: false, filePaths: [] }
    h.ctx = registerIpcHandlers()
  })

  afterEach(() => {
    delete process.env['CWB_HOOK_SETTINGS_DIR']
    delete process.env['CWB_SKILLS_USER_ROOT']
    delete process.env['CWB_SKILL_MARKET_HOME']
    rmSync(h.tempDir, { recursive: true, force: true })
  })

  it('注册集恰为契约全集：handle === HANDLE_CHANNELS、on === SEND_CHANNELS（+CliKill 双注册）', () => {
    expect(h.handleCalls.map(([c]) => c)).toHaveLength(HANDLE_CHANNELS.length)
    expect(new Set(h.handleCalls.map(([c]) => c))).toEqual(new Set(HANDLE_CHANNELS))
    // v0.5③ 特例：CliKill 在 shared 契约里归 HANDLE 全集，但 preload 经 send 调用（照 ptyWrite 先例）
    // ——on 侧承载真实路径，handle 侧兜底注册集完整性断言；故 on 集恰为 SEND_CHANNELS ∪ {CliKill}
    expect(h.onCalls.map(([c]) => c)).toHaveLength(SEND_CHANNELS.length + 1)
    expect(new Set(h.onCalls.map(([c]) => c))).toEqual(new Set([...SEND_CHANNELS, IpcChannels.CliKill]))
  })

  it('addProject：isGit 检测落档、重复 dir 返回既有、listProjects 可读回', async () => {
    const projDir = join(h.tempDir, 'work', 'alpha')
    mkdirSync(join(projDir, '.git'), { recursive: true })

    const rec = await invoke<ProjectRecord>(IpcChannels.ProjectsAdd, projDir)
    expect(rec.isGit).toBe(true)
    expect(rec.name).toBe('alpha')
    expect(rec.dir).toBe(projDir)

    const dup = await invoke<ProjectRecord>(IpcChannels.ProjectsAdd, projDir)
    expect(dup.id).toBe(rec.id)
    expect(await invoke<ProjectRecord[]>(IpcChannels.ProjectsList)).toEqual([rec])
  })

  it('pickDirectory：选中返回路径；取消返回 null', async () => {
    h.dialogResult = { canceled: false, filePaths: ['D:\\mock\\dir'] }
    expect(await invoke<string | null>(IpcChannels.DialogPickDirectory)).toBe('D:\\mock\\dir')

    h.dialogResult = { canceled: true, filePaths: [] }
    expect(await invoke<string | null>(IpcChannels.DialogPickDirectory)).toBeNull()
  })

  // ── v1.0.8 外部链接出口（终端链接 → 系统浏览器）──────────────────────
  it('isSafeExternalUrl：仅 http/https 放行；javascript:/file:/盘符路径/空/超长拒绝', () => {
    expect(isSafeExternalUrl('https://claude.ai/docs')).toBe(true)
    expect(isSafeExternalUrl('http://127.0.0.1:8080/x')).toBe(true)
    for (const bad of [
      'javascript:alert(1)', // 终端输出属不可信内容——OSC 8 可拼脚本协议
      'file:///C:/Windows/win.ini',
      'D:\\SourceCode\\agent', // 无协议的盘符路径（new URL 抛错）
      '',
      'ftp://example.com',
      'x'.repeat(3000)
    ]) {
      expect(isSafeExternalUrl(bad)).toBe(false)
    }
  })

  it('ShellOpenExternal：白名单 URL 交 shell.openExternal；拒绝的只返回 false 不抛错', async () => {
    h.openExternalCalls.length = 0
    expect(await invoke<boolean>(IpcChannels.ShellOpenExternal, 'https://example.com/docs')).toBe(true)
    expect(h.openExternalCalls).toEqual(['https://example.com/docs'])

    expect(await invoke<boolean>(IpcChannels.ShellOpenExternal, 'javascript:alert(1)')).toBe(false)
    expect(await invoke<boolean>(IpcChannels.ShellOpenExternal, 'not a url')).toBe(false)
    expect(h.openExternalCalls).toHaveLength(1) // 拒绝路径不触系统浏览器
  })

  it('DeliverablesGet：自动重建清单（无目录白名单，deploy/*.zip 命中；保留人工条目；幂等）', async () => {
    const projDir = join(h.tempDir, 'work', 'auto-manifest')
    mkdirSync(join(projDir, 'deploy'), { recursive: true })
    mkdirSync(join(projDir, 'docs'), { recursive: true })
    mkdirSync(join(projDir, 'src'), { recursive: true })
    mkdirSync(join(projDir, 'node_modules', 'pkg'), { recursive: true })
    const proj = await invoke<ProjectRecord>(IpcChannels.ProjectsAdd, projDir)
    const task = await invoke<TaskRecord>(IpcChannels.TasksCreate, proj.id, '打包', {
      isolation: 'shared'
    })
    // 文件产物时间晚于任务创建时间（扫描时间下界）
    const fresh = new Date(Date.parse(task.createdAt) + 10_000)
    const writeFresh = (p: string) => {
      writeFileSync(p, 'x')
      utimesSync(p, fresh, fresh)
    }
    writeFresh(join(projDir, 'deploy', 'PDM-Install-1.0.5-partial.zip'))
    writeFresh(join(projDir, 'docs', 'manual.md'))
    writeFresh(join(projDir, 'src', 'main.ts'))
    writeFresh(join(projDir, 'node_modules', 'pkg', 'dist.zip'))
    const stale = join(projDir, 'deploy', 'old.pdf')
    writeFileSync(stale, 'x')
    const past = new Date('2020-01-01T00:00:00Z')
    utimesSync(stale, past, past)

    // 预置人工条目（label 必须保留）+ 旧自动条目（重建时应剔除）
    const manifestPath = join(projDir, '.cwb', 'deliverables.json')
    mkdirSync(join(projDir, '.cwb'), { recursive: true })
    writeFileSync(
      manifestPath,
      JSON.stringify({
        files: [
          { path: 'docs/manual.md', label: '手工文档' },
          { path: 'deploy/stale-auto.zip', auto: true }
        ]
      })
    )

    type Result = {
      files: Array<{ path: string; label?: string; auto?: boolean }>
      sessionWrites: string[]
    }
    const r = await invoke<Result>(IpcChannels.DeliverablesGet, task.id)
    const paths = r.files.map((f) => f.path)
    expect(paths).toContain(join(projDir, 'deploy', 'PDM-Install-1.0.5-partial.zip'))
    expect(paths).toContain(join(projDir, 'docs', 'manual.md'))
    expect(paths).not.toContain(join(projDir, 'src', 'main.ts'))
    expect(paths.some((p) => p.includes('node_modules'))).toBe(false)
    expect(paths).not.toContain(stale)
    expect(paths).not.toContain(join(projDir, 'deploy', 'stale-auto.zip'))

    const stored = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      files: Array<{ path: string; label?: string; auto?: boolean }>
    }
    expect(stored.files).toEqual(
      expect.arrayContaining([
        { path: 'docs/manual.md', label: '手工文档' },
        { path: 'deploy/PDM-Install-1.0.5-partial.zip', auto: true }
      ])
    )
    expect(stored.files.some((f) => f.path === 'deploy/stale-auto.zip')).toBe(false)

    const r2 = await invoke<Result>(IpcChannels.DeliverablesGet, task.id)
    expect(r2.files.map((f) => f.path).sort()).toEqual([...paths].sort())
  })

  it('DeliverablesGet(远程)：CodeBuddy 毫秒时间戳进 modifiedAt，文件 mtime 供清空后判定', async () => {
    // 远程任务：cwd 在 VM 上；exec 返回远端的写入时间戳与 stat mtime
    const projDir = '/home/vm/proj'
    const sid = 'remote-sid-1'
    const futureMs = Date.now() + 120_000
    const filePath = `${projDir}/release/app.zip`
    const conn = {
      onStateChange: () => () => {},
      onLog: () => () => {},
      getState: () => 'connected',
      connect: async () => {},
      forwardIn: async () => () => {},
      forwardOut: async () => ({ close: () => {} }),
      shell: async () => ({
        write: () => {},
        resize: () => {},
        close: () => {},
        onData: () => () => {},
        onClose: () => () => {}
      }),
      sftp: async () => ({
        writeFile: async () => {},
        statFile: async () => ({ exists: false }),
        readRange: async () => Buffer.alloc(0),
        mkdir: async () => {}
      }),
      exec: async (_cid: string, cmd: string) => {
        // HOME 准备（buildRemoteSettings）
        if (cmd.includes('mkdir -p') && cmd.includes('printf %s "$HOME"')) {
          return { code: 0, stdout: '/home/vm', stderr: '' }
        }
        // 项目目录探测（addProject）：返回 x 表示目录存在
        if (cmd.includes('test -d') && cmd.includes('printf x')) {
          return { code: 0, stdout: 'x', stderr: '' }
        }
        // 远端写入时间提取（node -e）：返回 路径<TAB>毫秒
        if (cmd.includes('file_path') && cmd.includes('seen.size')) {
          return { code: 0, stdout: `${filePath}\t${futureMs}\n`, stderr: '' }
        }
        // 扫描 find：NUL 分隔，秒.小数\t路径（远大于当前时间）
        if (cmd.includes('find ') && cmd.includes('-printf')) {
          return { code: 0, stdout: `${(futureMs / 1000).toFixed(1)}\t${filePath}\0`, stderr: '' }
        }
        // stat 批量 mtime：ssh2 exec 不经 shell，stat -c 输出字面 \t（非真 TAB）
        if (cmd.includes('stat -c')) {
          return { code: 0, stdout: `${Math.floor(futureMs / 1000)}\\t${filePath}\n`, stderr: '' }
        }
        // 会话写入路径（readRemoteWrittenFiles）
        if (cmd.includes('grep -E')) {
          return { code: 0, stdout: `${filePath}\n`, stderr: '' }
        }
        return { code: 0, stdout: '', stderr: '' }
      }
    } as unknown as ConnectionManager

    // 用注入 connection 的 ctx 重建（仅本用例）
    h.handleCalls.length = 0
    h.onCalls.length = 0
    const ctx2 = registerIpcHandlers(createAppContext({ connection: conn }))
    h.ctx = ctx2
    const proj = await invoke<ProjectRecord>(IpcChannels.ProjectsAdd, projDir, 'conn-1')
    // 直接落任务记录（跳过 TasksCreate 的远程 spawn 链——本用例只验 DeliverablesGet 读取口径）
    const task: TaskRecord = {
      id: sid,
      projectId: proj.id,
      name: '远程打包',
      sessionId: sid,
      cwd: projDir,
      status: 'running',
      createdAt: new Date(Date.now() - 600_000).toISOString(),
      lastActiveAt: new Date().toISOString()
    }
    ctx2.tasks.upsert(task)
    // 用 ProjectsAdd 的 connectionId 让任务走远程分支；sessionId 设为固定值以便 exec 桩识别
    const r = await invoke<{
      files: Array<{ path: string; mtimeMs?: number }>
      sessionWrites: string[]
      modifiedAt?: Record<string, number>
      remote?: boolean
    }>(IpcChannels.DeliverablesGet, task.id)
    expect(r.remote).toBe(true)
    expect(r.modifiedAt?.[filePath]).toBe(futureMs)
    expect(r.files.some((f) => f.path === filePath && (f.mtimeMs ?? 0) > Date.now())).toBe(true)
  })

  it('createTask(shared)：新会话参数、cwd=项目根、running 落档并广播 TaskUpdate', async () => {
    const projDir = join(h.tempDir, 'work', 'beta')
    mkdirSync(projDir, { recursive: true })
    const proj = await invoke<ProjectRecord>(IpcChannels.ProjectsAdd, projDir)

    const task = await invoke<TaskRecord>(IpcChannels.TasksCreate, proj.id, '重构登录', {
      isolation: 'shared'
    })

    // v3.2：spawn args 附 --settings <per-task hooks 文件>（settingsPath 显式传入，路径可推导）
    expect(currentPty().spawnCalls).toEqual([
      {
        taskId: task.id,
        args: ['--session-id', task.id, '-n', '重构登录', '--settings', settingsPathOf(task.id)],
        cwd: projDir
      }
    ])
    expect(task.status).toBe('running')
    expect(task.sessionId).toBe(task.id)
    expect(task.cwd).toBe(projDir)
    expect('worktreePath' in task).toBe(false)
    expect(await invoke<TaskRecord[]>(IpcChannels.TasksList, proj.id)).toEqual([task])
    expect(taskUpdates()).toContainEqual(task)
  })

  it('createTask(worktree) 对非 git 项目抛错且不 spawn', async () => {
    const projDir = join(h.tempDir, 'work', 'plain')
    mkdirSync(projDir, { recursive: true })
    const proj = await invoke<ProjectRecord>(IpcChannels.ProjectsAdd, projDir)

    await expect(
      invoke(IpcChannels.TasksCreate, proj.id, 'x', { isolation: 'worktree' })
    ).rejects.toThrow(/worktree isolation requires a git project/)
    expect(currentPty().spawnCalls).toHaveLength(0)
    expect(await invoke<TaskRecord[]>(IpcChannels.TasksList)).toEqual([])
  })

  it('v0.3.1 单任务跳过权限确认：createTask 带 flag → spawn args+记录；切换元数据 → 下次 resume 生效', async () => {
    const proj = await invoke<ProjectRecord>(IpcChannels.ProjectsAdd, h.tempDir)
    const task = await invoke<TaskRecord>(IpcChannels.TasksCreate, proj.id, '跳权限', {
      isolation: 'shared',
      skipPermissions: true
    })
    expect(task.skipPermissions).toBe(true)
    expect(currentPty().spawnCalls[0]?.args).toContain('--dangerously-skip-permissions')

    // 停止 → 关闭开关 → resume 不带 flag
    await invoke(IpcChannels.TasksStop, task.id)
    await invoke<TaskRecord>(IpcChannels.TasksSetSkipPermissions, task.id, false)
    const mid = await invoke<TaskRecord[]>(IpcChannels.TasksList)
    expect(mid[0]?.skipPermissions).toBeUndefined()
    await invoke<TaskRecord>(IpcChannels.TasksResume, task.id)
    expect(currentPty().spawnCalls[1]?.args).not.toContain('--dangerously-skip-permissions')

    // 再开启 → 下次 resume 带 flag（运行中切换不影响当前会话，仅下次 spawn 生效）
    await invoke(IpcChannels.TasksStop, task.id)
    await invoke<TaskRecord>(IpcChannels.TasksSetSkipPermissions, task.id, true)
    await invoke<TaskRecord>(IpcChannels.TasksResume, task.id)
    expect(currentPty().spawnCalls[2]?.args).toContain('--dangerously-skip-permissions')

    // 未知任务报错
    await expect(invoke(IpcChannels.TasksSetSkipPermissions, 'no-such', true)).rejects.toThrow(
      /task not found/
    )
  })

  it('v0.3.2 状态跟踪：会话自行退出 → exited；显式 stop → stopped（不被 onExit 抢标）；两者均可 resume', async () => {
    const proj = await invoke<ProjectRecord>(IpcChannels.ProjectsAdd, h.tempDir)
    const task = await invoke<TaskRecord>(IpcChannels.TasksCreate, proj.id, '跟踪', {
      isolation: 'shared'
    })
    expect(task.status).toBe('running')

    // 模拟会话自行退出（不经 stopTask 直接 kill PTY）→ onExit 落 exited
    currentPty().kill(task.id)
    let list = await invoke<TaskRecord[]>(IpcChannels.TasksList)
    expect(list[0]?.status).toBe('exited')

    await invoke<TaskRecord>(IpcChannels.TasksResume, task.id)
    list = await invoke<TaskRecord[]>(IpcChannels.TasksList)
    expect(list[0]?.status).toBe('running')

    // 显式停止 → stopped
    await invoke(IpcChannels.TasksStop, task.id)
    list = await invoke<TaskRecord[]>(IpcChannels.TasksList)
    expect(list[0]?.status).toBe('stopped')

    await invoke<TaskRecord>(IpcChannels.TasksResume, task.id)
    list = await invoke<TaskRecord[]>(IpcChannels.TasksList)
    expect(list[0]?.status).toBe('running')
  })

  it('createTask(worktree)：真实 git 建树（cwd=worktree、分支 cwb/<id>）；removeTask(deleteWorktree) 清树删档', { timeout: 60_000 }, async () => {
    const repo = join(h.tempDir, 'repo')
    mkdirSync(repo)
    await initRepoWithCommit(repo)
    const proj = await invoke<ProjectRecord>(IpcChannels.ProjectsAdd, repo)

    const task = await invoke<TaskRecord>(IpcChannels.TasksCreate, proj.id, '隔离任务', {
      isolation: 'worktree'
    })

    expect(task.worktreePath).toBe(join(repo, '.cwb-worktrees', task.id))
    expect(task.cwd).toBe(task.worktreePath)
    expect(existsSync(task.worktreePath as string)).toBe(true)
    const branch = await execFileAsync('git', ['-C', repo, 'branch', '--list', `cwb/${task.id}`])
    expect(branch.stdout).toContain(`cwb/${task.id}`)

    await invoke(IpcChannels.TasksRemove, task.id, { deleteWorktree: true })
    expect(existsSync(task.worktreePath as string)).toBe(false)
    expect(await invoke<TaskRecord[]>(IpcChannels.TasksList)).toEqual([])
  })

  it('stopTask：running→stopped 恰一次广播（onExit 与显式 stop 同路径防双写）；running 不可 resume；stopped 可 resume', async () => {
    const projDir = join(h.tempDir, 'work', 'gamma')
    mkdirSync(projDir, { recursive: true })
    const proj = await invoke<ProjectRecord>(IpcChannels.ProjectsAdd, projDir)
    const task = await invoke<TaskRecord>(IpcChannels.TasksCreate, proj.id, '任务A', {
      isolation: 'shared'
    })

    await expect(invoke(IpcChannels.TasksResume, task.id)).rejects.toThrow(/running/)

    await invoke(IpcChannels.TasksStop, task.id)
    const all = await invoke<TaskRecord[]>(IpcChannels.TasksList)
    expect(all[0]?.status).toBe('stopped')
    expect(taskUpdates()).toHaveLength(2) // create + stop；kill 触发的 onExit 不产生第三次

    const resumed = await invoke<TaskRecord>(IpcChannels.TasksResume, task.id)
    expect(resumed.status).toBe('running')
    expect(currentPty().spawnCalls[1]).toEqual({
      taskId: task.id,
      args: ['--resume', task.id, '-n', '任务A', '--settings', settingsPathOf(task.id)],
      cwd: task.cwd
    })
  })

  it('renameTask 改名并广播；renameProject 仅改 name；缺失 id 报错', async () => {
    const projDir = join(h.tempDir, 'work', 'delta')
    mkdirSync(projDir, { recursive: true })
    const proj = await invoke<ProjectRecord>(IpcChannels.ProjectsAdd, projDir)
    const task = await invoke<TaskRecord>(IpcChannels.TasksCreate, proj.id, '旧名', {
      isolation: 'shared'
    })

    const renamed = await invoke<TaskRecord>(IpcChannels.TasksRename, task.id, '新名')
    expect(renamed.name).toBe('新名')
    expect(taskUpdates().at(-1)).toEqual(renamed)
    await expect(invoke(IpcChannels.TasksRename, 'no-such', 'x')).rejects.toThrow(/task not found/)

    const renamedProj = await invoke<ProjectRecord>(IpcChannels.ProjectsRename, proj.id, '新项目名')
    expect(renamedProj.name).toBe('新项目名')
    expect(renamedProj.dir).toBe(projDir)
    await expect(invoke(IpcChannels.ProjectsRename, 'no-such', 'x')).rejects.toThrow(/project not found/)
  })

  it('ptyWrite/ptyResize 转发到 pty-manager；PTY onData 经 cwb:event:pty-data 广播；smoke:report 回执累积（S4 实装，原 NotImplemented 桩已替换）', async () => {
    fire(IpcChannels.PtyWrite, 't-9', 'hello\r')
    fire(IpcChannels.PtyResize, 't-9', 120, 40)
    expect(currentPty().writes).toEqual([{ taskId: 't-9', data: 'hello\r' }])
    expect(currentPty().resizes).toEqual([{ taskId: 't-9', cols: 120, rows: 40 }])

    currentPty().callbacks.onData({ taskId: 't-9', data: 'chunk' })
    expect(h.sent).toContainEqual({
      channel: IpcChannels.PtyData,
      payload: { taskId: 't-9', data: 'chunk' }
    })

    expect(h.ctx?.smokeReports).toEqual([])
    fire(IpcChannels.SmokeReport, 'payload')
    expect(h.ctx?.smokeReports).toEqual(['payload'])
  })

  it('PtyWrite 维护输入草稿：未提交时 hasDraft=true，回车/Ctrl+C 清空；方向键不误清（v2.4.0 注入闸门数据源）', () => {
    inputDraft.clear('t-draft')
    fire(IpcChannels.PtyWrite, 't-draft', '正在写需求')
    expect(inputDraft.hasDraft('t-draft')).toBe(true)
    // 方向键是转义序列，不代表提交
    fire(IpcChannels.PtyWrite, 't-draft', '\x1b[A')
    expect(inputDraft.hasDraft('t-draft')).toBe(true)
    fire(IpcChannels.PtyWrite, 't-draft', '\r')
    expect(inputDraft.hasDraft('t-draft')).toBe(false)
    fire(IpcChannels.PtyWrite, 't-draft', '还没写完')
    fire(IpcChannels.PtyWrite, 't-draft', '\x03')
    expect(inputDraft.hasDraft('t-draft')).toBe(false)
  })

  it('removeProject：其任务被停止并删记录，项目记录删除', async () => {
    const projDir = join(h.tempDir, 'work', 'eps')
    mkdirSync(projDir, { recursive: true })
    const proj = await invoke<ProjectRecord>(IpcChannels.ProjectsAdd, projDir)
    const task = await invoke<TaskRecord>(IpcChannels.TasksCreate, proj.id, '任务B', {
      isolation: 'shared'
    })
    expect(currentPty().isRunning(task.id)).toBe(true)

    await invoke(IpcChannels.ProjectsRemove, proj.id)

    expect(await invoke<TaskRecord[]>(IpcChannels.TasksList)).toEqual([])
    expect(await invoke<ProjectRecord[]>(IpcChannels.ProjectsList)).toEqual([])
    expect(existsSync(settingsPathOf(task.id))).toBe(false) // v3.2 R8：settings 一并清理
  })

  it('v3.2 hooks 注入：createTask 落 per-task settings 文件（6 事件 http hook + epoch/taskId URL）并广播本地合成 idle', async () => {
    const proj = await invoke<ProjectRecord>(IpcChannels.ProjectsAdd, h.tempDir)
    const task = await invoke<TaskRecord>(IpcChannels.TasksCreate, proj.id, 'hook任务', {
      isolation: 'shared'
    })

    const path = settingsPathOf(task.id)
    expect(existsSync(path)).toBe(true)
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as {
      hooks: Record<string, Array<{ matcher?: string; hooks: Array<{ type: string; url: string; timeout: number }> }>>
    }
    expect(Object.keys(parsed.hooks).sort()).toEqual(
      ['Elicitation', 'PermissionRequest', 'PreToolUse', 'Stop', 'StopFailure', 'UserPromptSubmit'].sort()
    )
    expect(parsed.hooks.PreToolUse?.[0]?.matcher).toBe('AskUserQuestion|ExitPlanMode')
    const entry = parsed.hooks.UserPromptSubmit?.[0]?.hooks[0]
    expect(entry?.type).toBe('http')
    expect(entry?.timeout).toBe(3)
    expect(entry?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/hook\/UserPromptSubmit\?e=1&t=/)
    expect(entry?.url).toContain(`t=${task.id}`)

    // spawn 时刻本地合成 idle（绿）广播
    expect(activityEvents()).toContainEqual({ taskId: task.id, activity: 'idle' })
  })

  it('v3.2 真实 hook 回流：settings URL POST UserPromptSubmit → busy 广播；单字符 Esc → 合成 idle；方向键序列不误触', { timeout: 15_000 }, async () => {
    const proj = await invoke<ProjectRecord>(IpcChannels.ProjectsAdd, h.tempDir)
    const task = await invoke<TaskRecord>(IpcChannels.TasksCreate, proj.id, '回流', {
      isolation: 'shared'
    })
    const parsed = JSON.parse(readFileSync(settingsPathOf(task.id), 'utf8')) as {
      hooks: { UserPromptSubmit: Array<{ hooks: Array<{ url: string }> }> }
    }
    const url = parsed.hooks.UserPromptSubmit[0]?.hooks[0]?.url as string

    const res = await fetch(url, { method: 'POST', body: JSON.stringify({ session_id: task.id }) })
    expect(res.status).toBe(200)
    await vi.waitFor(
      () => expect(activityEvents()).toContainEqual({ taskId: task.id, activity: 'busy' }),
      { timeout: 5_000, interval: 50 }
    )

    // 方向键等多字节序列：ptyWrite 照常转发，但不触发 Esc 合成（仍 busy）
    fire(IpcChannels.PtyWrite, task.id, '\x1b[A')
    expect(activityEvents().at(-1)).toEqual({ taskId: task.id, activity: 'busy' })

    // 恰为单字符 \x1b：busy → 本地合成 idle
    fire(IpcChannels.PtyWrite, task.id, '\x1b')
    await vi.waitFor(
      () => expect(activityEvents().at(-1)).toEqual({ taskId: task.id, activity: 'idle' }),
      { timeout: 5_000, interval: 50 }
    )
    expect(currentPty().writes).toEqual([
      { taskId: task.id, data: '\x1b[A' },
      { taskId: task.id, data: '\x1b' }
    ])
  })

  it('v3.2 生命周期：resume 重写 settings（epoch 递增作废旧 PTY hook）；removeTask 删 settings 文件', async () => {
    const proj = await invoke<ProjectRecord>(IpcChannels.ProjectsAdd, h.tempDir)
    const task = await invoke<TaskRecord>(IpcChannels.TasksCreate, proj.id, '生命周期', {
      isolation: 'shared'
    })
    const stopUrlEpoch = (): string => {
      const parsed = JSON.parse(readFileSync(settingsPathOf(task.id), 'utf8')) as {
        hooks: { Stop: Array<{ hooks: Array<{ url: string }> }> }
      }
      return parsed.hooks.Stop[0]?.hooks[0]?.url as string
    }
    expect(stopUrlEpoch()).toContain('e=1')

    await invoke<TaskRecord>(IpcChannels.TasksStop, task.id)
    await invoke<TaskRecord>(IpcChannels.TasksResume, task.id)
    expect(stopUrlEpoch()).toContain('e=2') // resume 重写捕获新 epoch
    expect(existsSync(settingsPathOf(task.id))).toBe(true)

    await invoke(IpcChannels.TasksRemove, task.id, { deleteWorktree: false })
    expect(existsSync(settingsPathOf(task.id))).toBe(false)
  })

  it('v0.5③ CliRun：非法命令拒绝（带原因）且不 spawn；CliKill（on+handle 双注册）未知 id no-op', async () => {
    await expect(invoke(IpcChannels.CliRun, 'claude x & calc')).rejects.toThrow(/白名单/)
    await expect(invoke(IpcChannels.CliRun, 'notepad foo')).rejects.toThrow(/必须以 claude 开头/)
    // 无 spawn 侧效果（CliRunner 自有表，不经 PtyManager）
    expect(currentPty().spawnCalls).toHaveLength(0)
    expect(() => fire(IpcChannels.CliKill, 'no-such-command')).not.toThrow()
    const killHandle = h.handleCalls.find(([c]) => c === IpcChannels.CliKill)
    expect(killHandle).toBeDefined() // 契约把 CliKill 归 HANDLE 全集（preload 经 send 调用）——双注册兜底
  })

  it('v0.5④N NotifyGet/NotifySet：默认配置、保存读回（channel 按 URL 推断）', async () => {
    expect(await invoke(IpcChannels.NotifyGet, undefined)).toEqual({ url: '', enabled: false, channel: 'wecom' })
    const saved = await invoke<NotifyConfig>(
      IpcChannels.NotifySet,
      undefined, // v1.7.0 cid（本机）
      'https://qyapi.weixin.qq.com/send?key=k',
      true
    )
    expect(saved).toEqual({ url: 'https://qyapi.weixin.qq.com/send?key=k', enabled: true, channel: 'wecom' })
    expect(await invoke<NotifyConfig>(IpcChannels.NotifyGet, undefined)).toEqual(saved)
  })

  it('v2.2.0 A 链：本地 Stop hook + 显式停止 → 合并推送一条完成并停止（不做 Git/网络真调用）', async () => {
    const realFetch = globalThis.fetch
    const pushMock = vi.fn(async (_url: unknown, _init: unknown) => ({ ok: true, status: 200 }) as Response)
    vi.stubGlobal('fetch', pushMock)
    try {
      await invoke(
        IpcChannels.NotifySet,
        undefined,
        'https://qyapi.weixin.qq.com/send?key=k',
        true
      )
      // v2.3.0（确认单 §11）：webhook 事件缺省改为只留「等待答复 + 进程退出」——本用例验证的
      // 「Stop hook + 显式停止合并推送」须显式打开 stop 开关
      await invoke(IpcChannels.NotifyEventsSet, undefined, { stop: true })
      const proj = await invoke<ProjectRecord>(IpcChannels.ProjectsAdd, h.tempDir)
      const task = await invoke<TaskRecord>(IpcChannels.TasksCreate, proj.id, '推送任务', {
        isolation: 'shared'
      })
      const parsed = JSON.parse(readFileSync(settingsPathOf(task.id), 'utf8')) as {
        hooks: { Stop: Array<{ hooks: Array<{ url: string }> }> }
      }
      const url = parsed.hooks.Stop[0]?.hooks[0]?.url as string
      const res = await realFetch(url, {
        method: 'POST',
        body: JSON.stringify({ last_assistant_message: '改了 3 个文件' })
      })
      expect(res.status).toBe(200)

      // 显式停止：10 秒合并窗内的 Stop 与本终态合并为一条（立即推，不等定时器）
      await invoke(IpcChannels.TasksStop, task.id)
      await vi.waitFor(() => expect(pushMock).toHaveBeenCalledTimes(1), { timeout: 5_000, interval: 20 })
      const init = pushMock.mock.calls[0]?.[1] as RequestInit
      const text = (JSON.parse(String(init.body)) as { markdown: { content: string } }).markdown.content
      expect(text).toContain('本轮完成并已停止')
      expect(text).toContain('推送任务')
      expect(text).toContain('改了 3 个文件')
    } finally {
      vi.unstubAllGlobals()
      expect(globalThis.fetch).toBe(realFetch)
    }
  })

  // ── v1.4 模型服务 provider ─────────────────────────────────────────────
  it('v1.4 Providers CRUD：默认空；保存（校验+归一+uuid）/设默认/删除（默认清空）；非法入参拒绝', async () => {
    expect(await invoke(IpcChannels.ProvidersList)).toEqual({ providers: [] })

    const saved = await invoke<ProviderConfig>(IpcChannels.ProvidersSave, undefined, {
      id: '',
      name: '  GLM  ',
      format: 'anthropic',
      baseUrl: 'https://open.bigmodel.cn/api/anthropic///',
      apiKey: 'sk-test',
      models: [' glm-4.6 ', 'glm-4.5-air'],
      defaultModel: 'glm-4.6'
    })
    expect(saved).toMatchObject({
      name: 'GLM',
      baseUrl: 'https://open.bigmodel.cn/api/anthropic',
      models: ['glm-4.6', 'glm-4.5-air']
    })
    expect(saved.id).toMatch(/^[0-9a-f-]{36}$/)

    await invoke(IpcChannels.ProvidersSetDefault, undefined, saved.id)
    expect(await invoke<ProviderRegistryState>(IpcChannels.ProvidersList)).toEqual({
      providers: [saved],
      defaultProviderId: saved.id
    })

    // 非法入参逐项拒绝（i18n 文案；invoke reject）
    await expect(invoke(IpcChannels.ProvidersSave, undefined, { ...saved, id: '', name: '' })).rejects.toThrow(
      /名称/
    )
    await expect(
      invoke(IpcChannels.ProvidersSave, undefined, { ...saved, id: '', format: 'bogus' })
    ).rejects.toThrow(/anthropic 或 openai/)
    await expect(
      invoke(IpcChannels.ProvidersSave, undefined, { ...saved, id: '', baseUrl: 'ftp://x' })
    ).rejects.toThrow(/http\(s\)/)
    await expect(
      invoke(IpcChannels.ProvidersSave, undefined, { ...saved, id: '', proxyUrl: 'socks5://x' })
    ).rejects.toThrow(/代理/)

    await invoke(IpcChannels.ProvidersRemove, undefined, saved.id)
    expect(await invoke(IpcChannels.ProvidersList)).toEqual({ providers: [] }) // 默认随删除清空
    await expect(invoke(IpcChannels.ProvidersRemove, undefined, 'ghost')).rejects.toThrow(/不存在/)
    await expect(invoke(IpcChannels.ProvidersSetDefault, undefined, 'ghost')).rejects.toThrow(/不存在/)

    // 空白 proxyUrl 归一为未设置（放末尾——save 会新增档案，不干扰上方列表断言）
    const blankProxy = await invoke<ProviderConfig>(IpcChannels.ProvidersSave, undefined, {
      ...saved,
      id: '',
      proxyUrl: '  '
    })
    expect(blankProxy.proxyUrl).toBeUndefined()
  })

  it('v1.4 createTask 带 provider/model：spawnClaude 收到注入 env、记录落 providerId/model', async () => {
    const provider = await invoke<ProviderConfig>(IpcChannels.ProvidersSave, undefined, {
      id: '',
      name: 'GLM',
      format: 'anthropic',
      baseUrl: 'https://open.bigmodel.cn/api/anthropic',
      apiKey: 'sk-test',
      apiKeyType: 'api_key',
      models: ['glm-4.6'],
      defaultModel: 'glm-4.6'
    })
    const projDir = join(h.tempDir, 'work', 'prov')
    mkdirSync(projDir, { recursive: true })
    const proj = await invoke<ProjectRecord>(IpcChannels.ProjectsAdd, projDir)

    const task = await invoke<TaskRecord>(IpcChannels.TasksCreate, proj.id, '联调', {
      isolation: 'shared',
      providerId: provider.id,
      model: 'glm-4.6'
    })
    expect(currentPty().spawnCalls[0]).toMatchObject({
      providerEnv: {
        ANTHROPIC_BASE_URL: 'https://open.bigmodel.cn/api/anthropic',
        ANTHROPIC_API_KEY: 'sk-test', // apiKeyType=api_key → x-api-key 形态
        ANTHROPIC_MODEL: 'glm-4.6'
      }
    })
    expect(task.providerId).toBe(provider.id)
    expect(task.model).toBe('glm-4.6')
  })

  it('v1.4 默认 provider 兜底：任务未指定时用默认 provider 的 defaultModel；无任何配置不注入', async () => {
    const provider = await invoke<ProviderConfig>(IpcChannels.ProvidersSave, undefined, {
      id: '',
      name: '默认网关',
      format: 'openai',
      baseUrl: 'https://gw.example/anthropic',
      apiKey: 'k',
      models: ['m1'],
      defaultModel: 'm1'
    })
    await invoke(IpcChannels.ProvidersSetDefault, undefined, provider.id)

    const projDir = join(h.tempDir, 'work', 'def')
    mkdirSync(projDir, { recursive: true })
    const proj = await invoke<ProjectRecord>(IpcChannels.ProjectsAdd, projDir)

    // 任务未指定 → 默认 provider + 其 defaultModel
    await invoke(IpcChannels.TasksCreate, proj.id, '默认链', { isolation: 'shared' })
    expect(currentPty().spawnCalls[0]).toMatchObject({
      providerEnv: { ANTHROPIC_BASE_URL: 'https://gw.example/anthropic', ANTHROPIC_AUTH_TOKEN: 'k', ANTHROPIC_MODEL: 'm1' }
    })

    // TasksSetProvider 事后清除 → 回退默认链（下次 spawn 生效——此处只验元数据）
    const task = (await invoke<TaskRecord[]>(IpcChannels.TasksList, proj.id))[0]
    const updated = await invoke<TaskRecord>(IpcChannels.TasksSetProvider, task.id, {
      providerId: '',
      model: 'custom-x'
    })
    expect(updated.providerId).toBeUndefined()
    expect(updated.model).toBe('custom-x')
    expect(taskUpdates()).toContainEqual(updated)

    // 取消默认 → 不再有任何注入（TasksSetProvider 只改元数据不 spawn；此为第 2 次 spawn）
    await invoke(IpcChannels.ProvidersSetDefault, undefined, '')
    await invoke(IpcChannels.TasksCreate, proj.id, '无注入', { isolation: 'shared' })
    expect(currentPty().spawnCalls[1].providerEnv).toBeUndefined()
  })

  it('v1.4 档位映射 + CLI 自主：slotModels 注入 ANTHROPIC_DEFAULT_*_MODEL；modelMode:auto 跳过 ANTHROPIC_MODEL', async () => {
    const provider = await invoke<ProviderConfig>(IpcChannels.ProvidersSave, undefined, {
      id: '',
      name: '档位网关',
      format: 'anthropic',
      baseUrl: 'https://slots.example/anthropic',
      apiKey: 'k',
      models: ['glm-4.6'],
      defaultModel: 'glm-4.6',
      slotModels: { sonnet: 'glm-4.6', haiku: 'glm-4.5-air' }
    })
    const projDir = join(h.tempDir, 'work', 'slots')
    mkdirSync(projDir, { recursive: true })
    const proj = await invoke<ProjectRecord>(IpcChannels.ProjectsAdd, projDir)

    // CLI 自主：无 ANTHROPIC_MODEL，档位映射照常
    await invoke(IpcChannels.TasksCreate, proj.id, '自主', {
      isolation: 'shared',
      providerId: provider.id,
      modelMode: 'auto'
    })
    expect(currentPty().spawnCalls[0].providerEnv).toMatchObject({
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'glm-4.6',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'glm-4.5-air'
    })
    expect(currentPty().spawnCalls[0].providerEnv).not.toHaveProperty('ANTHROPIC_MODEL')
    const autoTask = (await invoke<TaskRecord[]>(IpcChannels.TasksList, proj.id))[0]
    expect(autoTask.modelMode).toBe('auto')

    // 固定模型：ANTHROPIC_MODEL 与档位映射共存
    await invoke(IpcChannels.TasksCreate, proj.id, '固定', {
      isolation: 'shared',
      providerId: provider.id,
      model: 'glm-5'
    })
    expect(currentPty().spawnCalls[1].providerEnv).toMatchObject({
      ANTHROPIC_MODEL: 'glm-5',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'glm-4.6'
    })
  })

  it('v1.4.2 1M 声明：声明模型注入时追加 [1m] 后缀（主模型/档位/defaultModel）；未声明不动、已带后缀不重复', async () => {
    const provider = await invoke<ProviderConfig>(IpcChannels.ProvidersSave, undefined, {
      id: '',
      name: '1M 网关',
      format: 'anthropic',
      baseUrl: 'https://one.example/anthropic',
      apiKey: 'k',
      models: ['glm-5.3', 'glm-4.6', 'kimi-k2[1m]'],
      models1M: ['glm-5.3', 'kimi-k2[1m]'],
      defaultModel: 'glm-5.3',
      slotModels: { opus: 'glm-5.3', sonnet: 'glm-4.6' }
    })
    const projDir = join(h.tempDir, 'work', 'onem')
    mkdirSync(projDir, { recursive: true })
    const proj = await invoke<ProjectRecord>(IpcChannels.ProjectsAdd, projDir)

    // 任务模型命中声明 → [1m]；档位同样按声明处理（opus 命中、sonnet 未声明）
    await invoke(IpcChannels.TasksCreate, proj.id, 't1', {
      isolation: 'shared',
      providerId: provider.id,
      model: 'glm-5.3'
    })
    expect(currentPty().spawnCalls[0].providerEnv).toMatchObject({
      ANTHROPIC_MODEL: 'glm-5.3[1m]',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'glm-5.3[1m]',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'glm-4.6'
    })

    // 未声明 → 原样；模型本身已带后缀 → 不重复追加
    await invoke(IpcChannels.TasksCreate, proj.id, 't2', {
      isolation: 'shared',
      providerId: provider.id,
      model: 'glm-4.6'
    })
    expect(currentPty().spawnCalls[1].providerEnv).toMatchObject({ ANTHROPIC_MODEL: 'glm-4.6' })
    await invoke(IpcChannels.TasksCreate, proj.id, 't3', {
      isolation: 'shared',
      providerId: provider.id,
      model: 'kimi-k2[1m]'
    })
    expect(currentPty().spawnCalls[2].providerEnv).toMatchObject({ ANTHROPIC_MODEL: 'kimi-k2[1m]' })

    // 任务未指定模型 → defaultModel 命中声明同样追加
    await invoke(IpcChannels.TasksCreate, proj.id, 't4', {
      isolation: 'shared',
      providerId: provider.id
    })
    expect(currentPty().spawnCalls[3].providerEnv).toMatchObject({ ANTHROPIC_MODEL: 'glm-5.3[1m]' })
  })

  it('v1.4 模型探测：按 id 取档案请求 /v1/models（端点拼装+鉴权头+去重）；未知 id 报错', async () => {
    const provider = await invoke<ProviderConfig>(IpcChannels.ProvidersSave, undefined, {
      id: '',
      name: 'GW',
      format: 'anthropic',
      baseUrl: 'https://gw.example/api',
      apiKey: 'k',
      apiKeyType: 'api_key',
      models: ['m0']
    })
    const calls: Array<{ url: string; init?: RequestInit }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string | URL, init?: RequestInit) => {
        calls.push({ url: String(url), init })
        return new Response(JSON.stringify({ data: [{ id: 'm-2' }, { id: 'm-1' }, { id: 'm-2' }] }), {
          status: 200
        })
      })
    )
    try {
      const r = await invoke<{ ok: boolean; models?: string[] }>(
        IpcChannels.ProvidersProbeModels,
        undefined, // v1.7.0 cid（本机）
        provider.id
      )
      expect(r.ok).toBe(true)
      expect(r.models).toEqual(['m-2', 'm-1']) // 去重保序
      expect(calls[0].url).toBe('https://gw.example/api/v1/models')
      const headers = calls[0].init?.headers as Record<string, string>
      expect(headers['x-api-key']).toBe('k') // apiKeyType=api_key → x-api-key
      expect(headers['anthropic-version']).toBe('2023-06-01')
      // 探测按结果对象返回（不抛）：未知 id → ok:false + 错误文案
      const ghost = await invoke<{ ok: boolean; error?: string }>(
        IpcChannels.ProvidersProbeModels,
        undefined,
        'ghost'
      )
      expect(ghost.ok).toBe(false)
      expect(ghost.error).toContain('不存在')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('v1.4 网络代理（照搬 cc-switch）：proxyUrl 注入 HTTP(S)_PROXY 大小写双写 + NO_PROXY 本机豁免', async () => {
    const provider = await invoke<ProviderConfig>(IpcChannels.ProvidersSave, undefined, {
      id: '',
      name: '官方',
      format: 'anthropic',
      baseUrl: 'https://api.anthropic.com',
      apiKey: 'sk-official',
      models: [],
      proxyUrl: 'http://127.0.0.1:7890'
    })
    const projDir = join(h.tempDir, 'work', 'proxy')
    mkdirSync(projDir, { recursive: true })
    const proj = await invoke<ProjectRecord>(IpcChannels.ProjectsAdd, projDir)
    await invoke(IpcChannels.TasksCreate, proj.id, '官方直连', { isolation: 'shared', providerId: provider.id })
    expect(currentPty().spawnCalls[0].providerEnv).toMatchObject({
      ANTHROPIC_BASE_URL: 'https://api.anthropic.com',
      HTTP_PROXY: 'http://127.0.0.1:7890',
      HTTPS_PROXY: 'http://127.0.0.1:7890',
      http_proxy: 'http://127.0.0.1:7890',
      https_proxy: 'http://127.0.0.1:7890',
      NO_PROXY: '127.0.0.1,localhost',
      no_proxy: '127.0.0.1,localhost'
    })
  })

  it('v1.4 本地代理：start/status/stop + env 联动（运行中统一指本地代理，停止回退直注 provider 代理）', async () => {
    const provider = await invoke<ProviderConfig>(IpcChannels.ProvidersSave, undefined, {
      id: '',
      name: '官方',
      format: 'anthropic',
      baseUrl: 'https://api.anthropic.com',
      apiKey: 'k',
      models: [],
      proxyUrl: 'http://127.0.0.1:7890'
    })
    const projDir = join(h.tempDir, 'work', 'lproxy')
    mkdirSync(projDir, { recursive: true })
    const proj = await invoke<ProjectRecord>(IpcChannels.ProjectsAdd, projDir)

    // 初始 stopped（autoStart 缺省不开——测试环境零副作用）
    expect(await invoke<{ running: boolean }>(IpcChannels.ProxyStatus)).toMatchObject({ running: false })

    // 启动（真实隧道 server；12700 被占自动 +1）
    const started = await invoke<{ running: boolean; port: number; startedAt: string }>(
      IpcChannels.ProxyStart
    )
    expect(started.running).toBe(true)
    expect(started.port).toBeGreaterThanOrEqual(12700)
    expect(started.port).toBeLessThan(12700 + 20)

    // 运行中：env 统一指向本地代理（不再直注 7890）
    await invoke(IpcChannels.TasksCreate, proj.id, '经本地代理', { isolation: 'shared', providerId: provider.id })
    expect(currentPty().spawnCalls[0].providerEnv).toMatchObject({
      HTTP_PROXY: `http://127.0.0.1:${started.port}`,
      HTTPS_PROXY: `http://127.0.0.1:${started.port}`,
      NO_PROXY: '127.0.0.1,localhost'
    })

    // 停止 → 回退直注 provider 代理
    const stopped = await invoke<{ running: boolean }>(IpcChannels.ProxyStop)
    expect(stopped.running).toBe(false)
    await invoke(IpcChannels.TasksCreate, proj.id, '回退直注', { isolation: 'shared', providerId: provider.id })
    expect(currentPty().spawnCalls[1].providerEnv).toMatchObject({
      HTTP_PROXY: 'http://127.0.0.1:7890'
    })

    // proxyAutoStart 设置读写（settings.json 白名单字段）
    await invoke(IpcChannels.SettingsSet, { proxyAutoStart: true })
    const s = await invoke<{ proxyAutoStart?: boolean }>(IpcChannels.SettingsGet)
    expect(s.proxyAutoStart).toBe(true)
  })

  it('v1.2.0 SkillSearch/SkillMarketplaces：读注入的 marketplace 根；安装目标非法时直接返回错误（不 spawn）', async () => {
    // 注入根下无 known_marketplaces.json → 空结果不抛
    expect(await invoke(IpcChannels.SkillSearch, undefined, '', undefined, 50)).toEqual([])
    expect(await invoke(IpcChannels.SkillMarketplaces, undefined)).toEqual([])

    // 造一个 marketplace 检出 + known_marketplaces.json
    const marketDir = join(h.tempDir, 'market-home', 'marketplaces', 'official')
    mkdirSync(join(marketDir, '.claude-plugin'), { recursive: true })
    writeFileSync(
      join(marketDir, '.claude-plugin', 'marketplace.json'),
      JSON.stringify({
        name: 'official',
        plugins: [{ name: 'pdf-tools', description: 'PDF 处理', category: 'docs' }]
      })
    )
    const pluginsRoot = join(h.tempDir, 'market-home', '.claude', 'plugins')
    mkdirSync(pluginsRoot, { recursive: true })
    writeFileSync(
      join(pluginsRoot, 'known_marketplaces.json'),
      JSON.stringify({ official: { installLocation: marketDir } })
    )

    const found = await invoke<Array<{ installId: string; name: string }>>(IpcChannels.SkillSearch, undefined, 'pdf')
    expect(found.map((e) => e.installId)).toEqual(['pdf-tools@official'])
    expect(await invoke(IpcChannels.SkillSearch, undefined, 'nope')).toEqual([])
    expect(await invoke(IpcChannels.SkillMarketplaces, undefined)).toEqual([{ name: 'official', count: 1 }])

    // 安装目标不可信（目录内容来自外部）→ 白名单拦下，返回错误且不启动进程
    const bad = await invoke<{ ok: boolean; error?: string }>(
      IpcChannels.SkillMarketInstall,
      'pdf-tools@official&calc'
    )
    expect(bad.ok).toBe(false)
    expect(bad.error).toBeTruthy()
    const notString = await invoke<{ ok: boolean; error?: string }>(IpcChannels.SkillMarketInstall, undefined, 42)
    expect(notString.ok).toBe(false)
    expect(currentPty().spawnCalls).toHaveLength(0)
  })

  it('v0.5③ SkillsList：用户级+项目级合并（用户级根经注入缝指向 temp）', async () => {
    expect(await invoke<SkillInfo[]>(IpcChannels.SkillsList)).toEqual([])
    const userSkillDir = join(h.tempDir, 'skills-user', 'demo-skill')
    mkdirSync(userSkillDir, { recursive: true })
    writeFileSync(
      join(userSkillDir, 'SKILL.md'),
      '---\nname: demo-skill\ndescription: 演示\n---\n'
    )
    const projDir = join(h.tempDir, 'work', 'omega')
    mkdirSync(projDir, { recursive: true })
    const proj = await invoke<ProjectRecord>(IpcChannels.ProjectsAdd, projDir)
    const projSkillDir = join(projDir, '.claude', 'skills', 'proj-only')
    mkdirSync(projSkillDir, { recursive: true })
    writeFileSync(join(projSkillDir, 'SKILL.md'), '---\nname: proj-only\ndescription: 仅项目\n---\n')

    const list = await invoke<SkillInfo[]>(IpcChannels.SkillsList)
    expect(list).toHaveLength(2)
    expect(list.find((s) => s.source === 'user')).toMatchObject({ name: 'demo-skill' })
    expect(list.find((s) => s.source === 'project')).toMatchObject({
      name: 'proj-only',
      projectId: proj.id
    })
  })

  // ── v1.2.1 插件 skill（用户报障：市场装完列表里没有）───────────────────
  /** 造一个插件检出：<market-home>/.claude/plugins/cache/<market>/<plugin>/<ver>/skills/<name>/SKILL.md */
  function makeInstalledPlugin(
    pluginId: string,
    skillNames: string[],
    enabled: boolean
  ): void {
    const [plugin, market] = pluginId.split('@') as [string, string]
    const installPath = join(
      h.tempDir,
      'market-home',
      '.claude',
      'plugins',
      'cache',
      market,
      plugin,
      '1.0.0'
    )
    for (const name of skillNames) {
      const dir = join(installPath, 'skills', name)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: 插件技能\n---\n`)
    }
    const registryPath = join(h.tempDir, 'market-home', '.claude', 'plugins', 'installed_plugins.json')
    let registry: { version: number; plugins: Record<string, unknown> } = { version: 2, plugins: {} }
    try {
      registry = JSON.parse(readFileSync(registryPath, 'utf8')) as typeof registry
    } catch {
      /* 首次写入 */
    }
    registry.plugins[pluginId] = [{ scope: 'user', installPath, version: '1.0.0' }]
    mkdirSync(join(h.tempDir, 'market-home', '.claude', 'plugins'), { recursive: true })
    writeFileSync(registryPath, JSON.stringify(registry))

    const settingsPath = join(h.tempDir, 'market-home', '.claude', 'settings.json')
    let settings: { enabledPlugins?: Record<string, boolean> } = {}
    try {
      settings = JSON.parse(readFileSync(settingsPath, 'utf8')) as typeof settings
    } catch {
      /* 首次写入 */
    }
    settings.enabledPlugins = { ...(settings.enabledPlugins ?? {}), [pluginId]: enabled }
    writeFileSync(settingsPath, JSON.stringify(settings))
  }

  it('v1.2.1 市场安装的插件 skill 出现在已安装列表（source=plugin + pluginId + 启用态）', async () => {
    makeInstalledPlugin('skill-creator@official', ['skill-creator'], true)
    makeInstalledPlugin('postman@official', ['ai-readiness', 'api-discovery'], false)

    const list = await invoke<SkillInfo[]>(IpcChannels.SkillsList)
    const plugins = list.filter((s) => s.source === 'plugin')
    expect(plugins.map((s) => s.name).sort()).toEqual([
      'ai-readiness',
      'api-discovery',
      'skill-creator'
    ])
    expect(plugins.find((s) => s.name === 'skill-creator')).toMatchObject({
      pluginId: 'skill-creator@official',
      pluginEnabled: true
    })
    // 停用插件的 skill 也列出（界面标「已停用」），否则用户以为装了就能用
    expect(plugins.find((s) => s.name === 'ai-readiness')).toMatchObject({
      pluginId: 'postman@official',
      pluginEnabled: false
    })
  })

  it('v1.2.1 插件 skill 不可走 removeSkill（交由插件机制管理）', async () => {
    makeInstalledPlugin('skill-creator@official', ['skill-creator'], true)
    const [skill] = (await invoke<SkillInfo[]>(IpcChannels.SkillsList)).filter(
      (s) => s.source === 'plugin'
    )
    await expect(
      invoke(IpcChannels.SkillsRemove, undefined, skill)
    ).rejects.toThrow(/插件机制/)
  })

  it('v1.2.1 SkillPluginSetEnabled：白名单外的 id / 未安装 id 不启动进程；合法 id 走 enable|disable', async () => {
    makeInstalledPlugin('skill-creator@official', ['skill-creator'], true)

    const badId = await invoke<{ ok: boolean; error?: string }>(
      IpcChannels.SkillPluginSetEnabled,
      undefined, // v1.7.0 cid（本机）
      'x@y&calc',
      true
    )
    expect(badId.ok).toBe(false)
    const notInstalled = await invoke<{ ok: boolean; error?: string }>(
      IpcChannels.SkillPluginSetEnabled,
      undefined, // v1.7.0 cid（本机）
      'ghost@official',
      false
    )
    expect(notInstalled.ok).toBe(false)
    expect(notInstalled.error).toContain('未安装')
    expect(currentPty().spawnCalls).toHaveLength(0) // 不经 PtyManager

    // 合法 id：argv 形状由单元层断言（不真起 CLI 进程——假 id 的 enable/disable 没有任何本地副作用）
    const runPlugin = vi
      .spyOn(CliRunner.prototype, 'runPlugin')
      .mockResolvedValue({ commandId: 'skill-toggle-test' })
    try {
      const off = await invoke<{ ok: boolean; commandId?: string }>(
        IpcChannels.SkillPluginSetEnabled,
        undefined, // v1.7.0 cid（本机）
        'skill-creator@official',
        false
      )
      expect(off).toEqual({ ok: true, commandId: 'skill-toggle-test' })
      expect(runPlugin).toHaveBeenLastCalledWith([
        'plugin',
        'disable',
        'skill-creator@official',
        '-s',
        'user'
      ])
      await invoke(IpcChannels.SkillPluginSetEnabled, undefined, 'skill-creator@official', true)
      expect(runPlugin).toHaveBeenLastCalledWith([
        'plugin',
        'enable',
        'skill-creator@official',
        '-s',
        'user'
      ])
    } finally {
      runPlugin.mockRestore()
    }
  })
})

/**
 * v2.3.0 注意力事件 × 托盘待答复计数（确认单 1.1 / 1.2 / 1.33）。
 * 与上面用例分开建 ctx：这里需要 `onAttentionChange` 旁路，故每个用例自己 `boot()`。
 */
describe('v2.3.0 注意力事件与托盘待答复计数（createAppContext + onAttentionChange）', () => {
  /** 每次值变化的 awaiting 计数序列（仅变化时追加——见各用例的 toEqual 断言） */
  let awaitingChanges: number[]
  let ctx: AppContext

  /** 建上下文（onAttentionChange 固定接入；extra 供个别用例追加注入） */
  function boot(extra: { connection?: ConnectionManager } = {}): void {
    awaitingChanges = []
    ctx = registerIpcHandlers(
      createAppContext({
        onAttentionChange: (c) => awaitingChanges.push(c.awaiting),
        ...extra
      })
    )
    h.ctx = ctx
  }

  beforeEach(() => {
    h.tempDir = mkdtempSync(join(tmpdir(), 'cwb-ipc-'))
    process.env['CWB_HOOK_SETTINGS_DIR'] = settingsDir()
    process.env['CWB_SKILLS_USER_ROOT'] = join(h.tempDir, 'skills-user')
    process.env['CWB_SKILLS_MARKET_HOME'] = join(h.tempDir, 'market-home')
    h.handleCalls.length = 0
    h.onCalls.length = 0
    h.sent.length = 0
    h.ptyInstances.length = 0
    h.dialogResult = { canceled: false, filePaths: [] }
    h.ctx = null
  })

  afterEach(() => {
    delete process.env['CWB_HOOK_SETTINGS_DIR']
    delete process.env['CWB_SKILLS_USER_ROOT']
    delete process.env['CWB_SKILLS_MARKET_HOME']
    rmSync(h.tempDir, { recursive: true, force: true })
  })

  /** v2.3.0 cwb:event:task-attention 广播流 */
  function attentionEvents(): TaskAttentionEvent[] {
    return h.sent
      .filter((e) => e.channel === IpcChannels.TaskAttention)
      .map((e) => e.payload as TaskAttentionEvent)
  }

  /** 新建一个 shared 任务（非 git 目录——终态不触发审查提示的 git 调用） */
  async function createSharedTask(
    dirName: string,
    name: string
  ): Promise<{ proj: ProjectRecord; task: TaskRecord }> {
    const projDir = join(h.tempDir, 'work', dirName)
    mkdirSync(projDir, { recursive: true })
    const proj = await invoke<ProjectRecord>(IpcChannels.ProjectsAdd, projDir)
    const task = await invoke<TaskRecord>(IpcChannels.TasksCreate, proj.id, name, {
      isolation: 'shared'
    })
    return { proj, task }
  }

  /** 读该任务 settings 里某事件的 hook URL 并 POST（真实 HTTP 往返；响应返回时裁决已落定） */
  async function postHook(taskId: string, event: string, body = '{}'): Promise<void> {
    const parsed = JSON.parse(readFileSync(settingsPathOf(taskId), 'utf8')) as {
      hooks: Record<string, Array<{ hooks: Array<{ url: string }> }>>
    }
    const url = parsed.hooks[event]?.[0]?.hooks[0]?.url
    if (url === undefined) throw new Error(`no hook url for ${event}`)
    const res = await fetch(url, { method: 'POST', body })
    expect(res.status).toBe(200)
  }

  async function statusOf(taskId: string): Promise<string | undefined> {
    return (await invoke<TaskRecord[]>(IpcChannels.TasksList)).find((t) => t.id === taskId)?.status
  }

  it('真实 hook：POST PermissionRequest → 广播 { channel: TaskAttention, payload: { kind: permission, … } }，且在活动态广播之后', async () => {
    boot()
    const { task } = await createSharedTask('attn', '注意力')
    const before = h.sent.length
    await postHook(
      task.id,
      'PermissionRequest',
      JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls' } })
    )

    const channels = h.sent.slice(before).map((e) => e.channel)
    const idxActivity = channels.indexOf(IpcChannels.TaskActivity)
    const idxAttention = channels.indexOf(IpcChannels.TaskAttention)
    expect(idxActivity).toBeGreaterThanOrEqual(0)
    expect(idxAttention).toBeGreaterThan(idxActivity) // 先活动态、后注意力事件

    expect(attentionEvents()).toEqual([
      {
        taskId: task.id,
        kind: 'permission',
        at: expect.any(Number),
        firstAt: expect.any(Number),
        seq: 1,
        questions: 1,
        episodeQuestions: 1
      }
    ])
    expect(attentionEvents()[0]?.firstAt).toBe(attentionEvents()[0]?.at)
  })

  it('onAttentionChange 仅在值变化时触发：同一任务第二条待答复 hook 不产生 0→1 之外的调用；attentionAwaitingCount 同源', async () => {
    boot()
    const { task } = await createSharedTask('count', '计数')
    expect(awaitingChanges).toEqual([]) // 初值 0：不回调
    expect(ctx.attentionAwaitingCount()).toBe(0)

    await postHook(task.id, 'PermissionRequest')
    expect(awaitingChanges).toEqual([1])
    expect(ctx.attentionAwaitingCount()).toBe(1)

    await postHook(task.id, 'PreToolUse') // 粘滞期内第二个待答复
    expect(attentionEvents()).toHaveLength(2) // 事件照发
    expect(awaitingChanges).toEqual([1]) // 计数未变：不回调

    await postHook(task.id, 'Stop') // 离开 awaiting
    expect(awaitingChanges).toEqual([1, 0])
    expect(ctx.attentionAwaitingCount()).toBe(0)
  })

  it('多任务求和；只有 running 计入（待答复中的任务停止后不计）', async () => {
    boot()
    const a = await createSharedTask('multi-a', '甲')
    const b = await createSharedTask('multi-b', '乙')
    await postHook(a.task.id, 'PermissionRequest')
    await postHook(b.task.id, 'Elicitation')
    expect(awaitingChanges).toEqual([1, 2])

    // 甲在待答复中被显式停止：活动态仍停在 awaiting，但 status 不再是 running → 不计
    await invoke(IpcChannels.TasksStop, a.task.id)
    expect(ctx.activity.current(a.task.id)).toBe('awaiting')
    expect(awaitingChanges).toEqual([1, 2, 1])
  })

  it('任务在 heldTaskIds 里时计数不含它；挂起登记的 +1 / −1 都刷新计数', async () => {
    boot()
    const { task } = await createSharedTask('held', '挂起')
    await postHook(task.id, 'PermissionRequest')
    expect(awaitingChanges).toEqual([1])

    ctx.answer.handleServerPending('conn-1', {
      pendingId: 'p-1',
      taskId: task.id,
      event: 'PermissionRequest',
      kind: 'permission',
      taskName: '挂起',
      questions: []
    })
    expect(ctx.heldTaskIds.has(task.id)).toBe(true)
    expect(awaitingChanges).toEqual([1, 0])

    ctx.answer.handleServerResolved('conn-1', 'p-1', task.id, 'phone', 'cancelled')
    expect(ctx.heldTaskIds.has(task.id)).toBe(false)
    expect(awaitingChanges).toEqual([1, 0, 1])
  })

  it('显式停止不发 exit（状态确已落 stopped；计数回落；通知器 forgetTask 被调）', async () => {
    boot()
    const { task } = await createSharedTask('stop', '显式停止')
    await postHook(task.id, 'PermissionRequest')
    const forget = vi.spyOn(ctx.desktopNotify, 'forgetTask')

    await invoke(IpcChannels.TasksStop, task.id)
    expect(await statusOf(task.id)).toBe('stopped') // 前提：确实停了（非「什么都没发生」）
    expect(attentionEvents().map((e) => e.kind)).toEqual(['permission']) // 无 exit
    expect(awaitingChanges).toEqual([1, 0])
    expect(forget).toHaveBeenCalledTimes(1)
    expect(forget).toHaveBeenCalledWith(task.id)
  })

  it('quiet 停止不发 exit（状态确已落 stopped）', async () => {
    boot()
    const { task } = await createSharedTask('quiet', '静默停止')
    await ctx.stopTask(task.id, { quiet: true })
    expect(await statusOf(task.id)).toBe('stopped') // 前提
    expect(attentionEvents()).toEqual([])
  })

  it('应用退出中（markQuitting 已置位）不发 exit（状态确已落 exited）', async () => {
    boot()
    const { task } = await createSharedTask('quit', '退出中')
    ctx.markQuitting()
    currentPty().kill(task.id)
    expect(await statusOf(task.id)).toBe('exited') // 前提
    expect(attentionEvents()).toEqual([])
  })

  it('进程自行退出发 exit（firstAt=at、seq=1、questions=0）；终态调用 forgetTask；重复退出不重发', async () => {
    boot()
    const { task } = await createSharedTask('exit', '退出事件')
    const forget = vi.spyOn(ctx.desktopNotify, 'forgetTask')

    currentPty().kill(task.id)
    expect(await statusOf(task.id)).toBe('exited')
    expect(attentionEvents()).toEqual([
      {
        taskId: task.id,
        kind: 'exit',
        at: expect.any(Number),
        firstAt: expect.any(Number),
        seq: 1,
        questions: 0,
        episodeQuestions: 0
      }
    ])
    expect(attentionEvents()[0]?.firstAt).toBe(attentionEvents()[0]?.at)
    expect(forget).toHaveBeenCalledTimes(1)
    expect(forget).toHaveBeenCalledWith(task.id)

    currentPty().callbacks.onExit(task.id) // 终态幂等：不重复发
    expect(attentionEvents()).toHaveLength(1)
  })

  it('删除任务 / 删除项目连带删任务 → 计数回落 + forgetTask', async () => {
    boot()
    const a = await createSharedTask('del-a', '删任务')
    const b = await createSharedTask('del-b', '删项目')
    await postHook(a.task.id, 'PermissionRequest')
    await postHook(b.task.id, 'PermissionRequest')
    expect(awaitingChanges).toEqual([1, 2])
    const forget = vi.spyOn(ctx.desktopNotify, 'forgetTask')

    await ctx.removeTask(a.task.id, { deleteWorktree: false })
    expect(awaitingChanges).toEqual([1, 2, 1])
    expect(forget).toHaveBeenCalledWith(a.task.id)

    await ctx.removeProject(b.proj.id)
    expect(awaitingChanges).toEqual([1, 2, 1, 0])
    expect(forget).toHaveBeenCalledWith(b.task.id)
    expect(ctx.attentionAwaitingCount()).toBe(0)
  })

  it('世代认领：记录为 running 但无活动态的任务（重启后被认领的保活任务）→ 采纳 hook 的世代；非 running 记录仍丢弃', async () => {
    boot()
    const live = await createSharedTask('adopt-live', '保活')
    const dead = await createSharedTask('adopt-dead', '已停')
    await invoke(IpcChannels.TasksStop, dead.task.id)

    // 模拟「重启后被认领」：本进程没有这两个任务的 noteSpawn（活动态被清掉）
    ctx.activity.forget(live.task.id)
    ctx.activity.forget(dead.task.id)
    expect(ctx.activity.current(live.task.id)).toBeUndefined()

    const post = (taskId: string, epoch: number): Promise<Response> =>
      fetch(`http://127.0.0.1:${ctx.activity.port}/hook/PermissionRequest?e=${epoch}&t=${taskId}`, {
        method: 'POST',
        body: '{}'
      })
    expect((await post(dead.task.id, 5)).status).toBe(200) // 非 running：不认领
    expect(ctx.activity.current(dead.task.id)).toBeUndefined()
    expect(awaitingChanges).toEqual([])

    expect((await post(live.task.id, 5)).status).toBe(200) // running：采纳世代 5
    expect(ctx.activity.current(live.task.id)).toBe('awaiting')
    expect(awaitingChanges).toEqual([1])
    expect(attentionEvents().map((e) => e.kind)).toEqual(['permission'])

    // 采纳后异代 hook 照旧丢弃
    await post(live.task.id, 6)
    expect(ctx.activity.current(live.task.id)).toBe('awaiting')
    expect(attentionEvents()).toHaveLength(1)
  })

  it('挂起登记残留：连接断开（releaseAll 不经 onResolved）→ 非 connected 态按连接清空挂起登记并刷新计数；connected 态不清', async () => {
    const stateCbs: Array<(e: ConnectionStateChangedEvent) => void> = []
    const connection = {
      onStateChange: (cb: (e: ConnectionStateChangedEvent) => void) => {
        stateCbs.push(cb)
        return () => {}
      },
      onLog: () => () => {}
    } as unknown as ConnectionManager
    boot({ connection })
    const { task } = await createSharedTask('release', '断连')
    await postHook(task.id, 'PermissionRequest')

    ctx.answer.handleServerPending('conn-1', {
      pendingId: 'p-1',
      taskId: task.id,
      event: 'PermissionRequest',
      kind: 'permission',
      taskName: '断连',
      questions: []
    })
    expect(ctx.heldTaskIds.size).toBe(1)
    expect(awaitingChanges).toEqual([1, 0])

    // 前提：ipc 确实订阅了连接状态
    expect(stateCbs.length).toBeGreaterThan(0)
    // connected 态：挂起仍有效，不清
    for (const cb of stateCbs) cb({ connectionId: 'conn-1', state: 'connected' })
    expect(ctx.heldTaskIds.size).toBe(1)
    expect(awaitingChanges).toEqual([1, 0])

    // 断连：releaseAll 只 resolve 挂起的 Promise、不回调 onResolved——登记必须在此清，
    // 否则任务被永久排除出托盘待答复计数
    for (const cb of stateCbs) cb({ connectionId: 'conn-1', state: 'reconnecting', attempt: 1 })
    expect(ctx.heldTaskIds.size).toBe(0)
    expect(awaitingChanges).toEqual([1, 0, 1])
    expect(ctx.attentionAwaitingCount()).toBe(1)
  })

  /**
   * v2.3.0 S2b：连接替身——状态回调可注入；远程分支用到的 exec / sftp 走最小桩
   * （HOME=/home/vm；settings 写入被记录，供读取某次 spawn 捕获的世代）。
   */
  function fakeConnection(): {
    connection: ConnectionManager
    settingsWrites: Array<{ path: string; content: string }>
    emitState: (connectionId: string, state: ConnectionStateChangedEvent['state']) => void
  } {
    const stateCbs: Array<(e: ConnectionStateChangedEvent) => void> = []
    const settingsWrites: Array<{ path: string; content: string }> = []
    const connection = {
      onStateChange: (cb: (e: ConnectionStateChangedEvent) => void) => {
        stateCbs.push(cb)
        return () => {}
      },
      onLog: () => () => {},
      getState: () => 'offline',
      connect: async () => {},
      exec: async () => ({ code: 0, stdout: '/home/vm\n', stderr: '' }),
      sftp: async () => ({
        writeFile: async (path: string, content: string) => {
          settingsWrites.push({ path, content })
        },
        readFile: async () => {
          throw new Error('not found') // VM 侧 ~/.cwb/providers.json 不存在 → 不注入
        }
      })
    } as unknown as ConnectionManager
    return {
      connection,
      settingsWrites,
      emitState: (connectionId, state) => {
        for (const cb of [...stateCbs]) cb({ connectionId, state })
      }
    }
  }

  /** VM 侧 settings 内容里 PermissionRequest 的 hook 世代（URL 的 e=） */
  function epochOfSettings(write: { path: string; content: string } | undefined): number {
    if (write === undefined) throw new Error('no settings write captured')
    const parsed = JSON.parse(write.content) as {
      hooks: Record<string, Array<{ hooks: Array<{ url: string }> }>>
    }
    const url = parsed.hooks.PermissionRequest?.[0]?.hooks[0]?.url
    const m = url !== undefined ? /[?&]e=(\d+)/.exec(url) : null
    if (m === null) throw new Error(`no epoch in hook url: ${String(url)}`)
    return Number(m[1])
  }

  /**
   * 远程项目（连接离线注册——不探测不导入）+ 远程任务：走 ctx 的远程分支建
   * （settings 经 sftp 写 VM；spawn 结果由打桩入口决定）。调用方须先对
   * RemotePtyHub.prototype.hookUrlBaseFor / RemotePtyManager.prototype.spawnClaudeWithOutcome 打桩
   * ——本文件无传输工厂注入缝，真实 spawn 无法在此驱动。
   */
  async function createRemoteTask(
    conn: ReturnType<typeof fakeConnection>,
    dirName: string,
    name: string
  ): Promise<{ task: TaskRecord; firstEpoch: number }> {
    const dir = join(h.tempDir, 'work', dirName)
    mkdirSync(dir, { recursive: true })
    const proj = await invoke<ProjectRecord>(IpcChannels.ProjectsAdd, dir, 'conn-vm')
    const task = await invoke<TaskRecord>(IpcChannels.TasksCreate, proj.id, name, {
      isolation: 'shared'
    })
    expect(await statusOf(task.id)).toBe('running')
    return { task, firstEpoch: epochOfSettings(conn.settingsWrites.at(-1)) }
  }

  /** 直接按世代 POST PermissionRequest（远程任务的 settings 不落本机，故不读 settings 文件） */
  function postEpoch(epoch: number, taskId: string): Promise<Response> {
    return fetch(
      `http://127.0.0.1:${ctx.activity.port}/hook/PermissionRequest?e=${epoch}&t=${taskId}`,
      { method: 'POST', body: '{}' }
    )
  }

  it('v2.3.0 恢复后接回旧进程（attached）→ 旧世代的 hook 被采纳、活动态变红；采纳后异代 hook 仍丢弃', async () => {
    const conn = fakeConnection()
    boot({ connection: conn.connection })
    try {
      vi.spyOn(RemotePtyHub.prototype, 'hookUrlBaseFor').mockResolvedValue('http://127.0.0.1:31280')
      const spawn = vi
        .spyOn(RemotePtyManager.prototype, 'spawnClaudeWithOutcome')
        .mockResolvedValue('spawned')
      const { task, firstEpoch } = await createRemoteTask(conn, 'gen-attach', '再挂')
      // 模拟「本地记录 stopped 而 VM 进程仍活」：停止只落本地状态（替身不杀远端）
      await invoke(IpcChannels.TasksStop, task.id)
      expect(await statusOf(task.id)).toBe('stopped')

      spawn.mockResolvedValue('attached') // resume 撞上 server 存活任务 → 接回旧进程
      await invoke<TaskRecord>(IpcChannels.TasksResume, task.id)
      expect(await statusOf(task.id)).toBe('running') // 前提：恢复确实成功

      // 旧进程沿用首建时的世代——采纳：活动态变红、计数 1
      expect((await postEpoch(firstEpoch, task.id)).status).toBe(200)
      expect(ctx.activity.current(task.id)).toBe('awaiting')
      expect(awaitingChanges).toEqual([1])
      expect(attentionEvents().map((e) => e.kind)).toEqual(['permission'])
      // 采纳后异代（含本次 resume 自增出的世代）照旧丢弃——世代校验未被放宽
      expect((await postEpoch(firstEpoch + 1, task.id)).status).toBe(200)
      expect((await postEpoch(firstEpoch + 7, task.id)).status).toBe(200)
      expect(attentionEvents()).toHaveLength(1)
      expect(ctx.activity.current(task.id)).toBe('awaiting')
      expect(awaitingChanges).toEqual([1])
    } finally {
      vi.restoreAllMocks()
    }
  })

  it('v2.3.0 恢复后重新 spawn（spawned）→ 新世代 hook 生效、旧世代 hook 仍丢弃（不放宽成「第一个 hook 的世代为准」）', async () => {
    const conn = fakeConnection()
    boot({ connection: conn.connection })
    try {
      vi.spyOn(RemotePtyHub.prototype, 'hookUrlBaseFor').mockResolvedValue('http://127.0.0.1:31280')
      const spawn = vi
        .spyOn(RemotePtyManager.prototype, 'spawnClaudeWithOutcome')
        .mockResolvedValue('spawned')
      const { task, firstEpoch } = await createRemoteTask(conn, 'gen-respawn', '重起')
      await invoke(IpcChannels.TasksStop, task.id)
      const writesBefore = conn.settingsWrites.length

      await invoke<TaskRecord>(IpcChannels.TasksResume, task.id) // server 上已消亡 → 新起进程
      expect(await statusOf(task.id)).toBe('running') // 前提：恢复确实成功
      expect(spawn).toHaveBeenCalledTimes(2) // 首建 + 本次 resume
      // resume 重写的 settings 捕获新世代（noteSpawn 自增）
      const resumedEpoch = epochOfSettings(conn.settingsWrites[writesBefore])
      expect(resumedEpoch).toBe(firstEpoch + 1)

      // 旧进程世代的 hook（迟到）→ 丢弃：活动态不动、无注意力事件、计数不变
      expect((await postEpoch(firstEpoch, task.id)).status).toBe(200)
      expect(ctx.activity.current(task.id)).toBe('idle')
      expect(attentionEvents()).toEqual([])
      expect(awaitingChanges).toEqual([])
      // 新世代 → 生效
      expect((await postEpoch(resumedEpoch, task.id)).status).toBe(200)
      expect(ctx.activity.current(task.id)).toBe('awaiting')
      expect(attentionEvents().map((e) => e.kind)).toEqual(['permission'])
      expect(awaitingChanges).toEqual([1])
    } finally {
      vi.restoreAllMocks()
    }
  })

  /**
   * 本地任务真实挂起（走 answerBridge.requestHold 的全部门控），分两步：
   * 1) fireLocalHold：POST 可作答 hook。响应要等挂起落定，故不 await——返回该 fetch 供用例
   *    收尾（async 函数 return Promise 会被展平等待，不能包在 async 里返回）；
   * 2) ackLocalHold：等上行帧 → 测试扮演 server 回执（handleServerPending 命中本地上行的
   *    pendingId 即 ack）→ 等 bridge 在续体里回调 onPending（登记落定）。
   */
  function fireLocalHold(taskId: string): Promise<Response> {
    const parsed = JSON.parse(readFileSync(settingsPathOf(taskId), 'utf8')) as {
      hooks: Record<string, Array<{ hooks: Array<{ url: string }> }>>
    }
    const url = parsed.hooks.PermissionRequest?.[0]?.hooks[0]?.url
    if (url === undefined) throw new Error(`no hook url for PermissionRequest (${taskId})`)
    return fetch(url, {
      method: 'POST',
      body: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls' } })
    })
  }

  async function ackLocalHold(uplinked: ClientFrame[], taskId: string): Promise<void> {
    const found: { view: AnswerPendingView | undefined } = { view: undefined }
    await vi.waitFor(() => {
      for (const frame of uplinked) {
        if (frame.type === 'answer.pending' && frame.pending.taskId === taskId) found.view = frame.pending
      }
      expect(found.view).toBeDefined() // 前提：本地挂起确实上行了（否则后面无登记可清）
    })
    const view = found.view
    if (view === undefined) throw new Error('unreachable')
    ctx.answer.handleServerPending('conn-a', view, `https://example.invalid/${view.pendingId}`)
    await vi.waitFor(() => expect(ctx.heldTaskIds.has(taskId)).toBe(true))
  }

  it('v2.3.0 挂起登记精确清理：断连 → 清该连接分桶 + 全部本地挂起登记（releaseAll 不经 onResolved）；仍连接的其它连接上的远程挂起保留', async () => {
    const conn = fakeConnection()
    boot({ connection: conn.connection })
    try {
      // 本地挂起走真实 requestHold：answer 开启 + 可承载连接固定为 conn-a + 上行帧视为送出
      await invoke(IpcChannels.AnswerConfigSet, undefined, { enabled: true })
      vi.spyOn(ctx.remotePty, 'answerConnectionId').mockResolvedValue('conn-a')
      const uplinked: ClientFrame[] = []
      vi.spyOn(ctx.remotePty, 'sendFrame').mockImplementation((_cid, frame) => {
        uplinked.push(frame)
        return true
      })
      const localA = await createSharedTask('held-local-a', '本地甲')
      const localB = await createSharedTask('held-local-b', '本地乙')
      const remoteA = await createSharedTask('held-remote-a', '远程甲')
      const remoteB = await createSharedTask('held-remote-b', '远程乙')
      const remoteC = await createSharedTask('held-remote-c', '远程丙')
      const pendingOf = (id: string, name: string): AnswerPendingView => ({
        pendingId: `srv-${id}`,
        taskId: id,
        event: 'PermissionRequest',
        kind: 'permission',
        taskName: name,
        questions: []
      })
      // 远程任务先进入待答复（空体 hook 不可作答 → 立即 200，不挂起）
      for (const t of [remoteA, remoteB, remoteC]) await postHook(t.task.id, 'PermissionRequest')
      // 远程挂起：pendingId 由 server 生成，经 handleServerPending 的远程路径回调 onPending
      ctx.answer.handleServerPending('conn-a', pendingOf(remoteA.task.id, '远程甲'))
      ctx.answer.handleServerPending('conn-b', pendingOf(remoteB.task.id, '远程乙'))
      ctx.answer.handleServerPending('conn-c', pendingOf(remoteC.task.id, '远程丙'))
      // 本地挂起 ×2（都由 conn-a 承载）——此时本地甲/乙的活动态都是 awaiting
      const responses = [fireLocalHold(localA.task.id), fireLocalHold(localB.task.id)]
      await ackLocalHold(uplinked, localA.task.id)
      await ackLocalHold(uplinked, localB.task.id)
      expect(ctx.heldTaskIds.size).toBe(5)
      expect(ctx.attentionAwaitingCount()).toBe(0)

      // ① 断的是非承载连接 conn-c：C 自己的远程挂起随连接清；本地挂起被 releaseAll 释放
      //    （不经 onResolved）→ 登记必须一并清；仍连接的 A / B 上的远程挂起保留
      conn.emitState('conn-c', 'reconnecting')
      expect(ctx.heldTaskIds.has(localA.task.id)).toBe(false)
      expect(ctx.heldTaskIds.has(localB.task.id)).toBe(false)
      expect(ctx.heldTaskIds.has(remoteC.task.id)).toBe(false)
      expect(ctx.heldTaskIds.has(remoteA.task.id)).toBe(true)
      expect(ctx.heldTaskIds.has(remoteB.task.id)).toBe(true)
      expect(ctx.attentionAwaitingCount()).toBe(3) // 本地甲/乙 + 远程丙回到计数

      // ② 承载连接 conn-a 断开（先在仍连接的 A 上再挂一条本地任务作对照）：A 分桶整体清
      //    （其上的远程挂起 + 全部本地挂起）；B 仍连接 → 远程挂起保留
      const localC = await createSharedTask('held-local-c', '本地丙')
      responses.push(fireLocalHold(localC.task.id))
      await ackLocalHold(uplinked, localC.task.id)
      conn.emitState('conn-a', 'offline')
      expect(ctx.heldTaskIds.has(localC.task.id)).toBe(false)
      expect(ctx.heldTaskIds.has(remoteA.task.id)).toBe(false)
      expect(ctx.heldTaskIds.has(remoteB.task.id)).toBe(true)
      expect(ctx.attentionAwaitingCount()).toBe(5)

      // 挂起的 hook 响应随 releaseAll 落定（200 空体回落 TUI）
      for (const response of responses) expect((await response).status).toBe(200)
    } finally {
      ctx.answer.releaseAll() // 早退路径也不留悬挂的 hook 请求
      vi.restoreAllMocks()
    }
  })

  it('v2.3.0 任务转终态 → 清它的挂起登记（收口评审 V-4b）：本地与远程挂起都清；重新跑起来后的待答复不再被陈旧登记排除', async () => {
    const conn = fakeConnection()
    boot({ connection: conn.connection })
    const responses: Promise<Response>[] = []
    try {
      vi.spyOn(RemotePtyHub.prototype, 'hookUrlBaseFor').mockResolvedValue('http://127.0.0.1:31280')
      vi.spyOn(RemotePtyManager.prototype, 'spawnClaudeWithOutcome').mockResolvedValue('spawned')
      await invoke(IpcChannels.AnswerConfigSet, undefined, { enabled: true })
      vi.spyOn(ctx.remotePty, 'answerConnectionId').mockResolvedValue('conn-a')
      const uplinked: ClientFrame[] = []
      vi.spyOn(ctx.remotePty, 'sendFrame').mockImplementation((_cid, frame) => {
        uplinked.push(frame)
        return true
      })
      const local = await createSharedTask('held-stop-local', '本地停')
      const remote = await createRemoteTask(conn, 'held-stop-remote', '远程停')
      responses.push(fireLocalHold(local.task.id))
      await ackLocalHold(uplinked, local.task.id)
      ctx.answer.handleServerPending('conn-a', {
        pendingId: 'srv-held-stop',
        taskId: remote.task.id,
        event: 'PermissionRequest',
        kind: 'permission',
        taskName: '远程停',
        questions: []
      })
      await vi.waitFor(() => expect(ctx.heldTaskIds.size).toBe(2))
      expect(ctx.attentionAwaitingCount()).toBe(0) // 前提：两条挂起都被排除出计数

      // 任务在挂起中被停止：hook 进程随任务被杀，bridge 与 server 上的 pending 不经 onResolved
      await invoke(IpcChannels.TasksStop, local.task.id)
      expect(await statusOf(local.task.id)).toBe('stopped')
      expect(ctx.heldTaskIds.has(local.task.id)).toBe(false)
      await invoke(IpcChannels.TasksStop, remote.task.id)
      expect(await statusOf(remote.task.id)).toBe('stopped')
      expect(ctx.heldTaskIds.size).toBe(0)

      // 重新跑起来后再次待答复（关掉手机应答 → 不挂起，hook 立即回落 TUI）：照常计入
      await invoke(IpcChannels.AnswerConfigSet, undefined, { enabled: false })
      await invoke<TaskRecord>(IpcChannels.TasksResume, local.task.id)
      expect(await statusOf(local.task.id)).toBe('running')
      expect((await fireLocalHold(local.task.id)).status).toBe(200)
      await vi.waitFor(() => expect(ctx.attentionAwaitingCount()).toBe(1))
    } finally {
      // 被停止任务的那条挂起 hook 请求在 bridge 里仍悬挂（任务被杀不经 onResolved）——这里落定
      ctx.answer.releaseAll()
      for (const response of responses) await response.catch(() => {})
      vi.restoreAllMocks()
    }
  })
})

/**
 * v2.3.0 桌面提醒装配（确认单 1.21–1.26 / 1.31；装配点 A-2 / A-3 / A-4 / A-12）。
 * 通知器自身的逻辑在 desktop-notify.test.ts；这里只验 createAppContext 的接线：注意力事件
 * → 通知器、前台上报 → 抑制、点击 → revealWindow 后 NotifyOpen、发送失败 → NotifyFailed、
 * 挂起任务排除、开关取自 settings。
 * 合并窗口是 2 秒定时器：POST 前只伪造 setTimeout / clearTimeout（HTTP 往返与活动态 tick 用
 * 的是各自捕获的计时器，不受影响），POST 后推进；步骤结束即还原真实计时器。
 */
describe('v2.3.0 桌面提醒装配（createAppContext + desktopNotify 注入）', () => {
  /** 合并窗口 2 秒（确认单 1.24） */
  const MERGE_MS = 2_000
  let ctx: AppContext
  /** 可变窗口状态桩（照 WindowStateProbe 的四个探针） */
  const win = { focused: false, minimized: false, visible: true, fullScreen: false }
  const revealWindow = vi.fn()
  const windowState: WindowStateProbe = {
    isFocused: () => win.focused,
    isMinimized: () => win.minimized,
    isVisible: () => win.visible,
    isFullScreen: () => win.fullScreen,
    revealWindow
  }

  /** 通知实例替身：记 show 次数与已注册的事件回调（点击由用例触发） */
  function makeHandle(): NotifyHandle & { shown: number; emit(event: 'click' | 'failed'): void } {
    const handlers: Record<'click' | 'failed', Array<() => void>> = { click: [], failed: [] }
    const handle = {
      shown: 0,
      on: (event: 'click' | 'failed', cb: () => void) => {
        handlers[event].push(cb)
      },
      show: () => {
        handle.shown += 1
      },
      emit: (event: 'click' | 'failed') => {
        for (const cb of [...handlers[event]]) cb()
      }
    }
    return handle
  }

  /** 工厂产出的通知实例（按产出顺序；取来模拟点击） */
  const handles: Array<ReturnType<typeof makeHandle>> = []
  const factory = vi.fn((_input: NotifyInput): NotifyHandle => {
    const handle = makeHandle()
    handles.push(handle)
    return handle
  })

  /** 在伪造的 setTimeout 下跑一段异步步骤（POST + 推进合并窗口），结束后还原真实计时器 */
  async function withFakeTimers(step: () => Promise<void>): Promise<void> {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      await step()
    } finally {
      vi.useRealTimers()
    }
  }

  function bootNotify(deps?: DesktopNotifyDeps): void {
    ctx = registerIpcHandlers(createAppContext(deps === undefined ? {} : { desktopNotify: deps }))
    h.ctx = ctx
  }

  /** 新建一个 shared 任务（非 git 目录——终态不触发审查提示的 git 调用） */
  async function createSharedTask(
    dirName: string,
    name: string
  ): Promise<{ proj: ProjectRecord; task: TaskRecord }> {
    const projDir = join(h.tempDir, 'work', dirName)
    mkdirSync(projDir, { recursive: true })
    const proj = await invoke<ProjectRecord>(IpcChannels.ProjectsAdd, projDir)
    const task = await invoke<TaskRecord>(IpcChannels.TasksCreate, proj.id, name, {
      isolation: 'shared'
    })
    return { proj, task }
  }

  /** 读该任务 settings 里某事件的 hook URL 并 POST（真实 HTTP 往返；响应返回时裁决已落定） */
  async function postHook(taskId: string, event: string, body = '{}'): Promise<void> {
    const parsed = JSON.parse(readFileSync(settingsPathOf(taskId), 'utf8')) as {
      hooks: Record<string, Array<{ hooks: Array<{ url: string }> }>>
    }
    const url = parsed.hooks[event]?.[0]?.hooks[0]?.url
    if (url === undefined) throw new Error(`no hook url for ${event}`)
    const res = await fetch(url, { method: 'POST', body })
    expect(res.status).toBe(200)
  }

  async function statusOf(taskId: string): Promise<string | undefined> {
    return (await invoke<TaskRecord[]>(IpcChannels.TasksList)).find((t) => t.id === taskId)?.status
  }

  /** 某通道的广播流 */
  function sentOf(channel: string): Array<{ channel: string; payload: unknown }> {
    return h.sent.filter((e) => e.channel === channel)
  }

  beforeEach(() => {
    h.tempDir = mkdtempSync(join(tmpdir(), 'cwb-ipc-'))
    process.env['CWB_HOOK_SETTINGS_DIR'] = settingsDir()
    process.env['CWB_SKILLS_USER_ROOT'] = join(h.tempDir, 'skills-user')
    process.env['CWB_SKILLS_MARKET_HOME'] = join(h.tempDir, 'market-home')
    h.handleCalls.length = 0
    h.onCalls.length = 0
    h.sent.length = 0
    h.ptyInstances.length = 0
    h.dialogResult = { canceled: false, filePaths: [] }
    h.ctx = null
    factory.mockClear()
    handles.length = 0
    revealWindow.mockReset()
    win.focused = false
    win.minimized = false
    win.visible = true
    win.fullScreen = false
  })

  afterEach(() => {
    vi.useRealTimers()
    delete process.env['CWB_HOOK_SETTINGS_DIR']
    delete process.env['CWB_SKILLS_USER_ROOT']
    delete process.env['CWB_SKILLS_MARKET_HOME']
    rmSync(h.tempDir, { recursive: true, force: true })
  })

  it('A-2/A-4：开关开（缺省）且失焦 → 真实 POST PermissionRequest → 合并窗口到期后工厂被调（正文只有任务名 / 项目名 / 种类）；模拟点击 → revealWindow 先于 NotifyOpen(taskId)', async () => {
    bootNotify({ notificationFactory: factory, windowState })
    const { proj, task } = await createSharedTask('notify', '提醒任务')
    await withFakeTimers(async () => {
      await postHook(
        task.id,
        'PermissionRequest',
        JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'echo SECRET-CMD-TOKEN' } })
      )
      expect(sentOf(IpcChannels.TaskAttention)).toHaveLength(1) // S2 的广播不受接线影响
      expect(factory).not.toHaveBeenCalled() // 2 秒窗口内先不发
      await vi.advanceTimersByTimeAsync(MERGE_MS)
    })
    expect(factory).toHaveBeenCalledTimes(1)
    const input = factory.mock.calls[0]?.[0]
    expect(input).toEqual({
      title: translate('zh', 'notify.title.awaiting'),
      body: `提醒任务 · ${proj.name} · ${translate('zh', 'attention.kind.permission')}`
    })
    // 1.23：通知是窗口外表面——不含命令 / 问题原文
    expect(input?.body).not.toContain('SECRET-CMD-TOKEN')
    expect(input?.body).not.toContain('Bash')

    // 模拟点击：revealWindow 被调的那一刻 NotifyOpen 还没发出，随后恰发一条、带该 taskId
    expect(handles[0]).toBeDefined()
    const beforeClick = h.sent.length
    const sentAtReveal: number[] = []
    revealWindow.mockImplementation(() => {
      sentAtReveal.push(h.sent.length)
    })
    handles[0]?.emit('click')
    expect(revealWindow).toHaveBeenCalledTimes(1)
    expect(sentAtReveal).toEqual([beforeClick])
    expect(h.sent.slice(beforeClick)).toEqual([
      { channel: IpcChannels.NotifyOpen, payload: { taskId: task.id } }
    ])
  })

  it('A-3：前台匹配（有焦点 ∧ 未最小化 ∧ 可见 ∧ ReportForeground=该任务）→ 不调；人在看别的任务时照发（阳性对照）；清零入口 ReportForeground(null) 后恢复通知', async () => {
    bootNotify({ notificationFactory: factory, windowState })
    const watched = await createSharedTask('fg-watched', '正在看')
    const other = await createSharedTask('fg-other', '别的任务')
    win.focused = true

    fire(IpcChannels.ReportForeground, watched.task.id) // 前台 = 正在看
    await withFakeTimers(async () => {
      await postHook(watched.task.id, 'PermissionRequest') // 它就在眼前 → 静默
      await postHook(other.task.id, 'PermissionRequest') // 别的任务在等 → 通知（阳性对照）
      await vi.advanceTimersByTimeAsync(MERGE_MS)
    })
    expect(factory).toHaveBeenCalledTimes(1)
    expect(factory.mock.calls[0]?.[0]?.body).toBe(
      `别的任务 · ${other.proj.name} · ${translate('zh', 'attention.kind.permission')}`
    )

    // 同一 ctx 再来一条「正在看」的事件：前台仍是它 → 继续静默
    await withFakeTimers(async () => {
      await postHook(watched.task.id, 'PreToolUse')
      await vi.advanceTimersByTimeAsync(MERGE_MS)
    })
    expect(factory).toHaveBeenCalledTimes(1)

    // 渲染进程重载：main.ts 在 did-start-loading / render-process-gone 上调清零入口（S3b 接线；此处直接打 SEND 通道）
    fire(IpcChannels.ReportForeground, null)
    await withFakeTimers(async () => {
      await postHook(watched.task.id, 'Elicitation')
      await vi.advanceTimersByTimeAsync(MERGE_MS)
    })
    expect(factory).toHaveBeenCalledTimes(2)
    expect(factory.mock.calls[1]?.[0]?.body).toBe(
      `正在看 · ${watched.proj.name} · ${translate('zh', 'attention.kind.form')}`
    )
  })

  it('未注入 notificationFactory → 真实 POST 不产生通知、窗口探针一次不调；S2 的注意力广播照常', async () => {
    const probe: WindowStateProbe = {
      isFocused: vi.fn(() => false),
      isMinimized: vi.fn(() => false),
      isVisible: vi.fn(() => true),
      isFullScreen: vi.fn(() => false),
      revealWindow: vi.fn()
    }
    bootNotify({ windowState: probe })
    const { task } = await createSharedTask('nofactory', '无工厂')
    await withFakeTimers(async () => {
      await postHook(task.id, 'PermissionRequest')
      await vi.advanceTimersByTimeAsync(MERGE_MS * 3)
    })
    expect(sentOf(IpcChannels.TaskAttention)).toHaveLength(1)
    for (const spy of Object.values(probe)) expect(spy).not.toHaveBeenCalled()
    expect(sentOf(IpcChannels.NotifyOpen)).toEqual([])
    expect(sentOf(IpcChannels.NotifyFailed)).toEqual([])
  })

  it('A-12：手机应答挂起中的任务（heldTaskIds 含它）→ 待答复事件不产生桌面通知；同 ctx 的未挂起任务照发（阳性对照）', async () => {
    bootNotify({ notificationFactory: factory, windowState })
    const held = await createSharedTask('held-notify', '挂起任务')
    const free = await createSharedTask('free-notify', '自由任务')
    await withFakeTimers(async () => {
      await postHook(held.task.id, 'PermissionRequest')
      await postHook(free.task.id, 'PermissionRequest')
      // 进了手机应答挂起（与 S2 用例同法登记）：挂起期间终端里没有可答的对话框
      ctx.answer.handleServerPending('conn-1', {
        pendingId: 'p-1',
        taskId: held.task.id,
        event: 'PermissionRequest',
        kind: 'permission',
        taskName: '挂起任务',
        questions: []
      })
      expect(ctx.heldTaskIds.has(held.task.id)).toBe(true)
      await vi.advanceTimersByTimeAsync(MERGE_MS)
    })
    expect(factory).toHaveBeenCalledTimes(1)
    expect(factory.mock.calls[0]?.[0]?.body).toBe(
      `自由任务 · ${free.proj.name} · ${translate('zh', 'attention.kind.permission')}`
    )
  })

  it('发送失败回落：show() 抛错 → 广播 { channel: NotifyFailed, payload: { taskId, reason: "show-threw" } }（reason 为元数据码）', async () => {
    bootNotify({
      notificationFactory: () => ({
        on: () => {},
        show: () => {
          throw new Error('boom')
        }
      }),
      windowState
    })
    const { task } = await createSharedTask('fail-notify', '失败任务')
    const before = h.sent.length
    await withFakeTimers(async () => {
      await postHook(task.id, 'PermissionRequest')
      await vi.advanceTimersByTimeAsync(MERGE_MS)
    })
    expect(h.sent.slice(before).filter((e) => e.channel === IpcChannels.NotifyFailed)).toEqual([
      { channel: IpcChannels.NotifyFailed, payload: { taskId: task.id, reason: 'show-threw' } }
    ])
  })

  it('完成类：开关取自 settings 的 desktopNotify 段（写入即时生效）；进程自行退出 → exit 事件即时通知（不进合并窗口）', async () => {
    bootNotify({ notificationFactory: factory, windowState })
    const first = await createSharedTask('exit-notify', '退出任务')
    currentPty().kill(first.task.id)
    expect(await statusOf(first.task.id)).toBe('exited') // 前提：确实退出了
    expect(sentOf(IpcChannels.TaskAttention)).toHaveLength(1) // exit 事件照广播（S2）
    expect(factory).not.toHaveBeenCalled() // exit 缺省关 → 不通知

    ctx.appSettings.set({
      desktopNotify: { awaiting: true, stop: false, stopFailure: true, exit: true }
    })
    const second = await createSharedTask('exit-notify-2', '退出任务二')
    currentPty().kill(second.task.id)
    expect(await statusOf(second.task.id)).toBe('exited')
    expect(factory).toHaveBeenCalledTimes(1) // 完成类即时发送，无需推进定时器
    expect(factory.mock.calls[0]?.[0]).toEqual({
      title: translate('zh', 'notify.title.exit'),
      body: `退出任务二 · ${second.proj.name} · ${translate('zh', 'attention.kind.exit')}`
    })
  })
})
