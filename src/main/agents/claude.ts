/**
 * claude CLI 适配器（P0；设计_设计_CodeBuddyCLI与Token治理方案.md §3）：
 * 所有方法委托给改造前既有函数，返回值逐字节一致——本文件不复制任何业务口径。
 * 行为等价由 claude.test.ts 钉住。
 */
import type { AgentAdapter, AgentLoginState, AgentSpawnArgsCtx, AgentUsageSnapshot } from '../../shared/types'
import { parseClaudeUsageLine, sessionFileFor } from '../claude-usage'
import { isClaudeCliToken } from '../cli-runner'
import {
  buildClaudeEnv,
  buildNewSessionArgs,
  buildResumeArgs,
  PROVIDER_ENV_KEYS,
  resolveClaudeCommand
} from '../pty-manager'

export const claudeAdapter: AgentAdapter = {
  id: 'claude',
  displayName: 'Claude Code',

  async resolveBin(): Promise<string> {
    return resolveClaudeCommand()
  },

  buildArgs(ctx: AgentSpawnArgsCtx): string[] {
    const opts = { skipPermissions: ctx.skipPermissions, settingsPath: ctx.settingsPath }
    return ctx.resume === true
      ? buildResumeArgs(ctx.sessionId, ctx.name, opts)
      : buildNewSessionArgs(ctx.sessionId, ctx.name, opts)
  },

  buildEnv(providerEnv?: Record<string, string>): Record<string, string> {
    return buildClaudeEnv(providerEnv)
  },

  envDenylist(): readonly string[] {
    return PROVIDER_ENV_KEYS
  },

  sessionIdFlag(): string {
    return '--session-id'
  },

  remoteBin(): string {
    return 'claude'
  },

  sessionFile(cwd: string, sessionId: string): string {
    return sessionFileFor(cwd, sessionId)
  },

  parseUsageLine(line: string): AgentUsageSnapshot | null {
    return parseClaudeUsageLine(line)
  },

  modelSwitchCommand(model: string): string {
    return `/model ${model}\r`
  },

  autoCompact(): boolean {
    return false
  },

  compactCommand(instruction: string): string {
    return `/compact ${instruction}\r`
  },

  selfCheckId(): string {
    return 'claude'
  },

  validateCliCommand(tokens: readonly string[]): boolean {
    return tokens.length > 0 && isClaudeCliToken(tokens[0] ?? '')
  },

  async detectLogin(): Promise<AgentLoginState> {
    // P0 不新增登录探测行为：保持 unknown（消费方仍按既有链路工作）
    return 'unknown'
  }
}
