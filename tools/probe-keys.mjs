#!/usr/bin/env node
/**
 * v2.3.0 S9 键位拦截探针 runner（L3 手段；由主控在静止点运行）。
 *
 * 职责：npm run build → 以 CWB_CLAUDE_CMD（指向 tools/probe-keys-echo.cmd|cjs 的绝对路径）在隔离的
 * 临时 userData 下启动 `electron out/main/index.js --probe-keys` → 等退出 → 把 app 经 stdout 标记行
 * （PROBE-KEYS-RESULT <json>）交出的结果 JSON 落到 --out → 透传退出码（0=verdict pass，否则 1）。
 * 本脚本不含任何判定——判定全在 src/main/probe-keys.ts，由 app 进程执行。
 *
 * 用法：
 *   npm run probe:keys -- [--out=<path>] [--compare=<baseline.json>]
 *     缺省输出：基线模式 docs/shell-v230/probe-keys-baseline.json；
 *               复跑模式（带 --compare）docs/shell-v230/probe-keys-rerun.json
 *     --compare：复跑模式，逐键比对基线（路径原样透传给 app）。--out 不得与 --compare 指向同一文件
 *                （防覆盖基线）。
 *   退出码：0 / 1 透传自 app（verdict）；2 = runner 自身错误（参数 / 构建 / 启动 / 无结果）。
 *
 * 边界：不联网、不触发自动升级（--probe-keys 已并入 app 的 isSmokeRun）；结果 JSON 只写到 --out。
 * userData 用 mkdtemp 的临时目录——单实例锁按 userData 取键，不隔离会撞上正在运行的真实实例，
 * 也会把探针项目写进真实数据目录；结束后删除。
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
/** 与 src/main/probe-keys.ts 的 PROBE_KEYS_RESULT_PREFIX 同字面量（本脚本是纯 JS，不能 import 它） */
const RESULT_PREFIX = 'PROBE-KEYS-RESULT '
/** 外层超时兜底（app 内自守 180s；这里更宽） */
const TIMEOUT_MS = 300_000
const USERDATA_PREFIX = 'cwb-probe-keys-'
const USAGE = [
  '用法：npm run probe:keys -- [--out=<path>] [--compare=<baseline.json>]',
  '  缺省输出：基线模式 docs/shell-v230/probe-keys-baseline.json；复跑模式 docs/shell-v230/probe-keys-rerun.json',
  '  --compare=<baseline.json>  复跑模式（逐键比对基线）',
  '  退出码：0 / 1 透传自 app（verdict）；2 = runner 自身错误'
].join('\n')

const fail = (msg) => {
  console.error(`[probe-keys] FAIL: ${msg}`)
  process.exit(2)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
/** 路径等价比较（Windows 文件名不区分大小写） */
const samePath = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b)

// ── 参数 ──────────────────────────────────────────────────────────────

const argv = process.argv.slice(2)
if (argv.includes('--help') || argv.includes('-h')) {
  console.log(USAGE)
  process.exit(0)
}
const options = { out: null, compare: null }
for (const arg of argv) {
  if (arg.startsWith('--out=')) options.out = arg.slice('--out='.length)
  else if (arg.startsWith('--compare=')) options.compare = arg.slice('--compare='.length)
  else fail(`unknown argument: ${arg}\n${USAGE}`)
}
if (options.out === '') fail('--out must not be empty')
if (options.compare === '') fail('--compare must not be empty')
const comparePath = options.compare === null ? null : resolve(root, options.compare)
const outPath = resolve(
  root,
  options.out ?? (comparePath === null ? 'docs/shell-v230/probe-keys-baseline.json' : 'docs/shell-v230/probe-keys-rerun.json')
)
if (comparePath !== null) {
  if (!existsSync(comparePath)) fail(`--compare baseline not found: ${comparePath}`)
  if (samePath(comparePath, outPath)) fail('--out must differ from --compare (refusing to overwrite the baseline)')
}

// ── 截图模式的前置校验（v2.3.0 收口评审 V-7）──────────────────────────
// 截图会把占位项目的目录路径拍进画面，而它建在下面的临时 userData 里。系统临时目录默认在
// 用户目录下（Windows 的 <盘>:\Users\<账号>\…、Linux 的 /home/<账号>/…）——本机账号名会跟着
// 进入库的图片。app 侧还有一道同样的校验（probeShotsRefusal），这里提前拦是为了不必先
// 构建再启动才发现。出图时把 TEMP / TMP 指到不含用户目录的路径（例：盘根下的专门目录）。
if (process.env.CWB_PROBE_SHOTS && /[\\/](?:Users|home)[\\/][^\\/]+(?:[\\/]|$)/i.test(tmpdir())) {
  fail(
    `CWB_PROBE_SHOTS is set but os.tmpdir() is inside a user profile directory:\n  ${tmpdir()}\n` +
      'The account name would end up in the screenshots. Set TEMP / TMP to a directory outside the user profile.'
  )
}

// ── 构建 ──────────────────────────────────────────────────────────────

console.log('[probe-keys] npm run build …')
const build = spawnSync('npm run build', { cwd: root, stdio: 'inherit', shell: true })
if (build.status !== 0) {
  console.error(`[probe-keys] FAIL: npm run build exited ${build.status ?? build.signal}`)
  process.exit(build.status ?? 1)
}
const entry = join(root, 'out', 'main', 'index.js')
if (!existsSync(entry)) fail(`build output missing: ${entry}`)

let electronPath
try {
  electronPath = createRequire(import.meta.url)('electron') // electron 包的 main 导出即二进制路径
} catch (err) {
  fail(`electron package not resolvable: ${err instanceof Error ? err.message : String(err)}`)
}
if (typeof electronPath !== 'string' || !existsSync(electronPath)) fail(`electron binary not found: ${electronPath}`)
const echoCmd = join(root, 'tools', process.platform === 'win32' ? 'probe-keys-echo.cmd' : 'probe-keys-echo.cjs')
if (!existsSync(echoCmd)) fail(`echo program not found: ${echoCmd}`)

// ── 启动 app ──────────────────────────────────────────────────────────

const userData = mkdtempSync(join(tmpdir(), USERDATA_PREFIX))
const env = { ...process.env }
// 从本应用自己的终端里发起时环境会带 ELECTRON_RUN_AS_NODE（electron 会退化成纯 node）；
// ELECTRON_RENDERER_URL 会让 app 去连 dev server 而不是刚构建的产物——两者都不属于探针语义
delete env.ELECTRON_RUN_AS_NODE
delete env.ELECTRON_RENDERER_URL
env.CWB_CLAUDE_CMD = echoCmd
env.CWB_USER_DATA = userData

const appArgs = [entry, '--probe-keys']
if (comparePath !== null) appArgs.push(`--compare=${comparePath}`)
console.log(`[probe-keys] launching electron ${appArgs.join(' ')} (userData=${userData})`)

const child = spawn(electronPath, appArgs, { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] })
let resultText = null
let timedOut = false

/** 边透传边逐行扫描 stdout 的结果标记行（长行可能跨 chunk：按换行切分并保留末段未完行） */
const tee = (stream, sink) => {
  stream.setEncoding('utf8')
  let carry = ''
  const note = (line) => {
    if (line.startsWith(RESULT_PREFIX)) resultText = line.slice(RESULT_PREFIX.length).trim()
  }
  stream.on('data', (chunk) => {
    sink.write(chunk)
    const lines = (carry + chunk).split('\n')
    carry = lines.pop()
    for (const line of lines) note(line)
  })
  stream.on('end', () => {
    if (carry !== '') note(carry)
  })
}
tee(child.stdout, process.stdout)
tee(child.stderr, process.stderr)

const exitCode = await new Promise((resolveExit) => {
  const timer = setTimeout(() => {
    timedOut = true
    child.kill()
  }, TIMEOUT_MS)
  child.on('error', (err) => {
    clearTimeout(timer)
    fail(`could not launch electron: ${err instanceof Error ? err.message : String(err)}`)
  })
  child.on('close', (code) => {
    clearTimeout(timer)
    resolveExit(code)
  })
})

// ── 收割结果 ──────────────────────────────────────────────────────────

if (resultText === null) {
  const why = timedOut ? `app did not finish within ${TIMEOUT_MS}ms` : `app exited with code ${exitCode}`
  console.error(`[probe-keys] FAIL: no ${RESULT_PREFIX.trim()} line in app output (${why})`)
  process.exitCode = exitCode !== null && exitCode !== 0 ? exitCode : 1
} else {
  try {
    const result = JSON.parse(resultText)
    mkdirSync(dirname(outPath), { recursive: true })
    writeFileSync(outPath, `${JSON.stringify(result, null, 2)}\n`)
    const failures = Array.isArray(result.failures) ? result.failures.length : '?'
    console.log(`[probe-keys] result written: ${relative(root, outPath)} (verdict=${result.verdict}, ${failures} failure(s))`)
    for (const failure of Array.isArray(result.failures) ? result.failures : []) {
      console.error(`[probe-keys]   - ${failure}`)
    }
    process.exitCode = exitCode !== null ? exitCode : 1
  } catch (err) {
    // 不走 fail()（它会立即退出）——置码后落到下面的统一清理
    console.error(`[probe-keys] FAIL: result line is not valid JSON / not writable: ${err instanceof Error ? err.message : String(err)}`)
    process.exitCode = 2
  }
}

/** 只删 mkdtemp 真实返回的那个目录（路径不符一律不动——绝不对回退值做 rmSync） */
async function removeUserData(dir) {
  if (dirname(dir) !== resolve(tmpdir()) || !basename(dir).startsWith(USERDATA_PREFIX)) return
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      rmSync(dir, { recursive: true, force: true })
      return
    } catch {
      await sleep(300) // Windows：ConPTY 句柄收敛可能滞后
    }
  }
  console.warn(`[probe-keys] WARN: temp userData left in place (in use): ${dir}`)
}
await removeUserData(userData)
process.exit(process.exitCode ?? 0)
