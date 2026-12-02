/**
 * CodeBuddy CLI 适配器（P1；设计_设计_CodeBuddyCLI与Token治理方案.md）：
 * 参数/env/会话/用量解析全部按本机 v2.188.0 实测与官方 CLI 文档实现，不复用 claude 口径。
 * 平台 Auth：登录在 spawn 出的 CLI 自己的 TUI 完成，本适配器不接触任何令牌。
 */
import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type {
  AgentAdapter,
  AgentLoginState,
  AgentSpawnArgsCtx,
  AgentUsageSnapshot
} from '../../shared/types'
import { usageSampleKey } from '../../shared/usage-sample-key'
import { IS_WIN } from '../platform'
import { buildCodebuddyEnv, CODEBUDDY_SESSION_MARKERS } from './codebuddy-env'

const execFileAsync = promisify(execFile)

let binCache: string | null = null

/** 解析 codebuddy 可执行：where/which 命中优先，裸名交 PATH 语义兜底（与 claude 同构） */
export async function resolveCodebuddyCommand(): Promise<string> {
  if (binCache !== null) return binCache
  let resolved = 'codebuddy'
  try {
    if (IS_WIN) {
      const { stdout } = await execFileAsync('where', ['codebuddy'], { timeout: 5000 })
      resolved = stdout.split(/\r?\n/).map((s) => s.trim()).filter((s) => s !== '')[0] ?? 'codebuddy'
    } else {
      const { stdout } = await execFileAsync('which', ['-a', 'codebuddy'], { timeout: 5000 })
      resolved = stdout.split(/\r?\n/).map((s) => s.trim()).filter((s) => s !== '')[0] ?? 'codebuddy'
    }
  } catch {
    /* 无命中/超时——保留裸名 */
  }
  binCache = resolved
  return resolved
}

/** 仅测试用：复位可执行缓存 */
export function resetCodebuddyCommandCache(): void {
  binCache = null
}

/**
 * CodeBuddy 会话目录编码：非字母数字一律 '-'，但**前导分隔符不算**（实测 ~/.codebuddy/projects
 * 下是 `mnt-src-executable-claude-workbench`，而 claude 是 `-mnt-src-...`）——不能照抄 claude 口径。
 */
export function codebuddyProjectDirName(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-').replace(/^-+/, '')
}

export function sessionFileForCodebuddy(cwd: string, sessionId: string): string {
  return join(homedir(), '.codebuddy', 'projects', codebuddyProjectDirName(cwd), `${sessionId}.jsonl`)
}

/**
 * 单行 jsonl → 用量快照。CodeBuddy 实测：
 * - 带 usage 的条目 type ∈ {function_call, message}，model 在 providerData（message.model 无此字段）
 * - message.usage.input_tokens **已包含** cache_tokens（rawUsage.prompt_tokens 同值）——
 *   故上下文占用 = input_tokens 原值，不能再加 cache_read（会重复计数）。
 * - 拆分字段供 T1 TokenGovernor：requestTokens = input - cacheRead - cacheWrite（下限 0）。
 */
export function parseCodebuddyUsageLine(line: string): AgentUsageSnapshot | null {
  if (line === '' || !line.includes('"usage"')) return null
  try {
    const o = JSON.parse(line) as {
      id?: string
      uuid?: string
      type?: string
      message?: {
        usage?: {
          input_tokens?: number
          output_tokens?: number
          cache_read_input_tokens?: number
          cache_creation_input_tokens?: number
        }
      }
      providerData?: { model?: string; requestModelId?: string; messageId?: string }
    }
    if (o.type !== 'function_call' && o.type !== 'message') return null
    const u = o.message?.usage
    if (u === undefined) return null
    const input = u.input_tokens ?? 0
    const cacheRead = u.cache_read_input_tokens ?? 0
    const cacheWrite = u.cache_creation_input_tokens ?? 0
    const output = u.output_tokens ?? 0
    const model = o.providerData?.model ?? o.providerData?.requestModelId ?? null
    return {
      tokens: input,
      model,
      // 同一 messageId 的多条记录只观察一次（conversationRequestId 跨多步，不可作键）
      sampleKey: usageSampleKey(line, o.providerData?.messageId, o.id, o.uuid),
      requestTokens: Math.max(0, input - cacheRead - cacheWrite),
      outputTokens: output,
      cacheReadTokens: cacheRead,
      cacheWriteTokens: cacheWrite
    }
  } catch {
    return null
  }
}

/** CLI 受控命令白名单首 token（codebuddy / cbc，裸名或路径形态） */
export function isCodebuddyCliToken(token: string): boolean {
  if (token === 'codebuddy' || token === 'cbc') return true
  const base = token.split(/[\\/]/).pop() ?? token
  return (
    base === 'codebuddy' ||
    base === 'codebuddy.cmd' ||
    base === 'codebuddy.exe' ||
    base === 'cbc' ||
    base === 'cbc.cmd' ||
    base === 'cbc.exe'
  )
}

const CLI_SUBCOMMANDS = new Set(['plugin', 'mcp', 'update', 'upgrade', 'install-github-app'])

export const codebuddyAdapter: AgentAdapter = {
  id: 'codebuddy',
  displayName: 'CodeBuddy Code',

  async resolveBin(): Promise<string> {
    return resolveCodebuddyCommand()
  },

  buildArgs(ctx: AgentSpawnArgsCtx): string[] {
    // CodeBuddy 无 -n/--name：任务名只存工作台元数据，不注入 CLI
    return [
      ...(ctx.resume === true ? ['--resume', ctx.sessionId] : ['--session-id', ctx.sessionId]),
      ...(ctx.model !== undefined && ctx.model !== '' ? ['--model', ctx.model] : []),
      ...(ctx.skipPermissions === true ? ['-y'] : []),
      ...(ctx.settingsPath !== undefined && ctx.settingsPath !== ''
        ? ['--settings', ctx.settingsPath]
        : [])
    ]
  },

  // 平台 Auth：忽略 providerEnv，不注入任何凭据（P3 不提供 API Key 入口）
  buildEnv(): Record<string, string> {
    return buildCodebuddyEnv()
  },

  envDenylist(): readonly string[] {
    return CODEBUDDY_SESSION_MARKERS
  },

  sessionIdFlag(): string {
    return '--session-id'
  },

  remoteBin(): string {
    return 'codebuddy'
  },

  sessionFile(cwd: string, sessionId: string): string {
    return sessionFileForCodebuddy(cwd, sessionId)
  },

  parseUsageLine(line: string): AgentUsageSnapshot | null {
    return parseCodebuddyUsageLine(line)
  },

  modelSwitchCommand(model: string): string {
    // 实测 /model <id> 直接切换（troubleshooting.md）；费率展示走原生 /model 面板（P3）
    return `/model ${model}\r`
  },

  autoCompact(): boolean {
    return true
  },

  compactCommand(instruction: string): string {
    return `/compact ${instruction}\r`
  },

  selfCheckId(): string {
    return 'codebuddy'
  },

  validateCliCommand(tokens: readonly string[]): boolean {
    return (
      tokens.length > 1 &&
      isCodebuddyCliToken(tokens[0] ?? '') &&
      CLI_SUBCOMMANDS.has(tokens[1] ?? '')
    )
  },

  async detectLogin(): Promise<AgentLoginState> {
    // P2：远程登录态检测经 server exec；P1 本地不主动探测，保持 unknown
    return 'unknown'
  }
}
