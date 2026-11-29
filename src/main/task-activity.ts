import { mkdirSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import type { AttentionKind, TaskActivityEvent, TaskAttentionEvent } from '../shared/types'

/**
 * 任务活动状态裁决器 + claude hooks HTTP 接收端（S7 v3.2 事件驱动改造）。
 *
 * 数据流：spawn/resume 时 per-task settings 注入 claude（--settings，见 buildSettings），
 * 其中 6 类 hook 事件以 type:http POST 回本模块的 127.0.0.1 随机端口；URL 携带
 * `e=<epoch>&t=<taskId>`——resume 会 epoch+1，旧 PTY 的迟到 hook 因 epoch 不匹配被丢弃。
 * PTY 字节流（onData 已流经 main）作兜底信号（noteBytes）。
 *
 * 裁决优先级（resolveInternal）：
 *   1. awaiting 粘滞——红了之后只有新字节流（宽限后）或新 hook 事件能改变；
 *   2. hook 事件新鲜（< HOOK_FRESH_MS）；
 *   3. 本地合成新鲜（< LOCAL_FRESH_MS——spawn/resume/Esc 的 idle 就绪窗）；
 *   4. 字节兜底（BYTE_ACTIVE_MS 活跃窗→busy，静默→idle；永不产生红）。
 *
 * activity 变化经 onActivity 外送（同值不播）；1s 定时器把时间驱动的变迁
 * （字节静默→idle 等）也送上广播（tick）。epoch 只存内存（重启重置，可接受——
 * 重启后旧 PTY 已死，不存在迟到 hook）。
 */

/** 任务活动状态（与契约 TaskActivityEvent.activity 同集，禁改 shared 故在此派生） */
export type TaskActivity = TaskActivityEvent['activity']

type ActivitySource = 'hook' | 'local' | 'bytes'

/**
 * v2.3.0 一段 awaiting（一次粘滞期）内的注意力累计（确认单 1.5 / 1.6）。活动态真正离开
 * awaiting 时归零（见 publish）——下一段的 firstAt / seq / episodeQuestions 重新起算。
 */
interface AttentionEpisode {
  /** 本段最早时刻（0=空段） */
  firstAt: number
  /** 本段已发出的待答复 hook 数 */
  seq: number
  /** 本段累计问题数 */
  episodeQuestions: number
}

interface TaskState {
  /** settings URL 捕获的世代号；noteSpawn 自增作废旧 PTY 迟到 hook */
  epoch: number
  activity: TaskActivity
  source: ActivitySource
  /** source 态落定时刻（新鲜度窗起算） */
  updatedAt: number
  /** 最近一次 PTY 字节时刻（0=未知） */
  lastByteAt: number
  /** 用户最近一次键入时刻（v0.4.2：输入回显抑制——键入后 2s 内的 PTY 字节视为 TUI 重绘回显） */
  lastUserInputAt: number
  /** 最近一次裁决确认为 busy 的时刻（v0.4.5 滞回：busy→idle 需保持窗，防切换 tab 等瞬态翻转闪绿） */
  busyAffirmedAt: number
  /** Stop hook 上报 background_tasks/session_crons 非空（记录不展示，见 S7 concerns） */
  backgroundWork: boolean
  /** v2.3.0 本段 awaiting 的注意力累计（仅待答复类事件写入；离开 awaiting 归零） */
  episode: AttentionEpisode
}

export interface TaskActivityOptions {
  /** per-task settings 目录（ipc 组合根注入：CWB_HOOK_SETTINGS_DIR 测试覆盖 / %LOCALAPPDATA% 回退） */
  settingsDir: string
  /** activity 变化外送（同值不播；ipc 侧接 broadcast cwb:event:task-activity） */
  onActivity?: (e: TaskActivityEvent) => void
  /**
   * 采纳的 hook 事件外送（2.0.2 任务排序根因修复：lastActiveAt 只在建/恢复/停止时
   * 写——长跑任务持续在用却不刷新，项目树倒序键失真。ipc 侧据此节流 touch
   * lastActiveAt，使「最近使用」真实反映用户交互；epoch 校验同 activity 口径）。
   * v2.2.0：附带原始 body（Stop 摘要来源；只进推送文案，不落盘不进日志）。
   */
  onHookEvent?: (taskId: string, event: string, body: string) => void
  /**
   * v2.2.0 手机答复（B 链，本地任务）：可作答 hook 到达时回调，返回 Promise 表示
   * 「挂起等待」——HTTP 响应延迟到 Promise 落定；resolve null=空响应回落 TUI，
   * resolve 决策 JSON=写回 claude。未提供/不可作答路径=立即 200（行为不变）。
   * timeout 与 claude settings 中这些 hook 的 3600s 对齐。
   */
  onPending?: (
    req: { taskId: string; event: string; body: string }
  ) => Promise<Record<string, unknown> | null> | Record<string, unknown> | null
  /**
   * v2.3.0 世代认领（确认单 1.1）：重启 / 重连后被认领的保活任务（如 server 侧保活的
   * 远程任务）没有经历过本进程的 noteSpawn，其 hook 携带的是上一进程写进 settings 的
   * epoch。状态缺失或 epoch 仍为 0 时以此判定「该任务确实在跑」→ 采纳到达 hook 的 epoch
   * 重新同步世代。只在上述两种状态下才会被询问；缺省=不认领（旧行为）。
   */
  canAdopt?: (taskId: string) => boolean
  /**
   * v2.3.0 hook 级注意力事件外送（确认单 1.2 / 1.5 / 1.6 / 1.18）：每个待答复 hook 一条，
   * 取代「活动态上升沿才算一次提醒」的粗粒度——粘滞期内被去抖吞掉的第二个待答复也有
   * 事件。待答复类在该 hook 更新活动态**之后**发（下游先收活动态广播）；Stop /
   * StopFailure 以 hook 为源；exit 不在本模块（ipc 的 markStatus 发）。ipc 侧接
   * broadcast cwb:event:task-attention。载荷只含计数与时刻，不含任务内容（1.35）。
   */
  onAttention?: (e: TaskAttentionEvent) => void
  /** 时间源（测试注入；缺省 Date.now） */
  now?: () => number
}

/**
 * 远端 settings 落点（S4 远程分支）：settings 内容仍由本模块构造（epoch 捕获/
 * hooks 事件集不变），URL base 与写入落点参数化——远程任务 URL 指向 VM 侧
 * forwardIn 转发口（入站流由 ipc 接线 pipe 回本机接收端），文件经 SFTP 写 VM
 * （~/.cwb-server/task-settings/<taskId>.json），返回远端路径作 --settings 参数。
 */
export interface RemoteSettingsSink {
  /** 远端 settings 文件绝对路径（--settings 参数值与 buildSettings 返回值） */
  path: string
  /** 写远端文件（SFTP writeFile；内容与本地写逐字节一致） */
  write(content: string): Promise<void>
}

export interface BuildSettingsOptions {
  /** hooks URL base（协议+主机+端口；缺省=本机接收端 http://127.0.0.1:<port>） */
  urlBase?: string
  /** 远端写落点（提供时跳过本地写，返回 sink.path；缺省=本地 settingsDir 原子写） */
  sink?: RemoteSettingsSink
  /**
   * provider env 并入 settings 的 env 段（v1.6.0 远程任务注入缝：claude 启动时
   * 应用——与本地 spawn env 等效；值源自 VM 侧 ~/.cwb/providers.json 解析）。
   */
  env?: Record<string, string>
}

export interface TaskActivityHandle {
  /** 实际监听端口（ready 前为 0） */
  readonly port: number
  /** 监听就绪（端口确定）；失败也 resolve（降级：hook 不通，字节兜底仍可用） */
  ready(): Promise<void>
  /**
   * 写 per-task settings（原子写 tmp+rename）并返回路径；URL 捕获当前 epoch。
   * S4 参数化：opts.urlBase 注入 VM 侧转发口 / opts.sink 改经 SFTP 写远端
   * （4.6=A 单轨——settings 由客户端构造，server 不注入 hooks 端口）。
   */
  buildSettings(taskId: string, opts?: BuildSettingsOptions): Promise<string>
  /** spawn/resume 时刻：epoch+1 + 本地合成 idle（绿）+ 重置字节钟 */
  noteSpawn(taskId: string): void
  /**
   * v2.3.0 世代待认领（确认单 1.1 的「恢复后再挂」路径）：把该任务的世代复位为 0，使
   * 下一个到达的 hook 经**既有**的 canAdopt 规则被采纳——组合根仍要确认任务在跑，采纳后
   * 异代 hook 照旧丢弃（只复位世代，不 bypass 后续校验）。用于 resume 撞上 server 侧存活
   * 任务而被 re-attach 的场景：旧进程沿用它启动时 settings 里的世代，noteSpawn 的自增覆盖
   * 不到它。同时清掉本段 awaiting 计数（被接回进程的下一条待答复另起一段）；不改活动态。
   * 状态缺失=本就无世代可复位，无事可做。
   */
  markGenerationPending(taskId: string): void
  /** PTY onData 字节记录；awaiting 粘滞解除（宽限后的新字节→busy） */
  noteBytes(taskId: string): void
  /** 用户键入（v0.4.2 输入回显抑制信号；ipc ptyWrite 全量调用） */
  noteUserInput(taskId: string): void
  /** v2.2.0 桌面在场判定（2.16）：最近键入时刻（epoch ms；0=从未；不存内容） */
  lastInputAt(taskId: string): number
  /** 本地 Esc（ptyWrite 恰为单字符 \x1b）：当前裁决为 busy → 合成 idle */
  onEsc(taskId: string): void
  /** 当前裁决结果（未知任务 undefined） */
  current(taskId: string): TaskActivity | undefined
  /** Stop hook 是否上报过后台工作（background_tasks/session_crons 非空） */
  backgroundWork(taskId: string): boolean
  /** 时间驱动重裁决并广播（内部 1s 定时调用；测试可手动驱动） */
  tick(): void
  /** 删 settings 文件 + 内存态（removeTask/removeProject 生命周期清理） */
  forget(taskId: string): void
  /** 启动孤儿清扫：settings 目录下不在 keep 集内的 *.json / *.json.tmp 删除 */
  cleanupOrphans(keepTaskIds: readonly string[]): void
  /** 停 server 与定时器（测试用；生产随 app 生命周期不调） */
  dispose(): void
}

/** hook 事件 → 目标 activity（未列出的事件名忽略） */
const HOOK_EVENT_ACTIVITIES: Readonly<Record<string, TaskActivity>> = {
  UserPromptSubmit: 'busy',
  Stop: 'idle',
  StopFailure: 'idle',
  PermissionRequest: 'awaiting',
  Elicitation: 'awaiting',
  PreToolUse: 'awaiting' // settings 侧 matcher 已限定 AskUserQuestion|ExitPlanMode
}

/** hook 事件新鲜窗：窗内 hook 裁决不被字节兜底翻案（Stop 后尾部输出不误判回 busy） */
const HOOK_FRESH_MS = 15_000
/** 本地合成新鲜窗（spawn/resume/Esc 的 idle 就绪窗；窗内字节不翻案） */
const LOCAL_FRESH_MS = 8_000
/** 字节活跃窗：窗内有字节→busy */
const BYTE_ACTIVE_MS = 4_000
/** awaiting 粘滞解除宽限：进红后该窗内的字节视为对话框重绘噪音，不解除粘滞 */
/** awaiting 粘滞宽限（评审 #2：对话框对每次按键都重绘产生字节——1s 会被用户击键误解除；
 *  5s 内的重绘噪音不解粘，仅持续 >5s 的新字节流（claude 真正恢复输出）才解除转 busy） */
const AWAIT_UNSTICK_GRACE_MS = 5_000
/** 输入回显抑制窗（v0.4.2）：最后按键后该窗内到达的 PTY 字节视为 TUI 重绘回显 */
const INPUT_ECHO_MS = 2_000
/** busy 滞回保持窗（v0.4.5）：最后一次 busy 确认后该窗内不降级 idle */
const BUSY_HOLD_MS = 1_500
/** 广播重裁决周期 */
const TICK_MS = 1_000
/** hook body 上限（防御任意本地进程的垃圾输入） */
const MAX_BODY_BYTES = 1_000_000
/** 可延迟作答的 hook 事件（与 shared/answer-decision 的可答复集一致） */
const ANSWERABLE_EVENTS = new Set(['PermissionRequest', 'PreToolUse'])
/** 作答等待 hook 超时（秒；claude settings，设计 §6——其余保持 3s） */
const ANSWER_HOOK_TIMEOUT_SEC = 3600

export function startTaskActivityServer(opts: TaskActivityOptions): TaskActivityHandle {
  const now = opts.now ?? Date.now
  const states = new Map<string, TaskState>()
  /** 最近一次外送的 activity（同值不播） */
  const published = new Map<string, TaskActivity>()
  let port = 0
  let disposed = false

  const server: Server = createServer((req, res) => {
    void handleRequest(req, res)
  })
  // 任一本地进程都可 POST——hooks 不是安全边界（同机信任域）；错误不崩主进程
  server.on('error', (err) => {
    console.error('[cwb] task-activity http server error:', err instanceof Error ? err.message : err)
  })

  let readyPromise: Promise<void> | null = null
  function ready(): Promise<void> {
    if (readyPromise) return readyPromise
    readyPromise = new Promise((resolve) => {
      if (port !== 0 || disposed) {
        resolve()
        return
      }
      server.once('error', () => resolve()) // 监听失败：降级（端口 0 的 URL 不可达，字节兜底仍可用）
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address()
        port = typeof addr === 'object' && addr !== null ? addr.port : 0
        resolve()
      })
    })
    return readyPromise
  }

  /** 解析裁决：粘滞 awaiting > 新鲜 hook > 新鲜本地合成 > 字节兜底（永不红） */
  function resolveInternal(st: TaskState, at: number): TaskActivity {
    if (st.activity === 'awaiting') return 'awaiting'
    const age = at - st.updatedAt
    if (st.source === 'hook' && age < HOOK_FRESH_MS) return st.activity
    if (st.source === 'local' && age < LOCAL_FRESH_MS) return st.activity
    // v0.4.2 输入回显抑制：最后按键后 2s 内到达的字节=TUI 逐键重绘（用户在输入，非 LLM 执行）
    // ——不点亮 busy（用户未提交时保持绿；hooks 正常时提交后由 UserPromptSubmit 驱动 busy）
    if (at - st.lastByteAt < BYTE_ACTIVE_MS && st.lastByteAt - st.lastUserInputAt >= INPUT_ECHO_MS) {
      st.busyAffirmedAt = at
      return 'busy'
    }
    // v0.4.5 busy 滞回：字节窗刚过期但 1.5s 内仍确认过 busy → 保持（防瞬态闪绿）。
    // 锚 busyAffirmedAt 而非 st.activity——字节驱动的 busy 仅经 resolve 瞬态计算不落 activity
    if (at - st.busyAffirmedAt < BUSY_HOLD_MS) return 'busy'
    return 'idle'
  }

  /** 裁决并按需外送（同值不播） */
  function publish(taskId: string): void {
    const st = states.get(taskId)
    if (!st) return
    const effective = resolveInternal(st, now())
    if (published.get(taskId) === effective) return
    // v2.3.0：活动态真正离开 awaiting（已越过同值短路）→ 本段 awaiting 计数归零，
    // 下一段的 firstAt / seq / episodeQuestions 重新起算（确认单 1.5 / 1.6 / 1.7）
    if (effective !== 'awaiting') resetEpisode(st)
    published.set(taskId, effective)
    opts.onActivity?.({ taskId, activity: effective })
  }

  function ensureState(taskId: string): TaskState {
    let st = states.get(taskId)
    if (!st) {
      st = {
        epoch: 0,
        activity: 'idle',
        source: 'bytes',
        updatedAt: 0,
        lastByteAt: 0,
        lastUserInputAt: 0,
        busyAffirmedAt: 0,
        backgroundWork: false,
        episode: { firstAt: 0, seq: 0, episodeQuestions: 0 }
      }
      states.set(taskId, st)
    }
    return st
  }

  function setActivity(st: TaskState, taskId: string, activity: TaskActivity, source: ActivitySource): void {
    st.activity = activity
    st.source = source
    st.updatedAt = now()
    // v0.4.5：显式迁移同步滞回锚——busy 刷新确认时刻；非 busy 清零（显式 idle 优先于滞回）
    st.busyAffirmedAt = activity === 'busy' ? now() : 0
    publish(taskId)
  }

  function handleRequest(req: IncomingMessage, res: ServerResponse): void {
    void (async () => {
      try {
        if (req.method !== 'POST') {
          res.statusCode = 405
          res.end()
          return
        }
        const url = req.url ?? ''
        const match = /^\/hook\/([A-Za-z]+)$/.exec(url.split('?')[0])
        if (!match) {
          res.statusCode = 404
          res.end()
          return
        }
        const body = await readBody(req)
        // v2.2.0 B 链：可作答 hook 可延迟响应（手机答复）；其余一律 200 空体——
        // 不干扰 claude 授权流、不触发重试
        const accepted = applyHook(match[1] ?? '', url, body)
        if (accepted !== null && ANSWERABLE_EVENTS.has(accepted.event) && opts.onPending !== undefined) {
          let decision: Record<string, unknown> | null = null
          try {
            decision = await opts.onPending(accepted)
          } catch {
            decision = null // 挂起失败=回落 TUI（绝不卡住 claude）
          }
          if (decision !== null) {
            res.statusCode = 200
            res.setHeader('content-type', 'application/json')
            res.end(JSON.stringify(decision))
            return
          }
        }
        res.statusCode = 200
        res.end()
      } catch {
        try {
          res.statusCode = 400
          res.end()
        } catch {
          /* 响应已发出等，忽略 */
        }
      }
    })()
  }

  function readBody(req: IncomingMessage): Promise<string> {
    return new Promise((resolve) => {
      const parts: Buffer[] = []
      let total = 0
      req.on('data', (chunk: Buffer) => {
        total += chunk.length
        if (total > MAX_BODY_BYTES) {
          parts.length = 0
          req.destroy()
          resolve('')
          return
        }
        parts.push(chunk)
      })
      req.on('end', () => resolve(Buffer.concat(parts).toString('utf8')))
      req.on('error', () => resolve(''))
    })
  }

  function applyHook(
    event: string,
    rawUrl: string,
    body: string
  ): { taskId: string; event: string; body: string } | null {
    const target = HOOK_EVENT_ACTIVITIES[event]
    if (target === undefined) return null
    // URL 不含 e/t 或 epoch 不匹配 → 忽略（旧 PTY 迟到 hook）
    let query: URLSearchParams
    try {
      query = new URL(rawUrl, `http://127.0.0.1:${port}`).searchParams
    } catch {
      return null
    }
    const taskId = query.get('t')
    const epochRaw = query.get('e')
    if (!taskId || epochRaw === null) return null
    const epoch = Number(epochRaw)
    const integer = Number.isInteger(epoch)
    let st = states.get(taskId)
    // v2.3.0 世代认领（确认单 1.1）：重启 / 重连认领的保活任务没有本进程的 noteSpawn，
    // hook 带的是上一进程的 epoch——状态缺失或 epoch 仍为 0、且组合根确认任务在跑时，
    // 采纳该 epoch。以认领后第一个到达的 hook 为准（OA-13 已知限制）；只采纳正整数
    //（生产路径 buildSettings 恒在 noteSpawn 之后，URL 的 e ≥ 1——空 / 0 的畸形 URL 不触发）。
    // 已认领（epoch ≥ 1）后本分支不再进入：异代 hook 照旧丢弃，世代校验不受影响。
    if ((st === undefined || st.epoch === 0) && integer && epoch > 0 && opts.canAdopt?.(taskId) === true) {
      st = ensureState(taskId)
      st.epoch = epoch
    }
    if (!st || !integer || epoch !== st.epoch) return null
    if (event === 'Stop') {
      // payload 含 background_tasks/session_crons 非空 → 记录标志（仍 idle；展示取舍见 concerns）
      const parsed = parseJsonRecord(body)
      st.backgroundWork = nonEmptyArray(parsed?.['background_tasks']) || nonEmptyArray(parsed?.['session_crons'])
    }
    setActivity(st, taskId, target, 'hook')
    // v2.3.0：注意力事件在活动态更新之后发（下游先收活动态广播，再收注意力事件）
    const attention = attentionEvent(st, taskId, event, body)
    if (attention !== null) opts.onAttention?.(attention)
    opts.onHookEvent?.(taskId, event, body)
    return { taskId, event, body }
  }

  /** v2.3.0 本段 awaiting 归零 */
  function resetEpisode(st: TaskState): void {
    st.episode.firstAt = 0
    st.episode.seq = 0
    st.episode.episodeQuestions = 0
  }

  /**
   * v2.3.0 hook → 注意力事件（null=该事件不发）。待答复类（permission / question / plan /
   * form）累计进「本段 awaiting」；stop / stopFailure 只以本 hook 时刻构造固定载荷
   * （seq=1、questions=0），**不写入**本段状态——归零只发生在离开 awaiting 时，写进去会
   * 被下一段 awaiting 继承成 firstAt。
   */
  function attentionEvent(
    st: TaskState,
    taskId: string,
    event: string,
    body: string
  ): TaskAttentionEvent | null {
    const kind = attentionKindOf(event, body)
    if (kind === null) return null
    const at = now()
    if (kind === 'stop' || kind === 'stopFailure') {
      return { taskId, kind, at, firstAt: at, seq: 1, questions: 0, episodeQuestions: 0 }
    }
    const questions = questionsOf(body)
    if (st.episode.firstAt === 0) st.episode.firstAt = at
    st.episode.seq += 1
    st.episode.episodeQuestions += questions
    return {
      taskId,
      kind,
      at,
      firstAt: st.episode.firstAt,
      seq: st.episode.seq,
      questions,
      episodeQuestions: st.episode.episodeQuestions
    }
  }

  const tickTimer = setInterval(() => {
    for (const taskId of states.keys()) publish(taskId)
  }, TICK_MS)
  tickTimer.unref?.()

  // 构造即监听（急启动）：消费方（ipc 组合根）无需先 await ready() 才有真实端口；
  // ready() 仅供需要确定端口的场景（buildSettings）等待
  void ready()

  return {
    get port() {
      return port
    },
    ready,
    async buildSettings(taskId, buildOpts) {
      await ready()
      const st = ensureState(taskId)
      const epoch = st.epoch
      const base = buildOpts?.urlBase ?? `http://127.0.0.1:${port}`
      const hook = (event: string, matcher?: string) => ({
        ...(matcher ? { matcher } : {}),
        hooks: [
          {
            type: 'http',
            url: `${base}/hook/${event}?e=${epoch}&t=${encodeURIComponent(taskId)}`,
            // v2.2.0：可作答 hook 挂起等手机答复（3600s）；其余保持 3s 旁路超时
            timeout: ANSWERABLE_EVENTS.has(event) ? ANSWER_HOOK_TIMEOUT_SEC : 3
          }
        ]
      })
      const settings = {
        // v1.6.0 远程 provider env（claude settings env 段——启动时应用）
        ...(buildOpts?.env !== undefined ? { env: buildOpts.env } : {}),
        hooks: {
          UserPromptSubmit: [hook('UserPromptSubmit')],
          Stop: [hook('Stop')],
          StopFailure: [hook('StopFailure')],
          PermissionRequest: [hook('PermissionRequest')],
          Elicitation: [hook('Elicitation')],
          PreToolUse: [hook('PreToolUse', 'AskUserQuestion|ExitPlanMode')]
        }
      }
      // S4 远程分支：SFTP 写 VM（sink.path 即 --settings 参数），跳过本地写
      if (buildOpts?.sink !== undefined) {
        await buildOpts.sink.write(JSON.stringify(settings, null, 2))
        return buildOpts.sink.path
      }
      mkdirSync(opts.settingsDir, { recursive: true })
      const file = join(opts.settingsDir, `${taskId}.json`)
      const tmp = `${file}.tmp`
      writeFileSync(tmp, JSON.stringify(settings, null, 2), 'utf8')
      renameSync(tmp, file)
      return file
    },
    noteSpawn(taskId) {
      const st = ensureState(taskId)
      st.epoch += 1 // 作废旧 PTY 迟到 hook
      st.activity = 'idle'
      st.source = 'local'
      st.updatedAt = now()
      st.lastByteAt = 0 // 重置字节钟：旧会话尾部字节不得立刻翻回 busy
      st.backgroundWork = false
      publish(taskId)
    },
    markGenerationPending(taskId) {
      const st = states.get(taskId)
      if (!st) return // 状态缺失=applyHook 的认领条件之一，已是待认领态
      st.epoch = 0 // 下一个正整数世代的 hook 经 canAdopt 采纳（见 applyHook）
      resetEpisode(st)
    },
    noteBytes(taskId) {
      const at = now()
      const st = ensureState(taskId)
      st.lastByteAt = at
      // v0.4.2：键入后 2s 内的字节=回显（用户在答复对话框/打字），不解除 awaiting 粘滞
      const echoLike = at - st.lastUserInputAt < INPUT_ECHO_MS
      if (!echoLike && st.activity === 'awaiting' && at - st.updatedAt >= AWAIT_UNSTICK_GRACE_MS) {
        setActivity(st, taskId, 'busy', 'bytes')
      }
    },
    noteUserInput(taskId) {
      ensureState(taskId).lastUserInputAt = now()
    },
    /** v2.2.0 桌面在场判定（2.16）：最近键入时刻（0=从未；不存内容） */
    lastInputAt(taskId: string) {
      return states.get(taskId)?.lastUserInputAt ?? 0
    },
    onEsc(taskId) {
      const st = states.get(taskId)
      if (!st) return
      if (resolveInternal(st, now()) === 'busy') {
        setActivity(st, taskId, 'idle', 'local')
      }
    },
    current(taskId) {
      const st = states.get(taskId)
      return st ? resolveInternal(st, now()) : undefined
    },
    backgroundWork(taskId) {
      return states.get(taskId)?.backgroundWork === true
    },
    tick() {
      for (const taskId of states.keys()) publish(taskId)
    },
    forget(taskId) {
      states.delete(taskId)
      published.delete(taskId)
      try {
        unlinkSync(join(opts.settingsDir, `${taskId}.json`))
      } catch {
        // 不存在/已删，幂等
      }
    },
    cleanupOrphans(keepTaskIds) {
      let files: string[]
      try {
        files = readdirSync(opts.settingsDir)
      } catch {
        return // 目录不存在：无孤儿可扫
      }
      const keep = new Set(keepTaskIds)
      for (const f of files) {
        if (!f.endsWith('.json') && !f.endsWith('.json.tmp')) continue
        const stem = f.replace(/\.json(\.tmp)?$/, '')
        if (!keep.has(stem)) {
          try {
            unlinkSync(join(opts.settingsDir, f))
          } catch {
            // 并发删除/权限等，尽力而为
          }
        }
      }
    },
    dispose() {
      disposed = true
      clearInterval(tickTimer)
      server.close(() => {})
    }
  }
}

function parseJsonRecord(body: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(body)
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

function nonEmptyArray(v: unknown): boolean {
  return Array.isArray(v) && v.length > 0
}

/**
 * v2.3.0 hook 事件 → 注意力种类（确认单 1.2；null=不发：UserPromptSubmit、未配置的
 * SubagentStop 等）。PreToolUse 的 settings matcher 已限定 AskUserQuestion|ExitPlanMode；
 * 远程任务的回放 body 是 `{}`（取不到 tool_name）→ 按 question。
 */
function attentionKindOf(event: string, body: string): AttentionKind | null {
  switch (event) {
    case 'PermissionRequest':
      return 'permission'
    case 'PreToolUse':
      return parseJsonRecord(body)?.['tool_name'] === 'ExitPlanMode' ? 'plan' : 'question'
    case 'Elicitation':
      return 'form'
    case 'Stop':
      return 'stop'
    case 'StopFailure':
      return 'stopFailure'
    default:
      return null
  }
}

/** v2.3.0 本载荷的问题数：tool_input.questions 是数组则取其长度，否则 1（判定在 main） */
function questionsOf(body: string): number {
  const toolInput = parseJsonRecord(body)?.['tool_input']
  if (typeof toolInput !== 'object' || toolInput === null) return 1
  const questions = (toolInput as Record<string, unknown>)['questions']
  return Array.isArray(questions) ? questions.length : 1
}
