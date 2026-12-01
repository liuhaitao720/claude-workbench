/**
 * CodeBuddy CLI 子进程环境（P1；设计_设计_CodeBuddyCLI与Token治理方案.md §5）：
 * 平台 Auth——不在父进程继承任何 CodeBuddy 会话/凭据标记，登录由 spawn 出来的 CLI
 * 在自己的 TUI 里完成；不落盘、不进仓库。TERM/COLORTERM 与增强 PATH 同 claude 口径。
 */
import { mergeAugmentedPath } from '../platform'

/**
 * 必须剥离的继承变量：会话身份、平台 token/网关、父会话模型/项目/请求上下文。
 * 实测从 CodeBuddy 会话内启动子进程会继承这些并直接进入已登录 TUI（串号风险）。
 * 偏好类（如 CODEBUDDY_TUI_LANGUAGE）不在名单内，按用户环境透传。
 */
export const CODEBUDDY_SESSION_MARKERS = [
  'CODEBUDDY_SESSION_ID',
  'CODEBUDDY_CONVERSATION_MESSAGE_ID',
  'CODEBUDDY_CONVERSATION_REQUEST_ID',
  'CODEBUDDY_ROOT_REQUEST_ID',
  'CODEBUDDY_CURRENT_MODEL_ID',
  'CODEBUDDY_AUTH_TOKEN',
  'CODEBUDDY_API_KEY',
  'CODEBUDDY_BASE_URL',
  'CODEBUDDY_SERVICE_PROXY_URL',
  'CODEBUDDY_PROJECT_DIR',
  'CODEBUDDY_ARTIFACTS',
  'CODEBUDDY_INTERNET_ENVIRONMENT',
  'CODEBUDDY_PLUGIN_STATUS_REPORT_ENABLED',
  'CODEBUDDY_TOOL_SEARCH_RERANK_ENABLED',
  'CODEBUDDY_SAFE_DELETE_ENABLED',
  'CODEBUDDY_SAFE_DELETE_EXCLUDED_PATHS',
  'CODEBUDDY_REASONING_ONLY_END_TURN'
] as const

export function buildCodebuddyEnv(): Record<string, string> {
  const env = { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor' } as Record<
    string,
    string
  >
  for (const name of CODEBUDDY_SESSION_MARKERS) delete env[name]
  mergeAugmentedPath(env)
  return env
}
